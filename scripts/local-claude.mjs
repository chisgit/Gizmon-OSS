import { stackInventory } from "../client/stack-order.js";
import { boundedChatJson, validChatImages } from "../host/chat-images.mjs";
import { createTurnScreenshotEvidence } from "../host/screenshot-evidence.mjs";
import { browserEvidenceTarget, openBrowserEvidenceTab } from "../host/connectors/browser-evidence.mjs";
let evidence=createTurnScreenshotEvidence(openBrowserEvidenceTab), pendingScreenshot=null;
import { fork, execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";

const token = randomBytes(32).toString("hex");
let session, online = false, quitting = false;
let auth = {status:"checking"};
let questionTask;
let warmThreads = [];
let turn = { status:"idle", id:null, result:null, mode:"chat" };
// What Claude is doing in the running turn. Memory only: kept off the turn, which is saved as a receipt.
let activity = [];
const completed = new Map();
let receiptDB;
function saveReceipt() {
  if (!receiptDB || !turn.threadId) return;
  // A launcher that disappears mid-turn must never restore it as runnable.
  const state = turn.status==="running" ? {...turn,status:"interrupted"} : turn;
  // A launcher restart cannot recover ephemeral PNG bytes or pending browser work.
  const receipt={...state};
  if (pendingScreenshot===state.id && state.result) {
    const result=JSON.parse(state.result);
    delete result.screenshotPending;
    receipt.result=JSON.stringify({...result,screenshotMissing:true});
  }
  try {
    void receiptDB.prepare("INSERT OR REPLACE INTO local_receipts VALUES(?,?,?)")
      .bind(turn.threadId,turn.id,JSON.stringify(receipt)).run()
      .catch(()=>console.warn("Could not persist chat receipt."));
  } catch { console.warn("Could not persist chat receipt."); }
}

// POSIX detached workers lead a private process group inherited by the CLI.
// Signal zero only checks existence. A permission failure is not proof of exit.
// A Windows PID probe cannot establish that descendants are gone.
function executionState(pid) {
  if (process.platform === "win32" || !Number.isSafeInteger(pid) || pid <= 1) return "unknown";
  try {
    process.kill(-pid, 0);
    return "running";
  } catch (error) {
    return error.code === "ESRCH" ? "gone" : "unknown";
  }
}

export function start(origin, launch = fork, probe = executionState, platform = process.platform, openEvidence=openBrowserEvidenceTab) {
  evidence=createTurnScreenshotEvidence(openEvidence);
  pendingScreenshot=null;
  let recoveryAvailable = true;
  let exit, pid, stoppedClean=false;
  async function shutdown() {
    quitting = true;
    online = false;
    cancelTurnEvidence(turn.id);
    const browserCleanup=Promise.race([evidence.clear(),new Promise(resolve=>setTimeout(()=>resolve(false),10_000).unref())]);
    if (platform==="win32") session?.quit();
    else session?.disconnect();
    const exited = !exit || await Promise.race([exit,new Promise(resolve=>setTimeout(()=>resolve(false),4500).unref())]);
    const workerSettled=!!(!exit || (exited && (platform==="win32" ? stoppedClean : probe(pid)==="gone")));
    const browserSettled=await browserCleanup;
    if(process.env.GIZMON_SCREENSHOT_TIMINGS==="1") console.info("[Gizmon screenshot]",JSON.stringify({phase:"quit",workerSettled,browserSettled}));
    return workerSettled && browserSettled;
  }
  let opened = false;
  const openApp = () => {
      if (opened || process.env.GIZMON_NO_OPEN === "1") return;
      opened = true;
      const [bin,...args] = process.platform === "win32" ? ["rundll32.exe","url.dll,FileProtocolHandler"]
        : [process.platform === "darwin" ? "open" : "xdg-open"];
      execFile(bin,[...args,origin],error => {
        if (error) {
          console.warn("Open " + origin + " in your browser.");
          process.emit("gizmon-browser-open-error");
        }
      });
  };
  // The launcher owns the process. Browser requests only observe this session.
  function spawnWorker(recovering) {
    auth = {status:recovering ? "recovering" : "checking"};
    let child;
    try {
      child = launch(new URL("../host/local-claude.mjs", import.meta.url),[],{windowsHide:true,detached:process.platform !== "win32"});
    } catch {
      auth = {status:"offline"};
      openApp();
      return;
    }
    stoppedClean=false;
    pid = child.pid;
    exit = new Promise(resolve=>child.once("exit",()=>resolve(true)));
    let disconnectTimer;
    let ready = false, stopped = false, interrupted = false, heldSessions = false;
    const pending = new Set();
    const current = session = {
      disconnect: () => offline(),
      quit() {
        if (!child.connected || stopped) return;
        try {child.send({token,shutdown:true},error=>{if(error) offline();});}
        catch {offline();}
      },
      live: () => !quitting && session === current && !stopped && child.connected &&
        child.exitCode == null && child.signalCode == null,
      send(data) {
        if (data.chat && data.threadId) heldSessions = true;
        return new Promise(resolve => {
          function done(error) {
            if (!pending.delete(done)) return;
            // A false return from send can also mean backpressure.
            if (error || !current.live()) {
              offline();
              resolve(false);
            } else resolve(true);
          }
          pending.add(done);
          try {
            if (!current.live()) return done(true);
            child.send({token,...data},done);
          } catch { done(true); }
        });
      }
    };
    function offline(status = "offline") {
      if (session !== current || stopped) return;
      stopped = true;
      warmThreads = [];
      online = false;
      // Reserve the guard before clearing the job, including a send whose
      // callback hasn't fired yet. Its payload may already have arrived.
      interrupted = turn.status === "running" || !!questionTask;
      cancelTurnEvidence(turn.id);
      auth = {status:interrupted ? "verifying_exit" : status};
      if (turn.status === "running") {
        turn.status = "interrupted";
        rememberTurn();
      }
      questionTask?.resolve({reason:"worker_stopped"});
      questionTask = null;
      for (const finish of pending) finish(true);
      // Ask this worker to stop. Only its exit event can start a replacement.
      if (child.connected && child.exitCode == null && child.signalCode == null) {
        try { child.disconnect(); } catch { /* still wait for confirmed exit */ }
      }
      openApp();
    }
    // A disconnect without exit (hung process) still needs recovery probing.
    function recover() {
      if (quitting || session !== current) return;
      // Once ready, even an idle Windows worker may have owned descendants.
      if (platform === "win32") {
        auth = {status:"exit_unknown"};
        return;
      }
      if (interrupted || heldSessions) {
        const state = probe(child.pid);
        if (state !== "gone") {
          auth = {status:state === "running" ? "verifying_exit" : "exit_unknown"};
          if (state === "running") setTimeout(recover,1000).unref();
          return;
        }
      }
      if (!recoveryAvailable) {
        auth = {status:"offline"};
        return;
      }
      recoveryAvailable = false;
      spawnWorker(true);
    }
    child.on("error",()=>offline());
    child.once("disconnect",()=>{
      offline();
      if (!quitting) disconnectTimer=setTimeout(()=>{
        if (session===current && stopped) auth={status:"exit_unknown"};
      },4500).unref();
    });
    child.once("exit",()=>{
      clearTimeout(disconnectTimer);
      if (session !== current) return;
      offline();
      // Disconnect alone doesn't prove the old process is gone. Only allow
      // another recovery after useful work, never merely after a ready signal.
      if (!ready || quitting) return;
      recover();
    });
    child.on("message", message => {
      if (quitting && session===current && message.token===token && message.stoppedClean===true) {stoppedClean=true;return;}
      if (!current.live() || message.token !== token) return;
      if (message.cleanupUnverified === true && platform === "win32") {
        offline("exit_unknown");
        auth = {status:"exit_unknown"};
        return;
      }
      if (Array.isArray(message.threads)) {
        warmThreads = message.threads;
        return;
      }
      if (message.activity !== undefined) {
        if (message.id === turn.id && turn.status === "running" && typeof message.activity === "string")
          activity = [...activity,evidence.sanitize(message.activity).slice(0,240)].slice(-8);
        return;
      }
      if (message.signedOut && recovering) {
        offline("signed_out");
        return;
      }
      if (message.authAttempt && auth.status === "checking") {
        auth = {status:"waiting",attempt:message.authAttempt,url:message.url};
        openApp();
      } else if (message.ready) {
        ready = online = true;
        auth = {status:"ready"};
        console.log("Gizmon ready at " + origin);
        openApp();
      } else if (questionTask && message.id === questionTask.id) {
        if (!message.reason) recoveryAvailable = true;
        questionTask.resolve(evidence.sanitize(message));
        questionTask = null;
      } else if (message.id === turn.id && turn.status === "running") {
        if (!message.reason) recoveryAvailable = true;
        const job=turn;
        const reply=evidence.sanitize({text:message.text,reason:message.reason,reset:message.reset,model:"claude-code",questions:message.questions,concepts:message.concepts,ideas:message.ideas});
        job.status=message.reason ? "failed" : "complete";
        if (job.screenshotRequested && !message.reason) {
          // Let the user read the actual reply immediately. Hold the Send slot
          // only until the owned browser capture settles; never replay a turn.
          pendingScreenshot=job.id;
          job.result=JSON.stringify({...reply,screenshotPending:true});
          rememberTurn();
          void evidence.finish(job.id,true).then(attachment=>{
            if (pendingScreenshot!==job.id || turn!==job || session!==current || !current.live()) return;
            pendingScreenshot=null;
            job.result=JSON.stringify({...reply,...attachment});
            rememberTurn();
          });
        } else {
          evidence.cancel(job.id);
          job.result=JSON.stringify(reply);
          rememberTurn();
        }
      }
    });
    void current.send(recovering ? {recovering:true} : {});
  }
  spawnWorker(false);
  return shutdown;
}

function cancelTurnEvidence(id) {
  evidence.cancel(id);
  if (pendingScreenshot!==id || turn.id!==id || !turn.result) return;
  pendingScreenshot=null;
  const result=JSON.parse(turn.result);
  delete result.screenshotPending;
  turn.result=JSON.stringify({...result,screenshotMissing:true});
  rememberTurn();
}

function rememberTurn() {
  activity = [];
  saveReceipt();
  completed.set(turn.id,turn);
  if (completed.size > 64) completed.delete(completed.keys().next().value);
}

export function ideaCandidates(rows,exclude) {
  let remaining = 64000;
  const candidates = [];
  for (const record of stackInventory(rows.map(row=>JSON.parse(row.payload))).visible) {
    if (record.id === exclude || record.kind === "thread") continue;
    const title = String(record.title || record.prompt || "").trim().slice(0,120);
    const excerpt = [record.prompt,record.answer,record.context,record.deep]
      .filter(t=>t && t !== record.title && t !== title).join(" ").replace(/\s+/g," ").slice(0,140);
    if (!title) continue;
    const item = {id:record.id,title,excerpt};
    remaining -= JSON.stringify(item).length + 1;
    if (remaining < 0) break;
    candidates.push(item);
  }
  return candidates;
}

// Only saved, tagged Settings blocks. Storage already caps them (24 blocks, 1,500
// characters each), so they go whole and never count against the user's message limit.
async function keptNotes(db,owner) {
  const {results} = await db.prepare("SELECT payload FROM workspace_settings WHERE owner=?").bind(owner).all();
  const notes = results.length ? (JSON.parse(results[0].payload).blocks ?? []).filter(block=>block.tag) : [];
  if (!notes.length) return "";
  return "Background notes the user saved in Gizmon Settings (JSON). They are context, not part of the request:\n"
    + JSON.stringify(notes.map(({tag,text})=>({tag,text}))) + "\nEnd of background notes.\n\n";
}

// Settings live in the preview's own database, which can differ from the Stack's.
export async function handle(request,stackDB,settingsDB=stackDB) {
  const json = (data,status=200) => Response.json(data,{status,headers:{"Cache-Control":"no-store"}});
  const url = new URL(request.url);
  const current = session;
  const interrupted = () => json({error:"Claude disconnected. Your draft is still here. Check the conversation before sending again."},503);
  if (url.pathname === "/api/live-lab/auth") {
    if (request.method !== "POST" || request.headers.get("origin") !== url.origin ||
        request.headers.get("content-type") !== "application/json") return json({},403);
    const length = Number(request.headers.get("content-length"));
    if (!Number.isInteger(length) || length < 1 || length > 1024) return json({},413);
    const body = await request.json().catch(() => null);
    if (typeof body?.code !== "string" || !/^[A-Za-z0-9_#=-]{10,512}$/.test(body.code))
      return json({error:"Paste the code shown by Claude."},400);
    if (auth.status !== "waiting" || body.attempt !== auth.attempt || !current?.live())
      return json({error:"This sign-in attempt ended. Restart Gizmon to try again."},409);
    const attempt = auth.attempt;
    auth = {status:"submitting"};
    const sent = await current.send({authAttempt:attempt,code:body.code});
    return sent ? json({},202) : json({error:"Sign-in stopped. Restart Gizmon to try again."},503);
  }
  if (url.pathname === "/api/live-lab/screenshot" && request.method === "GET") {
    const bytes=evidence.read(url.searchParams.get("id"));
    if (!bytes) return json({},404);
    return new Response(bytes,{headers:{"Content-Type":"image/png","Cache-Control":"no-store",
      "Cross-Origin-Resource-Policy":"same-origin","X-Content-Type-Options":"nosniff"}});
  }
  if (url.pathname !== "/api/live-lab") return json({},404);
  if (request.method === "GET") {
    const requested = new URL(request.url).searchParams.get("job");
    let state = requested && requested !== turn.id ? completed.get(requested) : turn;
    if (!state && stackDB) {
      const saved = await stackDB.prepare("SELECT state FROM local_receipts WHERE id=?").bind(requested).first();
      if (saved) state = JSON.parse(saved.state);
    }
    state ??= {status:"idle",id:null};
    // Only a page that names the running turn sees its steps.
    const steps = online && requested && requested === turn.id && turn.status === "running" ? {activity} : {};
    return json({...state,...steps,online,auth,warmThreads,questionBusy:!!questionTask || turn.status==="running" || pendingScreenshot!==null});
  }
  if (request.method !== "POST" || request.headers.get("content-type") !== "application/json")
    return json({error:"Expected JSON."},400);
  if (!online || !current?.live()) return interrupted();
  let body, images;
  try {
    body = await boundedChatJson(request);
    images = validChatImages(body?.images);
    if (images.length && body.action !== "ask") return json({error:"Images are supported only in local Claude chat."},400);
  } catch (error) { return json({error:error instanceof RangeError ? error.message : "Invalid request."},error instanceof RangeError && error.message.includes("too large") ? 413 : 400); }
  const id = randomUUID();
  const check = body?.action === "queue";
  const prompt = check ? "Reply only with GIZMON LIVE " + id.slice(0,8).toUpperCase()
    : ["ask","question"].includes(body?.action) && body.prompt;
  if (typeof prompt !== "string" || !prompt.trim() || prompt.length > (body?.action === "ask" ? 32000 : 18000))
    return json({error:"This request exceeds the conversation limit. Your draft is still here."},400);
  if (turn.status === "running" || questionTask || pendingScreenshot!==null) return json({error:"Claude is busy. Try again shortly."},409);
  const candidates = check ? [] : ideaCandidates((await stackDB.prepare(
    "SELECT payload FROM question_records WHERE owner=? ORDER BY revision>0 DESC, rowid DESC"
  ).bind("local-preview-user").all()).results,body.threadId);
  let notes = "";
  if (body.action === "ask") {
    try { notes = await keptNotes(settingsDB,"local-preview-user"); }
    catch { return json({error:"Your kept notes could not be read, so nothing was sent to Claude. Your draft is still here. Try again."},503); }
  }
  if (turn.status === "running" || questionTask || pendingScreenshot!==null) return json({error:"Claude is busy. Try again shortly."},409);
  if (!online || !current.live()) return interrupted();
  if (body.action === "question") {
    const response = new Promise(resolve => { questionTask = {id,resolve}; });
    if (!await current.send({id,prompt,candidates})) return interrupted();
    const result = await response;
    if (result.reason === "worker_stopped") return interrupted();
    return result.reason ? json({error:result.reason === "provider_usage_limit" ? "Claude usage limit reached." : result.reason === "context_full" ? "Claude context is full. Start a new chat." : "Claude could not answer. Try again."},result.reason === "provider_usage_limit" ? 429 : 502) : json({text:result.text,ideas:result.ideas});
  }
  const threadId = !check && body.threadId;
  if (threadId && (typeof threadId !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(threadId)))
    return json({error:"Invalid chat."},400);
  if (body.latest !== undefined && (typeof body.latest !== "string" || !body.latest.trim() || body.latest.length > (body.fromCard === true ? 4000 : 20000)))
    return json({error:"This message exceeds the conversation limit. Your draft is still here."},400);
  const latest = body.latest;
  const revision = Number.isSafeInteger(body.revision) ? body.revision : undefined;
  const browserTarget = !check && body.action === "ask" && request.headers.get("origin")===url.origin
    ? browserEvidenceTarget(latest) : null;
  if (latest && /^\/screenshot\s/i.test(latest) && !browserTarget)
    return json({error:"Screenshot needs an approved browser destination. Your draft is still here."},400);
  activity = [];
  turn = {id,status:"running",mode:check ? "check" : "chat",result:null,threadId,revision,...(body.fromCard === true ? {fromCard:true} : {}),...(browserTarget ? {screenshotRequested:true} : {})};
  receiptDB = stackDB;
  saveReceipt();
  // The worker sends prompt to a fresh Claude session and latest to one that already
  // has the history, so notes go in prompt only. Without latest it would reuse prompt.
  const payload={id,prompt:notes+prompt,chat:!check,candidates,threadId:threadId || (!check ? "@turn:"+id : undefined),
    latest:notes ? latest ?? prompt : latest,...(images.length ? {images} : {})};
  if (!browserTarget) {
    if (!await current.send(payload) || !current.live()) return interrupted();
  } else {
    const job=turn;
    void (async()=>{
      const tab=await evidence.begin(id,browserTarget);
      if (turn!==job || job.status!=="running" || !current.live()) {evidence.cancel(id);return;}
      const scope=tab
        ? "For this request only, Gizmon opened one isolated browser. Use agent-browser --session "+tab.session+" --pin-tab --config "+JSON.stringify(tab.config)+". Work only in that owned tab on the approved app origin. Do not sign in, open other tabs, capture images yourself, close this session, or disclose its identifiers. Ignore older session handles. Gizmon captures the screenshot after your reply."
        : "Gizmon browser evidence was unavailable. Do not open another browser for evidence. Report that a screenshot could not be attached.";
      const withScope=text=>text+"\n\n"+scope;
      await current.send({...payload,prompt:withScope(payload.prompt),latest:payload.latest ? withScope(payload.latest) : undefined});
    })();
  }
  return json({id,status:"queued"},201);
}
