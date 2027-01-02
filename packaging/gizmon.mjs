import {mkdirSync} from "node:fs";
import {homedir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {launchWindowsPreview} from "./windows-background.mjs";

const directory = join(homedir(), ".gizmon-beta");
mkdirSync(directory, {recursive:true, mode:0o700});
process.env.GIZMON_DB_FILE = join(directory, "stack.db");
const root = fileURLToPath(new URL("../",import.meta.url));
process.chdir(root);
process.argv.splice(2, 0, "--local-claude");
if (process.platform==="win32") {
  const log=await launchWindowsPreview(root,directory,process.argv.slice(2));
  console.log("Starting in the background. Use Quit in Gizmon to stop. Startup log: "+log);
} else {
  await import("../scripts/preview.mjs");
}
