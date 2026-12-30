import {test} from "node:test";
import assert from "node:assert/strict";
import {EventEmitter} from "node:events";
import {readFileSync} from "node:fs";
import {runInNewContext} from "node:vm";
import {stackInventory} from "../client/stack-order.js";
import {start,handle} from "./local-claude.mjs";
const src=readFileSync("client/app.js","utf8");
const part=(a,b)=>src.slice(src.indexOf(a),src.indexOf(b,src.indexOf(a)));

test("a completed job survives another tab sending and polling cannot replay it",async t=>{
  const before=process.env.GIZMON_NO_OPEN;
  process.env.GIZMON_NO_OPEN="1";
  t.after(()=>{if(before===undefined)delete process.env.GIZMON_NO_OPEN;else process.env.GIZMON_NO_OPEN=before;});
  const child=new EventEmitter(), sent=[];
  child.connected=true;
  child.send=(m,done)=>{sent.push(m);done();};
  start("fixture",()=>child);
  const {token}=sent[0];
  child.emit("message",{token,ready:true});
  const db={prepare:()=>({bind:()=>({all:async()=>({results:[]})})})};
  const call=async (url,options)=> (await handle(new Request("http://localhost"+url,options),db)).json();
  const send=prompt=>call("/api/live-lab",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({action:"ask",prompt})});
  const a=await send("first");
  child.emit("message",{id:a.id,token,text:"first answer"});
  const b=await send("second");
  const poll=runInNewContext(part("const liveRequest =","const turnErrors")+"\nliveRequest",
    {pendingTurn:a,localClaude:true,getJson:call,AbortSignal});
  const result=await poll();
  assert.equal(result.id,a.id);
  assert.equal(JSON.parse(result.result).text,"first answer");
  assert.equal(result.questionBusy,true);
  assert.equal((await call("/api/live-lab")).id,b.id);
  assert.equal(sent.length,3);
});

test("simulated matches on an active thread have no write controls or automatic writes",()=>{
  const rows=[];
  const ctx={records:new Map([["A",{id:"A"}],["B",{id:"B",title:"Restart recovery"}]]),activeThreadId:"A",
    stackInventory,review:{},byId:()=>({replaceChildren(){},append:row=>rows.push(row)}),questionUrl:id=>id,
    document:{createElement:tag=>({tag,children:[],append(...nodes){this.children.push(...nodes)}})}};
  runInNewContext(readFileSync("client/correlation.js","utf8")+"\n"+part("function renderTurnReview","async function fillStackEntry")+
    '\nreviewCompletedTurn({id:"sim-1",simulated:true,prompt:"restart recovery",reply:"restart recovery"});',ctx);
  assert.equal(rows.length,1);
  assert.equal(rows[0].children.length,1);
  assert.equal(rows[0].children[0].tag,"a");
});

test("failed turns stop polling the job and only restore an untouched originating draft",async()=>{
  for(const [status,active,value,revision,expected] of [
    ["failed","A","",1,"original"],["interrupted","A","",1,"original"],["failed","B","",1,""],
    ["failed","A","new",2,"new"],["failed","A","",2,""]]){
    const input={value};
    const ctx={activeThreadId:active,chatDraftRevision:revision,pendingTurn:{id:"job",threadId:"A",prompt:"original",draftRevision:1},
      chatHome:{},document:{},claudeRefreshing:false,claudePollDelay:0,localClaude:false,claudeAuthAttempt:null,claudeCodeForm:{},claudeCodeInput:{},turnErrors:{timeout:"timeout"},lastWorkerState:"",
      claudeAsk:{},claudeStatus:{},claudeSubmitting:false,claudeError:"",claudePollTimer:0,lastLiveReply:{threadId:"A"},
      pendingTurnKey:"pending",completedTurnKey:"complete",clearTimeout(){},window:{setTimeout(){}},
      console:{debug(){},warn(){assert.fail("unexpected error")}},byId:id=>id==="chat-input"?input:{},
      liveRequest:async()=>({id:"job",online:true,mode:"chat",status,result:'{"reason":"timeout"}'}),
      writeTabState(){},renderChatMessages(){},showActivity(){}};
    await runInNewContext(part("function restorePendingDraft","restorePendingDraft(byId")+part("async function refreshClaude()", 'claudeAsk.addEventListener("click"')+"\nrefreshClaude()",ctx);
    assert.equal(input.value,expected);
    assert.equal(ctx.pendingTurn,null);
    assert.equal(ctx.lastLiveReply,null);
  }
});

