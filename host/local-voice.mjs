// Orca's MIT-licensed model selection/download pattern, pinned to v1.4.320.
// Local-only audio; no network requests except explicit model setup.
// Model attribution and upstream source: docs/local-voice.md.
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, stat, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fork } from "node:child_process";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

export const maxAudioBytes = 16000 * 2 * 60;
const filename = "parakeet-tdt-0.6b-v3-Q8_0.gguf";
const modelBytes = 739508576;
const modelHash = "5859f77944efcd8eafa23a6350731960b2b55b2203df51f319665c807d802cc7";
const modelUrl = "https://huggingface.co/handy-computer/parakeet-tdt-0.6b-v3-gguf/resolve/85ac09ea12fc4b1112fa76810059364bc6adc9de/" + filename;
const folder = join(homedir(), ".gizmon", "speech-models");
const modelPath = join(folder, filename);
const orcaPath = process.env.APPDATA && join(process.env.APPDATA, "orca", "speech-models", "parakeet-tdt-0.6b-v3-int8", filename);
let verified, child, pending, busy = false, stopping;
const shutdown=new AbortController(), operations=new Set(), ownedWorkers=new Map();
const nativePackages={"win32-x64":"win32-x64-cpu-vulkan","linux-x64":"linux-x64-cpu-vulkan","linux-arm64":"linux-arm64-cpu-vulkan","darwin-x64":"darwin-x64-cpu","darwin-arm64":"darwin-arm64-metal"};
export function engineAvailable() {
  const platform=nativePackages[process.platform+"-"+process.arch];
  if (!platform) return false;
  try {
    // npm may hoist dependencies beside Gizmon; resolve them as the recognizer does.
    const binding=import.meta.resolve("transcribe-cpp");
    const require=createRequire(binding);
    require.resolve("@transcribe-cpp/"+platform+"/package.json");
    require.resolve("koffi");
    return true;
  } catch { return false; }
}
const json = (body, status=200) => Response.json(body,{status,headers:{"Cache-Control":"no-store"}});

