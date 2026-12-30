import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { createHash, createPublicKey } from "node:crypto";
import { existsSync } from "node:fs";
import { referenceSource } from "../packaging/local-references.js";

const root = new URL("../", import.meta.url);
const read = (path) => readFile(new URL(path, root), "utf8");
const [html, css, js, server, lab, registry, workspaceApi, workspaceUi, correlation, markdown, hosted, hostedHtml, hostedUi, pairingServer, pairingHtml] = await Promise.all(
  ["client/index.html", "client/style.css", "client/app.js", "worker.js", "live-lab.js", "workspace-registry.js", "workspace-api.js", "client/workspace.js", "client/correlation.js", "client/markdown.js", "hosted-claude.js", "client/hosted-claude.html", "client/hosted-claude.js", "gizmon-pairing.js", "client/gizmon-connect.html"].map(read)
);
const defaultWorkerKey = "MCowBQYDK2VwAyEAxGxSgiIPAsMG7lTPdff5Pvv14AHzmHbUw76ylz8OflU=";
const workerKey = process.env.GIZMON_WORKER_PUBLIC_KEY?.trim() ?? defaultWorkerKey;
try {
  const key = createPublicKey({ key: Buffer.from(workerKey,"base64"), format:"der", type:"spki" });
  if (key.asymmetricKeyType !== "ed25519" || key.export({format:"der",type:"spki"}).toString("base64") !== workerKey)
    throw Error("Invalid public key.");
} catch {
  throw Error("GIZMON_WORKER_PUBLIC_KEY must be a base64 DER Ed25519 public key.");
}
const labSource = lab.replace("__GIZMON_WORKER_PUBLIC_KEY__",workerKey);
async function readSeed() {
  const [decisionJson, indexJson] = await Promise.all(["data/decisions.json", "data/index.json"].map(read));
  const guide = JSON.parse(await read("data/stack-guide.json"));
  const index = JSON.parse(indexJson).map(({ id, title, provenance, related }) => ({
    id, title, prompt: title, status: "indexed",
    ...guide[id],
    context: id === "05" ? "The experimental laboratory was approved in principle. It remains the FIFO cursor in the Codex pack and was still pending at that checkpoint. " + guide[id].context : guide[id].context,
    source: "Gizmon Codex pack · stack.json · " + provenance,
    related
  }));
  const seed = [...JSON.parse(decisionJson), ...index];
  const ids = new Set(seed.map(record => record.id));
  if (ids.size !== seed.length || index.length !== 202 || seed.some(record =>
    [...record.related, ...(record.parent ? [record.parent] : [])].some(id => !ids.has(id))
  )) throw new Error("Seed IDs and relationships must resolve without duplicates.");
  return seed;
}
const privateBeta = process.argv.includes("--private-beta");
const seed = privateBeta ? [] : await readSeed();

const devMode = !privateBeta && process.env.GIZMON_DEV === "1";
const devBuildId = String(Date.now());
// Dev-only: poll a build id and reload the page when it changes. External script satisfies the Site's same-origin CSP.
const devReload = '<script src="/__dev/reload.js"></script>';
const devReloadSource = '(()=>{let id=null;setInterval(async()=>{try{const r=await fetch("/__dev/build-id",{cache:"no-store"});const t=await r.text();if(id&&t!==id)location.reload();id=t}catch{}},1000)})();';
const files = {
  "/": { type: "text/html", body: devMode ? html.replace("</body>", devReload + "</body>") : html },
  "/connect-claude": {type:"text/html",body:pairingHtml},
  "/hosted-claude": {type:"text/html",body:hostedHtml},
  "/hosted-claude.js": {type:"text/javascript",body:hostedUi},
  "/style.css": { type: "text/css", body: css },
  "/app.js": { type: "text/javascript", body: registry + "\n" + correlation + "\n" + markdown + "\n" + (await read("client/stack-order.js")).replace("export function stackInventory","function stackInventory") + "\n" + js + "\n" + referenceSource(await read("client/references.js"),privateBeta) + "\n" + await read("client/local-voice.js") + "\n" + workspaceUi }
};

// Each published UI change gets an immutable root-level /vN path; / stays current.
// Increment RELEASE_VERSION before the next Site publication.
async function addReleasePages() {
  const releaseVersion = (await read("RELEASE_VERSION")).trim();
  if (!/^\d+$/.test(releaseVersion)) throw new Error("RELEASE_VERSION must be a positive integer.");
  const releaseName = "v" + releaseVersion;
  const releaseDir = new URL("releases/" + releaseName + "/", root);
  const appSource = files["/app.js"].body;
  const releaseDigest = createHash("sha256").update([html, css, appSource].map(text => text.replace(/\r\n/g, "\n")).join("\0")).digest("hex");
  const releaseManifestUrl = new URL("release.json", releaseDir);
  if (devMode) {
    // Dev builds never create or check release folders, so no version bump is needed.
    files["/__dev/build-id"] = { type: "text/plain", body: devBuildId };
    files["/__dev/reload.js"] = { type: "text/javascript", body: devReloadSource };
  } else if (existsSync(new URL("index.html", releaseDir))) {
    const prior = JSON.parse(await readFile(releaseManifestUrl, "utf8"));
    if (prior.digest !== releaseDigest) throw new Error("UI source changed. Increment RELEASE_VERSION before building this release.");
  } else {
    await mkdir(releaseDir, { recursive: true });
    const releaseHtml = html.replace('href="/style.css"', 'href="/' + releaseName + '/style.css"')
      .replace('src="/app.js"', 'src="/' + releaseName + '/app.js"');
    await Promise.all([
      writeFile(new URL("index.html", releaseDir), releaseHtml),
      writeFile(new URL("style.css", releaseDir), css),
      writeFile(new URL("app.js", releaseDir), appSource),
      writeFile(releaseManifestUrl, JSON.stringify({ version: releaseName, digest: releaseDigest }, null, 2) + "\n")
    ]);
  }
  await mkdir(new URL("releases/", root), { recursive: true });
  const releaseNames = await readdir(new URL("releases/", root));
  for (const name of releaseNames.filter(name => /^v\d+$/.test(name))) {
    const base = "/" + name;
    const dir = new URL("releases/" + name + "/", root);
    const versionPage = await readFile(new URL("index.html", dir), "utf8");
    files[base] = { type: "text/html", body: versionPage };
    files[base + "/"] = files[base];
    files[base + "/style.css"] = { type: "text/css", body: await readFile(new URL("style.css", dir), "utf8") };
    files[base + "/app.js"] = { type: "text/javascript", body: await readFile(new URL("app.js", dir), "utf8") };
  }
}
if (!privateBeta) await addReleasePages();
await mkdir(new URL("dist/server/", root), { recursive: true });
await writeFile(new URL("dist/server/index.js", root),
  "const files = " + JSON.stringify(files) + ";\nconst seed = " + JSON.stringify(seed) + ";\n" + registry + "\n" + labSource + "\n" + workspaceApi + "\n" + hosted + "\n" + pairingServer + "\n" + server);
