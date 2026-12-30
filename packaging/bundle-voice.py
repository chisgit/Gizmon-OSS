"""Stage the locked speech engine in a native full-beta ZIP; never bundle model weights."""
import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import platform
import re
import shutil
import stat
import subprocess
import tempfile
import zipfile

TARGETS = {
    ("Windows", "amd64"): ("windows", "x64", "win32-x64-cpu-vulkan", "win32-x64"),
    ("Linux", "x86_64"): ("linux", "x64", "linux-x64-cpu-vulkan", "linux-x64"),
}
MANIFEST = "gizmon/SOURCE.json"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def safe_names(package):
    names = set()
    for entry in package.infolist():
        name = entry.filename
        parts = PurePosixPath(name).parts
        require(len(parts) >= 2 and parts[0] == "gizmon" and ".." not in parts
                and "\\" not in name and ":" not in name
                and not stat.S_ISLNK(entry.external_attr >> 16), f"Unsafe base entry: {name}")
        require(name.lower() not in names, f"Duplicate base entry: {name}")
        require(not name.startswith("gizmon/node_modules/"), "Expected a base archive without dependencies")
        names.add(name.lower())


def native_npm(app):
    npm = shutil.which("npm.cmd" if os.name == "nt" else "npm")
    if not npm:
        raise RuntimeError("Build requires npm. End users of the full ZIP do not need it.")
    subprocess.run([npm, "ci", "--omit=dev", "--include=optional", "--ignore-scripts",
                    "--no-audit", "--no-fund"], cwd=app, check=True)


def info(name):
    entry = zipfile.ZipInfo(name)
    entry.create_system = 3
    entry.external_attr = 0o100644 << 16
    entry.compress_type = zipfile.ZIP_DEFLATED
    return entry


def packages(app, lockfile, native_recognizer, native_ffi):
    # Keep the complete license/notices supplied by npm within each package.
    names = [
        "transcribe-cpp", f"@transcribe-cpp/{native_recognizer}",
        "koffi", f"@koromix/koffi-{native_ffi}",
    ]
    manifests = {}
    files = {}
    for name in names:
        root = app / "node_modules" / name
        manifest = json.loads((root / "package.json").read_text(encoding="utf-8"))
        locked = lockfile["packages"][f"node_modules/{name}"]
        require(manifest["name"] == name and manifest["version"] == locked["version"],
                f"Installed package does not match the lockfile: {name}")
        require(manifest["license"] == "MIT" and locked["integrity"].startswith("sha512-"),
                f"Unexpected license or missing strict integrity for {name}")
        manifests[name] = {key: locked[key] for key in ("version", "integrity")}
        for path in sorted(root.rglob("*")):
            require(not path.is_symlink(), f"Unexpected link in {name}")
            if path.is_file():
                relative = path.relative_to(app)
                require(not any(part == ".env" or part.startswith(".env.")
                                or part.endswith((".gguf", ".key", ".pem"))
                                for part in relative.parts), f"Unexpected sensitive file in {name}")
                files[f"gizmon/{relative.as_posix()}"] = path
    return manifests, files


def build(source, output_dir, target):
    target_os, arch, native_recognizer, native_ffi = target
    with zipfile.ZipFile(source) as base, tempfile.TemporaryDirectory(prefix="gizmon-full-") as scratch:
        safe_names(base)
        require(base.testzip() is None, "Corrupt base archive")
        provenance = json.loads(base.read(MANIFEST))
        require(provenance["platform"] == target_os, "Build on the same OS as the base archive")
        commit = provenance["commit"]
        require(re.fullmatch(r"[0-9a-f]{40}", commit), "Invalid source commit")
        require(provenance["seed"] == [] and provenance["snapshots"] == [], "Base archive contains data")
        raw_lock = base.read("gizmon/package-lock.json")
        require(hashlib.sha256(raw_lock).hexdigest() == provenance["lockfileSHA256"], "Lockfile digest mismatch")
        app = Path(scratch)
        for file in ("package.json", "package-lock.json"):
            (app / file).write_bytes(base.read("gizmon/" + file))
        native_npm(app)
        manifests, bundled = packages(app, json.loads(raw_lock), native_recognizer, native_ffi)
        provenance["architecture"] = arch
        provenance["voice"] = {"modelBundled": False, "packages": manifests}

        output_dir.mkdir(parents=True, exist_ok=True)
        output = output_dir / f"gizmon-{commit[:12]}-{target_os}-{arch}-full.zip"
        if output.exists():
            raise FileExistsError(output)
        with tempfile.TemporaryDirectory(prefix="write-", dir=output_dir) as staging:
            temporary = Path(staging) / output.name
            with zipfile.ZipFile(temporary, "w") as full:
                for member in base.infolist():
                    data = (json.dumps(provenance, indent=2) + "\n").encode() if member.filename == MANIFEST \
                        else base.read(member)
                    full.writestr(member, data)
                for name, file in sorted(bundled.items()):
                    full.writestr(info(name), file.read_bytes())
            with zipfile.ZipFile(temporary) as full:
                require(full.testzip() is None, "Corrupt full archive")
            os.replace(temporary, output)
        digest = hashlib.sha256(output.read_bytes()).hexdigest()
        output.with_suffix(".zip.sha256").write_text(f"{digest}  {output.name}\n", encoding="ascii")
        print(f"{digest}  {output.name} ({output.stat().st_size} bytes)")
        return output


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("base", type=Path, help="Verified base ZIP produced by packaging/build.py")
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    target = TARGETS.get((platform.system(), platform.machine().lower()))
    if not target:
        parser.error("Full voice archive builds currently require a native Windows x64 or Linux x64 host")
    build(args.base, args.output, target)


if __name__ == "__main__":
    main()
