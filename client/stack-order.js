const stackGroups = {
  Q:"Questions and decisions",R:"Persistence and recovery",M:"Matching and relationships",
  A:"Agents and autonomy",O:"Objects and applications",U:"Interaction and accessibility",
  Z:"Zoom and navigation",L:"Research and validation",P:"Product and adoption",V:"Spatial design",
  W:"Development and releases",X:"Other ideas"
};
const decisionGroup = {Q01:"O",Q02:"A",Q03:"A",Q04:"Z",Q05:"O",Q06:"M",Q07:"V",Q08:"R",
  F01:"O",F02:"L",F03:"L","Q-C0F16001":"U","Q-A0D0F7E1":"P","Q-D07AFE01":"W"};
function stackGroup(r) {
  if (stackGroups[r.group]) return r.group;
  if (decisionGroup[r.id]) return decisionGroup[r.id];
  const text = [r.title,r.prompt,...(r.messages ?? []).filter(m=>m.role==="user").slice(0,3).map(m=>m.content)].join(" ");
  if (/matching|relationships?|suggested links|semantic/i.test(text)) return "M";
  if (/stack|decision|what counts as an answer|follow.up|unit of the|walk of open questions/i.test(text)) return "Q";
  if (/pane|padding|scroll|markdown|display|format|layout/i.test(text)) return "U";
  if (/recovery|restart|sqlite|persist|resume/i.test(text)) return "R";
  if (/pull request|\bPRs?\b|worktree|release|cwd|commit|code ?base|real time/i.test(text)) return "W";
  if (/agent|claude|worker|auth|login|session/i.test(text)) return "A";
  if (/research|experiment|benchmark/i.test(text)) return "L";
  if (/product|why it matters|marketing/i.test(text)) return "P";
  return r.kind==="thread" ? "X" : "Q";
}
function isProbe(record) {
  if (record.kind!=="thread" || record.priority!=null || record.status==="answered" || record.recommendation) return false;
  const expected=/^(?:ok|latency check|second check|[A-Z_]+_OK|\*\*BOLD_OK\*\* \x60CODE_OK\x60|[ab] original reply)$/i;
  if (record.answer && !expected.test(record.answer.trim())) return false;
  if (record.history?.some(h=>h.status==="answered" || (h.answer && !expected.test(h.answer.trim())))) return false;
  const messages=record.messages?.length ? record.messages : [{role:"user",content:record.prompt}];
  const probe=/^(?:reply (?:with exactly|only with this markdown)[\s:]+(?:ok|latency check|second check|[A-Z_]+_OK|\*\*BOLD_OK\*\* \x60CODE_OK\x60)(?:\. (?:do not use tools|related: Q01 F01))?\.?|original [ab] thread question)$/i;
  return messages.some(m=>m.role==="user") && messages.every(m=>
    !m.questions?.length && (m.role==="user" ? probe : expected).test(String(m.content).trim()));
}
export function stackInventory(items) {
  const seen = new Map(), visible=[], hidden=[];
  for (const r of items) {
    const key=JSON.stringify([r.kind,r.title,r.prompt,r.parent,r.status,r.recipient,r.context,r.deep,r.messages,r.related,r.answer,r.recommendation]);
    if (isProbe(r)) hidden.push({record:r,why:"Test conversation"});
    else if (seen.has(key) && !r.history?.length && r.priority==null) hidden.push({record:r,why:"Duplicate of "+seen.get(key)});
    else { seen.set(key,r.id); visible.push(r); }
  }
  return {visible,hidden};
}
function rankItem(r) {
  const group=stackGroup(r);
  const title=r.title || r.prompt || "";
  const direct = r.priority ?? /\bpriority\s*(?:to|is|[:=])?\s*(\d{1,3})\b/i.exec(r.context || "")?.[1];
  const explicit=direct!=null && Number.isFinite(Number(direct));
  const decision=r.kind!=="thread" && r.status==="open";
  const core=/what counts as an answer|save .*after approval|unit of the stack|one (?:stack )?question per|authentication|data loss|blocker/i.test(title);
  const impact=Number(r.impact ?? (core ? 100 : Math.min(95,({Q:85,R:90,M:85,A:80,O:80,U:65,Z:65,L:60,P:50,V:40,W:55,X:50}[group])+Math.min(10,(r.related?.length||0)*2))));
  const importance=Number(r.importance ?? (core ? 100 : decision ? 90 : ["62","03","87","140","188","45","50","41","142"].includes(r.id) ? 95 : r.kind==="thread" ? 40 : 65));
  const priority=explicit ? Number(direct) : /publish as release v\d+/i.test(title) ? 25 : core ? 95 : decision ? 80 : importance>=95 ? 85 : r.kind==="thread" ? 45 : 60;
  const score=.5*priority+.3*impact+.2*importance;
  return {group,priority,impact,importance,explicit,score,tier:r.status==="answered"?3:r.status==="deferred"?2:decision?0:1};
}
function stackCompare(a,b) {
  const x=rankItem(a),y=rankItem(b);
  return x.tier-y.tier || y.score-x.score || y.impact-x.impact || y.importance-x.importance;
}
function stackLabel(r) {
  if (r.kind==="thread" && /^(?:test|persistence probe|are you connected\??|test if you're there)$/i.test(r.title)) {
    const next=r.messages?.find(m=>m.role==="user" && m.content.length>25);
    if (next) return next.content.split("\n")[0].slice(0,100);
  }
  return r.title;
}

function deeperExplanation(record) {
  const deep=record.deep?.trim();
  if (deep && ![record.context,record.prompt,record.answer,record.detail].some(v=>v?.trim()===deep)) return deep;
  if (record.kind==="thread") return "";
  const examples=[
    [/what counts as an answer/i,"A model response and a human decision have different owners. For a question directed to you, a generated draft remains open until you accept or edit it. For a question directed to Claude, store the reply with its source and carry it into a linked follow-up chat."],
    [/unit of the stack|one (?:stack )?question per/i,"One exchange can raise two independent questions. The answer to one may change later while the other stays valid. Link each decision to its source thread and compare how easily you can reopen just one of them."],
    [/guided walk|walk of open questions/i,"A review can skip accepted decisions and preserve the return point when a tangent opens. Test adding a higher-priority question midway through review without losing the current draft."],
    [/expand answer and related questions/i,"An inline preview should show enough evidence to decide whether to follow a link. Keep the full question addressable so closing a preview does not reset the original thread or scroll position."],
    [/stack panel sit/i,"A docked panel allows side-by-side comparison but consumes reading width. Test a long answer and an open editor at the same time. On narrow screens a temporary panel can preserve the draft and return focus when dismissed."],
    [/resizable panes/i,"Persist a relative height with minimum and maximum bounds. Reapply it after the viewport is measured so a window resized between sessions cannot put the composer out of reach. Include a keyboard resize action."],
    [/jump to the top.*scroll/i,"When the reader is examining an earlier paragraph, keep the visible text anchored and show a new-reply indicator. Test both an idle reader at the latest message and someone actively selecting older text."],
    [/scope of v1.*round-trip/i,"Latency affects the time from Send to a usable response. Spacing affects readability. Tracking these independently makes it possible to verify each change and roll one back without losing the other."]
  ];
  return examples.find(([pattern])=>pattern.test(record.title || record.prompt))?.[1] || "";
}
