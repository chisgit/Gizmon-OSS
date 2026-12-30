/*@repo*/const projectUrl = "https://github.com/example-owner/Gizmon";
/*@end-repo*/const refPattern = /*@repo*//https:\/\/github\.com\/example-owner\/Gizmon\/(?:pull|issues)\/\d+\b|(?<![\w/-])(?:pull request\s*#?\d+|PR[\s#-]*\d+|(?:requirement|req|issue)[\s#-]*\d+|[a-z][a-z0-9]{1,12}-(?:[a-z]+-)?\d+|Q-[a-f0-9]{8}|[QF]\d{1,3}|#\d{1,9})\b/gi/*@end-repo*//*@beta /(?<![\w/-])(?:pull request\s*#?\d+|PR[\s#-]*\d+|(?:requirement|req|issue)[\s#-]*\d+|[a-z][a-z0-9]{1,12}-(?:[a-z]+-)?\d+|Q-[a-f0-9]{8}|[QF]\d{1,3}|#\d{1,9})\b/gi*/;
function resolveReference(text,stack) {
  const raw = text.toUpperCase();
  const number = raw.match(/\d+$/)?.[0];
  if (/^(?:PR[\s#-]*\d|PULL REQUEST|HTTPS:.*\/PULL\/)/.test(raw)) return /*@repo*/{kind:"pr",id:number,href:projectUrl+"/pull/"+number}/*@end-repo*//*@beta null*/;
  if (/^(?:ISSUE|HTTPS:.*\/ISSUES\/)/.test(raw)) return /*@repo*/{kind:"issue",id:number,href:projectUrl+"/issues/"+number}/*@end-repo*//*@beta null*/;
  const id = raw.replace(/^#/,"").replace(/^([QF])(\d)$/,"$10$2");
  if (stack.has(id)) return {kind:"stack",id,href:questionUrl(id)};
  if (raw.startsWith("#")) return /*@repo*/{kind:"pr",id:number,href:projectUrl+"/pull/"+number}/*@end-repo*//*@beta null*/;
  if (!number || /^[QF]-?[\dA-F]+$/.test(raw)) return null;
  const code = raw.replace(/^(?:REQUIREMENT|REQ)[\s#-]*(\d+)$/,"REQ-$1");
  if (!/^[A-Z][A-Z0-9-]*-\d+$/.test(code)) return null;
  const pattern = new RegExp("\\b"+(code.startsWith("REQ-")?"(?:REQ|REQUIREMENT)[\\s#-]*"+number:code)+"\\b","i");
  const matches = [...stack.values()].filter(r=>r.kind!=="thread" &&
    (r.code===code || pattern.test(r.title || r.prompt)));
  if (matches.length===1) return {kind:"stack",id:matches[0].id,href:questionUrl(matches[0].id)};
  return /*@repo*/{kind:"code",id:code,href:projectUrl+"/issues?q="+encodeURIComponent('is:issue "'+code+'"')}/*@end-repo*//*@beta null*/;
}

function referenceAnchor(ref,label) {
  const a=document.createElement("a");
  a.textContent=label;
  a.href=ref.href;
  if (ref.kind==="stack") a.dataset.question=ref.id;
/*@repo*/  else {
    a.dataset.lookup=ref.kind+"/"+ref.id;
    a.target="_blank";
    a.rel="noopener noreferrer";
  }
/*@end-repo*/  return a;
}

function linkReferences(root) {
  if (!root.isConnected || !records.size) return;
  const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);
  const nodes=[];
  while (walker.nextNode()) {
    const node=walker.currentNode;
    if (!node.parentElement.closest("a,button,textarea,pre,script,style,select,[contenteditable]")) nodes.push(node);
  }
  for (const node of nodes) {
    const value=node.data;
    const fragment=document.createDocumentFragment();
    let start=0;
    for (const hit of value.matchAll(refPattern)) {
      const ref=resolveReference(hit[0],records);
      if (!ref) continue;
      fragment.append(value.slice(start,hit.index),referenceAnchor(ref,hit[0]));
      start=hit.index+hit[0].length;
    }
    if (start) {
      fragment.append(value.slice(start));
      node.replaceWith(fragment);
    }
  }
}

function installPreviews() {
  const preview=document.createElement("aside");
  preview.id="reference-preview";
  preview.hidden=true;
  preview.tabIndex=0;
  preview.setAttribute("aria-label","Reference details");
  document.body.append(preview);
  const areas=[questionView,claudeMessages,byId("turn-review-links")];
  const observer=new MutationObserver(changes=>{
    for (const change of changes) for (const node of change.addedNodes)
      if (node.nodeType===1 && node.matches(":not(a,button,textarea)")) linkReferences(node);
  });
  for (const area of areas) observer.observe(area,{childList:true,subtree:true});
  let active, openTimer, closeTimer;
  function close(){
    clearTimeout(openTimer);
    clearTimeout(closeTimer);
    active?.removeAttribute("aria-describedby");
    active=null;
    preview.hidden=true;
  }
  function leave(){clearTimeout(closeTimer);closeTimer=setTimeout(close,260);}
  function reference(a) {
    const url=new URL(a.href,location.href);
    const id=a.dataset.question || (url.origin===location.origin && url.searchParams.get("q"));
    if (id && records.has(id)) return {kind:"stack",id};
/*@repo*/    if (a.dataset.lookup) {
      const [kind,key]=a.dataset.lookup.split("/");
      return {kind,id:key};
    }
    if (/^https:\/\/github\.com\/example-owner\/Gizmon\/(?:pull|issues)\/\d+$/i.test(url.origin+url.pathname))
      return resolveReference(url.origin+url.pathname,records);
/*@end-repo*/  }
  function place() {
    if (!active?.isConnected) return close();
    const rect=active.getBoundingClientRect();
    const below=innerHeight-rect.bottom-18;
    const above=rect.top-18;
    const down=below>=Math.min(300,above);
    preview.style.maxHeight=Math.max(90,Math.min(innerHeight*.58,down?below:above))+"px";
    preview.style.left=Math.max(10,Math.min(rect.left,innerWidth-preview.offsetWidth-10))+"px";
    preview.style.top=Math.max(8,down?rect.bottom+6:rect.top-preview.offsetHeight-6)+"px";
  }
  function paint(label,title,body) {
    const heading=document.createElement("strong");
    const caption=document.createElement("small");
    const content=document.createElement("p");
    caption.textContent=label;
    heading.textContent=title;
    content.textContent=body;
    preview.replaceChildren(caption,heading,content);
    preview.hidden=false;
    preview.scrollTop=0;
    place();
  }
  async function show(a,ref) {
    if (ref.kind==="stack") {
      const r=records.get(ref.id);
      const parts=[r.prompt!==r.title?r.prompt:"",r.answer || r.recommendation,r.context,r.deep,
        ...(r.messages??[]).map(m=>m.content)];
      return paint(displayId(r.id)+" · "+r.status,r.title,[...new Set(parts.filter(Boolean))].join("\n\n"));
    }
/*@repo*/    const label=ref.kind==="pr"?"PR #"+ref.id:ref.kind==="issue"?"Issue #"+ref.id:ref.id;
    paint(label,"GitHub",localClaude?"Loading details…":"Open the link to view GitHub details.");
    if (!localClaude) return;
    try {
      const data=await getJson("/api/references/"+ref.kind+"/"+ref.id);
      if (a===active) {
        a.href=data.url;
        paint(label+" · "+data.state,data.title,data.body || "No description provided.");
      }
    } catch(error) { if(a===active) paint(label,"GitHub",error.message); }
/*@end-repo*/  }
  function enter(event) {
    if (preview.contains(event.target)) { clearTimeout(closeTimer);return; }
    const a=event.target.closest("a[href]");
    if (!a) return;
    if (active===a) {clearTimeout(closeTimer);return;}
    const ref=reference(a);
    if (!ref) return;
    close();
    active=a;
    a.removeAttribute("title");
    a.setAttribute("aria-describedby",preview.id);
    openTimer=setTimeout(()=>show(a,ref),event.type==="focusin"?0:180);
  }
  for (const name of ["pointerover","focusin"]) document.addEventListener(name,enter);
  for (const name of ["pointerout","focusout"]) document.addEventListener(name,event=>{
    if (active?.contains(event.target) || preview.contains(event.target)) leave();
  });
  document.addEventListener("keydown",event=>{
    if (!active) return;
    if (event.key==="Escape") { const a=active; if (preview.contains(document.activeElement)) a.focus(); close(); }
    else if (event.key==="ArrowDown" && active===document.activeElement && !preview.hidden) {
      event.preventDefault(); preview.focus({preventScroll:true});
    }
  });
  document.addEventListener("click",event=>{if(!preview.contains(event.target))close();});
  window.addEventListener("resize",close);
  window.addEventListener("scroll",event=>{if(event.target!==preview)close();},true);
}
installPreviews();
