from __future__ import annotations

import hashlib
import json
import shutil
from dataclasses import dataclass
from pathlib import Path
from typing import Any

_PDF_HASH_CHUNK_SIZE = 65536


@dataclass(frozen=True)
class OCRArtifactPaths:
    paper_root: Path
    meta_json: Path
    result_json: Path
    compat_fulltext: Path
    raw_meta: Path
    source_metadata: Path
    blocks_raw: Path
    blocks_structured: Path


def artifact_paths_for_root(ocr_root: Path, zotero_key: str) -> OCRArtifactPaths:
    paper_root = ocr_root / zotero_key
    return OCRArtifactPaths(
        paper_root=paper_root,
        meta_json=paper_root / "meta.json",
        result_json=paper_root / "json" / "result.json",
        compat_fulltext=paper_root / "fulltext.md",
        raw_meta=paper_root / "raw" / "raw_meta.json",
        source_metadata=paper_root / "raw" / "source_metadata.json",
        blocks_raw=paper_root / "canonical" / "blocks.raw.jsonl",
        blocks_structured=paper_root / "structure" / "blocks.structured.jsonl",
    )


def artifact_paths_for_key(vault: Path, zotero_key: str) -> OCRArtifactPaths:
    from paperforge.worker._utils import pipeline_paths
    paths = pipeline_paths(vault)
    return artifact_paths_for_root(paths["ocr"], zotero_key)


def build_version_payload(
    *,
    pdf_fingerprint: str,
    result_json_hash: str,
    ocr_model: str,
    raw_blocks_hash: str = "",
    arbiter_identity: dict[str, str] | None = None,
) -> dict:
    from paperforge.worker.ocr_versions import OCR_PIPELINE_VERSION, expected_derived_payload, expected_raw_payload
    return {
        "ocr_pipeline_version": OCR_PIPELINE_VERSION,
        "raw_version": {
            **expected_raw_payload(ocr_model=ocr_model),
            "pdf_fingerprint": pdf_fingerprint,
            "result_json_hash": result_json_hash,
            "raw_blocks_hash": raw_blocks_hash,
        },
        "derived_version": {
            **expected_derived_payload(arbiter_identity=arbiter_identity),
        },
    }


def _sha256_hexdigest(data: bytes) -> str:
    return "sha256:" + hashlib.sha256(data).hexdigest()


def compute_pdf_fingerprint(pdf_path: Path) -> str:
    """Stream PDF bytes in 64 KB chunks to compute its SHA-256 fingerprint."""
    try:
        hasher = hashlib.sha256()
        with Path(pdf_path).open("rb") as fh:
            while chunk := fh.read(_PDF_HASH_CHUNK_SIZE):
                hasher.update(chunk)
        return "sha256:" + hasher.hexdigest()
    except (FileNotFoundError, OSError):
        return "unknown"


def compute_json_hash(data: list | dict) -> str:
    if isinstance(data, list):
        data = {"data": data}
    return _sha256_hexdigest(json.dumps(data, sort_keys=True).encode("utf-8"))


_PFOCR_REDUNDANT_BUNDLE_DIRS = ("assets", "exports", "derived")
_PFOCR_REDUNDANT_QUALITY_FILES = ("health.json", "readiness.json", "consistency.json")


def _tree_byte_size(path: Path) -> int:
    if path.is_file():
        try:
            return path.stat().st_size
        except OSError:
            return 0
    if not path.is_dir():
        return 0
    total = 0
    for child in path.rglob("*"):
        if child.is_file():
            try:
                total += child.stat().st_size
            except OSError:
                pass
    return total


