import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {chatSessions,stopOwnedWindowsTree} from "../host/chat-sessions.mjs";
import {spawn,spawnSync} from "node:child_process";
import {EventEmitter} from "node:events";
import {PassThrough} from "node:stream";

test("Windows tree helper rejects stale ownership and requires successful taskkill",async()=>{
  const child={pid:1234,exitCode:null,signalCode:null,killed:false};
  let launches=0;
  const noSpawn=()=>{launches++;throw Error("unexpected taskkill");};
  for (const state of [{pid:undefined},{pid:0},{pid:-1},{pid:1.5},{exitCode:0},{signalCode:"SIGTERM"},{killed:true}])
    assert.equal(await stopOwnedWindowsTree({...child,...state},noSpawn),false);
  assert.equal(launches,0);
  for (const [event,value,expected] of [["exit",0,true],["exit",1,false],["error",Error("refused"),false]]) {
    const result=await stopOwnedWindowsTree(child,(bin,args,options)=>{
      assert.equal(bin,"taskkill.exe");
      assert.deepEqual(args,["/PID","1234","/T","/F"]);
      assert.deepEqual(options,{windowsHide:true,stdio:"ignore"});
      const helper=new EventEmitter();
      queueMicrotask(()=>helper.emit(event,value));
      return helper;
    });
    assert.equal(result,expected);
  }
  assert.equal(await stopOwnedWindowsTree(child,()=>{throw Error("cannot spawn");}),false);
});

function fixture(t) {
  const cwd=mkdtempSync(join(tmpdir(),"gizmon-stream-"));
  const file=join(cwd,"inert.cjs");
  writeFileSync(file,`#!/usr/bin/env node
    const flag=process.argv.includes("--resume")?"--resume":"--session-id";
    const id=process.argv[process.argv.indexOf(flag)+1];
    let n=0;
    require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
      const event=JSON.parse(line);
      if(event.session_id!==id || event.type!=="user") process.exit(1);
      const text=event.message.content;
      if(text==="hold") return;
      if(text==="crash") process.exit(2);
      console.log(JSON.stringify({type:"assistant"}));
      console.log(JSON.stringify({type:"result",session_id:text==="wrong"?"other":id,
        pid:process.pid,text,n:++n}));
    });
  `,{mode:0o700});
  const changes=[];
  const pool=chatSessions(process.execPath,{PATH:process.env.PATH},keys=>changes.push(keys),process.platform,
    (bin,args,opts)=>spawn(bin,[file,...args],opts));
  t.after(async()=>{await pool.close();rmSync(cwd,{recursive:true,force:true});});
  const ask=async(key,cold,warm,ms=5000)=>JSON.parse((await pool.ask(key,[],cwd,cold,warm,ms)).stdout);
  return {ask,pool,changes};
}

const native={timeout:20000};
const gone=pid=>assert.throws(()=>process.kill(pid,0),{code:"ESRCH"});

test("persistent CLI isolates chats, retains the last two, and closes only owned processes",native,async t=>{
  const {ask,pool}=fixture(t);
  const a=await ask("a","first");
  const b=await ask("b","other");
  const warm=await ask("a","history","next");
  assert.equal(warm.pid,a.pid);
  assert.equal(warm.session_id,a.session_id);
  assert.equal(warm.n,2);
  assert.equal(warm.text,"next");
  assert.notEqual(a.pid,b.pid);
  assert.notEqual(a.session_id,b.session_id);
  const c=await ask("c","third");
  gone(b.pid);
  // An evicted thread resumes its own Claude session with only the new message.
  const restored=await ask("b","saved transcript","new message");
  assert.equal(restored.text,"new message");
  assert.equal(restored.session_id,b.session_id);
  assert.notEqual(restored.pid,b.pid);
  gone(a.pid);
  await pool.close();
  gone(restored.pid);
  gone(c.pid);
  await assert.rejects(ask("c","after shutdown"),/Closing/);
});

