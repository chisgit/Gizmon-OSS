import { referenceDetails } from "./reference-details.mjs";
import { trackProcess } from "./fleet.mjs";
import { boundedChatJson } from "../host/chat-images.mjs";
import { createServer } from "node:http";
import { voice, stopVoice, voiceResponseSignal } from "../host/local-voice.mjs";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import worker from "../dist/server/index.js";
import { localDatabase } from "./sqlite.mjs";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { execFileSync } from "node:child_process";

const dbFile = process.env.GIZMON_DB_FILE ?? fileURLToPath(new URL("../data/gizmon.db", import.meta.url));
const DB = localDatabase(dbFile);
const previewKeys=["GIZMON_CLAUDE_RESUME","GIZMON_HOSTED_CLAUDE","GIZMON_CLAUDE_ENROLLMENT","GIZMON_CLAUDE_TOKEN_PILOT","GIZMON_PAIR_WORKSPACE","GIZMON_PAIR_CODE_HASH","GIZMON_PAIR_CODE_EXPIRES_AT","GIZMON_CLAUDE_PILOT_WORKER_HASH"];
const previewEnv=Object.fromEntries(previewKeys.map(key=>[key,process.env[key]]));
const args = process.argv.slice(2);
const portOption = args.indexOf("--port");
const port = Number(portOption >= 0 ? args[portOption + 1] : process.env.PORT || 5173);

