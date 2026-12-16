from __future__ import annotations

import contextlib
import datetime
import json
import logging
import re
import shutil
import tempfile
from pathlib import Path
from collections.abc import Callable
from typing import Any

from paperforge.core.io import read_json, write_json
from paperforge.worker.ocr_render import RenderOutput

logger = logging.getLogger(__name__)

CURRENT_SPAN_BACKFILL_VERSION = "2026-07-01.1"
CURRENT_SPAN_VISUAL_CONTAINER_VERSION = "2026-06-26.6"
MIN_SPAN_BACKFILL_COVERAGE = 0.90


def _resolve_source_pdf_for_rebuild(vault: Path, key: str, meta: dict) -> Path | None:
    """Resolve a usable source PDF path for span backfill.

    Resolution order:
    1. meta['source_pdf'] through the shared resolver (absolute path, wikilink,
       vault-relative, ``storage:`` locator) — the same resolution first parse
       uses, so both entries see the same PDF evidence
    2. Zotero storage lookup: {vault}/zotero/storage/{key}/*.pdf
    3. paper dir: {vault}/System/PaperForge/ocr/{key}/source.pdf
    """
    source = str(meta.get("source_pdf") or "")
    if source:
        try:
            from paperforge.pdf_resolver import resolve_source_pdf

            resolved = resolve_source_pdf(vault, source)
            if resolved:
                return resolved
        except Exception:  # noqa: BLE001 — locator resolution must never block rebuild
            pass

    storage_dir = vault / "zotero" / "storage" / key
    if storage_dir.exists():
        pdfs = list(storage_dir.glob("*.pdf"))
        if pdfs:
            return pdfs[0]

    from paperforge.config import fallback_paperforge_dir, paperforge_paths

    try:
        ocr_root = paperforge_paths(vault)["ocr"]
    except Exception:
        ocr_root = fallback_paperforge_dir(vault) / "ocr"
    local = ocr_root / key / "source.pdf"
    if local.exists():
        return local

    return None


resolve_source_pdf_for_rebuild = _resolve_source_pdf_for_rebuild


def _is_text_like_raw_block(block: dict) -> bool:
    raw_label = str(block.get("raw_label") or "")
    text = str(block.get("text") or "").strip()
    bbox = block.get("bbox") or []
    text_like_labels = {"text", "paragraph_title", "abstract", "reference_content"}
    return raw_label in text_like_labels and bool(text) and len(bbox) >= 4


def _compute_span_backfill_coverage(raw_blocks: list[dict]) -> tuple[int, int, float]:
    eligible = [block for block in raw_blocks if _is_text_like_raw_block(block)]
    eligible_count = len(eligible)
    if eligible_count == 0:
        return 0, 0, 1.0
    covered_count = sum(1 for block in eligible if block.get("span_metadata"))
    return covered_count, eligible_count, covered_count / eligible_count


def _span_backfill_is_valid(meta: dict, *, current_pdf_fingerprint: str, coverage: float) -> bool:
    if current_pdf_fingerprint == "unknown":
        return False
    return (
        meta.get("span_backfill_version") == CURRENT_SPAN_BACKFILL_VERSION
        and meta.get("span_visual_container_version") == CURRENT_SPAN_VISUAL_CONTAINER_VERSION
        and meta.get("span_pdf_fingerprint") == current_pdf_fingerprint
        and coverage >= MIN_SPAN_BACKFILL_COVERAGE
    )


def _update_span_status_meta(
    meta: dict, *, covered_count: int, eligible_count: int, coverage: float, status: str,
) -> dict:
    updated = dict(meta)
    updated["span_backfill_covered_count"] = covered_count
    updated["span_backfill_eligible_count"] = eligible_count
    updated["span_backfill_coverage"] = coverage
    updated["span_backfill_status"] = status
    return updated


def _update_span_validity_meta(
    meta: dict, *, fingerprint: str, covered_count: int, eligible_count: int, coverage: float, status: str,
) -> dict:
    updated = _update_span_status_meta(
        meta,
        covered_count=covered_count,
        eligible_count=eligible_count,
        coverage=coverage,
        status=status,
    )
    updated["span_backfill_version"] = CURRENT_SPAN_BACKFILL_VERSION
    updated["span_visual_container_version"] = CURRENT_SPAN_VISUAL_CONTAINER_VERSION
    updated["span_pdf_fingerprint"] = fingerprint
    return updated


def _apply_post_rebuild_version_flags(
    meta: dict,
    vault: Path | None = None,
    key: str | None = None,
    *,
    arbiter_identity: dict[str, str] | None = None,
) -> dict:
    """Update version state flags after a derived-layer rebuild.

    - derived_stale becomes False when effective identity matches expected identity
      (or True if runtime degraded relative to expected, e.g. ONNX -> numpy_geom)
    - raw_upgradable is preserved (only raw OCR can clear this)
    - version_state_updated_at is refreshed
    - structured_content_hash / mtime / size are stored when vault+key provided
    """
    from paperforge.worker.ocr_versions import OCR_PIPELINE_VERSION, compute_structured_hash, expected_derived_payload
    updated = dict(meta)
    effective_derived = expected_derived_payload(arbiter_identity=arbiter_identity)
    expected_derived = expected_derived_payload()
    updated["ocr_pipeline_version"] = OCR_PIPELINE_VERSION
    updated["derived_version"] = effective_derived
    updated["derived_stale"] = (effective_derived != expected_derived)
    non_backend_eq = {
        k: v for k, v in effective_derived.items() if k != "arbiter_backend"
    } == {
        k: v for k, v in expected_derived.items() if k != "arbiter_backend"
    }
    degraded_only = bool(effective_derived != expected_derived and non_backend_eq)
    updated["arbiter_degraded_only"] = degraded_only
    if degraded_only:
        updated["arbiter_degraded_runtime_sig"] = (
            f"{expected_derived.get('arbiter_bundle_version', '')}:{expected_derived.get('arbiter_backend', '')}"
        )
    else:
        updated.pop("arbiter_degraded_runtime_sig", None)
    updated["version_state_updated_at"] = datetime.datetime.now().isoformat()

    if vault is not None and key is not None:
        content_hash = compute_structured_hash(vault, key)
        if content_hash is not None:
            updated["structured_content_hash"] = content_hash
            from paperforge.worker._utils import pipeline_paths
            from paperforge.worker.ocr_artifacts import artifact_paths_for_root
            ocr_root = Path(pipeline_paths(vault)["ocr"])
            artifacts = artifact_paths_for_root(ocr_root, key)
            try:
                stat = artifacts.blocks_structured.stat()
                updated["structured_mtime"] = stat.st_mtime
                updated["structured_size"] = stat.st_size
            except OSError:
                pass

    return updated


def select_papers_for_derived_rebuild(papers: list[dict]) -> list[str]:
    """Filter papers requiring derived-only rebuild (not raw upgrade).

    Args:
        papers: List of paper dicts with at least zotero_key and derived_stale.

    Returns:
        List of zotero_keys needing derived rebuild.
    """
    return [p["zotero_key"] for p in papers if p.get("derived_stale") and not p.get("raw_upgradable")]








def rebuild_derived_for_key(vault: Path, key: str) -> dict:
    """Public single-paper local derived rebuild entrypoint."""
    return _rebuild_one_paper(vault, key)


def _require_free_space(path: Path) -> None:
    """Fail closed with ENOSPC before any write (StorageGuard contract)."""
    from paperforge.core.io import require_free_space

    require_free_space(path)


def _source_issue(vault: Path, key: str) -> str:
    """Source-identity verdict for *key* (SourceIdentity contract).

    Returns ``''`` when clean, else ``no_pdf`` / ``pdf_missing`` /
    ``source_conflict`` / ``source_unknown``.
    """
    from paperforge.worker.ocr_source import source_issue

    return source_issue(vault, key)


