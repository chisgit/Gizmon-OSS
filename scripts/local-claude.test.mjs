import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { fork } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { connect, claudeEnvironment, createTurnMetrics, stopSingle, trackSingleChildren } from "../host/local-claude.mjs";

const token = "1".repeat(64);
function channel() {
  const bus = new EventEmitter();
  bus.send = data => bus.emit("response",data);
  return bus;
}

function singleFixture(pid=1234) {
  const child=Object.assign(new EventEmitter(),{pid,exitCode:null,signalCode:null,killed:false});
  const close=(code,signal=null)=>{
    child.exitCode=code;child.signalCode=signal;
    child.emit("close",code,signal);
  };
  return {child,close};
}

test("Windows one-shot Quit needs both tree confirmation and direct close",async()=>{
  for (const [treeResult,closes,expected] of [[true,true,true],[false,true,false],[true,false,false],[null,true,false],[false,false,false]]) {
    const fixture=singleFixture(),owner=trackSingleChildren("win32");
    const owned=owner.track(fixture.child);
    let calls=0;
    const quit=stopSingle(owned,"win32",child=>{
      calls++;
      assert.equal(child,fixture.child);
      if (closes) queueMicrotask(()=>fixture.close(null,"SIGTERM"));
      return treeResult===null ? new Promise(()=>{}) : Promise.resolve(treeResult);
    },10);
    assert.equal(await quit,expected);
    assert.equal(calls,1);
    // End the synthetic ownership record without leaking an unresolved fixture.
    if (!closes) fixture.close(null,"SIGTERM");
  }
  const fixture=singleFixture(),owner=trackSingleChildren("win32");
  const owned=owner.track(fixture.child);
  assert.equal(await stopSingle(owned,"win32",()=>{throw Error("refused");},10),false);
  fixture.close(null,"SIGTERM");
});

test("Windows one-shot cleanup uncertainty survives replacement, normal exit 1 does not latch",async()=>{
  const owner=trackSingleChildren("win32");
  const auth=singleFixture();
  const normal=owner.track(auth.child);
  auth.close(1);
  owner.noteFailure(normal,true);
  assert.equal(owner.cleanupUnverified,false);
  assert.equal(await stopSingle(normal,"win32",()=>{throw Error("stale PID");},10),true);
  for (const [code,signal,killed] of [[null,"SIGKILL",false],[null,null,false],[1,null,true]]) {
    const tracker=trackSingleChildren("win32"),crash=singleFixture();
    const abandoned=tracker.track(crash.child);
    crash.child.killed=killed;
    crash.close(code,signal);
    assert.equal(tracker.cleanupUnverified,true);
    let attempts=0;
    const stopped=await stopSingle(abandoned,"win32",()=>{attempts++;return true;},10);
    assert.equal(stopped,false);
    assert.equal(attempts,0);
    const replacement=singleFixture();
    tracker.track(replacement.child);replacement.close(0);
    assert.equal(tracker.cleanupUnverified,true);
  }
  const prior=singleFixture(),later=singleFixture(),sticky=trackSingleChildren("win32");
  sticky.track(prior.child);sticky.track(later.child);
  prior.close(null,"SIGTERM");later.close(0);
  assert.equal(sticky.cleanupUnverified,true);
  const unclassified=singleFixture(),owned=owner.track(unclassified.child);
  unclassified.close(2);
  owner.noteFailure(owned);
  assert.equal(owner.cleanupUnverified,true);
  const missing=singleFixture(0),fresh=trackSingleChildren("win32");
  const noProcess=fresh.track(missing.child);missing.close(null);fresh.noteFailure(noProcess);
  assert.equal(fresh.cleanupUnverified,false);
});

test("local worker confirms browser login before ready and accepts only paired messages",async () => {
  const bus = channel();
  const calls = [];
  let loggedIn = false;
  const ready = once(bus,"response");
  const task = connect(bus,async (args,timeout,input) => {
    calls.push({args,input});
    if (args[1] === "login") loggedIn = true;
    if (!loggedIn) throw Object.assign(Error(),{code:1});
    return {stdout:JSON.stringify({loggedIn,result:"hello"})};
  });
  bus.emit("message",{token});
  await task;
  assert.deepEqual(await ready,[{token,ready:true}]);
  assert.deepEqual(calls.map(c=>c.args),[["auth","status"],["auth","login"],["auth","status"]]);
  bus.emit("message",{token:"wrong",id:"1",prompt:"ignored"});
  assert.equal(calls.length,3);
  const response = once(bus,"response");
  const prompt = "hello & echo 123";
  bus.emit("message",{token,id:"2",prompt});
  assert.deepEqual(await response,[{token,id:"2",text:"hello"}]);
  assert.equal(calls[3].args[0],"-p");
  assert.equal(calls[3].input,prompt);
  assert.ok(!calls[3].args.includes(prompt));
  assert.ok(!JSON.stringify(calls).includes(token));
});

