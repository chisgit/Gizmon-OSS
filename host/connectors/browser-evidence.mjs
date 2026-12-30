import {execFile} from "node:child_process";
import {randomUUID} from "node:crypto";
import {lstat,mkdtemp,open,realpath,rm,rmdir,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname,isAbsolute,join,normalize} from "node:path";
import {promisify} from "node:util";
import {checkedScreenshot,evidenceBytesLimit} from "../screenshot-evidence.mjs";

// One approved origin, not one Gizmon-specific page. Query/fragment navigation is
// allowed inside the task's single tab; auth-looking URLs and userinfo are not.
function approvedEvidenceLocation(raw, origin) {
  try {
    const url=new URL(raw), allowed=new URL(origin);
    if (url.origin!==allowed.origin || url.username || url.password) return null;
    const loopback=["127.0.0.1","localhost","[::1]"].includes(url.hostname);
    if (url.protocol!=="https:" && !(url.protocol==="http:" && loopback && url.port)) return null;
    const privateName=/(?:^|[^a-z])(?:login|sign[-_]?in|sign[-_]?up|auth|account|password|oauth|2fa|mfa|credential|token|secret)(?:[^a-z]|$)/i;
    if(privateName.test(decodeURIComponent(url.pathname)) || privateName.test(decodeURIComponent(url.hash))) return null;
    if([...url.searchParams.keys()].some(name=>privateName.test(name) || /(?:token|secret|password|credential|apikey|authcode|sessionid)/i.test(name.replace(/[^a-z]/gi,"")) || /^(?:code|key|session|jwt|state)$/i.test(name))) return null;
    return url.href;
  } catch { return null; }
}

function authorizedEvidenceTarget(raw,source) {
  if (source.GIZMON_CHAT_SCREENSHOTS==="0") return null;
  try {
    const url=new URL(raw);
    const explicitLoopback=url.protocol==="http:" && ["127.0.0.1","localhost","[::1]"].includes(url.hostname) && !!url.port;
    const approved=source.GIZMON_BROWSER_SCREENSHOT_ORIGIN || (explicitLoopback ? url.origin : null);
    return approved ? approvedEvidenceLocation(raw,approved) : null;
  } catch { return null; }
}

