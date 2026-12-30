const statusLabels = { open: "Open", deferred: "Deferred", answered: "Answered", indexed: "Indexed" };
const listFilters = { all: "All", ...statusLabels };
const itemsPerPage = 10;
const records = new Map();
const searchIndex = new Map();
let cachedSearchTerm = null;
let cachedSearchMatches = [];
const byId = (id) => document.getElementById(id);
const questionView = byId("question-view");
const search = byId("search-input");
const searchResults = byId("search-results");
const editor = byId("editor");
const editorForm = byId("editor-form");
const chatHome = byId("chat-home");
const stackDisclosure = byId("stack-disclosure");
const lastQuestionKey = "gizmon-navigator-last-question-v1";
const versionRoot = /^\/v\d+(?:\/|$)/.exec(location.pathname)?.[0].replace(/\/$/, "") ?? "";
let focusId;
let filter = "all";
let listLimit = itemsPerPage;
let edit;
let saving = false;

function escape(value) {
  const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  return String(value ?? "").replace(/[&<>"']/g, (character) => entities[character]);
}

function displayId(id) {
  return /^\d/.test(id) ? "#" + id : id;
}

function questionUrl(id) {
  return versionRoot + "/?q=" + encodeURIComponent(id);
}

function fromUrl() {
  const id = new URLSearchParams(location.search).get("q");
  return id?.trim().toUpperCase().replace(/^#/, "");
}

function storedQuestion(value) {
  try {
    if (value) localStorage.setItem(lastQuestionKey, value);
    return localStorage.getItem(lastQuestionKey);
  } catch {
    return null;
  }
}

function statusBadge(status) {
  return '<span class="status ' + status + '">' + statusLabels[status] + '</span>';
}

function idBadge(id) {
  if (/^Q-[A-F0-9]{8}$/i.test(String(id ?? ""))) return "";
  return '<span class="id-label">' + escape(displayId(id)) + '</span>';
}

function bodyText(text) {
  return '<p class="text-content">' + escape(text) + '</p>';
}

function linkEntry(record) {
  const current = focusId === record.id ? ' aria-current="true"' : "";
  const compactId = /^Q-[A-F0-9]{8}$/i.test(String(record.id ?? ""));
  return '<a class="entry' + (compactId ? ' no-id' : '') + '" href="' + questionUrl(record.id) + '" data-question="' + record.id + '"' + current + '>'
    + idBadge(record.id) + '<span class="entry-name">' + (record.kind === "thread" ? '<span class="entry-kind">Thread · </span>' : '') + escape(record.title) + '</span>' + statusBadge(record.status) + '</a>';
}

function announce(message) {
  byId("announcement").textContent = message;
}

let localClaude = false;
async function getJson(path, options) {
  const response = await fetch(path, options);
  if (path === "/api/questions") {
    localClaude = response.headers.get("X-Gizmon-Local") === "1";
    byId("chat-input").maxLength = localClaude ? 20000 : 4000;
    byId("local-voice-button").hidden = !localClaude;
  }
  const isJson = response.headers.get("content-type")?.includes("application/json");
  const payload = isJson ? await response.json() : {};
  if (!response.ok || !isJson) {
    const error = new Error(payload.error ?? "The navigator could not connect. Try again.");
    error.conflict = payload.conflict;
    throw error;
  }
  return payload;
}

function rememberRecord(record) {
  records.set(record.id, record);
  const label = (String(record.title ?? "") + " " + String(record.prompt ?? "")).toLowerCase();
  const text = [stackGroups[stackGroup(record)],record.answer, record.detail, record.context, record.deep].filter(Boolean).join(" ").toLowerCase();
  searchIndex.set(record.id, {record, id:String(record.id).toLowerCase(), label, text});
  cachedSearchTerm = null;
}

async function refresh() {
  const payload = await getJson("/api/questions");
  records.clear();
  searchIndex.clear();
  for (const record of payload.records) rememberRecord(record);
}

function connected(record) {
  const links = new Map();
  const add = (id, kind) => {
    if (id !== record.id && records.has(id) && !links.has(id)) links.set(id, { other: records.get(id), kind });
  };
  add(record.parent, "Follow-up to");
  for (const item of records.values()) {
    if (item.parent === record.id) add(item.id, "Follow-up");
  }
  for (const id of record.related ?? []) add(id, "Related concept");
  for (const item of records.values()) {
    if (item.related?.includes(record.id)) add(item.id, "Related concept");
  }
  return [...links.values()];
}

function renderRelationships(record) {
  const links = connected(record);
  const cards = links.map(({ other, kind }) =>
    '<li><a href="' + questionUrl(other.id) + '" data-question="' + other.id + '">'
    + '<span class="relation-meta">' + idBadge(other.id) + '<span>' + kind + '</span></span>'
    + '<span class="relation-link-title">' + escape(other.title) + '</span>' + statusBadge(other.status) + '</a></li>'
  ).join("");
  return '<section class="relationships" aria-label="Relationships">'
    + (links.length ? '<ul id="relationship-list" class="relationship-grid" aria-label="Swipe or scroll to browse related entries">' + cards + '</ul>' : '<p class="empty">No relationships recorded.</p>') + '</section>';
}

function renderHistory(record) {
  if (!record.history?.length) return "";
  const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
  const items = record.history.toReversed().map(entry => {
    const title = entry.at ? dateFormat.format(new Date(entry.at)) : "Starting entry";
    return '<li><strong>' + escape(title) + '</strong> · ' + statusLabels[entry.status]
      + (entry.answer ? bodyText(entry.answer) : '<p>No answer recorded.</p>')
      + (entry.detail ? bodyText(entry.detail) : '')
      + (entry.context ? bodyText("Context · " + entry.context) : '')
      + (entry.deep ? bodyText("Deeper notes · " + entry.deep) : '') + '</li>';
  }).join("");
  return '<details class="history"><summary>Earlier versions (' + record.history.length + ')</summary><ol>' + items + '</ol></details>';
}

function splitAnswer(record) {
  const answer = record.answer || "";
  const detail = record.detail || "";
  return [answer, detail.trim() && detail.trim() !== answer.trim() ? detail : ""];
}

function imageCountLabel(message) {
  return message.role === "user" && Number.isInteger(message.imageCount) && message.imageCount > 0 && message.imageCount <= 3
    ? message.imageCount + " image" + (message.imageCount===1?"":"s") + " attached · originals not saved in Stack" : "";
}
function renderQuestion() {
  const isHome = focusId === "HOME";
  chatHome.hidden = !isHome; if(!isHome && typeof cancelVoiceContext==="function")cancelVoiceContext();
  byId("page-intro").hidden = isHome;
  questionView.hidden = isHome;
  byId("add-followup").hidden = isHome;
  byId("skip-link").href = isHome ? "#chat-input" : "#question-view";
  byId("skip-link").textContent = isHome ? "Skip to Gizmon chat" : "Skip to question";
  byId("page-title").textContent = isHome ? "Gizmon" : "Question navigator";
  if (isHome) {
    document.title = "Gizmon · Your thinking, connected";
    return;
  }
  const record = records.get(focusId);
  if (!record) {
    questionView.innerHTML = '<div class="question-inner"><h2 id="question-title" tabindex="-1">Question unavailable</h2>'
      + '<p>This ID is missing from your stack. Search for another question or <a href="' + questionUrl("Q01") + '" data-question="Q01">open Q01</a>.</p></div>';
    document.title = "Question unavailable · Gizmon";
    return;
  }

  const [brief, answerRemainder] = splitAnswer(record);
  const deeper = deeperExplanation(record);
  const answerDetail = answerRemainder;
  const direct = record.recipient === "claude";
  const answerLabel = !localClaude ? "(Recommended) Answer" : direct ? "Claude’s answer" : record.answer ? "Answer" : "Recommended response";
  const draft = brief || record.recommendation || "";
  if (record.kind === "thread") {
    const messages = Array.isArray(record.messages) ? record.messages : [];
    questionView.innerHTML = '<div class="question-inner"><div class="question-meta"><div class="meta-labels">'
      + statusBadge(record.status) + '<span class="thread-kind">Thread</span></div>'
      + '<div class="question-actions" aria-label="Thread actions"><button class="button quiet" type="button" data-continue-chat="' + escape(record.id) + '">Continue chat</button><button class="button quiet" type="button" data-action="copy">Copy link</button></div></div>'
      + '<h2 id="question-title" tabindex="-1">' + escape(record.prompt) + '</h2>'
      + (messages.length ? '<ol class="thread-messages">' + chatTimeline(messages).filter(i => i !== null).map(i => messages[i]).map(message => '<li class="thread-message ' + escape(message.role) + '"><strong>' + (message.role === "assistant" ? 'Gizmon' : 'You') + '</strong>' + (message.role === "assistant" ? '<div class="md">' + renderMarkdown(message.content) + '</div>' : '<p>' + escape(message.content) + '</p>' + (imageCountLabel(message) ? '<small class="sent-image-note">' + escape(imageCountLabel(message)) + '</small>' : '')) + '</li>').join("") + '</ol>' : '<div class="thread-body">' + bodyText(record.context || record.prompt) + '</div>')
      + '<div class="question-output"><div class="question-tools question-tabs" role="tablist" aria-label="Thread information">'
      + '<button class="question-tab" id="tab-relationships" type="button" role="tab" aria-selected="true" tabindex="0" aria-controls="panel-relationships" data-tab="relationships">Relationships</button>'
      + '<button class="question-tab" id="tab-context" type="button" role="tab" aria-selected="false" tabindex="-1" aria-controls="panel-context" data-tab="context"><span aria-hidden="true">+</span> Context</button>'
      + '<button class="question-tab" id="tab-deep" type="button" role="tab" aria-selected="false" tabindex="-1" aria-controls="panel-deep" data-tab="deep"><span aria-hidden="true">+</span> Deep context</button></div>'
      + '<div class="question-panel" id="panel-relationships" role="tabpanel" aria-labelledby="tab-relationships" tabindex="0">' + renderRelationships(record) + '</div>'
      + '<div class="question-panel" id="panel-context" role="tabpanel" aria-labelledby="tab-context" tabindex="0" hidden>'
      + bodyText(record.context || record.messages?.find(m=>m.role==="user")?.content || record.prompt)
      + '<p class="source">' + escape(record.source) + '</p></div>'
      + '<div class="question-panel" id="panel-deep" role="tabpanel" aria-labelledby="tab-deep" tabindex="0" hidden>'
      + (deeper ? bodyText(deeper) : '<p class="empty">No deeper context available.</p>') + renderHistory(record) + '</div></div></div>';
    applyWorkspaceDetail();
    document.title = "Thread · " + record.title + " · Gizmon";
    return;
  }
  const answer = '<textarea class="answer-input" data-answer-input data-question="' + escape(record.id)
    + '" id="answer-input" readonly rows="3" maxlength="6000" aria-label="' + (record.answer ? "Answer. Click to edit." : "Answer. Click to add.") + '"'
    + (record.answer ? '' : ' placeholder="Click here to add an answer"') + '>' + escape(draft) + '</textarea>'
    + '<span class="answer-save-status" id="answer-save-status" role="status">Click answer to edit · saves when you leave</span>';
  questionView.innerHTML = '<div class="question-inner"><div class="question-meta"><div class="meta-labels">'
    + idBadge(record.id) + statusBadge(record.status) + '</div>'
    + '<div class="question-actions" aria-label="Question actions">'
    + '<button class="button quiet" type="button" data-action="copy">Copy link</button>'
    + '</div></div>'
    + (record.title !== record.prompt ? '<p class="question-topic">' + escape(record.title) + '</p>' : '')
    + '<h2 id="question-title" tabindex="-1">' + escape(record.prompt) + '</h2>'
    + '<section class="answer" aria-labelledby="answer-title"><h3 id="answer-title">' + answerLabel + '</h3>' + answer + '</section>'
    + '<div class="question-output">'
    + '<div class="question-tools question-tabs" role="tablist" aria-label="Question information">'
    + '<button class="question-tab" id="tab-relationships" type="button" role="tab" aria-selected="true" tabindex="0" aria-controls="panel-relationships" data-tab="relationships">Relationships</button>'
    + '<button class="question-tab" id="tab-context" type="button" role="tab" aria-selected="false" tabindex="-1" aria-controls="panel-context" data-tab="context"><span aria-hidden="true">+</span> Context</button>'
    + '<button class="question-tab" id="tab-deep" type="button" role="tab" aria-selected="false" tabindex="-1" aria-controls="panel-deep" data-tab="deep"><span aria-hidden="true">+</span> Deep context</button>'
    + '</div>'
    + '<div class="question-panel" id="panel-relationships" role="tabpanel" aria-labelledby="tab-relationships" tabindex="0">' + renderRelationships(record) + '</div>'
    + '<div class="question-panel" id="panel-context" role="tabpanel" aria-labelledby="tab-context" tabindex="0" hidden>'
    + (record.context ? bodyText(record.context) : '')
    + (answerDetail ? bodyText(answerDetail) : '')
    + '<p class="source">' + escape(record.source) + '</p></div>'
    + '<div class="question-panel" id="panel-deep" role="tabpanel" aria-labelledby="tab-deep" tabindex="0" hidden>'
    + (deeper ? bodyText(deeper) : '<p class="empty">No deeper context available.</p>')
    + renderHistory(record) + '</div></div></div>';
  applyWorkspaceDetail();
  const input = byId("answer-input");
  resizeAnswerInput(input);
  if (localClaude) setupQuestion(record,input);
  if (input.isConnected && draft) {
    const refs = document.createElement("div");
    refs.className = "question-actions";
    for (const token of new Set([...draft.matchAll(refPattern)].map(hit=>hit[0]))) {
      const ref = resolveReference(token,records);
      if (ref) refs.append(referenceAnchor(ref,token));
    }
    if (refs.childElementCount) input.after(refs);
  }
  document.title = displayId(record.id) + " · " + record.title + " · Gizmon";
}

function renderStack() {
  const mode = byId("stack-order").value;
  const inventory = stackInventory(records.values());
  const hidden = new Map(inventory.hidden.map(x=>[x.record.id,x.why]));
  const all = mode==="hidden" ? inventory.hidden.map(x=>x.record) : inventory.visible;
  if (mode==="priority" || mode==="groups") all.sort(stackCompare);
  const visible = filter === "all" ? all : all.filter(record => record.status === filter);
  const counts = new Map(Object.keys(statusLabels).map(key => [key, 0]));
  for (const item of all) counts.set(item.status, counts.get(item.status) + 1);
  const filters = byId("status-filters");
  const hadFilterFocus = filters.contains(document.activeElement);
  filters.innerHTML = Object.entries(listFilters).map(([key, label]) =>
    '<button type="button" class="button" data-filter="' + key + '" aria-pressed="' + (key === filter) + '">'
      + label + ' ' + (key === "all" ? all.length : counts.get(key)) + '</button>'
  ).join("");
  if (hadFilterFocus) filters.querySelector('[aria-pressed="true"]').focus();
  const list=byId("stack-list");
  const expanded=new Set([...list.querySelectorAll("details[open]")].map(el=>el.dataset.group));
  const grouped=mode==="groups";
  const entry = record=>{
    const label=stackLabel(record);
    if (mode!=="hidden" && !byId("stack-scores").checked)
      return '<li>' + linkEntry({...record,title:label}) + '</li>';
    const rank=rankItem(record);
    const detail=hidden.get(record.id) || (stackGroups[rank.group] +
      (mode==="original" ? "" : " · " + (rank.explicit?"Priority ":"Est. priority ") + rank.priority +
        " · Impact " + rank.impact + " · Importance " + rank.importance));
    return '<li>'+linkEntry({...record,title:label})+'<small class="stack-meta">'+escape(detail)+'</small></li>';
  };
  byId("stack-count").textContent = (grouped || !visible.length ? visible.length : "Showing "+Math.min(visible.length,listLimit)+" of "+visible.length) + " entries";
  const groups=new Map();
  if (grouped) for (const record of visible) {
    const key=stackGroup(record);
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push(record);
  }
  list.innerHTML=!visible.length ? '<li class="empty-list">No entries in this view.</li>' : grouped ?
    [...groups].map(([key,items])=>'<li><details class="stack-group" data-group="'+key+'"'+
      (expanded.has(key)||items.some(r=>r.id===focusId)?" open":"")+'><summary>'+escape(stackGroups[key])+
      '<span>'+items.length+'</span></summary><ul>'+items.map(entry).join("")+'</ul></details></li>').join("")
    : visible.slice(0,listLimit).map(entry).join("");
  byId("load-more").hidden = grouped || visible.length <= listLimit;
}

function jump(id, moveFocus = true, writeHistory = true) {
  if (writeHistory && (id === "HOME" ? !!fromUrl() : fromUrl() !== id)) {
    const url = new URL(location.href);
    if (id === "HOME") url.searchParams.delete("q");
    else url.searchParams.set("q", id);
    url.hash = "";
    history.pushState(null, "", url.pathname + url.search);
  }
  focusId = id;
  if (records.has(id)) storedQuestion(id);
  search.value = "";
  searchResults.hidden = true;
  renderQuestion();
  renderStack();
  if (id === "HOME") refreshClaude();
  if (moveFocus) {
    if (id === "HOME") {
      chatHome.scrollIntoView({ block: "start" });
      byId("chat-input").focus({ preventScroll: true });
      return;
    }
    questionView.scrollIntoView({ block: "start" });
    byId("question-title").focus({ preventScroll: true });
  }
}

function closeSearchIfOutside(event) {
  if (!byId("search-wrap").contains(event.target)) searchResults.hidden = true;
}

function searchMatches() {
  const term = search.value.trim().toLowerCase();
  if (!term) return [];
  if (term === cachedSearchTerm) return cachedSearchMatches;
  const normalizedId = term.replace(/^#/, "").replace(/^q(\d)$/, "q0$1");
  const tokens = term.split(/\s+/);
  const matches = [];
  const hiddenIds = typeof stackInventory === "function" && byId("stack-order").value !== "hidden"
    ? new Set(stackInventory(records.values()).hidden.map(x=>x.record.id)) : new Set();
  for (const item of searchIndex.values()) {
    if (hiddenIds.has(item.record.id) && normalizedId !== item.id) continue;
    const score = item.id === normalizedId ? 5
      : normalizedId && item.id.startsWith(normalizedId) ? 4
      : item.label.startsWith(term) ? 3
      : tokens.every(token => item.label.includes(token)) ? 2
      : tokens.every(token => item.label.includes(token) || item.text.includes(token)) ? 1
      : 0;
    if (score) matches.push({record:item.record,score});
  }
  matches.sort((a,b)=>b.score-a.score);
  cachedSearchTerm = term;
  cachedSearchMatches = matches.map(item=>item.record);
  return cachedSearchMatches;
}

function renderSearch() {
  const matches = searchMatches();
  searchResults.hidden = !search.value.trim();
  searchResults.innerHTML = matches.length
    ? matches.slice(0, 12).map(linkEntry).join("")
    : '<p class="empty-list">No matching questions.</p>';
  if (!searchResults.hidden) announce(matches.length + " matching entries" + (matches.length ? ". Press Enter for the first result." : "."));
}

function showFeedback(message, conflict = false) {
  const feedback = byId("form-feedback");
  feedback.hidden = !message;
  feedback.textContent = message;
  byId("reload-record").hidden = !conflict;
}

function openEditor(record = null, parentId = "") {
  edit = {
    id: record?.id ?? "Q-" + crypto.randomUUID().slice(0, 8).toUpperCase(),
    create: !record,
    revision: record?.revision ?? 0,
    requestId: crypto.randomUUID()
  };
  editorForm.reset();
  byId("new-fields").hidden = Boolean(record);
  byId("prompt").required = !record;
  byId("prompt-matches").replaceChildren();
  const parent = byId("parent");
  parent.replaceChildren(new Option("No related question", ""));
  if (!record) {
    for (const item of records.values()) parent.add(new Option(displayId(item.id) + " · " + item.title, item.id));
    parent.value = parentId;
  }
  byId("editor-title").textContent = record ? "Update " + displayId(record.id) : (parentId ? "Add follow-up" : "Add question");
  byId("editor-status").value = record?.status ?? "open";
  byId("editor-status").querySelector('[value="indexed"]').hidden = !record || record.status !== "indexed";
  byId("answer").value = record?.answer ?? "";
  byId("context").value = record?.context ?? "";
  byId("deep").value = record?.deep ?? "";
  saveState(false);
  showFeedback("");
  if (!editor.open) editor.showModal();
  byId(record ? "answer" : "prompt").focus();
}

function saveState(pending) {
  saving = pending;
  for (const control of editorForm.elements) control.disabled = pending;
  byId("save-button").textContent = pending ? "Saving…" : "Save question";
}

async function saveEditor(event) {
  event.preventDefault();
  if (saving) return;
  const fields = Object.fromEntries(new FormData(editorForm));
  const payload = { ...edit, ...fields };
  if (edit.create && localClaude) payload.recipient = byId("recipient").value;
  showFeedback("");
  saveState(true);
  try {
    const record = await getJson("/api/questions/" + edit.id, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    rememberRecord(record);
    editor.close();
    jump(record.id);
    announce("Saved " + displayId(record.id) + ".");
  } catch (error) {
    showFeedback(error.message, !!error.conflict && !edit.create);
  } finally {
    saveState(false);
  }
}

function nextOpenQuestion(saved) {
  return stackInventory(records.values()).visible.filter(item =>
    item.id !== saved.id && item.status === "open" && item.kind !== "thread").sort(stackCompare)[0] ?? null;
}

function resizeAnswerInput(input) {
  input.style.height = "auto";
  input.style.height = Math.max(input.scrollHeight, 54) + "px";
}

function beginAnswerEdit(input) {
  if (!input.readOnly) return;
  const record = records.get(input.dataset.question);
  if (!record) return;
  input.value = record.answer || record.recommendation || "";
  input.readOnly = false;
  input.classList.add("editing");
  input.classList.remove("save-error");
  input.setAttribute("aria-label", "Answer. Edit text; changes save automatically when you leave this field.");
  const status = input.closest(".answer")?.querySelector(".answer-save-status");
  if (status) delete status.dataset.error;
  if (status) status.textContent = "Editing · saves automatically when you leave";
  resizeAnswerInput(input);
  input.focus();
}

async function saveAnswerEdit(input) {
  if (input.readOnly || input.dataset.saving === "true") return;
  const id = input.dataset.question;
  const current = records.get(id);
  const status = input.closest(".answer")?.querySelector(".answer-save-status");
  if (!current) return;
  const answer = input.value.trim();
  if (!answer) {
    input.value = current.answer || current.recommendation || "";
    input.readOnly = true;
    input.classList.remove("editing");
    input.setAttribute("aria-label", current.answer ? "Answer. Click to edit." : "Answer. Click to add.");
    resizeAnswerInput(input);
    if (status) status.textContent = current.answer ? "Existing answer kept" : current.recommendation ? "Recommendation restored" : "Blank answer not saved";
    return;
  }

  const statusBeforeSave = current.status;
  if ((current.recommendation && !current.answer && answer === current.recommendation && !input.dataset.accept) || (statusBeforeSave === "answered" && answer === (current.answer ?? ""))) {
    input.readOnly = true;
    input.classList.remove("editing");
    input.setAttribute("aria-label", "Answer. Click to edit.");
    if (status) status.textContent = "No changes to save";
    return;
  }

  input.dataset.saving = "true";
  input.readOnly = true;
  input.disabled = true;
  if (status) status.textContent = "Saving answer…";
  try {
    const saved = await getJson("/api/questions/" + id, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ revision: current.revision ?? 0, requestId: crypto.randomUUID(),
        status: "answered", answer })
    });
    rememberRecord(saved);
    if (focusId !== saved.id) return;
    if (statusBeforeSave !== "answered") {
      const next = nextOpenQuestion(saved);
      jump(next?.id ?? saved.id);
      const notice = document.createElement("p");
      notice.setAttribute("role", "status");
      notice.textContent = "Answer saved for " + displayId(saved.id) + ". " + (next ? "Next up: " + next.title : "All open questions are answered.");
      questionView.prepend(notice);
      return;
    }
    input.disabled = false;
    input.readOnly = true;
    input.classList.remove("editing");
    input.setAttribute("aria-label", "Answer. Click to edit.");
    input.value = saved.answer ?? "";
    resizeAnswerInput(input);
    renderStack();
    announce("Answer saved for " + displayId(saved.id) + ".");
    if (status) {
      status.textContent = "Saved automatically";
      delete status.dataset.error;
    }
  } catch (error) {
    input.disabled = false;
    input.readOnly = false;
    input.classList.add("save-error");
    if (status) {
      status.textContent = error.message + " Your text is still here; leave the field again to retry.";
      status.dataset.error = "true";
    }
  } finally {
    delete input.dataset.saving;
  }
}

questionView.addEventListener("click", (event) => {
  const continueChat = event.target.closest("button[data-continue-chat]");
  if (continueChat) {
    const record = records.get(continueChat.dataset.continueChat);
    if (record) {
      activateThread(record);
      jump("HOME");
    }
    return;
  }
  const input = event.target.closest("textarea[data-answer-input]");
  if (input?.readOnly) beginAnswerEdit(input);
});

questionView.addEventListener("keydown", (event) => {
  const input = event.target.closest("textarea[data-answer-input]");
  if (!input) return;
  if (input.readOnly && (event.key === "Enter" || event.key === " ")) {
    event.preventDefault();
    beginAnswerEdit(input);
  } else if (!input.readOnly && (event.ctrlKey || event.metaKey) && event.key === "Enter") {
    event.preventDefault();
    input.blur();
  }
});

questionView.addEventListener("focusout", (event) => {
  const input = event.target.closest("textarea[data-answer-input]");
  if (input && !input.readOnly) saveAnswerEdit(input);
});

function selectQuestionTab(tab) {
  const tabs = [...questionView.querySelectorAll('[role="tab"]')];
  for (const item of tabs) {
    const selected = item === tab && item.getAttribute("aria-selected") !== "true";
    item.setAttribute("aria-selected", String(selected));
    item.tabIndex = selected ? 0 : -1;
    const label = item.dataset.tab === "relationships" ? "Relationships"
      : item.dataset.tab === "context" ? "Context" : "Deep context";
    item.innerHTML = item.dataset.tab === "relationships" ? label
      : '<span aria-hidden="true">' + (selected ? "−" : "+") + '</span> ' + label;
    byId(item.getAttribute("aria-controls")).hidden = !selected;
  }
}

async function handleCopy(button) {
  const url = new URL(questionUrl(focusId), location.origin).href;
  try {
    await navigator.clipboard.writeText(url);
    button.textContent = "Copied";
    setTimeout(() => { button.textContent = "Copy link"; }, 1800);
    announce("Question link copied.");
  } catch {
    window.prompt("Copy this question link", url);
  }
}

questionView.addEventListener("click", (event) => {
  const tab = event.target.closest('button[role="tab"]');
  if (tab) {
    selectQuestionTab(tab);
    return;
  }
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  const { action } = button.dataset;
  if (action === "relations") {
    const open = button.getAttribute("aria-expanded") === "false";
    const extras = questionView.querySelectorAll("[data-extra-relation]");
    for (const item of extras) item.hidden = !open;
    button.textContent = open ? "Show fewer" : "Show all " + (extras.length + 3);
    button.setAttribute("aria-expanded", open);
  }
  if (action === "copy") handleCopy(button);
});

questionView.addEventListener("keydown", (event) => {
  const tab = event.target.closest('button[role="tab"]');
  if (!tab) return;
  const tabs = [...questionView.querySelectorAll('[role="tab"]')];
  const index = tabs.indexOf(tab);
  let next = index;
  if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
  else if (event.key === "ArrowLeft") next = (index - 1 + tabs.length) % tabs.length;
  else if (event.key === "Home") next = 0;
  else if (event.key === "End") next = tabs.length - 1;
  else return;
  event.preventDefault();
  selectQuestionTab(tabs[next]);
  tabs[next].focus();
});

document.addEventListener("click", (event) => {
  closeSearchIfOutside(event);
  const link = event.target.closest("a[data-question]");
  if (!link || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  jump(link.dataset.question);
});

window.addEventListener("popstate", () => {
  if (records.size) jump(fromUrl() ?? "HOME", true, false);
});

byId("capture-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (typeof voiceDictating==="function" && voiceDictating()) {
    // Saving opens the new thread, which would cancel a reply card's recording too.
    voiceRefuse(mainVoice,voiceDictating(mainVoice) ? "Finish or cancel dictation before starting a thread." : "Finish or cancel the reply dictation before starting a thread.");
    return;
  }
  const input = byId("chat-input");
  const submit = byId("capture-submit");
  const message = input.value.trim();
  if (draftImages.length || imagePreparing) { imageStatus("Send the photos to Claude or remove them before saving a text-only thread."); return; }
  if (!message || submit.disabled) return;
  submit.disabled = true;
  byId("capture-status").textContent = "Saving your thread…";
  const id = "Q-" + crypto.randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase();
  const prompt = (message.split(/\r?\n/).find(line => line.trim()) || message).trim().slice(0, 360);
  try {
    const record = await getJson("/api/questions/" + id, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ create: true, revision: 0, requestId: crypto.randomUUID(), kind: "thread",
        status: "open", prompt, answer: "", context: localClaude ? message.slice(0,4000).replace(/[\uD800-\uDBFF]$/u,"") : message, deep: "", parent: null,
        ...(localClaude && message.length > 4000 ? {messages:[{role:"user",content:message}]} : {}) })
    });
    rememberRecord(record);
    input.value = "";
    persistDraft();
    byId("capture-status").textContent = "Saved to your stack.";
    renderStack();
    jump(record.id);
  } catch (error) {
    byId("capture-status").textContent = error.message + " Your message is still here.";
    input.focus();
  } finally {
    submit.disabled = false;
  }
});