test("existing Claude login skips browser login and failed turns are never replayed",async () => {
  const bus = channel();
  const calls = [];
  const task = connect(bus,async args => {
    calls.push(args.slice(0,2).join(' '));
    if (args[0] === "-p") throw Error("private diagnostic");
    return {stdout:'{"loggedIn":true,"authMethod":"claude.ai"}'};
  });
  bus.emit("message",{token});
  await task;
  const response = once(bus,"response");
  bus.emit("message",{token,id:"3",prompt:"test"});
  assert.deepEqual(await response,[{token,id:"3",reason:"provider_error"}]);
  assert.deepEqual(calls,["auth status","-p --output-format"]);
});

test("unconfirmed login cannot enable chat",async () => {
  const bus = channel();
  const task = connect(bus,async () => ({stdout:'{"loggedIn":false}'}));
  bus.emit("message",{token});
  await assert.rejects(task,/not confirmed/);
  assert.equal(bus.listenerCount("message"),0);
});

test("Orca profile reset preserves user overrides and leaves parent untouched", () => {
  const source = Object.freeze({CLAUDE_CONFIG_DIR:"Injected", ORCA_CLAUDE_INJECTED_CONFIG_DIR:"injected",
    ORCA_CLAUDE_PROFILE_POINTER:"pointer", ORCA_CLAUDE_USER_CONFIG_DIR:"original"});
  const env = claudeEnvironment(source);
  assert.equal(env.CLAUDE_CONFIG_DIR,"original");
  assert.ok(!Object.keys(env).some(key => key.startsWith("ORCA_CLAUDE_")));
  assert.equal(claudeEnvironment({...source,ORCA_CLAUDE_USER_CONFIG_DIR:""}).CLAUDE_CONFIG_DIR,undefined);
  assert.equal(claudeEnvironment({...source,CLAUDE_CONFIG_DIR:"custom"}).CLAUDE_CONFIG_DIR,"custom");
  const oneShot=claudeEnvironment({GIZMON_THREAD_ID:"other-chat",gizmon_thread_id:"case-variant"});
  assert.equal(oneShot.GIZMON_THREAD_ID,undefined);
  assert.equal(oneShot.gizmon_thread_id,undefined);
});

test("Claude workers disable automatic account connectors without changing parent config", () => {
  const source = Object.freeze({CLAUDE_CONFIG_DIR:"existing", ENABLE_CLAUDEAI_MCP_SERVERS:"true",
    enable_claudeai_mcp_servers:"true", PATH:"local-tools"});
  const env = claudeEnvironment(source);
  assert.equal(env.ENABLE_CLAUDEAI_MCP_SERVERS,"false");
  assert.equal(claudeEnvironment({}).ENABLE_CLAUDEAI_MCP_SERVERS,"false");
  assert.equal(env.enable_claudeai_mcp_servers,undefined);
  assert.equal(env.CLAUDE_CONFIG_DIR,"existing");
  assert.equal(env.PATH,"local-tools");
  assert.equal(source.ENABLE_CLAUDEAI_MCP_SERVERS,"true");
  assert.equal(source.enable_claudeai_mcp_servers,"true");
});

test("cancelled browser sign-in never falls back to a cached session", async () => {
  const bus = channel();
  const task = connect(bus,async args => {
    if (args[1] === "status") throw Object.assign(Error(),{code:1});
    throw Error("Claude login failed or timed out.");
  });
  bus.emit("message",{token});
  await assert.rejects(task,/login failed/);
  assert.equal(bus.listenerCount("message"),0);
});