test("probe-like text cannot hide substantive requests, answers or decision history",()=>{
  const base={kind:"thread",prompt:"Reply with exactly OK",status:"open"};
  for(const record of [{...base,prompt:base.prompt+" if ready, otherwise explain"},
    {...base,messages:[{role:"user",content:base.prompt},{role:"assistant",content:"Needs approval"}]},
    {...base,history:[{status:"answered"}]}])assert.equal(stackInventory([record]).visible.length,1);
});

test("a saved thread lists its newest turn first in the page itself, without inline styles",()=>{
  const thread={id:"T",kind:"thread",title:"T",prompt:"T",status:"open",messages:[
    {role:"user",content:"one",imageCount:1},{role:"assistant",content:"reply one"},
    {role:"user",content:"two"},{role:"assistant",content:"reply two"},{role:"user",content:"three"}]};
  const view={},plain=()=>"";
  const ctx={focusId:"T",records:new Map([["T",thread]]),questionView:view,chatHome:{},localClaude:true,location:{},
    byId:()=>({}),escape:String,renderMarkdown:String,splitAnswer:()=>["",""],deeperExplanation:plain,statusBadge:plain,bodyText:String,
    renderRelationships:plain,renderHistory:plain,applyWorkspaceDetail(){},document:{}};
  runInNewContext(part("function imageCountLabel","function renderQuestion()")+part("function renderQuestion()","function renderStack")+
    part("function chatTimeline","let lastRenderedMessages")+"\nrenderQuestion()",ctx);
  const items=[...view.innerHTML.matchAll(/<li class="thread-message (\w+)">.*?<\/li>/g)];
  assert.deepEqual(items.map(m=>[m[1],m[0].match(/<(?:p|div class="md")>(.*?)</)[1]]),
    [["user","three"],["user","two"],["assistant","reply two"],["user","one"],["assistant","reply one"]]);
  assert.deepEqual(items.map(m=>m[0].includes("1 image attached")),[false,false,false,true,false]);
  assert.doesNotMatch(view.innerHTML,/style=/);
});

test("adding a match does not change the current thread while its Send is in flight",async()=>{
  for(const [state,expected] of [[{},["B","A"]],[{claudeSubmitting:true},["B"]],[{pendingTurn:{id:"job"}},["B"]]]) {
    const saved=[];
    const ctx={claudeSubmitting:false,pendingTurn:null,localClaude:true,lastLiveReply:null,console,
      records:new Map([["A",{id:"A",kind:"thread",revision:1}],["B",{id:"B",revision:1}]]),
      rememberRecord(){},getJson:async url=>{saved.push(url.split("/").at(-1));Object.assign(ctx,state);return {};}};
    runInNewContext(readFileSync("client/correlation.js","utf8")+"\n"+part("const linkSaves","async function sendChatTurn")+part("async function fillStackEntry","let autoLinking"),ctx);
    // The Send starts while the suggestion's own fill is being saved.
    await ctx.fillAfterLink("A",{id:"t",prompt:"question",reply:"answer"},{id:"B"},{contextOnly:true});
    assert.deepEqual(saved,expected);
  }
});

