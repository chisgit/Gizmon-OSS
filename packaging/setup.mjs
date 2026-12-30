// First-run checks for the launcher: Claude Code, then dependencies and build.
import {execFile,spawn} from "node:child_process";
import {accessSync,constants,statSync} from "node:fs";
import {homedir} from "node:os";
import {delimiter,join,resolve} from "node:path";
import {createInterface} from "node:readline";
import {claudeEnvironment} from "../host/local-claude.mjs";

const windows=process.platform==="win32";
const guide="https://code.claude.com/docs/en/setup";
// The official commands from that guide.
const installer=windows
  ? {shown:"irm https://claude.ai/install.ps1 | iex",where:"PowerShell",bin:"powershell.exe",args:["-NoProfile","-Command"]}
  : {shown:"curl -fsSL https://claude.ai/install.sh | bash",where:"a terminal",bin:"bash",args:["-c"]};
const pathFolders=()=>(process.env.PATH ?? "").split(delimiter).map(folder=>folder.replace(/^"|"$/g,"")).filter(Boolean);

function runnable(file) {
  try {
    accessSync(file,constants.X_OK);
    return statSync(file).isFile();
  } catch { return false; }
}

export function findClaude() {
  const name=windows ? "claude.exe" : "claude";
  const folders=pathFolders();
  const candidates=folders.map(folder=>join(folder,name));
  // npm's Windows command is a script; the native program sits beside it.
  if (windows) candidates.push(...folders.map(folder=>join(folder,"node_modules/@anthropic-ai/claude-code/bin",name)));
  // The official installer's folder, which PATH may not list until the next terminal.
  candidates.push(join(homedir(),".local","bin",name));
  return candidates.find(runnable);
}

// Only the sign-in state is read. Credentials stay with Claude Code.
export function signInState(claude,timeout=15000) {
  return new Promise(done=>{
    let child;
    try {
      child=execFile(claude,["auth","status"],{env:claudeEnvironment(process.env),cwd:homedir(),timeout,
        killSignal:"SIGKILL",windowsHide:true},(error,stdout)=>{
        try {
          const {loggedIn,authMethod}=JSON.parse(stdout);
          if (loggedIn===true) done(!authMethod || authMethod==="claude.ai" ? "ready" : "other");
          else done(loggedIn===false ? "signed-out" : "unknown");
        } catch { done("unknown"); }
      });
    } catch { return done("unknown"); }
    child.stdin.on("error",()=>{});
    child.stdin.end();
  });
}

function agreed(question) {
  return new Promise(done=>{
    const prompt=createInterface({input:process.stdin,output:process.stdout});
    prompt.once("close",()=>done(false));
    prompt.question(question+" Type yes or no: ",answer=>{
      done(/^\s*y(es)?\s*$/i.test(answer));
      prompt.close();
    });
  });
}

function show(bin,args) {
  return new Promise(done=>{
    const child=spawn(bin,args,{env:claudeEnvironment(process.env),cwd:homedir(),stdio:"inherit"});
    child.once("error",()=>done(false));
    child.once("close",code=>done(code===0));
  });
}

const interactive=()=>!!process.stdin.isTTY && !!process.stdout.isTTY;

// Returns the Claude Code program to use, or null after printing what to do.
export async function prepareClaude() {
  const chosen=process.env.GIZMON_CLAUDE_BIN;
  let claude;
  if (chosen) {
    claude=/[\\/]/.test(chosen) ? resolve(chosen)
      : pathFolders().flatMap(folder=>[join(folder,chosen),join(folder,chosen+".exe")]).find(runnable);
    if (!claude || !runnable(claude)) {
      console.log("GIZMON_CLAUDE_BIN is set to "+chosen+", but no program is there.\nCorrect or remove that setting, then start Gizmon again.");
      return null;
    }
  } else claude=findClaude();

  if (!claude) {
    console.log("\nClaude Code is not installed. Gizmon needs it to chat.\n\n"+
      "The official install command for this system ("+installer.where+"):\n\n    "+installer.shown+"\n\nGuide: "+guide+"\n");
    if (!interactive() || !await agreed("Run this command now?")) {
      console.log("Install Claude Code, then start Gizmon again.");
      return null;
    }
    console.log("\nInstalling. This can take a few minutes without showing progress...");
    const finished=await show(installer.bin,[...installer.args,installer.shown]);
    claude=findClaude();
    if (!claude) {
      console.log((finished ? "The installer finished, but Claude Code was not found." : "The installer did not finish.")+
        "\nSee "+guide+", then start Gizmon again.");
      return null;
    }
    console.log("Claude Code is installed.");
  }

  let state=await signInState(claude);
  if (state==="signed-out" || state==="other") {
    console.log(state==="other"
      ? "\nClaude Code is signed in without a Claude subscription account. Gizmon needs one (claude.ai)."
      : "\nClaude Code is installed, but you are not signed in.");
    if (!interactive() || !await agreed("Sign in now? Your browser will open.")) {
      console.log("To sign in, run this in "+installer.where+", then start Gizmon again:\n\n    "+
        (windows ? "& '"+claude.replaceAll("'","''")+"'" : "'"+claude.replaceAll("'","'\\''")+"'")+" auth login\n");
      return null;
    }
    await show(claude,["auth","login"]);
    state=await signInState(claude);
    if (state==="signed-out" || state==="other") {
      console.log("Sign-in was not completed. Start Gizmon again to retry.");
      return null;
    }
  }
  if (state==="unknown") console.warn("Could not check the Claude sign-in. Starting Gizmon anyway.");
  return claude;
}