def _iter_exc_chain(exc: BaseException):
    """Yield *exc* and every wrapped cause/context, cycle-safe."""
    seen: set[int] = set()
    cur: BaseException | None = exc
    while cur is not None and id(cur) not in seen:
        seen.add(id(cur))
        yield cur
        cur = cur.__cause__ or cur.__context__


def classify_rebuild_failure(result_or_exc: Any) -> tuple[str, str, str]:
    """Classify a single-paper rebuild failure into actionable categories.

    Returns ``(error_class, error_code, error_msg)`` where ``error_class`` is one
    of ``transient``, ``blocked``, ``cache_corrupt``, ``source_missing``,
    ``source_conflict``, ``user_drift``, or ``permanent``. Exception chains are
    walked recursively: engines wrap raw ``OSError``\\ s (e.g. a sharing
    violation becomes a generic ``RuntimeError``), and the wrapped cause —
    not the wrapper type — decides transience. WinError 5/32/33 anywhere in
    the chain is transient (short retry at the caller); ENOSPC anywhere is
    ``blocked`` (no retry — retrying cannot free disk).
    """
    if isinstance(result_or_exc, BaseException):
        exc = result_or_exc
        chain = list(_iter_exc_chain(exc))
        msg = f"{type(exc).__name__}: {exc}"[:240]
        joined = " ".join(f"{type(e).__name__}: {e}" for e in chain).lower()
        winerrors = {getattr(e, "winerror", None) for e in chain}
        errnos = {getattr(e, "errno", None) for e in chain}
        m = re.search(r"winerror\s*(\d+)", joined)
        if m:
            winerrors.add(int(m.group(1)))
        if (
            28 in errnos
            or 112 in winerrors
            or "no space left" in joined
            or "enospc" in joined
            or "disk full" in joined
        ):
            return "blocked", "enospc", msg
        if (
            winerrors & {5, 32, 33}
            or errnos & {11, 13, 16}
            or any(isinstance(e, (PermissionError, TimeoutError)) for e in chain)
            or "sharing violation" in joined
            or "database is locked" in joined
        ):
            return "transient", "io_or_lock_busy", msg
        if any(type(e).__name__ in ("BundleCorruptionError", "JSONDecodeError") for e in chain) or (
            "bundle" in joined and "corrupt" in joined
        ):
            return "cache_corrupt", "bundle_corrupt", msg
        if any(isinstance(e, FileNotFoundError) for e in chain):
            return "source_missing", "file_not_found", msg
        return "permanent", type(exc).__name__, msg

    if isinstance(result_or_exc, dict):
        reason = str(result_or_exc.get("reason") or "")
        err_msg = str(result_or_exc.get("error") or reason or "rebuild_failed")[:240]
        if reason in ("enospc", "disk_full", "no_space_left"):
            return "blocked", reason, err_msg
        if reason == "source_conflict":
            return "source_conflict", reason, err_msg
        if reason == "source_unknown":
            return "blocked", reason, err_msg
        if reason in ("no_pdf", "pdf_missing"):
            return "source_missing", reason, err_msg
        if reason in ("no_paper_dir", "no_raw_blocks", "missing_result_json"):
            return "source_missing", reason, err_msg
        if reason in ("drift_protected", "user_drift"):
            return "user_drift", reason, err_msg
        if reason in ("bundle_corrupt", "json_invalid"):
            return "cache_corrupt", reason, err_msg
        if result_or_exc.get("error_class"):
            return (
                str(result_or_exc["error_class"]),
                str(result_or_exc.get("error_code") or reason or "rebuild_failed"),
                err_msg,
            )
        return "permanent", reason or "rebuild_failed", err_msg

    return "permanent", "unknown_failure", str(result_or_exc)[:240]


def _rebuild_one_paper(vault: Path, key: str, *, structure_only: bool = False) -> dict:
    """Rebuild derived artifacts for a single paper. Module-level for pickle.

    Dispatches to ``paperforge_ocr`` when ``resolve_ocr_engine() == "pfocr"``.
    Includes 1 automatic transient retry and never raises unhandled exceptions
    so sibling papers in a batch are never blocked.
    """
    import time as _time
    from paperforge.integrations.pfocr.engine import resolve_ocr_engine

    # Entry gates, checked once before any attempt mutates the paper:
    # - source identity: positive evidence of a source conflict must never
    #   let a rebuild rebind existing raw blocks to a replacement PDF.
    #   ``no_pdf`` / ``pdf_missing`` do NOT block. ``source_unknown``
    #   (absent from the canonical index, legacy papers) proceeds OFFLINE
    #   only: both rebuild implementations self-enforce pdf-less mode for
    #   unknown sources, so the currently resolved PDF is never attached
    #   to old blocks.
    # - free space: ENOSPC fails closed here, before the pending marker or
    #   any derived artifact is touched.
    try:
        issue = _source_issue(vault, key)
    except Exception as exc:  # noqa: BLE001 — fail closed on unverifiable source
        err_cls, err_code, err_msg = classify_rebuild_failure(exc)
        return {
            "key": key,
            "status": "failed",
            "reason": err_code,
            "error": err_msg,
            "error_class": err_cls,
            "error_code": err_code,
            "error_msg": err_msg,
        }
    if issue == "source_conflict":
        return {
            "key": key,
            "status": "failed",
            "reason": issue,
            "error": f"source identity check returned {issue}",
            "error_class": "source_conflict",
            "error_code": issue,
            "error_msg": f"source identity check returned {issue}",
        }
    if issue:
        logger.warning(
            "rebuild %s proceeding with source state %s; existing raw blocks remain authoritative",
            key,
            issue,
        )
    try:
        from paperforge.worker._utils import pipeline_paths

        _require_free_space(Path(pipeline_paths(vault)["ocr"]))
    except Exception as exc:  # noqa: BLE001 — ENOSPC must block before any write
        err_cls, err_code, err_msg = classify_rebuild_failure(exc)
        return {
            "key": key,
            "status": "failed",
            "reason": err_code,
            "error": err_msg,
            "error_class": err_cls,
            "error_code": err_code,
            "error_msg": err_msg,
        }

    use_pfocr = resolve_ocr_engine() == "pfocr"
    last_res: dict | None = None
    for attempt in range(2):
        try:
            if use_pfocr:
                from paperforge.integrations.pfocr.adapter import rebuild_derived_with_pfocr

                res = rebuild_derived_with_pfocr(vault, key, structure_only=structure_only)
            else:
                res = _rebuild_one_paper_legacy(vault, key, structure_only=structure_only)
        except Exception as exc:  # noqa: BLE001 — isolate single-paper failures
            err_cls, err_code, err_msg = classify_rebuild_failure(exc)
            res = {
                "key": key,
                "status": "failed",
                "reason": err_code,
                "error": err_msg,
                "error_class": err_cls,
                "error_code": err_code,
                "error_msg": err_msg,
            }
            if err_cls == "transient" and attempt == 0:
                _time.sleep(1.0)
                continue
            return res

        if isinstance(res, dict) and res.get("status") == "ok":
            if use_pfocr:
                try:
                    from paperforge.worker._utils import pipeline_paths as _pp
                    from paperforge.worker.ocr_artifacts import prune_pfocr_bundle_duplicates

                    prune_pfocr_bundle_duplicates(Path(_pp(vault)["ocr"]) / key)
                except Exception:  # noqa: BLE001 — dedup must never break rebuild
                    logger.debug("pfocr bundle duplicate prune skipped after rebuild for %s", key, exc_info=True)
            return res
        err_cls, err_code, err_msg = classify_rebuild_failure(res)
        last_res = dict(res) if isinstance(res, dict) else {"key": key, "status": "failed"}
        last_res.setdefault("error_class", err_cls)
        last_res.setdefault("error_code", err_code)
        last_res.setdefault("error_msg", err_msg)
        if err_cls == "transient" and attempt == 0:
            _time.sleep(1.0)
            continue
        return last_res
    return last_res or {"key": key, "status": "failed", "error_class": "permanent", "error_code": "unknown"}


