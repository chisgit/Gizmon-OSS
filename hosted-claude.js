const hostedPath = "/api/hosted-claude", hostedWorkerPath = hostedPath + "/worker";
const hostedEnrollmentPath = hostedPath + "/workspace-request";
const hostedId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const hostedReasons = new Set(["provider_auth", "provider_error", "timeout", "context_full"]);
const hostedFailure = (error, status) => json({error}, status);
const hostedHash = async token => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))), b=>b.toString(16).padStart(2,"0")).join("");
const hostedRows = 'SELECT id,state,prompt,reply,failure FROM hosted_claude_runs';
const hostedRead = (db, owner, id) => db.prepare(hostedRows + ' WHERE owner=? AND id=?').bind(owner,id).first();
const hostedWorkerTtl = 45_000, hostedRunTtl = 180_000;

async function hostedBody(request, cap) {
  if (!request.headers.get("content-type")?.startsWith("application/json")) return null;
  const reader=request.body?.getReader(); if(!reader)return null;
  const decoder=new TextDecoder("utf-8",{fatal:true}); let text="", size=0;
  try {
    while(true){
      const {done,value}=await reader.read(); if(done)break;
      size+=value.byteLength; if(size>cap){await reader.cancel();return null;}
      text+=decoder.decode(value,{stream:true});
    }
    const body=JSON.parse(text+decoder.decode());
    return body && typeof body==="object" && !Array.isArray(body) ? body : null;
  } catch { return null; } finally { reader.releaseLock(); }
}

function hostedExpire(db,owner,now) {
  return db.prepare("UPDATE hosted_claude_runs SET state='interrupted',failure='worker_lost',updated_at=? WHERE owner=? AND ((state='queued' AND updated_at<=?) OR (state='running' AND updated_at<=?))")
    .bind(now,owner,now-hostedWorkerTtl,now-hostedRunTtl).run();
}

