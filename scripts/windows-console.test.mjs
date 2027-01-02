import test from "node:test";
import assert from "node:assert/strict";
import {spawn,spawnSync} from "node:child_process";
import {once} from "node:events";
import {cpSync,existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {setTimeout as delay} from "node:timers/promises";

function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),"gizmon-headless-"));
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:20,retryDelay:100}));
  return root;
}
async function until(check,message,ms=20000) {
  const end=Date.now()+ms;
  while(Date.now()<end) {
    const result=check();
    if(result) return result;
    await delay(50);
  }
  assert.fail(message);
}
function alive(pid) {
  try {process.kill(pid,0);return true;} catch(error) {if(error.code==="ESRCH")return false;throw error;}
}
function hiddenConsole(pid) {
  const shell=join(process.env.SystemRoot,"System32","WindowsPowerShell","v1.0","powershell.exe");
  const probe=spawnSync(shell,["-NoProfile","-NonInteractive","-Command",`
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class GizmonConsoleProbe {
 [DllImport("kernel32.dll", SetLastError=true)] public static extern bool FreeConsole();
 [DllImport("kernel32.dll", SetLastError=true)] public static extern bool AttachConsole(uint pid);
 [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
}
'@
[void](Get-Process -Id ${pid} -ErrorAction Stop)
[void][GizmonConsoleProbe]::FreeConsole()
if ([GizmonConsoleProbe]::AttachConsole(${pid})) {
 $handle=[GizmonConsoleProbe]::GetConsoleWindow()
 $visible=[GizmonConsoleProbe]::IsWindowVisible($handle)
 [void][GizmonConsoleProbe]::FreeConsole()
 if ($visible) { throw 'Visible console on child' }
 Write-Output 'Console exists but is hidden'
} else {
 $code=[Runtime.InteropServices.Marshal]::GetLastWin32Error()
 if ($code -ne 6) { throw "Cannot inspect child console (Win32 $code)" }
 Write-Output 'No console attached'
}
`],{windowsHide:true,encoding:"utf8",timeout:15000});
  assert.equal(probe.status,0,probe.stderr+probe.stdout);
  assert.match(probe.stdout,/Console exists but is hidden|No console attached/);
}

