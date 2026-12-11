#!/usr/bin/env python3
"""Bump ``paperforge/integrations/pfocr/ocr-engine.lock.json`` from a PaperForge-ocr checkout."""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

_REPO_ROOT = Path(__file__).resolve().parents[1]
_DEFAULT_LOCK_PATH = _REPO_ROOT / "paperforge" / "integrations" / "pfocr" / "ocr-engine.lock.json"
_HEX40_RE = re.compile(r"^[0-9a-f]{40}$")
_HEX64_RE = re.compile(r"^[0-9a-f]{64}$")


def _parse_builder_json(stdout: str) -> dict[str, Any]:
    text = stdout.strip()
    if not text:
        raise ValueError("build_release_wheel.py produced empty stdout")
    try:
        parsed = json.loads(text)
        if isinstance(parsed, dict):
            return parsed
    except json.JSONDecodeError:
        pass
    for line in reversed(text.splitlines()):
        stripped = line.strip()
        if stripped.startswith("{") and stripped.endswith("}"):
            parsed = json.loads(stripped)
            if isinstance(parsed, dict):
                return parsed
    raise ValueError(f"Could not parse JSON object from build_release_wheel.py output: {text[-300:]!r}")


def _sync_upstream_manifest(ocr_repo: Path, updated: dict[str, Any]) -> None:
    manifest_path = ocr_repo / "src" / "paperforge_ocr" / "engine_manifest.json"
    if not manifest_path.is_file():
        return
    up = json.loads(manifest_path.read_text(encoding="utf-8"))
    if isinstance(up, dict):
        for key in ("manifest_schema_version", "stage_versions", "signal_bits", "upgrade_rules"):
            if key in up:
                updated[key] = up[key]


def _fetch_release_checksum(repo: str, tag: str, wheel_filename: str) -> str | None:
    """Read authoritative wheel SHA-256 from published GitHub Release checksums.txt via gh CLI."""
    proc = subprocess.run(
        ["gh", "release", "download", tag, "-R", repo, "-p", "checksums.txt", "-O", "-"],
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        return None
    for line in proc.stdout.splitlines():
        parts = line.strip().split()
        if len(parts) >= 2 and parts[-1].lstrip("*") == wheel_filename and _HEX64_RE.fullmatch(parts[0].lower()):
            return parts[0].lower()
    return None


def bump_ocr_engine_lock(
    ocr_repo: Path,
    lock_path: Path = _DEFAULT_LOCK_PATH,
    *,
    prefer_release_checksum: bool = True,
) -> dict[str, tuple[Any, Any]]:
    """Build deterministic wheel in *ocr_repo* and update *lock_path*, returning changed fields."""
    repo_root = ocr_repo.expanduser().resolve()
    builder = repo_root / "scripts" / "build_release_wheel.py"
    if not builder.is_file():
        raise FileNotFoundError(f"Missing release wheel builder: {builder}")

    with tempfile.TemporaryDirectory(prefix="pfocr-bump-") as tmp_dir:
        proc = subprocess.run(
            [sys.executable, str(builder), "--outdir", tmp_dir, "--json"],
            cwd=str(repo_root),
            capture_output=True,
            text=True,
        )
    if proc.returncode != 0:
        raise RuntimeError(
            f"build_release_wheel.py failed (exit {proc.returncode}):\n"
            f"{(proc.stderr or proc.stdout or '').strip()}"
        )

    payload = _parse_builder_json(proc.stdout)
    version = str(payload.get("version") or "").strip()
    tag = str(payload.get("tag") or (f"v{version}" if version else "")).strip()
    commit_sha = str(payload.get("commit_sha") or "").strip().lower()
    wheel_filename = str(payload.get("wheel_filename") or "").strip()
    wheel_sha256 = str(payload.get("wheel_sha256") or "").strip().lower()
    model_bundle_version = str(payload.get("model_bundle_version") or "").strip()

    if not version:
        raise ValueError("Builder JSON missing 'version'")
    if not _HEX40_RE.fullmatch(commit_sha):
        raise ValueError(f"Invalid 40-hex commit_sha from builder: {commit_sha!r}")
    if not wheel_filename.endswith(".whl"):
        raise ValueError(f"Invalid wheel_filename from builder: {wheel_filename!r}")
    if not _HEX64_RE.fullmatch(wheel_sha256):
        raise ValueError(f"Invalid 64-hex wheel_sha256 from builder: {wheel_sha256!r}")

    existing: dict[str, Any] = {}
    if lock_path.is_file():
        loaded = json.loads(lock_path.read_text(encoding="utf-8"))
        if isinstance(loaded, dict):
            existing = loaded

    repo = str(existing.get("repo") or payload.get("repo") or "LLLin000/PaperForge-ocr")
    if prefer_release_checksum:
        rel_sha = _fetch_release_checksum(repo, tag, wheel_filename)
        if rel_sha:
            wheel_sha256 = rel_sha

    updated = dict(existing)
    updated.setdefault("package", str(payload.get("package") or "paperforge-ocr"))
    updated["repo"] = repo
    updated["version"] = version
    updated["tag"] = tag
    updated["commit_sha"] = commit_sha
    updated["wheel_filename"] = wheel_filename
    updated["wheel_sha256"] = wheel_sha256
    updated.setdefault("compat_protocol", str(payload.get("compat_protocol") or "v2"))
    if model_bundle_version:
        updated["model_bundle_version"] = model_bundle_version
    _sync_upstream_manifest(repo_root, updated)

    changes: dict[str, tuple[Any, Any]] = {}
    for key in sorted(set(existing) | set(updated)):
        old_val = existing.get(key)
        new_val = updated.get(key)
        if old_val != new_val:
            changes[key] = (old_val, new_val)

    lock_path.parent.mkdir(parents=True, exist_ok=True)
    lock_path.write_text(json.dumps(updated, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return changes

def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Build paperforge-ocr wheel and update ocr-engine.lock.json."
    )
    parser.add_argument(
        "--ocr-repo",
        type=Path,
        required=True,
        help="Path to local PaperForge-ocr repository checkout.",
    )
    parser.add_argument(
        "--lockfile",
        type=Path,
        default=_DEFAULT_LOCK_PATH,
        help="Path to ocr-engine.lock.json (defaults to PaperForge's pinned lockfile).",
    )
    args = parser.parse_args(argv)

    changes = bump_ocr_engine_lock(args.ocr_repo, args.lockfile)
    print(f"Updated {args.lockfile}:")
    if not changes:
        print("  (no changes)")
    else:
        for key, (old_val, new_val) in changes.items():
            print(f"  {key}: {old_val!r} -> {new_val!r}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
