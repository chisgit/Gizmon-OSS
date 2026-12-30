const seedById = new Map(seed.map(record => [record.id, record]));
const idPattern = /^(?:Q0[1-8]|F0[1-3]|\d{2,3}|Q-[A-F0-9]{8})$/;
const newIdPattern = /^Q-[A-F0-9]{8}$/;
const statuses = new Set(["open", "deferred", "answered", "indexed"]);

const headers = {
  "Cache-Control": "private, no-store",
  "Content-Security-Policy": "default-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow"
};

function json(payload, status = 200) {
  return Response.json(payload, { status, headers });
}

function readRecord(row) {
  if (!row) return null;
  const record = JSON.parse(row.payload);
  const topic = seedById.get(record.id);
  if (topic?.group) {
    record.group = topic.group;
    if (!record.context?.trim()) record.context = topic.context;
    if (!record.deep?.trim() && topic.deep) record.deep = topic.deep;
  }
  return record;
}

function editableText(input, limit) {
  if (typeof input !== "string" || input.length > limit) throw new RangeError("Check the field lengths.");
  return input.trim();
}

const mcpTools = [
  { name: "list_questions", description: "List questions in the private Gizmon stack, optionally filtered by status.", inputSchema: { type: "object", properties: { status: { type: "string", enum: ["open", "deferred", "answered", "indexed"] }, limit: { type: "integer", minimum: 1, maximum: 100 } }, additionalProperties: false } },
  { name: "search_questions", description: "Search question IDs, titles, prompts, answers, context, and deeper notes in the private Gizmon stack.", inputSchema: { type: "object", properties: { query: { type: "string", minLength: 1, maxLength: 200 }, limit: { type: "integer", minimum: 1, maximum: 50 } }, required: ["query"], additionalProperties: false } },
  { name: "get_question", description: "Read one question and its answer, context, source, and relationships from the private Gizmon stack.", inputSchema: { type: "object", properties: { id: { type: "string", minLength: 1, maxLength: 20 } }, required: ["id"], additionalProperties: false } },
  { name: "create_follow_up", description: "Add a follow-up question to the private Gizmon stack, optionally linked to a parent question.", inputSchema: { type: "object", properties: { prompt: { type: "string", minLength: 1, maxLength: 360 }, parent_id: { type: "string", maxLength: 20 }, context: { type: "string", maxLength: 4000 } }, required: ["prompt"], additionalProperties: false } },
  { name: "save_answer", description: "Save an answer in Gizmon. Existing context, source, and other fields are preserved. A non-empty answer marks the question answered.", inputSchema: { type: "object", properties: { id: { type: "string", minLength: 1, maxLength: 20 }, answer: { type: "string", maxLength: 6000 } }, required: ["id", "answer"], additionalProperties: false } }
];

function mcpResult(id, result) {
  return json({ jsonrpc: "2.0", id, result });
}

async function stackRecords(db, owner) {
  const { results } = await db.prepare("SELECT payload FROM question_records WHERE owner = ? ORDER BY rowid").bind(owner).all();
  const records = new Map(seedById);
  for (const row of results) {
    const record = readRecord(row);
    records.set(record.id, record);
  }
  return [...records.values()];
}