export function browserEvidenceTarget(request, source=process.env) {
  // Extract only a direct instruction in this turn, never a URL from conversation history.
  if (typeof request!=="string" || /\b(?:do not|don't|no|never|without|avoid)\s+(?:(?:take|taking|capture|capturing)\s+)?(?:(?:any|a|the)\s+)?(?:screenshots?|capture)\b/i.test(request)) return null;
  const match=/^(?:\/screenshot\s+)?(?:open|visit|check|inspect|go to)\s+(https?:\/\/[^\s]+)(?:\s|$)/i.exec(request.trim());
  if (!match) return null;
  return authorizedEvidenceTarget(match[1],source);
}

export function isBrowserEvidenceLocation(approved, actual) {
  // The browser session's target ID is checked separately. Do not keep a page
  // index or assume the only useful URL is Gizmon's root/Stack drawer.
  return approvedEvidenceLocation(actual,approved)===actual;
}

// Check only known npm install locations, never scan directories or install a
// package on a chat turn. Explicit configuration takes priority.
async function evidenceCLI(source) {
  const explicit=source.GIZMON_AGENT_BROWSER_CLI;
  const candidates=explicit ? [explicit] : [
    source.APPDATA && join(source.APPDATA,"npm","node_modules","agent-browser","bin","agent-browser.js"),
    join(dirname(process.execPath),"..","lib","node_modules","agent-browser","bin","agent-browser.js"),
    source.HOME && join(source.HOME,".npm-global","lib","node_modules","agent-browser","bin","agent-browser.js")
  ];
  for (const path of candidates) {
    if (!path || !isAbsolute(path) || !/\.m?js$/i.test(path)) continue;
    try { if ((await lstat(path)).isFile()) return path; } catch { /* not installed here */ }
  }
  return null;
}

export async function openBrowserEvidenceTab(url,source=process.env,exec=promisify(execFile)) {
  if (authorizedEvidenceTarget(url,source)!==url) return null;
  const cli=await evidenceCLI(source);
  if (!cli) return null;
  const session="gizmon-evidence-"+randomUUID();
  let folder, config, path, launched=false, capturing, closing;
  // Ignore ambient browser profile, CDP, restore, auth and connection settings.
  const env=Object.fromEntries(Object.entries(source).filter(([name])=>
    /^(HOME|USERPROFILE|LOCALAPPDATA|APPDATA|SYSTEMROOT|WINDIR|PATH|PATHEXT|XDG_CONFIG_HOME|XDG_DATA_HOME|TMP|TEMP|TMPDIR|LANG)$/i.test(name)));
  const timing=(phase,started,outcome)=>{
    if(source.GIZMON_SCREENSHOT_TIMINGS==="1") console.info("[Gizmon screenshot]",JSON.stringify({phase,elapsedMs:Math.round(performance.now()-started),outcome}));
  };
  const call=async args=>{
    const started=performance.now(),phase=args[0]==="tab" ? "inspect" : args[0];
    try {
      const {stdout}=await exec(process.execPath,[cli,"--config",config,"--session",session,"--pin-tab","--json",...args],
        {env,cwd:folder,timeout:8000,maxBuffer:65536,windowsHide:true});
      const result=JSON.parse(stdout);
      if (result.success!==true || result.data?.lifecycle?.relaunchedBrowser) throw Error("Browser evidence unavailable");
      timing(phase,started,"complete");
      return result.data;
    } catch(error){timing(phase,started,error?.killed || error?.code==="ETIMEDOUT" ? "timeout" : "unverified");throw error;}
  };
  const close=()=>closing ??= (async()=>{
    let settled=true;
    if (launched) { launched=false; try { await call(["close"]); } catch { settled=false; /* never try another session */ } }
    // A screenshot command already in flight must finish before its temp file
    // is removed, otherwise a late write could leave an untracked image.
    await capturing;
    const started=performance.now();
    if (path) await rm(path,{force:true}).catch(()=>{settled=false;});
    if (config) await rm(config,{force:true}).catch(()=>{settled=false;});
    if (folder) await rmdir(folder).catch(()=>{settled=false;});
    timing("cleanup",started,settled ? "complete" : "unverified");
    return settled;
  })();
  const unavailable=async()=>{
    if (!await close()) throw Object.assign(Error("Owned browser cleanup unverified."),{cleanupUnverified:true});
    return null;
  };
  try {
    folder=await mkdtemp(join(await realpath(tmpdir()),"gizmon-browser-evidence-"));
    config=join(folder,"browser.json");
    path=join(folder,"capture.png");
    await writeFile(config,"{}",{mode:0o600,flag:"wx"});
    launched=true;
    const opened=await call(["open",url]);
    if (opened.url!==url || !/^[a-f\d]{32}$/i.test(opened.targetId) ||
      opened.lifecycle?.effectiveLaunch?.browserLaunched!==true || opened.lifecycle?.reused!==false) {
      return await unavailable();
    }
    const targetId=opened.targetId;
    const inspect=async()=>{
      const {tabs}=await call(["tab","list"]);
      return tabs?.length===1 && tabs[0].active===true && tabs[0].targetId===targetId && isBrowserEvidenceLocation(url,tabs[0].url) ? tabs[0].url : null;
    };
    if (!await inspect()) { return await unavailable(); }
    return {session,config,close,capture:()=>!closing ? capturing ??= (async()=>{
      try {
        const before=await inspect();
        if (!before) return null;
        await call(["screenshot",path]);
        if (await inspect()!==before || normalize(await realpath(path))!==normalize(path)) return null;
        if (!(await lstat(path)).isFile()) return null;
        const file=await open(path,"r");
        try {
          const size=(await file.stat()).size;
          if (size<33 || size>evidenceBytesLimit) return null;
          const bytes=Buffer.alloc(size);
          return (await file.read(bytes,0,size,0)).bytesRead===size ? checkedScreenshot(bytes.toString("base64")) : null;
        } finally { await file.close(); }
      } catch { return null; }
    })() : Promise.resolve(null)};
  } catch (error) { if(error?.cleanupUnverified) throw error; return await unavailable(); }
}
