// Shared by the source and npm launchers. Setup stays interactive; preview is hidden.
import {spawn} from "node:child_process";
import {closeSync,mkdirSync,mkdtempSync,openSync} from "node:fs";
import {once} from "node:events";
import {join,resolve} from "node:path";
import {fileURLToPath} from "node:url";

if (process.platform==="win32" && process.env.GIZMON_WINDOWS_BACKGROUND_LOG && process.argv[1] &&
    resolve(process.argv[1])===fileURLToPath(new URL("../scripts/preview.mjs",import.meta.url))) {
  const log=process.env.GIZMON_WINDOWS_BACKGROUND_LOG;
  delete process.env.GIZMON_WINDOWS_BACKGROUND_LOG;
  // Do not forward our preload to the worker.
  const preload=process.execArgv.findIndex((arg,i)=>arg==="--import" && process.execArgv[i+1]===import.meta.url);
  if (preload>=0) process.execArgv.splice(preload,2);
  let opened=false;
  const showLog=()=>{
    if (opened) return;
    opened=true;
    try {
      const system=join(process.env.SystemRoot || "C:\\Windows","System32");
      const viewer=spawn(join(system,"notepad.exe"),[log],{cwd:system,detached:true,stdio:"ignore"});
      viewer.on("error",()=>{});
      viewer.unref();
    } catch { /* The log remains available. */ }
  };
  process.once("gizmon-browser-open-error",showLog);
  process.once("exit",code=>{if(code!==0) showLog();});
}

export async function launchWindowsPreview(root,directory,args) {
  mkdirSync(directory,{recursive:true,mode:0o700});
  const log=join(mkdtempSync(join(directory,"launch-")),"gizmon.log");
  const output=openSync(log,"a");
  try {
    const env={...process.env};
    for (const key of Object.keys(env)) if (/^GIZMON_WINDOWS_BACKGROUND_LOG$/i.test(key)) delete env[key];
    env.GIZMON_WINDOWS_BACKGROUND_LOG=log;
    const child=spawn(process.execPath,[...process.execArgv,"--import",import.meta.url,join(root,"scripts","preview.mjs"),...args],
      {cwd:root,env,windowsHide:true,detached:true,stdio:["ignore",output,output]});
    await once(child,"spawn");
    child.unref();
    return log;
  } finally {closeSync(output);}
}
