#!/usr/bin/env python3
"""Pin a published PaperForge-ocr wheel and its embedded manifests."""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
import tempfile
from pathlib import Path
from typing import Any
from zipfile import ZipFile

_DEFAULT_LOCK_PATH = (
    Path(__file__).resolve().parents[1] / "paperforge/integrations/pfocr/ocr-engine.lock.json"
)


def bump_ocr_engine_lock(version: str, lock_path: Path = _DEFAULT_LOCK_PATH) -> dict[str, tuple[Any, Any]]:
    version = version.removeprefix("v")
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise ValueError(f"Expected a published OCR version (X.Y.Z), got {version!r}")
    existing = json.loads(lock_path.read_text(encoding="utf-8"))
    repo, tag = existing["repo"], f"v{version}"
    filename = f"paperforge_ocr-{version}-py3-none-any.whl"
    commit_sha = subprocess.check_output(
        ["gh", "api", f"repos/{repo}/commits/{tag}", "--jq", ".sha"], text=True, timeout=30,
    ).strip()
    if not re.fullmatch(r"[a-f0-9]{40}", commit_sha):
        raise ValueError(f"Invalid commit for {repo}@{tag}: {commit_sha!r}")

    with tempfile.TemporaryDirectory(prefix="pfocr-bump-") as tmp_dir:
        subprocess.run(
            ["gh", "release", "download", tag, "-R", repo, "-p", filename, "-p", "checksums.txt", "-D", tmp_dir],
            check=True, timeout=120,
        )
        wheel = Path(tmp_dir) / filename
        checksums = (Path(tmp_dir) / "checksums.txt").read_text(encoding="utf-8")
        expected = re.findall(rf"^([a-fA-F0-9]{{64}})[ \t]+\*?{re.escape(filename)}[ \t]*$", checksums, re.M)
        with wheel.open("rb") as stream:
            sha256 = hashlib.file_digest(stream, "sha256").hexdigest()
        if len(expected) != 1 or expected[0].lower() != sha256:
            raise ValueError(f"Published checksum missing or mismatched for {filename}")
        with ZipFile(wheel) as archive:
            engine = json.loads(archive.read("paperforge_ocr/engine_manifest.json"))
            models = json.loads(archive.read("paperforge_ocr/arbiter/models/manifest.json"))
        if engine["engine_version"] != version:
            raise ValueError(f"Engine manifest version does not match {tag}")

    updated = {
        **existing,
        "version": version,
        "tag": tag,
        "commit_sha": commit_sha,
        "wheel_filename": filename,
        "wheel_sha256": sha256,
        "model_bundle_version": models["bundle_version"],
        **{k: engine[k] for k in ("manifest_schema_version", "stage_versions", "signal_bits", "upgrade_rules")},
    }
    changes = {key: (existing.get(key), value) for key, value in updated.items() if existing.get(key) != value}
    if changes:
        lock_path.write_text(json.dumps(updated, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return changes


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("version", help="Published PaperForge-ocr release version (X.Y.Z)")
    parser.add_argument("--lockfile", type=Path, default=_DEFAULT_LOCK_PATH)
    args = parser.parse_args()
    changes = bump_ocr_engine_lock(args.version, args.lockfile)
    print(f"{args.lockfile}: {', '.join(changes) or 'up to date'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
