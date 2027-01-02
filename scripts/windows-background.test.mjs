import test from "node:test";
import assert from "node:assert/strict";
import {copyFile,mkdir,mkdtemp,readFile,realpath,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {pathToFileURL} from "node:url";
import {setTimeout as delay} from "node:timers/promises";

test("detached preview preserves working folder, args and distinct log paths",async()=>{
  const root=await mkdtemp(join(tmpdir(),"gizmon-hidden-preview-"));
  const directory=join(root,"data");
  try {
    await mkdir(join(root,"packaging"));
    await mkdir(join(root,"scripts"));
    const module=join(root,"packaging","windows-background.mjs");
    await copyFile(new URL("../packaging/windows-background.mjs",import.meta.url),module);
    await writeFile(join(root,"scripts","preview.mjs"),'console.log(JSON.stringify({cwd:process.cwd(),args:process.argv.slice(2),preload:process.execArgv,marker:!!process.env.GIZMON_WINDOWS_BACKGROUND_LOG}));');
    const {launchWindowsPreview}=await import(pathToFileURL(module));
    const args=["--local-claude","--port","0"];
    const first=await launchWindowsPreview(root,directory,args);
    const second=await launchWindowsPreview(root,directory,args);
    assert.notEqual(first,second);
    for(const log of [first,second]){
      let content="";
      for(let attempt=0;attempt<100;attempt++){
        content=await readFile(log,"utf8");
        if(content.trim().endsWith("}")) break;
        await delay(50);
      }
      const result=JSON.parse(content);
      assert.equal(await realpath(result.cwd),await realpath(root));
      assert.deepEqual(result.args,args);
      if(process.platform==="win32"){
        assert.equal(result.marker,false);
        assert.equal(result.preload.includes("--import"),false);
      }
    }
  } finally {
    await rm(root,{recursive:true,force:true,maxRetries:20,retryDelay:50});
  }
});
