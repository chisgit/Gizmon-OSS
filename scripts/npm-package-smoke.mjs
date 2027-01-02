import {execFileSync} from "node:child_process";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";

const npm=process.env.npm_execpath;
if(!npm) throw Error("Run with npm run test:npm-package.");
const root=fileURLToPath(new URL("../",import.meta.url));
const scratch=mkdtempSync(join(tmpdir(),"gizmon-package-smoke-"));
try{
  const [packed]=JSON.parse(execFileSync(process.execPath,[npm,"pack","--json","--pack-destination",scratch],{cwd:root,encoding:"utf8"}));
  const archive=join(scratch,packed.filename);
  const env={...process.env,npm_config_cache:join(scratch,"cache"),npm_config_audit:"false",npm_config_fund:"false",npm_config_ignore_scripts:"true"};
  for(const action of ["--version","--doctor"]) {
    execFileSync(process.execPath,[npm,"exec","--yes","--package",archive,"--","gizmon",action],{cwd:scratch,env,stdio:"inherit"});
  }
  console.log("Fresh npm exec package and native voice engine verified ("+process.platform+" "+process.arch+").");
}finally{rmSync(scratch,{recursive:true,force:true});}
