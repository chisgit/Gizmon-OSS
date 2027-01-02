import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { runInNewContext } from "node:vm";
import app from "../dist/server/index.js";
import { localDatabase } from "./sqlite.mjs";

const site="https://pair.example", pairPath="/api/gizmon-pair";
const approval="/api/gizmon-claude-approval", chat="/api/hosted-claude";
const workspace="pilot-"+"d".repeat(32), code="c".repeat(48), key="a".repeat(64);
const hash=value=>createHash("sha256").update(value).digest("hex");
const instance="7d4c4b39-dbaa-4fb4-8689-9258cca2aeef";
const official="https://claude.ai/oauth/authorize?z-"+"n".repeat(43);
const fakeIdentity={"oai-authenticated-user-id":workspace,"oai-authenticated-user-email":"someone@example.test"};

function fixture(){
  const DB=localDatabase();
  const env={DB,GIZMON_HOSTED_CLAUDE:"1",GIZMON_CLAUDE_TOKEN_PILOT:"1",GIZMON_PAIR_WORKSPACE:workspace,
    GIZMON_PAIR_CODE_HASH:hash(code),GIZMON_PAIR_CODE_EXPIRES_AT:String(Date.now()+60000),GIZMON_CLAUDE_PILOT_WORKER_HASH:hash(key)};
  const call=(path,options={})=>app.fetch(new Request(site+path,options),env);
  const post=(path,body,headers={})=>call(path,{method:"POST",headers:{origin:site,"content-type":"application/json",...headers},body:JSON.stringify(body)});
  const pair=(value=code,origin=site)=>post(pairPath,{code:value},{origin});
  const w=(action,values={},candidate=key)=>post(chat+"/worker",{action,instance,generation:1,...values},{authorization:"Bearer "+candidate});
  const stage=(url=official,candidate=key)=>post(approval+"/worker",{url},{authorization:"Bearer "+candidate});
  return {env,DB,call,post,pair,w,stage};
}

test("token pilot routes are hidden by default and cannot be entered using a ChatGPT identity",async()=>{
  const {env,call,pair}=fixture();
  env.GIZMON_CLAUDE_TOKEN_PILOT="0";
  assert.equal((await call("/connect-claude")).status,404);
  assert.equal((await pair()).status,404);
  assert.equal((await call(approval)).status,404);
  assert.match(await (await call("/hosted-claude")).text(),/signin-with-chatgpt/);
  assert.equal((await call(chat,{headers:{"oai-authenticated-user-id":"legacy-owner"}})).status,200);
  env.GIZMON_CLAUDE_TOKEN_PILOT="1";
  assert.equal((await call(chat,{headers:fakeIdentity})).status,401);
  const page=await (await call("/connect-claude")).text();
  assert.match(page,/Pair this browser/);
  assert.match(page,/<a [^>]*href="\/api\/gizmon-claude-approval" target="_blank" rel="noopener noreferrer">Sign in to Claude/);
  assert.doesNotMatch(page,/signin-with-chatgpt/);
  assert.match(await (await call("/")).text(),/href="\/connect-claude"/);
  const redirect=await call("/hosted-claude");
  assert.equal(redirect.status,303);
  assert.equal(redirect.headers.get("location"),"/connect-claude");
});

test("one browser redeems the invitation atomically; another cannot use it or read the queue",async()=>{
  const {env,DB,call,post,pair}=fixture();
  assert.equal((await pair("invalid")).status,401);
  assert.equal((await pair(code,"https://elsewhere.test")).status,403);
  assert.equal((await post(pairPath,{code:"a".repeat(300)})).status,401);
  env.GIZMON_PAIR_CODE_EXPIRES_AT="0";
  assert.equal((await pair()).status,401);
  env.GIZMON_PAIR_CODE_EXPIRES_AT=String(Date.now()+60000);
  const attempts=await Promise.all([pair(),pair()]);
  assert.deepEqual(attempts.map(r=>r.status).sort(),[201,409]);
  const cookie=attempts.find(r=>r.status===201).headers.get("set-cookie");
  assert.match(cookie,/^__Host-gizmon_pilot=[a-f0-9]{64}; Path=\/; Max-Age=28800; HttpOnly; Secure; SameSite=Strict$/);
  const browserCookie=cookie.split(";")[0];
  assert.equal((await call(chat,{headers:{cookie:browserCookie}})).status,200);
  assert.equal((await call(chat,{headers:{cookie:browserCookie+"; "+browserCookie}})).status,401);
  assert.equal((await call(chat,{headers:{cookie:"__Host-gizmon_pilot="+"b".repeat(64)}})).status,401);
  const stored=await DB.prepare("SELECT invite_hash,session_hash,workspace_id FROM gizmon_pair_sessions").first();
  assert.deepEqual({...stored},{invite_hash:hash(code),session_hash:hash(browserCookie.split("=")[1]),workspace_id:workspace});
  await DB.prepare("UPDATE gizmon_pair_sessions SET expires_at=0").run();
  assert.equal((await call(chat,{headers:{cookie:browserCookie}})).status,401);
  assert.equal((await pair()).status,409);
});