async function handleMcp(request, db) {
  const owner = request.headers.get("oai-authenticated-user-id");
  if (!owner) return json({ error: "Sign into ChatGPT to use the private Gizmon stack." }, 401);
  if (request.method !== "POST") return json({ error: "Use POST for Gizmon MCP." }, 405);
  let rpc;
  try {
    const raw = await request.text();
    if (raw.length > 32_000) return json({ error: "Request is too large." }, 413);
    rpc = JSON.parse(raw);
  } catch {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }
  const id = rpc?.id ?? null;
  if (rpc?.jsonrpc !== "2.0" || typeof rpc.method !== "string") return json({ jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid request" } }, 400);
  if (rpc.method === "server/discover") return mcpResult(id, { protocolVersion: "2026-07-28", supportedVersions: ["2026-07-28"], capabilities: { tools: {} }, serverInfo: { name: "gizmon-question-navigator", version: "1.0.0" } });
  if (rpc.method === "tools/list") return mcpResult(id, { tools: mcpTools });
  if (rpc.method !== "tools/call") return json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } }, 404);

  const { name, arguments: args = {} } = rpc.params ?? {};
  if (!mcpTools.some(tool => tool.name === name) || !args || typeof args !== "object" || Array.isArray(args)) {
    return mcpResult(id, { content: [{ type: "text", text: "Unknown tool or invalid arguments." }], isError: true });
  }
  try {
    const records = await stackRecords(db, owner);
    let value;
    if (name === "list_questions") {
      const limit = Math.min(100, Math.max(1, Number.isInteger(args.limit) ? args.limit : 100));
      value = records.filter(item => !args.status || item.status === args.status).slice(0, limit);
    } else if (name === "search_questions") {
      const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
      if (!query) throw new Error("Enter a search term.");
      const limit = Math.min(50, Math.max(1, Number.isInteger(args.limit) ? args.limit : 20));
      value = records.filter(item => [item.id, item.title, item.prompt, item.answer, item.context, item.deep].some(part => String(part ?? "").toLowerCase().includes(query))).slice(0, limit);
    } else if (name === "get_question") {
      value = records.find(item => item.id === args.id) ?? null;
      if (!value) throw new Error("Question not found in your stack.");
    } else if (name === "create_follow_up") {
      if (args.parent_id && !records.some(item => item.id === args.parent_id)) throw new Error("Parent question not found in your stack.");
      const idNew = "Q-" + crypto.randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase();
      const created = await saveRecord(new Request("https://gizmon.invalid/api/questions/" + idNew, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ create: true, revision: 0, prompt: args.prompt, parent: args.parent_id || null, context: args.context || "", answer: "", deep: "", status: "open" }) }), db, owner, idNew);
      value = await created.json();
      if (!created.ok) throw new Error(value.error ?? "Could not add the follow-up.");
    } else {
      const current = records.find(item => item.id === args.id);
      if (!current) throw new Error("Question not found in your stack.");
      const answer = editableText(args.answer, 6000);
      const status = answer ? "answered" : (current.status === "answered" ? "open" : current.status);
      const saved = await saveRecord(new Request("https://gizmon.invalid/api/questions/" + current.id, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ revision: current.revision ?? 0, answer, status }) }), db, owner, current.id);
      value = await saved.json();
      if (!saved.ok) throw new Error(value.error ?? "Could not save the answer.");
    }
    return mcpResult(id, { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: { value } });
  } catch (error) {
    return mcpResult(id, { content: [{ type: "text", text: error.message || "Gizmon request failed." }], isError: true });
  }
}

// Local chat has a bounded JSON envelope large enough for escaped long text.
async function readLocalChatRecord(request) {
  const cap=384 * 1024;
  if (Number(request.headers.get("content-length"))>cap) throw new RangeError();
  const reader=request.body?.getReader();
  if(!reader) return "";
  const decoder=new TextDecoder("utf-8",{fatal:true});
  let size=0, raw="";
  try {
    for (;;) {
      const {done,value}=await reader.read();
      if(done) break;
      size+=value.byteLength;
      if(size>cap){await reader.cancel();throw new RangeError();}
      raw+=decoder.decode(value,{stream:true});
    }
    return raw+decoder.decode();
  } finally {reader.releaseLock();}
}