def _snapshot_paper(paper_root: Path, artifacts) -> tuple[Path, list[tuple[Path, Path | None]]]:
    """Copy the previous derived version aside before a legacy rebuild mutates it."""
    files = [
        artifacts.blocks_raw,
        artifacts.meta_json,
        artifacts.compat_fulltext,
        artifacts.source_metadata,
        artifacts.raw_meta,
        artifacts.result_json,
    ]
    dirs = [
        paper_root / "structure",
        paper_root / "metadata",
        paper_root / "health",
        paper_root / "index",
        paper_root / "render",
        paper_root / "assets",
    ]
    snapdir = Path(tempfile.mkdtemp(dir=paper_root, prefix=".rebuild-txn-"))
    entries: list[tuple[Path, Path | None]] = []
    for i, p in enumerate([*files, *dirs]):
        dest = snapdir / str(i)
        if p.is_dir() and not p.is_symlink():
            shutil.copytree(p, dest)
            entries.append((p, dest))
        elif p.is_file():
            shutil.copy2(p, dest)
            entries.append((p, dest))
        else:
            entries.append((p, None))
    return snapdir, entries


def _restore_paper(entries: list[tuple[Path, Path | None]]) -> None:
    """Restore a ``_snapshot_paper`` previous version over the live tree."""
    for p, dest in entries:
        if p.is_dir() and not p.is_symlink():
            shutil.rmtree(p)
        elif p.exists() or p.is_symlink():
            p.unlink()
        if dest is not None:
            p.parent.mkdir(parents=True, exist_ok=True)
            if dest.is_dir():
                shutil.copytree(dest, p)
            else:
                shutil.copy2(dest, p)


