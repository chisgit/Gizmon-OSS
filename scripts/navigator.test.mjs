import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker from "../dist/server/index.js";
import { localDatabase } from "./sqlite.mjs";

function fixture() {
  const DB = localDatabase();
  return (path, { owner = "owner", update, crossSite = false, method } = {}) => {
    const headers = new Headers();
    if (owner) headers.set("oai-authenticated-user-id", owner);
    if (update) headers.set("content-type", "application/json");
    if (crossSite) headers.set("sec-fetch-site", "cross-site");
    return worker.fetch(new Request("https://navigator.test" + path, {
      method: method ?? (update ? "PUT" : "GET"),
      headers,
      body: update ? JSON.stringify(update) : undefined
    }), { DB });
  };
}

const update = (fields = {}) => ({
  revision: 0, status: "open", answer: "", context: "", deep: "", ...fields
});

test("API requires identity and rejects cross-site changes", async () => {
  const call = fixture();
  assert.equal((await call("/api/questions", { owner: null })).status, 401);
  assert.equal((await call("/api/questions/Q01", { update: update(), crossSite: true })).status, 403);
});

async function createQuestion(call,id,fields={}) {
  const result=await call("/api/questions/"+id,{update:update({create:true,prompt:"Test-only question "+id,...fields})});
  assert.equal(result.status,201);
  return result.json();
}
test("empty distribution starts with no imported user records",async()=>{
  const call=fixture();
  assert.deepEqual((await (await call("/api/questions")).json()).records,[]);
});
test("answer edits preserve unanswered entries and previous revisions", async () => {
  const call = fixture();
  const before=await createQuestion(call,"Q-00000002");
  await createQuestion(call,"Q-00000001");
  await createQuestion(call,"Q-00000003");
  const result = await call("/api/questions/Q-00000002", { update: update({ revision:before.revision,status: "answered", answer: "Test response" }) });
  assert.equal(result.status, 200);
  assert.equal((await result.json()).history[0].status, "open");
  const { records } = await (await call("/api/questions")).json();
  assert.equal(records.find(record => record.id === "Q-00000002").answer, "Test response");
  assert.equal(records.find(record => record.id === "Q-00000001").status, "open");
  assert.equal(records.find(record => record.id === "Q-00000003").status, "open");
  assert.equal((await call("/api/questions/Q-00000002", { update: update({ revision: before.revision+1, status: "answered" }) })).status, 400);
});

test("stackFill keeps truncated remainder without duplicating content", async () => {
  const { runInNewContext } = await import("node:vm");
  const { stackFill } = runInNewContext(
    readFileSync(new URL("../client/correlation.js", import.meta.url), "utf8") + "\n({ stackFill });"
  );
  const reply = "x".repeat(3000);
  const fill = stackFill({ answer:"", context:"Kept", deep:"" }, { prompt:"test", reply }, []);
  assert.equal(fill.answer.length, 1500);
  assert.equal(fill.deep.length, 1500);
  assert.equal(fill.answer + fill.deep, reply);
});

test("addRelated and removeRelated work when optional fields are absent", async () => {
  const call = fixture();
  await createQuestion(call,"Q-00000004");
  const records=await Promise.all(["Q-00000001","Q-00000002","Q-00000003"].map(id=>createQuestion(call,id)));
  for (const id of ["Q-00000001","Q-00000002","Q-00000003"]) {
    const current = records.find(record => record.id === id);
    const added = await call("/api/questions/" + id, { update: { revision:current.revision ?? 0, addRelated:"Q-00000004" } });
    assert.equal(added.status, 200, id + ": " + JSON.stringify(await added.clone().json()));
    const saved = await added.json();
    assert.ok(saved.related.includes("Q-00000004"), id);
    for (const field of ["answer","context","deep"]) assert.equal(saved[field] ?? "", current[field] ?? "", id + " " + field);
    const removed = await call("/api/questions/" + id, { update: { revision:saved.revision, removeRelated:"Q-00000004" } });
    assert.equal(removed.status, 200, id + ": " + JSON.stringify(await removed.clone().json()));
  }
});

test("a deferred follow-up retains its stable link and stays owner-scoped", async () => {
  const call = fixture();
  await createQuestion(call,"Q-00000008");
  const path = "/api/questions/Q-DEADBEEF";
  const change = update({ create: true, prompt: "Can the question be found later?", parent: "Q-00000008", status: "deferred", requestId: "qa-1" });
  assert.equal((await call(path, { update: { ...change, parent: "999" } })).status, 400);
  const first = await call(path, { update: change });
  assert.equal(first.status, 201);
  assert.equal((await first.json()).parent, "Q-00000008");
  assert.equal((await call(path, { update: change })).status, 200);
  const fresh = await (await call("/api/questions")).json();
  assert.equal(fresh.records.filter(record => record.id === "Q-DEADBEEF").length, 1);
  assert.equal(fresh.records.find(record => record.id === "Q-DEADBEEF").status, "deferred");
  const other = await (await call("/api/questions", { owner: "other" })).json();
  assert.ok(!other.records.some(record => record.id === "Q-DEADBEEF"));
});