test("native Windows launcher hides its console, recovers browser failure and quits", {skip:process.platform!=="win32"},async t=>{
  const root=fixture(t),home=join(root,"home"),notifier=join(root,"notify.cjs"),notice=join(root,"notice.json");
  mkdirSync(home);
  mkdirSync(join(root,"packaging"));
  mkdirSync(join(root,"scripts"));
  for(const file of ["gizmon.mjs","windows-background.mjs"])cpSync(join("packaging",file),join(root,"packaging",file));
  // Intercept only the deliberate error viewer; the app/console are native.
  writeFileSync(notifier,`const cp=require("node:child_process"),fs=require("node:fs"),path=require("node:path"),spawn=cp.spawn;
cp.spawn=function(bin,args,opts) {
 if(path.basename(bin).toLowerCase()==="notepad.exe") {
   const viewer=spawn(process.execPath,["-e","process.exit(0)"],{...opts,cwd:require("node:os").tmpdir()});
   fs.writeFileSync(process.env.NOTIFICATION_FILE,JSON.stringify({log:args[0],pid:viewer.pid}));
   return viewer;
 }
 return spawn.apply(this,arguments);
};
require("node:module").syncBuiltinESMExports();`);
  writeFileSync(join(root,"scripts","preview.mjs"),`import {createServer} from "node:http";
import {writeFileSync} from "node:fs";
const server=createServer((req,res)=>{
  if(req.url==="/quit"){res.end("quit");server.close();}
  else if(req.url==="/browser-failed"){
    console.warn("Open http://127.0.0.1:"+server.address().port+" in your browser.");
    process.emit("gizmon-browser-open-error");res.end("notified");
  } else res.end("ready");
});
server.listen(0,"127.0.0.1",()=>writeFileSync("ready.json",JSON.stringify({pid:process.pid,port:server.address().port,args:process.argv.slice(2),execArgv:process.execArgv})));
setTimeout(()=>server.close(),30000).unref();`);
  const env={...process.env,USERPROFILE:home,HOME:home,GIZMON_NO_OPEN:"1",NOTIFICATION_FILE:notice};
  const launcher=spawn(process.execPath,["--require",notifier,join(root,"packaging","gizmon.mjs"),"--port","0"],{cwd:root,env,windowsHide:true,stdio:["ignore","pipe","pipe"]});
  let output="",url;
  launcher.stdout.on("data",chunk=>output+=chunk);
  launcher.stderr.on("data",chunk=>output+=chunk);
  const closed=once(launcher,"close");
  try{
    const ready=await until(()=>{try{return JSON.parse(readFileSync(join(root,"ready.json"),"utf8"));}catch{return null;}},"detached preview did not start");
    url="http://127.0.0.1:"+ready.port;
    assert.notEqual(ready.pid,launcher.pid);
    assert.deepEqual(ready.args,["--local-claude","--port","0"]);
    assert.deepEqual(ready.execArgv,["--require",notifier]);
    const [exitCode]=await Promise.race([closed,delay(5000).then(()=>[null])]);
    assert.equal(exitCode,0,output);
    assert.match(output,/Starting in the background/);
    assert.equal(await (await fetch(url)).text(),"ready");
    hiddenConsole(ready.pid);
    assert.equal(existsSync(notice),false);
    assert.equal(await (await fetch(url+"/browser-failed")).text(),"notified");
    const event=await until(()=>{try{return JSON.parse(readFileSync(notice,"utf8"));}catch{return null;}},"error viewer not requested");
    assert.match(event.log,/gizmon\.log$/);
    assert.ok(readFileSync(event.log,"utf8").includes("Open "+url+" in your browser."));
    await until(()=>!alive(event.pid),"fixture viewer did not exit");
    assert.equal(await (await fetch(url+"/quit")).text(),"quit");
    await until(()=>!alive(ready.pid),"detached preview did not quit");
  }finally{
    if(url)await fetch(url+"/quit").catch(()=>{});
    if(launcher.exitCode===null&&launcher.signalCode===null)launcher.kill();
    await closed.catch(()=>{});
  }
});

test("real browser opener emits recovery only on failure",t=>{
  const root=fixture(t),hook=join(root,"browser.cjs");
  writeFileSync(hook,`const cp=require("node:child_process"),exec=cp.execFile;
cp.execFile=function(bin,args,options,callback){
 if(["rundll32.exe","open","xdg-open"].includes(bin)){
   const done=typeof options==="function"?options:callback;
   queueMicrotask(()=>done(process.env.FAIL_OPEN==="yes"?Error("fixture"):null));
   return {};
 }
 return exec.apply(this,arguments);
};
require("node:module").syncBuiltinESMExports();`);
  const module=pathToFileURL(resolve("scripts/local-claude.mjs")).href;
  const code=`import assert from "node:assert/strict";import {start} from ${JSON.stringify(module)};
let errors=0;process.on("gizmon-browser-open-error",()=>errors++);
start("http://127.0.0.1:12345",()=>{throw Error("offline fixture")});
await new Promise(resolve=>setImmediate(resolve));
assert.equal(errors,process.env.FAIL_OPEN==="yes"?1:0);`;
  for(const fail of ["yes","no"]){
    const env={...process.env,FAIL_OPEN:fail};delete env.GIZMON_NO_OPEN;
    const r=spawnSync(process.execPath,["--require",hook,"--input-type=module","-e",code],{
      cwd:root,env,windowsHide:true,encoding:"utf8",timeout:10000});
    assert.equal(r.status,0,r.stderr+r.stdout);
  }
});
