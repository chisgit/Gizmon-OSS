import test from "node:test";
import assert from "node:assert/strict";
import {EventEmitter} from "node:events";
import {connect} from "../host/local-claude.mjs";

process.env.GIZMON_NO_OPEN = "1";
const url = "http://127.0.0.1/api/live-lab";
let counter = 0;

async function fixture(probe = () => "gone", platform = "linux") {
  const app = await import("./local-claude.mjs?supervision=" + ++counter);
  const workers = [];
  app.start("fixture", () => {
    const worker = new EventEmitter();
    workers.push(worker);
    worker.connected = true;
    worker.disconnect = () => {
      worker.connected = false;
      worker.emit("disconnect");
    };
    worker.jobs = [];
    worker.send = (data,done) => {
      if (!data.id) {
        worker.startup = data;
        worker.listenersReady = ["error","disconnect","exit","message"].every(name=>worker.listenerCount(name));
      } else {worker.jobs.push(data.id);worker.last=data;}
      queueMicrotask(done);
      return false; // backpressure, callback still confirms success
    };
    worker.ready = () => worker.emit("message",{token:worker.startup.token,ready:true});
    return worker;
  },probe,platform);
  workers[0].ready();
  const poll = async (suffix="") => (await app.handle(new Request(url+suffix))).json();
  const send = (action="ask",duringLookup=()=>{}) => app.handle(new Request(url,{
    method:"POST",headers:{"content-type":"application/json"},
    body:JSON.stringify({action,prompt:"Fixture request"})
  }),{prepare:()=>({bind:()=>({all:async()=>{duringLookup();return {results:[]};}})})});
  return {workers,poll,send};
}

test("worker replacement during lookup rejects the old request without dispatch",async()=>{
  for (const kind of ["ask","question"]) {
    const {workers,poll,send} = await fixture();
    const response = await send(kind,()=>{
      workers[0].emit("exit",1);
      workers[1].ready();
    });
    assert.equal(response.status,503);
    assert.equal((await poll()).questionBusy,false);
    assert.deepEqual(workers.map(w=>w.jobs),[[],[]]);
  }
});

test("sync throw, callback failure and disconnect before acknowledgement all release the slot",async()=>{
  for (const kind of ["ask","question"]) {
    for (const fail of [
      ()=>{throw Error("closed");},
      (_,done)=>queueMicrotask(()=>done(Error("closed"))),
      function(){this.disconnect();}
    ]) {
      const {workers,poll,send} = await fixture();
      workers[0].send = fail;
      assert.equal((await send(kind)).status,503);
      assert.equal((await poll()).questionBusy,false);
      workers[0].emit("error",Error("late"));
      workers[0].emit("error",Error("later"));
      assert.equal(workers.length,1);
    }
  }
});

test("browser polling never spawns a worker or replays work, only confirmed exit triggers bounded recovery",async()=>{
  const {workers,poll,send} = await fixture();
  const [a] = workers;
  assert.ok(a.listenersReady);
  const {id} = await (await send()).json();
  a.disconnect();
  assert.equal((await poll()).status,"interrupted");
  assert.equal(workers.length,1);
  a.emit("exit",1);
  const b = workers[1];
  assert.equal(b.startup.recovering,true);
  a.ready();
  assert.equal((await poll()).online,false);
  b.ready();
  assert.equal((await poll("?job="+id)).status,"interrupted");
  assert.deepEqual(b.jobs,[]);
  assert.equal((await send()).status,201);
  assert.equal(b.jobs.length,1);
  b.emit("exit",1);
  assert.equal((await poll()).online,false);
  assert.equal(workers.length,2);
});

