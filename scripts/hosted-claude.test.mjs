import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash,randomUUID } from "node:crypto";
import worker from "../dist/server/index.js";
import {localDatabase} from "./sqlite.mjs";

const site="https://pilot.example", path="/api/hosted-claude", workerPath=path+"/worker";
const alice="pilot-alice", bob="pilot-bob", keyA="a".repeat(64), keyB="b".repeat(64);
const hash=key=>createHash("sha256").update(key).digest("hex");
async function fixture(){
  const db=localDatabase();
  for(const [owner,key] of [[alice,keyA],[bob,keyB]])await db.prepare("INSERT INTO hosted_claude_workers(owner,key_hash) VALUES(?,?)").bind(owner,hash(key)).run();
  function call(p=path,{method="GET",owner,key,body,inactive=false,origin=site}={}){
    const headers=new Headers();
    if(owner)headers.set("oai-authenticated-user-id",owner);
    if(key)headers.set("authorization","Bearer "+key);
    if(body){headers.set("content-type","application/json");headers.set("origin",origin);}
    return worker.fetch(new Request(site+p,{method,headers,body:body?JSON.stringify(body):undefined}),{DB:db,GIZMON_HOSTED_CLAUDE:inactive?"0":"1"});
  }
  const instances=new Map([[keyA,randomUUID()],[keyB,randomUUID()]]);
  const generations=new Map(), high=new Map();
  const w=(key,body)=>{
    const instance=body.instance??instances.get(key)??randomUUID(), pair=key+instance;
    if(body.action==="register"){
      if(!generations.has(pair)){
        const v=(high.get(key)??0)+1;generations.set(pair,v);high.set(key,v);
      }
    }
    return call(workerPath,{method:"POST",key,body:{instance,generation:generations.get(pair),...body}});
  };
  for(const key of [keyA,keyB])assert.equal((await w(key,{action:"register"})).status,200);
  const submit=(owner,id,prompt,origin)=>call(path,{method:"POST",owner,body:{id,prompt,owner:bob},origin});
  return {db,call,w,submit};
}

test("pilot is disabled by default and expects authorized browser/worker identities",async()=>{
  const {db,call,w,submit}=await fixture();
  await db.prepare("UPDATE hosted_claude_workers SET seen_at=0").run();
  assert.equal((await call(path,{owner:alice,inactive:true})).status,404);
  assert.equal((await call()).status,401);
  assert.equal((await w("c".repeat(64),{action:"claim"})).status,401);
  assert.equal((await submit(alice,randomUUID(),"hello","https://other.example")).status,403);
  assert.equal((await submit(alice,randomUUID(),"hello")).status,503);
  assert.equal((await call("/hosted-claude")).status,200);
  const app=await (await call("/hosted-claude.js")).text();
  assert.ok(app.includes("textContent=run.reply"));
});

test("two users can submit concurrently; a worker credential cannot claim or finish another user's job",async()=>{
  const {call,w,submit}=await fixture();
  await w(keyA,{action:"heartbeat"});await w(keyB,{action:"heartbeat"});
  const idA=randomUUID(),idB=randomUUID();
  assert.equal((await submit(alice,idA,"alice-only")).status,201);
  assert.equal((await submit(bob,idB,"bob-only")).status,201);
  assert.equal((await submit(alice,idA,"alice-only")).status,200);
  assert.equal((await submit(alice,randomUUID(),"another run")).status,409);
  const claims=await Promise.all([w(keyA,{action:"claim"}),w(keyA,{action:"claim"})]);
  assert.deepEqual((await Promise.all(claims.map(r=>r.json()))).map(x=>x.job?.prompt).filter(Boolean),["alice-only"]);
  assert.equal((await (await w(keyB,{action:"claim"})).json()).job.id,idB);
  assert.equal((await w(keyB,{action:"finish",id:idA,reply:"wrong tenant",owner:alice})).status,409);
  assert.equal((await w(keyA,{action:"finish",id:idA,reply:"private answer"})).status,200);
  assert.equal((await w(keyB,{action:"finish",id:idB,reply:"separate answer"})).status,200);
  assert.deepEqual((await (await call(path,{owner:bob})).json()).runs.map(r=>[r.id,r.reply]),[[idB,"separate answer"]]);
  assert.deepEqual((await (await call(path,{owner:alice})).json()).runs.map(r=>[r.id,r.reply]),[[idA,"private answer"]]);
});

