import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { validChatImages, boundedChatJson, nativeImageInput, nativeImageResult, MAX_IMAGE_BYTES } from "../host/chat-images.mjs";
import { connect } from "../host/local-claude.mjs";
import { start, handle } from "./local-claude.mjs";

const png = {mediaType:"image/png",data:"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+Vrq8AAAAASUVORK5CYII="};

test("images are bounded and must be canonical base64, with matching raster signatures",()=>{
  assert.deepEqual(validChatImages(undefined),[]);
  assert.deepEqual(validChatImages([png]),[png]);
  for (const input of [null,{},[png,png,png,png],[{...png,mediaType:"image/svg+xml"}],[{...png,mediaType:"image/jpeg"}],[{...png,mediaType:["image/png"]}],[{...png,data:png.data+"!"}],[{...png,data:"A".repeat(Math.ceil(MAX_IMAGE_BYTES/3)*4+4)}]]) {
    assert.throws(()=>validChatImages(input),RangeError);
  }
  const large = {...png,data:Buffer.concat([Buffer.from(png.data,"base64"),Buffer.alloc(4*1024*1024-Buffer.from(png.data,"base64").length)]).toString("base64")};
  assert.throws(()=>validChatImages([large,large,large]),/10 MB/);
});

test("declared oversized request is rejected before reading; streamed oversized request is bounded",async()=>{
  await assert.rejects(boundedChatJson(new Request("http://localhost",{method:"POST",headers:{"content-length":"999999999"},body:"{}"})),RangeError);
  const stream = new ReadableStream({start(controller){controller.enqueue(new Uint8Array(15*1024*1024));controller.close();}});
  await assert.rejects(boundedChatJson(new Request("http://localhost",{method:"POST",body:stream,duplex:"half"})),RangeError);
  assert.deepEqual(await boundedChatJson(new Request("http://localhost",{method:"POST",body:'{"action":"ask"}'})),{action:"ask"});
});

test("native image input and final result use true image content blocks, not paths",()=>{
  const message = JSON.parse(nativeImageInput("describe",[png]));
  assert.equal(message.type,"user");
  assert.deepEqual(message.message.content,[{type:"text",text:"describe"},{type:"image",source:{type:"base64",media_type:png.mediaType,data:png.data}}]);
  assert.deepEqual(nativeImageResult([JSON.stringify({type:"system"}),JSON.stringify({type:"result",result:"ok"})].join(String.fromCharCode(10))),{type:"result",result:"ok"});
});

test("worker switches only image chat to stream-json and preserves structured reply",async()=>{
  const token="e".repeat(64), bus=new EventEmitter(), calls=[];
  bus.send=value=>bus.emit("response",value);
  const connecting=connect(bus,async (args,_timeout,input)=>{
    if(args[0]==="auth")return {stdout:'{"loggedIn":true}'};
    calls.push({args,input});
    return {stdout:JSON.stringify({type:"result",structured_output:{answer:"Screenshot title",questions:[],ideas:[],concepts:[]}})+String.fromCharCode(10)};
  });
  bus.emit("message",{token});await connecting;
  const reply=once(bus,"response");bus.emit("message",{token,id:"image",chat:true,prompt:"read image",images:[png]});
  assert.equal((await reply)[0].text,"Screenshot title");
  assert.ok(calls[0].args.includes("--input-format"));
  assert.equal(calls[0].args[calls[0].args.indexOf("--output-format")+1],"stream-json");
  assert.ok(calls[0].args.includes("--json-schema"));
  assert.equal(JSON.parse(calls[0].input).message.content[1].source.data,png.data);
  assert.ok(!calls[0].args.includes(png.data));
  const rejected=once(bus,"response");bus.emit("message",{token,id:"background",prompt:"read image",images:[png]});
  assert.equal((await rejected)[0].reason,"provider_error");assert.equal(calls.length,1);
});