test("only the assigned worker can stage an official native link, and only the paired browser can follow it",async()=>{
  const {DB,call,pair,stage}=fixture();
  assert.equal((await stage()).status,409);
  const cookie=(await pair()).headers.get("set-cookie").split(";")[0];
  assert.equal((await stage(official,"b".repeat(64))).status,401);
  assert.equal((await stage("https://example.test")).status,400);
  assert.equal((await stage(official+"&redirect_uri=https://elsewhere.test")).status,400);
  assert.equal((await stage()).status,201);
  assert.equal((await call(approval)).status,401);
  const redirect=await call(approval,{headers:{cookie}});
  assert.equal(redirect.status,303);
  assert.equal(redirect.headers.get("location"),official);
  assert.equal(redirect.headers.get("referrer-policy"),"no-referrer");
  await DB.prepare("UPDATE gizmon_claude_approval SET expires_at=0").run();
  assert.equal((await call(approval,{headers:{cookie}})).status,409);
});

test("paired browser queues a turn and only its registered worker can return a reply",async()=>{
  const {DB,call,pair,post,w}=fixture(), foreign="b".repeat(64);
  await DB.prepare("INSERT INTO hosted_claude_workers(owner,key_hash) VALUES(?,?)").bind("legacy-other",hash(foreign)).run();
  assert.equal((await w("register",{},foreign)).status,401);
  assert.equal((await w("register")).status,401);
  const cookie=(await pair()).headers.get("set-cookie").split(";")[0];
  const id=crypto.randomUUID(), prompt="Synthetic branch test, not sent to Claude";
  assert.equal((await post(chat,{id,prompt},{cookie})).status,503);
  assert.equal((await w("register")).status,200);
  assert.equal((await w("heartbeat")).status,200);
  assert.equal((await post(chat,{id,prompt},{cookie,origin:"https://elsewhere.test"})).status,403);
  assert.equal((await post(chat,{id,prompt},{cookie})).status,201);
  assert.equal((await w("claim",{},foreign)).status,401);
  const {job}=await (await w("claim")).json();
  assert.deepEqual(job,{id,prompt});
  assert.equal((await w("finish",{id,reply:"Fixture reply"})).status,200);
  assert.equal((await (await call(chat,{headers:{cookie}})).json()).runs[0].reply,"Fixture reply");
  assert.equal((await call(chat)).status,401);
});

test("turning the token pilot off revokes its saved worker and browser, without disabling legacy workers",async()=>{
  const {DB,env,pair,w,post,call}=fixture(), legacyKey="b".repeat(64);
  const cookie=(await pair()).headers.get("set-cookie").split(";")[0];
  assert.equal((await w("register")).status,200);
  assert.equal((await w("heartbeat")).status,200);
  const id=crypto.randomUUID();
  assert.equal((await post(chat,{id,prompt:"Queued before disable"},{cookie})).status,201);
  await DB.prepare("INSERT INTO hosted_claude_workers(owner,key_hash) VALUES(?,?)").bind("legacy-owner",hash(legacyKey)).run();
  env.GIZMON_CLAUDE_TOKEN_PILOT="0";
  assert.equal((await w("heartbeat")).status,401);
  assert.equal((await w("claim")).status,401);
  assert.equal((await call(chat,{headers:{cookie,...fakeIdentity}})).status,401);
  assert.equal((await w("register",{},legacyKey)).status,200);
  assert.equal((await w("heartbeat",{},legacyKey)).status,200);
  assert.equal((await DB.prepare("SELECT state FROM hosted_claude_runs WHERE id=?").bind(id).first()).state,"queued");
});

