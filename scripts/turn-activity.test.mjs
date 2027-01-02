import test from "node:test";
import assert from "node:assert/strict";
import {EventEmitter} from "node:events";
import {readFileSync} from "node:fs";
import {homedir} from "node:os";
import {join, resolve} from "node:path";
import {PassThrough} from "node:stream";
import {runInNewContext} from "node:vm";
import {chatSessions} from "../host/chat-sessions.mjs";
import {turnActivity} from "../host/turn-activity.mjs";

const cwd = resolve("fixture-repo");
const event = (...content) => ({type:"assistant",message:{content}});
const tool = (name,input) => turnActivity(event({type:"tool_use",name,input}),cwd)[0];
const say = text => turnActivity(event({type:"text",text}),cwd)[0];

test("tool events become short labels with a safe target only",()=>{
  assert.equal(tool("Read",{file_path:join(cwd,"client","app.js")}),"Reading client/app.js");
  assert.equal(tool("Edit",{file_path:"client/style.css",old_string:"private body"}),"Editing client/style.css");
  assert.equal(tool("Write",{file_path:join(cwd,"docs","a.md"),content:"private body"}),"Writing docs/a.md");
  assert.equal(tool("NotebookEdit",{notebook_path:"a.ipynb"}),"Editing a.ipynb");
  assert.equal(tool("Bash",{command:"curl -H 'Authorization: Bearer fake-secret' x",description:"use fake-secret"}),"Running a command");
  assert.equal(tool("Grep",{pattern:"fake-secret",path:homedir()}),"Searching files");
  assert.equal(tool("WebSearch",{query:"fake-secret"}),"Searching the web");
  assert.equal(tool("WebFetch",{url:"https://user:fake-secret@docs.example.com/a?key=fake-secret"}),"Reading docs.example.com");
  assert.equal(tool("WebFetch",{url:"file:///etc/fake-secret"}),"Reading a web page");
  assert.equal(tool("Agent",{prompt:"fake-secret"}),"Starting a helper");
  assert.equal(tool("StructuredOutput",{answer:"fake-secret"}),"Writing the answer");
  assert.equal(tool("mcp__fake-secret__x",{}),"Using a connected tool");
  assert.equal(tool("constructor",{}),"Using a tool");
});

test("absolute home paths and token-like names never leave as targets",()=>{
  assert.equal(tool("Read",{file_path:join(homedir(),".gizmon","notes.txt")}),"Reading notes.txt");
  assert.equal(tool("Read",{file_path:"C:\\Users\\someone\\private\\notes.txt"}),"Reading notes.txt");
  assert.equal(tool("Read",{file_path:"/home/someone/private/notes.txt"}),"Reading notes.txt");
  assert.equal(tool("Read",{file_path:homedir()}),"Reading a file");
  assert.equal(tool("Read",{file_path:"keys/abcdefghij0123456789abcd"}),"Reading a file");
  assert.equal(tool("Read",{file_path:"a/".repeat(200)+"b.js"}),"Reading b.js");
});

test("assistant prose never becomes activity, even when mixed with tool use",()=>{
  for (const text of ["Synthetic inventory sentinel violet garden", "Run npm test now",
    "Run `npm test --all` now", "The password is an example"]) {
    assert.equal(say(text),undefined,text);
    assert.deepEqual(turnActivity(event({type:"text",text},{type:"tool_use",name:"Bash"}),cwd),
      ["Running a command"]);
  }
});

test("thinking, tool results, helper notes and malformed events give nothing",()=>{
  for(const bad of [null,undefined,1,"x",[],{},{type:"assistant"},{type:"assistant",message:{content:"x"}},event(null,1,{}),
    event({type:"thinking",thinking:"private"}),event({type:"tool_use"}),event({type:"text",text:7}),event({type:"other",text:"x"}),
    {type:"user",message:{content:[{type:"tool_result",content:"private"}]}},{type:"system",subtype:"init",cwd},
    {...event({type:"text",text:"helper note"}),parent_tool_use_id:"t"}]) assert.deepEqual(turnActivity(bad,cwd),[]);
  assert.equal(tool("Read",null),"Reading a file");
  assert.equal(tool("Read",{file_path:{}}),"Reading a file");
  assert.equal(turnActivity(event(...Array(50).fill({type:"tool_use",name:"Bash"})),cwd).length,8);
});

