"""Build private archives using only named Git blobs from a full commit SHA."""
import argparse
import hashlib
import json
from pathlib import Path
import posixpath
import re
import subprocess
import tempfile
import zipfile

parser = argparse.ArgumentParser()
parser.add_argument("commit")
parser.add_argument("output", type=Path)
args = parser.parse_args()
if not re.fullmatch("[0-9a-f]{40}", args.commit):
    parser.error("Pass the full commit SHA")

root = Path(__file__).resolve().parents[1]
def blob(path):
    return subprocess.check_output(["git", "show", f"{args.commit}:{path}"], cwd=root)

build_inputs = """scripts/build.mjs client/index.html client/style.css client/app.js
worker.js live-lab.js workspace-registry.js workspace-api.js client/workspace.js
client/correlation.js client/markdown.js hosted-claude.js client/hosted-claude.html
client/hosted-claude.js gizmon-pairing.js client/gizmon-connect.html client/references.js
client/local-voice.js packaging/local-references.js""".split()
runtime = """LICENSE package.json package-lock.json RELEASE_VERSION client/stack-order.js
scripts/preview.mjs scripts/local-claude.mjs 
scripts/sqlite.mjs host/local-claude.mjs host/local-voice.mjs host/voice-recognizer.mjs
host/chat-sessions.mjs host/turn-activity.mjs host/chat-images.mjs host/screenshot-evidence.mjs
host/connectors/browser-evidence.mjs host/ORCA-LICENSE.txt docs/local-voice.md
drizzle/meta/_journal.json packaging/gizmon.mjs packaging/windows-background.mjs packaging/README.md""".split()
for entry in json.loads(blob("drizzle/meta/_journal.json"))["entries"]:
    tag = entry["tag"]
    if not re.fullmatch(r"[0-9]{4}_[a-z0-9_]+", tag):
        raise ValueError("Unexpected migration tag")
    runtime.append(f"drizzle/{tag}.sql")

args.output.mkdir(parents=True, exist_ok=True)
with tempfile.TemporaryDirectory() as folder:
    stage = Path(folder)
    for name in build_inputs + runtime:
        file = stage / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(blob(name))
    # The preview imports these two developer integrations by relative path.
    # The standalone distribution owns neither a Git worktree nor a repository.
    for target, source in {
        "scripts/reference-details.mjs": "packaging/no-repository.mjs",
        "scripts/fleet.mjs": "packaging/no-fleet.mjs",
    }.items():
        (stage / target).write_bytes(blob(source))
        runtime.append(target)
    subprocess.run(["node", "scripts/build.mjs", "--private-beta"], cwd=stage, check=True)
    runtime.append("dist/server/index.js")
    checksums = []
    for platform, launcher in [("windows", "gizmon.cmd"), ("linux", "gizmon")]:
        archive = args.output / f"gizmon-{args.commit[:12]}-{platform}.zip"
        files = {name: (stage/name).read_bytes() for name in runtime}
        # Fail the archive build if its launcher has a missing local import.
        for module in ("packaging/gizmon.mjs", "packaging/windows-background.mjs"):
            for imported in re.findall(rb"\b(?:from\s+|import\s*\(\s*)['\"]([.][^'\"]+)['\"]", files[module]):
                target = posixpath.normpath(posixpath.join(posixpath.dirname(module), imported.decode()))
                if target not in files:
                    raise ValueError(f"Missing launcher import {target} in {platform} archive")
        manifest = json.loads(files["package.json"])
        manifest.update(license="MIT", scripts={"start": "node packaging/gizmon.mjs"})
        files["package.json"] = (json.dumps(manifest, indent=2) + "\n").encode()
        files["packaging/" + launcher] = blob("packaging/" + launcher)
        files["SOURCE.json"] = json.dumps(dict(commit=args.commit, platform=platform,
            seed=[], snapshots=[], lockfileSHA256=hashlib.sha256(files["package-lock.json"]).hexdigest()),
            indent=2).encode()
        for name, data in files.items():
            normalized = data.lower().replace(b"\\", b"")
            if any(marker in normalized for marker in (b"example-owner",)):
                raise ValueError(f"Internal repository or Fleet identity in {name}")
        with zipfile.ZipFile(archive, "w") as zip_file:
            for name, data in sorted(files.items()):
                info = zipfile.ZipInfo("gizmon/" + name)
                info.create_system = 3
                info.external_attr = (0o100755 if name == "packaging/gizmon" else 0o100644) << 16
                zip_file.writestr(info, data, compress_type=zipfile.ZIP_DEFLATED)
        checksums.append(f"{hashlib.sha256(archive.read_bytes()).hexdigest()}  {archive.name}")
    (args.output/"SHA256SUMS").write_text("\n".join(checksums)+"\n", encoding="ascii")
