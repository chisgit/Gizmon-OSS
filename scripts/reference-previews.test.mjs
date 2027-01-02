import test from "node:test";
import assert from "node:assert/strict";
import {copyFileSync,mkdirSync,mkdtempSync,readFileSync,rmSync} from "node:fs";
import {execFileSync} from "node:child_process";
import {dirname,join} from "node:path";
import {tmpdir} from "node:os";
import {runInNewContext} from "node:vm";
import {referenceSource} from "../packaging/local-references.js";
// Exercise the same clean build staging and private-beta mode as the archives,
// without sharing the ordinary dist directory with parallel regression tests.
function installedReferenceSource(t) {
  const stage=mkdtempSync(join(tmpdir(),"gizmon-reference-beta-"));
  t.after(()=>rmSync(stage,{recursive:true,force:true}));
  const buildInputs=readFileSync("packaging/build.py","utf8").match(/build_inputs = """([\s\S]*?)"""\.split\(\)/)[1].split(/\s+/);
  for(const name of [...buildInputs,"client/stack-order.js","package.json"]){
    const destination=join(stage,name);
    mkdirSync(dirname(destination),{recursive:true});
    copyFileSync(name,destination);
  }
  execFileSync(process.execPath,["scripts/build.mjs","--private-beta"],{cwd:stage});
  const [filesLine,seedLine]=readFileSync(join(stage,"dist/server/index.js"),"utf8").split("\n",2);
  const files=JSON.parse(filesLine.slice("const files = ".length,-1));
  assert.equal(seedLine,"const seed = [];");
  assert.ok(!Object.keys(files).some(path=>/^\/v\d+/.test(path)));
  const app=files["/app.js"].body;
  assert.doesNotMatch(app.replace(/\\/g,""),/example-owner|projectUrl/i);
  const start=app.indexOf("const refPattern =");
  assert.notEqual(start,-1);
  return app.slice(start);
}

function localRecords() {
  return new Map([
    ["Q01",{id:"Q01",status:"open",title:"REQ-12 approval",prompt:"A particular prompt",
      answer:"An answer",context:"What it depends on",deep:"Deeper evidence",messages:[{content:"An answer"},{content:"Follow-up"}]}],
    ["F02",{id:"F02",title:"Follow-up"}],
    ["18",{id:"18",title:"Direct number"}],
    ["Q-DEADBEEF",{id:"Q-DEADBEEF",title:"",prompt:"Requirement 21: unique prompt fallback"}],
    ["Q-AABBCCDD",{id:"Q-AABBCCDD",title:"Task",code:"TASK-5"}],
    ["Q-11111111",{id:"Q-11111111",title:"REQ-77 first"}],
    ["Q-22222222",{id:"Q-22222222",title:"Other",code:"REQ-77"}],
    ["Q-33333333",{id:"Q-33333333",title:"REQ-88 thread",kind:"thread"}],
    ["Q-44444444",{id:"Q-44444444",title:"REQ-12 internal thread",kind:"thread"}]
  ]);
}

test("installed beta preserves exact and unique Stack references without repository fallbacks",t=>{
  const src=installedReferenceSource(t);
  const {resolveReference,refPattern}=runInNewContext(src.slice(0,src.indexOf("function referenceAnchor"))+"\n({resolveReference,refPattern})",{questionUrl:id=>"/?q="+id});
  const stack=localRecords();
  const text="Q1 F02 #18 Q-DEADBEEF REQ-12 requirement 21 TASK-5 REQ-77 REQ-88 #999 PR #18 issue 18 TASK-999";
  const tokens=[...text.matchAll(refPattern)].map(match=>match[0]);
  assert.deepEqual(tokens,["Q1","F02","#18","Q-DEADBEEF","REQ-12","requirement 21","TASK-5","REQ-77","REQ-88","#999","PR #18","issue 18","TASK-999"]);
  assert.deepEqual(tokens.map(token=>resolveReference(token,stack)?.id??null),
    ["Q01","F02","18","Q-DEADBEEF","Q01","Q-DEADBEEF","Q-AABBCCDD",null,null,null,null,null,null]);
  for(const token of tokens){
    const ref=resolveReference(token,stack);
    if(ref) {
      assert.equal(ref.kind,"stack");
      assert.equal(ref.href,"/?q="+ref.id);
    }
  }
});