test("automatic links stop for a Send in flight and finish on a later pass",async()=>{
  for(const [busy,idle] of [[{claudeSubmitting:true},{claudeSubmitting:false}],[{pendingTurn:{id:"job"}},{pendingTurn:null}]]) {
    const first={id:"one",threadId:"T",prompt:"p",reply:"r",dismissed:[],suggestions:["A","B"].map(id=>({id,title:id,useful:true}))};
    const later={id:"two",threadId:"T",prompt:"p",reply:"r",dismissed:[],suggestions:[]};
    const writes=[];
    const ctx={passes:[first,later],activeThreadId:"T",claudeSubmitting:false,pendingTurn:null,displayedPass:null,reviewPaints:[],turnPassKey:"p",console,
      records:new Map([["T",{id:"T",revision:1,related:[]}]]),stackInventory:()=>({visible:[]}),rememberTurnPass:(turn,stack,prior)=>prior,
      writeTabState(){},renderStack(){},renderTurnReview(){},rememberRecord:r=>ctx.records.set(r.id,r),
      getJson:async(url,options)=>{const {addRelated}=JSON.parse(options.body),old=ctx.records.get("T");writes.push(addRelated);
        return {...old,revision:old.revision+1,related:[...old.related,addRelated]};},
      fillAfterLink:async()=>{if(writes.length===1)Object.assign(ctx,busy);}}; // The user presses Send here.
    runInNewContext(part("const linkSaves","async function sendChatTurn")+part("function reviewCompletedTurn","async function fillStackEntry")+part("let autoLinking","if (simulationEnabled)"),ctx);
    const settle=()=>new Promise(resolve=>setImmediate(resolve));
    ctx.reviewCompletedTurn(first);await settle();
    assert.deepEqual(writes,["A"],"nothing is linked during the Send");
    assert.equal(ctx.passes[0].autoLinked,false);
    assert.deepEqual(Array.from(ctx.passes[0].suggestions,s=>s.id),["A","B"],"B can still be added by hand");
    ctx.reviewCompletedTurn(first);await settle();
    assert.deepEqual(writes,["A"]);
    Object.assign(ctx,idle);
    ctx.reviewCompletedTurn(later);await settle(); // The next turn completed.
    assert.deepEqual(writes,["A","B"]);
    assert.equal(ctx.passes[0].autoLinked,true);
    assert.equal(ctx.passes[1].autoLinked,true,"the later turn is handled in the same call");
  }
});