test("only one editor can save against a revision", async () => {
  const call = fixture();
  const before=await createQuestion(call,"Q-00000001",{answer:"Original answer"});
  const path = "/api/questions/Q-00000001";
  const first = call(path, { update: update({ revision:before.revision,status: "answered", answer: "First change" }) });
  const second = call(path, { update: update({ revision:before.revision,status: "answered", answer: "Second change" }) });
  assert.deepEqual((await Promise.all([first, second])).map(result => result.status).sort(), [200, 409]);
  const response = await call("/api/questions", { method: "GET" });
  const { records } = await response.json();
  assert.ok(records.find(record => record.id === "Q-00000001").history[0].answer === "Original answer");
  assert.equal(response.headers.get("cache-control"), "private, no-store");
});

test("live lab uses private identity, rejects unsigned updates and protects a single queue slot", async () => {
  const DB = localDatabase();
  const send = (path, payload, auth = true, fetchSite) => {
    const headers = new Headers();
    if (auth) headers.set("oai-authenticated-user-id", "owner");
    if (fetchSite) headers.set("sec-fetch-site", fetchSite);
    if (payload) headers.set("content-type", "application/json");
    return worker.fetch(new Request("https://navigator.test" + path, {
      headers, method: payload ? "POST" : "GET", body: payload ? JSON.stringify(payload) : undefined
    }), { DB });
  };
  const lab="/api/live-lab", q={action:"queue"};
  assert.equal((await send(lab,undefined,false)).status,401);
  assert.equal((await send(lab,q,false)).status,401);
  assert.equal((await send(lab,q,true,"cross-site")).status,403);
  assert.equal((await send(lab+"/worker",{action:"poll"},false)).status,401);
  assert.equal((await send(lab,q)).status,503);
  await DB.prepare("UPDATE live_lab SET heartbeat=? WHERE slot=1").bind(Date.now()).run();
  assert.deepEqual((await Promise.all([send(lab,q),send(lab,q)])).map(r=>r.status).sort(),[201,409]);
  assert.equal((await (await send(lab)).json()).status,"queued");
  await DB.prepare("UPDATE live_lab SET state='running', claimed_at=? WHERE slot=1").bind(Date.now()-110000).run();
  assert.equal((await (await send(lab)).json()).status,"interrupted");
  assert.equal((await send(lab,{action:"ask",prompt:"  "})).status,400);
  const ask={action:"ask",prompt:"A real browser prompt 🌿"};
  assert.equal((await send(lab,ask,false)).status,401);
  assert.equal((await send(lab,ask,true,"cross-site")).status,403);
  assert.equal((await send(lab,ask)).status,201);
  const queued=await (await send(lab)).json();
  assert.equal(queued.status,"queued");
  assert.equal(queued.mode,"chat");
  assert.equal(queued.result,null);
  assert.ok(!JSON.stringify(queued).includes(ask.prompt));
  assert.equal((await send(lab,ask)).status,409);
  await DB.prepare("UPDATE live_lab SET updated_at=? WHERE slot=1").bind(Date.now()-110000).run();
  assert.equal((await (await send(lab)).json()).status,"interrupted");
  assert.equal((await send(lab,q)).status,201);
  await DB.prepare("UPDATE live_lab SET state='failed', result=?, updated_at=? WHERE slot=1")
    .bind(JSON.stringify({mode:"chat",model:"claude-unavailable",text:"",reason:"timeout"}),Date.now()).run();
  const terminal=await (await send(lab)).json();
  assert.equal(terminal.status,"failed");
  assert.equal(JSON.parse(terminal.result).reason,"timeout");
  const currentScript=await (await send("/app.js")).text();
  assert.doesNotThrow(()=>new Function(currentScript));
  assert.match(currentScript,/AbortSignal\.timeout/);
});

