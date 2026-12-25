"""Host adapter projecting ``paperforge_ocr`` bundles into PaperForge vault contracts."""

from __future__ import annotations

import contextlib
import hashlib
import json
import logging
import os
import shutil
import tempfile
from collections.abc import Mapping, Sequence
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Literal

import paperforge_ocr
from paperforge_ocr import (
    BundleResult,
    EngineOptions,
    derive_document,
    parse_document,
    project_bundle,
)
from paperforge_ocr.ir.geometry import CoordinateSpace
from paperforge_ocr.runtime.errors import BundleCorruptionError

from paperforge.config import paperforge_paths
from paperforge.core.io import read_json, write_json, write_json_atomic, write_text_atomic
from paperforge.integrations._host_tx import (
    FileSnapshot,
    discard_temp_dir,
    require_free_space,
    unused_sibling,
)
from paperforge.pdf_resolver import resolve_source_pdf
from paperforge.render_audit import audit_paper, write_audit_failure_report
from paperforge.worker.ocr_artifacts import (
    artifact_paths_for_root,
    build_version_payload,
    compute_json_hash,
    compute_pdf_fingerprint,
)
from paperforge.worker.ocr_blocks import (
    write_raw_blocks_jsonl,
    write_structured_blocks_jsonl,
)
from paperforge.worker.ocr_errors import OCRPostprocessError
from paperforge.worker.ocr_fulltext_state import (
    create_pre_rebuild_backup,
    get_fulltext_drift_state,
    prune_pre_rebuild_backups,
)
from paperforge.worker.ocr_hash import (
    clear_result_hash_pending,
    create_result_hash_pending,
    publish_ocr_result_hash,
)
from paperforge.worker.ocr_metadata import (
    extract_frontmatter_candidates,
    resolve_metadata,
    write_resolved_metadata,
)
from paperforge.worker.ocr_versions import (
    EXPECTED_OCR_RAW_SCHEMA_VERSION,
    OCR_PIPELINE_VERSION,
    backup_render_before_rebuild,
    classify_version_state,
    compute_structured_hash,
    expected_derived_payload,
    expected_raw_payload,
    resolve_arbiter_runtime_identity,
)

logger = logging.getLogger(__name__)


# Backward-compatible private aliases preserved for existing callers/tests
# (e.g. monkeypatch.setattr(adapter, "_require_free_space", ...)).
_require_free_space = require_free_space
_FileSnapshot = FileSnapshot
_discard_temp_dir = discard_temp_dir
_unused_sibling = unused_sibling


def _swap_bundle(stage_bundle: Path, ocr_root: Path) -> Path | None:
    """Move a staged bundle into the live slot; returns the old-bundle backup
    (caller discards it) or None. On failure the old bundle is restored."""
    live = ocr_root / ".pfocr-bundle"
    backup: Path | None = None
    if live.exists():
        backup = unused_sibling(ocr_root, ".pfocr-bundle-old-")
        os.replace(live, backup)
    try:
        stage_bundle.parent.mkdir(parents=True, exist_ok=True)
        os.replace(stage_bundle, live)
    except BaseException:
        if backup is not None:
            os.replace(backup, live)
            backup = None
        raise
    return backup


class _RebuildGateError(Exception):
    """Acceptance-gate failure inside a pfocr rebuild (rollback, then report)."""

    def __init__(self, reason: str, message: str) -> None:
        super().__init__(message)
        self.reason = reason


def _source_issue_for(vault: Path, key: str) -> str:
    from paperforge.worker.ocr_source import source_issue

    return source_issue(vault, key)


class _ProjectionTxn(dict):
    """Health-report dict carrying the pre-commit backup for rollback."""

    def __init__(self, report: dict[str, Any], backup_dir: Path, backups: list[tuple[Path, Path | None]]) -> None:
        super().__init__(report)
        self._backup_dir = backup_dir
        self._backups = backups

    def rollback(self) -> None:
        for live, backup in reversed(self._backups):
            if live.is_dir() and not live.is_symlink():
                shutil.rmtree(live)
            elif live.exists() or live.is_symlink():
                live.unlink()
            if backup is not None:
                live.parent.mkdir(parents=True, exist_ok=True)
                os.replace(backup, live)
        self.discard()

    def discard(self) -> None:
        discard_temp_dir(self._backup_dir)


def _clear_bundle_dir(bundle_dir: Path, expected_parent: Path) -> None:
    """Safely remove a paper-scoped ``.pfocr-bundle`` directory without silent errors."""
    if bundle_dir.name != ".pfocr-bundle" or bundle_dir.parent != expected_parent:
        raise ValueError(
            f"Refusing to clear unexpected bundle directory: {bundle_dir} (expected under {expected_parent})"
        )
    if not bundle_dir.exists():
        return
    with contextlib.suppress(FileNotFoundError):
        shutil.rmtree(bundle_dir)


def _resolve_engine_options(*, materialize_assets: bool = True) -> EngineOptions:
    raw_mode = os.environ.get("PAPERFORGE_OCR_ARBITER", "hybrid").strip().lower()
    if raw_mode in {"0", "false", "no", "off", "disabled"}:
        arbiter_mode: Literal["hybrid", "geom_only", "off"] = "off"
    elif raw_mode in {"geom", "geom_only"}:
        arbiter_mode = "geom_only"
    else:
        arbiter_mode = "hybrid"

    raw_backend = os.environ.get("PAPERFORGE_OCR_PDF_BACKEND", "pdfium").strip().lower()
    pdf_backend: Literal["pdfium", "pymupdf"] = "pymupdf" if raw_backend == "pymupdf" else "pdfium"
    return EngineOptions(
        arbiter_mode=arbiter_mode,
        pdf_backend=pdf_backend,
        materialize_assets=materialize_assets,
        export_markdown=True,
    )


