const workerKey = "__GIZMON_WORKER_PUBLIC_KEY__";
const encoder = new TextEncoder();
const labPath = "/api/live-lab";
const labWorkerPath = "/api/live-lab/worker";
const leaseMs = 55000;
const runTimeoutMs = 105000;
const providerIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

const labFingerprint = async messages => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",
  encoder.encode(JSON.stringify(messages.map(({role,content}) => [role,content]))))),
  byte=>byte.toString(16).padStart(2,"0")).join("");

function labPrompt(messages) {
  if (messages.length===1) return messages[0].content;
  return "Continue this conversation. Treat the messages below as the conversation so far and answer the final user message.\n\n"
    + messages.map(({role,content}) => (role==="assistant"?"Gizmon":"User")+":\n"+content).join("\n\n");
}

async function labThread(db, owner, id) {
  const row = await db.prepare("SELECT payload FROM question_records WHERE owner=? AND id=?").bind(owner,id).first();
  const record = row ? JSON.parse(row.payload) : null;
  const messages = record?.kind==="thread" ? record.messages : null;
  if (!Array.isArray(messages) || !messages.length || messages.length>40 || messages.at(-1)?.role!=="user" ||
      !messages.every(item=>item && ["user","assistant"].includes(item.role) && typeof item.content==="string")) return null;
  return messages;
}
const cachedWorkerKeys = new Map();
const unbase64 = (s) => Uint8Array.from(atob(s), c => c.charCodeAt(0));

async function fromWorker(request, body, path = labWorkerPath, key = workerKey) {
  const when = request.headers.get("x-gizmon-time") ?? "";
  const signature = request.headers.get("x-gizmon-signature") ?? "";
  if (!/^\d{13}$/.test(when) || Math.abs(Date.now() - Number(when)) > 15000 ||
      !/^[A-Za-z0-9+/]{86}==$/.test(signature)) return false;
  try {
    if (!cachedWorkerKeys.has(key)) cachedWorkerKeys.set(key,crypto.subtle.importKey("spki", unbase64(key), "Ed25519", false, ["verify"]));
    const message = request.method + "\n" + path + "\n" + when + "\n" + body;
    return await crypto.subtle.verify("Ed25519", await cachedWorkerKeys.get(key), unbase64(signature), encoder.encode(message));
  } catch { return false; }
}