test("workspace saves validated settings and tags with owner isolation and revision checks", async () => {
  const DB=localDatabase();
  const call=(path,{owner="workspace-owner",body,method="GET",site}={})=>worker.fetch(new Request("https://navigator.test"+path,{method,headers:{
    ...(owner?{"oai-authenticated-user-id":owner}:{}),...(body?{"content-type":"application/json"}:{}),...(site?{"sec-fetch-site":site}:{})
  },body:body?JSON.stringify(body):undefined}),{DB});
  const path="/api/workspace";
  assert.equal((await call(path,{owner:null})).status,401);
  const initial=await (await call(path)).json();
  assert.equal(initial.settings.detail,"brief");
  const chosen={revision:0,settings:{detail:"deep",reminder:"threshold",threshold:2,tags:["Keep","Rule"]},blocks:[{id:"123e4567-e89b-12d3-a456-426614174000",text:"Decision stays.",tag:"Keep"}]};
  assert.equal((await call(path,{method:"PUT",body:chosen,site:"cross-site"})).status,403);
  assert.equal((await call(path,{method:"PUT",body:{...chosen,settings:{...chosen.settings,threshold:99}}})).status,400);
  assert.equal((await call(path,{method:"PUT",body:{...chosen,blocks:[{...chosen.blocks[0],tag:"Unknown"}]}})).status,400);
  assert.deepEqual((await Promise.all([call(path,{method:"PUT",body:chosen}),call(path,{method:"PUT",body:chosen})])).map(r=>r.status).sort(),[200,409]);
  assert.deepEqual(await (await call(path)).json(),{...chosen,revision:1});
  assert.deepEqual(await (await call(path,{owner:"other"})).json(),initial);
  const f=path+"/feedback";
  const feedback={question:"Q-00000009",id:"123e4567-e89b-12d3-a456-426614174001",text:"Keep this compact."};
  assert.equal((await call(f+"/reply",{method:"POST",body:{id:feedback.id,text:"Unsigned"}})).status,401);
  assert.equal((await call(f,{method:"POST",body:feedback})).status,201);
  assert.equal((await call(f,{method:"POST",body:feedback})).status,200);
  const notes=(await (await call(f)).json()).feedback;
  assert.equal(notes.length,1);assert.equal(notes[0].body,feedback.text);
  assert.deepEqual((await (await call(f,{owner:"other"})).json()).feedback,[]);
  const html=await (await call("/?q=Q-00000009&settings=1")).text();
  assert.match(html,/Workspace settings and feedback/);assert.match(html,/Feedback for Gizmon/);
  const script=await (await call("/app.js")).text();
  assert.doesNotThrow(()=>new Function(script));
});

test("turn pass ranks only relevant stack entries and is idempotent; dismissal does not edit records", async () => {
  const { readFile } = await import("node:fs/promises");
  const { runInNewContext } = await import("node:vm");
  const { findTurnRelationships, rememberTurnPass, dismissTurnLink, stackFill } = runInNewContext(
    await readFile(new URL("../client/correlation.js", import.meta.url), "utf8") +
      "\n({ findTurnRelationships, rememberTurnPass, dismissTurnLink, stackFill });"
  );
  const items = Object.freeze([
    Object.freeze({id:"F01",title:"Minimum living-object contract",context:"Persistent identity and typed relationships."}),
    Object.freeze({id:"F03",title:"First laboratory slice",prompt:"What should the first end-to-end lab experiment prove?",context:"Restart and recover a persistent object."}),
    Object.freeze({id:"Q-00000009",title:"Fast configurability",context:"Registry for settings and display defaults."})
  ]);
  const first={id:"first",prompt:"What is the minimum living-object contract for persistent identity and relationships?",reply:"Use stable identity and typed relationships."};
  const second={id:"second",prompt:"Could the first laboratory experiment prove restart recovery?",reply:"Check the same object after restart."};
  assert.equal(findTurnRelationships(first,items)[0].id,"F01");
  assert.equal(findTurnRelationships(second,items)[0].id,"F03");
  assert.equal(findTurnRelationships({prompt:"Confirm F03",reply:"Okay"},items)[0].explicit,true);
  assert.equal(findTurnRelationships({prompt:"banana salad",reply:"Fast configurability could be useful"},items).length,0);
  const saved=rememberTurnPass(first,items,[]);
  assert.equal(saved.length,1);
  assert.strictEqual(rememberTurnPass(first,items,saved),saved);
  assert.strictEqual(rememberTurnPass({id:"invalid",prompt:"F01",reply:""},items,saved),saved);
  const turn={prompt:"How should restart recovery work?",reply:"Keep a stable ID.\n\nRestart reloads the object from storage.\n\nLog every version."};
  const fill=stackFill({id:"F03",answer:"",context:"",deep:""},turn,["restart"]);
  assert.match(fill.answer,/Restart reloads/);
  assert.match(fill.context,/restart recovery/);
  assert.match(fill.deep,/stable ID/);
  assert.deepEqual(Object.keys(stackFill({answer:"Kept",context:"Kept",deep:"Kept"},turn,[])),[]);
  assert.equal(saved[0].reply,first.reply);
  const dismissed=dismissTurnLink(saved[0],"F01");
  assert.equal(dismissed.dismissed[0],"F01");
  assert.equal(saved[0].dismissed.length,0);
  assert.equal(rememberTurnPass(second,items,[dismissed]).length,2);
  const DB=localDatabase();
  const call=(resource)=>worker.fetch(new Request("https://navigator.test"+resource,{headers:{"oai-authenticated-user-id":"fixture-owner"}}),{DB});
  const page=await (await call("/?simulate=1")).text();
  assert.match(page,/Conversation simulation/);
  assert.match(page,/Suggested relationships/);
  assert.match(page,/No message goes to Claude/);
  const bundle=await (await call("/app.js")).text();
  assert.match(bundle,/reviewCompletedTurn/);
  assert.doesNotThrow(()=>new Function(bundle));
});