test("only direct chat runs with default Claude tools and bypass in the worktree", async () => {
  const bus = channel();
  const calls = [];
  const ready = connect(bus, async (args,timeout,input,cwd) => {
    if (args[0] === "auth") return {stdout:'{"loggedIn":true}'};
    calls.push({args,timeout,input,cwd});
    return {stdout:'{"result":"ok"}'};
  });
  bus.emit("message",{token});
  await ready;
  for (const props of [{chat:true},{chat:false},{candidates:[{id:"1"}]},{chat:"true"}]) {
    const reply = once(bus,"response");
    bus.emit("message",{token,id:"job",prompt:"inspect git status",...props});
    await reply;
  }
  const [chat,...background] = calls;
  const option = (args,key) => args[args.indexOf(key)+1];
  assert.equal(option(chat.args,"--settings"),'{"disableClaudeAiConnectors":true}');
  assert.equal(option(chat.args,"--permission-mode"),"bypassPermissions");
  assert.equal(option(chat.args,"--tools"),"default");
  assert.equal(chat.timeout,1800000);
  assert.equal(chat.cwd, (await import("node:url")).fileURLToPath(new URL("../",import.meta.url)));
  assert.equal(chat.input,"inspect git status");
  const previous=process.env.GIZMON_WORK_DIR;
  try {
    process.env.GIZMON_WORK_DIR=tmpdir();
    const reply=once(bus,"response");
    bus.emit("message",{token,id:"npm-job",prompt:"test npm work folder",chat:true});
    await reply;
    assert.equal(calls.at(-1).cwd,tmpdir());
  }finally {
    if(previous===undefined) delete process.env.GIZMON_WORK_DIR;
    else process.env.GIZMON_WORK_DIR=previous;
  }
  for (const {args,timeout} of background) {
    assert.equal(option(args,"--settings"),'{"disableClaudeAiConnectors":true}');
    assert.equal(option(args,"--tools"),"");
    assert.equal(option(args,"--permission-mode"),"dontAsk");
    assert.ok(args.includes("--strict-mcp-config"));
    assert.equal(timeout,90000);
  }
});

test("fallback forwards only one code for the active login and still checks Claude status", async () => {
  const bus = channel(), forwarded = [];
  let resume;
  const status = once(bus,"response");
  let online = false;
  const connecting = connect(bus,async (args,_time,_input,_cwd,login)=>{
    if (args[1] === "status") {
      if (!online) throw Object.assign(Error(),{code:1});
      return {stdout:'{"loggedIn":true,"authMethod":"claude.ai"}'};
    }
    return new Promise(resolve=>{
      resume=()=>{online=true;resolve();};
      login.waiting(code=>forwarded.push(code));
    });
  });
  bus.emit("message",{token});
  const [{authAttempt}] = await status;
  const mockCode = "sample-token#sample-state";
  for (const parts of [{token:"wrong"},{authAttempt:"stale"},{code:"invalid\ncode"},{},{}])
    bus.emit("message",{token,authAttempt,code:mockCode,...parts});
  assert.deepEqual(forwarded,[mockCode]);
  const ready = once(bus,"response");
  resume();
  await connecting;
  assert.deepEqual(await ready,[{token,ready:true}]);
});

test("usage-limit failures carry only a classified reason and a safe reset time",async()=>{
  const notice="You've hit your limit · resets 10:30pm (America/Toronto)";
  const json=JSON.stringify({is_error:true,result:notice+" PRIVATE-DETAIL-NOT-FOR-UI"});
  const failed=result=>({stdout:JSON.stringify({is_error:true,result})});
  const cases=[
    [{stdout:json},null,{reason:"provider_usage_limit",reset:"10:30 pm (America/Toronto)"}],
    [failed("You've hit your 5-hour limit · resets 9:30pm (America/New_York)"),null,{reason:"provider_usage_limit",reset:"9:30 pm (America/New_York)"}],
    [null,Object.assign(Error("exit 1"),failed("You've hit your 5-hour limit · resets 9:30pm (America/New_York)")),{reason:"provider_usage_limit",reset:"9:30 pm (America/New_York)"}],
    [failed("You've hit your weekly limit · resets Dec 13, 7pm (America/New_York)"),null,{reason:"provider_usage_limit",reset:"Dec 13, 7 pm (America/New_York)"}],
    [failed("You've hit your org's monthly spend limit"),null,{reason:"provider_usage_limit"}],
    [failed("You've hit your rate limit exceeded"),null,{reason:"provider_busy"}],
    [failed("Tool failed: the form says you've hit your 500-character limit"),null,{reason:"provider_error"}],
    [null,Object.assign(Error("exit 1"),{stdout:'{"type":"assistant","text":"You\'ve hit your 5-hour limit"}\n{"cut'}),{reason:"provider_error"}],
    [{stdout:JSON.stringify({result:"You've hit your 5-hour limit · resets 9:30pm is what the CLI prints."})},null,{text:"You've hit your 5-hour limit · resets 9:30pm is what the CLI prints."}],
    [{stdout:JSON.stringify({is_error:true,result:"Prompt is too long"})},null,{reason:"context_full"}],
    [null,Object.assign(Error("exit 1"),{stdout:JSON.stringify({is_error:true,result:"Prompt is too long"})}),{reason:"context_full"}],
    [{stdout:JSON.stringify({result:"Prompt is too long is the phrase"})},null,{text:"Prompt is too long is the phrase"}],
    [null,Object.assign(Error("private error"),{stdout:json}),{reason:"provider_usage_limit",reset:"10:30 pm (America/Toronto)"}],
    [null,Object.assign(Error("private error"),{stderr:"API Error: 429 rate_limit_error"}),{reason:"provider_busy"}],
    [null,Object.assign(Error("killed"),{killed:true,stdout:json}),{reason:"timeout"}],
    [{stdout:'{"result":"The phrase usage limit was in the prompt."}'},null,{text:"The phrase usage limit was in the prompt."}]
  ];
  for (const [reply,error,expected] of cases) {
    const bus=channel();
    const ready=connect(bus,async args=>{
      if(args[0]==="auth")return {stdout:'{"loggedIn":true,"authMethod":"claude.ai"}'};
      if(error)throw error;
      return reply;
    });
    bus.emit("message",{token});
    await ready;
    const result=once(bus,"response");
    bus.emit("message",{token,id:"limited",prompt:"test"});
    assert.deepEqual(await result,[{token,id:"limited",...expected}]);
  }
});

