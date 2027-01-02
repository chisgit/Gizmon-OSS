const pairPilot = env => env.GIZMON_CLAUDE_TOKEN_PILOT === '1';
const pilotOwnerId = /^pilot-[0-9a-f]{32}$/;
const prefix='__Host-gizmon_pilot=';
const untilHours=8;
const approvalTtlMs=10*60*1000;
const hex=bytes=>Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');
const digest = hostedHash;
const hex64=/^[0-9a-f]{64}$/;
const pairJson=(body,status=200,headers={})=>Response.json(body,{status,headers:{
  'cache-control':'private, no-store','x-content-type-options':'nosniff',...headers
}});
function pilotWorkspace(env) {
  const id=env.GIZMON_PAIR_WORKSPACE;
  return pilotOwnerId.test(id??'') && hex64.test(env.GIZMON_CLAUDE_PILOT_WORKER_HASH??'') ? id : null;
}
async function pairedPrincipal(request,env) {
  const workspace=pilotWorkspace(env);
  if(!workspace)return null;
  const matches=(request.headers.get('cookie')??'').split(';').map(s=>s.trim()).filter(s=>s.startsWith(prefix));
  if(matches.length!==1)return null;
  const secret=matches[0].slice(prefix.length);
  if(!hex64.test(secret))return null;
  const row=await env.DB.prepare('SELECT workspace_id FROM gizmon_pair_sessions WHERE session_hash=? AND workspace_id=? AND expires_at>?')
    .bind(await digest(secret),workspace,Date.now()).first();
  return row?.workspace_id===workspace ? workspace : null;
}
async function bounded(request){
  if(!request.body) return null;
  const reader=request.body.getReader();
  try{
    const decoder=new TextDecoder('utf-8',{fatal:true});
    let bytes=0, text='';
    for(;;){
      const {done,value}=await reader.read();
      if(done)return JSON.parse(text+decoder.decode());
      bytes+=value.byteLength;
      if(bytes>256){await reader.cancel();return null;}
      text+=decoder.decode(value,{stream:true});
    }
  }catch{return null;}
  finally{reader.releaseLock();}
}
async function redeem(request,env){
  if(env.GIZMON_HOSTED_CLAUDE!=='1')return pairJson({error:'Claude pilot not enabled.'},404);
  const workspace=pilotWorkspace(env), now=Date.now();
  const hash=env.GIZMON_PAIR_CODE_HASH, expires=Number(env.GIZMON_PAIR_CODE_EXPIRES_AT);
  if(!workspace||!hex64.test(hash??'')||!Number.isSafeInteger(expires))return pairJson({error:'Pairing is not available.'},503);
  if(request.method!=='POST')return pairJson({error:'Method not allowed.'},405);
  if(request.headers.get('origin')!==new URL(request.url).origin||request.headers.get('sec-fetch-site')==='cross-site')
    return pairJson({error:'Open Try Gizmo to pair.'},403);
  if(request.headers.get('content-type')?.split(';')[0]!=='application/json')return pairJson({error:'Expected JSON.'},415);
  const input=await bounded(request);
  if(now>=expires||!/^[a-f0-9]{48}$/.test(input?.code??'')||await digest(input.code)!==hash)
    return pairJson({error:'That Gizmon token is invalid or expired.'},401);
  const assignment=await env.DB.prepare('SELECT key_hash FROM hosted_claude_workers WHERE owner=?').bind(workspace).first();
  if(assignment&&assignment.key_hash!==env.GIZMON_CLAUDE_PILOT_WORKER_HASH)
    return pairJson({error:'This workspace assignment must be refreshed.'},409);
  const secret=hex(crypto.getRandomValues(new Uint8Array(32)));
  const sessionHash=await digest(secret), maxAge=untilHours*3600;
  const [used]=await env.DB.batch([
    env.DB.prepare(`INSERT INTO gizmon_pair_sessions(invite_hash,session_hash,workspace_id,expires_at)
      VALUES(?,?,?,?) ON CONFLICT(invite_hash) DO NOTHING`).bind(hash,sessionHash,workspace,now+maxAge*1000),
    env.DB.prepare(`INSERT INTO hosted_claude_workers(owner,key_hash)
      SELECT workspace_id,? FROM gizmon_pair_sessions WHERE invite_hash=? AND session_hash=?
      ON CONFLICT(owner) DO NOTHING`).bind(env.GIZMON_CLAUDE_PILOT_WORKER_HASH,hash,sessionHash)
  ]);
  if(!used.meta.changes)return pairJson({error:'That Gizmon token was already used.'},409);
  return pairJson({ok:true},201,{'set-cookie':prefix+secret+'; Path=/; Max-Age='+maxAge+'; HttpOnly; Secure; SameSite=Strict'});
}