test("the running CLI reports steps for its own turn, and a failing listener cannot fail it",async()=>{
  const seen=[];
  let child;
  const pool=chatSessions("fake",{},()=>{},"linux",(bin,args)=>{
    child=new EventEmitter();
    const id=args[args.indexOf("--session-id")+1];
    Object.assign(child,{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),exitCode:null,signalCode:null,
      kill(){child.exitCode=0;child.emit("close");}});
    child.stdin.on("data",()=>{
      const read=name=>({...event({type:"tool_use",name:"Read",input:{file_path:name}}),session_id:id});
      for(const line of [read("a.js"),{...event({type:"text",text:"Synthetic inventory sentinel violet garden"}),session_id:id},{...read("other.js"),session_id:"other"},{type:"new_kind",session_id:id},null,read("b.js"),
        {type:"result",session_id:id,result:"ok"}]) child.stdout.write(JSON.stringify(line)+"\n");
    });
    return child;
  });
  const ask=listener=>pool.ask("a",[],cwd,"hi","hi",5000,[],listener);
  assert.equal(JSON.parse((await ask(label=>seen.push(label))).stdout).result,"ok");
  assert.deepEqual(seen,["Reading a.js","Reading b.js"]);
  assert.equal(JSON.parse((await ask(()=>{throw Error("listener");})).stdout).result,"ok");
  await pool.close();
});

test("the status route bounds steps, scopes them to the named running turn and never saves them",async t=>{
  const before=process.env.GIZMON_NO_OPEN;
  process.env.GIZMON_NO_OPEN="1";
  t.after(()=>{if(before===undefined)delete process.env.GIZMON_NO_OPEN;else process.env.GIZMON_NO_OPEN=before;});
  const {start,handle}=await import("./local-claude.mjs?activity");
  const child=new EventEmitter(), sent=[], saved=[];
  child.connected=true;
  child.disconnect=()=>{child.connected=false;child.emit("disconnect");};
  child.send=(message,done)=>{sent.push(message);done();};
  start("fixture",()=>child,()=>"unknown","linux");
  const token=sent[0].token, emit=message=>child.emit("message",{token,...message});
  emit({ready:true});
  const db={prepare:()=>({bind:(...values)=>({all:async()=>({results:[]}),first:async()=>null,run:async()=>{saved.push(values);}})})};
  const call=async(query="",body)=>(await handle(new Request("http://localhost/api/live-lab"+query,body && {method:"POST",
    headers:{"content-type":"application/json"},body:JSON.stringify(body)}),db)).json();
  const send=threadId=>call("",{action:"ask",prompt:"hi",threadId});
  const poll=id=>call("?job="+id);

  const a=await send("A");
  assert.deepEqual((await poll(a.id)).activity,[]);
  for(let i=0;i<30;i++) emit({id:a.id,activity:"step "+i+"x".repeat(500)});
  emit({id:a.id,activity:{bad:true}});
  emit({id:"other",activity:"wrong turn"});
  const running=await poll(a.id);
  assert.equal(running.status,"running");
  assert.equal(running.activity.length,8);
  assert.ok(running.activity[7].startsWith("step 29") && running.activity.every(step=>step.length<=240));
  assert.equal((await call()).activity,undefined,"a page that does not name the turn sees no steps");
  emit({id:a.id,text:"done"});
  assert.equal((await poll(a.id)).activity,undefined);
  emit({id:a.id,activity:"late"});

  const b=await send("B");
  assert.deepEqual((await poll(b.id)).activity,[],"a new turn starts empty");
  emit({id:b.id,activity:"only B"});
  assert.equal((await poll(a.id)).activity,undefined);
  assert.deepEqual((await poll(b.id)).activity,["only B"]);
  emit({id:b.id,reason:"timeout"});
  assert.equal((await poll(b.id)).activity,undefined);

  const c=await send("C");
  emit({id:c.id,activity:"only C"});
  child.disconnect();
  const lost=await poll(c.id);
  assert.equal(lost.status,"interrupted");
  assert.equal(lost.activity,undefined);
  assert.ok(saved.length>=6);
  assert.doesNotMatch(JSON.stringify(saved),/step \d|only [BC]|activity/);
});

