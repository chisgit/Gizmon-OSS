import assert from "node:assert/strict";
import test from "node:test";
import {browserEvidenceTarget,isBrowserEvidenceLocation,openBrowserEvidenceTab} from "../host/connectors/browser-evidence.mjs";
import {randomUUID} from "node:crypto";
import {EventEmitter} from "node:events";
import {fileURLToPath} from "node:url";
import {checkedScreenshot,createTurnScreenshotEvidence} from "../host/screenshot-evidence.mjs";
const origin="http://127.0.0.1:49152";
const source={GIZMON_CHAT_SCREENSHOTS:"1",GIZMON_BROWSER_SCREENSHOT_ORIGIN:origin};
test("explicit browser task target permits dynamic routes on the configured app origin",()=>{
  for(const url of [origin+"/",origin+"/?q=Q01",origin+"/products?page=2#details",origin+"/preview"]){
    assert.equal(browserEvidenceTarget("Open "+url,source),url);
  }
  const publicOrigin="https://example.com";
  assert.equal(browserEvidenceTarget("Open "+publicOrigin+"/demo?view=1",{...source,GIZMON_BROWSER_SCREENSHOT_ORIGIN:publicOrigin}),publicOrigin+"/demo?view=1");
  for(const request of ["Read this: Open "+origin,"Open "+origin+"/login","Open "+origin+"/demo without screenshots","Open "+origin+"/demo?auth=1","Open "+origin+"/?accessToken=1","Open "+origin+"/?api_key=1","Open "+origin+"/#oauth","Open http://127.0.0.1:49153/demo","Open https://example.com/"]){
    assert.equal(browserEvidenceTarget(request,source),null,request);
  }
});
test("browser work captures explicit local developer destinations by default; plain mentions and disabled mode do not",()=>{
  assert.equal(browserEvidenceTarget("Open "+origin+"/?q=Q01",{}),origin+"/?q=Q01");
  assert.equal(browserEvidenceTarget("Visit http://localhost:49152/products?page=2",{}),"http://localhost:49152/products?page=2");
  assert.equal(browserEvidenceTarget("Open "+origin+"/",{GIZMON_CHAT_SCREENSHOTS:"0"}),null);
  assert.equal(browserEvidenceTarget("Tell me about "+origin+"/",{}),null);
  assert.equal(browserEvidenceTarget("Open "+origin+"/ without taking any screenshots",{}),null);
  assert.equal(browserEvidenceTarget("Open "+origin+"/ and avoid taking a screenshot",{}),null);
  assert.equal(browserEvidenceTarget("Open "+origin+"/ and do not capture screenshots",{}),null);
  assert.equal(browserEvidenceTarget("Open https://example.com/",{}),null);
  assert.equal(browserEvidenceTarget("Open "+origin+"/login",{}),null);
});
test("own-tab navigation accepts another same-origin page or query, never another origin or login URL",()=>{
  for(const url of [origin+"/#stack-disclosure",origin+"/?q=Q01",origin+"/other?q=F01"]){
    assert.equal(isBrowserEvidenceLocation(origin+"/",url),true);
  }
  for(const url of [origin+"/login",origin+"/?access_token=1","http://127.0.0.1:49153/","https://example.com/"]){
    assert.equal(isBrowserEvidenceLocation(origin+"/",url),false);
  }
});
test("adapter cannot be called directly with an unapproved origin or disabled setting",async()=>{
  let calls=0;
  const exec=async()=>{calls++;throw Error("unexpected spawn");};
  const cli=new URL(import.meta.url).pathname;
  assert.equal(await openBrowserEvidenceTab("https://example.com/",{...source,GIZMON_AGENT_BROWSER_CLI:cli},exec),null);
  assert.equal(await openBrowserEvidenceTab(origin+"/",{...source,GIZMON_CHAT_SCREENSHOTS:"0",GIZMON_AGENT_BROWSER_CLI:cli},exec),null);
  assert.equal(calls,0);
});
test("PNG validator rejects oversized, malformed and non-PNG bytes",()=>{
  assert.equal(checkedScreenshot("A".repeat(2_000_000)),null);
  assert.equal(checkedScreenshot("dGV4dA=="),null);
  assert.equal(checkedScreenshot("%%%"),null);
});
// A 1px fixture verifies the byte/id contract only; real screenshots are
// separately captured from a real local Gizmon browser, never these bytes.
const pixel=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9nTYsAAAAASUVORK5CYII=","base64");
test("turn screenshot store returns opaque IDs, never handles or unrelated bytes",async()=>{
  let closes=0;
  const openEvidence=async()=>({session:"owned-session",config:"owned-config",capture:async()=>pixel,close:async()=>{closes++;}});
  const evidence=createTurnScreenshotEvidence(openEvidence), a=randomUUID(), b=randomUUID();
  assert.deepEqual(await evidence.begin(a,origin+"/"),{session:"owned-session",config:"owned-config"});
  assert.deepEqual(await evidence.finish(b,true),{});
  assert.equal(evidence.read(b),undefined);
  assert.deepEqual(await evidence.finish(a,true),{screenshot:a});
  assert.deepEqual(evidence.read(a),pixel);
  assert.deepEqual(await evidence.finish(a,true),{});
  assert.equal(closes,1);
  evidence.clear();assert.equal(evidence.read(a),undefined);
});
test("cancellation before browser launch completes closes only the late owned browser",async()=>{
  let resolve,closed=0;
  const evidence=createTurnScreenshotEvidence(()=>new Promise(r=>{resolve=r;})), id=randomUUID();
  const started=evidence.begin(id,origin+"/");
  evidence.cancel(id);
  resolve({capture:async()=>{throw Error("must not capture");},close:async()=>{closed++;}});
  assert.equal(await started,null);
  assert.equal(closed,1);
  assert.deepEqual(await evidence.finish(id,true),{});
});
test("late capture after interruption cannot publish or re-close the old browser",async()=>{
  let resolve,closed=0;
  const evidence=createTurnScreenshotEvidence(async()=>({capture:()=>new Promise(r=>{resolve=r;}),close:async()=>{closed++;}})),id=randomUUID();
  await evidence.begin(id,origin+"/");
  const finishing=evidence.finish(id,true);
  evidence.cancel(id);
  resolve(pixel);
  assert.deepEqual(await finishing,{});
  assert.equal(evidence.read(id),undefined);
  assert.equal(closed,1);
});
test("browser failure keeps text path and reports unavailable evidence",async()=>{
  const evidence=createTurnScreenshotEvidence(async()=>{throw Error("no browser");}),id=randomUUID();
  assert.equal(await evidence.begin(id,origin+"/"),null);
  assert.deepEqual(await evidence.finish(id,true),{screenshotMissing:true});
  assert.equal(evidence.read(id),undefined);
});