test("wrong-session results, CLI failure and timeout are terminal without retry",native,async t=>{
  if(process.platform==="win32") {
    // A failed Windows process cannot prove its descendants are gone. Each fault
    // must fail closed independently; never force the POSIX recovery path.
    for(const [prompt,reason] of [["wrong",/Unexpected Claude result/],["crash",/closed/],["hold",/Timeout/]]) {
      const {ask,pool}=fixture(t);
      await assert.rejects(ask("fault",prompt,prompt,prompt==="hold"?200:5000),reason);
      assert.equal(pool.cleanupUnverified,true);
      await assert.rejects(ask("other","must not start"),/cleanup is unverified/);
      await pool.close();
    }
    return;
  }
  const {ask,pool}=fixture(t);
  await assert.rejects(ask("a","wrong"),/Unexpected Claude result/);
  await pool.drop("a");
  await assert.rejects(ask("b","crash"),/closed/);
  await assert.rejects(ask("c","hold","hold",200),/Timeout/);
  await pool.drop("c");
});

test("launcher quit waits for wrapper exit, reports unknown cleanup, and cannot respawn",async t=>{
  const prior=process.env.GIZMON_NO_OPEN;
  process.env.GIZMON_NO_OPEN="1";
  t.after(()=>{if(prior==null)delete process.env.GIZMON_NO_OPEN;else process.env.GIZMON_NO_OPEN=prior;});
  for (const [platform,state] of [["linux","gone"],["linux","unknown"],["linux","running"],["win32","gone"],["win32","verified"]]) {
    const {start}=await import("./local-claude.mjs?quit="+platform+state);
    const worker=new EventEmitter();
    worker.connected=true;
    worker.disconnect=()=>{worker.connected=false;worker.emit("disconnect");};
    worker.send=({token,shutdown},done)=>{done();if(!shutdown)worker.emit("message",{token,ready:true});
      else if(state==="verified")worker.emit("message",{token,stoppedClean:true});};
    let launches=0;
    const quit=start("fixture",()=>{launches++;return worker;},()=>state,platform);
    const result=quit();
    assert.equal(worker.connected,platform==="win32");
    worker.emit("exit",0);
    assert.equal(await result,platform==="win32" ? state==="verified" : state==="gone");
    assert.equal(launches,1);
  }
});

test("idle provider loss is reported and never launches a replacement on its own",native,async t=>{
  const {ask,pool,changes}=fixture(t);
  const first=await ask("a","first");
  const second=await ask("b","independent");
  process.kill(first.pid,"SIGKILL");
  for (let i=0;i<100 && changes.length<3;i++) await new Promise(resolve=>setTimeout(resolve,10));
  assert.deepEqual(changes,[["a"],["a","b"],["b"]]);
  if(process.platform==="win32") {
    assert.equal(pool.cleanupUnverified,true);
    await assert.rejects(ask("a","saved conversation","new message"),/cleanup is unverified/);
    await assert.rejects(ask("b","independent","second"),/cleanup is unverified/);
    assert.deepEqual(changes,[["a"],["a","b"],["b"]]);
    await pool.close();
    gone(second.pid);
    return;
  }
  // After a crash the thread resumes its saved Claude session in a new process.
  const next=await ask("a","saved conversation","new message");
  assert.equal(next.session_id,first.session_id);
  assert.notEqual(next.pid,first.pid);
  assert.equal(next.text,"new message");
  assert.equal((await ask("b","unexpected","second")).pid,second.pid);
  await pool.close();
});

test("failed resume starts fresh on POSIX; Windows rejects until cleanup is verified",native,async t=>{
  const {ask,pool}=fixture(t);
  if(process.platform==="win32") {
    const first=await ask("a","first");
    await ask("b","other");
    await ask("c","third");
    gone(first.pid);
    await assert.rejects(ask("a","saved conversation","crash"),/closed/);
    assert.equal(pool.cleanupUnverified,true);
    await assert.rejects(ask("a","saved conversation","unexpected"),/cleanup is unverified/);
    await pool.close();
    return;
  }
  const first=await ask("a","first");
  process.kill(first.pid,"SIGKILL");
  await new Promise(resolve=>setTimeout(resolve,100));
  await assert.rejects(ask("a","saved conversation","crash"),/closed/);
  const fresh=await ask("a","saved conversation","unexpected");
  assert.notEqual(fresh.session_id,first.session_id);
  assert.equal(fresh.text,"saved conversation");
});