test("the feed starts collapsed, keeps the choice across polls and yields to a lost connection",async()=>{
  const source=readFileSync("client/app.js","utf8").replace(/\r\n/g,"\n");
  const part=(from,to)=>source.slice(source.indexOf(from),source.indexOf(to,source.indexOf(from)));
  const element=()=>({children:[],attributes:{},listeners:{},hidden:false,textContent:"",
    append(...nodes){this.children.push(...nodes);},replaceChildren(...nodes){this.children=nodes;},
    setAttribute(name,value){this.attributes[name]=String(value);},getAttribute(name){return this.attributes[name] ?? null;},
    addEventListener(name,run){this.listeners[name]=run;}});
  const state={id:"a",online:true,mode:"chat",status:"running"};
  const ctx={document:{createElement:element},pendingTurn:{id:"a",threadId:"A"},activeThreadId:"A",statusThreadId:"A",activeMessages:[],
    chatHome:{},claudeRefreshing:false,claudePollDelay:0,localClaude:true,claudeAuthAttempt:null,claudeCodeForm:{},claudeCodeInput:{},
    unsavedReplies:new Set(),turnErrors:{},lastWorkerState:"",claudeAsk:{},claudeStatus:{},claudeSubmitting:false,claudeError:"",
    claudePollTimer:0,pendingTurnKey:"p",lastLiveReply:null,clearTimeout(){},window:{setTimeout(){}},console:{debug(){},warn(){}},byId:()=>({}),
    renderChatMessages(){},liveRequest:async()=>state};
  runInNewContext(part("const activityFeed","// Newest turn first")+part("let claudeNotice","async function saveThread(")+
    part("async function refreshClaude()",'claudeAsk.addEventListener("click"')+
    "\nthis.feed=activityFeed;this.toggle=activityToggle;this.line=activityLine;this.list=activityList;",ctx);
  const poll=()=>ctx.refreshClaude(), open=()=>ctx.toggle.attributes["aria-expanded"];
  const items=()=>Array.from(ctx.list.children,item=>item.textContent);
  await poll();
  assert.equal(ctx.feed.hidden,true,"no events, no feed");
  assert.equal(ctx.claudeStatus.textContent,"Waiting for Claude");
  assert.equal(ctx.feed.attributes["aria-live"],"off");
  state.activity=["one","<b>two</b>"];
  await poll();
  assert.deepEqual([ctx.feed.hidden,open(),ctx.list.hidden,ctx.line.textContent],[false,"false",true,"<b>two</b>"]);
  ctx.toggle.listeners.click();
  state.activity=["one","<b>two</b>","three"];
  await poll();
  assert.deepEqual([open(),ctx.list.hidden,ctx.line.textContent],["true",false,"Recent steps"]);
  assert.deepEqual(items(),["three","<b>two</b>","one"]);
  ctx.liveRequest=async()=>{throw Error("offline");};
  await poll();
  assert.equal(ctx.feed.hidden,true);
  assert.match(ctx.claudeStatus.textContent,/^Connection lost/);
  assert.equal(ctx.claudeStatus.className,"");
  ctx.liveRequest=async()=>state;
  await poll();
  assert.deepEqual([ctx.feed.hidden,open()],[false,"true"],"the choice survives a dropped poll");
  state.online=false;
  await poll();
  assert.equal(ctx.feed.hidden,true);
  Object.assign(state,{id:"b",online:true,activity:["next"]});
  ctx.pendingTurn={id:"b",threadId:"A"};
  await poll();
  assert.deepEqual([open(),ctx.line.textContent],["false","next"],"each turn starts collapsed");
  ctx.pendingTurn={id:"c",threadId:"B"};
  ctx.recoverPendingDraft=ctx.writeTabState=()=>{};
  await poll();
  assert.match(ctx.claudeStatus.textContent,/no longer in the worker slot/,"the poll itself succeeded");
  assert.equal(ctx.feed.hidden,true,"another turn's steps are never shown");
});
