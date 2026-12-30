const workspace = byId("workspace");
const form = byId("workspace-form");
const controls = byId("workspace-settings");
const status = byId("workspace-status");
const snippets = byId("workspace-snippets");
let workspaceData = {revision:0,settings:settingsDefaults(),blocks:[]};
let feedbackDraft;
let workspaceReady = false;
let feedbackReady = false;
let workspaceSaving = false;

function applyWorkspaceDetail() {
  const detail = workspaceData.settings.detail;
  const target = detail === "deep" || detail === "context" ? detail : "relationships";
  const tab = questionView.querySelector('button[data-tab="' + target + '"]');
  if (tab && tab.getAttribute("aria-selected") !== "true") selectQuestionTab(tab);
}
function addControls() {
  controls.replaceChildren(...Object.entries(registry).map(([key, rule])=>{
    const row=document.createElement("div");
    const label=document.createElement("label");
    label.htmlFor="config-"+key;
    label.textContent=rule.label;
    const input=document.createElement(rule.type==="choice"?"select":"input");
    input.id=label.htmlFor;
    if (rule.type==="choice") {
      for (const [v,title] of Object.entries(rule.choices)) input.append(new Option(title,v));
    } else if (rule.type==="number") {
      input.type="number"; input.min=rule.min; input.max=rule.max; input.step=1; input.required=true;
    } else {
      input.type="text"; input.maxLength=235; input.required=true; input.placeholder="Decision, Rule, Evidence";
      input.setAttribute("aria-describedby","tag-hint");
    }
    row.append(label,input);
    if (rule.type==="tags") {
      const hint=document.createElement("small"); hint.id="tag-hint"; hint.textContent="Separate tags with commas. Up to eight.";
      row.append(hint);
    }
    return row;
  }));
}
function putControls() {
  for (const [k,v] of Object.entries(workspaceData.settings)) byId("config-"+k).value=Array.isArray(v)?v.join(", "):v;
}
function readControls() {
  return validSettings(Object.fromEntries(Object.entries(registry).map(([key,rule])=>{
    const {value}=byId("config-"+key);
    return [key,rule.type==="number"?Number(value):rule.type==="tags"?value.split(",").map(x=>x.trim()).filter(Boolean):value];
  })));
}
function pullControls() {
  try {
    const settings=readControls();
    for (const b of workspaceData.blocks) {
      if (b.tag) b.tag=settings.tags.find(t=>t.toLowerCase()===b.tag.toLowerCase())??"";
    }
    workspaceData.settings=settings;
    return true;
  } catch(error) { status.textContent=error.message; return false; }
}
function refreshBlocks({list=true}={}) {
  const {settings,blocks}=workspaceData;
  for (const [key,rule] of Object.entries(registry)) if (rule.enabledBy) {
    const enabled=byId("config-"+rule.enabledBy).value===rule.enabledValue;
    const control=byId("config-"+key);
    control.disabled=!enabled;
    control.parentElement.hidden=!enabled;
  }
  const reminder=byId("workspace-reminder");
  reminder.hidden=settings.reminder!=="threshold" || blocks.length<settings.threshold;
  reminder.textContent=reminder.hidden?"":"Draft reached "+settings.threshold+" blocks. Review what to keep.";
  byId("workspace-kept").textContent=blocks.filter(b=>b.tag).map(b=>"["+b.tag+"] "+b.text).join("\n\n")||"No kept blocks yet.";
  if (!list) return;
  byId("workspace-items").replaceChildren(...blocks.map((block,i)=>{
    const li=document.createElement("li");
    const text=document.createElement("p"); text.textContent=block.text;
    const row=document.createElement("div"); row.className="config-block-actions";
    const tag=document.createElement("select"); tag.setAttribute("aria-label","Keep tag for block "+(i+1));
    tag.append(new Option("Leave out",""),...settings.tags.map(t=>new Option(t,t))); tag.value=block.tag;
    tag.addEventListener("change",()=>{block.tag=tag.value; dirty(); refreshBlocks({list:false});});
    const remove=document.createElement("button"); remove.type="button"; remove.className="button quiet";
    remove.textContent="Remove"; remove.setAttribute("aria-label","Remove block "+(i+1));
    remove.addEventListener("click",()=>{workspaceData.blocks=workspaceData.blocks.filter(b=>b.id!==block.id); dirty(); refreshBlocks(); byId("workspace-add").focus();});
    row.append(tag,remove); li.append(text,row); return li;
  }));
}
function dirty() { status.textContent="Unsaved changes."; }
controls.addEventListener("change",()=>{ if (!workspaceReady) return; dirty(); if (pullControls()){applyWorkspaceDetail();refreshBlocks();} });
function addBlocks(value) {
  if (workspaceSaving||!workspaceReady||!pullControls()) return false;
  const parts=value.trim().split(/\n\s*\n/g).map(x=>x.trim()).filter(Boolean);
  if (!parts.length) { status.textContent="Paste at least one block."; return false; }
  if (parts.length+workspaceData.blocks.length>24 || parts.some(x=>x.length>1500)) {status.textContent="Use at most 24 blocks and 1,500 characters per block.";return false;}
  workspaceData.blocks.push(...parts.map(text=>({id:crypto.randomUUID(),text,tag:""})));
  dirty();refreshBlocks();return true;
}
byId("workspace-add").addEventListener("click",()=>{if(addBlocks(snippets.value))snippets.value="";});
byId("workspace-sample").addEventListener("click",()=>addBlocks("Decision: Run Gizmon's worker outside the UI.\n\nWorking note: One disconnected browser did not stop the model.\n\nScratch: The prototype window was dark purple."));
byId("workspace-reset").addEventListener("click",()=>{
  workspaceData.settings=settingsDefaults();putControls();
  for (const b of workspaceData.blocks) if (!workspaceData.settings.tags.includes(b.tag)) b.tag="";
  dirty();applyWorkspaceDetail();refreshBlocks();
});
function workspaceEnabled(enabled) {
  for (const id of ["workspace-add","workspace-sample","workspace-reset","workspace-save","workspace-snippets"]) byId(id).disabled=!enabled;
  for (const c of controls.querySelectorAll("input,select")) c.disabled=!enabled;
  for (const c of byId("workspace-items").querySelectorAll("button,select")) c.disabled=!enabled;
}
form.addEventListener("submit",async e=>{
  e.preventDefault();
  if (workspaceSaving||!workspaceReady||!pullControls()) return;
  if (snippets.value.trim()) { status.textContent="Add or clear your pasted text before saving."; snippets.focus(); return; }
  workspaceSaving=true;workspaceEnabled(false);status.textContent="Saving…";
  try {
    workspaceData=await getJson("/api/workspace",{method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify(workspaceData)});
    putControls();applyWorkspaceDetail();refreshBlocks();status.textContent="Saved to your workspace.";
  } catch(error) { status.textContent=error.message; }
  finally { workspaceSaving=false;workspaceEnabled(true);refreshBlocks({list:false}); }
});
async function fetchFeedback() {
  const payload=await getJson("/api/workspace/feedback");
  const list=byId("gizmo-feedback-items");
  list.replaceChildren(...payload.feedback.map(f=>{
    const li=document.createElement("li"), label=document.createElement("small"), body=document.createElement("p");
    label.textContent=f.question+" · "+new Date(f.created_at).toLocaleString(); body.textContent=f.body;
    li.append(label,body);
    if (f.dot_reply) {
      const replyLabel=document.createElement("small"), reply=document.createElement("p");
      replyLabel.textContent="Dot replied"; reply.textContent=f.dot_reply;
      li.append(replyLabel,reply);
    }
    return li;
  }));
  if (!list.childElementCount) list.append(Object.assign(document.createElement("li"),{textContent:"No feedback saved yet."}));
  feedbackReady=true;byId("gizmo-feedback-send").disabled=false;
}
byId("gizmo-feedback").addEventListener("submit",async e=>{
  e.preventDefault();
  const input=byId("gizmo-feedback-text"), button=byId("gizmo-feedback-send"), message=byId("gizmo-feedback-status");
  const question=records.has(focusId)?focusId:"Q-C0F16001";
  const text=input.value.trim();
  if (!feedbackReady||button.disabled||!text) return;
  if (feedbackDraft?.text!==text||feedbackDraft.question!==question) feedbackDraft={id:crypto.randomUUID(),question,text};
  button.disabled=true; input.disabled=true; message.textContent="Saving…";
  try {
    await getJson("/api/workspace/feedback",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(feedbackDraft)});
    input.value=""; feedbackDraft=null; message.textContent="Feedback saved in Gizmon.";
    try { await fetchFeedback(); } catch { message.textContent="Feedback saved. Reload to see it in history."; }
  } catch(error) {message.textContent=error.message;}
  finally {button.disabled=false;input.disabled=false;}
});
byId("workspace-title").addEventListener("click",()=>{stackDisclosure.open=true;});
if (new URLSearchParams(location.search).get("settings")==="1"||location.hash==="#workspace") { stackDisclosure.open=true; workspace.open=true; }
addControls();
putControls();
workspaceEnabled(false);
start();
getJson("/api/workspace").then(data=>{
  workspaceData=data;workspaceReady=true;
  putControls();workspaceEnabled(true);applyWorkspaceDetail();refreshBlocks();
}).catch(error=>{status.textContent=error.message;});
fetchFeedback().catch(error=>{byId("gizmo-feedback-status").textContent=error.message;});