test("Windows uncertain provider blocks another Send and remains owed to Quit",async()=>{
  let launches=0;
  const child=new EventEmitter();
  child.stdin=new PassThrough();
  child.stdout=new PassThrough();
  child.stderr=new PassThrough();
  child.kill=()=>true;
  const pool=chatSessions("fixture",{},()=>{},"win32",()=>{
    launches++;
    return child;
  });
  const turn=pool.ask("a",[],".","first","next",1000);
  const failed=assert.rejects(turn,/Invalid Claude event/);
  await new Promise(resolve=>setImmediate(resolve));
  child.stdout.write("invalid\n");
  await failed;
  await assert.rejects(pool.ask("other",[],".","fresh","warm",1000),/cleanup is unverified/);
  const quit=pool.close();
  let settled=false;
  void quit.then(()=>{settled=true;});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(settled,false);
  child.emit("close",1,null);
  await quit;
  assert.equal(launches,1);
});
test("Windows rejected reply retires its provider without waiting to block Send",async()=>{
  const child=new EventEmitter();
  child.stdin=new PassThrough();
  child.stdout=new PassThrough();
  child.stderr=new PassThrough();
  child.kill=()=>true;
  const pool=chatSessions("fixture",{},()=>{},"win32",()=>child);
  const turn=pool.ask("a",[],".","first","next",1000);
  await new Promise(resolve=>setImmediate(resolve));
  const msg=JSON.parse(child.stdin.read().toString());
  child.stdout.write(JSON.stringify({type:"result",session_id:msg.session_id})+"\n");
  await turn;
  const stopping=pool.drop("a");
  assert.equal(pool.cleanupUnverified,true);
  await assert.rejects(pool.ask("b",[],".","second","next",1000),/cleanup is unverified/);
  child.emit("close",0,null);
  await stopping;
  await pool.close();
});
test("Windows stops the owned CLI and its live tool process before replacing the CLI",
  {skip:process.platform!=="win32" ? "Native Windows taskkill process-tree behavior; covered by Windows regression gate" : false,timeout:15000},async t=>{
    const cwd=mkdtempSync(join(tmpdir(),"gizmon-owned-tree-"));
    const file=join(cwd,"tree.cjs");
    writeFileSync(file,`const {spawn}=require("node:child_process");
      const tool=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{windowsHide:true,stdio:"ignore"});
      require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
        const req=JSON.parse(line);
        console.log(JSON.stringify({type:"result",session_id:req.session_id,pid:process.pid,tool:tool.pid}));
      });`);
    const pool=chatSessions(process.execPath,process.env,()=>{},process.platform,
      (bin,args,opts)=>spawn(bin,[file,...args],opts));
    t.after(async()=>{await pool.close();rmSync(cwd,{recursive:true,force:true});});
    const ask=async key=>JSON.parse((await pool.ask(key,[],cwd,"first","next",5000)).stdout);
    const first=await ask("a");await ask("b");await ask("c");
    gone(first.pid);gone(first.tool);const restored=await ask("a");
    assert.equal(restored.session_id,first.session_id);assert.notEqual(restored.pid,first.pid);
    assert.equal(pool.cleanupUnverified,false);
  });

test("a Windows child that never closes cannot hang Quit or admit another Send",
  {timeout:6000},async()=>{
    const child=new EventEmitter();child.stdin=new PassThrough();child.stdout=new PassThrough();child.stderr=new PassThrough();
    const pool=chatSessions("fixture",{},()=>{},"win32",()=>child);
    const failed=assert.rejects(pool.ask("a",[],".","first","next",20),/Timeout/);
    await failed;await pool.close();assert.equal(pool.cleanupUnverified,true);
    await assert.rejects(pool.ask("b",[],".","second","next",50),/cleanup is unverified/);
  });

// Same stream transport for text and pictures, with no new session or replay.
test("warm native-image turn keeps the session and sends only its latest content",async()=>{
  let launches=0,child;
  const pool=chatSessions("fixture",{},()=>{},"linux",()=>{
    launches++;
    child=new EventEmitter();
    child.stdin=new PassThrough();child.stdout=new PassThrough();child.stderr=new PassThrough();
    child.kill=()=>true;
    child.stdin.once("finish",()=>{child.exitCode=0;child.emit("close",0,null);});
    return child;
  });
  const turn=async(cold,warm,images)=>{
    const pending=pool.ask("thread",[],".",cold,warm,1000,images);
    await new Promise(resolve=>setImmediate(resolve));
    const msg=JSON.parse(child.stdin.read().toString());
    child.stdout.write(JSON.stringify({type:"result",session_id:msg.session_id,result:"OK"})+"\n");
    await pending;
    return msg;
  };
  try {
    const a=await turn("first",undefined,[]);
    const photo={mediaType:"image/png",data:"base64-bytes"};
    const b=await turn("history to skip","read this image",[photo]);
    const c=await turn("history to skip","next",[]);
    assert.equal(launches,1);
    assert.equal(a.session_id,b.session_id);
    assert.equal(b.session_id,c.session_id);
    assert.deepEqual(b.message.content,[{type:"text",text:"read this image"},
      {type:"image",source:{type:"base64",media_type:"image/png",data:"base64-bytes"}}]);
    assert.equal(c.message.content,"next");
  } finally { await pool.close(); }
});