def _normalize_raw_source(all_results: Any) -> tuple[Any, str]:
    """Normalize PaddleOCR / preparsed input shapes and pick provider name."""
    normalized = all_results
    if (
        isinstance(normalized, Mapping)
        and "pages" in normalized
        and "layoutParsingResults" not in normalized
        and "prunedResult" not in normalized
    ):
        pages = normalized.get("pages")
        if isinstance(pages, Sequence) and not isinstance(pages, (str, bytes)):
            normalized = list(pages)
    elif isinstance(normalized, Sequence) and not isinstance(normalized, (str, bytes)):
        unwrapped: list[Any] = []
        changed = False
        for item in normalized:
            if (
                isinstance(item, Mapping)
                and "pages" in item
                and "layoutParsingResults" not in item
                and "prunedResult" not in item
                and isinstance(item.get("pages"), Sequence)
            ):
                unwrapped.extend(item["pages"])
                changed = True
            else:
                unwrapped.append(item)
        if changed:
            normalized = unwrapped

    if _is_paddleocr_payload(normalized) or (
        isinstance(normalized, Sequence)
        and not isinstance(normalized, (str, bytes))
        and len(normalized) == 0
    ):
        return normalized, "paddleocr"
    return normalized, "preparsed"


def _is_paddleocr_payload(payload: Any) -> bool:
    """Return True when *payload* matches PaddleOCR's layoutParsingResults/prunedResult shape."""
    if isinstance(payload, Mapping):
        return bool(
            "layoutParsingResults" in payload
            or "prunedResult" in payload
            or isinstance(payload.get("result"), Mapping)
            and "layoutParsingResults" in payload["result"]
            or isinstance(payload.get("data"), Mapping)
            and "layoutParsingResults" in payload["data"]
        )
    if isinstance(payload, Sequence) and not isinstance(payload, (str, bytes)) and payload:
        first = payload[0]
        return isinstance(first, Mapping) and _is_paddleocr_payload(first)
    return False


def _vault_rel_posix(path: Path, vault_root: Path) -> str:
    try:
        return str(path.relative_to(vault_root)).replace("\\", "/")
    except ValueError:
        return str(path).replace("\\", "/")


def _write_canonical_raw_blocks(
    blocks_raw_path: Path,
    bundle_result: BundleResult,
    key: str,
) -> list[dict[str, Any]]:
    raw_doc = bundle_result.raw_document
    rows: list[dict[str, Any]] = []
    for rp in sorted(raw_doc.pages, key=lambda p: p.page):
        pw = float(rp.width or 0.0)
        ph = float(rp.height or 0.0)
        for rb in rp.blocks:
            bbox = (
                rb.raw_bbox.to_list()
                if rb.raw_bbox is not None
                else rb.bbox.denormalize(CoordinateSpace.PROVIDER, pw or 1200.0, ph or 1600.0).to_list()
            )
            rows.append(
                {
                    "paper_id": key,
                    "page": rp.page,
                    "block_id": rb.block_id,
                    "raw_label": rb.raw_label,
                    "raw_order": rb.raw_order,
                    "bbox": bbox,
                    "text": rb.text,
                    "page_width": pw,
                    "page_height": ph,
                    "source": "ocr_raw",
                }
            )
    blocks_raw_path.parent.mkdir(parents=True, exist_ok=True)
    write_raw_blocks_jsonl(blocks_raw_path, rows)
    return rows


def _replace_directory_clean(src: Path, dst: Path) -> None:
    if dst.exists():
        shutil.rmtree(dst)
    if src.is_dir():
        shutil.copytree(src, dst)
    else:
        dst.mkdir(parents=True, exist_ok=True)


def _sync_structured_blocks(src_path: Path, dst_path: Path, key: str) -> list[dict[str, Any]]:
    from paperforge.worker.ocr_document import is_substantive_body_prose_block

    rows: list[dict[str, Any]] = []
    if src_path.is_file():
        for line in src_path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line:
                continue
            row = json.loads(line)
            if isinstance(row, dict):
                row["paper_id"] = key
                # PF-P1-17: rescue substantive academic body prose misclassified as
                # frontmatter_support (e.g. narrow 2-col Page-1 intro continuation).
                if str(row.get("role") or "").strip().lower() == "frontmatter_support" and is_substantive_body_prose_block(row):
                    row["role"] = "body_paragraph"
                    row["zone"] = "BODY"
                    row["render_default"] = True
                    row["index_default"] = True
                    row["role_source"] = "body_prose_rescue_guard"
                    row["_rescued_from_frontmatter_support"] = True
                rows.append(row)
    dst_path.parent.mkdir(parents=True, exist_ok=True)
    write_structured_blocks_jsonl(dst_path, rows)
    return rows


