// Read-only ranking. A match is evidence of relevance, never proof of a causal link.
const passStopWords = new Set(("about after again also another answer before being both build can could does each from have here into just like more most next only other over pass please reply same should some still than that their them then there these they thing this those through turn very want what when where which while will with work would your gizmo gizmon stack stacks item items question questions navigator thread threads chat related match matched button buttons").split(" "));
function passTokens(text) {
  return [...new Set((String(text ?? "").toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []).filter(word => !passStopWords.has(word)))];
}
// A small local fallback for common Gizmon intentions when no model is available.
const ideaPatterns = [
  [/\b(where (?:was i|did i leave off)|pick up where|lost (?:my|the) (?:place|train of thought)|resume after|context recovery)\b/i,
    "Both help someone resume interrupted work without reconstructing what happened."],
  [/\b(roll back|undo|revert|take (?:it|that) back|restore (?:a |the )?previous version)\b/i,
    "Both concern reversing an action while preserving earlier work."],
  [/\b(ask (?:me )?(?:first|before)|human approval|permission boundaries|autonomous execution safeguards|require confirmation)\b/i,
    "Both decide when an agent must pause for human approval."],
  [/\b(reveal (?:more )?detail|progressive disclosure|semantic zoom|drill (?:down|deeper)|less clutter)\b/i,
    "Both control how much information appears as you explore."],
  [/\b(parallel execution|at the same time|simultaneously|concurrent (?:tasks|agents)|run in parallel)\b/i,
    "Both concern running independent tasks concurrently."]
];
function findTurnRelationships(turn, stack) {
  const question = String(turn.prompt ?? "").slice(0,4000);
  const response = String(turn.reply ?? "").slice(0,6000);
  const intentions = ideaPatterns.filter(([pattern])=>pattern.test(question));
  const requested = passTokens(question);
  const replyTokens = new Set(passTokens(response));
  const idMentions = new Set(((question + " " + response).match(/\b(?:Q-[A-F0-9]{8}|[FQ]\d{2})\b/gi) ?? []).map(id => id.toUpperCase()));
  for (const [,id] of (question + " " + response).replace(/\b(?:PR|pull request|issue|requirement|req)\s*#\d+/gi,"").matchAll(/#(\d{2,3})\b/g)) idMentions.add(id);
  const documents = [...stack].filter(record=>record.id !== turn.threadId);
  const reasons = new Map();
  for (const idea of turn.ideas ?? []) {
    if (typeof idea?.reason === "string" && idea.reason.trim() && !reasons.has(idea.id))
      reasons.set(idea.id,idea.reason.trim().slice(0,220));
  }
  const anchors = documents.filter(r=>idMentions.has(r.id.toUpperCase()));
  const expanded = passTokens((turn.concepts ?? []).join(" ")).filter(w=>!requested.includes(w));
  const frequency = new Map();
  const indexed = documents.map(record => {
    const title = String(record.title || record.prompt || "");
    const strong = new Set(passTokens(title + " " + (record.prompt ?? "")));
    const weak = new Set(passTokens([record.context,record.answer,record.detail,record.deep,
      ...(record.messages ?? []).map(message => message.content)].join(" ")));
    for (const word of new Set([...strong,...weak])) frequency.set(word,(frequency.get(word) ?? 0)+1);
    return {record,title,strong,weak};
  });
  const weight = word => 1 + Math.log((documents.length+1)/((frequency.get(word) ?? 0)+1));
  return indexed.flatMap(({record,title,strong,weak}) => {
    const titleHits = requested.filter(w => strong.has(w));
    const contextHits = requested.filter(w => !strong.has(w) && weak.has(w));
    const explicit = idMentions.has(record.id.toUpperCase());
    const anchor = anchors.find(r=>r.id !== record.id && (r.related?.includes(record.id) ||
      record.related?.includes(r.id) || r.parent===record.id || record.parent===r.id));
    const intent = intentions.find(([pattern])=>pattern.test(title+" "+(record.prompt ?? "")));
    const reason = reasons.get(record.id) || intent?.[1] || (anchor ? "Linked in your Stack to “" + anchor.title + "”" : "");
    const semantic = expanded.filter(w=>strong.has(w) || weak.has(w));
    const linked = record.related?.includes(turn.threadId) || turn.related?.includes(record.id);
    if (!explicit && !reason && !titleHits.length && contextHits.length < 2 &&
        !(semantic.length >= 2 && semantic.some(w=>strong.has(w)))) return [];
    const evidence = [...titleHits, ...contextHits, ...semantic].slice(0,4);
    const score = (explicit ? 1000 : 0) + (reasons.has(record.id) ? 120 : intent ? 45 : anchor ? 15 : 0) + (linked ? 4 : 0) + evidence.reduce((sum,w)=>
      sum + weight(w) * (strong.has(w) ? 4 : 1) * (expanded.includes(w) ? .5 : 1) + Number(replyTokens.has(w)),0);
    // Useful = referenced by ID, or a title match that the reply also echoes back.
    const useful = explicit || (!reason && titleHits.some(w => replyTokens.has(w)));
    return [{ id:record.id, title, score, evidence, explicit, useful, reason, semantic:semantic.length>0 && !titleHits.length }];
  }).sort((a,b)=>b.score-a.score || a.title.localeCompare(b.title) || a.id.localeCompare(b.id)).slice(0,3);
}
function rememberTurnPass(turn, stack, prior) {
  if (!turn.id || !turn.prompt?.trim() || !turn.reply?.trim()) return prior;
  if (prior.some(item=>item.id===turn.id)) return prior;
  return [...prior.slice(-7), {id:turn.id, threadId:turn.threadId ?? null, prompt:String(turn.prompt).slice(0,2000), reply:String(turn.reply).slice(0,6000), suggestions:findTurnRelationships(turn,stack), dismissed:[]}];
}
function dismissTurnLink(pass, id) {
  if (pass.dismissed.includes(id) || !pass.suggestions.some(s=>s.id===id)) return pass;
  return {...pass, dismissed:[...pass.dismissed,id]};
}
// Fields to fill on a stack entry from the turn that linked it.
// Only empty fields are returned, so recorded answers and notes are never overwritten.
// Populates: answer (from reply body), context (from the user prompt that raised it),
// deep (remaining reply text beyond the answer). All three are best-effort and may be absent
// when the turn has no usable reply text or the field is already filled.
// NOTE: stackFill never writes — it only computes a delta. The caller (fillStackEntry)
// decides whether to persist, and may delete fields (e.g. answer for non-thread records
// under local Claude, app.js:1063). Entries already carrying a value are left untouched,
// which is why some open stack entries stay unpopulated even after being linked.
function stackFill(record, turn, evidence = []) {
  const prompt = String(turn?.prompt ?? "").trim();
  const reply = String(turn?.reply ?? "").trim();
  if (!record || !reply) return {};
  const words = evidence.map(w => String(w).toLowerCase());
  const blocks = reply.split(/\n\s*\n|\n(?=\|)/).map(b => b.trim()).filter(b => b && !/^\|?[\s:|-]+\|?$/.test(b));
  const hits = words.length ? blocks.filter(b => words.some(w => b.toLowerCase().includes(w))) : [];
  const selected = hits.length ? hits : blocks;
  const selectedText = selected.join("\n\n");
  const answer = selectedText.slice(0, 1500).trim();
  const rest = [selectedText.slice(1500).trimStart(), ...blocks.filter(b => !selected.includes(b))].filter(Boolean).join("\n\n");
  const fill = {};
  if (!String(record.answer ?? "").trim() && answer) fill.answer = answer;
  if (!String(record.context ?? "").trim()) {
    const why = words.length ? " Matched on: " + words.join(", ") + "." : "";
    fill.context = ("Raised in chat: “" + prompt.slice(0, 600) + "”." + why).trim();
  }
  if (!String(record.deep ?? "").trim() && rest) fill.deep = rest.slice(0, 3000);
  return fill;
}