test("local chat forwards native blocks only for validated asks; no bytes in status",async t=>{
  const previous=process.env.GIZMON_NO_OPEN;process.env.GIZMON_NO_OPEN="1";
  t.after(()=>{if(previous===undefined)delete process.env.GIZMON_NO_OPEN;else process.env.GIZMON_NO_OPEN=previous;});
  const child=new EventEmitter(),sent=[];
  child.connected=true;
  child.send=(m,cb)=>{sent.push(m);cb?.(null);};
  start("fixture",()=>child);
  const {token}=sent[0];child.emit("message",{token,ready:true});
  const db={prepare:()=>({bind:()=>({all:async()=>({results:[]})})})};
  const post=body=>handle(new Request("http://localhost/api/live-lab",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)}),db);
  assert.equal((await post({action:"question",prompt:"x",images:[png]})).status,400);
  assert.equal((await post({action:"ask",prompt:"x",images:[{...png,mediaType:"image/svg+xml"}]})).status,400);
  assert.equal((await post({action:"ask",prompt:"x".repeat(32001)})).status,400);
  assert.equal((await post({action:"question",prompt:"x".repeat(18001)})).status,400);
  assert.equal(sent.length,1);
  assert.equal((await post({action:"ask",prompt:"short",latest:"x".repeat(20001)})).status,400);
  const long=await post({action:"ask",prompt:"x".repeat(32000),latest:"x".repeat(20000)});
  assert.equal(long.status,201);
  const longId=(await long.json()).id;
  assert.equal(sent.at(-1).prompt.length,32000);
  assert.equal(sent.at(-1).latest.length,20000);
  child.emit("message",{token,id:longId,text:"done"});
  const accepted=await post({action:"ask",prompt:"read",images:[png]});
  assert.equal(accepted.status,201);const {id}=await accepted.json();
  assert.deepEqual(sent.at(-1).images,[png]);assert.equal(sent.at(-1).id,id);
  child.emit("message",{token,id,text:"read image"});
  const state=await handle(new Request("http://localhost/api/live-lab"),db);
  assert.ok(!(await state.text()).includes(png.data));
});

test("4,000-character captions persist with count metadata, not original image bytes",async()=>{
  const [{default:worker},{localDatabase}] = await Promise.all([import("../dist/server/index.js"),import("./sqlite.mjs")]);
  const DB=localDatabase(),caption="a".repeat(4000);
  const post=(id,message)=>worker.fetch(new Request("http://localhost/api/questions/"+id,{method:"PUT",headers:{"content-type":"application/json","oai-authenticated-user-id":"local-preview-user"},body:JSON.stringify({create:true,revision:0,kind:"thread",prompt:"Photo caption",status:"open",messages:[message]})}),{DB});
  const result=await post("Q-1234ABCD",{role:"user",content:caption,imageCount:1,images:[png]});
  assert.ok(result.ok);const saved=await result.json();
  assert.deepEqual(saved.messages,[{role:"user",content:caption,imageCount:1}]);
  for(const [id,message] of [["Q-1234ABCE",{role:"user",content:"x",imageCount:4}],["Q-1234ABCF",{role:"assistant",content:"x",imageCount:1}]])
    assert.equal((await post(id,message)).status,400);
  DB.close();
});

test("Use reply requires explicit Send if images are staged or preparing",async()=>{
  const {readFileSync}=await import("node:fs");
  const {runInNewContext}=await import("node:vm");
  const source=readFileSync("client/app.js","utf8");
  const code=source.slice(source.indexOf("function appendUserQuestion("))+String.fromCharCode(10)+"appendUserQuestion";
  for(const [draftImages,imagePreparing,expected] of [[[],false,1],[[png],false,0],[[],true,0]]) {
    let sends=0,use;
    const node=()=>({append(){},setAttribute(){},replaceChildren(){},addEventListener(){}});
    const input={value:"",focus(){},dispatchEvent(){}};
    const context={localClaude:true,document:{createElement:node},questionButton:(name,fn)=>{if(name==="Use reply")use=fn;return node();},
      byId:()=>input,records:new Map(),crypto:{randomUUID:()=>"12345678-AAAA"},Event:class {},
      draftImages,imagePreparing,claudeSubmitting:false,claudeAsk:{disabled:false,click(){sends++;}}};
    const append=runInNewContext(code,context);
    append(node(),{prompt:"Which?",recommendation:"This option"},"thread");
    use();assert.equal(input.value,"This option");assert.equal(sends,expected);
  }
});