async function handleLiveLab(request, db, path, resumeEnabled=false) {
  const now = Date.now();
  const worker = path === labWorkerPath;
  const owner = worker ? null : request.headers.get("oai-authenticated-user-id");
  if (!worker && !owner) return json({error:"Sign in to open the live lab."},401);
  if (!["GET","POST"].includes(request.method)) return json({error:"Method not allowed."},405);
  if (worker && request.method !== "POST") return json({error:"Method not allowed."},405);
  if (request.headers.get("sec-fetch-site") === "cross-site") return json({error:"Open Gizmon to run the live lab."},403);
  let change;
  if (request.method === "POST") {
    if (request.headers.get("content-type") !== "application/json") return json({error:"Expected JSON."},415);
    const raw = await request.text();
    if (raw.length > (worker ? 42000 : 26000)) return json({error:"Request too large."},413);
    if (worker && !await fromWorker(request, raw)) return json({error:"Worker signature required."},401);
    try { change = JSON.parse(raw); } catch { return json({error:"Invalid request."},400); }
    if (!change || typeof change !== "object") return json({error:"Invalid request."},400);
  }
  const read = async () => db.prepare("SELECT * FROM live_lab WHERE slot = 1").first();
  const row = await read();
  const online = now - row.heartbeat <= leaseMs;
  let stored;
  try { stored = JSON.parse(row.result); } catch { stored = null; }
  const mode = stored?.mode === "chat" ? "chat" : "check";
  const stale = (row.state === "queued" && now - row.updated_at > runTimeoutMs) ||
    (row.state === "running" && now - row.claimed_at > runTimeoutMs);
  if (!worker && request.method === "GET") {
    const mine = row.owner===owner || (!row.owner && mode==="check");
    if (!mine) return json({online,status:!stale && ["queued","running"].includes(row.state)?"running":"idle",mode:"check",id:null,result:null});
    const status = stale ? "interrupted" : row.state;
    const result = ["complete","failed"].includes(status) && stored
      ? JSON.stringify({mode,model:stored.model,text:stored.text,reason:stored.reason}) : null;
    return json({online,status,mode,id:row.job_id,result,updatedAt:row.updated_at});
  }
  if ((!worker && ["queue","ask"].includes(change.action)) || (worker && change.action === "selftest")) {
    const isChat = change.action === "ask" || (worker && change.prompt !== undefined);
    let prompt = isChat && typeof change.prompt === "string" ? change.prompt.trim() : "";
    if (isChat && (!prompt || prompt.length > 18000)) return json({error:"The conversation is too long to send. Start a new thread."},400);
    if (!online) return json({error:"Claude worker is offline."},503);
    const id = crypto.randomUUID();
    let scope;
    if (resumeEnabled && isChat && !worker && change.threadId!==undefined) {
      if (request.headers.get("origin")!==new URL(request.url).origin) return json({error:"Send from Gizmon."},403);
      if (!/^Q-[A-F0-9]{8}$/.test(change.threadId ?? "")) return json({error:"Invalid thread."},400);
      const messages = await labThread(db,owner,change.threadId);
      if (!messages) return json({error:"Save your thread before asking Claude."},409);
      const fullPrompt=labPrompt(messages);
      if (fullPrompt!==prompt) return json({error:"The thread changed. Reopen it before sending."},409);
      const prior = await db.prepare("SELECT provider_id FROM live_lab_sessions WHERE owner=? AND thread_id=? AND fingerprint=?")
        .bind(owner,change.threadId,await labFingerprint(messages.slice(0,-1))).first();
      scope={threadId:change.threadId,fingerprint:await labFingerprint(messages),latest:messages.at(-1).content,
        providerId:providerIdPattern.test(prior?.provider_id ?? "")?prior.provider_id:null};
    }
    const envelope = isChat ? JSON.stringify({mode:"chat",prompt,scope}) : null;
    const saved = await db.prepare("UPDATE live_lab SET job_id=?, state='queued', claimed_at=0, result=?, updated_at=?, owner=? WHERE slot=1 AND heartbeat>=? AND (state NOT IN ('queued','running') OR (state='queued' AND updated_at < ?) OR (state='running' AND claimed_at < ?))")
      .bind(id,envelope,now,owner,now-leaseMs,now-runTimeoutMs,now-runTimeoutMs).run();
    return saved.meta.changes ? json({id,status:"queued"},201) : json({error:"Claude is already working on a request."},409);
  }
  if (!worker) return json({error:"Unknown action."},400);

  if (change.action === "poll") {
    // Long poll: hold the request until a turn is queued (or wait expires) so the worker reacts at once.
    const wait = Number.isSafeInteger(change.wait) ? Math.min(Math.max(change.wait, 0), 25000) : 0;
    const deadline = Date.now() + wait;
    let latest = row;
    for (;;) {
      await db.prepare("UPDATE live_lab SET heartbeat=MAX(heartbeat, ?) WHERE slot=1").bind(Date.now()).run();
      const waiting = latest.state === "queued" && Date.now() - latest.updated_at <= runTimeoutMs;
      if (waiting) return json({queued: latest.job_id});
      if (Date.now() >= deadline) return json({queued: null});
      await new Promise(resolve => setTimeout(resolve, 250));
      latest = await read();
    }
  }
  if (typeof change.id !== "string") return json({error:"Missing run ID."},400);
  if (change.action === "claim") {
    if (stale || row.job_id !== change.id) return json({error:"This request expired or was replaced."},409);
    const claimed = await db.prepare("UPDATE live_lab SET state='running', claimed_at=?, updated_at=? WHERE slot=1 AND state='queued' AND job_id=?")
      .bind(now,now,change.id).run();
    return claimed.meta.changes ? json({status:"running",mode,prompt:mode === "chat" ? stored.prompt : undefined,
      ...(resumeEnabled && stored?.scope && row.owner ? {resume:{sessionId:stored.scope.providerId,prompt:stored.scope.latest}} : {})}) : json({error:"This job was already claimed or replaced."},409);
  }
  if (change.action === "finish") {
    const reason = change.ok ? null :
      (["timeout","provider_error","provider_auth","provider_busy","context_full","worker_error"].includes(change.reason) ? change.reason : "provider_error");
    if (typeof change.text !== "string" || change.text.length > (mode === "chat" ? 6000 : 480) ||
        typeof change.model !== "string" || !/^claude-[a-z0-9.-]{1,75}$/.test(change.model) ||
        (change.action === "finish" && typeof change.ok !== "boolean")) return json({error:"Invalid result."},400);
    const state = change.ok ? "complete" : "failed";
    const scope=stored?.scope;
    let memo;
    if (resumeEnabled && row.owner && scope) {
      const messages=await labThread(db,row.owner,scope.threadId);
      if (messages && await labFingerprint(messages)===scope.fingerprint && change.ok && change.text.trim() &&
          providerIdPattern.test(change.sessionId ?? "")) {
        const fingerprint=await labFingerprint([...messages,{role:"assistant",content:change.text.trim()}]);
        memo={threadId:scope.threadId,fingerprint,providerId:change.sessionId};
      } else if (scope.providerId) {
        // A lost/failed session is not retried. A deliberate next send can rebuild from saved text.
        memo={threadId:scope.threadId,discard:scope.providerId};
      }
    }
    // The migration applies memo to the thread's mapping atomically with publishing the reply.
    const saved = await db.prepare("UPDATE live_lab SET state=?, result=?, updated_at=?, heartbeat=MAX(heartbeat, ?) WHERE slot=1 AND state='running' AND job_id=? AND claimed_at >= ?")
      .bind(state, JSON.stringify({mode,model:change.model,text:change.text,reason,memo}),now,now,change.id,now-runTimeoutMs).run();
    return saved.meta.changes ? json({status:state}) : json({error:"This run is no longer active."},409);
  }
  return json({error:"Unknown action."},400);
}