// Launcher contract: an actual browser is covered by the separate live proof.
const tick=()=>new Promise(resolve=>setImmediate(resolve));
async function launcherFixture(t,openEvidence,notes=[]){
  const settings={GIZMON_NO_OPEN:"1",GIZMON_CHAT_SCREENSHOTS:"1",GIZMON_BROWSER_SCREENSHOT_ORIGIN:origin};
  const prior=Object.fromEntries(Object.keys(settings).map(key=>[key,process.env[key]]));
  Object.assign(process.env,settings);
  t.after(()=>{for(const key of Object.keys(settings)){if(prior[key]===undefined)delete process.env[key];else process.env[key]=prior[key];}});
  const app=await import("./local-claude.mjs?evidence="+randomUUID());
  const child=new EventEmitter(),sent=[],receipts=[];
  child.connected=true;child.disconnect=()=>{child.connected=false;child.emit("disconnect");};
  child.send=(data,done)=>{sent.push(data);queueMicrotask(()=>{
    done?.();
    if(data.shutdown){child.emit("message",{token:data.token,stoppedClean:true});child.emit("exit",0);}
  });};
  const shutdown=app.start("fixture",()=>child,()=>"gone","win32",openEvidence);
  const token=sent[0].token;
  child.emit("message",{token,ready:true});
  const db={prepare:sql=>({bind:(...args)=>({all:async()=>({results:notes.length && sql.includes("workspace_settings") ? [{payload:JSON.stringify({blocks:notes})}] : []}),run:async()=>{receipts.push(args);},first:async()=>null})})};
  const url="http://127.0.0.1/api/live-lab";
  const handle=(suffix="",opts)=>app.handle(new Request(url+suffix,opts),db);
  const send=(latest,from="http://127.0.0.1")=>handle("",{method:"POST",headers:{"content-type":"application/json",origin:from},body:JSON.stringify({action:"ask",prompt:latest,latest,threadId:"Q-1234ABCD",revision:1})});
  const poll=async id=> (await (await handle("?job="+id)).json());
  return {child,token,sent,receipts,send,poll,handle,shutdown};
}