document.addEventListener("click", (event) => {
  const stackLink = event.target.closest('a[href="#stack-disclosure"]');
  if (!stackLink) return;
  event.preventDefault();
  stackDisclosure.open = true;
  history.replaceState(null, "", location.pathname + location.search + "#stack-disclosure");
  stackDisclosure.scrollIntoView({ block: "start", behavior: "smooth" });
});

// The panel's summary is hidden, so closing needs its own paths: ✕, Esc, or a click outside.
function closeStackPanel() {
  if (!stackDisclosure.open) return;
  stackDisclosure.open = false;
  if (location.hash === "#stack-disclosure") history.replaceState(null, "", location.pathname + location.search);
}
byId("stack-close").addEventListener("click", closeStackPanel);
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || !stackDisclosure.open || editor.open || !searchResults.hidden) return;
  if (document.querySelector("dialog[open]")) return;
  closeStackPanel();
}, { capture: true });
document.addEventListener("click", (event) => {
  if (!stackDisclosure.open || !event.isTrusted) return;
  if (stackDisclosure.contains(event.target) || event.target.closest('a[href="#stack-disclosure"], dialog')) return;
  if (!event.target.isConnected) return;
  closeStackPanel();
});

byId("home-link").addEventListener("click", (event) => {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  jump("HOME");
});

