"""Unified incremental Index pipeline orchestrating OCR -> Memory -> Embedding."""

from __future__ import annotations

import logging
import urllib.parse
from pathlib import Path
from typing import Any, Callable

from paperforge.config import ConfigError, load_config, paperforge_paths
from paperforge.credentials import CredentialKey
from paperforge.credentials import status as credential_status
from paperforge.memory.builder import build_for_keys
from paperforge.memory.db import get_connection, get_memory_db_path
from paperforge.worker.asset_index import read_index

logger = logging.getLogger(__name__)


def _is_ocr_configured() -> bool:
    """Return True when the OCR credential is currently available."""
    return credential_status(CredentialKey("ocr")).state == "available"


def _is_embedding_configured(vault: Path) -> bool:
    """Return True when an embedding API key or local Ollama endpoint is configured."""
    if credential_status(CredentialKey("embedding")).state == "available":
        return True
    try:
        cv = load_config(vault).values.get("vector_db_api_base")
        base_url = str(cv.value if cv is not None else "").strip()
    except ConfigError as exc:
        logger.debug("embedding base url check skipped: %s", exc)
        return False
    if not base_url:
        return False
    parsed = urllib.parse.urlparse(base_url)
    return parsed.hostname in {"127.0.0.1", "localhost"} and parsed.port == 11434


def _resolve_entry_pdf(vault: Path, entry: dict[str, Any]) -> Path | None:
    """Best-effort resolution of the local PDF path for a canonical index entry."""
    raw = str(entry.get("pdf_path") or "").strip()
    if raw:
        cand = Path(raw)
        if not cand.is_absolute():
            cand = vault / cand
        if cand.is_file():
            return cand
    paper_root = str(entry.get("paper_root") or "").strip().rstrip("/")
    key = str(entry.get("zotero_key") or "").strip()
    if paper_root and key:
        cand = vault / paper_root / f"{key}.pdf"
        if cand.is_file():
            return cand
    return None


def _estimate_pdf_pages(pdf_path: Path | None) -> int:
    """Count PDF pages using lazy PyMuPDF import so hot CLI paths stay light."""
    if pdf_path is None or not pdf_path.is_file():
        return 0
    import fitz

    doc = None
    try:
        doc = fitz.open(pdf_path)
        return int(doc.page_count or 0)
    except (OSError, RuntimeError, ValueError) as exc:
        logger.debug("failed to inspect PDF page count for %s: %s", pdf_path, exc)
        return 0
    finally:
        if doc is not None:
            doc.close()


def _has_fresh_ocr_artifacts(ocr_root: Path, key: str) -> bool:
    """Return True when published OCR structural artifacts exist and are non-empty."""
    paper_dir = ocr_root / key
    blocks_path = paper_dir / "structure" / "blocks.structured.jsonl"
    tree_path = paper_dir / "index" / "structure-tree.json"
    fulltext_path = paper_dir / "fulltext.md"
    if not (blocks_path.is_file() and tree_path.is_file() and fulltext_path.is_file()):
        return False
    try:
        return blocks_path.stat().st_size > 0
    except OSError as exc:
        logger.debug("failed to stat %s: %s", blocks_path, exc)
        return False


def derive_paper_index_status(
    *,
    has_pdf: bool,
    has_ocr: bool,
    body_units_count: int,
    valid_vector_count: int,
    ocr_status: str = "",
) -> str:
    """Derive canonical user-facing index status aligned with Rust ``derive_index_status``."""
    if not has_pdf:
        return "no_pdf"
    status_norm = ocr_status.strip().lower()
    if status_norm in {"queued", "running", "in_progress"}:
        return "indexing"
    if status_norm in {"failed", "error", "done_incomplete"}:
        return "needs_repair"
    if has_ocr and body_units_count > 0 and valid_vector_count > 0:
        return "indexed"
    if has_ocr:
        return "indexed_text_only"
    return "pdf_only"


def _batch_read_db_counts(vault: Path) -> tuple[dict[str, int], dict[str, int]]:
    """Read per-paper indexable body-unit and valid vector counts in a single DB pass."""
    db_path = get_memory_db_path(vault)
    if not db_path.is_file():
        return {}, {}

    body_counts: dict[str, int] = {}
    vec_counts: dict[str, int] = {}
    conn = get_connection(db_path, read_only=True)
    try:
        tables = {
            str(row[0])
            for row in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            ).fetchall()
        }
        if "body_units" in tables:
            for paper_id, cnt in conn.execute(
                "SELECT paper_id, COUNT(*) FROM body_units WHERE indexable = 1 GROUP BY paper_id"
            ).fetchall():
                body_counts[str(paper_id)] = int(cnt or 0)
        for vec_table in ("vec_body_meta", "vec_objects_meta"):
            if vec_table in tables:
                for paper_id, cnt in conn.execute(
                    f"SELECT paper_id, COUNT(*) FROM {vec_table} WHERE unit_id <> '' GROUP BY paper_id"
                ).fetchall():
                    pid = str(paper_id)
                    vec_counts[pid] = vec_counts.get(pid, 0) + int(cnt or 0)
    finally:
        conn.close()
    return body_counts, vec_counts