def _recover_rescued_body_blocks_in_markdown(
    fulltext_md: str,
    structured_rows: list[dict[str, Any]],
) -> str:
    """Splice any rescued body-prose blocks that were dropped by upstream markdown projection."""
    import re as _re

    if not fulltext_md or not structured_rows:
        return fulltext_md
    rescued = [r for r in structured_rows if r.get("_rescued_from_frontmatter_support")]
    if not rescued:
        return fulltext_md

    def _norm(s: str) -> str:
        return _re.sub(r"[^a-z0-9\u4e00-\u9fff]+", " ", s.lower()).strip()

    md_norm = _norm(fulltext_md)
    updated = fulltext_md
    for blk in rescued:
        txt = str(blk.get("text") or "").strip()
        if not txt:
            continue
        words = _norm(txt).split()
        if len(words) >= 8 and " ".join(words[:8]) in md_norm:
            continue
        page = int(blk.get("page") or 0)
        raw_ord = blk.get("raw_order")
        # Find preceding block on the same page by raw_order to anchor splice position
        anchor_text = ""
        if raw_ord is not None:
            same_page = [
                r
                for r in structured_rows
                if int(r.get("page") or 0) == page
                and r.get("raw_order") is not None
                and int(r.get("raw_order")) < int(raw_ord)
                and str(r.get("role") or "") in {"body_paragraph", "section_heading", "subsection_heading"}
                and str(r.get("text") or "").strip()
            ]
            if same_page:
                prev_blk = max(same_page, key=lambda r: int(r.get("raw_order") or 0))
                anchor_text = str(prev_blk.get("text") or "").strip()

        inserted = False
        if anchor_text:
            tail = anchor_text[-48:].strip()
            pos = updated.find(tail)
            if pos >= 0:
                end_pos = pos + len(tail)
                joiner = " " if (txt[0].islower() and not tail.endswith((".", "!", "?"))) else "\n\n"
                updated = updated[:end_pos] + joiner + txt + updated[end_pos:]
                inserted = True
        if not inserted:
            updated = updated.rstrip() + "\n\n" + txt + "\n"
        md_norm = _norm(updated)
    return updated


def _sync_role_index(src_path: Path, dst_path: Path, key: str) -> None:
    data = read_json(src_path) if src_path.is_file() else {}
    if not isinstance(data, dict):
        data = {}
    for val in data.values():
        if isinstance(val, list):
            for entry in val:
                if isinstance(entry, dict):
                    entry.setdefault("paper_id", entry.get("doc_id") or key)
    dst_path.parent.mkdir(parents=True, exist_ok=True)
    write_json_atomic(dst_path, data)


def _sync_structure_tree(src_path: Path, dst_path: Path, key: str) -> None:
    data = read_json(src_path) if src_path.is_file() else {"nodes": []}
    if not isinstance(data, dict):
        data = {"nodes": []}
    data["paper_id"] = key
    data.setdefault("doc_id", key)
    dst_path.parent.mkdir(parents=True, exist_ok=True)
    write_json_atomic(dst_path, data)


def _sync_health_report(
    src_path: Path,
    dst_path: Path,
    key: str,
    degradations: tuple[str, ...],
    *,
    structured_rows: list[dict[str, Any]] | None = None,
    rendered_markdown: str = "",
) -> dict[str, Any]:
    report = read_json(src_path) if src_path.is_file() else {}
    if not isinstance(report, dict):
        report = {}
    merged_degs = list(
        dict.fromkeys(
            str(d)
            for d in [*(report.get("degradations") or ()), *degradations]
            if str(d).strip()
        )
    )
    # PF-P1-17: Audit projected fulltext.md against substantive structured body blocks
    # so silent body drops never pass with overall="green" and rendered_text_gap_count=0.
    if rendered_markdown and structured_rows:
        from paperforge.worker.ocr_health import audit_dropped_body_blocks

        body_gap = audit_dropped_body_blocks(
            rendered_markdown=rendered_markdown,
            structured_blocks=structured_rows,
        )
        if body_gap["rendered_text_gap_count"] > 0:
            prev_gap = int(report.get("rendered_text_gap_count") or 0)
            new_gap = prev_gap + int(body_gap["rendered_text_gap_count"])
            report["rendered_text_gap_count"] = new_gap
            prev_ex = list(report.get("rendered_text_gap_examples") or [])
            report["rendered_text_gap_examples"] = list(
                dict.fromkeys([*prev_ex, *body_gap["rendered_text_gap_examples"]])
            )[:5]
            reason = f"rendered text gaps ({new_gap} segments missing from fulltext)"
            if reason not in merged_degs:
                merged_degs.append(reason)
            if report.get("overall") == "green":
                report["overall"] = "yellow" if new_gap == 1 else "red"

    # PI-12c: Do not emit bogus `no_numbered_figures` when matched figures exist.
    matched_figs = int(
        report.get("matched_figure_count_v2")
        or report.get("grouped_figure_match_count")
        or report.get("figure_asset_count")
        or 0
    )
    if matched_figs > 0 and isinstance(report.get("status_reasons"), list):
        report["status_reasons"] = [
            (
                {"scope": "figure", "reason": f"figure_accounting_ok:{matched_figs}/{matched_figs}"}
                if isinstance(sr, dict)
                and sr.get("scope") == "figure"
                and sr.get("reason") == "no_numbered_figures"
                else sr
            )
            for sr in report["status_reasons"]
        ]

    report["degradations"] = merged_degs
    report["degraded_reasons"] = list(merged_degs)
    report.setdefault("doc_id", key)
    report["paper_id"] = key
    dst_path.parent.mkdir(parents=True, exist_ok=True)
    write_json_atomic(dst_path, report)
    return report


def _run_render_audit(ocr_root: Path, key: str) -> None:
    try:
        audit_result = audit_paper(ocr_root.parent, key, write_report=True)
        if not isinstance(audit_result, dict):
            raise TypeError("render consistency audit returned a non-object result")
    except Exception as exc:  # noqa: BLE001 — diagnostics must not fail rendering
        try:
            write_audit_failure_report(ocr_root.parent, key, exc)
        except Exception:  # noqa: BLE001 — stale-report cleanup is best effort
            (ocr_root / "render" / "render.consistency.json").unlink(missing_ok=True)
        logger.warning("render consistency audit unavailable for %s", ocr_root, exc_info=True)


def _sync_workspace_assets(vault: Path, ocr_root: Path, key: str) -> None:
    try:
        from paperforge.lineage import workspace_dir_for_key
        from paperforge.worker.asset_index import sync_workspace_visual_assets

        ws_dir = workspace_dir_for_key(vault, key)
        if ws_dir is not None and ws_dir.exists():
            sync_workspace_visual_assets(ocr_root, ws_dir, key)
    except Exception:  # noqa: BLE001 — workspace asset sync is best effort
        pass