search.addEventListener("input", renderSearch);
search.addEventListener("focus", renderSearch);
search.addEventListener("keydown", (event) => {
  if (event.key === "ArrowDown" && !searchResults.hidden) {
    event.preventDefault();
    searchResults.querySelector("a")?.focus();
  }
});
byId("search-wrap").addEventListener("focusout", (event) => {
  if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) searchResults.hidden = true;
});
byId("search-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const match = searchMatches()[0];
  if (match) jump(match.id);
});
document.addEventListener("keydown", (event) => {
  if (editor.open) return;
  if (event.key === "/" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.target.closest("input, textarea, select, [contenteditable]")) {
    event.preventDefault();
    search.focus();
  }
  if (event.key === "Escape" && !searchResults.hidden) {
    search.focus();
    searchResults.hidden = true;
  }
});

byId("status-filters").addEventListener("click", (event) => {
  const button = event.target.closest("[data-filter]");
  if (!button) return;
  filter = button.dataset.filter;
  listLimit = itemsPerPage;
  renderStack();
  announce(byId("stack-count").textContent);
});
byId("stack-scores").addEventListener("change",renderStack);
byId("stack-order").addEventListener("change",()=>{
  listLimit=itemsPerPage;
  filter="all";
  renderStack();
});
byId("load-more").addEventListener("click", () => {
  const firstNew = listLimit;
  listLimit += itemsPerPage;
  renderStack();
  byId("stack-list").querySelectorAll("a")[firstNew]?.focus();
});
byId("add-followup").addEventListener("click", () => {
  if (focusId && records.has(focusId)) openEditor(null, focusId);
});
byId("close-editor").addEventListener("click", () => editor.close());
editor.addEventListener("cancel", (event) => {
  if (saving) event.preventDefault();
});
editorForm.addEventListener("submit", saveEditor);
byId("reload-record").addEventListener("click", async () => {
  saveState(true);
  try {
    await refresh();
    renderStack();
    renderQuestion();
    saveState(false);
    openEditor(records.get(edit.id));
  } catch (error) {
    showFeedback(error.message, true);
  } finally {
    saveState(false);
  }
});

async function start() {
  try {
    await refresh();
    if (localClaude) {
      const {rows,jobs}=await getJson("/api/local-drafts");
      for (const row of rows) drafts.set(row.thread,row.draft);
      // A page reload may interrupt an ordinary fetch for a long escaped draft.
      for (const [thread,draft] of pendingDraftWrites) persistDraft(thread,draft);
      for (const job of jobs) receipts.set(job.thread,job);
      for (const [thread,receipt] of failedReplyReceipts) if (!receipts.has(thread)) receipts.set(thread,receipt);
      if (!activeThreadId && rows[0]?.thread && records.has(rows[0].thread)) activeThreadId=rows[0].thread;
      byId("chat-input").value=drafts.get(activeThreadId || "") || "";
      byId("quit-local").hidden=false;
    }
    byId("idea-note").hidden = !localClaude;
    byId("stack-question").hidden = !localClaude;
    byId("chat-image-controls").hidden = !localClaude;
    byId("recipient").hidden = !localClaude;
    document.querySelector('label[for="recipient"]').hidden = !localClaude;
    const id = fromUrl() || "HOME";
    jump(id, false, false);
    if (id === "HOME" && activeThreadId && records.has(activeThreadId)) activateThread(records.get(activeThreadId));
    search.disabled = false;
    byId("add-followup").disabled = false;
    if (simulationEnabled) byId("simulate-turn").disabled = false;
  } catch (error) {
    questionView.innerHTML = '<div class="load-note"><p>' + escape(error.message) + '</p>'
      + '<button type="button" class="button subtle" id="retry">Reload stack</button></div>';
    byId("retry").addEventListener("click", start, { once: true });
  }
}

const lab = byId("live-lab");
const labRun = byId("lab-run");
const labStatus = byId("lab-status");
const labResult = byId("lab-result");
let labPending = false;
let labRefresh = false;
const labLabels = {idle:"Ready",queued:"Queued",running:"Claude is working",complete:"Check passed",failed:"Check failed",interrupted:"Run interrupted; not replayed"};
async function refreshLab() {
  if (labRefresh) return;
  labRefresh = true;
  try {
    const state = await getJson("/api/live-lab");
    let result;
    try { result = JSON.parse(state.result); } catch { result = null; }
    const status = (state.online ? "Worker online" : "Worker offline") + " · " + (labLabels[state.status] ?? "Unknown");
    if (labStatus.textContent !== status) labStatus.textContent = status;
    const output = result?.model ? result.model + "\n" + result.text : "";
    if (labResult.dataset.source !== output) {
      labResult.dataset.source = output;
      labResult.innerHTML = output ? '<strong class="lab-model">' + escape(result.model) + '</strong><div class="md">' + renderMarkdown(result.text) + '</div>' : "";
    }
    labResult.hidden = !output;
    labRun.disabled = labPending || !state.online || ["queued","running"].includes(state.status);
  } catch (error) {
    labStatus.textContent = error.message;
    labRun.disabled = true;
  } finally {
    labRefresh = false;
  }
}
labRun.addEventListener("click", async () => {
  if (labPending || labRun.disabled) return;
  labPending = true;
  labRun.disabled = true;
  try {
    await getJson("/api/live-lab", {method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({action:"queue"})});
  } catch (error) {
    labStatus.textContent = error.message;
  } finally {
    labPending = false;
    await refreshLab();
  }
});
const claudeAsk = byId("ask-claude");
const claudeStatus = byId("claude-status");
const claudeOutput = byId("claude-output");
const claudeMessages = byId("claude-messages");
const chatNew = byId("chat-new");
let claudeSubmitting = false;
let claudeRefreshing = false;
let claudePollTimer = null;
let claudePollDelay = 5000;
let lastWorkerState = "";
let claudeRequested = false;
let claudeError = "";
const turnPassKey = "gizmon-turn-relationships-v2";
const pendingTurnKey = "gizmon-pending-chat-turn-v1";
const completedTurnKey = "gizmon-last-live-reply-v1";
const activeChatKey = "gizmon-active-chat-thread-v1";
let activeThreadId = readTabState(activeChatKey, null);
let activeMessages = [];
const liveRequest = (options = {}) => {
  const job = localClaude && !options.method && pendingTurn?.id;
  return getJson("/api/live-lab" + (job ? "?job="+encodeURIComponent(job) : ""), {...options, signal:options.signal ?? AbortSignal.timeout(10000)});
};
const turnErrors = {timeout:"Claude timed out. Your draft is still here.", provider_auth:"Claude sign-in failed.", provider_busy:"Claude is busy. Retry when ready.", provider_usage_limit:"Claude usage limit reached. Your draft is still here.", provider_error:"Claude did not reply. Your draft is still here.", context_full:"Claude context is full. Start a new chat; your message is still here.", worker_error:"The worker could not complete this request."};
const simulationEnabled = new URLSearchParams(location.search).get("simulate") === "1";
const simulationTurns = [
  {prompt:"What is the minimum living-object contract for persistent identity and relationships?",
   reply:"Start with a stable object ID, typed relationships, and versioned changes. Keep its presentation independent."},
  {prompt:"Could the first laboratory experiment prove restart recovery and the return trail?",
   reply:"After restart, reopen the same object and check that its links, revision and deferred status survived."}
];
let simulationIndex = 0;
function readTabState(key, fallback) {
  try { return JSON.parse(sessionStorage.getItem(key)) ?? fallback; } catch { return fallback; }
}
function writeTabState(key,value) {
  try { if (value === null) sessionStorage.removeItem(key); else sessionStorage.setItem(key,JSON.stringify(value)); } catch { /* Storage can be unavailable. In-memory state remains usable. */ }
}
// With earlier turns on screen, the chat title sits between the newest turn and those turns.
const chatDivider = document.createElement("li");
chatDivider.className = "chat-divider";
const chatDividerTitle = document.createElement("h3");
chatDivider.append(chatDividerTitle);
// Progress and errors sit directly under the message they belong to.
const chatStatus = document.createElement("li");
chatStatus.className = "chat-status";
// Claude's real steps for the running turn: one current line, or the recent list when opened.
const activityFeed = document.createElement("div");
activityFeed.className = "chat-activity";
activityFeed.hidden = true;
activityFeed.setAttribute("aria-live","off"); // The transcript is live; steps must not be read out one by one.
const activityToggle = document.createElement("button");
activityToggle.type = "button";
activityToggle.setAttribute("aria-label","Recent steps");
activityToggle.setAttribute("aria-expanded","false");
activityToggle.setAttribute("aria-controls","chat-activity-list");
const activityLine = document.createElement("span");
const activityList = document.createElement("ol");
activityList.id = "chat-activity-list";
activityFeed.append(activityToggle,activityLine,activityList);
let activityTurn = null, activitySteps = [];
function paintActivity() {
  const open = activityToggle.getAttribute("aria-expanded") === "true";
  const line = open ? "Recent steps" : activitySteps.at(-1) ?? "";
  if (activityLine.textContent !== line) activityLine.textContent = line;
  activityList.hidden = !open;
  activityList.replaceChildren(...activitySteps.toReversed().map(step=>{
    const item = document.createElement("li");
    item.textContent = step;
    return item;
  }));
}
function showActivity(turnId,steps) {
  activityFeed.hidden = !steps?.length;
  if (activityFeed.hidden) return;
  if (turnId === activityTurn && steps.join("\n") === activitySteps.join("\n")) return;
  if (turnId !== activityTurn) activityToggle.setAttribute("aria-expanded","false");
  activityTurn = turnId;
  activitySteps = steps;
  paintActivity();
}
activityToggle.addEventListener("click",()=>{
  activityToggle.setAttribute("aria-expanded",activityToggle.getAttribute("aria-expanded") !== "true");
  paintActivity();
});
// Newest turn first: each user message starts a turn; the turn's replies stay beneath it.
// Returns message indices, with null where the title divides the newest turn from earlier ones.
function chatTimeline(messages) {
  const turns = [];
  messages.forEach((message, index) => {
    if (!index || message.role === "user") turns.push([]);
    turns.at(-1).push(index);
  });
  turns.reverse();
  if (turns.length > 1) turns.splice(1, 0, [null]); // title between latest and earlier turns
  return turns.flat();
}
let lastRenderedMessages = null;
let lastStatusInline = false;
let replyCards = new Map();
function screenshotControl(label, text, action) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "button subtle";
  button.textContent = text;
  button.setAttribute("aria-label",label);
  button.addEventListener("click",action);
  return button;
}