test("warm spawn scopes fleet identity to validated chat keys, never inherited or legacy keys",async()=>{
  const launches=[];
  const inherited=Object.freeze({GIZMON_THREAD_ID:"other-chat",gizmon_thread_id:"also-other",PATH:"fixture"});
  const pool=chatSessions("fixture",inherited,()=>{},"linux",(_binary,_args,opts)=>{
    launches.push(opts.env);
    const child=new EventEmitter();
    child.stdin=new PassThrough();
    child.stdout=new PassThrough();
    child.stderr=new PassThrough();
    child.stdin.on("data",line=>{
      const msg=JSON.parse(line.toString());
      child.stdout.write(JSON.stringify({type:"result",session_id:msg.session_id})+"\n");
    });
    child.stdin.once("end",()=>{child.exitCode=0;child.emit("close",0,null);});
    return child;
  });
  try {
    for (const key of ["Q-123","Q-123","q-123","@turn:legacy"]) await pool.ask(key,[],".","cold","warm",1000);
    assert.deepEqual(launches.map(e=>e.GIZMON_THREAD_ID),["Q-123","q-123",undefined]);
    assert.ok(launches.every(e=>!Object.hasOwn(e,"gizmon_thread_id") && e.PATH==="fixture"));
    assert.equal(inherited.GIZMON_THREAD_ID,"other-chat");
  } finally { await pool.close(); }
});

