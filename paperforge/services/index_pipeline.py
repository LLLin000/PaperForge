"""Unified incremental Index pipeline orchestrating OCR -> Memory -> Embedding."""

from __future__ import annotations

import json
import logging
import os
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


def _resolve_provider_labels(vault: Path) -> tuple[str, str]:
    """Return human-readable OCR and Embedding provider/model labels from canonical config."""
    ocr_label = "PaddleOCR"
    embed_label = "未配置"
    try:
        vals = load_config(vault).values
    except ConfigError as exc:
        logger.debug("provider label lookup skipped: %s", exc)
        return ocr_label, embed_label

    ocr_cv = vals.get("paddleocr_job_url")
    ocr_url = str(ocr_cv.value if ocr_cv is not None else "").strip()
    if ocr_url:
        host = urllib.parse.urlparse(ocr_url).hostname or ""
        if host and "aistudio.baidu.com" not in host:
            ocr_label = f"PaddleOCR ({host})"

    base_cv = vals.get("vector_db_api_base")
    model_cv = vals.get("vector_db_api_model")
    base_url = str(base_cv.value if base_cv is not None else "").strip()
    model = str(model_cv.value if model_cv is not None else "").strip()
    if base_url:
        parsed = urllib.parse.urlparse(base_url)
        host = parsed.hostname or base_url
        if host in {"127.0.0.1", "localhost"} and parsed.port == 11434:
            embed_label = f"本地 Ollama ({model or 'default'})"
        elif model:
            embed_label = f"{model} ({host})"
        else:
            embed_label = host
    elif model:
        embed_label = model
    return ocr_label, embed_label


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


def _ocr_artifact_status(
    ocr_root: Path,
    key: str,
    pdf_path: Path | None = None,
) -> tuple[bool, str]:
    """Check OCR structural artifact existence, health, and source PDF fingerprint."""
    paper_dir = ocr_root / key
    blocks_path = paper_dir / "structure" / "blocks.structured.jsonl"
    tree_path = paper_dir / "index" / "structure-tree.json"
    fulltext_path = paper_dir / "fulltext.md"
    render_fulltext_path = paper_dir / "render" / "fulltext.md"
    has_ft = fulltext_path.is_file() or render_fulltext_path.is_file()
    if not (blocks_path.is_file() and tree_path.is_file() and has_ft):
        return False, "missing"
    try:
        if blocks_path.stat().st_size <= 0:
            return False, "empty_blocks"
    except OSError as exc:
        logger.debug("failed to stat %s: %s", blocks_path, exc)
        return False, "stat_error"

    meta_path = paper_dir / "meta.json"
    if meta_path.is_file():
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            logger.debug("failed to inspect meta.json for %s: %s", key, exc)
            meta = {}
        if isinstance(meta, dict):
            if meta.get("derived_stale") is True:
                return False, "derived_stale"
            meta_status = str(meta.get("ocr_status") or "").strip().lower()
            if meta_status in {"failed", "error", "done_incomplete"}:
                return False, "ocr_incomplete"
            raw_ver = meta.get("raw_version")
            stored_fp = (
                str(raw_ver.get("pdf_fingerprint") or "").strip()
                if isinstance(raw_ver, dict)
                else ""
            )
            if stored_fp.startswith("sha256:") and pdf_path is not None and pdf_path.is_file():
                from paperforge.worker.ocr_artifacts import compute_pdf_fingerprint

                cur_fp = compute_pdf_fingerprint(pdf_path)
                if cur_fp != "unknown" and cur_fp != stored_fp:
                    return False, "pdf_replaced"
    return True, "fresh"


def _has_fresh_ocr_artifacts(ocr_root: Path, key: str, pdf_path: Path | None = None) -> bool:
    """Return True when published OCR structural artifacts exist, are healthy, and match PDF."""
    fresh, _ = _ocr_artifact_status(ocr_root, key, pdf_path=pdf_path)
    return fresh


