const el=id=>document.getElementById("hosted-"+id);
const form=el("form"), send=form.querySelector("button"), promptBox=el("prompt");
const status=el("state"), errorBox=el("error");
const pairing=el("signin")?.tagName==="FORM";
const approvalLink=pairing?el("approval"):null;
let sending=false, ready=false, timer=0, recheck=0, checkRevision=0, draftRevision=0, requesting=false;
promptBox.addEventListener("input",()=>{draftRevision++;});
const busy=new Set(["queued","running"]);
const labels={queued:"Queued",running:"Running",complete:"Complete",failed:"Failed",interrupted:"Interrupted · not replayed"};
const failures={context_full:"Claude context is full. Start a new run.",provider_auth:"Sign into Claude Code in your cloud workspace.",provider_error:"Claude didn’t return a reply.",timeout:"Claude timed out.",worker_lost:"The worker didn’t finish in time.",worker_restarted:"The worker restarted before it returned a reply."};
const controls=()=>{send.disabled=sending||!ready;promptBox.disabled=!ready;};
function render(data){
  ready=data.online && !data.runs.some(run=>busy.has(run.state));
  controls();
  el("signin").hidden=true;
  form.hidden=!data.online;
  if(el("history"))el("history").hidden=data.runs.length===0;
  const consoleLink=el("console");
  if(consoleLink){
    consoleLink.hidden=!data.consoleUrl||data.online;
    if(data.consoleUrl)consoleLink.href=data.consoleUrl;
    else consoleLink.removeAttribute?.("href");
  }
  const enrollment=data.enrollment??"closed", show=enrollment!=="closed"&&!data.online;
  el("enrollment").hidden=!show;
  const request=el("request");
  request.hidden=enrollment!=="not_requested";
  request.disabled=requesting;
  const note=el("enrollment-note");
  note.textContent=enrollment==="not_requested"
    ?"Request your own pilot workspace. Once it’s assigned, you’ll sign into Claude Code there. Don’t paste Claude credentials here."
    :enrollment==="requested"
      ?"Request saved. A workspace hasn’t been assigned yet. Nothing has been billed and no Claude account is connected."
      :!data.online?(data.consoleUrl?"Open your workspace, run Claude Code’s official sign-in, then return here.":pairing?"Browser paired. The worker still needs Claude’s official sign-in.":"Your workspace is assigned. Its private console is not available yet."):"";
  status.textContent=!data.enrolled?(enrollment==="requested"?"Waiting for workspace setup.":"This account has no worker yet."):!data.online?(pairing?"Paired. Waiting for Claude Code sign-in.":"Worker offline. Sign into Claude Code on your workspace."):ready?(pairing?"Connected. Claude Code is ready.":"Worker online."):"Working on your message…";
  el("runs").replaceChildren(...data.runs.map(run=>{
    const li=document.createElement("li"), title=document.createElement("strong"), prompt=document.createElement("p"), reply=document.createElement("p");
    title.textContent=labels[run.state]??"Unknown";
    prompt.textContent=run.prompt;
    reply.textContent=run.reply||failures[run.failure]||"";
    li.append(title,prompt,reply); return li;
  }));
}
async function refresh({afterPairing=false}={}){
  if(recheck&&!afterPairing)return;
  // The pair POST changed this browser's cookie; an earlier check no longer describes it.
  const revision=++checkRevision;
  recheck=revision;
  try {
    const res=await fetch("/api/hosted-claude",{cache:"no-store"});
    if(revision!==recheck)return;
    if(res.status===401||res.status===404){
      form.hidden=true;if(el("history"))el("history").hidden=true;el("runs").replaceChildren();
      ready=false;controls();el("enrollment").hidden=true;el("signin").hidden=res.status!==401;
      if(approvalLink)approvalLink.hidden=true;
      status.textContent=res.status===401?(pairing?"Pair this browser with your Gizmon token.":"Sign in to Try Gizmo to set up your Claude connection."):"Hosted chat is not enabled.";
      clearInterval(timer);return;
    }
    if(res.status===403){
      ready=false;controls();form.hidden=true;el("enrollment").hidden=true;el("signin").hidden=true;
      if(el("history"))el("history").hidden=true;el("runs").replaceChildren();
      if(approvalLink)approvalLink.hidden=true;
      status.textContent="Live Claude is still in testing. You can try the guest demo without connecting an account.";
      clearInterval(timer);return;
    }
    if(!res.ok)throw Error("Could not check your worker.");
    const data=await res.json();
    if(revision!==recheck)return;
    render(data);
    if(approvalLink){
      approvalLink.hidden=true;
      if(data.enrolled&&!data.online){
        const health=await fetch("/api/gizmon-claude-approval/status",{cache:"no-store"});
        if(health.ok&&(await health.json()).ready&&revision===recheck){
          approvalLink.hidden=false;
          status.textContent="Sign in to Claude in the new tab, then return here.";
        }
      }
    }
  }catch{
    if(revision!==recheck)return;
    ready=false;controls();if(approvalLink)approvalLink.hidden=true;status.textContent="Could not check your worker. Retrying…";
  }finally{if(revision===recheck)recheck=0;}
}
el("request").addEventListener("click",async()=>{
  if(requesting||el("request").hidden)return;
  requesting=true;el("request").disabled=true;errorBox.textContent="";
  try{
    const r=await fetch("/api/hosted-claude/workspace-request",{method:"POST"});
    if(!r.ok)throw Error("Could not save the workspace request.");
    el("request").hidden=true;
    const {state}=await r.json();
    el("enrollment-note").textContent=state==="ready_for_setup"?"Workspace assigned. Claude sign-in is next.":"Request saved. A workspace hasn’t been assigned yet.";
    status.textContent=state==="ready_for_setup"?"Workspace assigned.":"Waiting for workspace setup.";
  }catch(error){errorBox.textContent=error.message;}
  finally{requesting=false;el("request").disabled=false;await refresh();}
});
if(pairing)el("signin").addEventListener("submit",async ev=>{
  ev.preventDefault();
  const field=el("pair-code"), submit=el("signin").querySelector("button");
  if(submit.disabled)return;
  const code=field.value.trim();
  submit.disabled=true;errorBox.textContent="";
  try{
    const res=await fetch("/api/gizmon-pair",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({code})});
    if(!res.ok)throw Error((await res.json()).error||"Could not pair.");
    field.value="";el("signin").hidden=true;
    clearInterval(timer);timer=setInterval(()=>{if(!document.hidden)void refresh();},3500);
    await refresh({afterPairing:true});
  }catch(error){errorBox.textContent=error.message;}
  finally{submit.disabled=false;}
});
let lastRequest;
form.addEventListener("submit",async ev=>{
  ev.preventDefault();if(sending||!ready)return;
  const draft=promptBox.value, sentRevision=draftRevision, prompt=draft.trim();if(!prompt)return;
  if(lastRequest?.prompt!==prompt)lastRequest={id:crypto.randomUUID(),prompt};
  sending=true;controls();errorBox.textContent="";
  try{
    const res=await fetch("/api/hosted-claude",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(lastRequest)});
    const data=await res.json();
    if(!res.ok)throw Error(data.error||"Could not send your message.");
    if(draftRevision===sentRevision && promptBox.value===draft)promptBox.value="";
    lastRequest=null;
  }catch(error){errorBox.textContent=error.message;}
  finally{sending=false;await refresh();controls();}
});
if(pairing)document.addEventListener("visibilitychange",()=>{if(!document.hidden)void refresh();});
timer=setInterval(()=>{if(!document.hidden)void refresh();},3500);
void refresh();
