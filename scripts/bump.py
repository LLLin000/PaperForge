#!/usr/bin/env python3
"""Prepare PaperForge release files without committing or tagging."""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PLUGIN = ROOT / "paperforge/plugin"
MANIFEST = PLUGIN / "manifest.json"
VERSION_FILES = (
    MANIFEST,
    PLUGIN / "package.json",
    ROOT / "manifest.json",
    ROOT / "package.json",
    ROOT / "crates/paperforge-daemon/Cargo.toml",
)


def run(*argv: str, stdout: int | None = None) -> None:
    subprocess.run(argv, cwd=ROOT, check=True, stdout=stdout)


def bump_version_content(
    path: Path,
    content: str,
    old: str,
    new: str,
    *,
    bump_min_engine: bool = False,
) -> str:
    """Update only the package version in *content* while preserving decoupled
    fields such as ``minEngineVersion`` (4D version decoupling)."""
    if old == new and not bump_min_engine:
        return content

    name = path.name
    if name == "Cargo.toml":
        updated, count = re.subn(
            rf'(?m)^(version\s*=\s*)"{re.escape(old)}"',
            rf'\1"{new}"',
            content,
            count=1,
        )
        if count == 0:
            raise ValueError(f"version = {old!r} missing from {path}")
        return updated

    if name in ("package.json", "manifest.json"):
        updated, count = re.subn(
            rf'("version"\s*:\s*)"{re.escape(old)}"',
            rf'\1"{new}"',
            content,
            count=1,
        )
        if count == 0 and old != new:
            raise ValueError(f'"version": "{old}" missing from {path}')
        if bump_min_engine and name == "package.json" and '"minEngineVersion"' in updated:
            updated = re.sub(
                r'("minEngineVersion"\s*:\s*)"[^"]+"',
                rf'\1"{new}"',
                updated,
                count=1,
            )
        return updated

    if f'"{old}"' not in content:
        raise ValueError(f'Version "{old}" missing from {path}')
    return content.replace(f'"{old}"', f'"{new}"', 1)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("version", help="Version (e.g. 2.1.11) or bump part (major/minor/patch)")
    parser.add_argument(
        "--bump-min-engine",
        action="store_true",
        help="Also bump plugin package.json minEngineVersion (only for breaking engine changes)",
    )
    parser.add_argument("--dry-run", action="store_true", help="Preview without network or disk writes")
    args = parser.parse_args()

    try:
        manifest_data = json.loads(MANIFEST.read_text(encoding="utf-8"))
        old = manifest_data.get("version") if isinstance(manifest_data, dict) else None
    except (OSError, json.JSONDecodeError) as exc:
        raise SystemExit(f"Cannot read version from {MANIFEST}: {exc}") from exc
    if not isinstance(old, str) or not old.strip():
        raise SystemExit(f"Cannot read version from {MANIFEST}")
    old = old.strip()
    new = args.version
    parts = ("major", "minor", "patch")
    if new in parts:
        idx = parts.index(new)
        numbers = list(map(int, re.split(r"-|a|b|rc", old, maxsplit=1)[0].split(".")))
        numbers[idx:] = [numbers[idx] + 1, *([0] * (2 - idx))]
        new = ".".join(map(str, numbers))
    if not re.fullmatch(r"\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?", new):
        parser.error("expected SemVer X.Y.Z or X.Y.Z-{alpha|beta|rc}.N")

    files = {path: path.read_text(encoding="utf-8") for path in VERSION_FILES}
    updated_files: dict[Path, str] = {}
    for path, content in files.items():
        try:
            updated_files[path] = bump_version_content(
                path,
                content,
                old,
                new,
                bump_min_engine=bool(args.bump_min_engine),
            )
        except ValueError as exc:
            raise SystemExit(str(exc)) from exc
    min_app = json.loads(files[MANIFEST])["minAppVersion"]
    versions = {
        path: {**json.loads(path.read_text(encoding="utf-8")), new: min_app}
        for path in (ROOT / "versions.json", PLUGIN / "versions.json")
    }
    print(f"PaperForge: {old} → {new}", flush=True)
    if args.dry_run:
        for path in (*files, *versions):
            print(f"  {path.relative_to(ROOT)}")
        return
    if old != new or args.bump_min_engine:
        for path, updated in updated_files.items():
            path.write_text(updated, encoding="utf-8")
    for path, mapping in versions.items():
        path.write_text(json.dumps(mapping, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    run(
        "cargo",
        "metadata",
        "--format-version=1",
        "--manifest-path",
        "crates/paperforge-daemon/Cargo.toml",
        stdout=subprocess.DEVNULL,
    )
    npm = "npm.cmd" if sys.platform == "win32" else "npm"
    for prefix in ([], ["--prefix", str(PLUGIN)]):
        run(npm, *prefix, "install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund")
    if (ROOT / "scripts/build_technical_reference.py").exists():
        run(sys.executable, "scripts/build_technical_reference.py")
    run(npm, "run", "build")
    run(sys.executable, "scripts/check_version_sync.py")
    if (ROOT / "scripts/preflight.py").exists():
        run(sys.executable, "scripts/preflight.py", "--fix")
    print(f"Prepared {new}. Add release notes and open a PR; tag its green merge commit.")


if __name__ == "__main__":
    main()