def derive_paper_index_status(
    *,
    has_pdf: bool,
    has_ocr: bool,
    body_units_count: int,
    valid_vector_count: int,
    ocr_status: str = "",
) -> str:
    """Derive canonical user-facing index status aligned 1:1 with Rust ``derive_index_status``."""
    status_norm = ocr_status.strip().lower()
    if status_norm in {"processing", "queued", "running", "in_progress"}:
        return "indexing"
    if status_norm in {"failed", "error", "done_incomplete"}:
        return "needs_repair"
    if has_ocr or body_units_count > 0:
        if valid_vector_count > 0:
            return "indexed"
        return "indexed_text_only"
    if has_pdf:
        return "pdf_only"
    return "no_pdf"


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


def _assess_vector_compat(vault: Path) -> tuple[bool, tuple[str, ...], bool, str, str]:
    """Read-only observation of vector substrate compatibility (model/endpoint/dimension)."""
    try:
        from paperforge.embedding.substrate import assess_vector_substrate

        sub = assess_vector_substrate(vault)
        compatible_for_index = not (sub.identity_changed or sub.layout_incompatible)
        return (
            compatible_for_index,
            sub.reason_codes,
            sub.has_any_rows,
            sub.stored_model,
            sub.current_model,
        )
    except (ConfigError, OSError, RuntimeError, ValueError) as exc:
        logger.debug("vector substrate check skipped: %s", exc)
        return True, (), False, "", ""


def plan_index_run(vault: Path, keys: list[str] | None = None) -> dict[str, Any]:
    """Compute a dry-run incremental indexing plan without mutating disk or DB."""
    _, target_items = _extract_index_items(vault, keys)
    ocr_root = paperforge_paths(vault)["ocr"]
    body_counts, vec_counts = _batch_read_db_counts(vault)

    ocr_configured = _is_ocr_configured()
    embedding_configured = _is_embedding_configured(vault)
    ocr_provider_label, embedding_provider_label = _resolve_provider_labels(vault)
    vec_compat, vec_reasons, vec_has_rows, stored_model, current_model = _assess_vector_compat(vault)
    vector_rebuild_required = bool(embedding_configured and vec_has_rows and not vec_compat)

    no_pdf_keys: list[str] = []
    needs_ocr_keys: list[str] = []
    skip_ocr_keys: list[str] = []
    pdf_replaced_keys: list[str] = []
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
        pdf_path = _resolve_entry_pdf(vault, entry) if has_pdf else None
        has_ocr, ocr_fresh_reason = _ocr_artifact_status(ocr_root, key, pdf_path=pdf_path)
        if ocr_fresh_reason == "pdf_replaced":
            pdf_replaced_keys.append(key)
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
        elif current_status == "indexed" and not vector_rebuild_required:
            already_indexed_keys.append(key)
            skip_ocr_keys.append(key)
        elif has_ocr:
            skip_ocr_keys.append(key)
            if body_cnt == 0:
                needs_memory_keys.append(key)
            if embedding_configured and (vec_cnt == 0 or vector_rebuild_required):
                needs_embed_keys.append(key)
        else:
            needs_ocr_keys.append(key)
            needs_memory_keys.append(key)
            if embedding_configured:
                needs_embed_keys.append(key)
            pages = _estimate_pdf_pages(pdf_path)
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
                "pdf_replaced": key in pdf_replaced_keys,
                "pdf_pages": pages,
            }
        )

    target_status = "indexed" if embedding_configured else "indexed_text_only"
    target_label = "已索引" if embedding_configured else "已 OCR"
    disclosure_parts: list[str] = []
    if needs_ocr_keys:
        disclosure_parts.append(
            f"将上传 {len(needs_ocr_keys)} 篇需解析 PDF（共 {needs_ocr_pages} 页）至 {ocr_provider_label}"
            + (f"（含 {len(pdf_replaced_keys)} 篇源 PDF 已更新）" if pdf_replaced_keys else "")
            + (f"；已有 OCR 产物的 {len(skip_ocr_keys)} 篇将跳过 OCR 计费" if skip_ocr_keys else "")
            + "。"
        )
    else:
        disclosure_parts.append("本次无需上传 PDF 至 OCR 服务商，仅执行本地结构化/向量增量补齐。")
    if needs_embed_keys and embedding_configured:
        disclosure_parts.append(f"文本单元将发送至语义服务「{embedding_provider_label}」生成向量。")
    if vector_rebuild_required:
        disclosure_parts.append(
            f"检测到向量模型变化（{stored_model or '?'} → {current_model or '?'}），"
            "请运行全库 `embed rebuild` 或全量 `index --all` 以避免混用不同维度向量。"
        )

    return {
        "total_selected": len(papers),
        "needs_ocr_keys": needs_ocr_keys,
        "skip_ocr_keys": skip_ocr_keys,
        "pdf_replaced_keys": pdf_replaced_keys,
        "needs_memory_keys": needs_memory_keys,
        "needs_embed_keys": needs_embed_keys,
        "already_indexed_keys": already_indexed_keys,
        "no_pdf_keys": no_pdf_keys,
        "needs_ocr_pages": needs_ocr_pages,
        "ocr_configured": ocr_configured,
        "embedding_configured": embedding_configured,
        "ocr_provider_label": ocr_provider_label,
        "embedding_provider_label": embedding_provider_label,
        "vector_substrate_compatible": vec_compat,
        "vector_substrate_reasons": list(vec_reasons),
        "vector_rebuild_required": vector_rebuild_required,
        "target_status": target_status,
        "target_label": target_label,
        "degraded_to_ocr_only": not embedding_configured,
        "upload_disclosure": " ".join(disclosure_parts),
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
    *,
    force_rebuild: bool = False,
) -> dict[str, Any]:
    """Execute incremental vector embedding on ``target_keys`` with per-paper tracking."""
    from paperforge.services.embedding import run_embedding_build

    item_succeeded: set[str] = set()
    item_failed: set[str] = set()

    def _on_progress(current: int, total: int, key: str) -> None:
        if hooks is not None and hooks.progress is not None:
            hooks.progress(current, total, key)

    def _on_item_result(key: str, outcome: str) -> None:
        if outcome == "succeeded":
            item_succeeded.add(key)
        else:
            item_failed.add(key)

    sink: dict[str, Any] = {}
    rc = run_embedding_build(
        vault,
        all_items,
        keys=target_keys,
        force=force_rebuild,
        resume=not force_rebuild,
        json=True,
        stop_check=hooks.is_stopped if hooks is not None else None,
        on_progress=_on_progress if hooks is not None else None,
        on_item_result=_on_item_result,
        emit_events=False,
        result_sink=sink,
    )
    pf_res = sink.get("result")
    ok = (rc == 0) if pf_res is None else bool(getattr(pf_res, "ok", False))
    if item_succeeded or item_failed:
        succeeded = sorted(item_succeeded)
        failed = sorted((set(target_keys) - item_succeeded) | item_failed)
    else:
        succeeded = target_keys if ok else []
        failed = [] if ok else list(target_keys)
    return {"ok": ok, "rc": rc, "succeeded": sorted(succeeded), "failed": sorted(failed)}