async function handleHostedClaude(request, env, path, pairedOwner=null) {
  if (env.GIZMON_HOSTED_CLAUDE !== "1") return hostedFailure("Hosted chat is not enabled.",404);
  const {DB:db}=env, now=Date.now();
  if(path===hostedWorkerPath){
    if(request.method!=="POST")return hostedFailure("Method not allowed.",405);
    const raw=request.headers.get("authorization");
    if(!/^Bearer [a-f0-9]{64}$/.test(raw??""))return hostedFailure("Worker not authorized.",401);
    const keyHash=await hostedHash(raw.slice(7));
    const worker=await db.prepare("SELECT owner FROM hosted_claude_workers WHERE key_hash=?").bind(keyHash).first();
    if(!worker)return hostedFailure("Worker not authorized.",401);
    // A persisted pilot binding never becomes a legacy worker when the opt-in flag is off.
    if(pairPilot(env)
      ? worker.owner!==pilotWorkspace(env) || keyHash!==env.GIZMON_CLAUDE_PILOT_WORKER_HASH
      : pilotOwnerId.test(worker.owner))
      return hostedFailure("Worker not authorized.",401);
    const body=await hostedBody(request,44000);
    if(!body)return hostedFailure("Invalid request.",400);
    const owner=worker.owner, instance=body.instance;
    if(typeof instance!=="string"||!hostedId.test(instance))return hostedFailure("Invalid worker instance.",400);
    const current = `EXISTS(SELECT 1 FROM hosted_claude_instances i JOIN hosted_claude_workers w ON w.owner=i.owner AND w.key_hash=i.key_hash
      WHERE i.owner=? AND i.id=? AND i.key_hash=? AND i.active=1)`;
    if(body.action==="register"){
      const generation=body.generation;
      if(!Number.isSafeInteger(generation)||generation<1)return hostedFailure("Invalid worker generation.",400);
      await db.prepare(`INSERT INTO hosted_claude_instances(owner,id,key_hash,generation,started_at)
        SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM hosted_claude_workers WHERE owner=? AND key_hash=?)
        AND NOT EXISTS(SELECT 1 FROM hosted_claude_instances WHERE owner=? AND key_hash=? AND generation>=?)
        ON CONFLICT DO NOTHING`).bind(owner,instance,keyHash,generation,now,owner,keyHash,owner,keyHash,generation).run();
    }
    const active=await db.prepare("SELECT " + current + " AS active").bind(owner,instance,keyHash).first();
    if(!active?.active)return hostedFailure("Worker instance is no longer active.",409);
    if(body.action==="register")return json({ok:true});
    await hostedExpire(db,owner,now);
    if(body.action==="claim"||body.action==="heartbeat"){
      const seen=await db.prepare("UPDATE hosted_claude_workers SET seen_at=? WHERE owner=? AND key_hash=? AND "+current).bind(now,owner,keyHash,owner,instance,keyHash).run();
      if(!seen.meta.changes)return hostedFailure("Worker instance is no longer active.",409);
      if(body.action==="heartbeat")return json({ok:true});
      const job=await db.prepare(`UPDATE hosted_claude_runs SET state='running',updated_at=?
        WHERE owner=? AND state='queued' AND ${current}
        RETURNING id,prompt`).bind(now,owner,owner,instance,keyHash).first();
      return json({job});
    }
    if(body.action==="finish" && hostedId.test(body.id??"")){
      const reply=typeof body.reply==="string"?body.reply.trim():"";
      const reason=body.failure;
      if((reason===undefined && (!reply || reply.length>10000)) || (reason!==undefined && (!hostedReasons.has(reason)||reply)))
        return hostedFailure("Invalid result.",400);
      const saved=await db.prepare(`UPDATE hosted_claude_runs SET state=?, reply=?, failure=?, updated_at=?
        WHERE owner=? AND id=? AND state='running' AND ${current}`)
        .bind(reason?"failed":"complete",reply,reason??null,now,owner,body.id,owner,instance,keyHash).run();
      return saved.meta.changes ? json({ok:true}) : hostedFailure("Run is no longer active.",409);
    }
    return hostedFailure("Invalid worker action.",400);
  }

  const owner=pairPilot(env) ? pairedOwner : request.headers.get("oai-authenticated-user-id");
  if(!owner||(!pairPilot(env)&&pilotOwnerId.test(owner)))return hostedFailure(pairPilot(env) ? "Pair this browser with a Gizmon token first." : "Sign into Gizmon first.",401);
  if(!["GET","POST"].includes(request.method))return hostedFailure("Method not allowed.",405);
  const url=new URL(request.url);
  if(request.method==="POST" && (request.headers.get("sec-fetch-site")==="cross-site" || request.headers.get("origin")!==url.origin))
    return hostedFailure("Send from Gizmon.",403);
  const enrollmentEnabled=env.GIZMON_CLAUDE_ENROLLMENT==="1";
  if(path===hostedEnrollmentPath){
    if(!enrollmentEnabled)return hostedFailure("Workspace requests are not open.",404);
    if(request.method!=="POST")return hostedFailure("Method not allowed.",405);
    // Requests take no external input. They neither provision workspaces nor initiate provider sign-in.
    if(request.body){
      const reader=request.body.getReader();
      try{
        while(true){
          const {done,value}=await reader.read();
          if(done)break;
          if(value.byteLength){
            await reader.cancel();
            return hostedFailure("Workspace requests do not take credentials or other input.",400);
          }
        }
      }catch{return hostedFailure("Invalid workspace request.",400);}
      finally{reader.releaseLock();}
    }
    const created=await db.prepare(`INSERT INTO hosted_claude_enrollment(owner,requested_at) SELECT ?,?
      WHERE NOT EXISTS(SELECT 1 FROM hosted_claude_workers WHERE owner=?) ON CONFLICT DO NOTHING`)
      .bind(owner,now,owner).run();
    const pending=await db.prepare("SELECT 1 AS requested FROM hosted_claude_enrollment WHERE owner=?").bind(owner).first();
    const enrolled=await db.prepare("SELECT 1 AS enrolled FROM hosted_claude_workers WHERE owner=?").bind(owner).first();
    return json({state:enrolled?"ready_for_setup":pending?"requested":"not_requested"},created.meta.changes?201:200);
  }
  await hostedExpire(db,owner,now);
  const worker=await db.prepare("SELECT seen_at,key_hash FROM hosted_claude_workers WHERE owner=?").bind(owner).first();
  const online=!!worker && worker.seen_at>now-hostedWorkerTtl && (!pairPilot(env)||worker.key_hash===env.GIZMON_CLAUDE_PILOT_WORKER_HASH);
  if(request.method==="GET"){
    const {results:runs}=await db.prepare(hostedRows+" WHERE owner=? ORDER BY created_at DESC,id DESC LIMIT 12").bind(owner).all();
    const pending=enrollmentEnabled&&!worker
      ? await db.prepare("SELECT 1 AS requested FROM hosted_claude_enrollment WHERE owner=?").bind(owner).first()
      : null;
    return json({online,enrolled:!!worker,runs,enrollment:enrollmentEnabled?(worker?"ready_for_setup":pending?"requested":"not_requested"):"closed"});
  }
  const body=await hostedBody(request,12000);
  const id=body?.id, prompt=typeof body?.prompt==="string"?body.prompt.trim():"";
  if(typeof id!=="string" || !hostedId.test(id) || !prompt || prompt.length>2000)return hostedFailure("Invalid prompt.",400);
  const previous=await hostedRead(db,owner,id);
  if(previous)return previous.prompt===prompt ? json(previous) : hostedFailure("Run ID already used.",409);
  if(!online)return hostedFailure("Your worker is offline.",503);
  const result=await db.prepare(`INSERT INTO hosted_claude_runs(owner,id,state,prompt,created_at,updated_at)
    SELECT ?,?,'queued',?,?,? WHERE EXISTS(SELECT 1 FROM hosted_claude_workers WHERE owner=? AND seen_at>?) ON CONFLICT DO NOTHING`)
    .bind(owner,id,prompt,now,now,owner,now-hostedWorkerTtl).run();
  const run=await hostedRead(db,owner,id);
  if(run && run.prompt===prompt)return json(run,result.meta.changes?201:200);
  return hostedFailure("Another run is already active or the worker disconnected.",409);
}
