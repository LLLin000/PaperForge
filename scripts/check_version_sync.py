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
8. Companion binary pins (`companion-bins.ts` <-> `AGENTS.md` <-> `ocr_upgrade_eval.rs` & `ocr-engine.lock.json`)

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


def check_companion_pins() -> list[str]:
    """Verify companion-bins.ts defaultTags stay synced with AGENTS.md and ocr_upgrade_eval.rs."""
    errors: list[str] = []
    companion_ts = REPO_ROOT / "paperforge" / "plugin" / "src" / "services" / "companion-bins.ts"
    if not companion_ts.exists():
        return ["  paperforge/plugin/src/services/companion-bins.ts: not found"]

    ts_text = companion_ts.read_text(encoding="utf-8")
    companion_tags: dict[str, str] = {}
    for name in ("paperforge-embed", "paperforge-ocr-rs", "paperforge-fetch", "paperforge-trans"):
        m = re.search(
            rf'"{re.escape(name)}"\s*:\s*\{{.*?defaultTag\s*:\s*"(v\d+\.\d+\.\d+[^"]*)"',
            ts_text,
            flags=re.DOTALL,
        )
        if not m:
            errors.append(
                f"  companion-bins.ts: missing defaultTag for {name}"
            )
        else:
            companion_tags[name] = m.group(1)

    ocr_tag = companion_tags.get("paperforge-ocr-rs")
    if ocr_tag:
        expected_ocr_ver = ocr_tag.lstrip("v")
        ocr_eval_rs = REPO_ROOT / "crates" / "paperforge-daemon" / "src" / "ocr_upgrade_eval.rs"
        if not ocr_eval_rs.exists():
            errors.append("  crates/paperforge-daemon/src/ocr_upgrade_eval.rs: not found")
        else:
            rs_text = ocr_eval_rs.read_text(encoding="utf-8")
            m = re.search(
                r'const\s+CURRENT_OCR_ENGINE_VERSION\s*:\s*&str\s*=\s*"([^"]+)"',
                rs_text,
            )
            if not m:
                errors.append(
                    "  crates/paperforge-daemon/src/ocr_upgrade_eval.rs: missing CURRENT_OCR_ENGINE_VERSION"
                )
            elif m.group(1) != expected_ocr_ver:
                errors.append(
                    f'  crates/paperforge-daemon/src/ocr_upgrade_eval.rs: CURRENT_OCR_ENGINE_VERSION = "{m.group(1)}" '
                    f'(expected "{expected_ocr_ver}" from companion-bins.ts {ocr_tag})'
                )

        lock_json = REPO_ROOT / "paperforge" / "integrations" / "pfocr" / "ocr-engine.lock.json"
        if lock_json.exists():
            try:
                lock_data = json.loads(lock_json.read_text(encoding="utf-8"))
                lock_ver = lock_data.get("version") if isinstance(lock_data, dict) else None
                if lock_ver != expected_ocr_ver:
                    errors.append(
                        f'  paperforge/integrations/pfocr/ocr-engine.lock.json: version = "{lock_ver}" '
                        f'(expected "{expected_ocr_ver}" from companion-bins.ts {ocr_tag})'
                    )
            except (json.JSONDecodeError, OSError) as exc:
                errors.append(f"  paperforge/integrations/pfocr/ocr-engine.lock.json: failed to read — {exc}")

    agents_md = REPO_ROOT / "AGENTS.md"
    if not agents_md.exists():
        errors.append("  AGENTS.md: not found")
    else:
        agents_text = agents_md.read_text(encoding="utf-8")
        for name, expected_tag in companion_tags.items():
            matches = list(
                re.finditer(rf"\b{re.escape(name)}\s+(v\d+\.\d+\.\d+[^\s`\),;]*)", agents_text)
            )
            if not matches:
                errors.append(
                    f"  AGENTS.md: missing pinned version reference for `{name} {expected_tag}`"
                )
                continue
            for m in matches:
                found_tag = m.group(1)
                if found_tag != expected_tag:
                    lineno = agents_text[: m.start()].count("\n") + 1
                    errors.append(
                        f"  AGENTS.md:{lineno}: `{name} {found_tag}` disagrees with companion-bins.ts `{expected_tag}`"
                    )

    return errors


ALLOWED_RELEASE_TIERS = {"major", "minor", "patch"}
ALLOWED_GUIDE_IMAGES = {"hub", "reader", "ocr", "ai"}
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
SEMVER_BASE_RE = re.compile(r"^v?(\d+)\.(\d+)\.(\d+)(?:[-.]?[0-9A-Za-z.-]+)?$")