const officialApproval = input => {
  if(typeof input!=='string'||input.length>200)return null;
  try {
    const url=new URL(input);
    if(url.origin!=='https://claude.ai'||url.username||url.password||url.pathname!=='/oauth/authorize'||url.hash)return null;
    // The installed native CLI emits a condensed OAuth challenge, not credentials.
    // No arbitrary redirect, callback, or exchange URL can go through this broker.
    if(!/^\?z-[A-Za-z0-9_-]{32,96}(?:&login_hint=[A-Za-z0-9.%_+@-]{1,96})?$/.test(url.search))return null;
    return url.href;
  }catch{return null;}
};

async function approval(request,env,route){
  if(env.GIZMON_HOSTED_CLAUDE!=='1')return pairJson({error:'Claude pilot not enabled.'},404);
  if(route==='worker'){
    if(request.method!=='POST')return pairJson({error:'Method not allowed.'},405);
    const workspace=pilotWorkspace(env), bearer=request.headers.get('authorization')??'';
    if(!workspace||!/^Bearer [a-f0-9]{64}$/.test(bearer)||await digest(bearer.slice(7))!==env.GIZMON_CLAUDE_PILOT_WORKER_HASH)
      return pairJson({error:'Worker not authorized.'},401);
    const assigned=await env.DB.prepare('SELECT key_hash FROM hosted_claude_workers WHERE owner=?').bind(workspace).first();
    if(assigned?.key_hash!==env.GIZMON_CLAUDE_PILOT_WORKER_HASH)return pairJson({error:'This workspace is not paired.'},409);
    if(request.headers.get('content-type')?.split(';')[0]!=='application/json')return pairJson({error:'Expected JSON.'},415);
    const url=officialApproval((await bounded(request))?.url);
    if(!url)return pairJson({error:'Expected an official Claude Code approval link.'},400);
    await env.DB.prepare(`INSERT INTO gizmon_claude_approval(workspace_id,authorize_url,expires_at) VALUES(?,?,?)
      ON CONFLICT(workspace_id) DO UPDATE SET authorize_url=excluded.authorize_url, expires_at=excluded.expires_at`)
      .bind(workspace,url,Date.now()+approvalTtlMs).run();
    return pairJson({ok:true},201);
  }
  if(request.method!=='GET')return pairJson({error:'Method not allowed.'},405);
  const workspace=await pairedPrincipal(request,env);
  if(!workspace)return pairJson({error:'Pair this browser with a Gizmon token first.'},401);
  // Registration and authenticated heartbeats both advance seen_at. An approval
  // issued before that proof must never become usable again when the lease expires.
  const now=Date.now();
  const row=await env.DB.prepare(`SELECT a.authorize_url FROM gizmon_claude_approval a
    JOIN hosted_claude_workers w ON w.owner=a.workspace_id
    WHERE a.workspace_id=? AND w.key_hash=? AND a.expires_at>?
      AND w.seen_at<=? AND w.seen_at<a.expires_at-?`)
    .bind(workspace,env.GIZMON_CLAUDE_PILOT_WORKER_HASH,now,now-hostedWorkerTtl,approvalTtlMs).first();
  const url=officialApproval(row?.authorize_url);
  if(route==='status')return pairJson({ready:!!url});
  if(!url)return new Response('The Claude approval link is not ready or has expired. Go back to Try Gizmo.',{
    status:409,headers:{'cache-control':'private, no-store','content-type':'text/plain; charset=utf-8'}
  });
  return new Response(null,{status:303,headers:{location:url,'cache-control':'private, no-store','referrer-policy':'no-referrer'}});
}
