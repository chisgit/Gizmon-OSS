import test from "node:test";
import assert from "node:assert/strict";
import {localDatabase} from "./sqlite.mjs";
import worker from "../dist/server/index.js";

const owner="local-preview-user";
function fixture(local) {
  const DB=localDatabase();
  return (path,change)=>worker.fetch(new Request("http://127.0.0.1"+path,{
    method:change?"PUT":"GET",headers:{"oai-authenticated-user-id":owner,"content-type":"application/json"},
    body:change?JSON.stringify(change):undefined
  }),{DB,...(local?{GIZMON_LOCAL_CHAT_LIMITS:true}:{})});
}
const path="/api/questions/Q-CAFE1234";
const create=messages=>({revision:0,create:true,kind:"thread",prompt:"Long local chat",context:"Long local chat",status:"open",messages});
const user=content=>({role:"user",content});
const assistant=content=>({role:"assistant",content});
test("local record stores a 20k message with escaped characters and its full 6k reply",async()=>{
  const call=fixture(true);
  const payload="A"+"\u0001".repeat(19998)+"Z";
  const initial=await call(path,create([user(payload)]));
  assert.equal(initial.status,201);
  const before=await initial.json();
  const escaped=n=>"Z"+"\u0001".repeat(n-2)+"W";
  const cards=Array.from({length:4},()=>({prompt:escaped(360),recommendation:escaped(4000)}));
  const completed=await call(path,{revision:before.revision,messages:[user(payload),{...assistant(escaped(6000)),questions:cards}]});
  assert.equal(completed.status,200);
  const saved=(await (await call("/api/questions")).json()).records.find(r=>r.id==="Q-CAFE1234");
  assert.equal(saved.messages[0].content,payload);
  assert.equal(saved.messages[1].content.length,6000);
  assert.deepEqual(saved.messages[1].questions,cards,"all escaped recommendation cards retained");
});
test("oversize local messages and old hosted scope stay rejected without record mutation",async()=>{
  assert.equal((await fixture(true)(path,create([user("z".repeat(20001))]))).status,400);
  assert.equal((await fixture(false)(path,create([user("z".repeat(4001))]))).status,400);
  const call=fixture(true);
  const initial=await call(path,create([user("x".repeat(20000)),assistant("y".repeat(6000)),user("z".repeat(4000))]));
  assert.equal(initial.status,201);
  const before=await initial.json();
  assert.equal((await call(path,{revision:before.revision,messages:[...before.messages,user("x")]})).status,400);
  const saved=(await (await call("/api/questions")).json()).records.find(r=>r.id==="Q-CAFE1234");
  assert.equal(saved.messages.length,3);
});
test("five turns totalling 18,000 user characters persist in order",async()=>{
  const call=fixture(true),messages=[];
  let revision=0;
  for(let i=0;i<5;i++){
    const content=String(i).repeat(3600);
    messages.push(user(content));
    const response=await call(path,i===0?create(messages):{revision,messages});
    assert.ok(response.ok);
    revision=(await response.json()).revision;
    messages.push(assistant("reply "+i));
    const complete=await call(path,{revision,messages});
    assert.ok(complete.ok);
    revision=(await complete.json()).revision;
  }
  const saved=(await (await call("/api/questions")).json()).records.find(r=>r.id==="Q-CAFE1234");
  assert.deepEqual(saved.messages,messages);
  assert.equal(saved.messages.filter(m=>m.role==="user").reduce((sum,m)=>sum+m.content.length,0),18000);
});