test("main Send and two recommendation cards dispatch only their own photos",async()=>{
  const {readFileSync}=await import("node:fs");
  const {runInNewContext}=await import("node:vm");
  const source=readFileSync("client/app.js","utf8");
  const send=source.slice(source.indexOf('claudeAsk.addEventListener("click"'),source.indexOf('chatNew.addEventListener("click"'));
  const append=source.slice(source.indexOf("function appendUserQuestion("));
  const requests=[],use=[],pastes=[];
  let click;
  const node=()=>({value:"",isConnected:true,append(){},setAttribute(){},replaceChildren(){},focus(){},addEventListener(type,fn){if(type==="paste")pastes.push(fn);}});
  const input={value:"composer",focus(){},dispatchEvent(){}};
  const ctx={localClaude:true,document:{createElement:node},questionButton:(name,fn)=>{if(name==="Use reply")use.push(fn);return node();},
    byId:()=>input,records:new Map(),crypto:{randomUUID:()=>"12345678-AAAA"},Event:class {},
    pasteImages:(photo,card)=>ctx.draftImages.push({...png,data:photo,card}),renderImageDraft(){},imageStatus(){},
    drafts:new Map(),draftEdits:new Map(),unsavedReplies:new Set(),TextEncoder,persistDraft(){},activeThreadId:"A",activeMessages:[],draftImages:[{...png,data:"composer-image"}],imagePreparing:false,
    chatDraftRevision:0,claudeSubmitting:false,claudeRequested:false,claudeError:"",
    claudeAsk:{disabled:false,addEventListener:(_,f)=>{click=f;}},claudeStatus:{},claudeOutput:{},
    renderTurnReview(){},syncActiveMessages(){},refreshClaude:async()=>{ctx.claudeAsk.disabled=false;ctx.pendingTurn=null;},console:{debug(){}},
    storeConversation:async()=>{},conversationPrompt:msgs=>msgs.at(-1).content,
    liveRequest:async req=>{requests.push(JSON.parse(req.body));return {id:"job"+requests.length};},
    pendingTurn:null,pendingImages:null,pendingTurnKey:"pending",writeTabState(){},AbortSignal};
  runInNewContext(send,ctx);
  const render=runInNewContext(append+"\nappendUserQuestion",ctx);
  const a={},b={};
  render(node(),{prompt:"Which?",recommendation:"Reply A"},"A",a);
  render(node(),{prompt:"Which?",recommendation:"Reply B"},"A",b);
  pastes[0]("photo-A");pastes[1]("photo-B");
  // Same prompt text, distinct cards. Redrawing does not promote either image.
  render(node(),{prompt:"Which?",recommendation:"Reply A"},"A",a);
  await use[2]();assert.equal(input.value,"composer");
  assert.deepEqual(ctx.draftImages.map(i=>i.data),["composer-image","photo-B"]);
  await click();await use[1]();
  assert.deepEqual(requests.map(r=>[r.prompt,r.images.map(i=>i.data)]),[
    ["Reply A",["photo-A"]],["composer",["composer-image"]],["Reply B",["photo-B"]]]);
  assert.equal(ctx.draftImages.length,0);
});

test("a failed photo turn restores only its own photos and never crosses threads",async()=>{
  const {readFileSync}=await import("node:fs");
  const {runInNewContext}=await import("node:vm");
  const s=readFileSync("client/app.js","utf8");
  const fn=s.slice(s.indexOf("function restoreTurnImages("),s.indexOf("let passes ="));
  const own={data:"A",card:{list:{isConnected:true}}},other={data:"B",card:{list:{isConnected:true}}};
  const pending={id:"job",imageCount:1,threadId:"chat",draftRevision:7};
  const ctx={draftImages:[other],pendingImages:{id:"job",images:[own]},activeThreadId:"chat",
    chatDraftRevision:7,imagePreparing:false,renderImageDraft(){},imageStatus(){}};
  const restore=runInNewContext(fn+"\nrestoreTurnImages",ctx);
  restore(pending);assert.deepEqual(ctx.draftImages,[other,own]);assert.equal(ctx.pendingImages,null);
  ctx.draftImages=[other];ctx.activeThreadId="different";ctx.pendingImages={id:"job",images:[own]};
  restore(pending);assert.deepEqual(ctx.draftImages,[other]);assert.equal(ctx.pendingImages,null);
});

