import assert from "node:assert/strict";
import { test } from "node:test";
import { readPcm, maxAudioBytes, voice, engineAvailable } from "../host/local-voice.mjs";

const pcm=(body,headers={})=>new Request("http://127.0.0.1/api/local-voice/transcribe",{
  method:"POST",body,headers:{"Content-Type":"application/octet-stream",...headers}
});
test("voice accepts bounded PCM16 and rejects malformed or oversized recordings",async()=>{
  assert.deepEqual(await readPcm(pcm(new Uint8Array([0,0,255,127]))),Buffer.from([0,0,255,127]));
  await assert.rejects(readPcm(pcm(new Uint8Array([0]))),TypeError);
  await assert.rejects(readPcm(pcm(new Uint8Array())),TypeError);
  await assert.rejects(readPcm(pcm(new Uint8Array([0,0]),{"Content-Type":"application/json"})),TypeError);
  await assert.rejects(readPcm(pcm(new Uint8Array(maxAudioBytes+2))),RangeError);
  const available=engineAvailable();
  assert.equal((await voice(pcm(new Uint8Array([0])))).status,available?400:503);
});
test("voice setup and transcription require POST",async()=>{
  const get=path=>new Request("http://127.0.0.1"+path);
  assert.equal((await voice(get("/api/local-voice/setup"))).status,405);
  assert.equal((await voice(get("/api/local-voice/transcribe"))).status,405);
});

test("quit cancels an in-flight PCM read and fences future speech requests",async()=>{
  const {voice:isolatedVoice,stopVoice,engineAvailable:available}=await import("../host/local-voice.mjs?quit-test");
  let cancelled=false;
  const request=new Request("http://127.0.0.1/api/local-voice/transcribe",{
    method:"POST",headers:{"Content-Type":"application/octet-stream"},duplex:"half",
    body:new ReadableStream({cancel(){cancelled=true;}})
  });
  if(!available())return; // Optional native dependency absent.
  const underway=isolatedVoice(request);
  assert.equal(await stopVoice(),true);
  assert.equal((await underway).status,503);
  assert.equal(cancelled,true);
  assert.equal((await isolatedVoice(pcm(new Uint8Array([0,0])))).status,503);
});

test("late microphone permission is stopped after leaving the chat",async()=>{
  const {readFile}=await import("node:fs/promises");
  const {runInNewContext}=await import("node:vm");
  const callbacks={},input={value:"draft"},elements=new Map();
  for(const id of ["local-voice-button","local-voice-cancel","local-voice-status"])
    elements.set(id,{addEventListener(_,fn){callbacks[id]=fn;}});
  elements.set("chat-input",input);
  let grant,stopped=0,requested=false;
  const permission=new Promise(resolve=>{grant=resolve;});
  const ctx={byId:id=>elements.get(id),window:{addEventListener(_,fn){callbacks.pagehide=fn;}},
    activeThreadId:"A",chatDraftRevision:0,replyCards:new Map(),AbortController,AbortSignal,clearTimeout,setTimeout,
    getJson:async()=>({available:true,ready:true}),
    navigator:{mediaDevices:{getUserMedia(){requested=true;return permission;}}}};
  runInNewContext(await readFile("client/local-voice.js","utf8"),ctx);
  const click=callbacks["local-voice-button"]();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(requested,true);
  callbacks.pagehide();
  grant({getTracks:()=>[{stop(){stopped++;}}]});
  await click;
  assert.equal(stopped,1);
  assert.equal(input.value,"draft");
});

test("late transcript cannot insert into an A→B→A composer",async()=>{
  const {readFile}=await import("node:fs/promises");
  const {runInNewContext}=await import("node:vm");
  const input={value:"unchanged",maxLength:20000,dispatchEvent(){throw Error("Unexpected insertion");}};
  const elements=new Map(["local-voice-button","local-voice-cancel","local-voice-status"].map(id=>[id,{addEventListener(){}}]));
  elements.set("chat-input",input);
  let reply;
  const deferred=new Promise(resolve=>{reply=resolve;});
  const ctx={byId:id=>elements.get(id),window:{addEventListener(){}},activeThreadId:"A",chatDraftRevision:0,replyCards:new Map(),chatHome:{hidden:false},
    AbortController,AbortSignal,clearTimeout,setTimeout,Blob,getJson:()=>deferred};
  runInNewContext(await readFile("client/local-voice.js","utf8"),ctx);
  const finishing=runInNewContext('voiceSession={target:mainVoice,thread:"A",revision:0,draft:"unchanged",audio:[new Uint8Array([0,0])],controller:new AbortController(),phase:"recording"};finishVoice(voiceSession)',ctx);
  ctx.activeThreadId="B";
  runInNewContext("cancelVoiceContext()",ctx);
  ctx.activeThreadId="A";
  reply({text:"stale dictate"});
  await finishing;
  assert.equal(input.value,"unchanged");
});