test("composer preflight leaves one-over draft in place and dispatches no model request",async()=>{
  const {readFileSync}=await import("node:fs"),{runInNewContext}=await import("node:vm");
  const src=readFileSync("client/app.js","utf8");
  const send=src.slice(src.indexOf('claudeAsk.addEventListener("click"'),src.indexOf('chatNew.addEventListener("click"'));
  for(const length of [20000,20001]){
    const input={value:"x".repeat(length)},saves=[],sends=[];
    const ctx={localClaude:true,activeThreadId:"A",drafts:new Map(),draftEdits:new Map(),unsavedReplies:new Set(),records:new Map([["A",{revision:7}]]),TextEncoder,persistDraft(){},renderChatMessages(){},activeMessages:[],draftImages:[],imagePreparing:false,chatDraftRevision:0,claudeSubmitting:false,claudeRequested:false,claudeError:"",
      claudeAsk:{disabled:false,addEventListener(){}},claudeStatus:{},claudeOutput:{},byId:()=>input,
      renderTurnReview(){},syncActiveMessages(){},refreshClaude:async()=>{},console:{debug(){}},
      storeConversation:async msgs=>saves.push(msgs),conversationPrompt:msgs=>msgs.at(-1).content,
      liveRequest:async opt=>{sends.push(JSON.parse(opt.body));return {id:"job"};},pendingTurn:null,pendingTurnKey:"pending",writeTabState(){}};
    runInNewContext(send,ctx);await ctx.sendChatTurn();
    if(length===20000){assert.equal(saves.length,1);assert.equal(sends[0].latest.length,20000);assert.equal(sends[0].prompt.length,20000);assert.equal(input.value,"");
      // Even a stale enabled button cannot dispatch while a previous receipt awaits save/recovery.
      ctx.claudeAsk.disabled=false;input.value="new draft";await ctx.sendChatTurn();
      assert.equal(saves.length,1);assert.equal(sends.length,1);assert.equal(input.value,"new draft");}
    else {assert.equal(saves.length,0);assert.equal(sends.length,0);assert.equal(input.value.length,20001);assert.match(ctx.claudeError,/draft is still here/);}
  }
});

test("non-thread stored kind cannot be spoofed by long local message update",async()=>{
  const call=fixture(true), seed="/api/questions/Q-00000002";
  assert.equal((await call(seed,{create:true,revision:0,status:"open",prompt:"Test-only question"})).status,201);
  const before=(await (await call("/api/questions")).json()).records.find(r=>r.id==="Q-00000002");
  const response=await call(seed,{revision:before.revision??0,kind:"thread",messages:[user("x".repeat(10000))]});
  assert.equal(response.status,400);
  const huge=await call(seed,{revision:before.revision??0,kind:"thread",messages:[user("x"+"\u0001".repeat(19998)+"y")]});
  assert.equal(huge.status,413);
  const after=(await (await call("/api/questions")).json()).records.find(r=>r.id==="Q-00000002");
  assert.deepEqual(after,before);
});