test("shortChatTitle trims filler, truncates cleanly, and never restores untrimmed text", () => {
  const source = readFileSync(new URL("../client/app.js", import.meta.url), "utf8");
  const match = source.match(/function shortChatTitle\(text\) \{[\s\S]*?\n\}/);
  assert.ok(match);
  const shortChatTitle = new Function(match[0] + "\nreturn shortChatTitle;")();
  assert.equal(shortChatTitle("So, what is Gizmon?"), "What is Gizmon?");
  assert.equal(shortChatTitle("A simple title."), "A simple title");
  assert.equal(shortChatTitle("Hi,"), "");
  assert.equal(shortChatTitle("ok,"), "");
  assert.equal(shortChatTitle(" "), "");
  assert.equal(shortChatTitle(null), "");
});

test("searchMatches ranks IDs and does not match everything on a bare #", () => {
  const source = readFileSync(new URL("../client/app.js", import.meta.url), "utf8");
  const match = source.match(/function searchMatches\(\) \{[\s\S]*?\n\}/);
  assert.ok(match);
  const make = () => new Function("search", "searchIndex",
    "let cachedSearchTerm = null, cachedSearchMatches = [];\n" + match[0] + "\nreturn searchMatches;");
  const searchIndex = new Map();
  for (const [id, label] of [["q01", "alpha"], ["q02", "q01 notes"], ["q10", "beta"]])
    searchIndex.set(id, { record: id, id, label, text: "" });
  const run = value => make()({ value }, searchIndex)();
  assert.deepEqual(run("#"), []);
  assert.deepEqual(run("# "), []);
  assert.deepEqual(run("#q01"), ["q01"]);
  assert.equal(run("q1")[0], "q01");
  assert.deepEqual(run("alp"), ["q01"]);
});

test("storeConversation saves to explicit origin thread, not active thread", async () => {
  const { runInNewContext } = await import("node:vm");
  const source = readFileSync(new URL("../client/app.js", import.meta.url), "utf8");
  const match = source.match(/async function storeConversation\([\s\S]*?\n}/);
  assert.ok(match);
  const saved = [];
  let activeRendered;
  let activeThreadId = "B";
  let activeMessages = [{ role:"user", content:"B original" }];
  const context = {
    activeThreadId, activeMessages, records:new Map([
      ["A",{id:"A",revision:1}],
      ["B",{id:"B",revision:1}]
    ]),
    saveThread: async (record,messages) => { saved.push({ id:record.id, revision:record.revision, messages }); },
    writeTabState: (key,value) => { if (key==="gizmon-active-chat-messages-v1") activeRendered=value; },
    renderChatMessages: () => {}, renderStack: () => {}
  };
  runInNewContext(match[0] + "\nthis.storeConversation=storeConversation;", context);
  const aReply = [{ role:"user", content:"A question" }, { role:"assistant", content:"A reply" }];
  await context.storeConversation(aReply,"A");
  assert.equal(saved.length, 1);
  assert.equal(saved[0].id, "A");
  assert.deepEqual(JSON.parse(JSON.stringify(saved[0].messages)), aReply);
  assert.equal(activeThreadId, "B");
  assert.equal(activeMessages[0].content, "B original");
  assert.equal(activeRendered, undefined);
});

test("storeConversation saves and renders when origin thread is still active", async () => {
  const { runInNewContext } = await import("node:vm");
  const source = readFileSync(new URL("../client/app.js", import.meta.url), "utf8");
  const match = source.match(/async function storeConversation\([\s\S]*?\n}/);
  assert.ok(match);
  const saved = [];
  let activeThreadId = "A";
  let activeMessages = [{ role:"user", content:"A original" }];
  const context = {
    activeThreadId, activeMessages, records:new Map([
      ["A",{id:"A",revision:1}]
    ]),
    saveThread: async (record,messages) => { saved.push({ id:record.id, messages }); },
    writeTabState: (key,value) => { if (key==="gizmon-active-chat-messages-v1") activeMessages = value; },
    renderStack: () => {}
  };
  runInNewContext(match[0] + "\nthis.storeConversation=storeConversation;", context);
  const aReply = [{ role:"user", content:"A question" }, { role:"assistant", content:"A reply" }];
  await context.storeConversation(aReply,"A");
  assert.equal(saved.length, 1);
  assert.equal(saved[0].id, "A");
  assert.deepEqual(JSON.parse(JSON.stringify(activeMessages)), aReply);
});