test("recovery probes the current subscription without launching sign-in",async()=>{
  for (const status of [{loggedIn:false},{loggedIn:true,authMethod:"console",apiProvider:"firstParty"}]) {
    const bus = new EventEmitter(), token = "1".repeat(64), calls = [], sent = [];
    bus.send = (message,done)=>{sent.push(message);done();};
    const task = connect(bus, async args=>{
      calls.push(args);
      return {stdout:JSON.stringify(status)};
    });
    bus.emit("message",{token,recovering:true});
    await task;
    assert.deepEqual(calls,[["auth","status"]]);
    assert.deepEqual(sent,[{token,signedOut:true}]);
  }
});

test("handshake failure cannot mark a dead child ready or start a loop",async()=>{
  for (const fail of [
    ()=>{throw Error("closed");},
    (_,done)=>queueMicrotask(()=>done(Error("closed")))
  ]) {
    const app = await import("./local-claude.mjs?supervision=" + ++counter);
    const child = new EventEmitter();
    let launches = 0;
    child.connected = true;
    child.disconnect = ()=>{child.connected=false;child.emit("disconnect");};
    child.send = fail;
    app.start("fixture",()=>{launches++;return child;});
    await Promise.resolve();
    child.emit("error",Error("closed"));
    child.emit("exit",1);
    const state = await (await app.handle(new Request(url))).json();
    assert.equal(state.auth.status,"offline");
    assert.equal(state.online,false);
    assert.equal(launches,1);
  }
});

test("unverified execution blocks recovery even during dispatch and after late acknowledgements",async()=>{
  for (const action of ["ask","question","queue"]) {
    const {workers,poll,send} = await fixture(()=>"unknown");
    const [worker] = workers;
    worker.send = (data,done)=>{
      worker.jobs.push(data.id);
      worker.disconnect();
      worker.emit("exit",null,"SIGKILL");
      queueMicrotask(done);
    };
    assert.equal((await send(action)).status,503);
    const state = await poll();
    assert.equal(state.online,false);
    assert.equal(state.auth.status,"exit_unknown");
    assert.equal((await send()).status,503);
    assert.equal(workers.length,1);
    assert.equal(worker.jobs.length,1);
  }
});

test("a surviving CLI holds the slot until absence is verified, without replay",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  let state = "running";
  const {workers,poll,send} = await fixture(()=>state);
  const {id} = await (await send()).json();
  workers[0].emit("exit",null,"SIGKILL");
  t.mock.timers.tick(2000);
  assert.equal((await poll()).auth.status,"verifying_exit");
  assert.equal((await send()).status,503);
  assert.equal(workers.length,1);
  state = "gone";
  t.mock.timers.tick(1000);
  assert.equal(workers.length,2);
  workers[1].ready();
  assert.equal((await poll("?job="+id)).status,"interrupted");
  assert.deepEqual(workers[1].jobs,[]);
  assert.equal((await send()).status,201);
  assert.equal(workers[1].jobs.length,1);
});