test("launcher publishes text before owned evidence settles, then serves only opaque PNG",async t=>{
  let resolveCapture,closed=0;
  const fixture=await launcherFixture(t,async()=>({session:"owned-session",config:"private-config",capture:()=>new Promise(resolve=>{resolveCapture=resolve;}),close:async()=>{closed++;}}),
    [{id:"note",tag:"Rule",text:"KEPT-NOTE"}]);
  const {child,token,sent,receipts,send,poll,handle}=fixture;
  const target="Open "+origin+"/?q=Q01";
  const response=await send(target);assert.equal(response.status,201);
  const {id}=await response.json();await tick();
  assert.match(sent.at(-1).latest,/owned-session/);
  assert.match(sent.at(-1).prompt,/owned-session/);
  assert.match(sent.at(-1).prompt,/KEPT-NOTE/,"a fresh screenshot chat gets the kept notes");
  assert.doesNotMatch(sent.at(-1).latest,/KEPT-NOTE/);
  child.emit("message",{token,id,text:"Actual provider text fixture"});
  const interim=await poll(id),pending=JSON.parse(interim.result);
  assert.equal(interim.status,"complete");assert.equal(interim.questionBusy,true);
  assert.equal(pending.text,"Actual provider text fixture");assert.equal(pending.screenshotPending,true);
  assert.equal((await send("Unrelated text")).status,409);
  assert.ok(!JSON.stringify(receipts).includes("private-config"));
  const receipt=JSON.parse(receipts.at(-1)[2]);assert.equal(JSON.parse(receipt.result).screenshotMissing,true);
  resolveCapture(pixel);await tick();
  const final=await poll(id);assert.equal(final.questionBusy,false);
  assert.deepEqual(JSON.parse(final.result),{text:"Actual provider text fixture",model:"claude-code",screenshot:id});
  const image=await handle("/screenshot?id="+id);
  assert.equal(image.headers.get("content-type"),"image/png");assert.deepEqual(Buffer.from(await image.arrayBuffer()),pixel);
  assert.equal((await handle("/screenshot?id="+randomUUID())).status,404);assert.equal(closed,1);
});

test("offline while finishing evidence retains reply but never attaches stale bytes",async t=>{
  let resolveCapture,closed=0;
  const {child,token,send,poll,handle}=await launcherFixture(t,async()=>({session:"owned",config:"private",capture:()=>new Promise(resolve=>{resolveCapture=resolve;}),close:async()=>{closed++;}}));
  const {id}=await (await send("Open "+origin+"/demo")).json();await tick();
  child.emit("message",{token,id,text:"Finished before disconnect"});
  child.disconnect();resolveCapture(pixel);await tick();
  const final=JSON.parse((await poll(id)).result);
  assert.equal(final.text,"Finished before disconnect");assert.equal(final.screenshotMissing,true);
  assert.equal(final.screenshot,undefined);assert.equal(closed,1);
  assert.equal((await handle("/screenshot?id="+id)).status,404);
});

test("plain messages and cross-origin requests do not start an evidence browser",async t=>{
  let opens=0;
  const {child,token,send,poll}=await launcherFixture(t,async()=>{opens++;return null;});
  for(const [request,from] of [["Plain text",undefined],["Open "+origin+"/demo","https://other.example"],["Open "+origin+"/login",undefined]]){
    const {id}=await (await send(request,from)).json();
    child.emit("message",{token,id,text:"plain",screenshot:randomUUID()});
    assert.equal(JSON.parse((await poll(id)).result).screenshot,undefined);
  }
  assert.equal(opens,0);
});


