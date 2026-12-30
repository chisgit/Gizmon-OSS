import {mkdirSync} from "node:fs";
import {homedir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";

const directory = join(homedir(), ".gizmon-beta");
mkdirSync(directory, {recursive:true, mode:0o700});
process.env.GIZMON_DB_FILE = join(directory, "stack.db");
process.chdir(fileURLToPath(new URL("../", import.meta.url)));
process.argv.splice(2, 0, "--local-claude");
await import("../scripts/preview.mjs");
