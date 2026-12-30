import {test} from "node:test";
import assert from "node:assert/strict";
import app from "../dist/server/index.js";
import {localDatabase} from "./sqlite.mjs";

const site="https://pilot.example", path="/api/hosted-claude", enroll=path+"/workspace-request";
function fixture(){
  const db=localDatabase();
  const call=(path,{owner,method="GET",origin=site,body,enabled=true,hosted=true}={})=>{
    const headers=new Headers();
    if(owner)headers.set("oai-authenticated-user-id",owner);
    if(method==="POST")headers.set("origin",origin);
    if(body!==undefined)headers.set("content-type","application/json");
    return app.fetch(new Request(site+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body)}),
      {DB:db,GIZMON_HOSTED_CLAUDE:hosted?"1":"0",GIZMON_CLAUDE_ENROLLMENT:enabled?"1":"0"});
  };
  const request=(owner,options={})=>call(enroll,{owner,method:"POST",...options});
  const state=async owner=>(await (await call(path,{owner})).json()).enrollment;
  return {db,call,request,state};
}

test("enrollment is gated, sign-in required, and takes no input",async()=>{
  const {db,request,call}=fixture();
  assert.equal((await request(null)).status,401);
  assert.equal((await request("alice",{enabled:false})).status,404);
  assert.equal((await request("alice",{hosted:false})).status,404);
  assert.equal((await request("alice",{origin:"https://other.example"})).status,403);
  assert.equal((await request("alice",{body:{note:"unexpected input"}})).status,400);
  assert.equal((await call(enroll,{owner:"alice"})).status,405);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM hosted_claude_enrollment").first()).n,0);
});

test("an enrollment request is saved once, private to the requester, and never starts a worker",async()=>{
  const {db,request,state,call}=fixture();
  assert.equal(await state("alice"),"not_requested");
  const first=await request("alice");assert.equal(first.status,201);assert.equal((await first.json()).state,"requested");
  const repeat=await request("alice");assert.equal(repeat.status,200);assert.equal((await repeat.json()).state,"requested");
  assert.equal(await state("alice"),"requested");
  assert.equal(await state("bob"),"not_requested");
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM hosted_claude_workers").first()).n,0);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM hosted_claude_runs").first()).n,0);
  const closed=await (await call(path,{owner:"alice",enabled:false})).json();assert.equal(closed.enrollment,"closed");
});

test("operator assignment is not presented as provider authentication",async()=>{
  const {db,request,state,call}=fixture();
  await request("alice");
  await db.prepare("INSERT INTO hosted_claude_workers(owner,key_hash) VALUES(?,?)").bind("alice","fixture-only").run();
  assert.equal(await state("alice"),"ready_for_setup");
  const d=await (await call(path,{owner:"alice"})).json();
  assert.equal(d.enrolled,true);assert.equal(d.online,false);
  const repeat=await request("alice");assert.equal(repeat.status,200);assert.equal((await repeat.json()).state,"ready_for_setup");
});


test("no-input enrollment handles an empty request stream from a reverse proxy",async()=>{
 const db=localDatabase(), headers=new Headers({origin:site,"oai-authenticated-user-id":"fixture"});
 const body=new ReadableStream({start(c){c.close();}});
 const res=await app.fetch(new Request(site+enroll,{method:"POST",headers,body,duplex:"half"}),
   {DB:db,GIZMON_HOSTED_CLAUDE:"1",GIZMON_CLAUDE_ENROLLMENT:"1"});
 assert.equal(res.status,201);assert.equal((await res.json()).state,"requested");
});
