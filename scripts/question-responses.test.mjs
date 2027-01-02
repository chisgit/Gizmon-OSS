import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {runInNewContext} from "node:vm";
import {once,EventEmitter} from "node:events";
import {connect} from "../host/local-claude.mjs";
import {localDatabase} from "./sqlite.mjs";
import worker from "../dist/server/index.js";

const source = readFileSync("client/app.js","utf8");
test("semantic suggestions need supporting evidence and never auto-link on synonyms alone",()=>{
  const match=runInNewContext(readFileSync("client/correlation.js","utf8")+"\nfindTurnRelationships");
  const rows=[{id:"01",title:"Session persistence"},{id:"02",title:"Session settings"}];
  const result=match({prompt:"Restore my conversations",concepts:["session persistence"]},rows);
  assert.equal(result.length,1);
  assert.equal(result[0].id,"01");
  assert.equal(result[0].useful,false);
  assert.equal(result[0].semantic,true);
});
test("Claude returns separate questions, editable recommendations and matching terms",async()=>{
  const bus=new EventEmitter();
  bus.send=value=>bus.emit("reply",value);
  const token="a".repeat(64);
  const questions=[{prompt:"Which view?",recommendation:"Start in chat."}];
  let schema;
  const ready=connect(bus,async args=>{
    if(args[0]==="auth")return {stdout:'{"loggedIn":true}'};
    schema=JSON.parse(args[args.indexOf("--json-schema")+1]);
    return {stdout:JSON.stringify({structured_output:{answer:"Two options.",questions,concepts:["home screen"]}})};
  });
  bus.emit("message",{token});
  await ready;
  const response=once(bus,"reply");
  bus.emit("message",{token,id:"job",chat:true,prompt:"What are the options?"});
  const [reply]=await response;
  assert.ok(schema.properties.questions.items.required.includes("recommendation"));
  assert.deepEqual(reply.questions,questions);
  assert.equal(reply.text,"Two options.");
  assert.deepEqual(reply.concepts,["home screen"]);
});
test("unknown questions get drafts, direct questions get answers, and existing answers are protected",async()=>{
  const DB=localDatabase();
  const records=new Map();
  const getJson=async(path,options={})=>{
    if(path==="/api/live-lab")return {text:"Claude response"};
    const r=await worker.fetch(new Request("http://localhost"+path,{...options,headers:{"oai-authenticated-user-id":"local-preview-user","Content-Type":"application/json"}}),{DB});
    assert.ok(r.ok,String(r.status));
    return r.json();
  };
  const generate=runInNewContext(source.slice(source.indexOf("const generatingQuestions"),source.indexOf("function setupQuestion"))+"\ngenerateQuestion",
    {getJson,records,rememberRecord:r=>records.set(r.id,r),renderStack(){},focusId:null,AbortSignal});
  const put=(id,change)=>getJson("/api/questions/"+id,{method:"PUT",body:JSON.stringify(change)});
  for(const [id,recipient] of [["Q-11111111",undefined],["Q-22222222","claude"]]){
    const q=await put(id,{create:true,prompt:"Which view?",revision:0,status:"open",recipient});
    await generate(q,{}, {}, {});
  }
  const draft=records.get("Q-11111111");
  assert.equal(draft.status,"open");
  assert.equal(draft.recommendation,"Claude response");
  assert.equal(draft.answer,"");
  const final=await put(draft.id,{revision:draft.revision,status:"answered",answer:"My own choice"});
  await generate(final,{}, {}, {});
  const direct=records.get("Q-22222222");
  assert.equal(direct.status,"answered");
  assert.equal(direct.answer,"Claude response");
  const thread=await put("Q-33333333",{create:true,revision:0,kind:"thread",prompt:direct.prompt,parent:direct.id,status:"open",
    messages:[{role:"user",content:direct.prompt},{role:"assistant",content:direct.answer,questions:[{prompt:"Confirm?",recommendation:"Yes"}]}]});
  const saved=(await getJson("/api/questions")).records;
  assert.equal(saved.find(r=>r.id===draft.id).answer,"My own choice");
  assert.equal(saved.find(r=>r.id===thread.id).messages[1].questions[0].recommendation,"Yes");
  assert.equal(thread.parent,direct.id);
  DB.close();
});

