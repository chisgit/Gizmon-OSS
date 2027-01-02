#!/usr/bin/env node
import {mkdirSync,readFileSync} from "node:fs";
import {homedir} from "node:os";
import {delimiter,dirname,join,resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {prepareClaude} from "./setup.mjs";
import {launchWindowsPreview} from "./windows-background.mjs";
import {engineAvailable} from "../host/local-voice.mjs";

const root=fileURLToPath(new URL("../",import.meta.url));
const {version}=JSON.parse(readFileSync(join(root,"package.json"),"utf8"));
const args=process.argv.slice(2);
if (args.includes("--version")) {console.log(version);process.exit(0);}
if (args.includes("--help")) {
  console.log("Gizmon "+version+"\nUsage: gizmon [--port PORT] [--doctor]\nRequires Node 24 LTS, native Claude Code and a Claude subscription.\nMac support is experimental.");
  process.exit(0);
}
if (Number(process.versions.node.split(".")[0])<24) {
  console.error("Gizmon needs Node.js 24 or newer: https://nodejs.org/en/download");
  process.exit(1);
}
if (!engineAvailable()) {
  console.error("Gizmon's required speech runtime is unavailable for this platform. Reinstall with optional dependencies enabled, or use the supported Windows/Linux full ZIP.");
  process.exit(1);
}
if (args.includes("--doctor")) {
  // Load the platform library without a model, microphone, login, or network.
  const {initialize}=await import("transcribe-cpp");
  try {await initialize();console.log("Local voice engine ready ("+process.platform+" "+process.arch+").");}
  catch {console.error("Local voice engine could not initialize; see the install guide.");process.exitCode=1;}
  process.exit(process.exitCode??0);
}
if (process.platform==="darwin") console.warn("macOS support is experimental; live Claude acceptance is pending.");
process.env.PATH=[process.env.PATH,dirname(process.execPath)].filter(Boolean).join(delimiter);
const claude=await prepareClaude();
if (!claude) process.exit(1);
process.env.GIZMON_CLAUDE_BIN=claude;
const folder=join(homedir(),".gizmon-beta");
const database=process.env.GIZMON_DB_FILE ? resolve(process.env.GIZMON_DB_FILE) : join(folder,"stack.db");
mkdirSync(dirname(database),{recursive:true,mode:0o700});
process.env.GIZMON_DB_FILE=database;
// A user runs npm exec from the folder Claude should work in, not the npm cache.
process.env.GIZMON_WORK_DIR=process.cwd();
console.log("Claude working folder: "+process.env.GIZMON_WORK_DIR);
process.chdir(root);
process.argv.splice(2,0,"--local-claude");
if (process.platform==="win32") {
  const log=await launchWindowsPreview(root,folder,process.argv.slice(2));
  console.log("Gizmon "+version+" is starting in the background. Use Quit in Gizmon to stop. Startup log: "+log);
} else {
  console.log("Gizmon "+version+". Keep this terminal open; use Quit in Gizmon to stop.");
  await import("../scripts/preview.mjs");
}