function openScreenshotViewer(thumbnail) {
  const shots = [...claudeMessages.querySelectorAll(".chat-screenshot")]
    .map(button=>button.firstElementChild);
  let index = shots.indexOf(thumbnail.firstElementChild);
  if (index < 0) return;
  const dialog = document.createElement("dialog");
  dialog.className = "chat-screenshot-viewer";
  dialog.setAttribute("aria-label","Screenshot viewer");
  const bar = document.createElement("div");
  const count = document.createElement("span");
  count.setAttribute("aria-live","polite");
  const image = document.createElement("img");
  const show = step=>{
    index = (index+step+shots.length)%shots.length;
    image.src = shots[index].src;
    image.alt = shots[index].alt;
    count.textContent = (index+1)+" / "+shots.length;
  };
  const prev = screenshotControl("Previous screenshot","‹",()=>show(-1));
  const next = screenshotControl("Next screenshot","›",()=>show(1));
  if (shots.length < 2) prev.hidden = next.hidden = true;
  const close = screenshotControl("Close screenshot viewer","Close",()=>dialog.close());
  close.autofocus = true;
  bar.append(prev,count,next,close);
  dialog.append(bar,image);
  dialog.addEventListener("click",event=>{if(event.target===dialog) dialog.close();});
  dialog.addEventListener("keydown",event=>{
    if (shots.length<2 || !["ArrowLeft","ArrowRight"].includes(event.key)) return;
    event.preventDefault();
    show(event.key==="ArrowRight"?1:-1);
  });
  dialog.addEventListener("close",()=>{dialog.remove(); thumbnail.focus();},{once:true});
  document.body.append(dialog);
  show(0);
  dialog.showModal();
}