def _compute_raw_blocks_sha256(blocks_raw_path: Path) -> str:
    if not blocks_raw_path.is_file():
        return ""
    try:
        return "sha256:" + hashlib.sha256(blocks_raw_path.read_bytes()).hexdigest()
    except OSError:
        return ""


def _project_bundle_to_paperforge_dir(
    bundle_dir: Path,
    bundle_result: BundleResult,
    ocr_root: Path,
    key: str,
    meta: dict[str, Any],
    *,
    vault: Path,
    source_meta: dict[str, Any],
    write_raw_blocks: bool,
    rebuild_increment: bool,
    preserve_existing_assets: bool = False,
) -> dict[str, Any]:
    """Project a ``paperforge_ocr`` bundle into PaperForge's ``ocr/<KEY>/`` layout."""
    ocr_root.mkdir(parents=True, exist_ok=True)
    now_utc = datetime.now(timezone.utc)
    # User-edited root fulltext (disk diverges from the recorded machine
    # hash) is never overwritten by a new machine version; it is still
    # backed up at commit time, and acceptance validation then fails
    # closed if the preserved text no longer matches the new page count.
    preserve_user_fulltext = (
        get_fulltext_drift_state(ocr_root / "fulltext.md", meta.get("machine_fulltext_hash")) == "DRIFTED"
    )

    with tempfile.TemporaryDirectory(dir=ocr_root, prefix=".pfocr-stage-") as stage_tmp:
        stage_dir = Path(stage_tmp)
        project_bundle(
            bundle_dir,
            stage_dir,
            format="obsidian",
            mirror_root_markdown=True,
        )

        # Stage every output in a mirror tree first; live paths are swapped
        # only at commit (below), with the previous version kept rename-backed
        # up for rollback until the caller accepts the projection.
        mirror = stage_dir / "mirror"
        mirror.mkdir(parents=True, exist_ok=True)
        backups: list[tuple[Path, Path | None]] = []
        commit_items: list[tuple[Path, Path]] = []

        def _queue(mirror_path: Path, live_path: Path) -> None:
            if mirror_path.exists():
                commit_items.append((mirror_path, live_path))

        # 1. canonical/blocks.raw.jsonl
        blocks_raw_path = ocr_root / "canonical" / "blocks.raw.jsonl"
        mirror_raw = mirror / "canonical" / "blocks.raw.jsonl"
        if write_raw_blocks or not blocks_raw_path.exists():
            _write_canonical_raw_blocks(mirror_raw, bundle_result, key)
            _queue(mirror_raw, blocks_raw_path)

        # 2. structure/ (blocks.structured.jsonl + inventories + reader_figures)
        structure_dir = mirror / "structure"
        structure_dir.mkdir(parents=True, exist_ok=True)
        structured_path = structure_dir / "blocks.structured.jsonl"
        structured_rows = _sync_structured_blocks(
            stage_dir / "derived" / "blocks.structured.jsonl",
            structured_path,
            key,
        )
        for fname in ("figure_inventory.json", "table_inventory.json", "reader_figures.json"):
            src = stage_dir / "derived" / fname
            if src.is_file():
                write_json_atomic(structure_dir / fname, read_json(src))
        _queue(structure_dir, ocr_root / "structure")

        # 3. metadata/resolved_metadata.json
        metadata_dir = mirror / "metadata"
        metadata_dir.mkdir(parents=True, exist_ok=True)
        frontmatter_candidates = extract_frontmatter_candidates(structured_path)
        resolved_meta = resolve_metadata(
            source_meta,
            frontmatter_candidates,
            structured_blocks=structured_rows,
        )
        write_resolved_metadata(metadata_dir / "resolved_metadata.json", resolved_meta)
        _queue(metadata_dir / "resolved_metadata.json", ocr_root / "metadata" / "resolved_metadata.json")

        # 4. assets/
        if not (preserve_existing_assets and (ocr_root / "assets").is_dir()):
            _replace_directory_clean(stage_dir / "assets", mirror / "assets")
            _queue(mirror / "assets", ocr_root / "assets")

        # 5. render/ + root fulltext.md (user-edit backup happens at commit)
        _replace_directory_clean(stage_dir / "render", mirror / "render")
        _queue(mirror / "render", ocr_root / "render")

        fulltext_src = stage_dir / "fulltext.md"
        fulltext_md = fulltext_src.read_text(encoding="utf-8") if fulltext_src.is_file() else ""
        fulltext_md = _recover_rescued_body_blocks_in_markdown(fulltext_md, structured_rows)
        (mirror / "fulltext.md").write_text(fulltext_md, encoding="utf-8")
        if not preserve_user_fulltext:
            _queue(mirror / "fulltext.md", ocr_root / "fulltext.md")
        meta["machine_fulltext_hash"] = "sha256:" + hashlib.sha256(fulltext_md.encode("utf-8")).hexdigest()
        if rebuild_increment:
            meta["rebuild_count"] = int(meta.get("rebuild_count") or 0) + 1
            meta["rebuild_finished_at"] = now_utc.isoformat()

        # 6. health/ (ocr_health.json + decision_log.jsonl)
        health_dir = mirror / "health"
        health_dir.mkdir(parents=True, exist_ok=True)
        health_report = _sync_health_report(
            stage_dir / "quality" / "health.json",
            health_dir / "ocr_health.json",
            key,
            bundle_result.degradations,
            structured_rows=structured_rows,
            rendered_markdown=fulltext_md,
        )
        decisions_src = stage_dir / "derived" / "decisions.jsonl"
        decisions_text = decisions_src.read_text(encoding="utf-8") if decisions_src.is_file() else ""
        write_text_atomic(health_dir / "decision_log.jsonl", decisions_text)
        _queue(health_dir, ocr_root / "health")

        # 7. index/ (role-index.json + structure-tree.json)
        index_dir = mirror / "index"
        index_dir.mkdir(parents=True, exist_ok=True)
        _sync_role_index(stage_dir / "indexes" / "role-index.json", index_dir / "role-index.json", key)
        _sync_structure_tree(
            stage_dir / "indexes" / "structure-tree.json",
            index_dir / "structure-tree.json",
            key,
        )
        _queue(index_dir, ocr_root / "index")

        # Pre-commit sanity: the staged verdict must exist before any live swap.
        if not structured_rows:
            raise OCRPostprocessError("projection produced no structured blocks")
        if not fulltext_md.strip():
            raise OCRPostprocessError("projection produced empty fulltext")

        if rebuild_increment:
            backup_render_before_rebuild(ocr_root)
        backup_info = create_pre_rebuild_backup(ocr_root / "fulltext.md", now_utc)
        if backup_info:
            meta["last_backup_at"], meta["last_backup_path"] = backup_info
            prune_pre_rebuild_backups(ocr_root / "backups", keep=5)

        backup_dir = Path(tempfile.mkdtemp(dir=ocr_root, prefix=".pfocr-txn-"))
        try:
            for idx, (mirror_path, live_path) in enumerate(commit_items):
                backup_path = backup_dir / str(idx)
                has_live = live_path.exists() or live_path.is_symlink()
                if has_live:
                    live_path.parent.mkdir(parents=True, exist_ok=True)
                    os.replace(live_path, backup_path)
                try:
                    live_path.parent.mkdir(parents=True, exist_ok=True)
                    os.replace(mirror_path, live_path)
                except BaseException:
                    if has_live:
                        os.replace(backup_path, live_path)
                    raise
                backups.append((live_path, backup_path if has_live else None))
        except BaseException:
            _ProjectionTxn(health_report, backup_dir, backups).rollback()
            raise

    # 8. render/render.consistency.json (diagnostic audit of the committed tree)
    _run_render_audit(ocr_root, key)

    meta["ocr_health_overall"] = health_report.get("overall", "unknown")
    meta["pfocr_result_hash"] = bundle_result.result_hash
    stage_versions = health_report.get("stage_versions") or bundle_result.manifest.get("stage_versions")
    if isinstance(stage_versions, Mapping):
        meta["ocr_stage_versions"] = {str(k): int(v) for k, v in stage_versions.items()}
    sig_flags = health_report.get("signal_flags")
    if sig_flags is None:
        sig_flags = bundle_result.manifest.get("signal_flags")
    if sig_flags is not None:
        meta["ocr_signal_flags"] = int(sig_flags)
    arb_ident = bundle_result.manifest.get("arbiter_identity")
    if isinstance(arb_ident, Mapping):
        meta["pfocr_bundle_version"] = str(arb_ident.get("arbiter_bundle_version") or "")
    return _ProjectionTxn(health_report, backup_dir, backups)