test("installed beta retains rich accessible Stack previews and never requests repository details",t=>{
  const src=installedReferenceSource(t);
  const end=src.indexOf("installPreviews();");
  assert.notEqual(end,-1,"the shared accessible preview is included");
  const listeners=new Map(),timers=new Map(),stack=localRecords(),created=[];
  let timerId=0;
  class Element {
    constructor(tag){this.tagName=tag;this.dataset={};this.style={};this.attributes={};this.children=[];this.isConnected=true;}
    setAttribute(key,value){this.attributes[key]=String(value);}
    removeAttribute(key){delete this.attributes[key];}
    append(...children){this.children.push(...children);}
    replaceChildren(...children){this.children=children;}
    contains(target){return this===target || this.children.some(child=>child.contains?.(target));}
    closest(){return this.tagName==="a"&&this.href?this:null;}
    getBoundingClientRect(){return {top:70,bottom:90,left:20};}
    focus(){document.activeElement=this;}
  }
  const document={body:new Element("body"),activeElement:null,
    createElement(tag){const element=new Element(tag);created.push(element);return element;},
    addEventListener(name,listener){listeners.set(name,listener);}
  };
  let externalRequests=0;
  const context={document,window:{addEventListener(){}},location:{href:"http://localhost/",origin:"http://localhost"},
    URL,innerWidth:1024,innerHeight:700,records:stack,questionView:{},claudeMessages:{},byId:()=>{},
    MutationObserver:class{observe(){}},displayId:id=>id,questionUrl:id=>"/?q="+id,
    setTimeout(fn){const id=++timerId;timers.set(id,fn);return id;},
    clearTimeout(id){timers.delete(id);},getJson(){externalRequests++;throw Error("Repository request forbidden");}};
  const {referenceAnchor,resolveReference}=runInNewContext(src.slice(0,end+"installPreviews();".length)+"\n({referenceAnchor,resolveReference})",context);
  const preview=created.find(item=>item.id==="reference-preview");
  const anchor=referenceAnchor(resolveReference("REQ-12",stack),"REQ-12");
  assert.equal(anchor.dataset.question,"Q01");
  assert.equal(preview.attributes["aria-label"],"Reference details");
  assert.equal(preview.tabIndex,0);
  const emit=(name,target,extra={})=>listeners.get(name)({type:name,target,...extra});
  const flush=()=>{for(const [id,fn] of [...timers]){if(timers.delete(id))fn();}};
  anchor.focus();
  emit("focusin",anchor);flush();
  assert.equal(preview.hidden,false);
  assert.equal(anchor.attributes["aria-describedby"],preview.id);
  assert.deepEqual(preview.children.map(item=>item.textContent),
    ["Q01 · open","REQ-12 approval","A particular prompt\n\nAn answer\n\nWhat it depends on\n\nDeeper evidence\n\nFollow-up"]);
  let prevented=false;
  emit("keydown",anchor,{key:"ArrowDown",preventDefault(){prevented=true;}});
  assert.equal(document.activeElement,preview);
  assert.equal(prevented,true);
  emit("keydown",preview,{key:"Escape"});
  assert.equal(document.activeElement,anchor);
  assert.equal(preview.hidden,true);
  assert.equal(anchor.attributes["aria-describedby"],undefined);
  emit("pointerover",anchor);flush();
  assert.equal(preview.hidden,false);
  emit("pointerout",anchor);
  emit("pointerover",preview);flush();
  assert.equal(preview.hidden,false,"moving into the preview keeps it open");
  emit("pointerout",preview);flush();
  assert.equal(preview.hidden,true);
  const external=new Element("a");
  external.href="https://example.com/pull/18";
  external.dataset.lookup="pr/18";
  emit("focusin",external);flush();
  assert.equal(preview.hidden,true);
  assert.equal(externalRequests,0);
});

test("reference build modes fail closed on missing, nested or leaked repository integration",()=>{
  const source='const id=1;\n/*@repo*/const remote=2;/*@end-repo*//*@beta const local=2;*/';
  assert.equal(referenceSource(source,false),"const id=1;\nconst remote=2;");
  assert.equal(referenceSource(source,true),"const id=1;\nconst local=2;");
  assert.throws(()=>referenceSource("const id=1;",true),/Missing or unbalanced/);
  assert.throws(()=>referenceSource(source+"/*@repo*/",true),/Missing or unbalanced/);
  assert.throws(()=>referenceSource("/*@repo*//*@repo*/x/*@end-repo*//*@end-repo*/",true),/Nested/);
  assert.throws(()=>referenceSource(source+'\nfetch("/api/references/pr/1");',true),/Repository integration escaped/);
});