test("away and back while a card photo is in flight cannot claim it was restored", async()=>{
  const {readFileSync}=await import("node:fs"),{runInNewContext}=await import("node:vm");
  const s=readFileSync("client/app.js","utf8"), display={}, notices=[];
  const list={isConnected:true},owner={list},input={};
  const ctx={localClaude:false,activeThreadId:"A",draftImages:[],pendingImages:{id:"job",images:[{card:owner}]},chatDraftRevision:7,
    imagePreparing:false,imageGeneration:0,imageInput:input,imageList:{},imagePicker:{},byId:()=>display,
    document:{querySelectorAll:()=>[]},renderTurnReview(){},writeTabState(){},activeChatKey:"chat",shortChatTitle:t=>t,setChatTitle(){},
    renderChatMessages(){list.isConnected=false;},imageStatus:m=>notices.push(m)};
  runInNewContext(s.slice(s.indexOf("function renderImageDraft"),s.indexOf("async function prepareImages"))+
    s.slice(s.indexOf("function activateThread"),s.indexOf("async function saveThread"))+
    s.slice(s.indexOf("function restoreTurnImages"),s.indexOf("let passes =")),ctx);
  const pending={id:"job",threadId:"A",draftRevision:7,imageCount:1};
  ctx.activateThread({id:"B"});ctx.activateThread({id:"A"});
  assert.match(ctx.restoreTurnImages(pending),/Reattach/);assert.equal(ctx.draftImages.length,0);
  assert.ok(!notices.some(n=>n.startsWith("Photos restored")));
});
test("independent photo drafts each have their own three-photo, ten-MiB budget",async()=>{
  const {readFileSync}=await import("node:fs"),{runInNewContext}=await import("node:vm");
  const s=readFileSync("client/app.js","utf8"); const MiB=1024*1024,notes=[];
  const a={list:{isConnected:true},note:{}},b={list:{isConnected:true},note:{}};
  const ctx={draftImages:[],localClaude:true,imageGeneration:0,imagePreparing:false,chatDraftRevision:0,
    imageInput:{},imageLimit:5*MiB,imageTotalLimit:10*MiB,imageTypes:new Set(["image/png"]),imageStatus:m=>notes.push(m),
    renderImageDraft(){},FileReader:class{readAsDataURL(){this.result="data:image/png;base64,YQ==";this.onload();}}};
  const prepare=runInNewContext(s.slice(s.indexOf("async function prepareImages"),s.indexOf('imagePicker.addEventListener'))+"\nprepareImages",ctx);
  const file=size=>({size,type:"image/png"});
  await prepare([file(4*MiB),file(4*MiB),file(2*MiB)],a);
  await prepare([file(MiB)],a);assert.match(a.note.textContent,/Maximum three/);
  await prepare([file(5*MiB),file(5*MiB)],b);await prepare([file(1)],b);assert.match(b.note.textContent,/10 MB total/);
  assert.deepEqual(notes,[],"a card's photos are not reported on the main composer");
  await prepare([file(5*MiB)]);assert.match(notes.at(-1),/1 image ready to send/);assert.match(b.note.textContent,/10 MB total/);
  assert.deepEqual([a,b,null].map(card=>ctx.draftImages.filter(i=>i.card===card).length),[3,2,1]);
});

test("the shared photo picker attaches files to the composer or reply card that opened it",async()=>{
  const {readFileSync}=await import("node:fs"),{runInNewContext}=await import("node:vm");
  const s=readFileSync("client/app.js","utf8").replace(/\r\n/g,"\n"),on={},prepared=[],buttons={};
  const node=()=>({append(){},setAttribute(){},replaceChildren(){},addEventListener(){}});
  const ctx={imagePicker:{addEventListener:(_,fn)=>{on.main=fn;}},
    imageInput:{files:["file"],click(){on.change();},addEventListener:(_,fn)=>{on.change=fn;}},
    prepareImages:async(files,card)=>{prepared.push([files[0],card]);},
    document:{createElement:node},questionButton:(name,fn)=>{buttons[name]=fn;return node();},
    records:new Map(),crypto:{randomUUID:()=>"12345678-AAAA"}};
  runInNewContext(s.slice(s.indexOf("let imagePickerCard"),s.indexOf("function pasteImages"))+s.slice(s.indexOf("function appendUserQuestion(")),ctx);
  const card={};
  ctx.appendUserQuestion(node(),{prompt:"Which?",recommendation:"This"},"A",card);
  buttons["+ Photo"]();on.main();
  assert.equal(prepared[0][1],card);
  assert.equal(prepared[1][1],null,"a reply pick must not capture the next composer pick");
});