test("opt-in metrics classify completed and failed turns without logging content",async t=>{
  const dir = await mkdtemp(join(tmpdir(),"gizmon-timings-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file = join(dir,"timings.log");
  const bus = channel();
  const task = connect(bus,async (args,_timeout,input)=>{
    if (args[0]==="auth") return {stdout:'{"loggedIn":true}'};
    if (input==="PRIVATE-FAIL") throw Object.assign(Error("PRIVATE-ERROR"),{killed:true});
    if (input==="PRIVATE-INCOMPLETE") return new Promise(()=>{});
    return {stdout:'{"result":"PRIVATE-REPLY"}'};
  },createTurnMetrics(file));
  bus.emit("message",{token});
  await task;
  for (const [prompt,expected] of [["PRIVATE-PROMPT",{text:"PRIVATE-REPLY"}],["PRIVATE-FAIL",{reason:"timeout"}]]) {
    const reply = once(bus,"response");
    bus.emit("message",{token,id:"PRIVATE-ID",prompt});
    assert.deepEqual(await reply,[{token,id:"PRIVATE-ID",...expected}]);
  }
  bus.emit("message",{token,id:"PRIVATE-ID",prompt:"PRIVATE-INCOMPLETE"});
  let raw = "";
  for (let i=0; i<100; i++) {
    raw = await readFile(file,"utf8").catch(error=>{
      if (error.code==="ENOENT") return "";
      throw error;
    });
    if (raw.trim().split("\n").length>=6) break;
    await delay(10);
  }
  assert.doesNotMatch(raw,/PRIVATE|1111111111111111/);
  const [ready,start,done,failedStart,failed,incomplete] = raw.trim().split("\n").map(JSON.parse);
  assert.deepEqual(ready,{event:"worker_ready"});
  assert.deepEqual(start,{event:"turn_start",seq:1,kind:"text-only"});
  assert.deepEqual(failedStart,{event:"turn_start",seq:2,kind:"text-only"});
  assert.deepEqual(incomplete,{event:"turn_start",seq:3,kind:"text-only"});
  for (const [entry,seq,outcome] of [[done,1,"ok"],[failed,2,"timeout"]]) {
    assert.deepEqual(Object.keys(entry).sort(),["cliElapsedMs","elapsedMs","event","outcome","seq"]);
    assert.equal(entry.event,"turn_end");
    assert.equal(entry.seq,seq);
    assert.equal(entry.outcome,outcome);
    assert.ok(Number.isInteger(entry.cliElapsedMs) && entry.cliElapsedMs>=0);
    assert.ok(Number.isInteger(entry.elapsedMs) && entry.elapsedMs>=entry.cliElapsedMs);
  }
});

test("one-shot typed quota stays usable; abnormal exit blocks Windows dispatch and clean Quit",{timeout:12000},async t=>{
  const dir=await mkdtemp(join(tmpdir(),"gizmon-one-shot-quit-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const cli=join(dir,"fixture.cjs"),preload=join(dir,"preload.cjs"),calls=join(dir,"calls");
  await writeFile(cli,`const fs=require("node:fs");
    if(process.argv[2]==="auth"){console.log('{"loggedIn":true,"authMethod":"claude.ai"}');return;}
    const prompt=fs.readFileSync(0,"utf8");
    fs.appendFileSync(${JSON.stringify(calls)},prompt+"\\n");
    if(prompt==="quota"){console.log(JSON.stringify({is_error:true,result:"You've hit your 5-hour limit"}));process.exitCode=1;}
    else if(prompt==="crash")process.exitCode=2;
    else console.log(JSON.stringify({result:"reply"}));`);
  await writeFile(preload,`const cp=require("node:child_process"),{promisify}=require("node:util");
    const {execFile}=cp,run=execFile[promisify.custom],cli=${JSON.stringify(cli)};
    cp.execFile=()=>{throw Error("unexpected execFile");};
    cp.execFile[promisify.custom]=(bin,args,opts)=>run(process.execPath,[cli,...args],opts);
    require("node:module").syncBuiltinESMExports();`);
  const child=fork(new URL("../host/local-claude.mjs",import.meta.url),{
    execArgv:["--require",preload],stdio:["ignore","ignore","ignore","ipc"],
    env:{...process.env,HOME:dir,USERPROFILE:dir,GIZMON_CLAUDE_BIN:"fixture-claude",GIZMON_WORKER_LOG:""}
  });
  t.after(()=>{if(child.connected)child.disconnect();});
  let acknowledged=false;
  child.on("message",message=>{if(message.stoppedClean===true)acknowledged=true;});
  const exited=once(child,"exit");
  const request=async message=>{
    const response=once(child,"message");
    child.send({token,...message});
    return await Promise.race([response.then(([reply])=>reply),
      exited.then(()=>{throw Error("worker exited before reply");})]);
  };
  assert.deepEqual(await request({}),{token,ready:true});
  assert.deepEqual(await request({id:"quota",prompt:"quota"}),{token,id:"quota",reason:"provider_usage_limit"});
  assert.deepEqual(await request({id:"next",prompt:"next"}),{token,id:"next",text:"reply"});
  assert.deepEqual(await request({id:"crash",prompt:"crash"}),{token,id:"crash",reason:"provider_error"});
  const windows=process.platform==="win32";
  const blocked=await request({id:"after",prompt:"after"});
  assert.deepEqual(blocked,windows ? {token,id:"after",cleanupUnverified:true} : {token,id:"after",text:"reply"});
  if (windows) assert.deepEqual(await request({id:"warm",prompt:"must not spawn",chat:true,threadId:"warm"}),{token,id:"warm",cleanupUnverified:true});
  assert.deepEqual((await readFile(calls,"utf8")).trim().split("\n"),windows ? ["quota","next","crash"] : ["quota","next","crash","after"]);
  child.send({token,shutdown:true});
  assert.deepEqual(await exited,[0,null]);
  assert.equal(acknowledged,!windows);
});

test("worker persists sanitized shutdown and startup failure records before exit",{timeout:10000},async t=>{
  const dir = await mkdtemp(join(tmpdir(),"gizmon-worker-lifecycle-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const auth = join(dir,"auth");
  const worker = new URL("../host/local-claude.mjs",import.meta.url);
  for (const fails of [false,true]) {
    const file = join(dir,fails ? "failed.log" : "stopped.log");
    await writeFile(auth,fails
      ? 'console.error("PRIVATE_AUTH_ERROR"); process.exitCode = 2;'
      : 'console.log(\'{"loggedIn":true}\');');
    const child = fork(worker,{
      execArgv:[],
      env:{...process.env,HOME:dir,USERPROFILE:dir,GIZMON_CLAUDE_BIN:process.execPath,GIZMON_WORKER_LOG:file},
      stdio:["ignore","ignore","ignore","ipc"]
    });
    t.after(()=>{ if (child.exitCode === null && child.signalCode === null) child.kill(); });
    const exited = once(child,"exit");
    const ready = fails ? undefined : once(child,"message");
    child.send({token});
    if (!fails) {
      const [message] = await ready;
      assert.deepEqual(message,{token,ready:true});
      child.disconnect();
    }
    assert.deepEqual(await exited,[fails ? 1 : 0,null]);
    const records = (await readFile(file,"utf8")).trim().split("\n").map(JSON.parse);
    assert.deepEqual(records,fails ? [{event:"worker_start_failed"}] : [
      {event:"worker_ready"},
      {event:"worker_stop",reason:"disconnect"}
    ]);
  }
});

test("existing opt-in log is untouched and reports refusal only once",async t=>{
  assert.equal(createTurnMetrics(undefined),undefined);
  const dir = await mkdtemp(join(tmpdir(),"gizmon-existing-timings-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file = join(dir,"timings.log");
  await writeFile(file,"existing log\n");
  let warn, warnings = 0;
  const notified = new Promise(resolve=>{ warn=resolve; });
  const write = createTurnMetrics(file,()=>{ warnings++; warn(); });
  write({event:"turn_start",seq:1,kind:"chat"});
  write({event:"turn_start",seq:2,kind:"chat"});
  await notified;
  write({event:"turn_start",seq:3,kind:"chat"});
  assert.equal(warnings,1);
  assert.equal(await readFile(file,"utf8"),"existing log\n");
});

for (const mode of ["real","unconfirmed"])
  test(mode==="real" ? "Native cold Quit reaps the owned login subprocess before the worker exits"
    : "Windows cold Quit stays unverified when taskkill closes the child but reports failure",
  {skip:mode!=="real" && process.platform!=="win32" ? "Native Windows taskkill failure" : false,timeout:12000},async t=>{
    const prior=process.env.GIZMON_NO_OPEN;
    process.env.GIZMON_NO_OPEN="1";
    t.after(()=>{if(prior==null)delete process.env.GIZMON_NO_OPEN;else process.env.GIZMON_NO_OPEN=prior;});
    const dir = await mkdtemp(join(tmpdir(),"gizmon-worker-login-quit-"));
    t.after(()=>rm(dir,{recursive:true,force:true}));
    const marker=join(dir,"login-closed"), pidFile=join(dir,"login-pid"), preload=join(dir,"preload.cjs");
    await writeFile(join(dir,"auth"),`const fs=require("node:fs");
      if(process.argv[2]==="status"){console.log('{"loggedIn":false}');process.exitCode=1;}
      else {fs.writeFileSync(${JSON.stringify(pidFile)},String(process.pid));console.log("Paste code here if prompted");setInterval(()=>{},1000);setTimeout(()=>process.exit(1),10000);}`);
    await writeFile(preload,`const cp=require("node:child_process"),fs=require("node:fs");
      const spawn=cp.spawn;
      cp.spawn=(bin,args,opts)=>{
        if(bin==="taskkill.exe" && ${JSON.stringify(mode)}==="unconfirmed")
          return spawn(process.execPath,["-e","require('node:child_process').spawnSync('taskkill.exe',"+JSON.stringify(args)+");process.exit(1)"],opts);
        const child=spawn(bin,args,opts);
        if(bin===process.execPath && args[0]==="auth" && args[1]==="login")
          child.once("close",()=>fs.writeFileSync(${JSON.stringify(marker)},"closed"));
        return child;
      };
      require("node:module").syncBuiltinESMExports();`);
    const {start,handle}=await import("./local-claude.mjs?cold-quit-"+mode);
    let worker;
    const quit=start("fixture",(file,args,options)=>worker=fork(file,args,{
      ...options,execArgv:["--require",preload],stdio:["ignore","ignore","ignore","ipc"],
      env:{...process.env,HOME:dir,USERPROFILE:dir,GIZMON_CLAUDE_BIN:process.execPath,GIZMON_WORKER_LOG:""}
    }),undefined,process.platform);
    t.after(()=>{if(worker.connected)worker.disconnect();});
    const url="http://127.0.0.1/api/live-lab";
    let waiting=false;
    for(let i=0;i<200;i++){
      const state=await (await handle(new Request(url))).json();
      if(state.auth.status==="waiting"){waiting=true;break;}
      await delay(20);
    }
    assert.equal(waiting,true,"controlled login child reached its waiting state");
    const pid=Number(await readFile(pidFile,"utf8"));
    process.kill(pid,0);
    const result=await quit();
    // This marker comes from the login ChildProcess close event in the
    // worker itself, not just from an eventual ESRCH probe in the launcher.
    assert.equal(await readFile(marker,"utf8"),"closed");
    assert.throws(()=>process.kill(pid,0),{code:"ESRCH"});
    assert.equal(result,mode==="real");
  });