// The real launcher, worker and pool with the real Quit handler. Only the Claude CLI is a stand-in.
// `kill` replaces the taskkill result: "real", "refused" (nothing ends) or "unconfirmed" (ends, but reports failure).
function quitRun(t,prompt,kill="real") {
  const dir=mkdtempSync(join(tmpdir(),"gizmon-quit-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100}));
  const cli=join(dir,"cli.cjs"),preload=join(dir,"preload.cjs"),runner=join(dir,"runner.mjs"),pids=join(dir,"pids.json");
  writeFileSync(cli,`if(process.argv[2]==="auth"){console.log('{"loggedIn":true}');return;}
    const tool=require("node:child_process").spawn(process.execPath,["-e","setTimeout(()=>{},15000)"],{windowsHide:true,stdio:"ignore"});
    require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
      const req=JSON.parse(line),text=req.message.content;
      const reply=result=>console.log(JSON.stringify({type:"result",session_id:req.session_id,result}));
      if(text==="hold")console.log(JSON.stringify({type:"assistant",session_id:req.session_id,
        message:{content:[{type:"tool_use",name:"Bash",input:{command:"private-command"}}]}}));
      if(text==="partial")process.stdout.write('{"type":"assist');
      if(text==="reply")reply("OK");
      if(text==="empty")reply("");
      require("node:fs").writeFileSync(${JSON.stringify(pids)},JSON.stringify([process.pid,tool.pid]));
    }).on("close",()=>{tool.kill();process.exit();});`);
  writeFileSync(preload,`const cp=require("node:child_process"),{promisify}=require("node:util");
    const {spawn,execFile}=cp,run=execFile[promisify.custom],cli=${JSON.stringify(cli)};
    cp.spawn=(bin,args,opts)=>{
      if(bin==="fixture-claude")return spawn(process.execPath,[cli,...args],opts);
      if(bin!=="taskkill.exe" || ${JSON.stringify(kill)}==="real")return spawn(bin,args,opts);
      return spawn(process.execPath,["-e",${JSON.stringify(kill)}==="refused" ? "process.exit(1)"
        : "require('node:child_process').spawnSync('taskkill.exe',"+JSON.stringify(args)+");process.exit(1)"],opts);
    };
    cp.execFile=()=>{throw Error("unexpected execFile");};
    cp.execFile[promisify.custom]=(bin,args,opts)=>run(process.execPath,[cli,...args],opts);
    require("node:module").syncBuiltinESMExports();`);
  const preview=readFileSync("scripts/preview.mjs","utf8");
  const handler=preview.slice(preview.indexOf("let stopWorker, stopping;"),preview.indexOf("const server = createServer("));
  writeFileSync(runner,`import {fork} from "node:child_process";
    import {existsSync} from "node:fs";
    import {start,handle} from ${JSON.stringify(new URL("./local-claude.mjs",import.meta.url).href)};
    ${handler}
    const server={close(){}},stopVoice=async()=>true;
    const db={prepare:()=>({bind:()=>({all:async()=>({results:[]}),run:async()=>{},first:async()=>null})})};
    const url="http://127.0.0.1/api/live-lab";
    const state=async()=>(await handle(new Request(url),db)).json();
    const until=async check=>{for(let i=0;i<400;i++){if(await check())return;await new Promise(r=>setTimeout(r,25));}throw Error("fixture timed out");};
    stopWorker=start("fixture",(file,args,opts)=>fork(file,args,{...opts,execArgv:["--require",${JSON.stringify(preload)}],
      env:{...process.env,GIZMON_CLAUDE_BIN:"fixture-claude",GIZMON_WORKER_LOG:""}}));
    await until(async()=>(await state()).online);
    const prompt=${JSON.stringify(prompt)};
    const sent=await handle(new Request(url,{method:"POST",headers:{"content-type":"application/json"},
      body:JSON.stringify({action:"ask",prompt,threadId:"a"})}),db);
    if(sent.status!==201)throw Error("not sent");
    await until(async()=>existsSync(${JSON.stringify(pids)}) && (["reply","empty"].includes(prompt) ? (await state()).status!=="running" : true));
    await new Promise(r=>setTimeout(r,100));
    const before=await state();
    const {id}=await sent.json();
    console.log("STEPS "+JSON.stringify((await (await handle(new Request(url+"?job="+id),db)).json()).activity));
    console.log("BEFORE "+before.status+" "+before.auth.status);
    await quit();
    process.disconnect?.();`);
  const result=spawnSync(process.execPath,["--no-warnings",runner],{encoding:"utf8",timeout:25000,windowsHide:true,
    env:{...process.env,GIZMON_NO_OPEN:"1"}});
  return {code:result.status,out:result.stdout,err:result.stderr,pids:JSON.parse(readFileSync(pids,"utf8"))};
}
const windowsQuit={skip:process.platform!=="win32" ? "Windows Quit handshake" : false,timeout:30000};
const clean=/^Owned workers stopped\.$/m,unverified=/^Worker cleanup unverified\. Check before reopening Gizmon\.$/m;

for(const [name,prompt,before] of [["mid-turn","hold","running"],["mid-turn with a half-written event","partial","running"],["idle","reply","complete"]])
  test("Windows Quit "+name+" is clean once every process is confirmed stopped",windowsQuit,t=>{
    const run=quitRun(t,prompt);
    assert.match(run.out,new RegExp("^BEFORE "+before+" ready$","m"),run.err);
    // The step crossed the CLI, pool, worker and launcher to the status route.
    assert.match(run.out,prompt==="hold" ? /^STEPS \["Running a command"\]$/m : prompt==="reply" ? /^STEPS undefined$/m : /^STEPS \[\]$/m);
    assert.doesNotMatch(run.out,/private-command/);
    run.pids.forEach(gone);
    assert.match(run.out,clean);
    assert.doesNotMatch(run.out,unverified);
    assert.equal(run.code,0);
  });

for(const prompt of ["hold","partial","reply"]) for(const kill of ["refused","unconfirmed"])
  test("Windows Quit ("+prompt+") still warns and exits 1 when the stop is "+kill,windowsQuit,t=>{
    const run=quitRun(t,prompt,kill);
    assert.match(run.out,/^BEFORE (running|complete) ready$/m,run.err);
    assert.match(run.out,unverified);
    assert.doesNotMatch(run.out,clean);
    assert.equal(run.code,1);
  });

test("Windows turn that fails outside Quit still drops its worker and stays unverified at Quit",windowsQuit,t=>{
  const run=quitRun(t,"empty");
  assert.match(run.out,/^BEFORE interrupted exit_unknown$/m,run.err);
  run.pids.forEach(gone);
  assert.match(run.out,unverified);
  assert.equal(run.code,1);
});