test("a stalled run becomes interrupted; reloading or a reconnect never replays it",async()=>{
  const {db,call,w,submit}=await fixture();
  await w(keyA,{action:"heartbeat"});
  const id=randomUUID();
  await submit(alice,id,"run once");await w(keyA,{action:"claim"});
  await db.prepare("UPDATE hosted_claude_runs SET updated_at=0 WHERE owner=? AND id=?").bind(alice,id).run();
  let res=await call(path,{owner:alice});
  assert.equal((await res.json()).runs[0].state,"interrupted");
  assert.equal((await w(keyA,{action:"finish",id,reply:"late result"})).status,409);
  assert.equal((await (await w(keyA,{action:"claim"})).json()).job,null);
  res=await submit(alice,id,"run once");
  assert.equal((await res.json()).state,"interrupted");
  assert.equal((await submit(alice,randomUUID(),"deliberate new send")).status,201);
});


test("new worker instance interrupts an in-flight run without waiting or replaying",async()=>{
  const {call,w,submit}=await fixture();
  const initial=randomUUID(),replacement=randomUUID(),id=randomUUID();
  await w(keyA,{action:"register",instance:initial});
  assert.equal((await submit(alice,id,"ordinary prompt")).status,201);
  assert.equal((await(await w(keyA,{action:"claim",instance:initial})).json()).job.id,id);
  assert.equal((await w(keyA,{action:"register",instance:replacement})).status,200);
  assert.equal((await w(keyA,{action:"register",instance:replacement})).status,200);
  assert.equal((await w(keyA,{action:"register",instance:initial})).status,409);
  assert.equal((await w(keyA,{action:"heartbeat",instance:initial})).status,409);
  const {online,runs}=await(await call(path,{owner:alice})).json();
  assert.equal(online,true);assert.equal(runs[0].state,"interrupted");assert.equal(runs[0].failure,"worker_restarted");
  assert.equal((await(await w(keyA,{action:"claim",instance:replacement})).json()).job,null);
  assert.equal((await submit(alice,randomUUID(),"new prompt")).status,201);
  assert.equal((await(await w(keyA,{action:"claim",instance:replacement})).json()).job.prompt,"new prompt");
});

test("a replacement worker may claim a still-queued run only once",async()=>{
  const {w,submit}=await fixture();
  const id=randomUUID(),replacement=randomUUID();
  assert.equal((await submit(alice,id,"new queued work")).status,201);
  assert.equal((await w(keyA,{action:"register",instance:replacement})).status,200);
  const first=await (await w(keyA,{action:"claim",instance:replacement})).json();
  const second=await (await w(keyA,{action:"claim",instance:replacement})).json();
  assert.equal(first.job.id,id);assert.equal(second.job,null);
});

test("successful old send preserves a newly typed draft",async()=>{
  const {readFile}=await import("node:fs/promises"),{runInNewContext}=await import("node:vm");
  const script=await readFile(new URL("../client/hosted-claude.js",import.meta.url),"utf8");
  for(const draft of ["new draft","first prompt"]){
    const items=new Map(),button={disabled:true};
    function el(id){
      if(!items.has(id))items.set(id,{handlers:{},value:"",querySelector:()=>button,addEventListener(n,f){this.handlers[n]=f;},append(){},replaceChildren(){}});
      return items.get(id);
    }
    const res=x=>({ok:true,status:200,json:async()=>x});
    let ack;
    runInNewContext(script,{document:{getElementById:el,createElement:el,hidden:false},setInterval:()=>1,clearInterval(){},crypto,
      fetch:async(_,o)=>o?.method==="POST"?new Promise(resolve=>{ack=()=>resolve(res({state:"queued"}));}):res({online:true,enrolled:true,runs:[]})});
    await new Promise(r=>setImmediate(r));
    const area=el("hosted-prompt");area.value="first prompt";
    const done=el("hosted-form").handlers.submit({preventDefault(){}});
    area.value=draft;area.handlers.input();ack();
    await done;assert.equal(area.value,draft);
  }
});


test("a delayed first registration cannot replace a newer boot",async()=>{
  const {w,submit,call}=await fixture();
  const fresh=randomUUID(),delayed=randomUUID();
  assert.equal((await w(keyA,{action:"register",instance:fresh,generation:30})).status,200);
  const id=randomUUID();
  assert.equal((await submit(alice,id,"healthy run")).status,201);
  assert.equal((await(await w(keyA,{action:"claim",instance:fresh})).json()).job.id,id);
  assert.equal((await w(keyA,{action:"register",instance:delayed,generation:29})).status,409);
  assert.equal((await(await call(path,{owner:alice})).json()).runs[0].state,"running");
  assert.equal((await w(keyA,{action:"finish",instance:fresh,id,reply:"done"})).status,200);
});