test("a result is saved to its originating thread and an absent job is never sent again", async()=>{
  const {runInNewContext}=await import("node:vm");
  const src=readFileSync(new URL("../client/app.js",import.meta.url),"utf8");
  const refresh=src.slice(src.indexOf("async function refreshClaude()"),src.indexOf('claudeAsk.addEventListener("click"'));
  const restore=src.slice(src.indexOf("function restorePendingDraft"),src.indexOf("restorePendingDraft(byId"));
  const receiptHelpers=src.slice(src.indexOf("function receiptCanRetry("),src.indexOf("function activateThread("));
  const notice=src.slice(src.indexOf("function showPendingNotice("),src.indexOf("async function saveThread("));
  const make=(state, localClaude=false)=>{
    const writes=[], saves=[], nodes=new Map(), calls=[], delays=[];
    const ctx={drafts:new Map([["A",""],["B","B draft"]]),draftEdits:new Map(),unsavedReplies:new Set(),activeMessages:[],claudeNotice:"",statusThreadId:"A",receipts:new Map(),failedReplyReceipts:new Map(),failedReplyKey:"failed",records:new Map([["A",{id:"A",revision:7,messages:[{role:"user",content:"A prompt"}]}]]),persistDraft(thread,draft){ctx.drafts.set(thread,draft);},activeThreadId:"B",pendingTurn:{id:"job-A",threadId:"A",revision:7,prompt:"A prompt",messages:[{role:"user",content:"A prompt"}]},chatHome:{},document:{},
      claudeRefreshing:false,claudePollDelay:0,localClaude,claudeAuthAttempt:null,claudeCodeForm:{},claudeCodeInput:{},turnErrors:{},lastWorkerState:"",claudeAsk:{},claudeStatus:{},claudeSubmitting:false,claudeError:"",claudePollTimer:0,lastLiveReply:null,
      pendingTurnKey:"pending",completedTurnKey:"complete",setTimeout(){},clearTimeout(){},window:{setTimeout(_,delay){delays.push(delay);}},
      console:{debug(){},warn(){}},
      liveRequest:async(...args)=>{calls.push(args);return localClaude ? {...state,threadId:"A",revision:7} : state;},
      byId:id=>{if(!nodes.has(id))nodes.set(id,{value:"B draft",removeAttribute(){}});return nodes.get(id);},
      writeTabState:(...args)=>writes.push(args),renderChatMessages(){},showActivity(){},reviewCompletedTurn(){},
      syncActiveMessages:()=>assert.fail("a background reply must not replace the active thread"),
      storeConversation:async(messages,id)=>saves.push([id,messages.map(m=>m.content).join(" / ")]),
    };
    return {ctx,writes,saves,calls,delays,run:()=>runInNewContext(receiptHelpers+"\n"+notice+"\n"+restore+"\n"+refresh+"\nrefreshClaude()",ctx)};
  };
  const reply=make({online:true,mode:"chat",status:"complete",id:"job-A",result:'{"text":"A reply"}'});
  await reply.run();
  assert.deepEqual(reply.saves,[["A","A prompt / A reply"]]);
  const lost=make({online:true,mode:"chat",status:"complete",id:"job-B"});
  await lost.run();
  assert.deepEqual(lost.calls,[[]]);
  assert.deepEqual(lost.saves,[]);
  assert.deepEqual(lost.writes,[["pending",null]]);
  assert.equal(lost.ctx.byId("chat-input").value,"B draft");
  assert.match(lost.ctx.claudeStatus.textContent,/not resent/);
  const running={online:true,mode:"chat",status:"running",id:"job-A"};
  assert.equal(lost.ctx.claudeStatus.className,"","a dropped request must not look active");
  const active=make(running);
  await active.run();
  assert.equal(active.ctx.claudeStatus.textContent,"Waiting for Claude");
  assert.equal(active.ctx.claudeStatus.className,"working","the dots move while Claude is running");
  active.ctx.liveRequest=async()=>{throw Error("offline");};
  await active.run();
  assert.equal(active.ctx.claudeStatus.className,"","the dots stop when the worker cannot be reached");
  assert.equal(active.ctx.claudeStatus.textContent,"","chat B has no pending request, so it shows no waiting or connection text");
  const cut=make(running);
  cut.ctx.activeThreadId="A";
  await cut.run();
  const reachable=cut.ctx.liveRequest;
  cut.ctx.liveRequest=async()=>{throw Error("offline");};
  await cut.run();
  assert.match(cut.ctx.claudeStatus.textContent,/^Connection lost\. .*cannot tell.*Nothing was resent\.$/);
  assert.doesNotMatch(cut.ctx.claudeStatus.textContent,/draft/i,"the sent text already left the composer");
  assert.equal(cut.ctx.pendingTurn.id,"job-A","the request stays pending");
  cut.ctx.activeThreadId="B";
  runInNewContext("showPendingNotice()",cut.ctx);
  assert.equal(cut.ctx.claudeStatus.textContent,"","switching chats does not carry the notice along");
  cut.ctx.activeThreadId="A";
  runInNewContext("showPendingNotice()",cut.ctx);
  assert.match(cut.ctx.claudeStatus.textContent,/Connection lost/);
  cut.ctx.liveRequest=reachable;
  await cut.run();
  assert.equal(cut.ctx.claudeStatus.textContent,"Waiting for Claude","the next successful poll recovers");
  assert.equal(cut.ctx.claudeStatus.className,"working");
  for(const pending of [true,false]) {
    const failed=make(running);
    failed.ctx.activeThreadId="A";
    if(!pending) failed.ctx.pendingTurn=null;
    failed.ctx.claudeError=failed.ctx.claudeStatus.textContent="Existing error";
    failed.ctx.liveRequest=async()=>{throw Error("offline");};
    await failed.run();
    assert.equal(failed.ctx.claudeStatus.textContent,"Existing error");
  }
  const dead=make({...running,online:false});
  dead.ctx.activeThreadId="A";
  await dead.run();
  assert.equal(dead.ctx.claudeStatus.className,"","a running job on an offline worker has no moving dots");
  assert.match(dead.ctx.claudeStatus.textContent,/stopped responding/);
  assert.equal(dead.ctx.pendingTurn.id,"job-A");
  const quitting=make(running,true);
  quitting.ctx.activeThreadId="A";
  await quitting.run();
  assert.equal(quitting.ctx.claudeStatus.className,"working");
  let quit;
  quitting.ctx.byId("quit-local").addEventListener=(_,run)=>{quit=run;};
  quitting.ctx.savingDraft=Promise.resolve();
  quitting.ctx.getJson=async()=>({settled:true});
  runInNewContext(src.slice(src.indexOf('byId("quit-local").addEventListener'),src.indexOf("function receiptCanRetry(")),quitting.ctx);
  await quit();
  assert.equal(quitting.ctx.claudeStatus.className,"","the dots stop once Quit ends polling");
  assert.match(quitting.ctx.claudeStatus.textContent,/^You quit Gizmon before this reply arrived/);
  const interrupted=make({online:false,mode:"chat",status:"interrupted",id:"job-A"},true);
  await interrupted.run();
  assert.equal(interrupted.ctx.drafts.get("A"),"A prompt");
  assert.equal(interrupted.ctx.byId("chat-input").value,"B draft");
  assert.equal(interrupted.ctx.pendingTurn,null);
  const newer=make({online:false,mode:"chat",status:"interrupted",id:"job-A"},true);
  newer.ctx.draftEdits.set("A","newer-edit");
  newer.ctx.drafts.set("A","");
  await newer.run();
  assert.equal(newer.ctx.drafts.get("A"),"");
  assert.equal(newer.ctx.byId("chat-input").value,"B draft");
  const card=make({online:false,mode:"chat",status:"interrupted",id:"job-A"},true);
  card.ctx.pendingTurn.fromCard=true;
  await card.run();
  assert.equal(card.ctx.drafts.get("A"),"");
  const local=make(running,true);
  await local.run();
  assert.deepEqual(local.delays,[250]);
  local.ctx.liveRequest=async()=>({online:true,mode:"chat",status:"complete",id:"job-A",result:"{"});
  await local.run();
  assert.deepEqual(local.delays,[250,10000]);
  assert.equal(local.ctx.pendingTurn.id,"job-A");
  assert.deepEqual(local.saves,[]);
  local.ctx.liveRequest=async()=>{throw new Error("Network unavailable");};
  local.ctx.claudePollDelay=1200;
  await local.run();
  assert.deepEqual(local.delays,[250,10000,10000]);
  const hosted=make(running);
  await hosted.run();
  assert.deepEqual(hosted.delays,[1200]);
  const race=make({online:true,status:"idle"},true);
  race.ctx.pendingTurn=null;
  race.ctx.claudePollDelay=10000;
  race.ctx.liveRequest=async()=>{
    race.ctx.pendingTurn={id:"job-new",threadId:"A"};
    return {online:true,status:"idle"};
  };
  await race.run();
  assert.deepEqual(race.delays,[250]);
  const failedSave=make({online:true,mode:"chat",status:"complete",id:"job-A",result:JSON.stringify({text:"full reply",questions:[{prompt:"question",recommendation:"answer"}]})},true);
  failedSave.ctx.activeThreadId="A";
  let received;failedSave.ctx.syncActiveMessages=messages=>{received=messages;};
  failedSave.ctx.storeConversation=async()=>{throw Error("This change is too large.");};
  await failedSave.run();
  assert.equal(received.at(-1).content,"full reply");
  assert.equal(received.at(-1).questions[0].recommendation,"answer");
  assert.equal(failedSave.ctx.unsavedReplies.has("A"),true);
  assert.equal(failedSave.ctx.receipts.get("A").id,"job-A");
  assert.equal(failedSave.ctx.claudeAsk.disabled,true);
  assert.match(failedSave.ctx.claudeStatus.textContent,/Nothing was resent/);
  assert.equal(failedSave.ctx.pendingTurn,null);
  assert.equal(failedSave.ctx.lastLiveReply,null);
  assert.equal(failedSave.calls.length,1);
  const stale=make({online:true,mode:"chat",status:"complete",id:"job-A",result:JSON.stringify({text:"earlier full reply",questions:[{prompt:"old Q",recommendation:"old A"}]})},true);
  stale.ctx.activeThreadId="A";
  stale.ctx.records.set("A",{id:"A",revision:8,messages:[{role:"user",content:"newer prompt"}]});
  stale.ctx.syncActiveMessages=()=>assert.fail("stale receipt cannot enter the transcript");
  await stale.run();assert.equal(stale.saves.length,0);assert.equal(stale.ctx.failedReplyReceipts.get("A").revision,7);
  assert.equal(stale.ctx.failedReplyReceipts.get("A").stale,true);assert.equal(stale.ctx.receipts.has("A"),false);
  assert.equal(stale.ctx.byId("unsaved-local-copy").value,"earlier full reply\n\nold Q\n\nold A");
  assert.equal(stale.ctx.claudeAsk.disabled,true);
  const conflictSave=make({online:true,mode:"chat",status:"complete",id:"job-A",result:JSON.stringify({text:"older result"})},true);
  conflictSave.ctx.activeThreadId="A";let rendered;
  conflictSave.ctx.syncActiveMessages=messages=>{rendered=messages;};
  conflictSave.ctx.storeConversation=async(_messages,_id,revision)=>{assert.equal(revision,7);throw Object.assign(Error("changed elsewhere"),{conflict:true});};
  conflictSave.ctx.refresh=async()=>conflictSave.ctx.records.set("A",{id:"A",revision:8,messages:[{role:"user",content:"newer prompt"}]});
  await conflictSave.run();
  assert.equal(rendered.at(-1).content,"newer prompt");assert.equal(conflictSave.ctx.failedReplyReceipts.get("A").stale,true);
  assert.equal(conflictSave.ctx.receipts.has("A"),false);assert.equal(conflictSave.ctx.byId("unsaved-local-copy").value,"older result");
  assert.equal(conflictSave.ctx.claudeAsk.disabled,true);
  const idle=make({online:true,status:"idle"},true);
  idle.ctx.pendingTurn=null;
  await idle.run();
  assert.deepEqual(idle.delays,[10000]);
});

