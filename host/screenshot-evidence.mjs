import {dirname,basename} from "node:path";
import {pathToFileURL} from "node:url";
// Bounded PNG validation shared by the local browser capture adapter.
export const evidenceBytesLimit = 1024 * 1024;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isEvidenceId = value => typeof value === "string" && uuid.test(value);

export function checkedScreenshot(data) {
  if (typeof data !== "string" || !data.length || data.length > Math.ceil(evidenceBytesLimit / 3) * 4 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return null;
  const bytes = Buffer.from(data,"base64");
  if (bytes.length < 33 || bytes.length > evidenceBytesLimit || bytes.toString("base64") !== data) return null;
  if (bytes.subarray(0,8).toString("hex") !== "89504e470d0a1a0a" ||
      bytes.readUInt32BE(8) !== 13 || bytes.toString("ascii",12,16) !== "IHDR") return null;
  const width=bytes.readUInt32BE(16),height=bytes.readUInt32BE(20);
  return width > 0 && height > 0 && width <= 4096 && height <= 4096 && width*height <= 8_000_000 ? bytes : null;
}

// Owned browser handles are not chat/receipt state. Keep them private to the
// launcher, keyed by its unique turn id, and expose only opaque image ids.
export function createTurnScreenshotEvidence(openEvidence) {
  const tasks=new Map(), images=new Map(), closing=new Set();
  let cleanupUnverified=false;
  // Claude may quote the CLI command it was given, including in later warm
  // turns. Retain only the exact generated handles (never credentials or user
  // data) for this launcher lifetime and redact before any result is exposed.
  const handles=new Set();
  let redact;
  function rememberHandles(tab) {
    if (!tab) return;
    const config=typeof tab.config==="string" ? tab.config : "";
    const session=typeof tab.session==="string" ? tab.session : "";
    const candidates=[session,session.startsWith("gizmon-evidence-") ? session.slice("gizmon-evidence-".length) : ""];
    if(config){candidates.push(config,dirname(config),basename(dirname(config)));try{candidates.push(pathToFileURL(config).href);}catch{/* not a file URL */}}
    for(const value of candidates.filter(value=>value.length>3)) {
      for(const variant of [value,value.replaceAll("\\","/"),value.replaceAll("/","\\")]) {
        handles.add(variant);
        handles.add(JSON.stringify(variant).slice(1,-1));
        try {handles.add(encodeURI(variant));handles.add(encodeURIComponent(variant));}catch{/* malformed text */}
      }
    }
    if(handles.size) redact=new RegExp([...handles].sort((a,b)=>b.length-a.length).map(handle=>handle.replace(/[.*+?^${}()|[\]\\]/g,"\\$&")).join("|"),"gi");
  }
  function sanitize(value) {
    if(typeof value==="string"){
      // Longest variant first so the whole private path is removed, not just a
      // short session suffix. Escape regex metacharacters, case-insensitive on Windows.
      return redact ? value.replace(redact,"[private browser handle]") : value;
    }
    if(Array.isArray(value)) return value.map(sanitize);
    if(value && typeof value==="object") return Object.fromEntries(Object.entries(value).map(([key,item])=>[sanitize(key),sanitize(item)]));
    return value;
  }
  function close(job) {
    if(!job.tab) return Promise.resolve(true);
    job.closePromise ??= Promise.resolve().then(()=>job.tab.close()).then(result=>result!==false,()=>false).then(settled=>{if(!settled)cleanupUnverified=true;return settled;});
    return job.closePromise;
  }
  function closeLater(job) {
    if(job.settlePromise) return job.settlePromise;
    const settled=Promise.resolve(job.opening).then(()=>close(job));
    job.settlePromise=settled;
    closing.add(settled);
    void settled.then(()=>closing.delete(settled));
    return settled;
  }
  function cancel(id) {
    const job=tasks.get(id);
    if (!job) return Promise.resolve(true);
    tasks.delete(id);
    return closeLater(job);
  }
  return {
    async begin(id,target) {
      if(!isEvidenceId(id) || !target || tasks.has(id)) return null;
      const job={tab:null,finishing:false};
      tasks.set(id,job);
      job.opening=(async()=>{
        // A next browser task waits for the previous owned browser, but the
        // ordinary chat path never enters begin(). Do not launch after an
        // unverified close or if this pending task was cancelled.
        if(closing.size) await Promise.all([...closing]);
        if(cleanupUnverified || tasks.get(id)!==job) return;
        try {job.tab=await openEvidence(target);}
        catch(error){if(error?.cleanupUnverified)cleanupUnverified=true;}
      })();
      await job.opening;
      rememberHandles(job.tab);
      if(tasks.get(id)!==job || job.finishing) {await close(job);return null;}
      return job.tab ? {session:job.tab.session,config:job.tab.config} : null;
    },
    async finish(id,success) {
      const job=tasks.get(id);
      if(!job || job.finishing) return {};
      job.finishing=true;
      let bytes=null;
      try { if(success && job.tab) bytes=await job.tab.capture(); }
      catch { /* the reply remains available */ }
      finally { void closeLater(job); }
      if(tasks.get(id)!==job) return {};
      tasks.delete(id);
      if(!success) return {};
      const checked=Buffer.isBuffer(bytes) && bytes.length<=evidenceBytesLimit && checkedScreenshot(bytes.toString("base64"));
      if(!checked) return {screenshotMissing:true};
      images.set(id,checked);
      if(images.size>8) images.delete(images.keys().next().value);
      return {screenshot:id};
    },
    cancel, sanitize,
    async clear() {
      for(const id of tasks.keys()) cancel(id);
      images.clear();
      handles.clear();redact=undefined;
      await Promise.all([...closing]);
      return !cleanupUnverified;
    },
    read(id) { return isEvidenceId(id) ? images.get(id) : undefined; }
  };
}
