import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync,mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {runInNewContext} from "node:vm";
import {localDatabase} from "./sqlite.mjs";
import worker from "../dist/server/index.js";

test("matches use Stack data, skip the current thread and ignore generic labels",()=>{
  const match=runInNewContext(readFileSync("client/correlation.js","utf8")+"\nfindTurnRelationships");
  const records=[{id:"01",title:"Stack visualization"},{id:"02",deep:"durable bookmarks"},{id:"03",title:"durable bookmarks"}];
  assert.equal(match({prompt:"Gizmon stack items"},records).length,0);
  const result=match({threadId:"03",prompt:"durable bookmarks"},records);
  assert.equal(result.length,1);
  assert.equal(result[0].id,"02");
  assert.equal(match({prompt:"See #01"},records)[0].explicit,true);
});

test("one right-hand toggle per suggested match",()=>{
  const source=readFileSync("client/app.js","utf8");
  const node=()=>({children:[],dataset:{},append(...items){this.children.push(...items)},replaceChildren(){},setAttribute(){},addEventListener(){}});
  const list=node();
  const render=runInNewContext(source.slice(source.indexOf("function renderTurnReview"),source.indexOf("function reviewCompletedTurn"))+"\nrenderTurnReview",
    {review:node(),byId:id=>id==="turn-review-links"?list:node(),activeThreadId:"A",records:new Map([["A",{related:["B"]}],["B",{}]]),
      questionUrl:id=>id,document:{createElement:tag=>({...node(),tag})}});
  render({id:"test",threadId:"A",dismissed:[],suggestions:[{id:"B",title:"Recovery",evidence:["recovery"]}]});
  const row=list.children[0].children;
  assert.deepEqual(row.map(item=>item.tag),["a","button","small"]);
  assert.match(row[1].className,/is-linked/);
});

test("local SQLite combines prior stacks and preserves links across restarts",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"gizmon-"));
  const file=join(dir,"stack.db"), sources=["a","b"].map(name=>join(dir,name+".db"));
  const call=async (DB,id="",change)=>{
    const response=await worker.fetch(new Request("http://localhost/api/questions"+id,{
      method:change?"PUT":"GET",headers:{"oai-authenticated-user-id":"local-preview-user","content-type":"application/json"},body:JSON.stringify(change)}),{DB});
    assert.ok(response.ok, String(response.status));
    return response.json();
  };
  try {
    for(const [i,source] of sources.entries()){
      const db=localDatabase(source);
      await call(db,"/Q-0000000"+i,{create:true,revision:0,status:"open",prompt:"Question "+i});
      db.close();
    }
    let db=localDatabase(file,sources);
    await call(db,"/Q-00000000",{revision:1,addRelated:"Q-00000001"});
    db.close();
    db=localDatabase(file,sources);
    const {records}=await call(db);
    assert.deepEqual(records.find(r=>r.id==="Q-00000000").related,["Q-00000001"]);
    db.close();
  } finally {rmSync(dir,{recursive:true,force:true});}
});