test("switching threads during send keeps the original reply target",async()=>{
  const {runInNewContext}=await import("node:vm");
  const src=readFileSync(new URL("../client/app.js",import.meta.url),"utf8");
  const send=src.slice(src.indexOf('claudeAsk.addEventListener("click"'),src.indexOf('chatNew.addEventListener("click"'));
  const input={value:"send from A"},saves=[],writes=[];
  let click,ack;
  const ctx={localClaude:true,drafts:new Map([["A","send from A"]]),draftEdits:new Map(),unsavedReplies:new Set(),TextEncoder,persistDraft(thread,draft){ctx.drafts.set(thread,draft);},records:new Map([["A",{revision:7}]]),
    activeThreadId:"A",activeMessages:[],draftImages:[],imagePreparing:false,chatDraftRevision:0,claudeSubmitting:false,claudeRequested:false,claudeError:"",
    claudeAsk:{disabled:false,addEventListener:(_,f)=>{click=f;}},claudeStatus:{},claudeOutput:{},byId:()=>input,
    renderTurnReview(){},syncActiveMessages(){},refreshClaude:async()=>{},console:{debug(){}},
    storeConversation:async(_,id)=>saves.push(id),conversationPrompt:()=>"# input omitted from logs",
    liveRequest:()=>new Promise(resolve=>{ack=resolve;}),pendingTurn:null,pendingTurnKey:"pending",
    writeTabState:(_,value)=>writes.push(value.threadId)};
  runInNewContext(send,ctx);
  const sent=click();
  await new Promise(r=>setImmediate(r));
  ctx.activeThreadId="B";
  input.value="B draft";
  ack({id:"job-A"});
  await sent;
  assert.deepEqual(saves,["A"]);
  assert.deepEqual(writes,["A"]);
  assert.equal(ctx.pendingTurn.revision,7);
  assert.equal(ctx.drafts.get("A"),"");
  assert.equal(input.value,"B draft");
});

