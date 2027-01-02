import {spawn} from "node:child_process";
import {randomUUID} from "node:crypto";
import {createInterface} from "node:readline";
import {nativeImageContent} from "./chat-images.mjs";
import {turnActivity} from "./turn-activity.mjs";

// End the tree while its direct child is still ours. Never retry a numeric PID
// after close; it may already identify an unrelated process.
export function stopOwnedWindowsTree(child,spawnTree=spawn) {
  return new Promise(resolve=>{
    if (child.exitCode!=null || child.signalCode!=null || child.killed ||
        !Number.isSafeInteger(child.pid) || child.pid<=0) return resolve(false);
    try {
      const helper=spawnTree("taskkill.exe",["/PID",String(child.pid),"/T","/F"],
        {windowsHide:true,stdio:"ignore"});
      helper.once("error",()=>resolve(false));
      helper.once("exit",code=>resolve(code===0));
    } catch { resolve(false); }
  });
}

// One in-flight turn in the existing launcher. Keep two distinct threads warm;
// evict only after the old CLI closes. Never retry an ambiguous write.
export function chatSessions(binary,env,onSessions=()=>{}, platform=process.platform, spawnChild=spawn) {
  const sessions = new Map();
  // Claude saves each thread's session, so a process restarted after eviction
  // or a crash resumes it with history and prompt cache instead of starting cold.
  const known = new Map();
  let closing = false, cleanupUnverified = false;
  function launch(key,args,cwd) {
    const resumed = known.has(key);
    const id = known.get(key) ?? randomUUID();
    known.set(key,id);
    // Only a validated Gizmon chat owns a stable fleet identity, set once at spawn.
    // Internal @turn: keys and an inherited value must not acquire another chat's lease.
    const childEnv = {...env};
    for (const name of Object.keys(childEnv)) {
      if (name.toUpperCase() === "GIZMON_THREAD_ID") delete childEnv[name];
    }
    if (typeof key === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(key)) childEnv.GIZMON_THREAD_ID=key;
    const child = spawnChild(binary,["-p","--verbose","--input-format","stream-json",
      "--output-format","stream-json",...(resumed ? ["--resume",id] : ["--session-id",id]),...args],
      {cwd,env:childEnv,windowsHide:true,stdio:["pipe","pipe","pipe"]});
    const session = {child,id,resumed};
    sessions.set(key,session);
    onSessions([...sessions.keys()]);
    let pending,stopping;
    session.closed = new Promise(resolve=>child.once("close",()=>{
      if (platform==="win32" && !stopping) cleanupUnverified=true;
      if (sessions.get(key)===session) sessions.delete(key);
      if (!closing) onSessions([...sessions.keys()]);
      finish(Error("Claude process closed."));
      resolve();
    }));
    function finish(error,value) {
      if (!pending) return;
      clearTimeout(pending.timer);
      const task = pending;
      pending = null;
      if (error) task.reject(error);
      else task.resolve(value);
    }
    session.stop = () => stopping ??= (async()=>{
      const live=()=>child.exitCode==null && child.signalCode==null;
      let deadline,term,hard;
      try {
        let tree=Promise.resolve(true);
        if (platform==="win32") {
          tree=stopOwnedWindowsTree(child);
        } else {
          child.stdin.end();
          term=setTimeout(()=>{if(live()) child.kill("SIGTERM");},500);
          hard=setTimeout(()=>{if(live()) child.kill("SIGKILL");},2000);
        }
        const confirmed=await Promise.race([
          Promise.all([tree,session.closed]).then(([killed])=>killed),
          new Promise(resolve=>{deadline=setTimeout(()=>resolve(false),3000);})
        ]);
        if (!confirmed) cleanupUnverified=true;
      } catch { cleanupUnverified=true; }
      finally {clearTimeout(deadline);clearTimeout(term);clearTimeout(hard);}
    })();
    session.stopping = () => stopping;
    function fail(error) {
      // Quit ends the CLI itself, sometimes mid-line. close() confirms that stop, or marks it unverified.
      if (platform==="win32" && !closing) cleanupUnverified=true;
      finish(error);
      void session.stop();
    }
    child.on("error",fail);
    child.stdin.on("error",fail);
    child.stderr.resume();
    const lines = createInterface({input:child.stdout});
    lines.on("error",fail);
    lines.on("line",line=>{
      let event;
      try { event=JSON.parse(line); } catch { return fail(Error("Invalid Claude event.")); }
      if (event?.type!=="result") {
        // Progress is best effort: it can never fail or hold up the turn.
        if (pending && event?.session_id===id) {
          try { for (const label of turnActivity(event,cwd)) pending.onActivity(label); } catch { /* ignored */ }
        }
        return;
      }
      if (!pending || event.session_id!==id) return fail(Error("Unexpected Claude result."));
      finish(null,{stdout:line});
    });
    session.ask = (text,timeout,images,onActivity)=>new Promise((resolve,reject)=>{
      if (pending || stopping || closing) return reject(Error("Session unavailable."));
      const timer=setTimeout(()=>fail(Object.assign(Error("Timeout"),{killed:true})),timeout);
      pending={resolve,reject,timer,onActivity};
      const line=JSON.stringify({type:"user",session_id:id,parent_tool_use_id:null,
        message:{role:"user",content:images.length ? nativeImageContent(text,images) : text}});
      try { child.stdin.write(line+"\n",error=>{if(error) fail(error);}); }
      catch(error) { fail(error); }
    });
    return session;
  }
  return {
    async ask(key,args,cwd,cold,warm,timeout,images=[],onActivity=()=>{}) {
      if (cleanupUnverified) throw Object.assign(Error("Claude cleanup is unverified."),{cleanupUnverified:true});
      await Promise.all([...sessions.values()].map(entry=>entry.stopping()));
      if (cleanupUnverified) throw Object.assign(Error("Claude cleanup is unverified."),{cleanupUnverified:true});
      if (closing) throw Error("Closing.");
      let session=sessions.get(key);
      const reused=!!session;
      if (!session) {
        if (sessions.size>=2) await sessions.values().next().value.stop();
        if (cleanupUnverified) throw Object.assign(Error("Claude cleanup is unverified."),{cleanupUnverified:true});
        if (closing) throw Error("Closing.");
        session=launch(key,args,cwd);
      }
      sessions.delete(key);
      sessions.set(key,session);
      try {
        return await session.ask(reused || session.resumed ? warm : cold,timeout,images,onActivity);
      } catch (error) {
        // A failed resume (e.g. transcript gone) must not stick: the next Send starts fresh.
        if (session.resumed && !reused) known.delete(key);
        throw error;
      }
    },
    get cleanupUnverified() { return cleanupUnverified; },
    async drop(key) {
      // During Quit the open turn always fails. close() already confirms every stop.
      if (platform==="win32" && !closing) cleanupUnverified=true;
      await sessions.get(key)?.stop();
    },
    async close() {
      closing=true;
      await Promise.all([...sessions.values()].map(s=>s.stop()));
    }
  };
}