def _populate_meta_common(
    meta: dict[str, Any],
    *,
    vault: Path,
    ocr_root: Path,
    key: str,
    page_count: int,
    now_iso: str,
    raw_version: dict[str, Any],
) -> None:
    paths = paperforge_paths(vault)
    vault_root = paths["vault"]
    fulltext_path = ocr_root / "fulltext.md"
    result_path = ocr_root / "json" / "result.json"
    images_dir = ocr_root / "images"
    structured_path = ocr_root / "structure" / "blocks.structured.jsonl"

    host_arbiter_identity = resolve_arbiter_runtime_identity()
    derived_payload = expected_derived_payload(arbiter_identity=host_arbiter_identity)

    meta["zotero_key"] = key
    meta["schema_version"] = 2
    meta["ocr_pipeline_version"] = OCR_PIPELINE_VERSION
    meta["ocr_engine"] = "paperforge-ocr"
    meta["ocr_engine_version"] = paperforge_ocr.__version__
    meta["normalize_mode"] = "seed_only"
    meta["raw_version"] = raw_version
    meta["derived_version"] = derived_payload

    state = classify_version_state(
        meta=meta,
        expected_raw=expected_raw_payload(ocr_model=str(raw_version.get("ocr_model") or "unknown")),
        expected_derived=expected_derived_payload(),
    )
    meta["raw_upgradable"] = state["raw_upgradable"]
    meta["derived_stale"] = state["derived_stale"]
    meta.pop("arbiter_degraded_only", None)
    meta.pop("arbiter_degraded_runtime_sig", None)
    meta["version_state_updated_at"] = now_iso
    meta["updated_at"] = now_iso

    if page_count > 0:
        meta["page_count"] = page_count
    rel_fulltext = _vault_rel_posix(fulltext_path, vault_root)
    meta["markdown_path"] = rel_fulltext if page_count else ""
    meta["fulltext_path"] = rel_fulltext
    meta["fulltext_md_path"] = str(fulltext_path.resolve())
    meta["json_path"] = _vault_rel_posix(result_path, vault_root)
    meta.setdefault("assets_path", _vault_rel_posix(ocr_root / "assets", vault_root))
    meta["legacy_images_path"] = _vault_rel_posix(images_dir, vault_root)
    meta["path_map"] = {"structured_truth": "assets/", "legacy_compat": "images/"}

    content_hash = compute_structured_hash(vault, key)
    if content_hash is not None:
        meta["structured_content_hash"] = content_hash
        try:
            st = structured_path.stat()
            meta["structured_mtime"] = st.st_mtime
            meta["structured_size"] = st.st_size
        except OSError:
            pass