test("reloading a different thread never restores a pending draft there",async()=>{
  const {runInNewContext}=await import("node:vm");
  const src=readFileSync(new URL("../client/app.js",import.meta.url),"utf8");
  const boot=src.slice(src.indexOf("function restorePendingDraft"),src.indexOf("let chatDraftRevision"));
  const input={value:""}, pendingTurn={threadId:"A",prompt:"A draft"};
  runInNewContext(boot,{activeThreadId:"B",pendingTurn,byId:()=>input});
  assert.equal(input.value,"");
  runInNewContext(boot,{activeThreadId:"A",pendingTurn,byId:()=>input});
  assert.equal(input.value,"A draft");
});
test("auto-link completion respects manual removal during async fill", async () => {
  const {runInNewContext}=await import("node:vm");
  const src=readFileSync("client/app.js","utf8");
  const correlation=readFileSync("client/correlation.js","utf8");
  const original={id:"turn",threadId:"thread",suggestions:[
    {id:"A",title:"First",useful:true},
    {id:"B",title:"Second",useful:true}
  ],dismissed:[]};
  const records=new Map([["thread",{id:"thread",revision:1,related:["B"]}]]);
  const writes=[];
  let unblock, entered;
  const wait=new Promise(resolve=>{unblock=resolve;});
  const filling=new Promise(resolve=>{entered=resolve;});
  const ctx={pass:original,passes:[original],activeThreadId:"thread",records,claudeSubmitting:false,pendingTurn:null,
    getJson:async (url,opts)=>{
      const body=JSON.parse(opts.body);writes.push(body.addRelated);
      return {...records.get("thread"),related:[...records.get("thread").related,body.addRelated]};
    },
    rememberRecord:item=>records.set(item.id,item),
    fillAfterLink:async ()=>{entered();await wait;},
    writeTabState:()=>{},turnPassKey:"test",renderStack:()=>{},displayedPass:null,
    renderTurnReview:()=>{},console};
  runInNewContext(correlation.slice(correlation.indexOf("function dismissTurnLink("),correlation.indexOf("// Fields to fill"))+
    src.slice(src.indexOf("const linkSaves"),src.indexOf("async function sendChatTurn("))+
    src.slice(src.indexOf("let autoLinking = false;"),src.indexOf("if (simulationEnabled)",src.indexOf("let autoLinking = false;")))+
    "\nthis.task=autoLinkUseful(pass);",ctx);
  await filling;
  // Manual removal succeeds while the auto-linker is awaiting field backfill.
  records.set("thread",{...records.get("thread"),related:[]});
  runInNewContext('passes=[dismissTurnLink(dismissTurnLink(passes[0],"A"),"B")]',ctx);
  unblock();
  await ctx.task;
  assert.deepEqual(writes,["A"],"the removed second link must not be added by stale pass");
  assert.deepEqual(Array.from(ctx.passes[0].dismissed),["A","B"],"completion preserves explicit dismissals");
  assert.equal(ctx.passes[0].autoLinked,true);
});


