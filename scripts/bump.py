#!/usr/bin/env python
"""Bump version across all PaperForge files.

Usage:
    python scripts/bump.py 1.4.12              # specific version, commit + tag only
    python scripts/bump.py patch               # bump patch, commit + tag
    python scripts/bump.py minor               # bump minor, commit + tag
    python scripts/bump.py 2.0.0 --dry-run     # preview only
    python scripts/bump.py patch --no-git      # skip git entirely
"""
import argparse
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# Both root_manifest and plugin_manifest are updated from the canonical __init__.py version —
# never edit version directly in manifest.json. The source of truth is __version__ in __init__.py.
FILES_TO_UPDATE = {
    "__init__": ROOT / "paperforge" / "__init__.py",
    "plugin_manifest": ROOT / "paperforge" / "plugin" / "manifest.json",
    "plugin_package": ROOT / "paperforge" / "plugin" / "package.json",
    "root_package": ROOT / "package.json",
    "root_manifest": ROOT / "manifest.json",
    "daemon_cargo": ROOT / "crates" / "paperforge-daemon" / "Cargo.toml",
}
# versions.json is a map of released version -> minAppVersion; the version
# gate (scripts/check_version_sync.py) requires the canonical version to be
# present, so a bump must add a row here too (reuse the current manifest's
# minAppVersion until the manifest itself is bumped).
VERSIONS_JSON = ROOT / "paperforge" / "plugin" / "versions.json"
ROOT_VERSIONS_JSON = ROOT / "versions.json"


def read_current_version() -> str:
    content = FILES_TO_UPDATE["__init__"].read_text(encoding="utf-8")
    m = re.search(r'__version__\s*=\s*"([^"]+)"', content)
    if not m:
        sys.exit("Cannot find __version__ in __init__.py")
    return m.group(1)


def bump_part(version: str, part: str) -> str:
    parts = [int(x) for x in version.split(".")]
    if part == "major":
        return f"{parts[0] + 1}.0.0"
    elif part == "minor":
        return f"{parts[0]}.{parts[1] + 1}.0"
    else:
        return f"{parts[0]}.{parts[1]}.{parts[2] + 1}"


def update_file(path: Path, old_ver: str, new_ver: str, dry: bool) -> bool:
    content = path.read_text(encoding="utf-8")
    if old_ver not in content:
        print(f"  SKIP {path.name}: version {old_ver} not found")
        return False
    if dry:
        print(f"  WOULD update {path.name}: {old_ver} → {new_ver}")
        return True
    new_content = content.replace(old_ver, new_ver)
    path.write_text(new_content, encoding="utf-8")
    print(f"  {path.name}: {old_ver} → {new_ver}")
    return True


def run(cmd, **kwargs):
    subprocess.run(cmd, cwd=ROOT, check=True, **kwargs)


def main():
    parser = argparse.ArgumentParser(description="One-command PaperForge release bumper")
    parser.add_argument("version", help="New version or bump part (major/minor/patch)")
    parser.add_argument("--ocr-repo", type=Path, default=None, help="Optional PaperForge-ocr checkout to sync ocr-engine.lock.json")
    parser.add_argument("--dry-run", action="store_true", help="Preview only")
    parser.add_argument("--no-git", action="store_true", help="Skip git commit/tag")
    parser.add_argument("--skip-sync", action="store_true", help="Skip lockfiles, technical reference, ci-shards, and version-sync gate")
    args = parser.parse_args()
    old_ver = read_current_version()
    new_ver = args.version if "." in args.version else bump_part(old_ver, args.version)

    print(f"Bump: {old_ver} → {new_ver}")

    for key, path in FILES_TO_UPDATE.items():
        update_file(path, old_ver, new_ver, args.dry_run)

    # versions.json: add `new_ver -> <current minAppVersion>` row so the
    # version-sync gate passes on the tag; manifest.json's minAppVersion is
    # read before it gets rewritten below? No — read it BEFORE updating.
    import json as _json

    manifest = _json.loads(FILES_TO_UPDATE["plugin_manifest"].read_text(encoding="utf-8"))
    min_app = manifest.get("minAppVersion", "1.11.4")
    for vers_path in (VERSIONS_JSON, ROOT_VERSIONS_JSON):
        vj = _json.loads(vers_path.read_text(encoding="utf-8")) if vers_path.exists() else {}
        vj[new_ver] = min_app
        if args.dry_run:
            print(f"  WOULD update {vers_path.name}: {new_ver} → {min_app}")
        else:
            vers_path.write_text(
                _json.dumps(vj, indent=2, ensure_ascii=False) + "\n",
                encoding="utf-8",
            )
            print(f"  {vers_path.relative_to(ROOT)}: {new_ver} → {min_app}")

    if args.dry_run:
        print("\nDry run — no changes made.")
        return

    if args.ocr_repo is not None:
        print(f"Syncing OCR engine lockfile from {args.ocr_repo}...")
        run([sys.executable, "scripts/bump_ocr_engine.py", "--ocr-repo", str(args.ocr_repo)])

    if not args.skip_sync:
        print("Refreshing Cargo.lock, package-lock.json, technical reference, and CI shards...")
        run(["cargo", "metadata", "--format-version=1", "--manifest-path", "crates/paperforge-daemon/Cargo.toml"], stdout=subprocess.DEVNULL)
        npm_cmd = "npm.cmd" if sys.platform == "win32" else "npm"
        run([npm_cmd, "install", "--package-lock-only", "--no-audit", "--no-fund"])
        run([npm_cmd, "--prefix", "paperforge/plugin", "install", "--package-lock-only", "--no-audit", "--no-fund"])
        run([sys.executable, "scripts/build_technical_reference.py"])
        run([sys.executable, "scripts/ci_shard.py", "--write"])
        run([sys.executable, "scripts/check_version_sync.py"])

    if args.no_git:
        print("\nSkipping git — files updated on disk only.")
        return

    # Git add + commit + tag
    staged = [str(FILES_TO_UPDATE[k]) for k in FILES_TO_UPDATE] + [
        str(VERSIONS_JSON),
        str(ROOT_VERSIONS_JSON),
        str(ROOT / "crates" / "paperforge-daemon" / "Cargo.lock"),
        str(ROOT / "package-lock.json"),
        str(ROOT / "paperforge" / "plugin" / "package-lock.json"),
        str(ROOT / "docs" / "PAPERFORGE-TECHNICAL-REFERENCE.md"),
        str(ROOT / "tests" / "ci-shards.json"),
    ]
    if args.ocr_repo is not None:
        staged.append(str(ROOT / "paperforge" / "integrations" / "pfocr" / "ocr-engine.lock.json"))
    run(["git", "add"] + staged)
    run(["git", "commit", "-m", f"bump: {old_ver} -> {new_ver}"])

    # Verify the commit actually has the new version
    try:
        result = subprocess.run(
            ["git", "show", f"HEAD:paperforge/__init__.py"],
            cwd=ROOT, capture_output=True, text=True, check=True,
            encoding="utf-8", errors="replace",
        )
        if new_ver not in result.stdout:
            sys.exit(f"VERIFY FAILED: __init__.py in HEAD does not contain version {new_ver}")
    except subprocess.CalledProcessError:
        sys.exit("VERIFY FAILED: cannot read __init__.py from HEAD")

    run(["git", "tag", "-f", new_ver])
    print(f"Committed and tagged {new_ver}")
    print("Run: git push && git push --tags")


if __name__ == "__main__":
    main()