def postprocess_with_pfocr(
    vault: Path,
    key: str,
    all_results: Any,
    meta: dict | None = None,
    *,
    preserve_raw_result: bool = False,
) -> tuple[int, str, str, str, dict]:
    """Post-process OCR results through ``paperforge_ocr`` into PaperForge layout."""
    paths = paperforge_paths(vault)
    ocr_root = paths["ocr"] / key
    artifacts = artifact_paths_for_root(paths["ocr"], key)
    json_dir = ocr_root / "json"
    images_dir = ocr_root / "images"
    raw_result_path = artifacts.result_json

    if meta is None:
        meta = read_json(artifacts.meta_json) if artifacts.meta_json.exists() else {}

    meta.setdefault("zotero_key", key)
    meta.setdefault("schema_version", 2)
    meta["normalize_mode"] = "seed_only"
    meta["ocr_pipeline_version"] = OCR_PIPELINE_VERSION
    meta["ocr_engine"] = "paperforge-ocr"
    meta["ocr_engine_version"] = paperforge_ocr.__version__

    source_pdf_path = resolve_source_pdf(vault, meta.get("source_pdf"))
    pdf_fingerprint = compute_pdf_fingerprint(source_pdf_path) if source_pdf_path else "unknown"
    preserve_existing_raw = preserve_raw_result and raw_result_path.exists()
    prior_version = meta.get("raw_version")
    if preserve_existing_raw:
        expected_fp = prior_version.get("pdf_fingerprint") if isinstance(prior_version, dict) else None
    else:
        expected_fp = meta.get("submission_pdf_fingerprint")
    if isinstance(expected_fp, str) and expected_fp.startswith("sha256:"):
        if pdf_fingerprint == "unknown":
            source_pdf_path = None
            pdf_fingerprint = expected_fp
        elif pdf_fingerprint != expected_fp:
            raise OCRPostprocessError(
                "source PDF replaced; refusing to bind OCR evidence to replacement bytes"
            )

    json_dir.mkdir(parents=True, exist_ok=True)
    images_dir.mkdir(parents=True, exist_ok=True)
    _require_free_space(ocr_root)
    snapshot = FileSnapshot(
        [raw_result_path, artifacts.raw_meta, artifacts.source_metadata, artifacts.meta_json],
        prefix=".pfocr-snap-",
    )
    create_result_hash_pending(ocr_root)
    # Parse into a staged bundle first: a parse/projection failure must leave
    # the previous result.json, bundle cache, and derived version untouched.
    # The staged bundle replaces the live one only after acceptance+publish.
    stage_bundle: Path | None = unused_sibling(ocr_root, ".pfocr-bundle-stage-")
    txn: _ProjectionTxn | None = None
    try:
        if not preserve_existing_raw:
            write_json(raw_result_path, all_results)

        result_hash = compute_json_hash(all_results if isinstance(all_results, (list, dict)) else {"data": all_results})
        now_iso = datetime.now(timezone.utc).isoformat()
        raw_meta = {
            "ocr_provider": meta.get("ocr_provider", "PaddleOCR"),
            "ocr_model": meta.get("ocr_model", "PaddleOCR"),
            "ocr_raw_schema_version": EXPECTED_OCR_RAW_SCHEMA_VERSION,
            "created_at": now_iso,
            "updated_at": now_iso,
            "pdf_fingerprint": pdf_fingerprint,
            "result_hash": result_hash,
        }
        artifacts.raw_meta.parent.mkdir(parents=True, exist_ok=True)
        write_json(artifacts.raw_meta, raw_meta)

        source_meta = {
            "zotero_key": meta.get("zotero_key", key),
            "source_pdf": meta.get("source_pdf", ""),
            "title": meta.get("title", ""),
            "authors": meta.get("authors", []),
            "year": meta.get("year", 0),
            "journal": meta.get("journal", ""),
            "doi": meta.get("doi", ""),
            "bbt_citekey": meta.get("bbt_citekey", ""),
            "source": "zotero_bbt",
        }
        artifacts.source_metadata.parent.mkdir(parents=True, exist_ok=True)
        write_json(artifacts.source_metadata, source_meta)

        normalized_source, provider_name = _normalize_raw_source(all_results)
        options = _resolve_engine_options()
        pdf_arg = source_pdf_path if (source_pdf_path and source_pdf_path.exists()) else None
        try:
            bundle_result = parse_document(
                normalized_source,
                bundle_dir=stage_bundle,
                doc_id=key,
                pdf_path=pdf_arg,
                provider=provider_name,
                options=options,
            )
        except BundleCorruptionError:
            discard_temp_dir(stage_bundle)
            bundle_result = parse_document(
                normalized_source,
                bundle_dir=stage_bundle,
                doc_id=key,
                pdf_path=pdf_arg,
                provider=provider_name,
                options=options,
            )

        txn = _project_bundle_to_paperforge_dir(
            stage_bundle,
            bundle_result,
            ocr_root,
            key,
            meta,
            vault=vault,
            source_meta=source_meta,
            write_raw_blocks=True,
            rebuild_increment=False,
        )

        page_num = len(bundle_result.raw_document.pages)
        ocr_model = str(meta.get("ocr_model", meta.get("ocr_provider", "PaddleOCR")) or "PaddleOCR")
        raw_blocks_hash = _compute_raw_blocks_sha256(artifacts.blocks_raw)
        version_payload = build_version_payload(
            pdf_fingerprint=pdf_fingerprint,
            result_json_hash=result_hash,
            ocr_model=ocr_model,
            raw_blocks_hash=raw_blocks_hash,
            arbiter_identity=resolve_arbiter_runtime_identity(),
        )
        _populate_meta_common(
            meta,
            vault=vault,
            ocr_root=ocr_root,
            key=key,
            page_count=page_num,
            now_iso=now_iso,
            raw_version=version_payload["raw_version"],
        )
        meta["ocr_status"] = "done"
        meta["error"] = ""
        from paperforge.worker.ocr import validate_ocr_meta

        vstatus, verr = validate_ocr_meta({"ocr": paths["ocr"]}, meta)
        if vstatus not in ("done", "done_degraded") or verr:
            raise OCRPostprocessError(f"postprocess validation failed: {vstatus}: {verr}")
        meta["ocr_status"] = vstatus
        # Ordinary cloud (re)parse: a stale verified-rebuild quality signature
        # from a previous local rebuild must not survive into the new evidence.
        meta.pop("quality_checked_sig", None)
        write_json(artifacts.meta_json, meta)

        if publish_ocr_result_hash(ocr_root) is None:
            raise OCRPostprocessError("postprocess result-hash publish failed: artifacts missing")

        old_bundle = _swap_bundle(stage_bundle, ocr_root)
        stage_bundle = None
        if old_bundle is not None:
            discard_temp_dir(old_bundle)
        txn.discard()
        txn = None
        clear_result_hash_pending(ocr_root)
        snapshot.discard()
    except BaseException:
        if txn is not None:
            txn.rollback()
        snapshot.restore()
        snapshot.discard()
        if stage_bundle is not None:
            discard_temp_dir(stage_bundle)
        raise

    markdown_dir = ocr_root / "markdown"
    if markdown_dir.exists():
        shutil.rmtree(markdown_dir)

    _sync_workspace_assets(vault, ocr_root, key)

    return (
        page_num,
        meta["markdown_path"],
        meta["json_path"],
        meta["fulltext_md_path"],
        meta,
    )