const local = args.includes("--local-claude");
let stackDB = DB;
if (local && !process.env.GIZMON_DB_FILE) {
  const folder = join(homedir(),".gizmon");
  mkdirSync(folder,{recursive:true,mode:0o700});
  const sources = [dbFile];
  try {
    const common = execFileSync("git",["rev-parse","--path-format=absolute","--git-common-dir"],
      {cwd:new URL("../",import.meta.url),encoding:"utf8",windowsHide:true,stdio:["ignore","pipe","ignore"]}).trim();
    if (basename(common) === ".git") sources.push(join(dirname(common),"data","gizmon.db"));
  } catch { /* A standalone download has no main Git checkout. */ }
  const file = join(folder,"stack.db");
  stackDB = localDatabase(file,sources);
  console.log("Local stack database:",file);
}
if (local) {
  const owner = "local-preview-user";
  const initial = await worker.fetch(new Request("http://127.0.0.1/api/questions",
    {headers:{"oai-authenticated-user-id":owner}}),{DB:stackDB});
  if (!initial.ok) throw Error("Could not load the local stack.");
  const { records } = await initial.json();
  const seed = stackDB.prepare("INSERT INTO question_records(owner,id,revision,payload) VALUES(?,?,?,?) ON CONFLICT(owner,id) DO UPDATE SET payload=excluded.payload WHERE question_records.revision=0 AND question_records.payload<>excluded.payload");
  await stackDB.batch(records.filter(record => !record.revision).map(record =>
    seed.bind(owner,record.id,0,JSON.stringify(record))));
}
// Local-only working state follows the Stack database across random ports.
// The transcript itself stays in question_records.
if (local) {
  await stackDB.prepare("CREATE TABLE IF NOT EXISTS local_drafts(thread TEXT PRIMARY KEY,draft TEXT NOT NULL)").run();
  await stackDB.prepare("CREATE TABLE IF NOT EXISTS local_receipts(thread TEXT PRIMARY KEY,id TEXT UNIQUE,state TEXT)").run();
}
async function drafts(request) {
  const json = (data,status=200)=>Response.json(data,{status,headers:{"Cache-Control":"no-store"}});
  if (request.method==="GET") {
    const rows = await stackDB.prepare("SELECT thread,draft FROM local_drafts ORDER BY rowid DESC").all();
    // A saved result belongs only to the originating revision.
    const jobs = await stackDB.prepare(`SELECT r.thread,r.id,json_extract(r.state,'$.revision') AS revision,json_extract(r.state,'$.fromCard') AS fromCard FROM local_receipts r
      JOIN question_records q ON q.id=r.thread AND q.owner='local-preview-user'
      WHERE q.revision=json_extract(r.state,'$.revision')`).all();
    return json({rows:rows.results,jobs:jobs.results});
  }
  if (request.method!=="POST" || request.headers.get("content-type")!=="application/json") return json({},405);
  let body;
  try {body=await boundedChatJson(request,128*1024);} catch (error) {return json({},error instanceof RangeError ? 413 : 400);}
  const {thread,draft} = body ?? {};
  if (typeof thread!=="string" || !/^[A-Za-z0-9_-]{0,80}$/.test(thread) ||
      typeof draft!=="string" || draft.length>20000) return json({},400);
  await stackDB.prepare("INSERT OR REPLACE INTO local_drafts VALUES(?,?)").bind(thread,draft).run();
  return json({});
}
let stopWorker, stopping;
function quit() {
  if (!stopping) stopping = (async()=>{
    const [voiceSettled,workerSettled]=await Promise.all([stopVoice(),stopWorker()]);
    const settled=voiceSettled && workerSettled;
    server.close();
    console.log(settled ? "Owned workers stopped." : "Worker cleanup unverified. Check before reopening Gizmon.");
    if (!settled) process.exitCode=1;
    return settled;
  })();
  return stopping;
}
const server = createServer(async (incoming, outgoing) => {
  try {
    const host = "127.0.0.1:" + server.address().port;
    const origin = local ? "http://" + host : "http://localhost:" + port;
    if (local && (incoming.headers.host !== host ||
        (incoming.headers.origin && incoming.headers.origin !== origin) ||
        (!["GET","HEAD"].includes(incoming.method) && incoming.headers.origin !== origin) ||
        !["same-origin","none",undefined].includes(incoming.headers["sec-fetch-site"]))) {
      outgoing.writeHead(403).end();
      return;
    }
    const headers = new Headers(incoming.headers);
    headers.set("oai-authenticated-user-id", "local-preview-user");
    const body = ["GET", "HEAD"].includes(incoming.method) ? undefined : Readable.toWeb(incoming);
    const request = new Request(new URL(incoming.url, origin), { method: incoming.method, headers, body, duplex: "half" });
    const path = new URL(request.url).pathname;
    const response = local && path==="/api/local-quit" && request.method==="POST"
      ? Response.json({settled:await quit()})
      : local && path.startsWith("/api/local-voice") ? await voice(new Request(request,{signal:voiceResponseSignal(outgoing)}))
      : local && path==="/api/local-drafts" ? await drafts(request)
      : local && path.startsWith("/api/references/") ? await referenceDetails(request)
      : local && path.startsWith("/api/live-lab")
      ? await chat.handle(request,stackDB,DB)
      : await worker.fetch(request, local ? { DB:(path === "/mcp" || path.startsWith("/api/questions")) ? stackDB : DB, GIZMON_LOCAL_CHAT_LIMITS:true } : { DB, ...previewEnv });
    if(outgoing.destroyed)return;
    if (local) outgoing.setHeader("X-Frame-Options","DENY");
    if (local) outgoing.setHeader("X-Gizmon-Local","1");
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  } catch {
    if(!outgoing.destroyed)outgoing.writeHead(500).end();
  }
});
const chat = local && await import("./local-claude.mjs");
server.listen(local && portOption < 0 ? 0 : port, "127.0.0.1", () => {
  trackProcess({ label: local ? "preview (local Claude)" : "preview", port: server.address().port });
  if (local) {
    stopWorker = chat.start("http://127.0.0.1:" + server.address().port);
    for (const signal of ["SIGINT","SIGTERM"]) process.on(signal,quit);
  }
  else process.stdout.write("Gizmon preview listening on port " + port + " (db " + dbFile + ")\n");
});