def prune_pfocr_bundle_duplicates(
    paper_root: Path,
    *,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Remove redundant projected copies inside ``.pfocr-bundle/`` once live
    ``ocr/<KEY>/`` holds verified canonical truth.

    Preserves everything ``paperforge_ocr.derive_document()`` reads on fast
    rebuilds:
      - ``.pfocr-bundle/raw/raw_document.json`` (L1 immutable raw truth)
      - ``.pfocr-bundle/evidence/`` (L2 evidence cache)
      - ``.pfocr-bundle/bundle.manifest.json`` and ``result-hash.txt``
      - ``.pfocr-bundle/quality/feedback.json`` (user feedback sidecar)

    Prunes only subdirectories/files already materialized under live
    ``ocr/<KEY>/``: ``assets/``, ``exports/``, ``derived/``, and duplicated
    ``quality/{health,readiness,consistency}.json``.
    """
    report: dict[str, Any] = {
        "pruned_paths": [],
        "bytes_reclaimed": 0,
        "skipped_reason": "",
        "errors": [],
    }
    bundle_dir = paper_root / ".pfocr-bundle"
    if not bundle_dir.is_dir():
        report["skipped_reason"] = "no_bundle"
        return report

    # Safety gate: prune ONLY when live paper_root holds published canonical truth.
    required_live = (
        paper_root / "structure" / "blocks.structured.jsonl",
        paper_root / "render" / "fulltext.md",
        paper_root / "index" / "result-hash.txt",
    )
    if not all(p.is_file() for p in required_live):
        report["skipped_reason"] = "live_truth_incomplete"
        return report

    for rel_dir in _PFOCR_REDUNDANT_BUNDLE_DIRS:
        target = bundle_dir / rel_dir
        if not target.is_dir():
            continue
        size = _tree_byte_size(target)
        if not dry_run:
            try:
                shutil.rmtree(target)
            except OSError as exc:
                report["errors"].append(str(exc))
                continue
        report["pruned_paths"].append(f".pfocr-bundle/{rel_dir}")
        report["bytes_reclaimed"] += size

    quality_dir = bundle_dir / "quality"
    if quality_dir.is_dir():
        for fname in _PFOCR_REDUNDANT_QUALITY_FILES:
            qf = quality_dir / fname
            if not qf.is_file():
                continue
            size = _tree_byte_size(qf)
            if not dry_run:
                try:
                    qf.unlink()
                except OSError as exc:
                    report["errors"].append(str(exc))
                    continue
            report["pruned_paths"].append(f".pfocr-bundle/quality/{fname}")
            report["bytes_reclaimed"] += size
        if not dry_run:
            try:
                if not any(quality_dir.iterdir()):
                    quality_dir.rmdir()
            except OSError:
                pass

    return report


def cleanup_ocr_artifact_cache(paper_root: Path, *, dry_run: bool = False) -> dict[str, Any]:
    """Remove regenerable cache artifacts while preserving canonical data.

    Canonical (kept):
      canonical/, structure/, metadata/, assets/, render/, health/, index/
      raw/, meta.json, fulltext.md, .pfocr-bundle/{raw,evidence,manifest}

    Cache / duplicates (removed):
      pages/ — page render cache, always regenerable from source PDF
      .pfocr-bundle/{assets,exports,derived,quality/{health,readiness,consistency}.json}

    Returns a summary dict with paths removed per category.
    """
    report: dict[str, Any] = {
        "pages_removed": [],
        "pfocr_bundle_pruned": [],
        "bytes_reclaimed": 0,
        "errors": [],
    }

    pages_dir = paper_root / "pages"
    if pages_dir.is_dir():
        for f in sorted(pages_dir.iterdir()):
            if f.suffix in {".jpg", ".png", ".webp"}:
                size = _tree_byte_size(f)
                if not dry_run:
                    try:
                        f.unlink()
                    except OSError as e:
                        report["errors"].append(str(e))
                        continue
                report["pages_removed"].append(f.name)
                report["bytes_reclaimed"] += size
        if not dry_run:
            try:
                remaining = list(pages_dir.iterdir())
                if not remaining:
                    pages_dir.rmdir()
            except OSError:
                pass

    bundle_report = prune_pfocr_bundle_duplicates(paper_root, dry_run=dry_run)
    report["pfocr_bundle_pruned"] = bundle_report["pruned_paths"]
    report["bytes_reclaimed"] += int(bundle_report["bytes_reclaimed"])
    report["errors"].extend(bundle_report["errors"])

    return report