// Real Send, link and review code against a fake Stack that enforces revisions.
function sendPage() {
  const requests=[],asks=[],clicks=[],notes={},held=[];
  let click;
  const node=()=>({attrs:{},dataset:{},append(){},setAttribute(k,v){this.attrs[k]=v;},getAttribute(k){return this.attrs[k];},
    removeAttribute(k){delete this.attrs[k];},addEventListener(type,fn){if(type==="click")clicks.push({button:this,fn});}});
  const input={value:"next message",focus(){}};
  const server=new Map([["T",{id:"T",kind:"thread",title:"T",revision:1,related:[],context:"kept",answer:"kept",deep:"kept"}],
    ["A",{id:"A",title:"A",revision:1,context:"kept",answer:"kept",deep:"kept"}],["B",{id:"B",title:"B",revision:1,context:"kept",answer:"kept",deep:"kept"}]]);
  const ctx={records:new Map(server),localClaude:true,activeThreadId:"T",activeMessages:[{role:"user",content:"first"},{role:"assistant",content:"reply"}],
    claudeSubmitting:false,pendingTurn:null,pendingImages:null,claudeError:"",claudeRequested:true,statusThreadId:"T",statusMessageIndex:0,chatDraftRevision:0,
    draftImages:[],imagePreparing:false,drafts:new Map(),draftEdits:new Map(),unsavedReplies:new Set(),passes:[],turnPassKey:"p",pendingTurnKey:"t",
    review:{},displayedPass:null,lastLiveReply:null,claudeStatus:{},claudeOutput:{},claudeAsk:{disabled:false,addEventListener(_,fn){click=fn;}},mainVoice:{},dictating:false,
    voiceDictating(){return ctx.dictating;},voiceRefuse(_,message){notes.refused=message;},showPendingNotice(){},
    byId:id=>id==="chat-input" ? input : Object.assign(notes,{replaceChildren(){},append(){}}),document:{createElement:node},questionUrl:id=>id,
    stackInventory:()=>({visible:[]}),writeTabState(){},renderStack(){},renderChatMessages(){},persistDraft(){},renderImageDraft(){},imageStatus(){},
    syncActiveMessages:messages=>{ctx.activeMessages=messages;},refreshClaude:async()=>{},rememberRecord:record=>{ctx.records.set(record.id,record);},
    console:{debug(){}},TextEncoder,AbortSignal,setTimeout,clearTimeout,crypto,
    liveRequest:async options=>{asks.push(JSON.parse(options.body));return {id:"job"};},
    getJson:async(url,options)=>{
      const id=url.split("/").at(-1),change=JSON.parse(options.body);
      requests.push(change);
      if(change.addRelated && ctx.hold)await new Promise((resolve,reject)=>held.push({resolve,reject}));
      const old=server.get(id);
      if(old.revision!==change.revision)throw Error("This question changed elsewhere. Reload it and try again.");
      const {revision,addRelated,...fields}=change;
      const next={...old,...fields,revision:revision+1,related:addRelated ? [...old.related,addRelated] : old.related};
      server.set(id,next);return next;
    }};
  ctx.hold=true;
  runInNewContext(readFileSync("client/correlation.js","utf8")+"\n"+part("function conversationPrompt","function syncActiveMessages")+
    part("async function saveThread","function conversationPrompt")+part("async function storeConversation","let pendingTurn")+
    part("let reviewPaints","if (simulationEnabled)")+part('claudeAsk.addEventListener("click"','chatNew.addEventListener("click"'),ctx);
  const pass=(id,...links)=>({id,threadId:"T",prompt:"p",reply:"r",dismissed:[],suggestions:links.map(link=>({id:link,title:link,useful:true,evidence:[]}))});
  return {ctx,input,server,requests,asks,clicks,notes,held,pass,send:()=>click(),saves:()=>requests.filter(change=>change.messages)};
}
const settle=()=>new Promise(resolve=>setImmediate(resolve));

test("Send pressed while a link is saving waits for it, then sends once at the new revision",async()=>{
  for(const source of ["automatic","manual"]) {
    const page=sendPage(),{ctx}=page,pass=page.pass("one","A","B");
    ctx.passes=[pass];
    let linking;
    if(source==="automatic")linking=ctx.linkPasses(pass);
    else {ctx.renderTurnReview(pass);linking=page.clicks[0].fn();}
    await settle();
    assert.equal(page.held.length,1,"the link save is in flight");
    const sending=page.send();
    void page.send(); // A second press must not send again.
    await settle();
    assert.equal(ctx.claudeSubmitting,true);
    assert.equal(page.saves().length,0,"the message waits for the link");
    if(source==="manual"){await page.clicks[1].fn();assert.equal(page.requests.length,1,"no new link starts");}
    page.held[0].resolve();
    await linking;await sending;
    assert.equal(ctx.claudeError,"",source);
    assert.deepEqual(page.requests.map(change=>[change.revision,change.addRelated ?? "message"]),[[1,"A"],[2,"message"]]);
    assert.deepEqual(page.asks.map(ask=>[ask.revision,ask.latest]),[[3,"next message"]]);
    assert.equal(ctx.pendingTurn.revision,page.server.get("T").revision,"the reply can be appended");
    assert.equal(page.input.value,"");
    if(source==="automatic")assert.equal(ctx.passes[0].linksWaiting,true,"B is kept for later");
  }
});

