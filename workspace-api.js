const workspacePath = "/api/workspace";
const feedbackPath = "/api/workspace/feedback";
const feedbackSigningKey = "MCowBQYDK2VwAyEAzl2656rD1QVdD6vtRHFydYJsOoDnNCfUkSEHVixZQ5o=";
const feedbackReplyPath = "/api/workspace/feedback/reply";
const guidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
async function handleWorkspace(request, db, path) {
  const owner=request.headers.get("oai-authenticated-user-id");
  if (!owner) return json({error:"Sign in to open your Gizmon settings."},401);
  if (request.headers.get("sec-fetch-site")==="cross-site") return json({error:"Open Gizmon to save changes."},403);
  if (request.method !== "GET" && !(path===workspacePath && request.method==="PUT") &&
      !(path===feedbackPath && request.method==="POST")) return json({error:"Method not allowed."},405);
  if (request.method==="GET") {
    if (path===feedbackPath) {
      const {results}=await db.prepare("SELECT id,question,body,created_at,dot_reply,dot_replied_at FROM workspace_feedback WHERE owner=? ORDER BY created_at DESC,id DESC LIMIT 12").bind(owner).all();
      return json({feedback:results});
    }
    const row=await db.prepare("SELECT revision,payload FROM workspace_settings WHERE owner=?").bind(owner).first();
    const stored=row ? JSON.parse(row.payload) : {};
    return json({revision:row?.revision??0,settings:{...settingsDefaults(),...stored.settings},blocks:stored.blocks??[]});
  }
  if (!request.headers.get("content-type")?.startsWith("application/json")) return json({error:"Expected JSON."},415);
  if (Number(request.headers.get("content-length")||0)>56000) return json({error:"This change is too large."},413);
  const raw=await request.text();
  if (raw.length>56000) return json({error:"This change is too large."},413);
  let body;
  try { body=JSON.parse(raw); } catch { return json({error:"Invalid update."},400); }
  if (!body || typeof body!=="object") return json({error:"Invalid update."},400);
  if (path===feedbackPath) {
    if (typeof body.id!=="string" || !guidPattern.test(body.id) ||
        typeof body.text!=="string" || !body.text.trim() || body.text.length>3000 ||
        typeof body.question!=="string" || !idPattern.test(body.question)) return json({error:"Enter a feedback note of up to 3,000 characters."},400);
    const at=new Date().toISOString();
    const row=await db.prepare("INSERT INTO workspace_feedback(owner,id,question,body,created_at) VALUES(?,?,?,?,?) ON CONFLICT(owner,id) DO NOTHING")
      .bind(owner,body.id,body.question,body.text.trim(),at).run();
    return json({saved:true},row.meta.changes ? 201 : 200);
  }
  if (!Number.isSafeInteger(body.revision) || body.revision<0) return json({error:"Invalid revision."},400);
  let settings, blocks;
  try {
    settings=validSettings(body.settings);
    if (!Array.isArray(body.blocks) || body.blocks.length>24) throw new RangeError("Keep the draft to 24 blocks.");
    const ids=new Set();
    blocks=body.blocks.map(b=>{
      if (!b || typeof b.id!=="string" || !guidPattern.test(b.id) || ids.has(b.id) ||
        typeof b.text!=="string" || !b.text.trim() || b.text.length>1500 ||
        typeof b.tag!=="string" || (b.tag && !settings.tags.includes(b.tag))) throw new RangeError("Check your draft blocks and tags.");
      ids.add(b.id);
      return {id:b.id,text:b.text.trim(),tag:b.tag};
    });
  } catch (e) { return json({error:e.message},400); }
  const payload=JSON.stringify({settings,blocks});
  const revision=body.revision+1;
  const saved=body.revision===0
    ? await db.prepare("INSERT INTO workspace_settings(owner,revision,payload) VALUES(?,?,?) ON CONFLICT(owner) DO NOTHING").bind(owner,revision,payload).run()
    : await db.prepare("UPDATE workspace_settings SET revision=?,payload=? WHERE owner=? AND revision=?").bind(revision,payload,owner,body.revision).run();
  return saved.meta.changes ? json({revision,settings,blocks}) : json({error:"Workspace changed in another tab. Copy your unsaved edits before reloading.",conflict:true},409);
}

async function handleFeedbackReply(request, db) {
  if (request.method!=="POST") return json({error:"Method not allowed."},405);
  if (!request.headers.get("content-type")?.startsWith("application/json")) return json({error:"Expected JSON."},415);
  if (Number(request.headers.get("content-length")||0)>7000) return json({error:"Reply is too large."},413);
  const raw=await request.text();
  if (raw.length>7000) return json({error:"Reply is too large."},413);
  if (!await fromWorker(request,raw,feedbackReplyPath,feedbackSigningKey)) return json({error:"Dot signature required."},401);
  let input;
  try { input=JSON.parse(raw); } catch { return json({error:"Invalid reply."},400); }
  if (!input || typeof input.id!=="string" || !guidPattern.test(input.id) ||
      typeof input.text!=="string" || !input.text.trim() || input.text.length>1500) return json({error:"Invalid reply."},400);
  const {results}=await db.prepare("SELECT owner,dot_reply FROM workspace_feedback WHERE id=? LIMIT 2").bind(input.id).all();
  if (results.length!==1) return json({error:"Feedback unavailable."},404);
  if (results[0].dot_reply) return results[0].dot_reply===input.text.trim()?json({saved:true}):json({error:"Feedback already has a reply."},409);
  const save=await db.prepare("UPDATE workspace_feedback SET dot_reply=?, dot_replied_at=? WHERE owner=? AND id=? AND dot_reply IS NULL")
    .bind(input.text.trim(),new Date().toISOString(),results[0].owner,input.id).run();
  return save.meta.changes?json({saved:true}):json({error:"Feedback already has a reply."},409);
}