test("voice status reports both missing optional engine and ready model truthfully",async()=>{
  const {voiceStatus}=await import("../host/local-voice.mjs");
  const signal=new AbortController().signal;
  let checked=0;
  const candidate=async()=>{checked++;return {path:"fixture"};};
  assert.deepEqual(await (await voiceStatus(signal,false,candidate)).json(),{available:false,ready:false});
  assert.equal(checked,0);
  assert.deepEqual(await (await voiceStatus(signal,true,candidate)).json(),{available:true,ready:true});
  assert.equal(checked,1);
});

test("client disconnect aborts HTTP voice request but successful response does not",async()=>{
  const {createServer}=await import("node:http");
  const {voiceResponseSignal}=await import("../host/local-voice.mjs");
  let started,finished;
  const entered=new Promise(resolve=>{started=resolve;});
  const left=new Promise(resolve=>{finished=resolve;});
  const server=createServer((req,res)=>{
    const signal=voiceResponseSignal(res);
    if(req.url==="/success"){res.end("ok");res.once("close",()=>assert.equal(signal.aborted,false));return;}
    signal.addEventListener("abort",finished,{once:true});
    started();
  });
  try {
    await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
    const base="http://127.0.0.1:"+server.address().port;
    assert.equal(await (await fetch(base+"/success")).text(),"ok");
    const controller=new AbortController();
    const request=fetch(base+"/cancel",{signal:controller.signal});
    await entered;
    controller.abort();
    await assert.rejects(request,{name:"AbortError"});
    await Promise.race([left,new Promise((_,reject)=>setTimeout(()=>reject(Error("Host failed to observe disconnect")),2000))]);
  } finally {server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});

test("cancel during setup removes staging file and cancels stream without committing weights",async()=>{
  const {downloadModel}=await import("../host/local-voice.mjs");
  const {mkdtemp,readdir,rm}=await import("node:fs/promises");
  const {tmpdir}=await import("node:os");
  const {join}=await import("node:path");
  const folder=await mkdtemp(join(tmpdir(),"gizmon-voice-cancel-"));
  const controller=new AbortController();
  let entered,cancelled=false;
  const started=new Promise(resolve=>{entered=resolve;});
  const chunks=new ReadableStream({start(stream){stream.enqueue(new Uint8Array([1,2]));},pull(){entered();},cancel(){cancelled=true;}});
  try {
    const download=downloadModel({url:"https://example.invalid",target:join(folder,"model.gguf"),size:4,digest:"fixture"},controller.signal,
      async()=>new Response(chunks,{status:200}));
    await started;
    controller.abort();
    await assert.rejects(download);
    assert.equal(cancelled,true);
    assert.deepEqual(await readdir(folder),[]);
  } finally {await rm(folder,{recursive:true,force:true});}
});

test("cancel active recognition kills only its owned child; next request can complete",async()=>{
  const {recognize,stopVoice}=await import("../host/local-voice.mjs?recognition-cancel");
  const {EventEmitter}=await import("node:events");
  let killed=0,spawned=0;
  let active;
  function spawn(){
    spawned++;
    active=new EventEmitter();
    active.send=(_,callback)=>callback();
    active.kill=()=>{killed++;active.emit("close");};
    return active;
  }
  const controller=new AbortController();
  const first=recognize("fixture",Buffer.from([0,0]),controller.signal,spawn);
  controller.abort();
  await assert.rejects(first);
  assert.equal(killed,1);
  const next=recognize("fixture",Buffer.from([0,0]),new AbortController().signal,spawn);
  active.emit("message",{text:"actual fixture event"});
  assert.equal(await next,"actual fixture event");
  assert.equal(spawned,2);
  assert.equal(await stopVoice(),true);
  assert.equal(killed,2);
});

test("setup commits only a small fully verified mock asset",async()=>{
  const {downloadModel}=await import("../host/local-voice.mjs");
  const {createHash}=await import("node:crypto");
  const {mkdtemp,readdir,readFile,rm}=await import("node:fs/promises");
  const {tmpdir}=await import("node:os");
  const {join}=await import("node:path");
  const folder=await mkdtemp(join(tmpdir(),"gizmon-voice-verify-"));
  const content=new Uint8Array([1,2,3,4]);
  const digest=createHash("sha256").update(content).digest("hex");
  const signal=new AbortController().signal;
  const fetcher=async()=>new Response(content,{status:200});
  try {
    await downloadModel({url:"https://example.invalid",target:join(folder,"valid.gguf"),size:4,digest},signal,fetcher);
    assert.deepEqual(await readFile(join(folder,"valid.gguf")),Buffer.from(content));
    await assert.rejects(downloadModel({url:"https://example.invalid",target:join(folder,"invalid.gguf"),size:4,digest:"0".repeat(64)},signal,fetcher));
    assert.deepEqual(await readdir(folder),["valid.gguf"]);
  } finally {await rm(folder,{recursive:true,force:true});}
});

// Runs the real client/local-voice.js with one main composer and two reply cards.
async function voicePage(transcript,ready=true) {
  const {readFile}=await import("node:fs/promises");
  const {runInNewContext}=await import("node:vm");
  const listeners=new Map(),inputs=[],posts=[];
  const element=(value="")=>{
    const node={value,maxLength:4000,isConnected:true,textContent:"",focus(){},append(){},setAttribute(name,value){node[name]=value;},after(next){node.next=next;},
      addEventListener(type,fn){listeners.set(node,fn);},dispatchEvent(){inputs.push(node);}};
    return node;
  };
  const elements=new Map(["local-voice-button","local-voice-cancel","local-voice-status","chat-input"].map(id=>[id,element()]));
  const main=elements.get("chat-input");main.value="main draft";
  class AudioContext {
    sampleRate=16000;
    async resume(){}
    async close(){}
    createMediaStreamSource(){return {connect(){},disconnect(){}};}
    createScriptProcessor(){return ctx.mic={connect(){},disconnect(){}};}
  }
  const ctx={byId:id=>elements.get(id),activeThreadId:"A",chatDraftRevision:0,
    document:{createElement:()=>element()},
    window:{confirm:()=>true,addEventListener(){}},chatHome:{hidden:false},replyCards:new Map(),AbortController,AbortSignal,clearTimeout,setTimeout,Blob,AudioContext,
    Event:class {constructor(type){this.type=type;}},
    questionButton(label,fn){const button=element();button.textContent=label;listeners.set(button,fn);return button;},
    navigator:{mediaDevices:{getUserMedia:async()=>({getTracks:()=>[{stop(){ctx.stopped=(ctx.stopped ?? 0)+1;}}]})}},
    getJson:async(path,options)=>{
      if(path==="/api/local-voice")return {available:true,ready};
      posts.push(path);
      return {text:await transcript(options)};
    }};
  runInNewContext(await readFile("client/local-voice.js","utf8"),ctx);
  const card=value=>{
    const own={field:element(value),note:element()};
    ctx.replyCards.set(own,own);
    ctx.addReplyVoice(own,element());
    return own;
  };
  const press=button=>listeners.get(button)();
  const speak=()=>ctx.mic.onaudioprocess({inputBuffer:{getChannelData:()=>new Float32Array(16).fill(.5)}});
  // Stop waits for the audio block in progress; deliver it and let the request start.
  const stop=button=>{const finishing=press(button);speak();return new Promise(resolve=>setImmediate(()=>resolve({finishing})));};
  return {ctx,main,mainButton:elements.get("local-voice-button"),mainCancel:elements.get("local-voice-cancel"),
    mainStatus:elements.get("local-voice-status"),card,press,speak,stop,inputs,posts};
}

test("reply dictation fills only the card that started it, and never sends",async()=>{
  const page=await voicePage(async()=>"spoken words");
  const a=page.card("Reply A"),b=page.card("Reply B");
  await page.press(a.voiceButton);page.speak();
  assert.equal(a.voiceButton.textContent,"Stop dictation");
  assert.equal(b.voiceButton.disabled,true,"one microphone session at a time");
  assert.equal(page.mainButton.disabled,true);
  await page.press(b.voiceButton);
  assert.deepEqual(page.posts,[],"another composer cannot finish this recording");
  await page.press(a.voiceButton);
  assert.equal(a.field.value,"Reply A spoken words");
  assert.equal(b.field.value,"Reply B");
  assert.equal(page.main.value,"main draft");
  assert.deepEqual(page.posts,["/api/local-voice/transcribe"]);
  assert.equal(page.mainButton.disabled,false);
  assert.ok(page.ctx.stopped>=1,"the microphone is released");
});

test("a redraw keeps a reply recording on its card; a removed card cancels it",async()=>{
  const page=await voicePage(async()=>"late words");
  const a=page.card("Reply A");
  await page.press(a.voiceButton);page.speak();
  // renderChatMessages gives the same card object new elements and carries the text over.
  a.field.isConnected=false;
  Object.assign(a,{field:{...a.field,isConnected:true},note:{textContent:""}});
  const actions={append(){},after(next){this.next=next;}};
  page.ctx.addReplyVoice(a,actions);
  page.ctx.keepVoiceTarget();
  assert.equal(a.voiceButton.textContent,"Stop dictation");
  assert.match(actions.next.textContent,/Listening/);
  await page.press(a.voiceButton);
  assert.equal(a.field.value,"Reply A late words");
  await page.press(a.voiceButton);page.speak();
  a.field.isConnected=false;
  page.ctx.keepVoiceTarget();
  assert.equal(page.ctx.voiceBusy(a),false);
  assert.equal(page.posts.length,1);
});

test("cancelled, thread-switched or edited reply dictation inserts nothing",async()=>{
  let release;
  const page=await voicePage(()=>new Promise(resolve=>{release=resolve;}));
  const a=page.card("Reply A");
  const record=async()=>{await page.press(a.voiceButton);page.speak();};
  await record();
  page.press(a.voiceCancel);
  assert.equal(page.posts.length,0,"cancelled audio is not transcribed");
  for(const change of [()=>page.press(a.voiceCancel),
    ()=>{page.ctx.activeThreadId="B";page.ctx.cancelVoiceContext();page.ctx.activeThreadId="A";},
    ()=>{page.ctx.activeThreadId="B";}]) {
    await record();
    const {finishing}=await page.stop(a.voiceButton);
    assert.equal(typeof release,"function","the transcription is in flight");
    change();release("stale words");await finishing;
    assert.equal(a.field.value,"Reply A");
    page.ctx.activeThreadId="A";release=null;
  }
  await record();
  const {finishing}=await page.stop(a.voiceButton);
  a.field.value="Edited while transcribing";release("stale words");await finishing;
  assert.equal(a.field.value,"Edited while transcribing");
  assert.match(a.voiceStatus.textContent,/not inserted/);
  assert.equal(page.inputs.length,0);
});

// Runs the real client/local-voice.js with a fake mic; `ready` false exercises model setup.
async function mainPage({ready=true,reply=async()=>({text:"spoken words"})}={}) {
  const {readFile}=await import("node:fs/promises");
  const {runInNewContext}=await import("node:vm");
  const listeners={},posts=[],mic={stopped:0};
  const element=id=>({value:"",textContent:"",maxLength:4000,focus(){},dispatchEvent(){},addEventListener(_,fn){listeners[id]=fn;}});
  const elements=new Map(["local-voice-button","local-voice-cancel","local-voice-status","chat-input"].map(id=>[id,element(id)]));
  const input=elements.get("chat-input");input.value="typed";
  class AudioContext {
    sampleRate=16000;
    async resume(){}
    async close(){}
    createMediaStreamSource(){return {connect(){},disconnect(){}};}
    createScriptProcessor(){return mic.node={connect(){},disconnect(){}};}
  }
  const ctx={byId:id=>elements.get(id),window:{confirm:()=>true,addEventListener(_,fn){listeners.pagehide=fn;}},
    activeThreadId:"A",chatDraftRevision:0,replyCards:new Map(),chatHome:{hidden:false},AbortController,AbortSignal,clearTimeout,setTimeout,Blob,AudioContext,
    Event:class {},
    navigator:{mediaDevices:{getUserMedia:async()=>{
      let live=true;mic.opened=true; // Stopping a stopped track is a no-op, as in a browser.
      return {getTracks:()=>[{stop(){if(live){live=false;mic.stopped++;}}}]};
    }}},
    getJson:async(path,options)=>{
      if(path==="/api/local-voice")return {available:true,ready};
      posts.push({path,...options});
      return reply(options);
    }};
  runInNewContext(await readFile("client/local-voice.js","utf8"),ctx);
  const speak=(samples=16,level=.5)=>mic.node.onaudioprocess({inputBuffer:{getChannelData:()=>new Float32Array(samples).fill(level)}});
  return {ctx,input,mic,posts,speak,press:()=>listeners["local-voice-button"](),cancel:()=>listeners["local-voice-cancel"](),
    pagehide:()=>listeners.pagehide(),status:elements.get("local-voice-status")};
}
const settle=()=>new Promise(resolve=>setImmediate(resolve));
async function appSource(from,to) {
  const {readFile}=await import("node:fs/promises");
  const source=(await readFile("client/app.js","utf8")).replaceAll("\r\n","\n");
  const start=source.indexOf(from),end=to ? source.indexOf(to,start) : source.length;
  assert.ok(start>=0 && end>start,"client/app.js section found");
  return source.slice(start,end);
}

test("Stop keeps the final audio block before releasing the mic",async()=>{
  const page=await mainPage();
  await page.press();page.speak(16);
  const finishing=page.press();
  await settle();
  assert.equal(page.mic.stopped,0,"mic stays open for the block in progress");
  assert.equal(page.posts.length,0);
  page.speak(8);
  await finishing;
  assert.equal(page.mic.stopped,1);
  assert.equal(page.posts[0].body.size,(16+8)*2);
  assert.equal(page.input.value,"typed spoken words");
});

test("a silent mic cannot hang Stop, and cancel releases it at once",async()=>{
  const page=await mainPage();
  await page.press();page.speak();
  await page.press(); // No further block arrives; the bound ends the wait.
  assert.equal(page.mic.stopped,1);
  assert.equal(page.input.value,"typed spoken words");
  await page.press();page.speak();
  const finishing=page.press();
  page.cancel();
  assert.equal(page.mic.stopped,2,"released synchronously");
  await finishing;
  assert.equal(page.posts.length,1,"cancelled audio is not transcribed");
  assert.equal(page.input.value,"typed spoken words");
});

test("a photo change keeps main dictation; edited text still discards it",async()=>{
  const page=await mainPage();
  await page.press();page.speak();
  page.ctx.chatDraftRevision++; // What adding or removing a photo does.
  let finishing=page.press();page.speak();await finishing;
  assert.equal(page.input.value,"typed spoken words");
  await page.press();page.speak();
  page.input.value="edited";
  finishing=page.press();page.speak();await finishing;
  assert.equal(page.input.value,"edited");
  assert.match(page.status.textContent,/not inserted/);
});

test("navigation keeps model setup running, and finishing it never records or edits",async()=>{
  let done;
  const page=await mainPage({ready:false,reply:()=>new Promise(resolve=>{done=resolve;})});
  const setup=page.press();
  await settle();
  page.ctx.activeThreadId="B";page.input.value="other draft";
  page.ctx.cancelVoiceContext();
  assert.equal(page.posts[0].path,"/api/local-voice/setup");
  assert.equal(page.posts[0].signal.aborted,false);
  assert.equal(page.ctx.voiceDictating(),false,"setup does not block Send");
  done({ready:true});await setup;
  assert.equal(page.mic.opened,undefined);
  assert.equal(page.input.value,"other draft");
  assert.match(page.status.textContent,/Model ready/);
});

test("Cancel, page close and Quit still abort model setup",async()=>{
  for(const stop of ["cancel","pagehide","quit"]) {
    const page=await mainPage({ready:false,reply:({signal})=>new Promise((_,reject)=>signal.addEventListener("abort",()=>reject(signal.reason)))});
    const setup=page.press();
    await settle();
    if(stop==="quit")page.ctx.cancelVoice();else page[stop]();
    assert.equal(page.posts[0].signal.aborted,true,stop);
    await setup;
  }
});

test("Quit releases the mic before it waits for drafts or the server",async()=>{
  const {runInNewContext}=await import("node:vm");
  const page=await mainPage();
  await page.press();page.speak();
  let quit,draftSaved;
  const elements={"quit-local":{addEventListener(_,fn){quit=fn;}},"claude-connect":{hidden:true,textContent:""}};
  const requests=[],steps=[],claudeAsk={},claudeStatus={className:"working",textContent:"Waiting for Claude"};
  Object.assign(page.ctx,{byId:id=>elements[id],claudeAsk,claudeStatus,showActivity:turn=>steps.push(turn),claudeError:"",claudePollTimer:0,persistDraft(){},
    pendingTurn:{threadId:"A"},claudeSubmitting:false,activeMessages:[{role:"user",content:"typed"}],
    savingDraft:new Promise(resolve=>{draftSaved=resolve;}),getJson:async path=>{requests.push(path);return {settled:true};}});
  runInNewContext(await appSource('let claudeNotice = "";',"async function saveThread")
    +await appSource('byId("quit-local").addEventListener',"function receiptCanRetry"),page.ctx);
  const closing=quit();
  assert.equal(page.mic.stopped,1,"released even while the draft save is stuck");
  assert.deepEqual(requests,[]);
  // Awaiting the handler surfaces any failure in the rest of it.
  draftSaved();await closing;
  assert.deepEqual(requests,["/api/local-quit"]);
  assert.equal(claudeAsk.disabled,true);
  assert.equal(claudeStatus.className,"");
  assert.deepEqual(steps,[null],"the step line goes away");
  assert.match(claudeStatus.textContent,/You quit Gizmon before this reply arrived/);
  assert.equal(elements["claude-connect"].textContent,"Gizmon closed. Local workers stopped.");
});

test("Send refuses while the main composer is dictating, and nothing is sent or cleared",async()=>{
  const {runInNewContext}=await import("node:vm");
  const page=await mainPage();
  const claudeAsk={disabled:false,addEventListener(_,fn){this.click=fn;}};
  // Any step past the refusal would touch one of these.
  Object.assign(page.ctx,{claudeAsk,draftImages:[],imagePreparing:false,localClaude:true,draftEdits:new Map(),unsavedReplies:new Set(),
    activeMessages:[],pendingTurn:null,claudeSubmitting:false});
  runInNewContext(await appSource('claudeAsk.addEventListener("click"','chatNew.addEventListener("click"'),page.ctx);
  await page.press();page.speak();
  await claudeAsk.click();
  assert.equal(page.ctx.claudeSubmitting,false);
  assert.equal(page.input.value,"typed");
  assert.equal(page.mic.stopped,0,"dictation continues");
  assert.match(page.status.textContent,/Finish or cancel dictation/);
  const finishing=page.press();page.speak();await finishing;
  assert.equal(page.input.value,"typed spoken words","the speech is kept");
});

test("Use reply does not stage or send into a composer that is dictating",async()=>{
  const {runInNewContext}=await import("node:vm");
  const page=await mainPage();
  const buttons={},node=()=>({append(){},after(){},setAttribute(){},replaceChildren(){},addEventListener(){},focus(){}});
  let sends=0;
  const claudeAsk={disabled:false,click(){sends++;}};
  Object.assign(page.ctx,{document:{createElement:node},questionButton:(name,fn)=>{buttons[name]=fn;return node();},
    records:new Map(),crypto:{randomUUID:()=>"12345678-AAAA"},localClaude:true,draftImages:[],imagePreparing:false,claudeSubmitting:false,claudeAsk});
  const card={};
  runInNewContext(await appSource("function appendUserQuestion(")+"\nappendUserQuestion",page.ctx)(node(),{prompt:"Which?",recommendation:"This option"},"A",card);
  await page.press();page.speak();
  buttons["Use reply"]();
  assert.equal(page.input.value,"typed");
  assert.equal(sends,0);
  assert.match(card.note.textContent,/Finish or cancel dictation/);
  page.cancel();
  buttons["Use reply"]();
  assert.equal(page.input.value,"typed\n\nThis option");
  assert.equal(sends,1);
});

test("a photo note on a recording card leaves its own voice status alone, across redraws",async()=>{
  const {runInNewContext}=await import("node:vm");
  const page=await voicePage(async()=>"spoken words");
  const {ctx}=page;
  class Reader {readAsDataURL(){this.result="data:image/png;base64,YQ==";this.onload();}}
  Object.assign(ctx,{localClaude:true,draftImages:[],imagePreparing:false,imageGeneration:0,imageInput:{},imageLimit:100,imageTotalLimit:100,
    imageTypes:new Set(["image/png"]),imageStatus(){},renderImageDraft(){},FileReader:Reader,
    records:new Map(),crypto:{randomUUID:()=>"12345678-AAAA"}});
  runInNewContext(await appSource("async function prepareImages","imagePicker.addEventListener")+await appSource("function appendUserQuestion("),ctx);
  const card={},question={prompt:"Which?",recommendation:"Reply"};
  ctx.replyCards.set("a",card);
  ctx.appendUserQuestion({append(){}},question,"A",card);
  const status=card.voiceStatus;
  assert.equal(status.role,"status");
  await page.press(card.voiceButton);page.speak();
  card.list.isConnected=true;
  await ctx.prepareImages([{type:"image/png",size:1}],card);
  assert.match(card.note.textContent,/ready to send/);
  assert.match(status.textContent,/Listening/);
  ctx.appendUserQuestion({append(){}},question,"A",card);
  assert.equal(card.voiceStatus,status,"a redraw reuses the live status element");
  assert.match(status.textContent,/Listening/);
  await (await page.stop(card.voiceButton)).finishing;
  assert.equal(card.field.value,"Reply spoken words","the photo did not discard the dictation");
  assert.match(status.textContent,/Edit, then Use reply/);
});

test("model setup started from a card survives leaving it, with Cancel on the main composer",async()=>{
  for(const cancel of [false,true]) {
    let done;
    const page=await voicePage(()=>new Promise(resolve=>{done=resolve;}),false);
    const a=page.card("Reply A");
    const setup=page.press(a.voiceButton);
    await settle();
    page.ctx.cancelVoiceContext();
    page.ctx.replyCards.clear();a.field.isConnected=false;
    page.ctx.keepVoiceTarget();
    assert.deepEqual(page.posts,["/api/local-voice/setup"]);
    assert.equal(page.mainCancel.hidden,false);
    assert.match(page.mainStatus.textContent,/Downloading/);
    assert.equal(page.ctx.voiceDictating(),false);
    if(cancel){page.press(page.mainCancel);assert.match(page.mainStatus.textContent,/cancelled/);}
    done();await setup;
    if(!cancel)assert.match(page.mainStatus.textContent,/Model ready/);
    assert.equal(page.ctx.mic,undefined,"setup never opens the mic");
    assert.equal(page.main.value,"main draft");
    assert.equal(a.field.value,"Reply A");
    assert.equal(page.inputs.length,0);
  }
});

test("main Send is not blocked by a card that is recording",async()=>{
  const {runInNewContext}=await import("node:vm");
  const page=await voicePage(async()=>"spoken words");
  const a=page.card("Reply A");
  const claudeAsk={disabled:true,addEventListener(_,fn){this.click=fn;}};
  let checked=false;
  Object.assign(page.ctx,{claudeAsk,draftImages:[],localClaude:true,draftEdits:new Map(),unsavedReplies:new Set(),imagePreparing:true,
    imageStatus(){checked=true;}});
  runInNewContext(await appSource('claudeAsk.addEventListener("click"','chatNew.addEventListener("click"'),page.ctx);
  await page.press(a.voiceButton);page.speak();
  await claudeAsk.click();
  assert.equal(checked,true,"Send continues to its next check");
  assert.equal(page.mainStatus.textContent,"");
  assert.equal(page.ctx.voiceDictating(a),true);
});

test("Listening appears with the first real audio block, and that block is kept",async()=>{
  const page=await mainPage();
  await page.press();
  assert.match(page.status.textContent,/Starting microphone/);
  page.speak(16,0);
  assert.match(page.status.textContent,/Starting microphone/,"silent filler is not the microphone");
  page.speak(16);
  assert.match(page.status.textContent,/Listening/);
  const finishing=page.press();page.speak(8);await finishing;
  assert.equal(page.posts[0].body.size,(16+8)*2,"first and last blocks sent, filler dropped");
});

test("the start wait is bounded, and the 60 second limit runs from the first block",async()=>{
  for(const [blocks,expected] of [[0,/No audio arrived/],[1,/Listening/]]) {
    const page=await mainPage(),timers=[];
    page.ctx.setTimeout=(fn,ms)=>{timers.push({fn,ms});return timers.length;};
    page.ctx.clearTimeout=()=>{};
    await page.press();
    assert.deepEqual(timers.map(t=>t.ms),[5000,2000],"no recording limit while starting");
    if(blocks)page.speak(16,0);
    timers[1].fn();
    assert.match(page.status.textContent,expected);
    assert.equal(page.mic.stopped,blocks ? 0 : 1);
    assert.deepEqual(timers.map(t=>t.ms),blocks ? [5000,2000,60000] : [5000,2000]);
    if(blocks)page.cancel();
  }
});

test("Stop, Cancel, Quit and a thread switch release a starting mic, on main and reply targets",async()=>{
  for(const stop of ["press","cancel","pagehide","quit","switch"]) {
    const page=await mainPage();
    await page.press();
    assert.equal(page.ctx.voiceDictating(),true,"Send is refused while starting");
    if(stop==="quit")page.ctx.cancelVoice();else if(stop==="switch")page.ctx.cancelVoiceContext();else await page[stop]();
    assert.equal(page.mic.stopped,1,stop);
    page.speak();
    assert.doesNotMatch(page.status.textContent,/Listening/,stop);
    assert.equal(page.posts.length,0);
    assert.equal(page.input.value,"typed");
  }
  const page=await voicePage(async()=>"spoken words"),a=page.card("Reply A");
  await page.press(a.voiceButton);
  assert.match(a.voiceStatus.textContent,/Starting microphone/);
  assert.equal(a.voiceButton.disabled,false);
  await page.press(a.voiceButton);
  assert.match(a.voiceStatus.textContent,/Stopped before/);
  assert.equal(page.ctx.voiceDictating(),false);
  await page.press(a.voiceButton);page.speak();
  assert.match(a.voiceStatus.textContent,/Listening/);
  page.press(a.voiceCancel);
});

test("Start a thread refuses while main dictates, and the status returns to its phase",async()=>{
  const {runInNewContext}=await import("node:vm");
  const page=await mainPage();
  let submit;
  const byId=page.ctx.byId,saves=[];
  Object.assign(page.ctx,{byId:id=>id==="capture-form" ? {addEventListener(_,fn){submit=fn;}} : byId(id),
    crypto:{randomUUID(){saves.push("save");return "12345678-AAAA";}}});
  runInNewContext(await appSource('byId("capture-form").addEventListener("submit"','document.addEventListener("click"'),page.ctx);
  await page.press();page.speak();
  let restore;
  page.ctx.setTimeout=fn=>{restore=fn;return 0;};
  await submit({preventDefault(){}});
  assert.match(page.status.textContent,/before starting a thread/);
  assert.deepEqual(saves,[]);
  assert.equal(page.input.value,"typed");
  restore();
  assert.match(page.status.textContent,/Listening/);
  // A refusal must not overwrite a later phase or result.
  await submit({preventDefault(){}});
  page.cancel();restore();
  assert.match(page.status.textContent,/cancelled/);
});

test("the no-audio wait starts after the audio engine; a stuck engine is bounded and cancellable",async()=>{
  for(const outcome of ["starts late","times out","cancelled"]) {
    const page=await mainPage(),timers=[];
    let resume;
    page.ctx.AudioContext.prototype.resume=()=>new Promise(resolve=>{resume=resolve;});
    page.ctx.setTimeout=(fn,ms)=>{timers.push({fn,ms});return timers.length;};
    page.ctx.clearTimeout=()=>{};
    const starting=page.press();
    await settle();
    assert.deepEqual(timers.map(t=>t.ms),[5000],"no-audio timer waits for the engine");
    assert.match(page.status.textContent,/Starting microphone/);
    if(outcome==="starts late") {
      resume();await starting;
      assert.deepEqual(timers.map(t=>t.ms),[5000,2000]);
      page.speak();
      assert.match(page.status.textContent,/Listening/);
      page.cancel();
    } else if(outcome==="times out") {
      timers[0].fn();await starting;
      assert.match(page.status.textContent,/did not start audio recording/);
    } else {
      page.cancel();
      assert.equal(page.mic.stopped,1,"released while the engine is still starting");
      resume();await starting;
      assert.match(page.status.textContent,/cancelled/);
      assert.equal(timers.length,1);
    }
    assert.equal(page.mic.stopped,1,outcome);
    assert.equal(page.ctx.voiceDictating(),false);
  }
});

test("Start a thread also refuses while a reply card dictates, beside its own button",async()=>{
  const {runInNewContext}=await import("node:vm");
  const page=await voicePage(async()=>"spoken words"),a=page.card("Reply A");
  let submit,saves=0;
  const byId=page.ctx.byId;
  Object.assign(page.ctx,{byId:id=>id==="capture-form" ? {addEventListener(_,fn){submit=fn;}} : byId(id),
    crypto:{randomUUID(){saves++;return "12345678-AAAA";}}});
  runInNewContext(await appSource('byId("capture-form").addEventListener("submit"','document.addEventListener("click"'),page.ctx);
  await page.press(a.voiceButton);page.speak();
  await submit({preventDefault(){}});
  assert.equal(saves,0);
  assert.equal(page.main.value,"main draft");
  assert.match(page.mainStatus.textContent,/reply dictation before starting a thread/);
  assert.match(a.voiceStatus.textContent,/Listening/,"the card keeps recording");
  await (await page.stop(a.voiceButton)).finishing;
  assert.equal(a.field.value,"Reply A spoken words");
  assert.equal(page.mainStatus.textContent,"","the refusal goes when dictation ends");
});