test("a failed or stuck link save never blocks Send",async()=>{
  for(const outcome of ["failed","stuck"]) {
    const page=sendPage(),{ctx}=page,pass=page.pass("one","A");
    ctx.passes=[pass];
    void ctx.linkPasses(pass);await settle();
    let expire;
    ctx.setTimeout=(fn,ms)=>{assert.equal(ms,5000);expire=fn;};
    const sending=page.send();await settle();
    assert.equal(page.asks.length,0);
    if(outcome==="failed")page.held[0].reject(Error("offline"));else expire();
    await sending;
    assert.equal(page.saves().length,1);
    assert.equal(page.asks.length,1,outcome);
    assert.equal(ctx.claudeSubmitting,false);
  }
});

test("a change during the wait sends nothing and keeps the draft",async()=>{
  const photo={mediaType:"image/png",data:"x"};
  const changes={
    switched:page=>{page.ctx.activeThreadId="A";page.ctx.activeMessages=[];page.input.value="other draft";},
    "switched back":page=>{page.ctx.activeMessages=[...page.ctx.activeMessages];},
    edited:page=>{page.input.value="next message, edited";},
    "photo added":page=>{page.ctx.draftImages=[photo];},
    "photo loading":page=>{page.ctx.imagePreparing=true;},
    dictating:page=>{page.ctx.dictating=true;},
    closing:page=>{page.ctx.claudeAsk.closing=true;}};
  for(const [name,change] of Object.entries(changes)) {
    const page=sendPage(),{ctx}=page,pass=page.pass("one","A");
    ctx.passes=[pass];
    const linking=ctx.linkPasses(pass);await settle();
    const sending=page.send();await settle();
    change(page);
    const draft=page.input.value;
    page.held[0].resolve();await linking;await sending;
    assert.deepEqual([page.saves().length,page.asks.length],[0,0],name);
    assert.equal(page.input.value,draft,name);
    assert.match(ctx.claudeError,/^Not sent/,name);
    assert.equal(ctx.claudeSubmitting,false,"Send can be pressed again");
    assert.equal(ctx.pendingTurn,null);
  }
});

test("a reply card redrawn during the wait sends its own text once",async()=>{
  for(const edited of [false,true]) {
    const page=sendPage(),{ctx}=page,pass=page.pass("one","A"),card={field:{value:"card reply",focus(){}}};
    ctx.passes=[pass];
    const linking=ctx.linkPasses(pass);await settle();
    const sending=ctx.sendChatTurn(card);await settle();
    card.field={value:edited ? "changed" : "card reply"};
    page.held[0].resolve();await linking;await sending;
    assert.deepEqual(page.asks.map(ask=>ask.latest),edited ? [] : ["card reply"]);
    assert.equal(page.input.value,"next message","the main draft is untouched");
  }
});

test("dictation refuses Send before any wait",async()=>{
  const page=sendPage(),{ctx}=page,pass=page.pass("one","A");
  ctx.passes=[pass];
  const linking=ctx.linkPasses(pass);await settle();
  ctx.dictating=true;
  await page.send(); // Resolves while the link is still in flight.
  assert.match(page.notes.refused,/dictation before sending/);
  assert.equal(ctx.claudeSubmitting,false);
  page.held[0].resolve();await linking;
  assert.equal(page.saves().length,0);
});

test("links added by an earlier turn update the buttons of the review on screen",async()=>{
  const page=sendPage(),{ctx}=page;
  ctx.hold=false;
  const earlier={...page.pass("one","A"),linksWaiting:true},shown=page.pass("two","A","B");
  shown.suggestions.forEach(link=>{link.useful=false;});
  ctx.passes=[earlier,shown];
  ctx.renderTurnReview(shown);
  const states=()=>page.clicks.map(({button})=>button.dataset.state);
  assert.deepEqual(states(),["suggested","suggested"]);
  await ctx.linkPasses(shown);
  assert.deepEqual(states(),["linked","suggested"]);
  assert.match(page.clicks[0].button.attrs["aria-label"],/^Remove/);
});