def _acquire_index_lock(vault: Path) -> Path | None:
    """Acquire a non-blocking PID lock for ``index.run`` on *vault*, recovering stale PIDs."""
    from paperforge.services.embedding import is_pid_alive

    lock_path = get_memory_db_path(vault).parent / ".index-pipeline.lock"
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    for _attempt in range(2):
        try:
            fd = os.open(str(lock_path), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            try:
                os.write(fd, str(os.getpid()).encode("ascii"))
            finally:
                os.close(fd)
            return lock_path
        except FileExistsError:
            try:
                raw_pid = lock_path.read_text(encoding="ascii").strip()
                holder_pid = int(raw_pid) if raw_pid.isdigit() else 0
            except OSError:
                holder_pid = 0
            if holder_pid > 0 and is_pid_alive(holder_pid):
                return None
            try:
                lock_path.unlink()
            except OSError:
                return None
    return None


def _is_stopped(hooks: Any) -> bool:
    return bool(hooks is not None and hooks.is_stopped is not None and hooks.is_stopped())


def _settle_final_statuses(
    vault: Path,
    plan: dict[str, Any],
    ocr_succeeded: set[str],
    mem_succeeded: set[str],
    embed_succeeded: set[str],
    ocr_failed: set[str],
    mem_failed: set[str],
    embed_failed: set[str],
) -> tuple[list[str], list[str], dict[str, str]]:
    """Compute honest per-paper final statuses preserving valid OCR when only embedding failed."""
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
        has_ocr_now = _has_fresh_ocr_artifacts(ocr_root, key) or (key in ocr_succeeded)
        has_mem_now = body_counts.get(key, 0) > 0 or (key in mem_succeeded)
        if not paper["has_pdf"]:
            final_status_by_key[key] = "no_pdf"
        elif key in ocr_failed or key in mem_failed:
            final_status_by_key[key] = "needs_repair"
        elif key in embed_failed:
            final_status_by_key[key] = "indexed_text_only" if (has_ocr_now and has_mem_now) else "needs_repair"
        elif key in embed_succeeded or (
            key in plan["already_indexed_keys"] and vec_counts.get(key, 0) > 0
        ):
            final_status_by_key[key] = "indexed"
        elif vec_counts.get(key, 0) > 0 and has_mem_now and has_ocr_now:
            final_status_by_key[key] = "indexed"
        elif has_ocr_now:
            final_status_by_key[key] = "indexed_text_only"
        else:
            final_status_by_key[key] = paper["current_status"]
    return successful_all, failed_all, final_status_by_key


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

    lock_path = _acquire_index_lock(vault)
    if lock_path is None:
        return {
            "ok": False,
            "error_code": "action.busy",
            "message": "Another index.run operation is already in progress on this vault",
            "plan": plan,
            "stages": {},
            "successful_keys": [],
            "failed_keys": [],
            "final_status_by_key": {},
        }

    try:
        stages: dict[str, Any] = {}
        ocr_succeeded: set[str] = set()
        ocr_failed: set[str] = set()
        mem_succeeded: set[str] = set()
        mem_failed: set[str] = set()
        embed_succeeded: set[str] = set()
        embed_failed: set[str] = set()
        cancelled = False

        # Stage 1: OCR (only for papers lacking fresh matching OCR artifacts)
        if _is_stopped(hooks):
            cancelled = True
            stages["ocr"] = {"status": "cancelled", "requested": needs_ocr, "succeeded": [], "failed": []}
        elif needs_ocr:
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
        if not cancelled and _is_stopped(hooks):
            cancelled = True
        if cancelled:
            stages["memory"] = {"status": "cancelled", "requested": memory_targets, "succeeded": [], "failed": []}
        elif memory_targets:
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
        if not cancelled and _is_stopped(hooks):
            cancelled = True
        if cancelled:
            stages["embedding"] = {"status": "cancelled", "requested": embed_targets, "succeeded": [], "failed": []}
        elif embed_targets and plan.get("vector_rebuild_required") and keys is not None and embed_runner is None:
            embed_failed = set(embed_targets)
            stages["embedding"] = {
                "status": "failed",
                "requested": embed_targets,
                "succeeded": [],
                "failed": embed_targets,
                "reason": "vector_substrate_incompatible",
                "error": "Embedding model/dimension changed; run `paperforge embed build` or `paperforge index --all`.",
            }
        elif embed_targets and (plan["embedding_configured"] or embed_runner is not None):
            if hooks is not None and hooks.phase is not None:
                hooks.phase("embedding")
            emb_res = (
                embed_runner(vault, embed_targets)
                if embed_runner is not None
                else _run_default_embed_stage(
                    vault,
                    all_items,
                    embed_targets,
                    hooks,
                    force_rebuild=bool(plan.get("vector_rebuild_required") and keys is None),
                )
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

        successful_all, failed_all, final_status_by_key = _settle_final_statuses(
            vault, plan, ocr_succeeded, mem_succeeded, embed_succeeded, ocr_failed, mem_failed, embed_failed
        )

        try:
            from paperforge.services.state_signal import bump_state_seq

            bump_state_seq(vault, reason="index.run", changed_keys=successful_all)
        except (OSError, RuntimeError, ValueError) as exc:
            logger.debug("state_seq bump after index.run skipped: %s", exc)

        out: dict[str, Any] = {
            "ok": (not cancelled) and len(failed_all) == 0,
            "plan": plan,
            "stages": stages,
            "successful_keys": successful_all,
            "failed_keys": failed_all,
            "final_status_by_key": final_status_by_key,
        }
        if cancelled:
            out["cancelled"] = True
            out["error_code"] = "action.cancelled"
            out["message"] = "Indexing cancelled by user"
        return out
    finally:
        try:
            if lock_path.exists():
                lock_path.unlink()
        except OSError:
            pass