test("rendered transcript child nodes group newest turn, title and older turns in reading order", async () => {
  const {runInNewContext} = await import("node:vm");
  const src = readFileSync("client/app.js", "utf8");
  const element = () => ({ children:[], append(...nodes){this.children.push(...nodes);},
    replaceChildren(){this.children=[];}, scrollIntoView(){}, get firstElementChild(){return this.children[0];} });
  const list = element(), divider = element(), statusRow = element(), status = {}, feed = {};
  let statusAbove = 0;
  list.before = node => { assert.equal(node, status); statusAbove++; };
  const ctx = {claudeMessages:list, chatDivider:divider, chatStatus:statusRow, claudeStatus:status, activityFeed:feed, statusThreadId:"demo", statusMessageIndex:0, document:{createElement:element},
    claudeOutput:{}, chatNew:{}, activeThreadId:"demo", localClaude:false, claudeError:false,
    claudeRequested:false, draftImages:[], imageCountLabel:()=>"", renderMarkdown:text=>text};
  runInNewContext(src.slice(src.indexOf("function chatTimeline("),src.indexOf("function shortChatTitle(")),ctx);
  const messages = ["user","assistant","assistant","user","assistant","user","assistant"]
    .map((role,index)=>({role,content:String(index)}));
  const order = () => list.children.map(node=>node===divider?"title":node===statusRow?"status":
    node.children[1].textContent ?? node.children[1].innerHTML);
  ctx.renderChatMessages([]);
  assert.deepEqual(order(), []);
  assert.equal(statusAbove, 1);
  ctx.renderChatMessages(messages.slice(0, 3));
  assert.deepEqual(order(), ["0","status","1","2"]);
  assert.ok(statusRow.children[0]===status && statusRow.children[1]===feed, "the step line sits under the status text");
  ctx.statusMessageIndex = 5;
  ctx.renderChatMessages(messages);
  assert.deepEqual(order(), ["5","status","6","title","3","4","0","1","2"]);
  ctx.renderChatMessages(messages.slice(0, 6));
  assert.deepEqual(order(), ["5","status","title","3","4","0","1","2"], "waiting shows under the newest message");
  ctx.statusThreadId = "other";
  ctx.renderChatMessages(messages.slice());
  assert.deepEqual(order(), ["5","6","title","3","4","0","1","2"], "another chat's status never attaches to this message");
  assert.equal(statusAbove, 2);
  const sameMessages = messages.slice();
  ctx.statusThreadId = null;
  ctx.renderChatMessages(sameMessages);
  assert.deepEqual(order(), ["5","6","title","3","4","0","1","2"], "new chat creation has no status anchor in another chat");
  ctx.statusThreadId = "demo";
  ctx.statusMessageIndex = -1;
  ctx.renderChatMessages(sameMessages);
  assert.deepEqual(order(), ["5","6","title","3","4","0","1","2"], "a rejected pre-dispatch prompt has no rendered message");
  ctx.statusMessageIndex = 5;
  ctx.renderChatMessages(sameMessages);
  assert.deepEqual(order(), ["5","status","6","title","3","4","0","1","2"], "same-array anchor updates must move the status");
});