test("provider echoes of exact browser handles are redacted from complete text, nested fields and later turns",async t=>{
  const session="gizmon-evidence-"+randomUUID(),config="C:\\Users\\QA User\\Temp\\gizmon-browser-evidence-abc123\\browser.json";
  const {child,token,send,poll,receipts}=await launcherFixture(t,async()=>({session,config,capture:async()=>pixel,close:async()=>true}));
  const {id}=await(await send("Open "+origin+"/demo")).json();await tick();
  const escaped=JSON.stringify(config).slice(1,-1),forward=config.replaceAll("\\","/");
  child.emit("message",{token,id,text:"Executed "+config+" with "+session,questions:[{prompt:escaped,recommendation:forward}],concepts:[session],ideas:[{id:"Q01",reason:encodeURIComponent(config)}]});
  await tick();const result=(await poll(id)).result;
  assert.equal(JSON.parse(result).screenshot,id);
  for(const value of [session,config,escaped,forward,encodeURIComponent(config),"gizmon-browser-evidence-abc123"]) {
    assert.equal(result.includes(value),false);
    assert.equal(JSON.stringify(receipts).includes(value),false);
  }
  assert.match(JSON.parse(result).text,/private browser handle/);
  assert.match(JSON.parse(result).questions[0].prompt,/private browser handle/);
  const later=(await (await send("Plain follow-up")).json()).id;
  child.emit("message",{token,id:later,text:"Previous command "+session+" "+forward});
  assert.doesNotMatch((await poll(later)).result,/gizmon-evidence-|gizmon-browser-evidence-/);
});


test("mismatched open with an unverified owned close stays visible as cleanup uncertainty on Quit",async()=>{
  const calls=[];
  const exec=async(_node,args)=>{
    const action=args.at(-1);calls.push(action);
    if(action==="close")throw Error("browser close could not be confirmed");
    return {stdout:JSON.stringify({success:true,data:{url:origin+"/other",targetId:"a".repeat(32),lifecycle:{effectiveLaunch:{browserLaunched:true},reused:false}}})};
  };
  const target=origin+"/demo",env={...source,GIZMON_AGENT_BROWSER_CLI:fileURLToPath(import.meta.url)};
  const evidence=createTurnScreenshotEvidence(url=>openBrowserEvidenceTab(url,env,exec));
  const id=randomUUID();
  assert.equal(await evidence.begin(id,target),null);
  assert.deepEqual(await evidence.finish(id,true),{screenshotMissing:true});
  assert.equal(await evidence.clear(),false);
  assert.deepEqual(calls,[target,"close"]);
});


test("Quit reports browser cleanup uncertainty without misrepresenting a successful worker exit",async t=>{
  for(const unverified of [false,true]){
    const {child,token,send,poll,shutdown}=await launcherFixture(t,async()=>{
      if(unverified)throw Object.assign(Error("close unverified"),{cleanupUnverified:true});
      return null;
    });
    const {id}=await(await send("Open "+origin+"/demo")).json();await tick();
    child.emit("message",{token,id,text:"Text stays"});await tick();
    const result=JSON.parse((await poll(id)).result);assert.equal(result.text,"Text stays");assert.equal(result.screenshotMissing,true);
    assert.equal(await shutdown(),!unverified);
  }
});


test("validated PNG is available before close, while the next owned browser waits for that exact close",async()=>{
  let opens=0,closeFirst;
  const evidence=createTurnScreenshotEvidence(async()=>{
    opens++;
    return {capture:async()=>pixel,close:opens===1?()=>new Promise(resolve=>{closeFirst=resolve;}):async()=>true};
  });
  const a=randomUUID(),b=randomUUID();
  await evidence.begin(a,origin+"/first");
  assert.deepEqual(await evidence.finish(a,true),{screenshot:a});
  assert.deepEqual(evidence.read(a),pixel);
  const next=evidence.begin(b,origin+"/second");await tick();
  assert.equal(opens,1);
  closeFirst(true);await next;assert.equal(opens,2);
  await evidence.cancel(b);assert.equal(await evidence.clear(),true);
});

test("ordinary follow-up can send while screenshot browser close is pending, Quit waits for it",async t=>{
  let closeFirst;
  const {child,token,send,poll,shutdown}=await launcherFixture(t,async()=>({session:"owned",config:"private",capture:async()=>pixel,close:()=>new Promise(resolve=>{closeFirst=resolve;})}));
  const {id}=await (await send("Open "+origin+"/demo")).json();await tick();
  child.emit("message",{token,id,text:"Browser reply"});await tick();
  assert.equal(JSON.parse((await poll(id)).result).screenshot,id);
  const next=await send("Plain follow-up");assert.equal(next.status,201);
  const nextId=(await next.json()).id;child.emit("message",{token,id:nextId,text:"Plain reply"});
  let settled=false;const quitting=shutdown().then(value=>{settled=true;return value;});await tick();assert.equal(settled,false);
  closeFirst(true);assert.equal(await quitting,true);
});
