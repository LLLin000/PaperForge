#!/usr/bin/env python3
"""Version consistency gate script (Zero-Python Rust Core layout).

Checks that all version declarations across the codebase match
the canonical version in ``paperforge/plugin/manifest.json``.

Declaration locations checked:
1. paperforge/plugin/manifest.json (canonical source of truth)
2. manifest.json (root Obsidian plugin manifest)
3. paperforge/plugin/versions.json & versions.json
4. crates/paperforge-daemon/Cargo.toml
5. paperforge/plugin/package.json
6. package.json (root)
7. paperforge/plugin/main.js (version fallback strings, when built)

Exit code: 0 if all match, 1 if any mismatch.
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent


def get_canonical_version() -> str:
    """Read canonical version from paperforge/plugin/manifest.json."""
    manifest_path = REPO_ROOT / "paperforge" / "plugin" / "manifest.json"
    try:
        data = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, FileNotFoundError) as exc:
        print(f"[FAIL] Cannot read paperforge/plugin/manifest.json: {exc}")
        sys.exit(1)
    ver = data.get("version") if isinstance(data, dict) else None
    if not isinstance(ver, str) or not ver.strip():
        print("[FAIL] Missing or invalid 'version' in paperforge/plugin/manifest.json")
        sys.exit(1)
    return ver.strip()


def check_json_version(rel_path: str, canonical: str) -> list[str]:
    errors: list[str] = []
    path = REPO_ROOT / rel_path
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        ver = data.get("version") if isinstance(data, dict) else None
        if ver != canonical:
            errors.append(f'  {rel_path}: version = "{ver}" (expected "{canonical}")')
    except (json.JSONDecodeError, FileNotFoundError) as exc:
        errors.append(f"  {rel_path}: failed to read — {exc}")
    return errors


def check_versions_json(canonical: str) -> list[str]:
    errors: list[str] = []
    plugin_path = REPO_ROOT / "paperforge" / "plugin" / "versions.json"
    root_path = REPO_ROOT / "versions.json"
    plugin_data = None
    root_data = None
    try:
        plugin_data = json.loads(plugin_path.read_text(encoding="utf-8"))
        if canonical not in plugin_data:
            errors.append(f'  paperforge/plugin/versions.json: missing entry for version "{canonical}"')
    except (json.JSONDecodeError, FileNotFoundError) as exc:
        errors.append(f"  paperforge/plugin/versions.json: failed to read — {exc}")
    try:
        root_data = json.loads(root_path.read_text(encoding="utf-8"))
        if canonical not in root_data:
            errors.append(f'  versions.json: missing entry for version "{canonical}"')
    except (json.JSONDecodeError, FileNotFoundError) as exc:
        errors.append(f"  versions.json: failed to read — {exc}")
    if plugin_data is not None and root_data is not None and plugin_data != root_data:
        errors.append("  versions.json (root) disagrees with paperforge/plugin/versions.json")
    return errors


def check_rust_daemon(canonical: str) -> list[str]:
    errors: list[str] = []
    cargo_path = REPO_ROOT / "crates" / "paperforge-daemon" / "Cargo.toml"
    if not cargo_path.exists():
        errors.append("  crates/paperforge-daemon/Cargo.toml: not found")
        return errors
    content = cargo_path.read_text(encoding="utf-8")
    m = re.search(r'^version\s*=\s*"([^"]+)"', content, re.MULTILINE)
    if not m:
        errors.append("  crates/paperforge-daemon/Cargo.toml: missing package version")
    elif m.group(1) != canonical:
        errors.append(
            f'  crates/paperforge-daemon/Cargo.toml: version = "{m.group(1)}" (expected "{canonical}")'
        )
    return errors


def check_main_js(canonical: str) -> list[str]:
    errors: list[str] = []
    path = REPO_ROOT / "paperforge" / "plugin" / "main.js"
    if not path.exists():
        # Built at release/CI time (untracked per Obsidian community guidelines).
        return errors
    content = path.read_text(encoding="utf-8")
    # Find hardcoded version strings in fallback patterns
    fallback_pattern = re.compile(r"['\"](\d+\.\d+\.\d+\w*)['\"]")
    for i, line in enumerate(content.splitlines(), 1):
        stripped = line.strip()
        # Skip comments and non-fallback lines
        if "manifest.version" not in stripped and "this.manifest" not in stripped:
            continue
        for m in fallback_pattern.finditer(stripped):
            found = m.group(1)
            if found == canonical:
                continue
            errors.append(
                f'  paperforge/plugin/main.js:{i}: hardcoded version "{found}"'
                f' (expected "{canonical}" or dynamic from manifest)'
            )
    return errors


def main() -> int:
    canonical = get_canonical_version()
    print(f"Canonical version: {canonical}")
    print()

    checks: list[tuple[str, list[str]]] = [
        ("paperforge/plugin/manifest.json", check_json_version("paperforge/plugin/manifest.json", canonical)),
        ("manifest.json", check_json_version("manifest.json", canonical)),
        ("paperforge/plugin/versions.json & versions.json", check_versions_json(canonical)),
        ("crates/paperforge-daemon/Cargo.toml", check_rust_daemon(canonical)),
        ("paperforge/plugin/package.json", check_json_version("paperforge/plugin/package.json", canonical)),
        ("package.json", check_json_version("package.json", canonical)),
        ("paperforge/plugin/main.js (fallback strings)", check_main_js(canonical)),
    ]

    total_errors = 0
    for label, errors in checks:
        if not errors:
            print(f"[PASS] {label}")
        else:
            print(f"[FAIL] {label}")
            for e in errors:
                print(e)
            total_errors += len(errors)

    print()
    if total_errors == 0:
        print("All version declarations are consistent.")
        return 0
    else:
        print(f"Found {total_errors} version mismatch(es).")
        return 1


if __name__ == "__main__":
    sys.exit(main())