def _expected_release_tier(version: str) -> str | None:
    m = SEMVER_BASE_RE.fullmatch(version.strip())
    if not m:
        return None
    minor, patch = int(m.group(2)), int(m.group(3))
    if minor == 0 and patch == 0:
        return "major"
    if patch == 0:
        return "minor"
    return "patch"


def _base_semver(version: str) -> str | None:
    m = SEMVER_BASE_RE.fullmatch(version.strip())
    if not m:
        return None
    return f"{int(m.group(1))}.{int(m.group(2))}.{int(m.group(3))}"


def check_release_notes_contract(canonical: str) -> list[str]:
    """Enforce the X.Y.Z release-notes contract on release-notes.json:
    - `major` (X.0.0) & `minor` (X.Y.0): must provide >= 2 illustrated `highlights`
      (non-empty title, desc, and valid image key or data URI).
    - `patch` (X.Y.Z, Z > 0): must provide >= 1 concise text item (no images required).
    """
    errors: list[str] = []
    rn_path = REPO_ROOT / "paperforge" / "plugin" / "src" / "release-notes.json"
    try:
        data = json.loads(rn_path.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, FileNotFoundError) as exc:
        return [f"  paperforge/plugin/src/release-notes.json: failed to read — {exc}"]

    versions = data.get("versions") if isinstance(data, dict) else None
    if not isinstance(versions, list) or not versions:
        return ["  release-notes.json: 'versions' must be a non-empty list"]

    base_canonical = _base_semver(canonical)
    if not base_canonical:
        return [f"  release-notes.json: cannot parse base SemVer from canonical '{canonical}'"]

    matched_entry = None
    for idx, entry in enumerate(versions):
        if not isinstance(entry, dict):
            errors.append(f"  release-notes.json[{idx}]: entry must be an object")
            continue
        ver = str(entry.get("version") or "").strip()
        date_s = str(entry.get("date") or "").strip()
        tier = str(entry.get("tier") or "").strip()
        title = str(entry.get("title") or "").strip()

        expected_tier = _expected_release_tier(ver)
        if not expected_tier:
            errors.append(f"  release-notes.json[{idx}]: invalid SemVer version '{ver}'")
            continue
        if not DATE_RE.fullmatch(date_s):
            errors.append(f"  release-notes.json[{ver}]: invalid date '{date_s}' (expected YYYY-MM-DD)")
        if tier not in ALLOWED_RELEASE_TIERS:
            errors.append(
                f"  release-notes.json[{ver}]: missing or invalid tier '{tier}' (expected one of {sorted(ALLOWED_RELEASE_TIERS)})"
            )
        elif tier != expected_tier:
            errors.append(
                f"  release-notes.json[{ver}]: tier '{tier}' disagrees with SemVer expected tier '{expected_tier}'"
            )
        if not title:
            errors.append(f"  release-notes.json[{ver}]: 'title' must be non-empty")

        if expected_tier in ("major", "minor"):
            highlights = entry.get("highlights")
            if not isinstance(highlights, list) or len(highlights) < 2:
                errors.append(
                    f"  release-notes.json[{ver}]: {expected_tier} release requires >= 2 illustrated 'highlights'"
                )
            else:
                for h_idx, h in enumerate(highlights):
                    if not isinstance(h, dict):
                        errors.append(f"  release-notes.json[{ver}].highlights[{h_idx}]: must be an object")
                        continue
                    for field in ("title", "desc"):
                        if not str(h.get(field) or "").strip():
                            errors.append(
                                f"  release-notes.json[{ver}].highlights[{h_idx}]: '{field}' must be non-empty"
                            )
                    img = str(h.get("image") or "").strip()
                    if img not in ALLOWED_GUIDE_IMAGES and not img.startswith("data:image/"):
                        errors.append(
                            f"  release-notes.json[{ver}].highlights[{h_idx}]: invalid image '{img}' "
                            f"(expected one of {sorted(ALLOWED_GUIDE_IMAGES)} or data:image/...)"
                        )
        else:
            items = entry.get("items")
            fallback_items = (
                (entry.get("new_features") or [])
                + (entry.get("fixes") or [])
            )
            effective = [
                str(x).strip()
                for x in (items if isinstance(items, list) and items else fallback_items)
                if str(x).strip()
            ]
            if not effective:
                errors.append(
                    f"  release-notes.json[{ver}]: patch release requires >= 1 concise entry in 'items'"
                )

        if _base_semver(ver) == base_canonical:
            matched_entry = entry

    if matched_entry is None:
        errors.append(
            f"  release-notes.json: missing entry for canonical base version '{base_canonical}'"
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
        ("Companion pins (companion-bins.ts / AGENTS.md / ocr_upgrade_eval.rs)", check_companion_pins()),
        ("Release notes X.Y.Z contract (release-notes.json)", check_release_notes_contract(canonical)),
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