test("escaped draft avoids keepalive and sync backup survives until save ACK",async()=>{
  const {readFileSync}=await import("node:fs"),{runInNewContext}=await import("node:vm");
  const src=readFileSync("client/app.js","utf8");
  const fn=src.slice(src.indexOf("function persistDraft("),src.indexOf('byId("quit-local").addEventListener'));
  let written,ack;
  const payload="A"+"\u0001".repeat(19998)+"Z";
  const requests=[];
  const ctx={localClaude:true,activeThreadId:"A",drafts:new Map(),pendingDraftWrites:new Map(),pendingDraftKey:"backup",savingDraft:Promise.resolve(),
    TextEncoder,writeTabState:(_,data)=>{written=structuredClone(data);},getJson:(_path,options)=>{requests.push(options);return new Promise(resolve=>{ack=resolve;});},byId:()=>({value:payload})};
  runInNewContext(fn,ctx);
  ctx.persistDraft("A",payload);
  assert.deepEqual(written,[["A",payload]]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(requests[0].keepalive,false);
  assert.equal(JSON.parse(requests[0].body).draft,payload);
  ack({});await ctx.savingDraft;
  assert.deepEqual(written,[]);
});

test("history envelope preflight rejects before any save or dispatch",async()=>{
  const {readFileSync}=await import("node:fs"),{runInNewContext}=await import("node:vm");
  const src=readFileSync("client/app.js","utf8");
  const send=src.slice(src.indexOf('claudeAsk.addEventListener("click"'),src.indexOf('chatNew.addEventListener("click"'));
  const escaped=n=>"A"+"\u0001".repeat(n-2)+"B";
  const cards=Array.from({length:6},()=>({prompt:escaped(360),recommendation:escaped(4000)}));
  const history=[user("first"),{...assistant("reply"),questions:cards},user("second"),{...assistant("reply"),questions:cards}];
  const input={value:"next draft"},writes=[],saves=[],sends=[];
  const ctx={localClaude:true,activeThreadId:"A",drafts:new Map(),draftEdits:new Map(),unsavedReplies:new Set(),records:new Map([["A",{revision:7}]]),TextEncoder,persistDraft(){},renderChatMessages(){},
    activeMessages:history,draftImages:[],imagePreparing:false,chatDraftRevision:0,claudeSubmitting:false,claudeRequested:false,claudeError:"",
    claudeAsk:{disabled:false,addEventListener(){}},claudeStatus:{},claudeOutput:{},byId:()=>input,renderTurnReview(){},syncActiveMessages(){},refreshClaude:async()=>{},console:{debug(){}},
    storeConversation:async msgs=>saves.push(msgs),conversationPrompt:msgs=>msgs.at(-1).content,
    liveRequest:async opt=>{sends.push(JSON.parse(opt.body));return {id:"job"};},pendingTurn:null,pendingTurnKey:"pending",writeTabState:(_,v)=>writes.push(v)};
  runInNewContext(send,ctx);await ctx.sendChatTurn();
  assert.equal(saves.length,0);
  assert.equal(sends.length,0);
  assert.equal(input.value,"next draft");
  assert.match(ctx.claudeError,/too large to safely save/);
});

test("reopening a stale failed receipt cannot use a newer source revision",async()=>{
  const {readFileSync}=await import("node:fs"),{runInNewContext}=await import("node:vm");
  const source=readFileSync("client/app.js","utf8");
  const helpers=source.slice(source.indexOf("function receiptCanRetry("),source.indexOf("async function saveThread("));
  const old={id:"job",thread:"A",revision:7,sourceCount:1,sourcePrompt:"original",copyText:"earlier response"};
  const newer={id:"A",revision:8,prompt:"Newer chat",messages:[user("newer prompt")]};
  const nodes=new Map(),byId=id=>{if(!nodes.has(id))nodes.set(id,{value:"",removeAttribute(){}});return nodes.get(id);};
  const make=(receipt,record)=>({record,localClaude:true,activeThreadId:null,activeMessages:[],draftImages:[],imagePreparing:false,pendingImages:null,
    drafts:new Map(),draftEdits:new Map(),receipts:new Map([["A",receipt]]),failedReplyReceipts:new Map([["A",receipt]]),pendingTurn:null,
    records:new Map([["A",record]]),byId,persistDraft(){},writeTabState(){},activeChatKey:"active",pendingTurnKey:"pending",claudeAsk:{disabled:false},
    renderTurnReview(){},renderChatMessages(){},setChatTitle(){},shortChatTitle:t=>t});
  const stale=make(old,newer);
  runInNewContext(helpers+"\nactivateThread(record);",stale);
  assert.equal(stale.pendingTurn,null);
  assert.equal(stale.activeMessages[0].content,"newer prompt");
  assert.equal(byId("unsaved-local-copy").value,"earlier response");
  assert.match(byId("unsaved-local-note").textContent,/earlier transcript revision/);
  const same=make(old,{...newer,revision:7,messages:[user("original")]});
  runInNewContext(helpers+"\nactivateThread(record);",same);
  assert.equal(same.pendingTurn.revision,7);
  assert.equal(same.pendingTurn.threadId,"A");
  assert.equal(same.pendingTurn.messages[0].content,"original");
  assert.equal(same.claudeAsk.disabled,true);
});
