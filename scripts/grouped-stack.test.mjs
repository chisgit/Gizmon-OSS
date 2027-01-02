import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {runInNewContext} from "node:vm";
import {stackInventory} from "../client/stack-order.js";
const app=JSON.parse(readFileSync("dist/server/index.js","utf8").split("\n")[0].slice("const files = ".length,-1))["/app.js"].body;
const {stackGroups,stackCompare,rankItem,deeperExplanation}=runInNewContext(
  app.slice(app.indexOf("const stackGroups ="),app.indexOf("const statusLabels ="))+
  "\n({stackGroups,stackCompare,rankItem,deeperExplanation})");
test("duplicate deeper notes are not shown twice",()=>{assert.equal(deeperExplanation({title:"Standalone",context:"Same",deep:"Same"}),"");});
test("a real standalone thought survives cleanup even with a test-like title",()=>{
  const real={id:"01",title:"test",kind:"thread",messages:[{role:"user",content:"test"},{role:"user",content:"Review the open changes"}]};
  const probe={id:"02",kind:"thread",prompt:"Reply with exactly WORKER_OK",answer:"WORKER_OK"};
  const same={...real,id:"03"};
  const items=[real,probe,same];
  const result=stackInventory(items);
  assert.deepEqual(result.visible,[real]);
  assert.equal(result.hidden.length,2);
  assert.equal(items.length,3);
});
test("core decisions lead, signed-off records stay accessible, recorded priorities win ties",()=>{
  const open={title:"Question",status:"open",kind:"question"};
  const core={...open,title:"What counts as an answer?"};
  const done={...core,status:"answered"};
  const low={...open,priority:15}, high={...open,priority:90};
  const list=[low,done,high,core];
  assert.deepEqual(list.sort(stackCompare),[core,high,low,done]);
  assert.equal(rankItem(high).explicit,true);
  assert.equal(rankItem(core).explicit,false);
});

test("Stack defaults to compact rows and shows scores only on request",()=>{
  const html=readFileSync("client/index.html","utf8");
  assert.ok(html.includes("Pick an entry to make it the focus of your chat."));
  assert.ok(html.indexOf('id="stack-order"')>html.indexOf('id="workspace"'));
  const elements={"stack-order":{value:"priority"},"stack-scores":{checked:false},
    "stack-list":{querySelectorAll:()=>[]},"status-filters":{contains:()=>false},
    "load-more":{},"stack-count":{}};
  const context={byId:id=>elements[id],records:new Map([["Q01",{id:"Q01",title:"Recovery",status:"open"}]]),
    stackInventory,stackCompare,stackGroups,rankItem,stackLabel:r=>r.title,filter:"all",
    focusId:null,listLimit:10,statusLabels:{open:"Open"},listFilters:{all:"All"},document:{},
    linkEntry:r=>"<a>"+r.title+"</a>",escape:s=>s};
  const render=runInNewContext(app.slice(app.indexOf("function renderStack()"),app.indexOf("function jump(id"))+"\nrenderStack",context);
  render();
  assert.equal(elements["stack-list"].innerHTML,"<li><a>Recovery</a></li>");
  elements["stack-scores"].checked=true;
  render();
  assert.match(elements["stack-list"].innerHTML,/Impact .*Importance/);
});