def _extract_index_items(vault: Path, keys: list[str] | None) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Load canonical items and optionally validate/filter to requested ``keys``."""
    envelope = read_index(vault)
    if envelope is None:
        raise FileNotFoundError(
            "Canonical index not found. Run `paperforge sync --rebuild-index`."
        )
    all_items = envelope if isinstance(envelope, list) else list(envelope.get("items", []))
    if keys is None:
        sorted_all = sorted(
            [e for e in all_items if e.get("zotero_key")],
            key=lambda e: str(e.get("zotero_key")),
        )
        return all_items, sorted_all

    by_key = {str(e["zotero_key"]): e for e in all_items if e.get("zotero_key")}
    requested = sorted({str(k).strip() for k in keys if str(k).strip()})
    unknown = sorted(set(requested) - set(by_key))
    if unknown:
        raise ValueError(f"unknown paper keys: {unknown}")
    return all_items, [by_key[k] for k in requested]


def plan_index_run(vault: Path, keys: list[str] | None = None) -> dict[str, Any]:
    """Compute a dry-run incremental indexing plan without mutating disk or DB."""
    _, target_items = _extract_index_items(vault, keys)
    ocr_root = paperforge_paths(vault)["ocr"]
    body_counts, vec_counts = _batch_read_db_counts(vault)

    ocr_configured = _is_ocr_configured()
    embedding_configured = _is_embedding_configured(vault)

    no_pdf_keys: list[str] = []
    needs_ocr_keys: list[str] = []
    skip_ocr_keys: list[str] = []
    needs_memory_keys: list[str] = []
    needs_embed_keys: list[str] = []
    already_indexed_keys: list[str] = []
    papers: list[dict[str, Any]] = []
    needs_ocr_pages = 0

    for entry in target_items:
        key = str(entry.get("zotero_key") or "")
        if not key:
            continue
        has_pdf = bool(entry.get("has_pdf")) or bool(str(entry.get("pdf_path") or "").strip())
        ocr_status = str(entry.get("ocr_status") or "")
        has_ocr = _has_fresh_ocr_artifacts(ocr_root, key)
        body_cnt = body_counts.get(key, 0)
        vec_cnt = vec_counts.get(key, 0)
        current_status = derive_paper_index_status(
            has_pdf=has_pdf,
            has_ocr=has_ocr,
            body_units_count=body_cnt,
            valid_vector_count=vec_cnt,
            ocr_status=ocr_status,
        )

        pages = 0
        if not has_pdf:
            no_pdf_keys.append(key)
        elif current_status == "indexed":
            already_indexed_keys.append(key)
            skip_ocr_keys.append(key)
        elif has_ocr:
            skip_ocr_keys.append(key)
            if body_cnt == 0:
                needs_memory_keys.append(key)
            if vec_cnt == 0 and embedding_configured:
                needs_embed_keys.append(key)
        else:
            needs_ocr_keys.append(key)
            needs_memory_keys.append(key)
            if embedding_configured:
                needs_embed_keys.append(key)
            pages = _estimate_pdf_pages(_resolve_entry_pdf(vault, entry))
            needs_ocr_pages += pages

        papers.append(
            {
                "key": key,
                "title": str(entry.get("title") or key),
                "has_pdf": has_pdf,
                "current_status": current_status,
                "needs_ocr": key in needs_ocr_keys,
                "needs_memory": key in needs_memory_keys,
                "needs_embed": key in needs_embed_keys,
                "pdf_pages": pages,
            }
        )

    target_status = "indexed" if embedding_configured else "indexed_text_only"
    target_label = "已索引" if embedding_configured else "已 OCR"
    upload_disclosure = (
        f"仅上传需要新 OCR 的 {len(needs_ocr_keys)} 篇 PDF（共 {needs_ocr_pages} 页）至 OCR 服务商；"
        f"已有 OCR 产物的 {len(skip_ocr_keys)} 篇将直接复用并跳过 OCR 计费。"
        if needs_ocr_keys
        else "本次无需上传任何 PDF 至 OCR 服务商，仅执行本地/向量增量补齐。"
    )

    return {
        "total_selected": len(papers),
        "needs_ocr_keys": needs_ocr_keys,
        "skip_ocr_keys": skip_ocr_keys,
        "needs_memory_keys": needs_memory_keys,
        "needs_embed_keys": needs_embed_keys,
        "already_indexed_keys": already_indexed_keys,
        "no_pdf_keys": no_pdf_keys,
        "needs_ocr_pages": needs_ocr_pages,
        "ocr_configured": ocr_configured,
        "embedding_configured": embedding_configured,
        "target_status": target_status,
        "target_label": target_label,
        "degraded_to_ocr_only": not embedding_configured,
        "upload_disclosure": upload_disclosure,
        "papers": papers,
    }


def _run_default_ocr_stage(vault: Path, target_keys: list[str], hooks: Any) -> dict[str, Any]:
    """Execute real OCR stage on ``target_keys`` and return per-key outcome sets."""
    from paperforge.worker.ocr import run_ocr, set_stream_diagnostics

    progress_seen: list[str] = []

    def _on_progress(key: str) -> None:
        progress_seen.append(key)
        if hooks is not None and hooks.progress is not None:
            hooks.progress(len(progress_seen), len(target_keys), key)

    sink: dict[str, Any] = {}
    set_stream_diagnostics(True)
    try:
        rc = run_ocr(
            vault,
            selected_keys=set(target_keys),
            stop_check=hooks.is_stopped if hooks is not None else None,
            progress_callback=_on_progress if hooks is not None else None,
            result_sink=sink,
        )
    finally:
        set_stream_diagnostics(False)

    per_key = sink.get("per_key") or {}
    succeeded = sorted(k for k in target_keys if per_key.get(k) in {"done", "done_degraded"})
    failed = sorted(set(target_keys) - set(succeeded))
    return {"rc": rc, "succeeded": succeeded, "failed": failed, "per_key": per_key}


def _run_default_memory_stage(vault: Path, target_keys: list[str]) -> dict[str, Any]:
    """Execute scoped incremental memory upsert, bootstrapping once if DB is fresh."""
    counts = build_for_keys(vault, keys=target_keys)
    if counts.get("global_rebuild_required") and counts.get("reason") == "fresh":
        counts = build_for_keys(vault, keys=None)
    if counts.get("global_rebuild_required"):
        return {
            "ok": False,
            "failed": list(target_keys),
            "succeeded": [],
            "error": "Memory DB schema requires full `memory.rebuild` first",
            "counts": counts,
        }
    failed = sorted(str(k) for k in counts.get("failed_keys", []) or [])
    succeeded = sorted(set(target_keys) - set(failed))
    return {"ok": len(failed) == 0, "succeeded": succeeded, "failed": failed, "counts": counts}


def _run_default_embed_stage(
    vault: Path,
    all_items: list[dict[str, Any]],
    target_keys: list[str],
    hooks: Any,
) -> dict[str, Any]:
    """Execute scoped incremental vector embedding on ``target_keys``."""
    from paperforge.services.embedding import run_embedding_build

    def _on_progress(current: int, total: int, key: str) -> None:
        if hooks is not None and hooks.progress is not None:
            hooks.progress(current, total, key)

    sink: dict[str, Any] = {}
    rc = run_embedding_build(
        vault,
        all_items,
        keys=target_keys,
        force=False,
        resume=True,
        json=True,
        stop_check=hooks.is_stopped if hooks is not None else None,
        on_progress=_on_progress if hooks is not None else None,
        emit_events=False,
        result_sink=sink,
    )
    pf_res = sink.get("result")
    ok = (rc == 0) if pf_res is None else bool(getattr(pf_res, "ok", False))
    succeeded = target_keys if ok else []
    failed = [] if ok else list(target_keys)
    return {"ok": ok, "rc": rc, "succeeded": sorted(succeeded), "failed": sorted(failed)}


def run_index_pipeline(
    vault: Path,
    keys: list[str] | None = None,
    *,
    hooks: Any = None,
    ocr_runner: Callable[[Path, list[str]], dict[str, Any]] | None = None,
    memory_runner: Callable[[Path, list[str]], dict[str, Any]] | None = None,
    embed_runner: Callable[[Path, list[str]], dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Run incremental OCR -> Memory -> Embedding for selected papers or whole library."""
    all_items, _ = _extract_index_items(vault, keys)
    plan = plan_index_run(vault, keys=keys)

    needs_ocr = list(plan["needs_ocr_keys"])
    if needs_ocr and not plan["ocr_configured"] and ocr_runner is None:
        return {
            "ok": False,
            "error_code": "credential.missing",
            "message": "OCR credential is not configured — configure OCR service first",
            "plan": plan,
            "stages": {},
            "successful_keys": [],
            "failed_keys": needs_ocr,
            "final_status_by_key": {},
        }

    stages: dict[str, Any] = {}
    ocr_succeeded: set[str] = set()
    ocr_failed: set[str] = set()

    # Stage 1: OCR (only for papers lacking fresh OCR artifacts)
    if needs_ocr:
        if hooks is not None and hooks.phase is not None:
            hooks.phase("ocr")
        ocr_res = (
            ocr_runner(vault, needs_ocr)
            if ocr_runner is not None
            else _run_default_ocr_stage(vault, needs_ocr, hooks)
        )
        ocr_succeeded = set(ocr_res.get("succeeded", []))
        ocr_failed = set(ocr_res.get("failed", []))
        stages["ocr"] = {
            "status": "failed" if ocr_failed else "completed",
            "requested": needs_ocr,
            "succeeded": sorted(ocr_succeeded),
            "failed": sorted(ocr_failed),
        }
    else:
        stages["ocr"] = {"status": "skipped_fresh", "requested": [], "succeeded": [], "failed": []}

    # Stage 2: Incremental Memory Upsert (preserving untouched papers' vectors)
    memory_targets = sorted((set(plan["needs_memory_keys"]) | ocr_succeeded) - ocr_failed)
    mem_succeeded: set[str] = set()
    mem_failed: set[str] = set()
    if memory_targets:
        if hooks is not None and hooks.phase is not None:
            hooks.phase("memory")
        mem_res = (
            memory_runner(vault, memory_targets)
            if memory_runner is not None
            else _run_default_memory_stage(vault, memory_targets)
        )
        mem_succeeded = set(mem_res.get("succeeded", memory_targets if mem_res.get("ok", True) else []))
        mem_failed = set(mem_res.get("failed", []))
        stages["memory"] = {
            "status": "failed" if mem_failed else "completed",
            "requested": memory_targets,
            "succeeded": sorted(mem_succeeded),
            "failed": sorted(mem_failed),
        }
    else:
        stages["memory"] = {"status": "skipped_current", "requested": [], "succeeded": [], "failed": []}

    # Stage 3: Incremental Embedding (degrades cleanly to indexed_text_only / 已 OCR)
    embed_targets = sorted((set(plan["needs_embed_keys"]) | mem_succeeded) - ocr_failed - mem_failed)
    embed_succeeded: set[str] = set()
    embed_failed: set[str] = set()
    if embed_targets and (plan["embedding_configured"] or embed_runner is not None):
        if hooks is not None and hooks.phase is not None:
            hooks.phase("embedding")
        emb_res = (
            embed_runner(vault, embed_targets)
            if embed_runner is not None
            else _run_default_embed_stage(vault, all_items, embed_targets, hooks)
        )
        embed_succeeded = set(emb_res.get("succeeded", embed_targets if emb_res.get("ok", True) else []))
        embed_failed = set(emb_res.get("failed", []))
        stages["embedding"] = {
            "status": "failed" if embed_failed else "completed",
            "requested": embed_targets,
            "succeeded": sorted(embed_succeeded),
            "failed": sorted(embed_failed),
        }
    elif embed_targets:
        stages["embedding"] = {
            "status": "skipped_unconfigured",
            "requested": [],
            "skipped": embed_targets,
            "reason": "embedding_not_configured",
        }
    else:
        stages["embedding"] = {"status": "skipped_current", "requested": [], "succeeded": [], "failed": []}

    failed_all = sorted(ocr_failed | mem_failed | embed_failed)
    successful_all = sorted(
        k
        for k in (p["key"] for p in plan["papers"])
        if k not in failed_all and k not in plan["no_pdf_keys"]
    )
    ocr_root = paperforge_paths(vault)["ocr"]
    body_counts, vec_counts = _batch_read_db_counts(vault)
    final_status_by_key: dict[str, str] = {}
    for paper in plan["papers"]:
        key = paper["key"]
        if not paper["has_pdf"]:
            final_status_by_key[key] = "no_pdf"
        elif key in failed_all:
            final_status_by_key[key] = "needs_repair"
        elif key in embed_succeeded or (
            key in plan["already_indexed_keys"] and vec_counts.get(key, 0) > 0
        ):
            final_status_by_key[key] = "indexed"
        else:
            has_ocr_now = _has_fresh_ocr_artifacts(ocr_root, key) or (key in ocr_succeeded)
            if vec_counts.get(key, 0) > 0 and body_counts.get(key, 0) > 0 and has_ocr_now:
                final_status_by_key[key] = "indexed"
            elif has_ocr_now:
                final_status_by_key[key] = "indexed_text_only"
            else:
                final_status_by_key[key] = paper["current_status"]

    try:
        from paperforge.services.state_signal import bump_state_seq

        bump_state_seq(vault, reason="index.run", changed_keys=successful_all)
    except (OSError, RuntimeError, ValueError) as exc:
        logger.debug("state_seq bump after index.run skipped: %s", exc)

    return {
        "ok": len(failed_all) == 0,
        "plan": plan,
        "stages": stages,
        "successful_keys": successful_all,
        "failed_keys": failed_all,
        "final_status_by_key": final_status_by_key,
    }