def _rebuild_one_paper_legacy(vault: Path, key: str, *, structure_only: bool = False) -> dict:
    """Legacy rebuild derived artifacts for a single paper. Module-level for pickle.

    Returns dict with status ('ok', 'skipped') and details.
    """
    from paperforge.worker._utils import pipeline_paths, read_jsonl
    from paperforge.worker.ocr import validate_ocr_meta
    from paperforge.worker.ocr_artifacts import artifact_paths_for_root
    from paperforge.worker.ocr_hash import (
        clear_result_hash_pending,
        create_result_hash_pending,
        publish_ocr_result_hash,
    )

    ocr_root = pipeline_paths(vault)["ocr"]
    artifacts = artifact_paths_for_root(ocr_root, key)
    paper_root = artifacts.paper_root

    if not paper_root.exists():
        return {"key": key, "status": "skipped", "reason": "no_paper_dir"}

    # Self-enforced source identity: conflict blocks; unknown (no-index
    # legacy) papers rebuild OFFLINE only — the currently resolved PDF must
    # never be attached to old raw blocks (no span backfill, no fingerprint).
    try:
        _legacy_issue = _source_issue(vault, key)
    except Exception:  # noqa: BLE001 — unverifiable source: offline rebuild only
        _legacy_issue = "source_unknown"
    if _legacy_issue == "source_conflict":
        return {
            "key": key,
            "status": "failed",
            "reason": "source_conflict",
            "error": "source identity check returned source_conflict",
        }
    offline_no_pdf = _legacy_issue == "source_unknown"
    if _legacy_issue:
        logger.warning("legacy rebuild %s proceeding offline with source state %s", key, _legacy_issue)

    if not artifacts.blocks_raw.exists():
        if artifacts.result_json.exists():
            bf = backfill_from_result(vault, key)
            if bf.get("backfill_status") == "done":
                return {"key": key, "status": "ok", "via": "backfill_from_result"}
            return {
                "key": key,
                "status": "failed",
                "reason": str(bf.get("backfill_status") or "backfill_failed"),
                "error": str(bf.get("error") or ""),
            }
        return {"key": key, "status": "skipped", "reason": "no_raw_blocks"}

    _require_free_space(paper_root)
    # #126: publication marker BEFORE any derived mutation — a crash or failure
    # between phases leaves the marker so the memory layer never consumes
    # half-built artifacts. Only a verified publish clears it.
    create_result_hash_pending(paper_root)

    all_raw_blocks = list(read_jsonl(artifacts.blocks_raw))
    ocr_meta = read_json(artifacts.meta_json) if artifacts.meta_json.exists() else {}
    # A user-edited root fulltext (disk diverges from the recorded machine
    # hash) must survive a successful rebuild; it is restored from the
    # transaction snapshot after publish instead of the machine version.
    from paperforge.worker.ocr_fulltext_state import get_fulltext_drift_state

    user_drifted = (
        get_fulltext_drift_state(artifacts.compat_fulltext, ocr_meta.get("machine_fulltext_hash")) == "DRIFTED"
    )
    from paperforge.worker.ocr import _ocr_pipeline_v3_enabled

    normalize_mode = ocr_meta.get("normalize_mode") or (
        "seed_only" if _ocr_pipeline_v3_enabled() else "legacy"
    )

    # ── Phase 1: clean raw blocks and span backfill ──
    def _phase1_span_and_lines() -> dict:
        """Backfill rejection, then open PDF once for both span metadata and PDF lines.

        Returns:
            span_meta_patch, source_pdf_path, page_pdf_lines_by_page
        """
        nonlocal all_raw_blocks

        from paperforge.worker.ocr_pdf_spans import (
            _BACKFILL_OVERLAP_REJECT_THRESHOLD,
            _backfill_coverage_in_existing,
        )
        for block in all_raw_blocks:
            if block.get("_text_source") != "pdf_text_layer_fallback":
                continue
            text = str(block.get("text") or block.get("block_content") or "").strip()
            if not text:
                continue
            same_page_body = [
                other for other in all_raw_blocks
                if other is not block
                and other.get("page") == block.get("page")
                and str(other.get("text") or other.get("block_content") or "").strip()
                and other.get("_text_source") != "pdf_text_layer_fallback"
            ]
            if any(
                _backfill_coverage_in_existing(text, str(other.get("text") or other.get("block_content") or ""))
                >= _BACKFILL_OVERLAP_REJECT_THRESHOLD
                for other in same_page_body
            ):
                block["text"] = ""
                block.pop("block_content", None)
                block["_ocr_raw_status"] = "missing_text_rejected"
                block["_ocr_raw_error_type"] = "backfill_overlaps_existing_text_block"
                block["_text_source"] = "pdf_text_layer_fallback_rejected"

        source_pdf_path = _resolve_source_pdf_for_rebuild(vault, key, ocr_meta)
        if offline_no_pdf:
            source_pdf_path = None
        span_meta_patch: dict[str, object] = {}
        page_pdf_lines_by_page: dict[int, list[dict]] = {}

        if structure_only and any(b.get("span_metadata") for b in all_raw_blocks):
            return {
                "span_meta_patch": span_meta_patch,
                "source_pdf_path": None,
                "page_pdf_lines_by_page": page_pdf_lines_by_page,
            }

        if not source_pdf_path or not source_pdf_path.exists():
            covered_count, eligible_count, coverage = _compute_span_backfill_coverage(all_raw_blocks)
            span_meta_patch = _update_span_status_meta(
                ocr_meta, covered_count=covered_count, eligible_count=eligible_count,
                coverage=coverage, status="unavailable_pdf_missing",
            )
            return {"span_meta_patch": span_meta_patch, "source_pdf_path": source_pdf_path,
                    "page_pdf_lines_by_page": page_pdf_lines_by_page}

        from paperforge.worker.ocr_artifacts import compute_pdf_fingerprint
        import pymupdf

        current_fp = compute_pdf_fingerprint(source_pdf_path)
        if current_fp == "unknown":
            covered_count, eligible_count, coverage = _compute_span_backfill_coverage(all_raw_blocks)
            span_meta_patch = _update_span_status_meta(
                ocr_meta, covered_count=covered_count, eligible_count=eligible_count,
                coverage=coverage, status="skipped_pdf_unavailable",
            )
            return {"span_meta_patch": span_meta_patch, "source_pdf_path": source_pdf_path,
                    "page_pdf_lines_by_page": page_pdf_lines_by_page}

        covered_count, eligible_count, coverage = _compute_span_backfill_coverage(all_raw_blocks)
        if _span_backfill_is_valid(ocr_meta, current_pdf_fingerprint=current_fp, coverage=coverage):
            span_meta_patch = _update_span_validity_meta(
                ocr_meta, fingerprint=current_fp,
                covered_count=covered_count, eligible_count=eligible_count,
                coverage=coverage, status="skipped_valid",
            )
            # Span skipped, but PDF lines still needed for figure inventory.
            from paperforge.worker.ocr_pdf_spans import extract_pdf_lines_normalized
            page_pdf_lines_by_page = extract_pdf_lines_normalized(source_pdf_path)
            return {"span_meta_patch": span_meta_patch, "source_pdf_path": source_pdf_path,
                    "page_pdf_lines_by_page": page_pdf_lines_by_page}

        # ── Need span backfill: open PDF once, do both operations ──
        from paperforge.worker.ocr_pdf_spans import (
            _spans_from_rawdict, _extract_lines_from_rawdict,
            _map_ocr_bbox_to_pdf_rect, _fitz_quiet_open,
        )
        from collections import defaultdict

        raw_blocks_by_page: dict[int, list[dict]] = defaultdict(list)
        for block in all_raw_blocks:
            try:
                pageno = int(block.get("page", 1)) - 1
            except Exception:
                pageno = 0
            raw_blocks_by_page[pageno].append(block)

        doc = _fitz_quiet_open(str(source_pdf_path))
        try:
            for pageno, page_blocks in raw_blocks_by_page.items():
                if pageno < 0 or pageno >= len(doc):
                    continue

                try:
                    page = doc[pageno]
                    page_rawdict = page.get_text("rawdict")
                except Exception:
                    continue

                pdf_rect = page.rect
                ocr_width = int(pdf_rect.width * 2) if pdf_rect.width > 0 else 1200
                ocr_height = int(pdf_rect.height * 2) if pdf_rect.height > 0 else 1700

                # Always extract PDF lines for this page (needed for figure inventory)
                page_lines = _extract_lines_from_rawdict(
                    page_rawdict, pageno, pdf_rect,
                    ocr_width=ocr_width, ocr_height=ocr_height,
                )
                if page_lines:
                    page_pdf_lines_by_page[pageno + 1] = page_lines

                # Only backfill span metadata for blocks that need it
                need = [b for b in page_blocks if not b.get("span_metadata")]
                if not need:
                    continue

                for block in need:
                    bbox = block.get("bbox", [])
                    if not bbox or len(bbox) < 4:
                        continue
                    try:
                        pw = block.get("page_width")
                        ph = block.get("page_height")
                        if pw and ph and pw > 0 and ph > 0:
                            rect = _map_ocr_bbox_to_pdf_rect(bbox, pw, ph, page)
                        else:
                            rect = pymupdf.Rect(*bbox)
                    except Exception:
                        continue
                    if rect.is_empty or rect.width <= 0 or rect.height <= 0:
                        continue
                    spans = _spans_from_rawdict(page_rawdict, rect)
                    if spans:
                        block["span_metadata"] = spans
        finally:
            doc.close()

        covered_count, eligible_count, coverage = _compute_span_backfill_coverage(all_raw_blocks)
        from paperforge.worker.ocr_blocks import write_raw_blocks_jsonl
        write_raw_blocks_jsonl(artifacts.blocks_raw, all_raw_blocks)
        span_meta_patch = _update_span_validity_meta(
            ocr_meta, fingerprint=current_fp,
            covered_count=covered_count, eligible_count=eligible_count,
            coverage=coverage, status="rerun_backfill",
        )

        return {"span_meta_patch": span_meta_patch, "source_pdf_path": source_pdf_path,
                "page_pdf_lines_by_page": page_pdf_lines_by_page}

    # ── Phase 2: enrich meta, build structured blocks ──
    def _phase2_build_structured(
        source_pdf_path: Path | None,
        page_pdf_lines_by_page: dict[int, list[dict]],
    ) -> dict:
        """Enrich source metadata, build structured blocks.
        Returns {structured, doc_structure, resolved, source_meta, page_pdf_lines_by_page}."""

        _enrich_meta_from_paper_note(vault, key, artifacts.source_metadata)
        source_meta = read_json(artifacts.source_metadata) if artifacts.source_metadata.exists() else {}

        from paperforge.worker.ocr_blocks import build_structured_blocks, write_structured_blocks_jsonl

        structured, doc_structure = build_structured_blocks(
            all_raw_blocks,
            source_metadata=source_meta,
            structure_output_dir=artifacts.blocks_structured.parent,
            normalize_mode=normalize_mode,
        )
        artifacts.blocks_structured.parent.mkdir(parents=True, exist_ok=True)

        # Producer parity: the pre-match stage runs before metadata resolution
        # and before the structured artifact is written, so the persisted rows
        # carry role_candidate.
        if normalize_mode == "seed_only":
            from paperforge.worker.ocr_pre_match_normalize import pre_match_normalize

            structured, doc_structure = pre_match_normalize(
                structured,
                source_frontmatter_anchors=getattr(doc_structure, "source_frontmatter_anchors", None),
                document_structure=doc_structure,
            )
        write_structured_blocks_jsonl(artifacts.blocks_structured, structured)

        from paperforge.worker.ocr_profiles import write_role_span_profiles

        write_role_span_profiles(structured, artifacts.blocks_structured.parent)

        from paperforge.worker.ocr_metadata import (
            extract_frontmatter_candidates_from_blocks,
            resolve_metadata,
            write_resolved_metadata,
        )

        metadata_dir = paper_root / "metadata"
        metadata_dir.mkdir(parents=True, exist_ok=True)
        frontmatter_candidates = extract_frontmatter_candidates_from_blocks(structured)
        resolved = resolve_metadata(
            source_meta,
            frontmatter_candidates,
            page_blocks=all_raw_blocks,
            structured_blocks=structured,
        )
        write_resolved_metadata(metadata_dir / "resolved_metadata.json", resolved)

        return {
            "structured": structured,
            "doc_structure": doc_structure,
            "resolved": resolved,
            "source_meta": source_meta,
            "page_pdf_lines_by_page": page_pdf_lines_by_page,
        }

    # ── Phase 3: figure/table inventories, bio passes, writebacks ──
    def _phase3_figure_tables(
        structured: list[dict],
        page_pdf_lines_by_page: dict[int, list[dict]],
        source_meta: dict,
        doc_structure,
        source_pdf_path: Path | None = None,
    ) -> dict:
        """Build figure and table inventories, run bio passes, resolve conflicts."""
        from paperforge.worker.ocr_arbiter import create_ocr_arbiter
        from paperforge.worker.ocr_figures import write_figure_inventory
        from paperforge.worker.ocr_object_stage import commit_object_roles, run_association_stage
        from paperforge.worker.ocr_tables import write_table_inventory

        arbiter = create_ocr_arbiter(
            pdf_path=source_pdf_path if (source_pdf_path and source_pdf_path.exists()) else None
        )
        effective_arbiter_identity = arbiter.runtime_identity()
        try:
            stage = run_association_stage(
                structured,
                page_pdf_lines_by_page=page_pdf_lines_by_page,
                arbiter=arbiter,
            )
            figure_inventory, table_inventory = stage.figures, stage.tables
            reader_payload = stage.reader_payload
            reader_figures_dir = paper_root / "structure"
            reader_figures_dir.mkdir(parents=True, exist_ok=True)
            write_json(reader_figures_dir / "reader_figures.json", reader_payload)

            if normalize_mode == "seed_only":
                from paperforge.worker.ocr_post_match_normalize import post_match_normalize

                structured, doc_structure = post_match_normalize(
                    structured,
                    figure_inventory,
                    table_inventory,
                    document_structure=doc_structure,
                    source_frontmatter_anchors=getattr(doc_structure, "source_frontmatter_anchors", None),
                    arbiter=arbiter,
                )

            commit_object_roles(structured, figure_inventory, table_inventory, arbiter=arbiter)
        finally:
            arbiter.close()
        write_figure_inventory(artifacts.blocks_structured.parent / "figure_inventory.json", figure_inventory)
        write_table_inventory(artifacts.blocks_structured.parent / "table_inventory.json", table_inventory)

        # ponytail: writes entire list again; if throughput matters, write only changed blocks
        from paperforge.worker.ocr_blocks import write_structured_blocks_jsonl as _write_structured_blocks_jsonl
        _write_structured_blocks_jsonl(artifacts.blocks_structured, structured)

        return {
            "figure_inventory": figure_inventory,
            "table_inventory": table_inventory,
            "reader_payload": reader_payload,
            # post_match_normalize returns new row objects; without these the
            # render/health phases would read the pre-match rows while the disk
            # artifact already holds the committed ones.
            "structured": structured,
            "doc_structure": doc_structure,
            "effective_arbiter_identity": effective_arbiter_identity,
        }

    # ── Phase 4: objects, render, health ──
    def _phase4_render_health(
        structured: list[dict],
        resolved: dict,
        figure_inventory: dict,
        table_inventory: dict,
        reader_payload: dict,
        doc_structure: dict,
        ocr_meta: dict,
        source_pdf_path: Path | None,
    ) -> tuple["RenderOutput", str]:
        """Extract object artifacts, render fulltext markdown, build health report.
        Returns (RenderOutput, health_overall) tuple."""
        from paperforge.worker.ocr_objects import (
            _finalize_cross_page_delivery,
            extract_and_write_objects,
            _resolve_object_crop_pdf_path,
        )

        _source_pdf_path = _resolve_object_crop_pdf_path(source_pdf_path, ocr_meta)

        page_dimensions_by_page: dict[int, tuple[int, int]] = {}
        for block in structured:
            page = int(block.get("page", 0) or 0)
            width = int(block.get("page_width", 0) or 0)
            height = int(block.get("page_height", 0) or 0)
            if page and width and height and page not in page_dimensions_by_page:
                page_dimensions_by_page[page] = (width, height)

        extract_and_write_objects(
            pdf_path=_source_pdf_path,
            figure_inventory=figure_inventory,
            table_inventory=table_inventory,
            asset_root=paper_root / "assets",
            render_root=paper_root / "render",
            page_dimensions_by_page=page_dimensions_by_page,
            structured_blocks=structured,
            use_disk_page_cache=False,
            reuse_existing_assets=structure_only,
        )

        if any(
            reservation.get("delivery_status") == "FAILED"
            for reservation in figure_inventory.get("association_reservations", [])
        ):
            from paperforge.worker.ocr_figure_reader import synthesize_reader_figures

            reader_payload = synthesize_reader_figures(
                figure_inventory,
                structured_blocks=structured,
                document_structure=doc_structure,
            )
            write_json(paper_root / "structure" / "reader_figures.json", reader_payload)

        from paperforge.worker.ocr_render import RenderOutput, render_fulltext_markdown, write_render_outputs

        rebuild_page_count = ocr_meta.get("page_count", 0) or 0
        if not rebuild_page_count:
            all_rebuild_pages = {int(b["page"]) for b in structured if b.get("page")}
            rebuild_page_count = max(all_rebuild_pages) if all_rebuild_pages else 0
        rendered = render_fulltext_markdown(
            structured_blocks=structured,
            resolved_metadata=resolved,
            figure_inventory=figure_inventory,
            table_inventory=table_inventory,
            page_count=rebuild_page_count,
            document_structure=doc_structure,
            reader_payload=reader_payload,
            return_events=True,
        )

        if _finalize_cross_page_delivery(
            figure_inventory,
            asset_root=paper_root / "assets",
            render_root=paper_root / "render",
            fulltext_markdown=rendered.markdown,
        ):
            from paperforge.worker.ocr_figure_reader import synthesize_reader_figures

            reader_payload = synthesize_reader_figures(
                figure_inventory,
                structured_blocks=structured,
                document_structure=doc_structure,
            )
            write_json(paper_root / "structure" / "reader_figures.json", reader_payload)
            rendered = render_fulltext_markdown(
                structured_blocks=structured,
                resolved_metadata=resolved,
                figure_inventory=figure_inventory,
                table_inventory=table_inventory,
                page_count=rebuild_page_count,
                document_structure=doc_structure,
                reader_payload=reader_payload,
                return_events=True,
            )
        from paperforge.worker.ocr_figures import write_figure_inventory

        write_figure_inventory(artifacts.blocks_structured.parent / "figure_inventory.json", figure_inventory)
        from paperforge.worker.ocr_health import build_ocr_health, build_ocr_raw_integrity_health, write_ocr_health

        health_report = build_ocr_health(
            page_count=ocr_meta.get("page_count", 0),
            raw_blocks_count=len(all_raw_blocks),
            structured_blocks=structured,
            figure_inventory=figure_inventory,
            table_inventory=table_inventory,
            doc_structure=doc_structure,
            reader_payload=reader_payload,
            rendered_markdown=rendered.markdown,
        )
        health_report["ocr_raw_integrity"] = build_ocr_raw_integrity_health(all_raw_blocks)
        write_ocr_health(paper_root / "health", health_report)

        from paperforge.worker.ocr_decisions import collect_decisions, write_decision_log

        write_decision_log(paper_root / "health" / "decision_log.jsonl", collect_decisions(structured))

        return rendered, health_report.get("overall", "unknown")

    # ── Phase 5: indexes, version flags, write meta ──
    def _phase5_finalize(
        resolved: dict,
        structured: list[dict],
        rendered: "RenderOutput",
        span_meta_patch: dict,
        health_overall: str = "unknown",
        effective_arbiter_identity: dict[str, str] | None = None,
    ) -> tuple[str, str]:
        """Rebuild indexes, apply version flags, write meta.json. Returns validate verdict."""
        from paperforge.worker.ocr_index import build_role_indexes, write_role_index

        role_indexes = build_role_indexes(
            structured_blocks=structured,
            resolved_metadata=resolved,
        )
        write_role_index(paper_root / "index", role_indexes)

        from paperforge.retrieval.structure_tree import build_structure_tree, write_structure_tree

        structure_tree = build_structure_tree(
            heading_events=rendered.heading_events,
            emitted_block_events=rendered.emitted_block_events,
            structured_blocks=structured,
        )
        write_structure_tree(paper_root / "index", structure_tree)

        meta = ocr_meta
        meta.update(span_meta_patch)
        meta = _apply_post_rebuild_version_flags(
            meta,
            vault=vault,
            key=key,
            arbiter_identity=effective_arbiter_identity,
        )
        meta["ocr_status"] = "done"

        from paperforge.worker.ocr_render import write_render_outputs

        meta = write_render_outputs(
            render_root=paper_root / "render",
            user_fulltext=artifacts.compat_fulltext,
            markdown=rendered.markdown,
            heading_events=rendered.heading_events,
            emitted_block_events=rendered.emitted_block_events,
            meta=meta,
            rebuild_increment=True,
        )
        # Cross-page counting: rendered markers can omit blank
        # (missing-text) pages, so marker count is NOT the total page
        # count and a shortfall vs recorded meta is no conflict. Total
        # evidence (recorded page_count / source_page_count / structured
        # max / markers) is preserved in source_page_count; page_count
        # itself is the actually rendered count the validator compares
        # against the markers.
        _actual_pages = rendered.markdown.count("<!-- page ")
        _old_page_count = int(meta.get("page_count") or 0)
        _source_page_count = int(meta.get("source_page_count") or 0)
        _structured_max = max(
            (int(b.get("page") or 0) for b in structured if isinstance(b, dict)),
            default=0,
        )
        _total_pages = max(_old_page_count, _source_page_count, _structured_max, _actual_pages)
        if _total_pages:
            meta["source_page_count"] = _total_pages
        if _actual_pages:
            meta["page_count"] = _actual_pages
        elif _structured_max:
            meta["page_count"] = _structured_max
        elif _total_pages:
            meta["page_count"] = _total_pages
        paths_dict = {"ocr": pipeline_paths(vault)["ocr"]}
        _status, _err = validate_ocr_meta(paths_dict, meta)
        meta["ocr_status"] = _status
        meta["error"] = _err if _err else ""
        meta["ocr_health_overall"] = health_overall
        if _status in ("done", "done_degraded") and not _err:
            # Verified local rebuild: stamp quality signature (cloud
            # reparse paths remove it so warnings are re-evaluated).
            from paperforge.integrations.pfocr.engine import compute_target_upgrade_sig

            meta["quality_checked_sig"] = compute_target_upgrade_sig()
        write_json(artifacts.meta_json, meta)
        return _status, _err

    # ── Execute phases ── Transactional: snapshot the previous version first;
    # any phase failure, validation failure, or hash-publish failure restores
    # it untouched (pending marker stays, nothing downstream is published).
    snapdir, snap_entries = _snapshot_paper(paper_root, artifacts)
    try:
        phase1_result = _phase1_span_and_lines()
        span_meta_patch = phase1_result["span_meta_patch"]
        source_pdf_path = phase1_result["source_pdf_path"]
        page_pdf_lines_by_page = phase1_result["page_pdf_lines_by_page"]

        phase2_result = _phase2_build_structured(source_pdf_path, page_pdf_lines_by_page)
        structured = phase2_result["structured"]
        doc_structure = phase2_result["doc_structure"]
        resolved = phase2_result["resolved"]
        source_meta = phase2_result["source_meta"]

        phase3_result = _phase3_figure_tables(
            structured, page_pdf_lines_by_page, source_meta, doc_structure, source_pdf_path=source_pdf_path
        )
        structured = phase3_result["structured"]
        doc_structure = phase3_result["doc_structure"]
        figure_inventory = phase3_result["figure_inventory"]
        table_inventory = phase3_result["table_inventory"]
        reader_payload = phase3_result["reader_payload"]
        effective_arbiter_identity = phase3_result.get("effective_arbiter_identity")

        # ── Backup current render before overwriting ──
        from paperforge.worker.ocr_versions import backup_render_before_rebuild
        backup_render_before_rebuild(paper_root)

        rendered, health_overall = _phase4_render_health(
            structured, resolved, figure_inventory, table_inventory,
            reader_payload, doc_structure, ocr_meta, source_pdf_path,
        )

        vstatus, verr = _phase5_finalize(
            resolved,
            structured,
            rendered,
            span_meta_patch,
            health_overall=health_overall,
            effective_arbiter_identity=effective_arbiter_identity,
        )
    except BaseException:
        _restore_paper(snap_entries)
        with contextlib.suppress(OSError):
            shutil.rmtree(snapdir)
        raise

    if vstatus not in ("done", "done_degraded") or verr:
        _restore_paper(snap_entries)
        with contextlib.suppress(OSError):
            shutil.rmtree(snapdir)
        return {
            "key": key,
            "status": "failed",
            "reason": "validation_failed",
            "error": f"{vstatus}: {verr}",
        }

    # #126: verified success — publish the canonical hash, then clear the
    # publication marker (commit point). Missing artifacts leave the marker
    # and restore the previous version instead of reporting a false success.
    if publish_ocr_result_hash(paper_root) is None:
        _restore_paper(snap_entries)
        with contextlib.suppress(OSError):
            shutil.rmtree(snapdir)
        return {
            "key": key,
            "status": "failed",
            "reason": "hash_publish_failed",
            "error": "result-hash publish failed: artifacts missing",
        }
    if user_drifted:
        for _p, _dest in snap_entries:
            if _p == artifacts.compat_fulltext and _dest is not None:
                shutil.copy2(_dest, artifacts.compat_fulltext)
                break
    with contextlib.suppress(OSError):
        shutil.rmtree(snapdir)
    clear_result_hash_pending(paper_root)

    try:
        from paperforge.lineage import workspace_dir_for_key
        from paperforge.worker.asset_index import sync_workspace_visual_assets

        ws_dir = workspace_dir_for_key(vault, key)
        if ws_dir is not None and ws_dir.exists():
            sync_workspace_visual_assets(paper_root, ws_dir, key)
    except Exception:
        pass

    # 2026-08-16: rebuild is an OCR-subsystem repair — it must also bring a
    # LEGACY meta's version payload up to date (pdf_fingerprint + the
    # P0-B raw_blocks_hash), otherwise provenance stays unknown forever and
    # a perfectly intact restored snapshot never becomes searchable.
    try:
        import json as _json
        from pathlib import Path as _P

        meta_path = paper_root / "meta.json"
        if meta_path.exists():
            meta = _json.loads(meta_path.read_text(encoding="utf-8"))
            rv = meta.get("raw_version") or {}
            raw = paper_root / "canonical" / "blocks.raw.jsonl"
            if raw.exists():
                import hashlib as _hashlib

                rv["raw_blocks_hash"] = (
                    "sha256:" + _hashlib.sha256(raw.read_bytes()).hexdigest()
                )
            if ocr_meta and ocr_meta.get("source_pdf"):
                from paperforge.worker.ocr_artifacts import compute_pdf_fingerprint

                src = str(ocr_meta.get("source_pdf", ""))
                # Unified locator resolution: wikilink / vault-relative /
                # storage: / storage-KEY-dir fallback — a renamed or
                # restore-shuffled filename must not leave fp unknown.
                from paperforge.pdf_resolver import resolve_pdf_path
                from paperforge.config import load_vault_config

                vc = load_vault_config(vault)
                zd = str(vc.get("zotero_data_dir", "") or "")
                resolved = resolve_pdf_path(src, True, vault, _P(zd) if zd else None)
                if resolved:
                    src = resolved
                src_path = _P(src)
                fp = compute_pdf_fingerprint(src_path) if src_path.exists() else "unknown"
                # Fill only a missing/unknown fingerprint; never overwrite a
                # strong stored one (that would rebind old raw blocks to a
                # replacement PDF). Offline (unknown-source) rebuilds never
                # record the currently resolved PDF's fingerprint at all.
                if (
                    not offline_no_pdf
                    and fp != "unknown"
                    and rv.get("pdf_fingerprint") in (None, "", "unknown")
                ):
                    rv["pdf_fingerprint"] = fp
            meta["raw_version"] = rv
            meta_path.write_text(_json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
    except Exception:  # noqa: BLE001 — version-payload repair is best-effort
        pass
    return {"key": key, "status": "ok"}
def _init_rebuild_worker() -> None:
    """Mark child workers so nested page-render process pools stay disabled."""
    import os

    os.environ["PAPERFORGE_IN_REBUILD_WORKER"] = "1"


def _run_parallel_rebuild(
    vault: Path, keys: list[str], workers: int,
    on_progress: Callable[[str], None] | None = None,
    stop_check: Callable[[], bool] | None = None,
    structure_only: bool = False,
) -> list[dict]:
    """Run rebuild in parallel using a bounded sliding-window process pool.

    Keeps up to `workers` futures active without chunk-barrier stalls while
    honoring `stop_check` before every new submission; in-flight futures finish.
    """
    from concurrent.futures import FIRST_COMPLETED, ProcessPoolExecutor, wait

    results: list[dict] = []
    key_iter = iter(keys)
    pending: dict = {}

    with ProcessPoolExecutor(max_workers=workers, initializer=_init_rebuild_worker) as executor:
        while True:
            while len(pending) < workers:
                if stop_check is not None and stop_check():
                    break
                try:
                    k = next(key_iter)
                except StopIteration:
                    break
                fut = (
                    executor.submit(_rebuild_one_paper, vault, k, structure_only=True)
                    if structure_only
                    else executor.submit(_rebuild_one_paper, vault, k)
                )
                pending[fut] = k

            if not pending:
                break

            done_futs, _ = wait(pending.keys(), return_when=FIRST_COMPLETED)
            for future in done_futs:
                key = pending.pop(future)
                try:
                    result = future.result()
                    results.append(result)
                except Exception as e:
                    result = {"key": key, "status": "failed", "error": str(e)}
                    results.append(result)
                if on_progress is not None:
                    on_progress(key, result)

            if stop_check is not None and stop_check() and not pending:
                break
    return results


def _aggregate_rebuild_results(
    keys: list[str], results: list[dict],
) -> dict:
    """Normalize per-key results into the structured result contract."""
    done = {result["key"] for result in results}
    success_keys = [r["key"] for r in results if r.get("status") == "ok"]
    failed_keys = [r["key"] for r in results if r.get("status") == "failed"]
    skipped = [
        {"key": r["key"], "reason": r.get("reason", "stopped")}
        for r in results
        if r.get("status") == "skipped"
    ]
    # keys never started (user stop between chunks/papers)
    skipped.extend({"key": key, "reason": "stopped"} for key in keys if key not in done)
    return {
        "success_keys": success_keys,
        "failed_keys": failed_keys,
        "skipped": skipped,
        "results": results,
        "rebuild_count": len(success_keys),
    }


def run_derived_rebuild_for_keys(
    vault: Path,
    keys: list[str],
    progress_bar=None,
    checkpoint_dir: Path | None = None,
    parallel: int = 4,
    on_progress: Callable[[str, dict] | None, None] | None = None,
    stop_check: Callable[[], bool] | None = None,
    structure_only: bool = False,
) -> dict:
    """Run derived-layer rebuild for the given paper keys without raw OCR rerun.

    Rebuilds: structured blocks, metadata, figure/table inventories, objects,
    render outputs, and health — from stored raw blocks only.

    Returns the structured result contract (#126):
    ``{"success_keys", "failed_keys", "skipped": [{key, reason}], "results",
    "rebuild_count"}``.

    Args:
        vault: Vault root path.
        keys: Paper keys to rebuild.
        progress_bar: Optional progress bar wrapper (tqdm-style).
        checkpoint_dir: Deprecated, kept for backward compatibility.
        parallel: Number of parallel workers (0 = serial). Default 4.
        on_progress: Optional callback called with (key, result) after each
            paper completes.
        stop_check: Optional callable returning True if stop was requested.
            Checked before each paper (serial) or chunk (parallel).
    """
    if not keys:
        return _aggregate_rebuild_results(keys, [])

    workers = int(parallel) if parallel else 0

    if workers > 0 and len(keys) > 1:
        results = _run_parallel_rebuild(vault, keys, workers,
                                        on_progress=on_progress, stop_check=stop_check,
                                        structure_only=structure_only)
        agg = _aggregate_rebuild_results(keys, results)
    else:
        results = []
        keys_iter = progress_bar(keys, desc="OCR rebuild") if progress_bar else keys
        for key in keys_iter:
            if stop_check is not None and stop_check():
                break
            try:
                result = (
                    _rebuild_one_paper(vault, key, structure_only=True)
                    if structure_only
                    else _rebuild_one_paper(vault, key)
                )
            except Exception as exc:  # noqa: BLE001 — per-key failure is a result, not a crash
                result = {"key": key, "status": "failed", "error": str(exc)}
            results.append(result)
            if on_progress is not None:
                on_progress(key, result)
        agg = _aggregate_rebuild_results(keys, results)

    success_keys = agg.get("success_keys") or []
    if success_keys:
        try:
            from paperforge.services.vault_engine import sync_ocr_catalog

            sync_ocr_catalog(vault, keys=list(success_keys), clear_upgrade_errors=True)
        except Exception as exc:  # noqa: BLE001 — surfaced below, never swallowed
            # Catalog stays stale: report it on the aggregate and record a
            # blocked failure per key so the next plan does not auto-repeat
            # these rebuilds against a catalog that never learned of them.
            logger.warning("sync_ocr_catalog failed after rebuild (catalog stale): %s", exc, exc_info=True)
            agg["catalog_stale"] = True
            agg["catalog_sync_error"] = f"{type(exc).__name__}: {exc}"[:240]
            agg["catalog_stale_keys"] = list(success_keys)
        try:
            from paperforge.memory.builder import build_for_keys

            build_for_keys(vault, list(success_keys))
        except Exception:  # noqa: BLE001 — retrieval/manifest sync is best-effort
            pass

    failure_details: list[dict] = []
    for item in agg.get("results") or ():
        if not isinstance(item, dict):
            continue
        st = str(item.get("status") or "")
        if st in ("failed", "skipped"):
            err_cls, err_code, err_msg = classify_rebuild_failure(item)
            failure_details.append(
                {
                    "key": item.get("key") or "",
                    "status": st,
                    "error_class": err_cls,
                    "error_code": err_code,
                    "error_msg": err_msg,
                }
            )
    if agg.get("catalog_stale"):
        for _k in agg.get("catalog_stale_keys") or ():
            failure_details.append(
                {
                    "key": _k,
                    "status": "failed",
                    "error_class": "blocked",
                    "error_code": "catalog_sync_failed",
                    "error_msg": str(agg.get("catalog_sync_error") or "sync_ocr_catalog failed")[:240],
                }
            )
    if failure_details:
        try:
            from paperforge.integrations.pfocr.engine import compute_target_upgrade_sig
            from paperforge.services.vault_engine import record_ocr_upgrade_failures

            record_ocr_upgrade_failures(
                vault,
                failure_details,
                target_sig=compute_target_upgrade_sig(),
            )
        except Exception:  # noqa: BLE001 — failure recording is best-effort
            pass
    agg["failure_details"] = failure_details
    return agg




def _enrich_meta_from_paper_note(vault: Path, key: str, meta_path: Path) -> None:
    """Read the paper note's Zotero frontmatter and inject into meta.json.

    This ensures legacy backfill captures the real title/authors/DOI from
    Zotero rather than relying on OCR frontmatter guessing.
    """
    try:
        from paperforge.worker._utils import pipeline_paths

        paths = pipeline_paths(vault)
        lit_dir = paths.get("literature")
        if lit_dir and lit_dir.exists():
            pattern = f"**/{key}*.md"
            matches = list(lit_dir.rglob(pattern))
            # Filter to exact key match: the note file is named <key>.md
            note = next((m for m in matches if m.stem == key), None)
            if note and note.exists():
                from paperforge.adapters.obsidian_frontmatter import read_frontmatter_dict

                content = note.read_text(encoding="utf-8", errors="replace")
                fm = read_frontmatter_dict(content)
                if not fm:
                    return
                meta = read_json(meta_path) if meta_path.exists() else {}
                changed = False
                # Always re-extract authors on rebuild — source_metadata may carry stale
                # first-author-only entries from previous runs with no way to detect them
                if meta.get("authors_source") != "zotero":
                    meta.pop("authors", None)
                    meta.pop("authors_incomplete", None)
                    meta.pop("authors_source", None)
                    meta.pop("first_author", None)
                    changed = True
                for field in ("title", "authors", "year", "journal", "doi"):
                    if field not in meta or not meta.get(field):
                        val = fm.get(field)
                        if val:
                            meta[field] = val
                            changed = True
                if (not meta.get("authors")) and fm.get("first_author"):
                    meta["authors"] = [str(fm["first_author"])]
                    meta["first_author"] = str(fm["first_author"])
                    meta["authors_incomplete"] = True
                    meta["authors_source"] = "paper_note.first_author_fallback"
                    changed = True
                # Fallback: if authors still incomplete, read from formal-library.json
                if meta.get("authors_incomplete") or not meta.get("authors"):
                    index_path = paths.get("index")
                    if index_path and index_path.exists():
                        try:
                            idx_data = read_json(index_path)
                            idx_entry = next(
                                (e for e in (idx_data.get("items") or []) if e.get("zotero_key") == key),
                                None,
                            )
                            if idx_entry and idx_entry.get("authors"):
                                meta["authors"] = list(idx_entry["authors"])
                                meta.pop("authors_incomplete", None)
                                meta["authors_source"] = "formal_library"
                                changed = True
                        except Exception:
                            pass
                if changed:
                    write_json(meta_path, meta)
    except Exception:
        pass


enrich_meta_from_paper_note = _enrich_meta_from_paper_note


def backfill_from_result(vault: Path, key: str, offline_no_pdf: bool | None = None) -> dict:
    """Backfill all derived OCR artifacts from an existing result.json.

    For papers that were OCR'd before the structured pipeline existed,
    this reads the stored result.json, normalizes it, and runs the
    full postprocess pipeline to produce all Phase 1-5 artifacts.

    Args:
        vault: Vault root path.
        key: Zotero key of the paper to backfill.

    Returns:
        Dict with backfill_status and paper_key.
    """
    from paperforge.worker._utils import pipeline_paths
    from paperforge.worker.ocr import postprocess_ocr_result

    ocr_root = pipeline_paths(vault)["ocr"]
    paper_dir = ocr_root / key
    result_path = paper_dir / "json" / "result.json"

    if not result_path.exists():
        return {"backfill_status": "skipped_no_result", "paper_key": key}

    try:
        raw = read_json(result_path)
    except Exception:
        return {"backfill_status": "failed_read", "paper_key": key}

    # Normalize: legacy result.json may be {"pages": [...]} dict or a list directly
    if isinstance(raw, dict):
        all_results = raw.get("pages", [])
        if not isinstance(all_results, list):
            all_results = [raw]
    elif isinstance(raw, list):
        all_results = raw
    else:
        return {"backfill_status": "failed_format", "paper_key": key}

    if not all_results:
        return {"backfill_status": "skipped_empty", "paper_key": key}

    # Self-enforced source identity: conflict blocks the salvage; unknown
    # (no-index) papers salvage OFFLINE — the current PDF is never attached
    # to blocks regenerated from the old result.json. Callers may pass
    # offline_no_pdf explicitly; None means derive it here.
    if offline_no_pdf is None:
        try:
            _bf_issue = _source_issue(vault, key)
        except Exception:  # noqa: BLE001 — unverifiable source: offline only
            _bf_issue = "source_unknown"
        if _bf_issue == "source_conflict":
            return {
                "backfill_status": "failed",
                "paper_key": key,
                "error": "source_conflict: refusing to backfill from result.json against a conflicting source",
            }
        offline_no_pdf = _bf_issue == "source_unknown"

    try:
        # Inject Zotero metadata from paper note frontmatter before postprocess
        _enrich_meta_from_paper_note(vault, key, paper_dir / "meta.json")

        # Resolve source_pdf so extract_and_write_objects can crop figures/tables
        try:
            meta_before = read_json(paper_dir / "meta.json") if (paper_dir / "meta.json").exists() else {}
            src = "" if offline_no_pdf else str(meta_before.get("source_pdf", ""))
            if src and "storage:" in src:
                from paperforge.pdf_resolver import resolve_junction, resolve_pdf_path

                pf_cfg = read_json(vault / "paperforge.json") if (vault / "paperforge.json").exists() else {}
                zotero_path = None
                zotero_dir = pf_cfg.get("zotero_data_dir", "") or pf_cfg.get("zotero_link", "")
                if zotero_dir:
                    zotero_path = Path(zotero_dir)
                    if not zotero_path.is_absolute():
                        zotero_path = resolve_junction((vault / zotero_dir).resolve())
                resolved = resolve_pdf_path(src, True, vault, zotero_path)
                if not resolved and zotero_path and src.startswith("storage:"):
                    storage_key = src[len("storage:") :].split("/")[0].strip()
                    storage_dir = (zotero_path / "storage" / storage_key).resolve()
                    if storage_dir.exists():
                        pdfs = [f for f in storage_dir.iterdir() if f.suffix.lower() == ".pdf"]
                        if pdfs:
                            resolved = str(pdfs[0])
                if resolved:
                    meta_before["source_pdf"] = resolved
                    write_json(paper_dir / "meta.json", meta_before)
        except Exception:
            pass

        # Single-source-of-truth: pass the meta we will persist so the
        # version payloads written inside postprocess land in the SAME
        # object written back below (no second read that loses fields).
        meta = read_json(paper_dir / "meta.json") if (paper_dir / "meta.json").exists() else {}
        saved_source_pdf = str(meta.get("source_pdf", ""))
        if offline_no_pdf:
            meta["source_pdf"] = ""
        _, _, _, _, meta = postprocess_ocr_result(
            vault, key, all_results, meta=meta, preserve_raw_result=True
        )
        if offline_no_pdf:
            meta["source_pdf"] = saved_source_pdf

        # Add backfill metadata
        meta_path = paper_dir / "meta.json"
        meta["is_backfilled"] = True
        meta["backfilled_at"] = __import__("datetime").datetime.now().isoformat()
        meta["ocr_status"] = "done"
        # Fix assets_path from legacy images/ to structured assets/
        if meta.get("assets_path", "").endswith("/images"):
            meta["assets_path"] = meta["assets_path"].replace("/images", "/assets")
        elif meta.get("assets_path", "").endswith("\\images"):
            meta["assets_path"] = meta["assets_path"].replace("\\images", "\\assets")
        # Verified salvage rebuild: stamp quality signature like other
        # local rebuilds (postprocess above removed any stale value).
        from paperforge.integrations.pfocr.engine import compute_target_upgrade_sig

        meta["quality_checked_sig"] = compute_target_upgrade_sig()
        write_json(meta_path, meta)

        return {"backfill_status": "done", "paper_key": key}
    except Exception as e:
        return {"backfill_status": "failed", "paper_key": key, "error": str(e)}


def select_legacy_papers_for_backfill(papers: list[dict]) -> list[str]:
    """Filter papers that need legacy backfill.

    Args:
        papers: List of paper dicts with is_legacy and can_backfill flags.

    Returns:
        List of zotero_keys needing backfill.
    """
    return [p["zotero_key"] for p in papers if p.get("is_legacy") and p.get("can_backfill")]
