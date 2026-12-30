import {test} from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {readFileSync,mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";

const root=fileURLToPath(new URL("../",import.meta.url));
const manifest=JSON.parse(readFileSync(join(root,"package.json"),"utf8"));
const npm=process.env.npm_execpath;

test("npm distribution is explicit, pinned, and has no install lifecycle scripts",()=>{
  assert.equal(manifest.name,"gizmon");
  assert.equal(manifest.bin.gizmon,"packaging/npm-cli.mjs");
  assert.equal(manifest.engines.node,">=24");
  assert.deepEqual(manifest.dependencies,{"transcribe-cpp":"0.6.0",koffi:"3.5.1"});
  for(const name of ["preinstall","install","postinstall","prepare"]) assert.equal(manifest.scripts[name],undefined);
  assert.match(readFileSync(join(root,manifest.bin.gizmon),"utf8"),/^#!\/usr\/bin\/env node/);
  assert.match(readFileSync(join(root,manifest.bin.gizmon),"utf8"),/GIZMON_WORK_DIR=process\.cwd\(\)/);
});

test("npm tarball includes only intended runtime files and no user content",{skip:!npm},()=>{
  const folder=mkdtempSync(join(tmpdir(),"gizmon-npm-pack-"));
  try{
    const [pack]=JSON.parse(execFileSync(process.execPath,[npm,"pack","--dry-run","--ignore-scripts","--json","--pack-destination",folder],{cwd:root,encoding:"utf8"}));
    assert.deepEqual(pack.files.map(f=>f.path).sort(),[...manifest.files,"package.json"].sort());
    const code=readFileSync(join(root,"dist/server/index.js"),"utf8");
    assert.match(code,/const seed = \[\];/);
    assert.ok(!pack.files.some(f=>/(^|\/)(\.env|\.git|\.claude|node_modules|.*\.(db|sqlite|log|pem|key))($|\/)/i.test(f.path)));
  }finally{rmSync(folder,{recursive:true,force:true});}
});