function renderChatMessages(messages = activeMessages) {
  claudeOutput.hidden = !(messages.length || claudeError || claudeRequested);
  chatNew.hidden = !activeThreadId;
  // A status needs a known thread and an actual rendered user message.
  const statusInline = statusThreadId !== null && statusThreadId === activeThreadId
    && statusMessageIndex >= 0 && statusMessageIndex === messages.findLastIndex(message=>message.role === "user");
  if (messages === lastRenderedMessages && statusInline === lastStatusInline) return;
  lastStatusInline = statusInline;
  const priorCount = lastRenderedMessages?.length ?? 0;
  claudeMessages.replaceChildren();
  // Another chat's status, or one with no message yet, stays above the transcript.
  if (statusInline) chatStatus.append(claudeStatus,activityFeed);
  else claudeMessages.before(claudeStatus);
  const nextCards = new Map();
  // DOM, keyboard and visual order agree. Original indices still bind answers to their source.
  for (const index of chatTimeline(messages)) {
    if (index === null) { claudeMessages.append(chatDivider); continue; }
    const message = messages[index];
    const item = document.createElement("li");
    item.className = "chat-message " + message.role;
    const speaker = document.createElement("strong");
    speaker.textContent = message.role === "assistant" ? "Gizmon" : "You";
    const content = document.createElement(message.role === "assistant" ? "div" : "p");
    if (message.role === "assistant") { content.className = "md"; content.innerHTML = renderMarkdown(message.content); }
    else content.textContent = message.content;
    item.append(speaker, content);
    const imageNote = imageCountLabel(message);
    if (imageNote) {
      const note = document.createElement("small"); note.className = "sent-image-note";
      note.textContent = imageNote; item.append(note);
    }
    if (localClaude && message.role === "user" && /[?？]/.test(message.content)) {
      const parent = activeThreadId;
      const response = messages[index+1];
      item.append(questionButton("Add question to Stack",()=>{
        openEditor(null,parent || "");
        byId("recipient").value = "claude";
        byId("prompt").value = message.content.slice(0,360);
        showPromptMatches();
        if (message.content.length > 360) byId("context").value = message.content;
        if (response?.role === "assistant") {
          byId("answer").value = response.content;
          byId("editor-status").value = "answered";
        }
      }));
    }
    if (localClaude && message.role === "assistant") {
      if (typeof message.screenshot==="string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(message.screenshot)) {
        const image=document.createElement("img");
        image.alt="Screenshot from this turn";
        image.loading="lazy";
        const thumbnail=screenshotControl("Open screenshot","",()=>openScreenshotViewer(thumbnail));
        thumbnail.className="chat-screenshot";
        thumbnail.append(image);
        image.addEventListener("error",()=>{
          const note=document.createElement("small");
          note.textContent="Screenshot no longer available in this Gizmon session.";
          thumbnail.replaceWith(note);
        },{once:true});
        image.src="/api/live-lab/screenshot?id="+encodeURIComponent(message.screenshot);
        item.append(thumbnail);
      } else if (message.screenshotMissing || message.screenshotPending) {
        const note=document.createElement("small");
        note.textContent=message.screenshotPending ? "Capturing screenshot..." : "No screenshot was attached to this reply.";
        item.append(note);
      }
      // Questions for the user sit above the reply, matching newest-first reading.
      const asks = document.createDocumentFragment();
      for (const [n,q] of (message.questions ?? []).entries()) {
        const key = JSON.stringify([activeThreadId,index,n,q.prompt]);
        const card = replyCards.get(key) ?? {};
        nextCards.set(key,card);
        appendUserQuestion(asks,q,activeThreadId,card);
      }
      content.before(asks);
    }
    claudeMessages.append(item);
    if (statusInline && claudeMessages.children.length === 1) claudeMessages.append(chatStatus);
  }
  replyCards = nextCards;
  if (typeof keepVoiceTarget==="function") keepVoiceTarget();
  if (draftImages.length) renderImageDraft();
  lastRenderedMessages = messages;
  if (messages.length > priorCount) claudeMessages.firstElementChild?.scrollIntoView({block:"nearest",behavior:"instant"});
}
function shortChatTitle(text) {
  let s = String(text ?? "").replace(/\s+/g, " ").trim();
  s = s.replace(/^(so|ok(ay)?|hey|hi|well|alright|now)[,\s]+/i, "");
  s = s.split(/(?<=[.?!])\s|\s(?:—|-|\.\.\.)\s|[,;:]\s/)[0].replace(/[.,;:!\s]+$/, "");
  const words = s.split(" ");
  if (words.length > 8) s = words.slice(0, 8).join(" ") + "…";
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : "";
}
function setChatTitle(text, full = text) {
  const title = byId("chat-title");
  text = shortChatTitle(text);
  title.textContent = text;
  title.title = full;
  chatDividerTitle.textContent = text;
  chatDividerTitle.title = full;
  title.dataset.length = text.length > 140 ? "long" : text.length > 60 ? "medium" : "short";
}
const drafts = new Map(), receipts = new Map(), draftEdits = new Map();
const failedReplyKey="gizmon-unsaved-local-receipts-v1";
const storedFailedReplies=readTabState(failedReplyKey,[]);
const failedReplyReceipts=new Map(Array.isArray(storedFailedReplies) ? storedFailedReplies.filter(entry=>Array.isArray(entry) && typeof entry[0]==="string" && entry[1]?.thread===entry[0]) : []);
const unsavedReplies=new Set(failedReplyReceipts.keys());
const pendingDraftKey = "gizmon-local-pending-drafts-v1";
const restoredDraftWrites=readTabState(pendingDraftKey,[]);
const pendingDraftWrites=new Map(Array.isArray(restoredDraftWrites) ? restoredDraftWrites.filter(entry=>Array.isArray(entry) && typeof entry[0]==="string" && typeof entry[1]==="string") : []);
let savingDraft = Promise.resolve();
function persistDraft(thread=activeThreadId || "",draft=byId("chat-input").value) {
  if (!localClaude) return;
  drafts.set(thread,draft);
  pendingDraftWrites.set(thread,draft);
  writeTabState(pendingDraftKey,[...pendingDraftWrites]);
  const body=JSON.stringify({thread,draft});
  const keepalive=new TextEncoder().encode(body).byteLength<=64*1024;
  savingDraft=savingDraft.then(async()=>{
    if (drafts.get(thread)!==draft) return;
    await getJson("/api/local-drafts",{method:"POST",keepalive,headers:{"Content-Type":"application/json"},body});
    if (pendingDraftWrites.get(thread)===draft) {
      pendingDraftWrites.delete(thread);
      writeTabState(pendingDraftKey,[...pendingDraftWrites]);
    }
  }).catch(()=>{byId("capture-status").textContent="Draft could not be saved locally; this tab retains your draft.";});
}
byId("quit-local").addEventListener("click",async()=>{
  if (claudeAsk.closing) return;
  if (typeof cancelVoice==="function") cancelVoice(); // Release the mic before anything can wait or fail.
  claudeAsk.closing=true;
  claudeAsk.disabled=true;
  // Polling stops here, so nothing can confirm progress on a pending request.
  claudeStatus.className="";
  showActivity(null);
  claudeNotice="You quit Gizmon before this reply arrived. Nothing was resent.";
  showPendingNotice();
  byId("quit-local").disabled=true;
  clearTimeout(claudePollTimer);
  persistDraft();
  await savingDraft;
  const status=byId("claude-connect");
  status.hidden=false;
  status.textContent="Closing local workers…";
  try {
    const {settled}=await getJson("/api/local-quit",{method:"POST"});
    status.textContent=settled ? "Gizmon closed. Local workers stopped." : "Worker cleanup unverified. Check before reopening Gizmon.";
  } catch { status.textContent="Cannot confirm shutdown. Check the local launcher."; }
});
function receiptCanRetry(record,receipt) {
  const messages=record?.messages ?? [];
  const last=messages.at(-1);
  return !!record && !!receipt && record.id===receipt.thread && Number.isSafeInteger(receipt.revision) && record.revision===receipt.revision && last?.role==="user" &&
    (receipt.sourceCount===undefined || receipt.sourceCount===messages.length) && (receipt.sourcePrompt===undefined || receipt.sourcePrompt===last.content) && !receipt.stale;
}
function renderUnsavedLocalReply() {
  const receipt=failedReplyReceipts.get(activeThreadId);
  const panel=byId("unsaved-local-reply"); panel.hidden=!receipt;
  if(!receipt)return;
  const stale=!receiptCanRetry(records.get(activeThreadId),receipt);
  byId("unsaved-local-note").textContent=stale ? "This reply belongs to an earlier transcript revision. Copy it for manual reconciliation; it will not be appended or resent." : "This received reply is not yet saved. Reopen the chat to retry saving without sending again, or copy it and start a new chat.";
  byId("unsaved-local-copy").value=receipt.copyText ?? "";
  const image=byId("unsaved-local-screenshot");
  image.hidden=!receipt.screenshot; if(receipt.screenshot)image.href="/api/live-lab/screenshot?id="+encodeURIComponent(receipt.screenshot);else image.removeAttribute("href");
}
function persistFailedReplyReceipts() {
  const entries=[...failedReplyReceipts];
  // The durable launcher receipt is authoritative if a large result cannot fit in tab storage.
  const saved=JSON.stringify(entries).length<=1024*1024 ? entries : entries.map(([thread,receipt])=>[thread,{...receipt,copyText:undefined}]);
  writeTabState(failedReplyKey,saved);
}
function retainUnsavedLocalReply(pending,result,stale) {
  const thread=pending.threadId;
  if(!thread)return;
  const receipt={id:pending.id,thread,revision:pending.revision,sourceCount:pending.messages?.length,sourcePrompt:pending.prompt,fromCard:pending.fromCard ? 1 : 0,stale,
    copyText:[result.text,...(result.questions ?? []).flatMap(q=>[q.prompt,q.recommendation])].join("\n\n"),...(result.screenshot ? {screenshot:result.screenshot} : {})};
  failedReplyReceipts.set(thread,receipt); unsavedReplies.add(thread);
  if(!stale)receipts.set(thread,receipt);else receipts.delete(thread);
  persistFailedReplyReceipts();
  if(activeThreadId===thread)renderUnsavedLocalReply();
}
function activateThread(record,creating=false) { if(record.id!==activeThreadId && typeof cancelVoiceContext==="function")cancelVoiceContext();
  if (!creating && record.id !== activeThreadId && (draftImages.length || imagePreparing || pendingImages)) clearImageDraft(true);
  activeThreadId = record.id;
  renderTurnReview(null);
  activeMessages = Array.isArray(record.messages) ? [...record.messages] : [];
  if (localClaude) {
    const input=byId("chat-input");
    if (!creating) input.value=drafts.get(record.id) || "";
    else {
      if (draftEdits.has("")) draftEdits.set(record.id,draftEdits.get(""));
      persistDraft("","");
    }
    persistDraft();
    const receipt=receipts.get(record.id);
    // Keep an in-flight receipt bound to its original revision, even if this record changed.
    if (!pendingTurn && receipt && receiptCanRetry(record,receipt)) {
      const last=activeMessages.at(-1);
      pendingTurn={id:receipt.id,threadId:receipt.thread,revision:receipt.revision,messages:activeMessages,prompt:last.content,imageCount:last.imageCount,fromCard:receipt.fromCard===1};
      claudeAsk.disabled=true;
      statusThreadId=record.id;
      statusMessageIndex=activeMessages.findLastIndex(message=>message.role==="user");
      receipts.delete(record.id);
    } else if (!pendingTurn && receipt && !failedReplyReceipts.get(record.id)?.copyText) {
      // Fetch a retained stale result only for copying, never reconstruct it from newer messages.
      pendingTurn={id:receipt.id,threadId:receipt.thread,revision:receipt.revision,messages:[],prompt:"",copyOnly:true};
      claudeAsk.disabled=true; receipts.delete(record.id);
    }
    renderUnsavedLocalReply();
  }
  writeTabState(activeChatKey, activeThreadId);
  writeTabState("gizmon-active-chat-messages-v1", activeMessages);
  claudeRequested = activeMessages.length > 0;
  renderChatMessages();
  showPendingNotice();
  setChatTitle(record.title || "Continue your thread", record.prompt || record.title);
  byId("capture-status").textContent = "Continuing “" + (record.title ? shortChatTitle(record.title) : "your thread") + "”.";
}
// Replaces the waiting text while polling cannot confirm progress; a later successful poll clears it.
let claudeNotice = "";
function showPendingNotice() {
  if (!claudeNotice || !(pendingTurn || claudeSubmitting) || activeMessages.at(-1)?.screenshotPending) return;
  // Another chat has no pending request, so it must not carry this one's notice.
  if ((pendingTurn ? pendingTurn.threadId : statusThreadId) !== activeThreadId) claudeStatus.textContent = claudeError;
  else if (!claudeError || claudeStatus.textContent !== claudeError) claudeStatus.textContent = claudeNotice;
}
async function saveThread(record, messages, create = false) {
  const id = create ? record.id : record.id;
  const change = create
    ? {create:true,revision:0,requestId:crypto.randomUUID(),kind:"thread",status:"open",prompt:record.prompt,answer:"",context:record.context || record.prompt,deep:"",parent:record.parent ?? null,messages}
    : {revision:record.revision ?? 0,messages};
  const saved = await getJson("/api/questions/" + id, {method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify(change)});
  rememberRecord(saved);
  renderStack();
  return saved;
}
function conversationPrompt(messages) {
  if (messages.length === 1) return messages[0].content.trim();
  return "Continue this conversation. Treat the messages below as the conversation so far and answer the final user message.\n\n"
    + messages.map((message,index) => (message.role === "assistant" ? "Gizmon" : "User") + ":\n" + message.content.trim()
      + (index < messages.length-1 && message.role === "user" && Number.isInteger(message.imageCount) && message.imageCount > 0 ? "\n[Earlier message included images; originals were not retained.]" : "")
      + (message.questions ?? []).map(q=>"\n"+q.prompt).join("")).join("\n\n");
}
function syncActiveMessages(messages) {
  activeMessages = messages;
  writeTabState("gizmon-active-chat-messages-v1", activeMessages);
  renderChatMessages();
}
async function storeConversation(messages,threadId=activeThreadId,expectedRevision) {
  if (!threadId) return;
  const record = records.get(threadId);
  if (!record && expectedRevision===undefined) return;
  if (expectedRevision!==undefined && record?.revision!==expectedRevision) throw Object.assign(Error("This conversation changed elsewhere."),{conflict:true});
  await saveThread(record,messages);
  if (activeThreadId === threadId) {
    activeMessages = messages;
    writeTabState("gizmon-active-chat-messages-v1",activeMessages);
  }
  renderStack();
}
let pendingTurn = readTabState(pendingTurnKey,null);
let statusThreadId = pendingTurn?.threadId ?? null; // chat the current status text is about
let statusMessageIndex = pendingTurn?.messages?.findLastIndex(message=>message.role === "user") ?? -1;
let lastLiveReply = readTabState(completedTurnKey,null);
if (!Array.isArray(activeMessages)) activeMessages = [];
activeMessages = readTabState("gizmon-active-chat-messages-v1", []);
function restorePendingDraft(input, threadId, pending) {
  if (!pending?.fromCard && pending?.threadId === threadId && pending?.prompt && !input.value) input.value = pending.prompt;
}
function recoverPendingDraft(input,pending) {
  if (!localClaude) {
    restorePendingDraft(input,activeThreadId,pending);
    return;
  }
  if (!pending?.threadId || pending.fromCard || !pending.prompt) return;
  const thread=pending.threadId;
  // Only edits in the originating thread can supersede its sent text.
  if (draftEdits.has(thread) && draftEdits.get(thread)!==pending.draftEdit) return;
  if (thread===activeThreadId) {
    restorePendingDraft(input,thread,pending);
    persistDraft();
  } else if (!drafts.get(thread)) persistDraft(thread,pending.prompt);
}
restorePendingDraft(byId("chat-input"),activeThreadId,pendingTurn);
let chatDraftRevision = 0;
byId("chat-input").addEventListener("input",()=>{chatDraftRevision++;draftEdits.set(activeThreadId || "",crypto.randomUUID());persistDraft();});
// Browser-only photo drafts, scoped to the active chat. Original image bytes
// are never written to sessionStorage, SQLite, the Stack or console logs.
const imageTypes = new Set(["image/png","image/jpeg","image/webp"]);
const imageLimit = 5 * 1024 * 1024, imageTotalLimit = 10 * 1024 * 1024;
let draftImages = [], imagePreparing = false, imageGeneration = 0, pendingImages = null;
const imagePicker = byId("chat-image-picker"), imageInput = byId("chat-image-input");
const imageList = byId("chat-image-list");
function imageStatus(text) { byId("chat-image-status").textContent = text; }
function renderImageDraft() {
  // Never promote a removed card's photos to the composer.
  draftImages = draftImages.filter(image=>!image.card || image.card.list.isConnected);
  for (const list of document.querySelectorAll("#chat-image-list,.reply-image-list")) { list.replaceChildren(); list.hidden = true; }
  imagePicker.disabled = imagePreparing;
  for (const [i,image] of draftImages.entries()) {
    const item = document.createElement("li"), info = document.createElement("span");
    info.textContent = "Image " + (i+1) + " · " + Math.max(1,Math.round(image.bytes/1024)) + " KB";
    if (image.preview) item.append(image.preview);
    const remove = document.createElement("button");
    remove.type = "button"; remove.className = "button quiet"; remove.textContent = "×";
    remove.setAttribute("aria-label","Remove image " + (i+1));
    remove.addEventListener("click",()=>{
      draftImages = draftImages.filter(value=>value!==image);
      chatDraftRevision++;
      const card = image.card;
      renderImageDraft();
      if (card) card.note.textContent = "Image removed.";
      else imageStatus("Image removed.");
    });
    const list = image.card?.list ?? imageList;
    item.append(info,remove); list.append(item); list.hidden = false;
  }
}
function clearImageDraft(changed = false) {
  imageGeneration++; imagePreparing = false; draftImages = []; pendingImages = null;
  if (changed) chatDraftRevision++;
  imageInput.value = ""; renderImageDraft();
  imageStatus(changed ? "New chat. Attach any photos again." : "Paste or choose photos. Images go to Claude, not the Stack.");
}
async function prepareImages(files, card = null) {
  if (!localClaude || !files.length) return;
  // Only the composer that owns the photo reports on it.
  const report = text => { if (card) card.note.textContent = text; else imageStatus(text); };
  if (imagePreparing) { report("Wait for the current photos to finish loading."); return; }
  const generation = imageGeneration;
  imagePreparing = true; renderImageDraft();
  if (card) card.preparing = true;
  report("Preparing photos…");
  let warning = "";
  try {
    for (const file of files) {
      if (generation !== imageGeneration) return;
      const own = draftImages.filter(image=>(image.card ?? null) === card);
      if (own.length >= 3) { warning = "Maximum three images per message."; break; }
      if (!imageTypes.has(file.type)) { warning = "Choose PNG, JPEG or WebP."; continue; }
      if (!file.size || file.size > imageLimit || file.size + own.reduce((n,x)=>n+x.bytes,0) > imageTotalLimit) {
        warning = "Images must be up to 5 MB each and 10 MB total."; continue;
      }
      if (file.size + draftImages.reduce((n,x)=>n+x.bytes,0) > 4 * imageTotalLimit) { warning = "Draft photos total 40 MB. Send or remove photos before adding more."; break; }
      let preview;
      try {
        // Canvas previews need no data/blob URL or CSP exception.
        if (typeof createImageBitmap === "function") {
          const bitmap = await createImageBitmap(file);
          try {
            const canvas = document.createElement("canvas");
            const scale = Math.min(1,120/Math.max(bitmap.width,bitmap.height));
            canvas.width = Math.max(1,Math.round(bitmap.width*scale));
            canvas.height = Math.max(1,Math.round(bitmap.height*scale));
            canvas.getContext("2d").drawImage(bitmap,0,0,canvas.width,canvas.height);
            canvas.setAttribute("aria-label","Photo preview"); preview = canvas;
          } finally { bitmap.close(); }
        }
        const raw = await new Promise((resolve,reject)=>{
          const reader = new FileReader();
          reader.onload = ()=>resolve(String(reader.result).split(",",2)[1]);
          reader.onerror = ()=>reject(Error("Could not read image."));
          reader.readAsDataURL(file);
        });
        if (generation !== imageGeneration) return;
        if (card && !card.list.isConnected) return;
        draftImages.push({mediaType:file.type,data:raw,bytes:file.size,preview,card});
        chatDraftRevision++;
      } catch { warning = "Could not read this image. Choose another photo."; }
    }
  } finally {
    if (card) card.preparing = false;
    if (generation === imageGeneration) {
      imagePreparing = false; imageInput.value = ""; renderImageDraft();
      const count = draftImages.filter(image=>(image.card ?? null) === card).length;
      report(warning || (count + " image" + (count===1?"":"s") + " ready to send. Original photos are not saved in the Stack."));
    }
  }
}
// One hidden file input serves the main composer (null) and every reply card.
let imagePickerCard = null;
function pickImages(card = null) { imagePickerCard = card; imageInput.click(); }
imagePicker.addEventListener("click",()=>pickImages());
imageInput.addEventListener("change",()=>void prepareImages([...imageInput.files],imagePickerCard));
function pasteImages(event, card = null) {
  if (!localClaude) return;
  const files = [...(event.clipboardData?.items ?? [])].filter(item=>item.kind==="file" && item.type.startsWith("image/")).map(item=>item.getAsFile()).filter(Boolean);
  if (!files.length) return;
  if (!event.clipboardData.getData("text/plain")) event.preventDefault();
  void prepareImages(files,card);
}
byId("chat-input").addEventListener("paste",event=>pasteImages(event));
function restoreTurnImages(pending) {
  if (!pending?.imageCount) return "";
  const sameDraft = pending.threadId === activeThreadId && pending.draftRevision === chatDraftRevision && !imagePreparing;
  const images = pendingImages?.id === pending.id && sameDraft ? pendingImages.images : [];
  pendingImages = null;
  if (images.length === pending.imageCount && images.every(image=>!image.card || image.card.list.isConnected)) {
    draftImages.push(...images); renderImageDraft();
    imageStatus("Photos restored. Press Send when ready.");
    return "";
  }
  if (pending.threadId === activeThreadId) imageStatus("Reattach the previous photos before retrying.");
  return " Reattach the previous photos if retrying.";
}
let passes = readTabState(turnPassKey,[]);
if (!Array.isArray(passes)) passes = [];
let displayedPass = null;
const review = byId("turn-review");
let reviewPaints = []; // Refresh the displayed Add/Remove buttons from the current records.
function renderTurnReview(pass) {
  displayedPass = pass?.id ?? null;
  reviewPaints = [];
  review.hidden = !pass;
  if (!pass) return;
  const list = byId("turn-review-links");
  list.replaceChildren();
  const visible = pass.suggestions.filter(s=>s.id !== activeThreadId && records.has(s.id) && !pass.dismissed.includes(s.id));
  byId("turn-review-note").textContent = pass.simulated ? "Example matches only. Your Stack is unchanged." : visible.length ? "Add or remove relationships for this thread." :
    (pass.suggestions.length ? "Suggestions dismissed. Your stack hasn’t changed." : "No strong matches for this turn.");
  for (const suggestion of visible) {
    const row = document.createElement("li");
    const link = document.createElement("a");
    link.href = questionUrl(suggestion.id);
    link.target = "_blank";
    link.rel = "noopener";
    link.textContent = suggestion.title;
    if (pass.simulated) {
      row.append(link);
      list.append(row);
      continue;
    }
    const threadFor = () => {
      const id = pass.threadId ?? activeThreadId;
      return id && records.has(id) ? id : null;
    };
    const add = document.createElement("button");
    add.type = "button";
    const paint = () => {
      const threadId = threadFor();
      const linked = !!records.get(threadId)?.related?.includes(suggestion.id);
      add.className = "stack-toggle " + (linked ? "is-linked" : "is-suggested");
      add.textContent = "";
      add.dataset.state = linked ? "linked" : "suggested";
      const label = (linked ? "Remove from stack: " : "Add to stack: ") + suggestion.title;
      add.setAttribute("aria-label",label);
      add.setAttribute("aria-pressed",String(linked));
      add.disabled = !threadId || threadId === suggestion.id;
      add.title = !threadId ? "Save this chat as a thread to keep relationships." : (linked ? "In stack — click to remove" : "Add to stack");
      return linked;
    };
    paint();
    reviewPaints.push(paint);
    add.addEventListener("click",async () => {
      const threadId = threadFor();
      const current = threadId && records.get(threadId);
      if (!current || add.getAttribute("aria-busy")) return;
      if (claudeSubmitting || pendingTurn) { byId("turn-review-note").textContent = "Change relationships after Claude replies."; return; }
      const linked = !!current.related?.includes(suggestion.id);
      add.setAttribute("aria-busy","true");
      try {
        await saveLinkChange(threadId,{revision:current.revision ?? 0,[linked ? "removeRelated" : "addRelated"]:suggestion.id});
        // Keep an explicit removal from being undone when this turn is replayed.
        passes = passes.map(item => item.id !== pass.id ? item : linked
          ? dismissTurnLink(item, suggestion.id)
          : {...item, dismissed:item.dismissed.filter(id => id !== suggestion.id)});
        writeTabState(turnPassKey, passes);
        // A conceptual match supplies context, never an answer.
        if (!linked) await fillAfterLink(threadId, pass, suggestion, {contextOnly:!!(suggestion.reason || suggestion.semantic)});
        renderStack();
        byId("turn-review-note").textContent = (linked ? "Removed “" : "Added “") + suggestion.title + (linked ? "” from" : "” to") + " this thread’s relationships.";
      } catch (error) {
        byId("turn-review-note").textContent = "Couldn’t " + (linked ? "remove" : "add") + " relationship: " + error.message;
      } finally {
        add.removeAttribute("aria-busy");
        paint();
      }
    });
    const detail = document.createElement("small");
    detail.textContent = suggestion.explicit ? "Referenced by ID" : suggestion.reason ||
      (suggestion.semantic ? "Related concepts · " : "Matched on ") + suggestion.evidence.join(", ");
    row.append(link,add,detail);
    list.append(row);
  }
}
function reviewCompletedTurn(turn) {
  if (!records.size || (turn.threadId && turn.threadId !== activeThreadId)) return;
  if (turn.simulated) {
    renderTurnReview({...turn,dismissed:[],suggestions:findTurnRelationships(turn,stackInventory(records.values()).visible)});
    return;
  }
  const updated = rememberTurnPass({...turn,related:records.get(activeThreadId)?.related,threadId:turn.threadId ?? activeThreadId},stackInventory(records.values()).visible,passes);
  if (updated!==passes) {
    passes=updated;
    writeTabState(turnPassKey,passes);
  }
  let pass=passes.find(p=>p.id===turn.id);
  if (pass && turn.threadId && pass.threadId!==turn.threadId) {
    pass={...pass,threadId:turn.threadId};
    passes=passes.map(p=>p.id===pass.id ? pass : p);
    writeTabState(turnPassKey,passes);
  }
  if (pass && displayedPass!==pass.id) renderTurnReview(pass);
  if (pass) linkPasses(pass);
}
// Links held back by an earlier Send go first, then this turn's.
async function linkPasses(pass) {
  for (const held of passes.filter(p=>p.linksWaiting && p.threadId===pass.threadId && p.id!==pass.id)) await autoLinkUseful(held);
  await autoLinkUseful(passes.find(p=>p.id===pass.id) ?? pass);
}
async function fillStackEntry(id, pass, evidence, {contextOnly = false} = {}) {
  const record = records.get(id);
  const turn = pass.reply ? pass : (lastLiveReply?.id === pass.id ? lastLiveReply : null);
  const fill = record && turn ? stackFill(record, turn, evidence) : {};
  // A related chat excerpt is not a decision or a direct answer.
  if (contextOnly || (record?.kind !== "thread" && localClaude)) delete fill.answer;
  if (!Object.keys(fill).length) return;
  if (id === (claudeSubmitting ? statusThreadId : pendingTurn?.threadId)) return; // That thread is being sent.
  try {
    await saveLinkChange(id,{revision:record.revision ?? 0,...fill});
  } catch (error) { console.debug("[Gizmon chat] stack fill failed", id, error.message); }
}
// Fill both sides of a new relationship: the suggested entry and the current thread.
// evidence is empty for the current thread (no match terms to slice the reply by).
async function fillAfterLink(threadId, pass, suggestion, options) {
  await fillStackEntry(suggestion.id, pass, suggestion.evidence ?? [], options);
  // A Send in flight is bound to this thread's revision; changing it now would leave the reply copy-only.
  if (claudeSubmitting || pendingTurn) return;
  await fillStackEntry(threadId, pass, [], options);
}
let autoLinking = false;
async function autoLinkUseful(pass) {
  const threadId = pass.threadId ?? activeThreadId;
  if (autoLinking || pass.autoLinked || !threadId) return;
  if (!records.get(threadId)) return;
  autoLinking = true;
  const added = [];
  let linksWaiting = false;
  try {
    for (const suggestion of pass.suggestions) {
      const current = records.get(threadId);
      const latest = passes.find(item=>item.id===pass.id);
      if (!latest) break;
      if (!suggestion.useful || suggestion.id === threadId || latest.dismissed.includes(suggestion.id)
        || current?.related?.includes(suggestion.id)) continue;
      // A Send in flight is bound to this thread's revision. Keep the remaining links for a later pass.
      if (claudeSubmitting || pendingTurn) { linksWaiting = true; break; }
      try {
        await saveLinkChange(threadId,{revision:current.revision ?? 0,addRelated:suggestion.id});
        // Auto-link backfills empty answer/context/deep fields. The manual +/- toggle leaves
        // the answer alone for matches with a reason or semantic flag. There is no aria-busy spinner in auto-link
        // (only the autoLinking guard), so field writes happen silently after the addRelated
        // request; any lag between the relationship appearing and fields populating is expected.
        await fillAfterLink(threadId, pass, suggestion);
        added.push(suggestion);
      } catch (error) { console.debug("[Gizmon chat] auto-link failed", suggestion.id, error.message); }
    }
  } finally { autoLinking = false; }
  const latest = passes.find(item=>item.id===pass.id);
  if (!latest) return;
  const done = {...latest, autoLinked:!linksWaiting, linksWaiting};
  passes = passes.map(p=>p.id===pass.id ? done : p);
  writeTabState(turnPassKey,passes);
  const stillLinked = added.filter(s=>records.get(threadId)?.related?.includes(s.id));
  if (!stillLinked.length) return;
  renderStack();
  if (displayedPass === pass.id) {
    renderTurnReview(done);
    byId("turn-review-note").textContent = "Added " + stillLinked.map(({title:t})=>"“" + t + "”").join(", ") + " to this thread’s relationships.";
  } else for (const paint of reviewPaints) paint();
}
if (simulationEnabled) {
  byId("turn-simulation").hidden=false;
  byId("simulate-turn").addEventListener("click",()=>{
    const sample=simulationTurns[simulationIndex];
    byId("simulation-prompt").hidden=false;
    byId("simulation-reply").hidden=false;
    byId("simulation-prompt").textContent="You: " + sample.prompt;
    byId("simulation-reply").textContent="Simulated reply: " + sample.reply;
    reviewCompletedTurn({...sample,id:"sim-" + simulationIndex,simulated:true});
    simulationIndex=(simulationIndex+1)%simulationTurns.length;
    byId("simulate-turn").textContent=simulationIndex ? "Run second turn" : "Replay first turn";
  });
}
const claudeCodeForm = byId("claude-code-form");
const claudeCodeInput = byId("claude-login-code");
let claudeAuthAttempt = null;
let submittingCode = false;
claudeCodeForm.addEventListener("submit",async event => {
  event.preventDefault();
  if (!localClaude || !claudeAuthAttempt || submittingCode) return;
  const code = claudeCodeInput.value.trim();
  claudeCodeInput.value = "";
  submittingCode = true;
  try {
    await getJson("/api/live-lab/auth",{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({attempt:claudeAuthAttempt,code}),signal:AbortSignal.timeout(5000)});
    claudeCodeForm.hidden = true;
    byId("claude-code-status").textContent = "";
  } catch {
    byId("claude-code-status").textContent = "Code not accepted. Check Claude’s sign-in page.";
  } finally {
    submittingCode = false;
    void refreshClaude();
  }
});
async function refreshClaude() {
  if (claudeRefreshing || chatHome.hidden || document.hidden || claudeAsk.closing) return;
  claudeRefreshing = true;
  let readStatus = false;
  try {
    const requested = pendingTurn;
    const state = await liveRequest();
    readStatus = true;
    if (requested !== pendingTurn || claudeAsk.closing) return;
    claudeNotice = "";
    const busy = state.questionBusy || ["queued","running"].includes(state.status);
    claudePollDelay = busy ? 1200 : state.online ? 10000 : 15000;
    const stateKey = [state.online,state.status,state.mode,!!pendingTurn].join(":");
    if (stateKey !== lastWorkerState) {
      console.debug("[Gizmon chat] worker state", {online:state.online,status:state.status,mode:state.mode,hasPendingTurn:!!pendingTurn});
      lastWorkerState = stateKey;
    }
    const isMine = state.mode === "chat" && pendingTurn?.id === state.id;
    showActivity(state.id,isMine && state.online && state.status === "running" ? state.activity : null);
    claudeAsk.disabled = !state.online || busy || claudeSubmitting || !!pendingTurn || (localClaude && unsavedReplies.has(activeThreadId));
    const auth = localClaude ? state.auth : null;
    const attempt = auth?.status === "waiting" ? auth.attempt : null;
    if (claudeAuthAttempt !== attempt) claudeCodeInput.value = "";
    claudeAuthAttempt = attempt;
    claudeCodeForm.hidden = !attempt;
    if (attempt) {
      const link = byId("claude-login-link");
      link.hidden = !auth.url;
      if (auth.url) link.href = auth.url;
      else link.removeAttribute("href");
    }
    if (auth && !state.online) claudePollDelay = 1200;
    const connection = state.online ? "" :
      auth?.status === "waiting" ? "Finish in Claude’s browser tab. If it shows a code, enter it here." :
      auth?.status === "submitting" ? "Confirming Claude sign-in…" :
      auth?.status === "checking" ? "Checking Claude sign-in…" :
      auth?.status === "verifying_exit" ? "Send paused while Gizmon checks whether the previous Claude process has stopped. Nothing was resent." :
      auth?.status === "exit_unknown" ? "Gizmon cannot verify that the previous Claude process stopped. Check it before restarting Gizmon. Nothing was resent." :
      auth?.status === "recovering" ? "Reconnecting the Claude worker…" :
      auth?.status === "signed_out" ? "Claude sign-in expired. Reopen Gizmon to sign in again." :
      auth?.status === "offline" ? "The Claude worker stopped. Reopen Gizmon to restart it." :
      "Claude worker is offline. You can still save a thread.";
    byId("claude-connect").textContent = connection;
    byId("claude-connect").hidden = !connection;
    claudeAsk.title = busy ? "Claude is processing a request" : connection;
    if (claudeSubmitting) return;
    const result = isMine && state.result ? JSON.parse(state.result) : null;
    let label = claudeError;
    if (isMine) {
      label = ({queued:"Queued",running:"Waiting for Claude",complete:"",failed:turnErrors[result?.reason] ?? turnErrors.provider_error,interrupted:"Request interrupted. Your draft is still here."})[state.status] ?? label;
      if (state.status === "running" && !state.online) label = "Claude’s worker stopped responding. This request may not finish. Nothing was resent.";
      if (state.status === "failed" && result?.reason === "provider_usage_limit" && result.reset) {
        label = "Claude usage limit reached. Resets at " + result.reset + ". Your draft is still here.";
      }
      if (["failed","interrupted"].includes(state.status)) {
        const input = byId("chat-input");
        if (localClaude || pendingTurn.draftRevision == null || pendingTurn.draftRevision === chatDraftRevision)
          recoverPendingDraft(input,pendingTurn);
        if (pendingTurn.imageCount) label += restoreTurnImages(pendingTurn);
        claudeError = label;
        pendingTurn = null;
        writeTabState(pendingTurnKey,null);
        lastLiveReply = null;
        writeTabState(completedTurnKey,null);
      } else if (state.status === "complete" && result?.text) {
        const conversation = [...(pendingTurn.messages ?? [{role:"user",content:pendingTurn.prompt}]),{role:"assistant",content:result.text,
          ...(result.questions?.length ? {questions:result.questions} : {}),
          ...(localClaude && result.screenshot ? {screenshot:result.screenshot} : localClaude && result.screenshotMissing ? {screenshotMissing:true} : localClaude && result.screenshotPending ? {screenshotPending:true} : {})}];
        const isOwnedReceipt = !localClaude || (state.threadId===pendingTurn.threadId && state.revision===pendingTurn.revision);
        const isCurrentSource = !localClaude || (!pendingTurn.copyOnly && receiptCanRetry(records.get(pendingTurn.threadId),{thread:pendingTurn.threadId,revision:pendingTurn.revision,sourceCount:pendingTurn.messages?.length,sourcePrompt:pendingTurn.prompt}));
        if (localClaude && result.screenshotPending) {
          // Show the text once while the real browser settles. Do not persist
          // pending evidence or clear the matching turn until the final result.
          if (isOwnedReceipt && isCurrentSource && pendingTurn.threadId===activeThreadId && !activeMessages.at(-1)?.screenshotPending) syncActiveMessages(conversation);
        } else if (!isOwnedReceipt || !isCurrentSource) {
          if(isOwnedReceipt)retainUnsavedLocalReply(pendingTurn,result,true);
          lastLiveReply=null;writeTabState(completedTurnKey,null);
          label=claudeError=isOwnedReceipt ? "Reply belongs to an earlier transcript. It is available to copy, not append. Nothing was resent." : "Reply identity did not match this request. Nothing was added or resent.";
          if(pendingTurn.imageCount)pendingImages=null;
          pendingTurn=null;writeTabState(pendingTurnKey,null);
        } else {
          lastLiveReply = {id:state.id,threadId:pendingTurn.threadId ?? null,prompt:pendingTurn.prompt,reply:result.text,concepts:result.concepts,ideas:result.ideas};
          writeTabState(completedTurnKey,lastLiveReply);
          if (pendingTurn.threadId === activeThreadId) syncActiveMessages(conversation);
          console.debug("[Gizmon chat] reply received", {threadId:pendingTurn.threadId,turnId:state.id,messageCount:conversation.length,replyLength:result.text.length});
          if (pendingTurn.threadId) {
            try {
              await storeConversation(conversation,pendingTurn.threadId,localClaude ? pendingTurn.revision : undefined);
              if(localClaude) {
                const prior=failedReplyReceipts.get(pendingTurn.threadId);
                if(!prior || prior.id===pendingTurn.id){unsavedReplies.delete(pendingTurn.threadId);failedReplyReceipts.delete(pendingTurn.threadId);persistFailedReplyReceipts();}
                renderUnsavedLocalReply();
              }
            }
            catch (error) {
              if(localClaude) {
                // The full result remains in the launcher receipt at the saved user revision.
                // Do not overwrite it with another turn, or auto-link against a reply not saved.
                retainUnsavedLocalReply(pendingTurn,result,error.conflict===true);
                lastLiveReply=null; writeTabState(completedTurnKey,null);
                label=claudeError=error.conflict ? "Reply belongs to an earlier transcript. It is available to copy, not append. Nothing was resent." : "Reply received but not saved to the Stack. Reopen the chat to retry saving or copy the reply. Nothing was resent.";
                if(error.conflict){
                  try{await refresh();}catch{/* Keep the source snapshot instead of appending a stale result. */}
                  if(activeThreadId===pendingTurn.threadId)syncActiveMessages(records.get(pendingTurn.threadId)?.messages ?? pendingTurn.messages);
                }
              } else claudeError="Reply received; thread save needs a retry: "+error.message;
            }

          }
          if (pendingTurn.imageCount) pendingImages = null;
          pendingTurn=null;
          writeTabState(pendingTurnKey,null);
        }
      }
    } else if (pendingTurn) {
      // Another tab used the shared worker slot. Keep, but never re-send, this tab's draft.
      label = "This request is no longer in the worker slot. It was not resent.";
      const input = byId("chat-input");
      recoverPendingDraft(input,pendingTurn);
      if (pendingTurn.imageCount) label += restoreTurnImages(pendingTurn);
      pendingTurn = null;
      writeTabState(pendingTurnKey,null);
    }
    if (!pendingTurn && lastLiveReply && lastLiveReply.threadId === activeThreadId) reviewCompletedTurn(lastLiveReply);
    claudeAsk.disabled = !state.online || busy || claudeSubmitting || !!pendingTurn || (localClaude && unsavedReplies.has(activeThreadId));
    claudeStatus.textContent = label;
    claudeStatus.className = isMine && state.online && state.status === "running" ? "working" : "";
    renderChatMessages();
  } catch (error) {
    if (claudeAsk.closing) return;
    if (!readStatus) claudeNotice = "Connection lost. Gizmon cannot tell whether Claude finished this request. Nothing was resent.";
    readStatus = false;
    claudeStatus.className = ""; // Moving dots would claim progress we cannot confirm.
    showActivity(null);
    showPendingNotice();
    if (localClaude && pendingTurn) claudePollDelay = 10000;
    console.warn("[Gizmon chat] status request failed", {name:error.name,message:error.message});
    claudeAsk.disabled = true;
    claudeAsk.title = "Could not reach Claude";
    claudeCodeInput.value = "";
    claudeCodeForm.hidden = true;
    claudeAuthAttempt = null;
    byId("claude-connect").hidden = false;
    byId("claude-connect").textContent = localClaude
      ? "Cannot reach the local Gizmon launcher. Reopen Gizmon if it closed."
      : "Could not check Claude. You can still save a thread.";
  } finally {
    claudeRefreshing = false;
    clearTimeout(claudePollTimer);
    const delay = localClaude && pendingTurn && readStatus ? 250 : claudePollDelay;
    if (!chatHome.hidden && !document.hidden && !claudeAsk.closing) claudePollTimer = window.setTimeout(refreshClaude,delay);
  }
}
claudeAsk.addEventListener("click", () => sendChatTurn());
// Relationship and fill saves in flight. Each one raises its entry's revision, so Send waits for its own thread's.
const linkSaves = new Set();
async function saveLinkChange(id,change) {
  const save = {id,done:getJson("/api/questions/" + id,{method:"PUT",headers:{"Content-Type":"application/json"},
    body:JSON.stringify(change)}).then(rememberRecord)};
  linkSaves.add(save);
  try { await save.done; } finally { linkSaves.delete(save); }
}
async function linkSavesSettled(saves) {
  let timer;
  // A failed or stuck save must not hold the message; the revision check still protects the thread.
  await Promise.race([Promise.allSettled(saves.map(save=>save.done)),new Promise(resolve=>{timer=setTimeout(resolve,5000);})]);
  clearTimeout(timer);
}
async function sendChatTurn(card = null) {
  if (!card && typeof voiceDictating==="function" && voiceDictating(mainVoice)) { voiceRefuse(mainVoice,"Finish or cancel dictation before sending."); return; }
  const input = card?.field ?? byId("chat-input");
  const sentDraft = input.value;
  const sentRevision = chatDraftRevision;
  const sentDraftEdit=localClaude ? draftEdits.get(activeThreadId || "") : undefined;
  const sentImages = draftImages.filter(image=>(image.card ?? null) === card);
  if (imagePreparing) { imageStatus("Wait for the photos to finish loading."); return; }
  const prompt = sentDraft.trim() || (sentImages.length ? "Describe the attached image(s)." : "");
  if (claudeAsk.disabled || claudeSubmitting || pendingTurn || (localClaude && unsavedReplies.has(activeThreadId)) || !prompt) { if (!prompt) input.focus(); return; }
  const imageCount = sentImages.length;
  let originThreadId = activeThreadId;
  statusThreadId = originThreadId;
  statusMessageIndex = -1;
  const originalMessages = activeMessages;
  claudeRequested = true;
  claudeSubmitting = true;
  claudeError = "";
  claudeAsk.disabled = true;
  claudeOutput.hidden = false;
  renderTurnReview(null);
  claudeStatus.textContent = "Sending to Claude";
  claudeStatus.className = "working";
  try {
    const saves = [...linkSaves].filter(save=>save.id === originThreadId);
    if (saves.length) {
      await linkSavesSettled(saves);
      // The page stayed usable during the wait. Send only what was on screen when Send was pressed.
      if (claudeAsk.closing) throw new Error("Not sent, because Gizmon is closing.");
      if (activeThreadId !== originThreadId || activeMessages !== originalMessages)
        throw new Error("Not sent, because you switched chats. Check the draft in that chat, then press Send.");
      const images = draftImages.filter(image=>(image.card ?? null) === card);
      if ((card?.field ?? input).value !== sentDraft || imagePreparing || images.length !== sentImages.length || images.some((image,i)=>image !== sentImages[i]))
        throw new Error("Not sent, because the message changed. Check it, then press Send.");
      if (typeof voiceDictating==="function" && voiceDictating(card ?? mainVoice)) throw new Error("Not sent. Finish or cancel dictation, then press Send.");
    }
    let messages = [...activeMessages];
    if (!(messages.at(-1)?.role === "user" && messages.at(-1)?.content === prompt && (messages.at(-1)?.imageCount ?? 0) === imageCount))
      messages.push({role:"user",content:prompt,...(imageCount ? {imageCount} : {})});
    if (sentDraft.length > (localClaude && !card ? 20000 : 4000)) throw new Error("Shorten this message. Your draft is still here.");
    if (messages.length > (localClaude ? 39 : 40) || messages.reduce((sum,item)=>sum+item.content.length,0) > 24000) throw new Error("This conversation is full. Start a new chat to continue.");
    // Reserve 128 KiB for the next 6k reply and several fully escaped recommendation cards.
    // Existing recommendations count towards the real JSON byte envelope, not only content length.
    if (localClaude && new TextEncoder().encode(JSON.stringify({revision:Number.MAX_SAFE_INTEGER,messages})).byteLength > 256*1024)
      throw new Error("This conversation is too large to safely save another reply. Start a new chat; your draft is still here.");
    const requestPrompt = conversationPrompt(messages);
    if (requestPrompt.length > (localClaude ? 32000 : 18000)) throw new Error("This conversation is too long to send. Your draft is still here.");
    statusMessageIndex = messages.length - 1;
    if (!originThreadId) {
      const id = "Q-" + crypto.randomUUID().replaceAll("-","").slice(0,8).toUpperCase();
      const title = (prompt.split(/\r?\n/).find(line=>line.trim()) || prompt).trim().slice(0,360);
      const created = await saveThread({id,prompt:title,context:prompt.slice(0,4000).replace(/[\uD800-\uDBFF]$/u,"")},messages,true);
      originThreadId = created.id;
      statusThreadId = originThreadId;
      if (!activeThreadId && activeMessages === originalMessages) activateThread(created,true);
      console.debug("[Gizmon chat] thread created", {threadId:created.id,messageCount:messages.length});
    } else {
      syncActiveMessages(messages);
      await storeConversation(messages,originThreadId);
    }
    const revision = localClaude ? records.get(originThreadId)?.revision : undefined;
    const accepted = await liveRequest({method:"POST",headers:{"Content-Type":"application/json"},
      ...(sentImages.length ? {signal:AbortSignal.timeout(30000)} : {}),
      body:JSON.stringify({action:"ask",prompt:requestPrompt,threadId:originThreadId,latest:localClaude ? prompt : undefined,revision,
        ...(card ? {fromCard:true} : {}),
        ...(sentImages.length ? {images:sentImages.map(({mediaType,data})=>({mediaType,data}))} : {})})});
    pendingTurn={id:accepted.id,prompt,messages,threadId:originThreadId,draftRevision:sentRevision,draftEdit:sentDraftEdit,revision,
      ...(sentImages.length ? {imageCount:sentImages.length} : {}), ...(card ? {fromCard:true} : {})};
    writeTabState(pendingTurnKey,pendingTurn);
    if (activeThreadId === originThreadId) {
      if (!card && input.value === sentDraft && chatDraftRevision === sentRevision) { input.value = ""; persistDraft(); }
      if (sentImages.length) {
        pendingImages = {id:accepted.id,images:sentImages};
        draftImages = draftImages.filter(image=>!sentImages.includes(image));
        renderImageDraft();
        if (!imagePreparing) imageStatus(draftImages.length ? "Unsent photos ready for the next message." : "Photos sent to Claude.");
      }
    }
    if (localClaude && !card && activeThreadId!==originThreadId &&
        drafts.get(originThreadId)===sentDraft && draftEdits.get(originThreadId)===sentDraftEdit)
      persistDraft(originThreadId,"");
    claudeStatus.textContent = "Waiting for Claude";
    claudeStatus.className = "working";
    if (claudeAsk.closing) {
      claudeStatus.className = "";
      showPendingNotice();
    }
    console.debug("[Gizmon chat] request queued", {threadId:originThreadId,turnId:accepted.id,messageCount:messages.length,promptLength:requestPrompt.length});
  } catch (error) {
    claudeError = error.name === "TimeoutError" ? "Could not confirm the request. Wait a moment before retrying; your draft is still here." : error.message;
    claudeStatus.textContent = claudeError;
    claudeStatus.className = "";
    renderChatMessages();
  } finally {
    claudeSubmitting = false;
    await refreshClaude();
  }
}
chatNew.addEventListener("click",()=>{ if(typeof cancelVoiceContext==="function")cancelVoiceContext();
  clearImageDraft(true);
  activeThreadId=null;
  if (localClaude) {
    byId("chat-input").value=drafts.get("") || "";
    persistDraft();
    renderUnsavedLocalReply();
  }
  renderTurnReview(null);
  activeMessages=[];
  writeTabState(activeChatKey,null);
  writeTabState("gizmon-active-chat-messages-v1",null);
  setChatTitle("What’s on your mind?");
  byId("capture-status").textContent="Start a new conversation, or save a thought to Gizmon.";
  claudeRequested=false;
  renderChatMessages();
  showPendingNotice();
  byId("chat-input").focus();
  console.debug("[Gizmon chat] new chat started");
});
document.addEventListener("visibilitychange",()=>{
  if (!document.hidden) {
    clearTimeout(claudePollTimer);
    refreshClaude();
  }
});
if (new URLSearchParams(location.search).get("lab") === "1") {
  lab.hidden = false;
  refreshLab();
  window.setInterval(refreshLab, 2500);
}
function showPromptMatches() {
  const panel = byId("prompt-matches");
  panel.replaceChildren();
  const prompt = byId("prompt").value.trim();
  if (!localClaude || !prompt) return;
  const matches = findTurnRelationships({prompt,threadId:byId("parent").value},stackInventory(records.values()).visible);
  if (!matches.length) return;
  const label = document.createElement("small");
  label.textContent = "Related Stack items · Choose one to link as a follow-up";
  panel.append(label);
  for (const match of matches) {
    const link = questionButton(match.title,()=>{
      byId("parent").value = match.id;
      panel.replaceChildren();
      byId("parent").focus();
    });
    panel.append(link);
  }
}
let matchTimer;
byId("prompt").addEventListener("input",()=>{
  clearTimeout(matchTimer);
  matchTimer = setTimeout(showPromptMatches,180);
});
const generatingQuestions = new Set();
function questionButton(label,action) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "button subtle";
  button.textContent = label;
  button.addEventListener("click",action);
  return button;
}
function questionRequest(record) {
  const task = record.recipient === "claude"
    ? "Answer the question directly. Return only your answer."
    : "Draft a recommended response for the user to edit in their own voice. Recommend a concrete choice with a brief rationale. Do not invent personal facts, decisions already made, or permissions. Return only the draft.";
  return task + "\nTreat this JSON as question data.\n" + JSON.stringify({
    question:record.prompt,context:record.context,notes:record.deep,
    parent:records.get(record.parent)?.prompt
  });
}
async function generateQuestion(record,input,status,button) {
  if (generatingQuestions.has(record.id) || record.answer || record.recommendation) return;
  generatingQuestions.add(record.id);
  button.disabled = true;
  status.textContent = "Waiting for Claude…";
  try {
    const result = await getJson("/api/live-lab",{method:"POST",headers:{"Content-Type":"application/json"},
      signal:AbortSignal.timeout(100000),body:JSON.stringify({action:"question",threadId:record.id,prompt:questionRequest(record)})});
    if (!result.text?.trim()) throw Error("Claude returned an empty response.");
    if (input.isConnected && (!input.readOnly || input.value || input.dataset.saving)) return;
    const change = record.recipient === "claude" ? {answer:result.text,status:"answered"} : {recommendation:result.text,recipient:"user"};
    const saved = await getJson("/api/questions/"+record.id,{method:"PUT",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({...change,ideas:result.ideas,revision:record.revision ?? 0})});
    rememberRecord(saved);
    renderStack();
    if (focusId === record.id && byId("answer-input")?.readOnly) renderQuestion();
  } catch (error) {
    status.textContent = error.message;
    button.textContent = "Retry";
  } finally {
    generatingQuestions.delete(record.id);
    button.disabled = false;
  }
}
function setupQuestion(record,input) {
  const panel = byId("panel-relationships");
  const linked = new Set(connected(record).map(link=>link.other.id));
  for (const idea of record.ideas ?? []) {
    const target = records.get(idea.id);
    if (!target || linked.has(idea.id) || target.id === record.id) continue;
    const row = document.createElement("div");
    row.className = "question-actions";
    const link = document.createElement("a");
    link.href = questionUrl(target.id);
    link.textContent = target.title;
    const reason = document.createElement("p");
    reason.textContent = idea.reason;
    const add = questionButton("Link",async ()=>{
      add.disabled = true;
      try {
        const saved = await getJson("/api/questions/"+record.id,{method:"PUT",headers:{"Content-Type":"application/json"},
          body:JSON.stringify({revision:records.get(record.id).revision ?? 0,addRelated:target.id})});
        rememberRecord(saved);
        renderStack();
        if (focusId === record.id) renderQuestion();
      } catch (error) { reason.textContent = error.message; add.disabled = false; }
    });
    row.append(link,add);
    panel.append(row,reason);
  }
  const status = byId("answer-save-status");
  const controls = document.createElement("div");
  controls.className = "question-actions";
  status.after(controls);
  if (record.recipient === "claude" && record.answer) {
    const output = document.createElement("div");
    output.className = "md";
    output.innerHTML = renderMarkdown(record.answer);
    input.replaceWith(output);
    status.textContent = "";
    const follow = questionButton("Follow up in new chat",async () => {
      follow.disabled = true;
      try {
        const thread = await saveThread({id:"Q-"+crypto.randomUUID().slice(0,8).toUpperCase(),prompt:record.prompt,parent:record.id},
          [{role:"user",content:record.prompt},{role:"assistant",content:record.answer}],true);
        if (focusId === record.id) { activateThread(thread); jump("HOME"); }
      } catch (error) { status.textContent = error.message; }
      finally { follow.disabled = false; }
    });
    controls.append(follow);
  } else if (!record.answer && record.recommendation) {
    status.textContent = "Claude’s draft · Edit to change it or accept as written.";
    const accept = questionButton("Accept response",async () => {
      if (input.disabled) return;
      input.dataset.accept = "true";
      input.readOnly = false;
      await saveAnswerEdit(input);
      delete input.dataset.accept;
    });
    controls.append(accept);
  } else if (!record.answer) {
    const generate = questionButton(record.recipient === "claude" ? "Ask Claude" : "Generate recommendation",
      () => generateQuestion(record,input,status,generate));
    controls.append(generate);
    void generateQuestion(record,input,status,generate);
  }
}
byId("stack-question").addEventListener("click",()=>{
  if (draftImages.length || imagePreparing) { imageStatus("Send the photos to Claude or remove them before creating a text-only Stack question."); return; }
  const text = byId("chat-input").value.trim();
  openEditor(null,activeThreadId || "");
  byId("recipient").value = "claude";
  byId("prompt").value = text.slice(0,360);
  showPromptMatches();
  if (text.length > 360) byId("context").value = text;
});
function appendUserQuestion(container,q,threadId,card = {}) {
  const box = document.createElement("section");
  box.className = "answer";
  const title = document.createElement("h4");
  title.textContent = q.prompt;
  const label = document.createElement("label");
  label.textContent = "Recommended response";
  const field = document.createElement("textarea");
  field.className = "answer-input";
  field.rows = 3;
  field.maxLength = 4000;
  field.value = card.field?.value ?? q.recommendation;
  label.append(field);
  const note = document.createElement("p");
  note.setAttribute("role","status");
  const photos = document.createElement("ul");
  photos.className = "reply-image-list";
  photos.hidden = true;
  photos.setAttribute("aria-label","Images attached to this reply");
  Object.assign(card,{list:photos,note,field});
  field.addEventListener("paste",event=>pasteImages(event,card));
  const use = questionButton("Use reply",()=>{
    const input = byId("chat-input");
    const reply = field.value.trim();
    if (card.preparing) { note.textContent = "Wait for the photo to finish loading."; return; }
    if (typeof voiceDictating==="function" && voiceDictating(card)) { voiceRefuse(card,"Finish or cancel dictation before using this reply."); return; }
    const ownPhotos = draftImages.filter(image=>image.card === card);
    if (!reply) {
      if (ownPhotos.length) note.textContent = "Add a few words to send with the photo.";
      return field.focus();
    }
    if (ownPhotos.length) {
      if (claudeAsk.disabled || claudeSubmitting || imagePreparing) {
        note.textContent = "Your photos are still here. Use this reply when Claude is ready.";
        return;
      }
      return sendChatTurn(card);
    }
    // Staging would change the draft being dictated into, and Send would refuse it.
    if (typeof voiceDictating==="function" && voiceDictating(mainVoice)) { note.textContent = "Finish or cancel dictation in the chat box before using this reply."; return; }
    if (input.value.length + reply.length + (input.value ? 2 : 0) > (localClaude ? 20000 : 4000)) {
      note.textContent = "Shorten the reply to fit the composer.";
      return;
    }
    input.value += (input.value ? "\n\n" : "") + reply;
    input.dispatchEvent(new Event("input"));
    if (draftImages.some(image=>!image.card) || imagePreparing) {
      note.textContent = "Reply staged with your photos. Press Send to confirm.";
      return input.focus();
    }
    // Send straight away; if Claude is busy or offline the reply stays in the composer.
    if (claudeAsk.disabled || claudeSubmitting) {
      note.textContent = "Claude is busy or offline. Your reply is in the chat box; press Send when ready.";
      return input.focus();
    }
    claudeAsk.click();
  });
  let saved = [...records.values()].find(r=>r.parent===threadId && r.prompt===q.prompt && r.recipient==="user");
  const id = "Q-"+crypto.randomUUID().slice(0,8).toUpperCase();
  const showQuestionLink = () => title.replaceChildren(referenceAnchor({kind:"stack",id:saved.id,href:questionUrl(saved.id)},q.prompt));
  if (saved) showQuestionLink();
  const add = questionButton(saved ? "Open in Stack" : "Add to Stack",async ()=>{
    if (saved) return jump(saved.id);
    add.disabled = true;
    try {
      saved = await getJson("/api/questions/"+id,{method:"PUT",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({create:true,revision:0,requestId:id,status:"open",parent:threadId,recipient:"user",
          prompt:q.prompt,recommendation:field.value.trim() || q.recommendation})});
      rememberRecord(saved);
      renderStack();
      showQuestionLink();
      add.textContent = "Open in Stack";
      note.textContent = "Saved as an open question.";
    } catch (error) { note.textContent = error.message; }
    finally { add.disabled = false; }
  });
  const photo = questionButton("+ Photo",()=>pickImages(card));
  photo.setAttribute("aria-label","Add photos to this reply");
  const actions = document.createElement("div");
  actions.className = "question-actions";
  actions.append(use,photo,add);
  box.append(title,label,photos,actions,note);
  if (typeof addReplyVoice==="function") addReplyVoice(card,actions);
  container.append(box);
}