test("hard-killed wrapper cannot overlap its surviving CLI", {
  timeout:20000
},async t=>{
  const {spawn} = await import("node:child_process");
  const {mkdtempSync,existsSync,writeFileSync,rmSync,readFileSync} = await import("node:fs");
  const {tmpdir} = await import("node:os");
  const {join} = await import("node:path");
  const folder = mkdtempSync(join(tmpdir(),"gizmon-guard-"));
  const release = join(folder,"release");
  const workers = [];
  t.after(()=>{
    writeFileSync(release,"");
    for (const worker of workers) if (worker.connected) worker.disconnect();
    rmSync(folder,{recursive:true,force:true});
  });
  const cli = `
    const fs = require("node:fs");
    fs.writeFileSync("alive",String(process.pid));
    setInterval(()=>{if (fs.existsSync("release") || !fs.existsSync("alive")) process.exit();},50);
    setTimeout(()=>process.exit(),10000);
  `;
  const wrapper = `
    process.on("message",({token,id})=>{
      if (!id) process.send({token,ready:true});
      else require("node:child_process").spawn(process.execPath,["-e",${JSON.stringify(cli)}],{stdio:"ignore",windowsHide:true,detached:process.platform==="win32"});
    });
    process.on("disconnect",()=>process.exit());
  `;
  const app = await import("./local-claude.mjs?supervision=" + ++counter);
  app.start("fixture",(_,args,options)=>{
    const worker = spawn(process.execPath,["-e",wrapper],{
      ...options,cwd:folder,env:{},stdio:["ignore","ignore","ignore","ipc"]
    });
    workers.push(worker);
    return worker;
  });
  const poll = async()=> (await app.handle(new Request(url))).json();
  const wait = async fn=>{
    for (let i=0;i<100;i++) {
      if (await fn()) return;
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    assert.fail("Fixture did not reach expected state");
  };
  const send = ()=>app.handle(new Request(url,{method:"POST",
    headers:{"content-type":"application/json"},body:'{"action":"queue"}'}));
  await wait(async()=> (await poll()).online);
  assert.equal((await send()).status,201);
  await wait(()=>existsSync(join(folder,"alive")));
  workers[0].kill("SIGKILL");
  await wait(()=>workers[0].signalCode==="SIGKILL" || workers[0].exitCode!==null);
  const surviving=Number(readFileSync(join(folder,"alive"),"utf8"));
  assert.ok(Number.isSafeInteger(surviving)&&surviving>0);
  assert.doesNotThrow(()=>process.kill(surviving,0));
  if(process.platform==="win32") {
    assert.equal((await poll()).auth.status,"exit_unknown");
    assert.equal((await send()).status,503);
    assert.equal(workers.length,1);
    writeFileSync(release,"");
    await wait(()=>{try {process.kill(surviving,0);return false;} catch(error) {return error.code==="ESRCH";}});
    assert.equal((await poll()).auth.status,"exit_unknown");
    assert.equal((await send()).status,503);
    assert.equal(workers.length,1);
    return;
  }
  await new Promise(resolve=>setTimeout(resolve,1100));
  assert.equal((await poll()).auth.status,"verifying_exit");
  assert.equal((await send()).status,503);
  assert.equal(workers.length,1);
  writeFileSync(release,"");
  await wait(async()=> (await poll()).online);
  assert.equal(workers.length,2);
  assert.equal((await poll()).status,"interrupted");
});

test("Windows wrapper exit never proves cleanup or automatically restarts",async()=>{
  for (const inFlight of [false,true]) {
    const {workers,poll,send} = await fixture(()=>"gone","win32");
    const id = inFlight ? (await (await send()).json()).id : null;
    workers[0].emit("exit",1);
    const state = await poll(id ? "?job="+id : "");
    assert.equal(state.auth.status,"exit_unknown");
    assert.equal(state.online,false);
    if (id) assert.equal(state.status,"interrupted");
    assert.equal((await send()).status,503);
    assert.equal(workers.length,1);
    assert.deepEqual(workers[0].jobs,inFlight ? [id] : []);
  }
});
test("a disconnected wrapper with no exit settles unknown without replay",async()=>{
  const {workers,poll,send}=await fixture(()=>"unknown","win32");
  const {id}=await (await send()).json();
  workers[0].disconnect();
  assert.equal((await poll("?job="+id)).status,"interrupted");
  await new Promise(resolve=>setTimeout(resolve,4650));
  const status=await poll();
  assert.equal(status.auth.status,"exit_unknown");
  assert.equal(workers.length,1);
  assert.deepEqual(workers[0].jobs,[id]);
});

test("a no-thread interactive request owns a unique provider slot; question calls remain text only",async()=>{
  const {workers,send}=await fixture();
  const {id}=await (await send()).json();
  assert.equal(workers[0].last.chat,true);
  assert.equal(workers[0].last.threadId,"@turn:"+id);
  const other=await fixture();const pending=other.send("question");
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(other.workers[0].last.chat,undefined);
  assert.equal(other.workers[0].last.threadId,undefined);
  other.workers[0].disconnect();await pending;
});

// Reads the script only. Running it would fetch, install packages and start Gizmon.