test("adding a conceptual match by hand fills empty context on both sides, never the answer",async()=>{
  const long="Restart recovery keeps saved sessions. ".repeat(60);
  for(const flags of [{reason:"Shared goal"},{semantic:true},{}]) {
    const records=new Map([
      ["T",{id:"T",kind:"thread",revision:1,related:[],answer:"",context:"",deep:""}],
      ["Q",{id:"Q",revision:1,related:[],answer:"",context:"",deep:""}],
      ["K",{id:"K",revision:1,related:[],answer:"Kept answer",context:"Kept context",deep:"Kept deep"}]]);
    const writes=[],clicks=[],notes={};
    const ctx={records,localClaude:false,activeThreadId:"T",claudeSubmitting:false,pendingTurn:null,lastLiveReply:null,passes:[],turnPassKey:"p",displayedPass:null,
      review:{},questionUrl:id=>id,writeTabState(){},renderStack(){},console,
      rememberRecord:r=>records.set(r.id,r),
      byId:()=>Object.assign(notes,{replaceChildren(){},append(){}}),
      document:{createElement:()=>({attrs:{},dataset:{},append(){},setAttribute(k,v){this.attrs[k]=v;},getAttribute(k){return this.attrs[k];},
        removeAttribute(k){delete this.attrs[k];},addEventListener(type,f){if(type==="click")clicks.push(f);}})},
      getJson:async(path,options)=>{
        const id=path.split("/").at(-1),{revision,addRelated,...fields}=JSON.parse(options.body),old=records.get(id);
        assert.equal(revision,old.revision);
        writes.push([id,fields]);
        return {...old,...fields,revision:revision+1,related:addRelated?[...old.related,addRelated]:old.related};
      }};
    runInNewContext(readFileSync("client/correlation.js","utf8")+"\n"+
      source.slice(source.indexOf("const linkSaves"),source.indexOf("async function sendChatTurn("))+
      source.slice(source.indexOf("function renderTurnReview"),source.indexOf("let autoLinking = false;")),ctx);
    ctx.renderTurnReview({id:"turn",threadId:"T",prompt:"How do restarts work?",reply:long,dismissed:[],
      suggestions:[{id:"Q",title:"Q",evidence:[],...flags},{id:"K",title:"K",evidence:[],...flags}]});
    for(const click of clicks) await click();
    assert.deepEqual(Array.from(records.get("T").related),["Q","K"]);
    for(const id of ["T","Q"]) {
      assert.match(records.get(id).context,/How do restarts work/,id);
      assert.ok(records.get(id).deep,id);
      assert.equal(!!records.get(id).answer,!Object.keys(flags).length,id+" answer is filled only for a direct match");
    }
    assert.ok(!writes.some(([id])=>id==="K"),"a complete entry is never written");
    assert.equal(records.get("K").answer,"Kept answer");
  }
});
test("clearing an unsaved draft restores its recommendation and saves nothing",async()=>{
  const code=source.slice(source.indexOf("function resizeAnswerInput("),source.indexOf("function beginAnswerEdit("))+
    source.slice(source.indexOf("async function saveAnswerEdit("),source.indexOf('questionView.addEventListener("click"'));
  for(const [record,value,message] of [
    [{recommendation:"Original draft"},"Original draft","Recommendation restored"],
    [{recommendation:"Original draft",answer:"Saved answer"},"Saved answer","Existing answer kept"],
    [{},"","Blank answer not saved"]]) {
    const status={},input={value:"  ",readOnly:false,dataset:{question:"Q"},style:{},scrollHeight:120,
      classList:{remove(){}},setAttribute(){},closest:()=>({querySelector:()=>status})};
    const ctx={records:new Map([["Q",record]]),getJson:()=>assert.fail("a cleared draft must not be saved")};
    await runInNewContext(code+"\nsaveAnswerEdit",ctx)(input);
    assert.equal(input.value,value);
    assert.equal(status.textContent,message);
    assert.equal(input.readOnly,true);
    assert.equal(input.style.height,"120px","the field fits the restored text");
  }
});
test("related goals need no shared words, stay suggestions, and exclude the source",()=>{
  const match=runInNewContext(readFileSync("client/correlation.js","utf8")+"\nfindTurnRelationships");
  const rows=[{id:"01",title:"Context recovery"},{id:"02",title:"Change management"},{id:"03",title:"Original"}];
  const local=match({prompt:"Where was I?"},rows);
  assert.equal(local[0].id,"01");
  assert.match(local[0].reason,/interrupted/);
  const result=match({prompt:"How can staff adopt the new tool?",threadId:"03",ideas:[
    {id:"02",reason:"Both address getting teams to adopt a different workflow."},
    {id:"03",reason:"Self"},{id:"99",reason:"Missing"}]},rows);
  assert.equal(result.length,1);
  assert.equal(result[0].id,"02");
  assert.equal(result[0].useful,false);
  assert.equal(result[0].evidence.length,0);
});

test("Claude receives bounded excerpts without message logs and can only suggest supplied IDs",async()=>{
  const {ideaCandidates}=await import("./local-claude.mjs");
  const candidates=ideaCandidates([{id:"01",title:"Relaunch",answer:"x".repeat(500),messages:[{content:"PRIVATE"}]},
    {id:"02",title:"Self"}].map(item=>({payload:JSON.stringify(item)})),"02");
  assert.equal(candidates.length,1);
  assert.equal(candidates[0].excerpt.length,140);
  const bus=new EventEmitter();
  bus.send=value=>bus.emit("reply",value);
  const token="a".repeat(64);
  let input;
  const ready=connect(bus,async (args,timeout,prompt)=>{
    if(args[0]==="auth")return {stdout:'{"loggedIn":true}'};
    input=prompt;
    return {stdout:JSON.stringify({structured_output:{answer:"A",questions:[],concepts:[],ideas:[
      {id:"99",reason:"Unknown"},{id:"01",reason:"Shared goal"},{id:"01",reason:"Duplicate"}]}})};
  });
  bus.emit("message",{token});
  await ready;
  const response=once(bus,"reply");
  bus.emit("message",{token,id:"job",chat:true,candidates,prompt:"What happens after a crash?"});
  const [reply]=await response;
  assert.match(input,/Relaunch/);
  assert.doesNotMatch(input,/PRIVATE/);
  assert.deepEqual(reply.ideas,[{id:"01",reason:"Shared goal"}]);
});