async function candidate(signal) {
  for (const path of [modelPath, orcaPath].filter(Boolean)) {
    signal.throwIfAborted();
    const info = await stat(path).catch(()=>null);
    if (info?.isFile() && info.size===modelBytes) {try {await validateModel({path,mtime:info.mtimeMs},signal);return {path,mtime:info.mtimeMs};} catch { signal.throwIfAborted(); /* Invalid cached weight is never used. */ }}
  }
  return null;
}
async function validateModel(model,signal) {
  signal.throwIfAborted();
  if (verified?.path===model.path && verified.mtime===model.mtime) return model.path;
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(model.path,{signal})) hash.update(chunk);
  if (hash.digest("hex")!==modelHash) throw Error("Local speech model checksum did not match.");
  verified=model;
  return model.path;
}
async function setup(signal) {
  if (await candidate(signal)) return;
  signal.throwIfAborted();
  await mkdir(folder,{recursive:true});
  await downloadModel({url:modelUrl,target:modelPath,size:modelBytes,digest:modelHash},signal);
}
export async function downloadModel({url,target,size,digest},signal,fetcher=fetch) {
  const temp=target+"."+randomUUID()+".partial";
  try {
    const response=await fetcher(url,{signal:AbortSignal.any([signal,AbortSignal.timeout(15*60*1000)])});
    if (!response.ok || !response.body) throw Error("Could not download the local speech model.");
    const hash=createHash("sha256");
    let bytes=0;
    const verify=new Transform({transform(chunk,encoding,callback) {
      bytes+=chunk.length;
      if (bytes>size) return callback(Error("Model exceeds expected size."));
      hash.update(chunk); callback(null,chunk);
    }});
    await pipeline(Readable.fromWeb(response.body),verify,createWriteStream(temp,{flags:"wx"}),{signal});
    signal.throwIfAborted();
    if (bytes!==size || hash.digest("hex")!==digest) throw Error("Model checksum did not match.");
    await rename(temp,target);
  } finally { await rm(temp,{force:true}).catch(()=>{}); }
}
export async function readPcm(request,signal) {
  if (request.headers.get("content-type")!=="application/octet-stream") throw TypeError("Expected PCM16 audio.");
  if (Number(request.headers.get("content-length"))>maxAudioBytes) throw RangeError("Recording exceeds one minute.");
  const reader=request.body?.getReader(), chunks=[];
  let bytes=0;
  if (!reader) throw TypeError("No audio received.");
  const abort=()=>reader.cancel().catch(()=>{});
  signal?.addEventListener("abort",abort,{once:true});
  try {
    signal?.throwIfAborted();
    for (;;) {
      const {done,value}=await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      bytes+=value.length;
      if (bytes>maxAudioBytes) { await reader.cancel(); throw RangeError("Recording exceeds one minute."); }
      chunks.push(Buffer.from(value));
    }
  } finally { signal?.removeEventListener("abort",abort); reader.releaseLock(); }
  if (!bytes || bytes%2) throw TypeError("Invalid PCM16 audio.");
  return Buffer.concat(chunks);
}
function retireWorker() {
  const old=child;
  child=null;
  if (old) {try {old.kill();} catch { /* Await the owned worker exit on quit. */ }}
  pending?.reject(Error("Speech worker stopped."));
}
export function stopVoice() {
  if(stopping)return stopping;
  shutdown.abort();
  retireWorker();
  for(const proc of ownedWorkers.keys()) {try{proc.kill();}catch{/* Wait for close. */}}
  const settled=Promise.allSettled([...operations,...ownedWorkers.values()]).then(()=>true);
  stopping=new Promise(resolve=>{
    const timer=setTimeout(()=>resolve(false),3000);
    settled.then(result=>{clearTimeout(timer);resolve(result);});
  });
  return stopping;
}
export function recognize(path,audio,signal,spawn=fork) {
  signal.throwIfAborted();
  if (!child) {
    if(ownedWorkers.size)throw Error("Previous speech worker cleanup is pending.");
    const proc=spawn(new URL("./voice-recognizer.mjs",import.meta.url),[],{
      windowsHide:true,serialization:"advanced",stdio:["ignore","ignore","ignore","ipc"]
    });
    child=proc;
    let exit;
    exit=new Promise(resolve=>proc.once("close",()=>{ownedWorkers.delete(proc);resolve();}));
    ownedWorkers.set(proc,exit);
    const failed=()=>{
      if (child!==proc) return;
      child=null;
      pending?.reject(Error("Local speech engine stopped. Check the speech library and system requirements."));
    };
    proc.on("error",failed);
    proc.on("exit",failed);
    proc.on("disconnect",failed);
    proc.on("message",message=>{
      if (child!==proc || !pending) return;
      if (typeof message?.text==="string") pending.resolve(message.text);
      else pending.reject(Error("Local speech transcription failed."));
    });
  }
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(retireWorker,120000);
    const done=fn=>value=>{clearTimeout(timer);signal.removeEventListener("abort",abort);pending=null;fn(value);};
    const abort=()=>{if(pending===own)retireWorker();};
    pending={resolve:done(resolve),reject:done(reject)};
    const own=pending;
    signal.addEventListener("abort",abort,{once:true});
    if(signal.aborted){abort();return;}
    try { child.send({path,audio},error=>{if(error && pending===own)retireWorker();}); }
    catch { retireWorker(); }
  });
}
export function voice(request) {
  if(shutdown.signal.aborted)return Promise.resolve(json({error:"Gizmon is closing."},503));
  const operation=handleVoice(request);
  operations.add(operation);
  operation.then(()=>operations.delete(operation),()=>operations.delete(operation));
  return operation;
}
export function voiceResponseSignal(response) {
  const controller=new AbortController();
  if(response.destroyed && !response.writableEnded)controller.abort();
  response.once("close",()=>{if(!response.writableEnded)controller.abort();});
  return controller.signal;
}
export async function voiceStatus(signal,available=engineAvailable(),find=candidate) {
  return json({available,ready:available && Boolean(await find(signal))});
}
async function handleVoice(request) {
  const signal=AbortSignal.any([shutdown.signal,request.signal]);
  const action=new URL(request.url).pathname;
  if (action==="/api/local-voice" && request.method==="GET")
    return voiceStatus(signal);
  if (request.method!=="POST" || !["/api/local-voice/setup","/api/local-voice/transcribe"].includes(action)) return json({},405);
  if (!engineAvailable()) return json({error:"Local speech engine is not installed for this platform."},503);
  if (busy) return json({error:"Speech is busy. Try again shortly."},409);
  busy=true;
  try {
    if (action.endsWith("/setup")) { await setup(signal); return json({ready:true}); }
    const audio=await readPcm(request,signal);
    const model=await candidate(signal);
    signal.throwIfAborted();
    if (!model) return json({error:"Set up local speech first."},409);
    return json({text:await recognize(await validateModel(model,signal),audio,signal)});
  } catch(error) {
    if(signal.aborted)return json({error:"Dictation cancelled."},503);
    return json({error: error instanceof RangeError || error instanceof TypeError ? error.message : "Local speech failed. Check the model and speech library."},error instanceof RangeError?413:error instanceof TypeError?400:503);
  } finally { busy=false; }
}
