"""Build a local, ad-hoc-signed .app with the current checkout's runtime."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import plistlib
import shutil
import struct
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parent.parent
MACOS = ROOT / "macos"
RUNTIME_TYPES = {
    "bin": {".mjs"},
    "public": {".html", ".js", ".css", ".png", ".svg", ".json", ".txt", ".yaml", ".webmanifest"},
    "worker": {".js", ".mjs"},
    "scripts": {".js", ".mjs", ".jxa", ".py", ".sb"},
    "licenses": {".txt"},
}


def package_files():
    for name in ["LICENSE", "package.json", "package-lock.json", "检查和恢复登录.command"]:
        yield ROOT / name
    for directory, types in RUNTIME_TYPES.items():
        for file in sorted((ROOT / directory).rglob("*")):
            if file.suffix in types and file.is_file() and not any(
                part.startswith(".") for part in file.relative_to(ROOT).parts
            ):
                yield file
    # Ship only the Node packages used to run the local edition.
    locked = json.loads((ROOT / "package-lock.json").read_text())["packages"]
    needed = {"proper-lockfile", "playwright-core"}
    included = set()
    while needed:
        name = min(needed)
        needed.remove(name)
        included.add(name)
        dependency = ROOT / "node_modules" / name
        manifest = json.loads((dependency / "package.json").read_text())
        entry = locked["node_modules/" + name]
        if manifest["version"] != entry["version"]:
            raise SystemExit(f"Dependency mismatch for {name}. Run npm ci.")
        needed.update(set(entry.get("dependencies", {})) - included)
        yield from sorted(file for file in dependency.rglob("*") if file.is_file())


def write_runtime(resources):
    runtime = resources / "runtime"
    digest = hashlib.sha256()
    for file in package_files():
        if file.resolve() != file:
            raise SystemExit(f"Cannot include symlink in runtime: {file}")
        relative = file.relative_to(ROOT)
        target = runtime / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        content = file.read_bytes()
        target.write_bytes(content)
        target.chmod(0o755 if os.access(file, os.X_OK) else 0o644)
        digest.update(relative.as_posix().encode() + b"\0" + hashlib.sha256(content).digest())
    (resources / "build.json").write_text(json.dumps({
        "runtimeSHA256": digest.hexdigest(),
        "configuredProject": None,
    }, ensure_ascii=False))
    shutil.copy2(MACOS / "start-office.cjs", resources / "start-office.cjs")
    shutil.copy2(ROOT / "scripts/workspace-sandbox.sb", resources / "workspace-sandbox.sb")


def write_icon(destination, temp):
    # Keep the full-resolution artwork and leave the standard 100-pixel margin for the Dock.
    # Render directly from the vector so the large Mac icon is independent of the web PNG palette.
    art = (ROOT / "public/icons/icon.svg").read_text()
    svg = temp / "Dock.svg"
    svg.write_text(art.replace('viewBox="0 0 128 128"', 'viewBox="-15.534 -15.534 159.068 159.068"'))
    source = temp / "icon-1024.png"
    subprocess.run(["sips", "-s", "format", "png", str(svg), "--out", str(source)],
                   check=True, stdout=subprocess.DEVNULL)
    records = []
    for pixels, kind in [(16, b"icp4"), (32, b"icp5"), (64, b"icp6"), (128, b"ic07"),
                         (256, b"ic08"), (512, b"ic09"), (1024, b"ic10")]:
        image = source
        if pixels != 1024:
            image = temp / f"icon-{pixels}.png"
            subprocess.run(["sips", "-z", str(pixels), str(pixels), str(source), "--out", str(image)],
                           check=True, stdout=subprocess.DEVNULL)
        data = image.read_bytes()
        records.append(kind + struct.pack(">I", len(data) + 8) + data)
    content = b"".join(records)
    destination.write_bytes(b"icns" + struct.pack(">I", len(content) + 8) + content)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=ROOT / "release/Agent Office.app")
    parser.add_argument(
        "--bundle-node",
        type=Path,
        default=None,
        help="Optional path to a Node.js executable to copy into Contents/Resources/bin/node",
    )
    args = parser.parse_args()
    output = args.output.expanduser().absolute()
    if output.exists() or output.is_symlink() or output.suffix != ".app":
        parser.error("Choose an unused .app output path")
    bundled_node = None
    if args.bundle_node is not None:
        bundled_node = args.bundle_node.expanduser().resolve()
        if not bundled_node.is_file() or not os.access(bundled_node, os.X_OK):
            parser.error("--bundle-node must point to an executable Node.js binary")
    node = shutil.which("node")
    if node is None:
        parser.error("Install Node.js 22.19 or later and run npm ci in this checkout")
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".office-build-", dir=output.parent) as scratch:
        temp = Path(scratch)
        app = temp / "Agent Office.app"
        contents = app / "Contents"
        resources = contents / "Resources"
        resources.mkdir(parents=True)
        (contents / "MacOS").mkdir()
        write_runtime(resources)
        bundled_target = None
        if bundled_node is not None:
            bundled_target = resources / "bin" / "node"
            bundled_target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(bundled_node, bundled_target)
            bundled_target.chmod(0o755)
        write_icon(resources / "AgentOffice.icns", temp)
        package = json.loads((ROOT / "package.json").read_text())
        with (contents / "Info.plist").open("wb") as target:
            plistlib.dump({
                "CFBundleIdentifier": "local.agentoffice.desktop",
                "CFBundleName": "Agent Office", "CFBundleDisplayName": "Agent Office",
                "CFBundleExecutable": "OfficeWindow", "CFBundleIconFile": "AgentOffice.icns",
                "CFBundlePackageType": "APPL", "CFBundleShortVersionString": package["version"],
                "CFBundleVersion": package["version"], "CFBundleDevelopmentRegion": "zh_CN",
                "LSMinimumSystemVersion": "13.0", "NSHighResolutionCapable": True,
                "NSPrincipalClass": "NSApplication", "OfficeNodePath": node,
                "NSDocumentsFolderUsageDescription": "使用你在「文稿」中选择的专用工作区。",
                "NSDownloadsFolderUsageDescription": "打开你放在「下载」里的 Agent Office 和选定的项目文件。",
                "NSAppTransportSecurity": {"NSAllowsLocalNetworking": True},
            }, target)
        arch = os.uname().machine
        target = f"{arch}-apple-macosx13.0"
        subprocess.run(["xcrun", "clang", "-target", target, "-O2", "-c", str(MACOS / "WorkspaceSandbox.c"),
                        "-o", str(temp / "WorkspaceSandbox.o")], check=True)
        subprocess.run(["xcrun", "swiftc", "-O", "-target", target,
                        "-module-cache-path", str(temp / "modules"), "-import-objc-header", str(MACOS / "WorkspaceSandbox.h"),
                        str(MACOS / "OfficeWindow.swift"),
                        str(MACOS / "DocumentsWorkspace.swift"), str(temp / "WorkspaceSandbox.o"),
                        "-o", str(contents / "MacOS/OfficeWindow")], check=True)
        if bundled_target is not None:
            subprocess.run(["codesign", "--force", "--sign", "-", str(bundled_target)], check=True)
        subprocess.run(["codesign", "--force", "--sign", "-", str(app)], check=True)
        subprocess.run(["codesign", "--verify", "--deep", "--strict", str(app)], check=True)
        app.rename(output)
    print(output)


if __name__ == "__main__":
    main()