test("a successful pairing supersedes a pending pre-pair visibility check",async()=>{
  const {call}=fixture();
  const script=await (await call("/hosted-claude.js")).text();
  const tick=()=>new Promise(resolve=>setImmediate(resolve));
  for(const oldResponseFirst of [true,false]){
    const elements=new Map(),listeners={},intervals=new Set(),checks=[];
    function el(id){
      if(!elements.has(id))elements.set(id,{
        tagName:id==="hosted-signin"?"FORM":"DIV",hidden:true,value:"",button:{disabled:false},handlers:{},
        querySelector(){return this.button;},addEventListener(name,fn){this.handlers[name]=fn;},
        replaceChildren(){},removeAttribute(){}
      });
      return elements.get(id);
    }
    const response=(status,data={})=>({ok:status>=200&&status<300,status,json:async()=>data});
    const document={getElementById:el,hidden:false,addEventListener(name,fn){listeners[name]=fn;}};
    let intervalId=0;
    runInNewContext(script,{document,crypto,setInterval(){intervals.add(++intervalId);return intervalId;},
      clearInterval(id){intervals.delete(id);},
      fetch(path,options){
        if(path===chat)return new Promise(resolve=>checks.push(resolve));
        if(path===pairPath&&options.method==="POST")return Promise.resolve(response(201));
        if(path===approval+"/status")return Promise.resolve(response(200,{ready:true}));
        throw Error("Unexpected request "+path);
      }});
    checks[0](response(401));
    await tick();
    assert.equal(el("hosted-signin").hidden,false);
    document.hidden=true;listeners.visibilitychange();
    document.hidden=false;listeners.visibilitychange();
    assert.equal(checks.length,2);
    el("hosted-pair-code").value=code;
    const paired=el("hosted-signin").handlers.submit({preventDefault(){}});
    await tick();
    assert.equal(checks.length,3,"pairing starts an authenticated check even while the old one is pending");
    if(oldResponseFirst){checks[1](response(401));await tick();assert.equal(el("hosted-signin").hidden,true);}
    checks[2](response(200,{online:false,enrolled:true,runs:[]}));
    await paired;
    if(!oldResponseFirst){checks[1](response(401));await tick();}
    assert.equal(el("hosted-signin").hidden,true);
    assert.equal(el("hosted-approval").hidden,false);
    assert.match(el("hosted-state").textContent,/Sign in to Claude in the new tab/);
    assert.equal(intervals.size,1,"polling survives the stale response");
  }
});
test("root links to the dedicated paired chat without enabling paired Send",async()=>{
  const {env,call,pair,w,post}=fixture();
  const cookie=(await pair()).headers.get("set-cookie").split(";")[0];
  env.GIZMON_CLAUDE_MAIN_CHAT="1"; // PR #44 removed the root paired composer.
  for(const headers of [{},{cookie}]){
    const html=await (await call("/",{headers})).text();
    assert.match(html,/href="\/connect-claude"/);
    assert.doesNotMatch(html,/data-claude-transport="paired"|main-claude-approval/);
  }
  assert.equal((await w("register")).status,200);
  for(const failure of ["timeout","provider_error","context_full"]){
    const id=crypto.randomUUID(),prompt="Fixture for "+failure;
    assert.equal((await post(chat,{id,prompt},{cookie})).status,201);
    assert.deepEqual((await (await w("claim")).json()).job,{id,prompt});
    assert.equal((await w("finish",{id,failure})).status,200);
    const run=(await (await call(chat,{headers:{cookie}})).json()).runs.find(run=>run.id===id);
    assert.equal(run.failure,failure);
  }
});

test("a pairing cookie grants hosted chat access but not Stack access",async()=>{
  const {call,pair}=fixture();
  const cookie=(await pair()).headers.get("set-cookie").split(";")[0];
  const headers={cookie};
  assert.equal((await call("/connect-claude",{headers})).status,200);
  assert.equal((await call(chat,{headers})).status,200);
  assert.equal((await call("/api/questions",{headers})).status,401);
  assert.equal((await call("/api/questions",{headers:{...headers,...fakeIdentity}})).status,200);
});
