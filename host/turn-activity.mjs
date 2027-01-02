import {homedir} from "node:os";
import {isAbsolute, relative, resolve} from "node:path";

// Short labels for the chat's activity line. A tool use gives only its kind plus a file name,
// repo path or web domain: tool commands, search terms, tool results and thinking never leave
// the worker. Assistant prose appears only in the final answer, never as activity.
const targeted = new Map([
  ["Read",["Reading","a file"]], ["Edit",["Editing","a file"]], ["MultiEdit",["Editing","a file"]],
  ["NotebookEdit",["Editing","a file"]], ["Write",["Writing","a file"]], ["WebFetch",["Reading","a web page"]]
]);
const plain = new Map([
  ["Bash","Running a command"], ["PowerShell","Running a command"],
  ["Grep","Searching files"], ["Glob","Searching files"], ["WebSearch","Searching the web"],
  ["Agent","Starting a helper"], ["Task","Starting a helper"], ["Skill","Using a skill"],
  ["TodoWrite","Updating the task list"], ["TaskCreate","Updating the task list"], ["TaskUpdate","Updating the task list"],
  ["StructuredOutput","Writing the answer"]
]);
const secret = new RegExp([
  /(?=[\w-]*\d)[\w-]{20,}/,                                  // long IDs and tokens
  /\b(?:sk|pk|rk|gh[pousr]|xox\w|github_pat)[-_]\w/, /\bAKIA\w/,
  /\w["']?\s*=\s*\S/, /\bbearer\s+\S/,                       // assignments and auth headers
  /(?:password|passphrase|passwd|secret|token|credential|api[ _-]?key)s?["']?(?:\s*:|\s+is\b)/
].map(rule=>rule.source).join("|"),"i");
const localPath = /\b[a-z]:[\\/]|\\\\\w|~[\\/]|file:\/\/|[\\/](?:home|users|root)(?:[\\/]|$)/i;

const oneLine = text => text.replace(/\p{Cf}/gu,"").replace(/[\p{Cc}\s]+/gu," ").trim();
function fileTarget(path,cwd) {
  if (typeof path !== "string" || !path.trim() || path.length > 4096) return "";
  const full = resolve(cwd,path);
  if (!relative(full,homedir())) return "";
  let name = relative(cwd,full).replaceAll("\\","/");
  // Outside the repo, or a path style this system cannot resolve: keep the file name only.
  if (isAbsolute(name) || name.startsWith("../") || localPath.test(name)) name = name.split("/").pop();
  name = oneLine(name);
  if (name.length > 80) name = name.split("/").pop();
  return name.length > 80 || secret.test(name) || localPath.test(name) ? "" : name;
}
function siteTarget(address) {
  let url;
  try { url = new URL(address); } catch { return ""; }
  return /^https?:$/.test(url.protocol) && url.hostname.length <= 80 && !secret.test(url.hostname) ? url.hostname : "";
}
function toolLabel(name,input,cwd) {
  if (typeof name !== "string") return "";
  const [verb,fallback] = targeted.get(name) ?? [];
  if (verb) return verb + " " + ((name === "WebFetch" ? siteTarget(input?.url)
    : fileTarget(input?.file_path ?? input?.notebook_path,cwd)) || fallback);
  return plain.get(name) ?? (name.startsWith("mcp__") ? "Using a connected tool" : "Using a tool");
}
// Returns no labels for anything unknown or malformed; it never throws.
export function turnActivity(event,cwd) {
  try {
    if (event?.type !== "assistant" || !Array.isArray(event.message?.content)) return [];
    return event.message.content.slice(0,8).map(block=>
      block?.type === "tool_use" ? toolLabel(block.name,block.input,cwd) : "").filter(Boolean);
  } catch { return []; }
}
