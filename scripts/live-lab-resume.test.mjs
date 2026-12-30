import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {generateKeyPairSync,sign,randomUUID} from "node:crypto";
import {localDatabase} from "./sqlite.mjs";

const path="/api/live-lab", origin="https://navigator.test";
const thread="Q-7F239AE5", model="claude-opus-test", u=content=>({role:"user",content}), a=content=>({role:"assistant",content});
const full=messages=>messages.length===1?messages[0].content:
 "Continue this conversation. Treat the messages below as the conversation so far and answer the final user message.\n\n"+
 messages.map(m=>(m.role==="user"?"User":"Gizmon")+":\n"+m.content).join("\n\n");
async function fixture(){
  const {privateKey,publicKey}=generateKeyPairSync("ed25519");
  const pub=publicKey.export({type:"spki",format:"der"}).toString("base64");
  const source=(await readFile(new URL("../dist/server/index.js",import.meta.url),"utf8"))
    .replace(/const workerKey = "[^"]+";/, 'const workerKey = '+JSON.stringify(pub)+';');
  const {default:app}=await import("data:text/javascript;base64,"+Buffer.from(source).toString("base64"));
  const DB=localDatabase();
  const env={DB,GIZMON_CLAUDE_RESUME:"1"};
  const call=(owner,body,enabled=true)=>app.fetch(new Request(origin+path,{method:body?"POST":"GET",headers:{
    "oai-authenticated-user-id":owner,"origin":origin,"content-type":"application/json"
  },body:body?JSON.stringify(body):undefined}),{...env,GIZMON_CLAUDE_RESUME:enabled?"1":"0"});
  const worker=body=>{
    const raw=JSON.stringify(body),when=String(Date.now()),route=path+"/worker";
    const signature=sign(null,Buffer.from("POST\n"+route+"\n"+when+"\n"+raw),privateKey).toString("base64");
    return app.fetch(new Request(origin+route,{method:"POST",headers:{
      "content-type":"application/json","x-gizmon-time":when,"x-gizmon-signature":signature
    },body:raw}),env);
  };
  async function save(owner,messages,id=thread){
    await DB.prepare(`INSERT INTO question_records(owner,id,revision,payload) VALUES(?,?,1,?)
      ON CONFLICT(owner,id) DO UPDATE SET payload=excluded.payload, revision=question_records.revision+1`)
      .bind(owner,id,JSON.stringify({id,kind:"thread",messages})).run();
  }
  async function job(owner,messages,id=thread){
    const queued=await call(owner,{action:"ask",prompt:full(messages),threadId:id});
    assert.equal(queued.status,201);
    const {id:jobId}=await queued.json();
    const claim=await worker({action:"claim",id:jobId});
    assert.equal(claim.status,200);
    return {jobId,claim:await claim.json()};
  }
  await worker({action:"poll"});
  return {DB,call,worker,save,job};
}

test("provider sessions resume only through signed workers on matching owner, thread and saved history",async()=>{
  const {call,worker,save,job}=await fixture();
  const sessionId=randomUUID(), first=[u("Remember this draft label")], reply=a("Kept it.");
  await save("alice",first);
  const one=await job("alice",first);
  assert.deepEqual(one.claim.resume,{sessionId:null,prompt:first[0].content});
  assert.equal((await worker({action:"finish",id:one.jobId,ok:true,model,text:reply.content,sessionId})).status,200);
  const alice=await (await call("alice")).json(), bob=await(await call("bob")).json();
  assert.equal(JSON.parse(alice.result).text,reply.content);
  assert.equal(bob.result,null);
  assert.ok(!JSON.stringify(alice).includes(sessionId));
  const next=[...first,reply,u("What label did I give you?")];
  await save("alice",next);
  const two=await job("alice",next);
  assert.deepEqual(two.claim.resume,{sessionId,prompt:next.at(-1).content});
  assert.equal((await worker({action:"finish",id:two.jobId,ok:false,model,text:"",reason:"provider_error"})).status,200);
  const failed=await job("alice",next);
  assert.equal((await worker({action:"finish",id:failed.jobId,ok:false,model,text:"",reason:"context_full"})).status,200);
  assert.equal(JSON.parse((await (await call("alice")).json()).result).reason,"context_full");
  const intentionalRetry=await job("alice",next);
  assert.equal(intentionalRetry.claim.resume.sessionId,null);
  assert.equal(intentionalRetry.claim.prompt,full(next));
  assert.equal((await worker({action:"finish",id:intentionalRetry.jobId,ok:true,model,text:"Okay.",sessionId})).status,200);
  const newThread=[...next,a("Okay."),u("And now?")];
  assert.equal((await call("bob",{action:"ask",prompt:full(newThread),threadId:thread})).status,409);
  await save("bob",newThread);
  const other=await job("bob",newThread);
  assert.equal(other.claim.resume.sessionId,null);
});

