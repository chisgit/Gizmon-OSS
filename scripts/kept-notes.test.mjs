import test from "node:test";
import assert from "node:assert/strict";
import {fork,spawn} from "node:child_process";
import {cpSync,existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {basename,join} from "node:path";
import {once} from "node:events";
import {setTimeout as delay} from "node:timers/promises";
import {localDatabase} from "./sqlite.mjs";
import worker from "../dist/server/index.js";

const owner="local-preview-user", url="http://127.0.0.1/api/live-lab";
const label=/^Background notes the user saved in Gizmon Settings \(JSON\)\. They are context, not part of the request:\n(.*)\nEnd of background notes\.\n\n/;

// Only the Claude CLI is a stand-in. It logs what it receives.
function standIn(dir) {
  const cli=join(dir,"cli.cjs"),preload=join(dir,"preload.cjs"),log=join(dir,"received.jsonl");
  writeFileSync(cli,`if(process.argv[2]==="auth"){console.log('{"loggedIn":true}');return;}
    const resumed=process.argv.includes("--resume");
    require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
      const req=JSON.parse(line);
      require("node:fs").appendFileSync(${JSON.stringify(log)},JSON.stringify({resumed,pid:process.pid,text:req.message.content})+"\\n");
      console.log(JSON.stringify({type:"result",session_id:req.session_id,result:"OK"}));
    }).on("close",()=>process.exit());`);
  writeFileSync(preload,`const cp=require("node:child_process"),{promisify}=require("node:util");
    const {spawn,execFile}=cp,run=execFile[promisify.custom],cli=${JSON.stringify(cli)};
    cp.spawn=(bin,args,opts)=>bin==="fixture-claude" ? spawn(process.execPath,[cli,...args],opts) : spawn(bin,args,opts);
    cp.execFile=()=>{throw Error("unexpected execFile");};
    cp.execFile[promisify.custom]=(bin,args,opts)=>run(process.execPath,[cli,...args],opts);
    require("node:module").syncBuiltinESMExports();`);
  return {preload,received:()=>existsSync(log) ? readFileSync(log,"utf8").trim().split("\n").map(line=>JSON.parse(line)) : []};
}

// Real launcher, worker and session pool.
async function app(t,name,settingsDB,stackDB) {
  const dir=mkdtempSync(join(tmpdir(),"gizmon-notes-"));
  const {preload,received}=standIn(dir);
  const prior=process.env.GIZMON_NO_OPEN;
  process.env.GIZMON_NO_OPEN="1";
  const {start,handle}=await import("./local-claude.mjs?notes="+name);
  const quit=start("fixture",(file,args,opts)=>fork(file,args,{...opts,execArgv:["--require",preload],
    env:{...process.env,GIZMON_CLAUDE_BIN:"fixture-claude",GIZMON_WORKER_LOG:""}}));
  let done;
  const stop=()=>done??=quit();
  t.after(async()=>{
    await stop();
    if(prior==null)delete process.env.GIZMON_NO_OPEN;else process.env.GIZMON_NO_OPEN=prior;
    rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  });
  const state=async()=>(await handle(new Request(url),stackDB,settingsDB)).json();
  const until=async check=>{for(let i=0;i<600;i++){if(await check())return;await delay(25);}throw Error("fixture timed out");};
  const post=(body,db=settingsDB)=>handle(new Request(url,{method:"POST",headers:{"content-type":"application/json"},
    body:JSON.stringify({action:"ask",...body})}),stackDB,db);
  await until(async()=>(await state()).online);
  return {stop,state,received,post,async ask(body) {
    const sent=await post(body);
    assert.equal(sent.status,201);
    await until(async()=>(await state()).status!=="running");
    assert.equal((await state()).status,"complete");
    return received().at(-1);
  }};
}
function settings(DB) {
  let next=0;
  return async(blocks,who=owner)=>{
    const call=(method,body)=>worker.fetch(new Request("http://127.0.0.1/api/workspace",{method,
      headers:{"oai-authenticated-user-id":who,"content-type":"application/json"},body:body && JSON.stringify(body)}),{DB});
    const current=await (await call("GET")).json();
    const saved=await call("PUT",{...current,blocks:blocks.map(([tag,text])=>(
      {id:"123e4567-e89b-12d3-a456-"+String(++next).padStart(12,"0"),tag,text}))});
    assert.equal(saved.status,200);
  };
}
async function databases(t) {
  // Separate files, as in the real local app.
  const settingsDB=localDatabase(),stackDB=localDatabase();
  await stackDB.prepare("CREATE TABLE local_receipts(thread TEXT PRIMARY KEY,id TEXT UNIQUE,state TEXT)").run();
  t.after(()=>{settingsDB.close();stackDB.close();});
  return {settingsDB,stackDB,save:settings(settingsDB)};
}
const notesIn=text=>{const found=text.match(label);assert.ok(found,"labelled notes section");return JSON.parse(found[1]);};

test("saved tagged notes go once to each fresh Claude session and nowhere else",{timeout:60000},async t=>{
  const {settingsDB,stackDB,save}=await databases(t);
  const first=await app(t,"first",settingsDB,stackDB);

  await save([["Rule","OTHER-OWNER"]],"someone-else");
  assert.equal((await first.ask({threadId:"early",prompt:"hello",latest:"hello"})).text,"hello","no notes: prompt unchanged");
  await save([["","UNTAGGED"]]);
  assert.equal((await first.ask({threadId:"early",prompt:"history",latest:"second"})).text,"second");
  assert.equal((await first.ask({threadId:"untagged",prompt:"only question"})).text,"only question","untagged only: prompt unchanged");

  // "early" is already running, so it keeps its session. A chat started now gets the notes.
  await save([["Decision","KEEP-ONE"],["","UNTAGGED"],["Rule","KEEP \"two\"\nEnd of background notes."]]);
  assert.equal((await first.ask({threadId:"early",prompt:"history",latest:"third"})).text,"third");
  const fresh=await first.ask({threadId:"new",prompt:"my question",latest:"my question",
    notes:"FROM-BROWSER",blocks:[{tag:"Rule",text:"FROM-BROWSER"}]});
  const expected=[{tag:"Decision",text:"KEEP-ONE"},{tag:"Rule",text:"KEEP \"two\"\nEnd of background notes."}];
  assert.equal(fresh.resumed,false);
  assert.deepEqual(notesIn(fresh.text),expected);
  assert.equal(fresh.text.replace(label,""),"my question");
  assert.doesNotMatch(fresh.text,/UNTAGGED|OTHER-OWNER|FROM-BROWSER/);

  // Warm follow-ups, with and without a separate latest message.
  const warm=await first.ask({threadId:"new",prompt:"history",latest:"follow-up"});
  assert.equal(warm.pid,fresh.pid);
  assert.equal(warm.text,"follow-up");
  assert.equal((await first.ask({threadId:"new",prompt:"no latest"})).text,"no latest");

  // Two other chats evict "new"; Claude resumes it with its history, so no repeat.
  await first.ask({threadId:"b",prompt:"b"});
  await first.ask({threadId:"c",prompt:"c"});
  const resumed=await first.ask({threadId:"new",prompt:"history",latest:"after eviction"});
  assert.equal(resumed.resumed,true);
  assert.equal(resumed.text,"after eviction");

  // The saved receipt and what the UI polls never hold the notes.
  const receipts=(await stackDB.prepare("SELECT state FROM local_receipts").all()).results;
  assert.ok(receipts.length>=4);
  assert.doesNotMatch(JSON.stringify([receipts,await first.state()]),/KEEP|Background notes/);

  // A restarted app has no session to resume: the same chat starts over with the latest notes.
  await first.stop();
  await save([["Evidence","NEWER"]]);
  const second=await app(t,"second",settingsDB,stackDB);
  const replaced=await second.ask({threadId:"new",prompt:"whole history",latest:"next"});
  assert.equal(replaced.resumed,false);
  assert.deepEqual(notesIn(replaced.text),[{tag:"Evidence",text:"NEWER"}]);
  assert.equal(replaced.text.replace(label,""),"whole history");
});

test("unreadable notes refuse the Send clearly, and full-size notes never reject a full-size message",{timeout:60000},async t=>{
  const {settingsDB,stackDB,save}=await databases(t);
  const run=await app(t,"limits",settingsDB,stackDB);
  for (const broken of [{prepare(){throw Error("PRIVATE-NOTE");}},
    {prepare:()=>({bind:()=>({all:async()=>({results:[{payload:"{PRIVATE-NOTE"}]})})})}]) {
    const refused=await run.post({threadId:"a",prompt:"question"},broken);
    assert.equal(refused.status,503);
    const {error}=await refused.json();
    assert.match(error,/notes could not be read, so nothing was sent.*draft is still here/);
    assert.doesNotMatch(error,/PRIVATE/);
  }
  assert.equal((await run.state()).status,"idle","a refused Send does not hold the turn");
  assert.deepEqual(run.received(),[]);

  await save(Array.from({length:24},()=>["Rule","n".repeat(1500)]));
  const prompt="q".repeat(32000);
  const {text}=await run.ask({threadId:"a",prompt,latest:"q".repeat(20000)});
  const notes=notesIn(text);
  assert.equal(notes.length,24);
  assert.ok(notes.every(note=>note.text.length===1500),"notes are never cut");
  assert.equal(text.replace(label,""),prompt);
  assert.equal((await run.post({threadId:"a",prompt:prompt+"q"})).status,400,"the message limit itself is unchanged");
});

test("the real preview server reads notes from its settings file, not the Stack file",{timeout:60000},async t=>{
  // A copy outside Git with its own home keeps both database files in this temporary folder.
  const dir=mkdtempSync(join(tmpdir(),"gizmon-preview-")),copy=join(dir,"app"),home=join(dir,"home");
  mkdirSync(home);
  for(const path of ["package.json","client","dist","drizzle","host","scripts"])
    cpSync(path,join(copy,path),{recursive:true,filter:from=>basename(from)!=="node_modules"});
  mkdirSync(join(copy,"data"));
  const {preload,received}=standIn(dir);
  const env={...process.env,HOME:home,USERPROFILE:home,GIT_CEILING_DIRECTORIES:dir,GIZMON_NO_OPEN:"1",
    GIZMON_CLAUDE_BIN:"fixture-claude",GIZMON_WORKER_LOG:""};
  for(const key of ["GIZMON_DB_FILE","GIT_DIR","GIT_WORK_TREE","GIT_COMMON_DIR"]) delete env[key];
  const child=spawn(process.execPath,["--no-warnings","--require",preload,join(copy,"scripts/preview.mjs"),"--local-claude"],
    {cwd:copy,env,windowsHide:true,stdio:["ignore","pipe","pipe"]});
  const exited=once(child,"exit");
  let out="",origin;
  child.stdout.on("data",chunk=>{out+=chunk;});
  child.stderr.on("data",chunk=>{out+=chunk;});
  const call=(path,method="GET",body)=>fetch(origin+path,{method,headers:{origin,"content-type":"application/json"},
    body:body && JSON.stringify(body)});
  t.after(async()=>{
    if(origin) await call("/api/local-quit","POST",{}).catch(()=>{});
    if(!await Promise.race([exited.then(()=>true),delay(8000,false,{ref:false})])) {child.kill();await exited;}
    rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  });
  const until=async check=>{for(let i=0;i<600 && child.exitCode===null;i++){if(await check())return;await delay(25);}throw Error("preview fixture stopped: "+out);};
  await until(()=>origin=out.match(/Gizmon ready at (http:\/\/127\.0\.0\.1:\d+)/)?.[1]);
  assert.ok(existsSync(join(copy,"data","gizmon.db")) && existsSync(join(home,".gizmon","stack.db")),"two separate files");

  const current=await (await call("/api/workspace")).json();
  const saved=await call("/api/workspace","PUT",{...current,
    blocks:[{id:"123e4567-e89b-12d3-a456-426614174000",tag:"Rule",text:"FROM-SETTINGS-FILE"}]});
  assert.equal(saved.status,200);
  assert.equal((await call("/api/live-lab","POST",{action:"ask",threadId:"Q-1234ABCD",prompt:"question",latest:"question"})).status,201);
  await until(()=>received().length);
  // The seeded Stack adds its own catalogue ahead of the request.
  const text=received()[0].text;
  assert.match(text,/Background notes the user saved in Gizmon Settings/);
  assert.match(text,/FROM-SETTINGS-FILE/);
  await until(async()=>(await (await call("/api/live-lab")).json()).status!=="running");
});