async function saveRecord(request, db, owner, id, localChatLimits=false) {
  if (request.headers.get("sec-fetch-site") === "cross-site") {
    return json({ error: "Open the navigator to save changes." }, 403);
  }
  if (!request.headers.get("content-type")?.startsWith("application/json")) {
    return json({ error: "Expected JSON." }, 415);
  }

  let change, rawLength;
  try {
    const raw = localChatLimits ? await readLocalChatRecord(request) : await request.text();
    rawLength = raw.length;
    if (!localChatLimits && rawLength > 32_000) return json({ error: "This change is too large." }, 413);
    change = JSON.parse(raw);
    if (!change || !Number.isSafeInteger(change.revision) || change.revision < 0) throw new TypeError();
  } catch (error) {
    return json({ error: error instanceof RangeError ? "This change is too large." : "Invalid question update." }, error instanceof RangeError ? 413 : 400);
  }

  const row = await db.prepare("SELECT payload FROM question_records WHERE owner = ? AND id = ?").bind(owner, id).first();
  const current = readRecord(row) ?? seedById.get(id);
  // Existing record kind is authoritative; a caller cannot reclassify it with change.kind.
  const localThread = localChatLimits && (current ? current.kind === "thread" : change.create === true && change.kind === "thread");
  if (rawLength > 32_000 && !(localThread && Array.isArray(change.messages))) return json({ error: "This change is too large." }, 413);
  const revision = current?.revision ?? 0;
  if ((current && change.create) || change.revision !== revision) {
    if (current?.requestId === change.requestId && typeof change.requestId === "string") return json(current);
    return json({ error: "This question changed elsewhere. Reload it and try again.", conflict: true }, 409);
  }
  if (!current && (!change.create || !newIdPattern.test(id))) return json({ error: "Question missing." }, 404);

  let fields;
  try {
    fields = {
      status: change.status ?? current?.status,
      answer: editableText(change.answer ?? current?.answer ?? "", 6000),
      context: editableText(change.context ?? current?.context ?? "", 4000),
      deep: editableText(change.deep ?? current?.deep ?? "", 4000)
    };
    if (change.recipient !== undefined) {
      if (!["user","claude"].includes(change.recipient)) throw new RangeError("Choose who should answer.");
      fields.recipient = change.recipient;
    }
    if (change.recommendation !== undefined) fields.recommendation = editableText(change.recommendation,6000);
    if (change.ideas !== undefined) {
      if (!Array.isArray(change.ideas) || change.ideas.length > 3) throw new RangeError("Check suggested relationships.");
      fields.ideas = change.ideas.map(idea=>{
        if (!idPattern.test(idea?.id) || idea.id === id) throw new RangeError("Invalid suggestion.");
        return {id:idea.id,reason:editableText(idea.reason,220)};
      });
    }
    if (change.messages !== undefined) {
      if (!Array.isArray(change.messages) || change.messages.length > 40) throw new RangeError("This conversation has too many messages.");
      let total = 0;
      fields.messages = change.messages.map(message => {
        if (!message || !["user", "assistant"].includes(message.role) || typeof message.content !== "string" || !message.content.trim() || message.content.length > (message.role === "assistant" ? 6000 : localThread ? 20000 : 4000)) throw new RangeError("Check the conversation messages.");
        total += message.content.length;
        const saved = { role: message.role, content: message.content.trim() };
        if (message.screenshot !== undefined || message.screenshotMissing !== undefined) {
          if (message.role!=="assistant" || (message.screenshot!==undefined &&
              (typeof message.screenshot!=="string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(message.screenshot))) ||
              (message.screenshotMissing!==undefined && message.screenshotMissing!==true) || (message.screenshot && message.screenshotMissing))
            throw new RangeError("Check screenshot evidence metadata.");
          if (message.screenshot) saved.screenshot=message.screenshot;
          if (message.screenshotMissing) saved.screenshotMissing=true;
        }
        if (message.imageCount !== undefined) {
          if (message.role !== "user" || !Number.isInteger(message.imageCount) || message.imageCount < 1 || message.imageCount > 3)
            throw new RangeError("Check the attached image count.");
          saved.imageCount = message.imageCount;
        }
        if (message.role === "assistant" && Array.isArray(message.questions)) {
          saved.questions = message.questions.map(q => ({
            prompt:editableText(q.prompt,360),recommendation:editableText(q.recommendation,4000)
          }));
        }
        return saved;
      });
      if (total > (localThread ? 30000 : 24000)) throw new RangeError("This conversation is too long. Start a new thread.");
    }
    if (change.addRelated !== undefined) {
      const target = change.addRelated;
      if (typeof target !== "string" || !idPattern.test(target) || target === id) throw new RangeError("Choose an existing question to relate.");
      if (!seedById.has(target)) {
        const exists = await db.prepare("SELECT id FROM question_records WHERE owner = ? AND id = ?").bind(owner, target).first();
        if (!exists) throw new RangeError("Choose an existing question to relate.");
      }
      const related = current?.related ?? [];
      if (!related.includes(target) && related.length >= 50) throw new RangeError("This question has too many relationships.");
      fields.related = related.includes(target) ? related : [...related, target];
    }
    if (change.removeRelated !== undefined) {
      const target = change.removeRelated;
      if (typeof target !== "string" || !idPattern.test(target)) throw new RangeError("Choose a relationship to remove.");
      fields.related = (fields.related ?? current?.related ?? []).filter(item => item !== target);
    }
    if (!statuses.has(fields.status) || (fields.status === "indexed" && current?.status !== "indexed")) {
      throw new RangeError("Choose a question status.");
    }
    if (fields.status === "answered" && !fields.answer) throw new RangeError("Enter an answer before marking it answered.");
    if (!current) {
      fields.prompt = editableText(change.prompt, 360);
      if (!fields.prompt) throw new RangeError("Enter a question.");
      fields.title = fields.prompt;
      fields.parent = change.parent || null;
      fields.kind = change.kind === "thread" ? "thread" : "question";
      if (fields.parent && !idPattern.test(fields.parent)) throw new RangeError("Choose an existing linked question.");
      if (fields.parent && !seedById.has(fields.parent)) {
        const parent = await db.prepare("SELECT id FROM question_records WHERE owner = ? AND id = ?").bind(owner, fields.parent).first();
        if (!parent) throw new RangeError("Choose an existing linked question.");
      }
    }
  } catch (error) {
    if (error instanceof RangeError) return json({ error: error.message }, 400);
    throw error;
  }

  const timestamp = new Date().toISOString();
  const history = current ? [...(current.history ?? []), {
    revision,
    at: current.updatedAt ?? null,
    status: current.status,
    answer: current.answer ?? "",
    detail: current.detail ?? "",
    context: current.context ?? "",
    deep: current.deep ?? ""
  }] : [];
  const next = {
    ...(current ?? { id, source: fields.kind === "thread" ? "Captured in Gizmon Chat" : "Captured in the navigator", related: [], createdAt: timestamp }),
    ...fields,
    detail: current?.detail ?? "",
    revision: revision + 1,
    updatedAt: timestamp,
    history,
    requestId: typeof change.requestId === "string" ? change.requestId.slice(0, 80) : null
  };
  const result = row
    ? await db.prepare("UPDATE question_records SET payload = ?, revision = ? WHERE owner = ? AND id = ? AND revision = ?")
      .bind(JSON.stringify(next), next.revision, owner, id, revision).run()
    : await db.prepare("INSERT INTO question_records (owner, id, revision, payload) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING")
      .bind(owner, id, next.revision, JSON.stringify(next)).run();
  if (!result.meta.changes) return json({ error: "This question changed while you were saving. Reload it and try again.", conflict: true }, 409);
  return json(next, current ? 200 : 201);
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    const tokenMode=pairPilot(env);
    const pilotPage=pathname==="/connect-claude";
    const approvalBase="/api/gizmon-claude-approval";
    const approvalPaths=[approvalBase,approvalBase+"/status",approvalBase+"/worker"];
    if (pilotPage||pathname==="/api/gizmon-pair"||approvalPaths.includes(pathname)) {
      if(!tokenMode||env.GIZMON_HOSTED_CLAUDE!=="1")return json({error:"Not found."},404);
      try {
        if(pathname==="/api/gizmon-pair")return await redeem(request,env);
        if(approvalPaths.includes(pathname))return await approval(request,env,pathname===approvalBase?"redirect":pathname.split("/").at(-1));
      } catch {return json({error:"Could not open the Claude workspace."},503);}
    }
    if(tokenMode&&pathname==="/hosted-claude"&&request.method==="GET")
      return new Response(null,{status:303,headers:{...headers,Location:"/connect-claude"}});
    if(tokenMode&&pathname===hostedEnrollmentPath)return json({error:"Pair your browser from Connect Claude."},404);
    if (pathname === hostedPath || pathname === hostedWorkerPath || pathname === hostedEnrollmentPath) {
      try { return await handleHostedClaude(request, env, pathname, tokenMode&&pathname!==hostedWorkerPath ? await pairedPrincipal(request,env) : null); }
      catch { return hostedFailure("Hosted chat storage is unavailable.",503); }
    }
    if (pathname === "/mcp") {
      try { return await handleMcp(request, env.DB); }
      catch (error) {
        console.error("Gizmon MCP request failed", error.name);
        return json({ jsonrpc: "2.0", id: null, error: { code: -32603, message: "Gizmon stack is temporarily unavailable." } }, 503);
      }
    }
    if (pathname === workspacePath || pathname === feedbackPath || pathname === feedbackReplyPath) {
      try { return pathname===feedbackReplyPath ? await handleFeedbackReply(request,env.DB) : await handleWorkspace(request, env.DB, pathname); }
      catch (error) {
        console.error("Workspace storage error", error.name);
        return json({error:"Workspace storage is temporarily unavailable."},503);
      }
    }
    if (pathname === labPath || pathname === labWorkerPath) {
      try { return await handleLiveLab(request, env.DB, pathname, env.GIZMON_CLAUDE_RESUME === "1"); }
      catch (error) {
        console.error("Live lab request failed", error.name, error.message);
        return json({error:"Live lab storage is temporarily unavailable."},503);
      }
    }
    if (pathname === "/api/questions" || pathname.startsWith("/api/questions/")) {
      const owner = request.headers.get("oai-authenticated-user-id");
      if (!owner) return json({ error: "Sign into ChatGPT to open your question stack." }, 401);

      try {
        if (pathname === "/api/questions" && request.method === "GET") {
          const { results } = await env.DB.prepare("SELECT payload FROM question_records WHERE owner = ? ORDER BY rowid").bind(owner).all();
          const records = new Map(seedById);
          for (const row of results) {
            const record = readRecord(row);
            records.set(record.id, record);
          }
          return json({ records: [...records.values()] });
        }
        const id = pathname.split("/")[3];
        if (request.method === "PUT" && idPattern.test(id ?? "") && pathname === "/api/questions/" + id) {
          return await saveRecord(request, env.DB, owner, id, env.GIZMON_LOCAL_CHAT_LIMITS === true);
        }
        return json({ error: "Question endpoint missing." }, 404);
      } catch (error) {
        console.error("Question storage request failed", error.name, error.message);
        return json({ error: "Question storage is temporarily unavailable. Try again shortly." }, 503);
      }
    }

    if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405, headers });
    const file = Object.hasOwn(files, pathname) ? files[pathname] : null;
    if (!file) return new Response("Page missing.", { status: 404, headers });
    const content=tokenMode&&env.GIZMON_HOSTED_CLAUDE==="1"&&pathname==="/"
      ? file.body.replace('<p id="claude-connect"', '<p><a class="button subtle" href="/connect-claude">Connect Claude Code</a></p><p id="claude-connect"')
      : file.body;
    return new Response(request.method === "HEAD" ? null : content, {
      headers: { ...headers, "Content-Type": file.type + "; charset=utf-8" }
    });
  }
};