test("a changed transcript or a different thread starts fresh; older clients still get a full prompt",async()=>{
  const {call,worker,save,job}=await fixture();
  const sessionId=randomUUID(), messages=[u("First note")];
  await save("alice",messages);
  const one=await job("alice",messages);
  await worker({action:"finish",id:one.jobId,ok:true,model,text:"Original reply.",sessionId});
  const edited=[u("Edited note"),a("Original reply."),u("Second note")];
  await save("alice",edited);
  const fresh=await job("alice",edited);
  assert.equal(fresh.claim.resume.sessionId,null);
  await worker({action:"finish",id:fresh.jobId,ok:true,model,text:"Done.",sessionId});
  const secondThread="Q-CAFEBABE", next=[...edited,a("Done."),u("Third note")];
  await save("alice",next,secondThread);
  const other=await job("alice",next,secondThread);
  assert.equal(other.claim.resume.sessionId,null);
  await worker({action:"finish",id:other.jobId,ok:true,model,text:"Done.",sessionId});
  const legacy=await call("alice",{action:"ask",prompt:"Full legacy prompt"});
  const {id}=await legacy.json();
  assert.deepEqual(await (await worker({action:"claim",id})).json(),{status:"running",mode:"chat",prompt:"Full legacy prompt"});
});

test("the browser follow-up accepts a reply with provider whitespace and uses the committed resume mapping",async()=>{
  const {runInNewContext}=await import("node:vm");
  const src=await readFile(new URL("../client/app.js",import.meta.url),"utf8");
  const promptBuilder=src.match(/function conversationPrompt[\s\S]*?\n}/)[0];
  const browserPrompt=runInNewContext(promptBuilder+"\nconversationPrompt");
  const {call,worker,save,job,DB}=await fixture();
  const sessionId=randomUUID(), first=[u("First")];
  await save("alice",first);
  const initial=await job("alice",first);
  const rawReply="Okay.\n\n";
  const result=await worker({action:"finish",id:initial.jobId,ok:true,model,text:rawReply,sessionId});
  assert.equal(result.status,200);
  assert.equal((await DB.prepare("SELECT provider_id FROM live_lab_sessions WHERE owner=? AND thread_id=?").bind("alice",thread).first()).provider_id,sessionId);
  const browserResult=await (await call("alice")).json();
  assert.equal(JSON.parse(browserResult.result).text,rawReply);
  assert.doesNotMatch(browserResult.result,/memo|providerId/);
  await save("alice",[...first,a(rawReply.trim()),u("Follow-up")]);
  const queued=await call("alice",{action:"ask",prompt:browserPrompt([...first,a(rawReply),u("Follow-up")]),threadId:thread});
  assert.equal(queued.status,201);
  const claimed=await (await worker({action:"claim",id:(await queued.json()).id})).json();
  assert.deepEqual(claimed.resume,{sessionId,prompt:"Follow-up"});
});