def rebuild_derived_with_pfocr(vault: Path, key: str, *, structure_only: bool = False) -> dict[str, Any]:
    """Rebuild derived OCR artifacts for one paper via ``paperforge_ocr``."""
    from paperforge.worker.ocr import validate_ocr_meta
    from paperforge.worker.ocr_rebuild import (
        backfill_from_result,
        enrich_meta_from_paper_note,
        resolve_source_pdf_for_rebuild,
    )

    paths = paperforge_paths(vault)
    ocr_root_parent = paths["ocr"]
    artifacts = artifact_paths_for_root(ocr_root_parent, key)
    paper_root = artifacts.paper_root

    if not paper_root.exists():
        return {"key": key, "status": "skipped", "reason": "no_paper_dir"}

    # Self-enforced source identity (direct callers bypass the rebuild entry
    # gate): a conflict blocks; an unknown (no-index legacy) paper may only
    # rebuild OFFLINE from its existing raw blocks — the currently resolved
    # PDF must never be attached to old blocks.
    try:
        _issue = _source_issue_for(vault, key)
    except Exception:  # noqa: BLE001 — unverifiable source: offline rebuild only
        _issue = "source_unknown"
    if _issue == "source_conflict":
        return {
            "key": key,
            "status": "failed",
            "reason": "source_conflict",
            "error": "source identity check returned source_conflict",
        }
    offline = _issue == "source_unknown"
    if _issue:
        logger.warning("pfocr rebuild %s proceeding offline with source state %s", key, _issue)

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
    snapshot = FileSnapshot(
        [artifacts.meta_json, artifacts.source_metadata],
        prefix=".pfocr-snap-",
    )
    create_result_hash_pending(paper_root)
    # Derive/parse on a staged COPY of the bundle: a failed derive must not
    # pollute the existing usable bundle. The stage replaces the live bundle
    # only after acceptance+publish.
    stage_bundle: Path | None = unused_sibling(paper_root, ".pfocr-bundle-stage-")
    txn: _ProjectionTxn | None = None

    def _rollback_all() -> None:
        nonlocal txn, stage_bundle
        if txn is not None:
            txn.rollback()
            txn = None
        snapshot.restore()
        snapshot.discard()
        if stage_bundle is not None:
            discard_temp_dir(stage_bundle)
            stage_bundle = None

    try:
        ocr_meta: dict[str, Any] = read_json(artifacts.meta_json) if artifacts.meta_json.exists() else {}
        source_pdf_path = None if offline else resolve_source_pdf_for_rebuild(vault, key, ocr_meta)
        pdf_arg = source_pdf_path if (source_pdf_path and source_pdf_path.exists()) else None

        # Never rebind existing raw blocks to a replacement PDF: a strong stored
        # fingerprint that disagrees with the currently resolved PDF is a source
        # conflict, even for direct callers that bypass the rebuild entry check.
        current_fp = compute_pdf_fingerprint(pdf_arg) if pdf_arg else "unknown"
        existing_rv_early = ocr_meta.get("raw_version")
        existing_fp = existing_rv_early.get("pdf_fingerprint") if isinstance(existing_rv_early, dict) else None
        if (
            isinstance(existing_fp, str)
            and existing_fp.startswith("sha256:")
            and current_fp not in ("unknown", existing_fp)
        ):
            raise _RebuildGateError(
                "source_conflict",
                "source PDF fingerprint changed; refusing to rebind existing raw blocks",
            )

        enrich_meta_from_paper_note(vault, key, artifacts.source_metadata)
        if artifacts.source_metadata.exists():
            source_meta = read_json(artifacts.source_metadata)
        else:
            source_meta = {
                "zotero_key": ocr_meta.get("zotero_key", key),
                "source_pdf": ocr_meta.get("source_pdf", ""),
                "title": ocr_meta.get("title", ""),
                "authors": ocr_meta.get("authors", []),
                "year": ocr_meta.get("year", 0),
                "journal": ocr_meta.get("journal", ""),
                "doi": ocr_meta.get("doi", ""),
                "bbt_citekey": ocr_meta.get("bbt_citekey", ""),
                "source": "zotero_bbt",
            }
            artifacts.source_metadata.parent.mkdir(parents=True, exist_ok=True)
            write_json(artifacts.source_metadata, source_meta)

        bundle_dir = paper_root / ".pfocr-bundle"
        has_existing_assets = (paper_root / "assets").is_dir()
        skip_pdf_and_assets = bool(has_existing_assets and (structure_only or offline))
        options = _resolve_engine_options(materialize_assets=not skip_pdf_and_assets)
        effective_pdf = pdf_arg
        if (bundle_dir / "raw" / "raw_document.json").is_file():
            shutil.copytree(bundle_dir, stage_bundle)
            try:
                bundle_result = derive_document(
                    stage_bundle,
                    pdf_path=effective_pdf,
                    options=options,
                )
            except (BundleCorruptionError, json.JSONDecodeError):
                # Only genuine bundle corruption justifies discarding the
                # STAGED copy and reparsing. I/O errors (sharing violation,
                # disk full) propagate so the caller can classify/retry.
                discard_temp_dir(stage_bundle)
                bundle_result = parse_document(
                    artifacts.blocks_raw,
                    bundle_dir=stage_bundle,
                    doc_id=key,
                    pdf_path=effective_pdf,
                    provider="preparsed",
                    options=options,
                )
        else:
            bundle_result = parse_document(
                artifacts.blocks_raw,
                bundle_dir=stage_bundle,
                doc_id=key,
                pdf_path=effective_pdf,
                provider="preparsed",
                options=options,
            )

        txn = _project_bundle_to_paperforge_dir(
            stage_bundle,
            bundle_result,
            paper_root,
            key,
            ocr_meta,
            vault=vault,
            source_meta=source_meta,
            write_raw_blocks=False,
            rebuild_increment=True,
            preserve_existing_assets=skip_pdf_and_assets,
        )

        now_iso = datetime.now(timezone.utc).isoformat()
        raw_blocks_hash = _compute_raw_blocks_sha256(artifacts.blocks_raw)
        pdf_fingerprint = compute_pdf_fingerprint(pdf_arg) if pdf_arg else "unknown"
        existing_rv = ocr_meta.get("raw_version")
        if isinstance(existing_rv, dict) and existing_rv:
            raw_version = dict(existing_rv)
            if raw_blocks_hash:
                raw_version["raw_blocks_hash"] = raw_blocks_hash
            # Fill only a missing/unknown fingerprint; never overwrite a strong
            # stored fingerprint with the currently resolved PDF's.
            if pdf_fingerprint != "unknown" and raw_version.get("pdf_fingerprint") in (None, "", "unknown"):
                raw_version["pdf_fingerprint"] = pdf_fingerprint
        else:
            ocr_model = str(ocr_meta.get("ocr_model", ocr_meta.get("ocr_provider", "PaddleOCR")) or "PaddleOCR")
            result_hash = ""
            if artifacts.result_json.exists():
                try:
                    result_hash = compute_json_hash(read_json(artifacts.result_json))
                except Exception:  # noqa: BLE001
                    result_hash = ""
            raw_version = build_version_payload(
                pdf_fingerprint=pdf_fingerprint,
                result_json_hash=result_hash,
                ocr_model=ocr_model,
                raw_blocks_hash=raw_blocks_hash,
                arbiter_identity=resolve_arbiter_runtime_identity(),
            )["raw_version"]

        # Page count is the bundle's actual pages — never the stale meta
        # value with bundle fallback. Only a recorded count EXCEEDING the
        # bundle total is a publish-blocking contradiction: a smaller
        # recorded count may merely omit blank (missing-text) pages from
        # an older rendered count, which is not a total-pages conflict.
        page_count = len(bundle_result.raw_document.pages)
        _old_page_count = int(ocr_meta.get("page_count") or 0)
        if _old_page_count > page_count:
            raise _RebuildGateError(
                "validation_failed",
                f"page_count mismatch: meta={_old_page_count}, bundle={page_count}",
            )
        _populate_meta_common(
            ocr_meta,
            vault=vault,
            ocr_root=paper_root,
            key=key,
            page_count=page_count,
            now_iso=now_iso,
            raw_version=raw_version,
        )
        ocr_meta["ocr_status"] = "done"
        status, err = validate_ocr_meta({"ocr": ocr_root_parent}, ocr_meta)
        if status not in ("done", "done_degraded") or err:
            raise _RebuildGateError("validation_failed", f"{status}: {err}")
        ocr_meta["ocr_status"] = status
        ocr_meta["error"] = ""
        # Verified local rebuild: stamp the quality-check signature so the
        # planner does not re-rebuild the same red quality warning forever.
        # (Cloud reparse in postprocess_with_pfocr removes it instead.)
        from paperforge.integrations.pfocr.engine import compute_target_upgrade_sig

        ocr_meta["quality_checked_sig"] = compute_target_upgrade_sig()
        write_json(artifacts.meta_json, ocr_meta)

        if publish_ocr_result_hash(paper_root) is None:
            raise _RebuildGateError(
                "hash_publish_failed", "result-hash publish failed: artifacts missing"
            )

        old_bundle = _swap_bundle(stage_bundle, paper_root)
        stage_bundle = None
        if old_bundle is not None:
            discard_temp_dir(old_bundle)
        txn.discard()
        txn = None
        snapshot.discard()
        clear_result_hash_pending(paper_root)
    except _RebuildGateError as exc:
        _rollback_all()
        return {"key": key, "status": "failed", "reason": exc.reason, "error": str(exc)}
    except BaseException:
        _rollback_all()
        raise

    _sync_workspace_assets(vault, paper_root, key)

    return {"key": key, "status": "ok"}
