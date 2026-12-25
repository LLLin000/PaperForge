from __future__ import annotations

import html
import json
import logging
import os
import re
import shutil
import sys
from datetime import datetime, timezone
from json import JSONDecodeError
from threading import Lock
from typing import Callable

from pathlib import Path

import requests

_REAL_REQUESTS_GET = requests.get
_REAL_REQUESTS_POST = requests.post

from paperforge.adapters.bbt import load_export_rows
from paperforge.config import paperforge_paths
from paperforge.core.fs_safe import LITERATURE_SKIP_DIRS, safe_rglob
from paperforge.core.io import write_bytes_atomic

try:
    from paperforge.core.io import require_free_space
except ImportError:  # StorageGuard peer module may land separately
    def require_free_space(path: Path, *, required_bytes: int = 0) -> None:
        probe = Path(path)
        while not probe.exists() and probe.parent != probe:
            probe = probe.parent
        free = shutil.disk_usage(probe).free
        if required_bytes > free:
            raise OSError(28, "No space left on device", str(path))
from paperforge.worker import sync as _sync
from paperforge.worker._progress import progress_bar


def _read_dotenv(vault: Path, key: str) -> str:
    """Read *key* from vault/.env or System/PaperForge/.env, return empty if not found."""
    for dotenv_path in (vault / ".env", paperforge_paths(vault).get("pipeline", Path()) / ".env"):
        try:
            for line in dotenv_path.read_text(encoding="utf-8").splitlines():
                line = line.strip()
                if line.startswith("#") or "=" not in line:
                    continue
                k, _, v = line.partition("=")
                if k.strip() == key:
                    return v.strip().strip('"').strip("'")
        except (OSError, UnicodeDecodeError):
            continue
    return ""


def _acquire_controller_lock(lock: Path) -> bool:
    """F4: acquire the single-mutating-controller lock (O_EXCL), recovering
    a stale (30s) lock left by a crashed controller.  Returns True when
    this process holds the lock."""
    import time as _time

    try:
        fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        os.close(fd)
        return True
    except FileExistsError:
        try:
            if _time.time() - lock.stat().st_mtime > 30:
                lock.unlink()
                fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
                os.close(fd)
                return True
        except OSError:
            pass
        return False


def _resolve_paddleocr_token(vault: Path) -> str:
    """Resolve the OCR token from the #138 credential authority (#173/C1).
    Precedence: explicit canonical env → keyring.  Legacy sources (.env,
    HKCU, legacy env names) are migration input only and never consulted.
    Returns empty string when the credential is missing.
    """
    from paperforge.credentials import MISSING, CredentialError, CredentialKey, resolve

    try:
        return resolve(CredentialKey("ocr"))
    except CredentialError as exc:
        # #173 corrective: only a genuinely missing credential means
        # "not configured"; backend faults (locked/unavailable/denied)
        # must surface, never degrade into a missing-key report.
        if exc.code == MISSING:
            return ""
        raise


def _paper_timeout_minutes(meta: dict | None = None) -> int:
    """Per-paper OCR job timeout in minutes.

    Base 10; a known long paper gets headroom (~30s per page beyond the
    base).  A fixed 10-minute cap forced a pending→re-run round trip on
    every batch containing a >10-minute server job (18-34 page papers),
    which read as 'every batch has problems'.  Env
    PAPERFORGE_PAPER_TIMEOUT_MINUTES overrides the base."""
    base = 10
    try:
        base = max(1, int(os.environ.get("PAPERFORGE_PAPER_TIMEOUT_MINUTES", "10")))
    except ValueError:
        pass
    if meta:
        try:
            # source_page_count is captured BEFORE submit (input fact);
            # page_count is the post-OCR output fact. Prefer the source.
            pages = int(meta.get("source_page_count") or meta.get("page_count") or 0)
            if pages > 0:
                return base + max(0, pages // 2)
        except (TypeError, ValueError):
            pass
    return base


def _paper_timed_out(meta: dict) -> bool:
    """True when a queued/running OCR job has exceeded the per-paper timeout.

    A stuck provider job must not hold its local upload slot forever — the
    batch would stall. Keep its job ID and poll on the next run; never blindly
    resubmit because the remote job may still be running.
    """
    started = meta.get("ocr_started_at", "") or ""
    if not started:
        return False
    try:
        started_dt = datetime.fromisoformat(started)
        return (datetime.now(timezone.utc) - started_dt).total_seconds() > _paper_timeout_minutes(meta) * 60
    except (TypeError, ValueError):
        return False



try:
    from paperforge.worker.ocr_roles import assign_block_role  # noqa: F401
except ImportError:
    pass

from paperforge.worker._retry import retry_with_meta
from paperforge.worker._utils import (
    pipeline_paths,
    read_json,
    write_json,
)
from paperforge.worker.asset_index import refresh_index_entry
from paperforge.worker.ocr_artifacts import (
    artifact_paths_for_key,
    build_version_payload,
    compute_json_hash,
    compute_pdf_fingerprint,
)
from paperforge.worker.ocr_blocks import (
    build_raw_blocks_for_result_lines,
    build_structured_blocks,
    write_raw_blocks_jsonl,
    write_structured_blocks_jsonl,
)
from paperforge.worker.ocr_errors import (
    OCRAPISchemaError,
    OCRArtifactIntegrityError,
    OCRNetworkError,
    OCRPDFResolveError,
    OCRPostprocessError,
    OCRSourceIssueError,
    classify_ocr_error,
)
from paperforge.worker.ocr_figures import write_figure_inventory
from paperforge.worker.ocr_metadata import (
    extract_frontmatter_candidates,
    resolve_metadata,
    write_resolved_metadata,
)
from paperforge.worker.ocr_tables import write_table_inventory
from paperforge.worker.sync import load_control_actions

logger = logging.getLogger(__name__)

OCR_QUEUE_STATUSES = {
    "pending",
    "queued",
    "running",
    "done",
    "done_degraded",
    "retryable_error",
    "fatal_error",
    "nopdf",
    "blocked",
}
# Terminal states never re-enter the poll loop. nopdf/error must be settled:
# a missing PDF cannot be fixed by retrying the same row, and an un-settled
# nopdf at the head of the queue starves every pending row behind it (the
# upload slots are consumed by rows that can never succeed).
OCR_SETTLED_STATUSES = {"done", "done_degraded", "fatal_error", "blocked", "nopdf", "error"}


# Action/stream mode (#137 NDJSON): stdout must stay machine-readable while
# the ocr.run action streams, so human diagnostics are routed to stderr when
# this flag is set (owned by paperforge.actions.registry's run handler).
_STREAM_DIAGNOSTICS = False


def set_stream_diagnostics(enabled: bool) -> bool:
    """Stream mode routes human diagnostics to stderr; return prior setting."""
    global _STREAM_DIAGNOSTICS
    prev, _STREAM_DIAGNOSTICS = _STREAM_DIAGNOSTICS, enabled; return prev


def _diag(message: str = "", **kwargs: object) -> None:
    """Human diagnostic line: stdout normally, stderr in stream mode."""
    kwargs.setdefault("flush", True)
    print(message, file=sys.stderr if _STREAM_DIAGNOSTICS else sys.stdout, **kwargs)
def _emit_settlement_progress(
    progress_callback: Callable[[str], None] | None,
    reported_keys: set[str],
    queue_row: dict,
) -> None:
    """Emit at most one progress event after a paper reaches a terminal state."""
    if progress_callback is None:
        return
    key = str(queue_row.get("zotero_key", "") or "")
    status = str(queue_row.get("queue_status", "") or "").strip().lower()
    if key and status in OCR_SETTLED_STATUSES and key not in reported_keys:
        reported_keys.add(key)
        progress_callback(key)


def _poll_budget_seconds(max_poll_cycles: int, max_interval: float) -> float:
    """Wall-clock poll budget: old cycles * max interval (never shortened
    by a fast initial interval). 0 when max_interval==0 (test semantics:
    fixed-cycle bound instead of a deadline)."""
    return float(max_poll_cycles) * float(max_interval) if max_interval > 0 else 0.0


def _next_poll_delay(fast_interval: float, max_interval: float, step: int) -> float:
    """Exponential backoff fast -> max. max==0 -> 0 (tests); fast>max
    clamps to max; fast==0 with max>0 falls back to max (no busy loop)."""
    if max_interval > 0:
        fast = float(fast_interval)
        if fast > 0:
            return min(float(max_interval), fast * (2 ** min(max(int(step), 0), 30)))
        return float(max_interval)
    return 0.0


# P0-1 (owner review 2026-08-16): a terminal PROVIDER failure (state
# error/failed) is a dead job — polling it again can never succeed.  The
# paper resubmits with a fresh job up to MAX_OCR_JOB_ATTEMPTS, then fails
# closed (fatal_error).  This is distinct from retry_count (transport /
# upload retries), which never consumes a job attempt.
MAX_OCR_JOB_ATTEMPTS = 3

try:
    from paperforge.worker.ocr_source import source_issue
except ImportError:  # SourceIdentity peer module may land separately; resolved lazily
    def source_issue(vault: Path, key: str) -> str:
        from paperforge.worker.ocr_source import source_issue as _impl

        return _impl(vault, key)


def _source_issue_safe(vault: Path, key: str) -> str:
    """Fail closed: an unverifiable source blocks plain upload (never guessed)."""
    try:
        return str(source_issue(vault, key) or "")
    except Exception:  # noqa: BLE001
        return "source_unknown"


def _check_upload_preconditions(
    vault: Path, key: str, space_path: Path, *, required_bytes: int = 0
) -> None:
    """Gate before any cloud upload: source identity + free space.

    Raises OCRSourceIssueError for source problems, OSError(ENOSPC) for space."""
    issue = _source_issue_safe(vault, key)
    if issue:
        raise OCRSourceIssueError(issue)
    require_free_space(space_path, required_bytes=required_bytes)


def _meta_snapshot(meta_path: Path):
    """Semantic snapshot of a meta file for change detection (formatting-free)."""
    try:
        raw = meta_path.read_bytes() if meta_path.exists() else None
    except OSError:
        return None
    if raw is None:
        return None
    try:
        return json.dumps(json.loads(raw), sort_keys=True, ensure_ascii=False)
    except (ValueError, UnicodeDecodeError):
        return raw


def _sync_ocr_catalog_best_effort(vault: Path, keys) -> None:
    """Incremental catalog refresh for keys changed this run (no-op if none).

    Never clears upgrade quarantine for unsuccessful records."""
    uniq = [k for k in dict.fromkeys(str(k) for k in keys if k)]
    if not uniq:
        return
    try:
        from paperforge.services.vault_engine import sync_ocr_catalog

        sync_ocr_catalog(vault, keys=uniq)
    except Exception as exc:  # noqa: BLE001 — best-effort, but never silent
        logger.error(
            "OCR catalog sync FAILED for keys=%s (state NOT refreshed): %s",
            uniq,
            exc,
            exc_info=True,
        )


_PAGE_MARKER = chr(60) + chr(33) + "-- page "


def _rendered_page_count(fulltext_path: Path) -> int:
    try:
        return fulltext_path.read_text(encoding="utf-8").count(_PAGE_MARKER)
    except (OSError, UnicodeDecodeError):
        return 0


def _repair_done_incomplete(paths: dict, meta: dict) -> bool:
    """Local-only repair when artifacts are complete but meta fields were lost.

    Returns True and restores done/page_count from rendered artifacts; never
    invents a remote job or triggers an upload."""
    key = str(meta.get("zotero_key", "") or "").strip()
    if not key:
        return False
    root = paths["ocr"] / key
    fulltext_path = root / "fulltext.md"
    json_path = root / "json" / "result.json"
    try:
        if not fulltext_path.exists() or not json_path.exists():
            return False
        if 500 > fulltext_path.stat().st_size or 1000 > json_path.stat().st_size:
            return False
    except OSError:
        return False
    rendered = _rendered_page_count(fulltext_path)
    if rendered == 0:
        return False
    meta["page_count"] = rendered
    if str(meta.get("ocr_status", "") or "").strip().lower() not in ("done", "done_degraded"):
        meta["ocr_status"] = "done"
    meta["error"] = ""
    return True


def _postprocess_output_ok(paths: dict, key: str, page_num) -> bool:
    """Structural check before a plain parse may be declared done."""
    root = paths["ocr"] / key
    fulltext_path = root / "fulltext.md"
    json_path = root / "json" / "result.json"
    if not fulltext_path.exists() or not json_path.exists():
        return False
    rendered = _rendered_page_count(fulltext_path)
    if rendered == 0:
        return False
    try:
        expected = int(page_num or 0)
    except (TypeError, ValueError):
        expected = 0
    return expected == 0 or rendered == expected



def _ocr_pipeline_v3_enabled() -> bool:
    """Check if the V3 pipeline is active.

    Now enabled by default — v3 normalizes role candidates before figure/table
    matching, then commits final roles after matching.  Set OCR_PIPELINE_V3=0
    (or any falsy value) to revert to legacy normalize-then-match order.
    """
    val = os.environ.get("OCR_PIPELINE_V3", "").strip()
    if val:
        return val.lower() not in {"0", "false", "no", "off"}
    return True
_LEGACY_HARD_DEGRADE_PREFIXES = (
    "rendered text gaps",
)

# pfocr emits quality warnings in its ``degradations`` list; these are not
# fatal-quality degradations and must not flip a settled paper to degraded.
_SOFT_PFOCR_DEGRADATIONS = frozenset({"weak_span_coverage"})


def _extract_hard_degraded_reasons(health_report: dict) -> list[str]:
    reasons: list[str] = []
    hard = health_report.get("hard_degraded_reasons")
    if hard is not None:
        reasons.extend(str(r).strip() for r in hard if str(r or "").strip())
    pfocr_degs = health_report.get("degradations")
    if isinstance(pfocr_degs, (list, tuple)):
        reasons.extend(
            str(r).strip()
            for r in pfocr_degs
            if str(r or "").strip() and str(r).strip() not in _SOFT_PFOCR_DEGRADATIONS
        )
    if hard is None and not isinstance(pfocr_degs, (list, tuple)):
        legacy = health_report.get("degraded_reasons", []) or []
        reasons.extend(
            str(r).strip()
            for r in legacy
            if str(r or "").strip() and str(r).startswith(_LEGACY_HARD_DEGRADE_PREFIXES)
        )
    return list(dict.fromkeys(reasons))


def _parse_retry_after_seconds(headers: object, *, max_wait: float = 300.0) -> float:
    """Parse HTTP ``Retry-After`` header (delta-seconds or RFC-7231 HTTP-date)."""
    if not isinstance(headers, dict) and not hasattr(headers, "get"):
        return 0.0
    raw = headers.get("Retry-After") or headers.get("retry-after")  # type: ignore[union-attr]
    if raw in (None, ""):
        return 0.0
    try:
        return min(max(float(raw), 0.0), float(max_wait))
    except (TypeError, ValueError):
        pass
    try:
        from email.utils import parsedate_to_datetime

        dt = parsedate_to_datetime(str(raw))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        delta = (dt - datetime.now(timezone.utc)).total_seconds()
        return min(max(delta, 0.0), float(max_wait))
    except (TypeError, ValueError, OverflowError):
        return 0.0


def _compute_rate_limit_backoff(
    attempt: int,
    retry_after: float,
    *,
    base_interval: float,
    max_delay: float = 300.0,
) -> float:
    """Compute bounded wait delay for HTTP 429 honoring ``Retry-After`` + exponential backoff."""
    capped_ra = min(max(float(retry_after or 0.0), 0.0), float(max_delay))
    if base_interval <= 0:
        return capped_ra
    exp_delay = min(float(base_interval) * (2 ** max(0, int(attempt) - 1)), float(max_delay))
    return max(capped_ra, exp_delay)


def _is_quota_exhausted_429(body: str, retry_after: float) -> bool:
    """Return True when HTTP 429 indicates non-transient quota exhaustion (not throttling)."""
    if retry_after > 0:
        return False
    low = (body or "").lower()
    if "10010" in low:
        return False
    return any(tok in low for tok in ("quota", "insufficient", "balance", "credit"))


def resolve_ocr_provider_name(
    vault: Path,
    *,
    explicit_provider: str | None = None,
) -> str:
    """Resolve active OCR provider name: ``'paddleocr'``, ``'native_pdf'``, or ``'auto'``."""
    raw = str(explicit_provider or "").strip().lower()
    if not raw:
        raw = os.environ.get("PAPERFORGE_OCR_PROVIDER", "").strip().lower()
    if not raw:
        try:
            from paperforge.config import load_vault_config

            vc = load_vault_config(vault)
            val = str(vc.get("ocr_provider", "") or "").strip().lower()
            # The SDK schema default "paddleocr" is materialized into
            # paperforge.json on init; preserve auto offline native_pdf
            # fallback for born-digital PDFs when no API token is configured.
            if val in ("native_pdf", "native", "pdfium", "local_native"):
                raw = val
        except Exception:  # noqa: BLE001
            raw = ""
    if raw in ("native_pdf", "native", "pdfium", "local_native"):
        return "native_pdf"
    if raw in ("paddleocr", "paddle"):
        return "paddleocr"
    return "auto"


def _native_fallback_enabled() -> bool:
    val = os.environ.get("PAPERFORGE_OCR_NATIVE_FALLBACK", "").strip().lower()
    if val in ("0", "false", "no", "off"):
        return False
    return True


def _emit_reconstruct_resolved_document(ocr_root: Path, key: str, meta: dict) -> Path | None:
    """Emit a ``derived/resolved_document.json`` compatible with ``paperforge-reconstruct``.

    Runs when no ``pfocr`` bundle already wrote ``derived/resolved_document.json``
    (e.g. legacy postprocess or ``native_pdf`` offline extraction) so
    ``paperforge-reconstruct`` never fails with ``missing derived/resolved_document.json``.
    """
    pfocr_resolved = ocr_root / ".pfocr-bundle" / "derived" / "resolved_document.json"
    direct_resolved = ocr_root / "derived" / "resolved_document.json"
    if pfocr_resolved.is_file():
        return pfocr_resolved

    structured_path = ocr_root / "structure" / "blocks.structured.jsonl"
    if not structured_path.is_file():
        return None
    try:
        from paperforge.core.io import read_jsonl as _read_jsonl

        rows = _read_jsonl(structured_path)
    except Exception:
        return None
    if not rows:
        return None

    pages_map: dict[int, dict] = {}
    for idx, row in enumerate(rows):
        if not isinstance(row, dict):
            continue
        try:
            pno = int(row.get("page") or 1)
        except (TypeError, ValueError):
            pno = 1
        pw = float(row.get("page_width") or 595.276)
        ph = float(row.get("page_height") or 790.866)
        page_entry = pages_map.setdefault(
            pno, {"page": pno, "width": pw, "height": ph, "blocks": []}
        )
        raw_bid = row.get("block_id")
        bid = str(raw_bid) if raw_bid not in (None, "") else f"b{idx}"
        span_sig = row.get("span_signature") if isinstance(row.get("span_signature"), dict) else {}
        font_size = float(row.get("font_size") or span_sig.get("font_size") or 9.5)
        blk: dict = {
            "block_id": bid,
            "page": pno,
            "role": str(row.get("role") or row.get("seed_role") or "body_paragraph"),
            "zone": str(row.get("zone") or ""),
            "text": str(row.get("text") or ""),
            "bbox": row.get("bbox") if isinstance(row.get("bbox"), list) else [0, 0, pw, ph],
            "reading_order": int(row.get("reading_order") if row.get("reading_order") is not None else idx),
            "font_size": font_size,
        }
        if row.get("heading_level") is not None:
            blk["heading_level"] = row["heading_level"]
        page_entry["blocks"].append(blk)

    if not pages_map:
        return None

    payload = {
        "schema_version": 1,
        "paper_id": key,
        "source_provider": str(meta.get("ocr_provider") or "native_pdf"),
        "pages": [pages_map[p] for p in sorted(pages_map)],
    }
    direct_resolved.parent.mkdir(parents=True, exist_ok=True)
    write_json(direct_resolved, payload)
    return direct_resolved


def run_native_pdf_ocr_for_key(
    vault: Path,
    key: str,
    pdf_path: Path | None = None,
    *,
    meta: dict | None = None,
) -> tuple[int, str, str, str, dict]:
    """Run Tier-1 offline ``NativePdfTextProvider`` -> V3/pfocr postprocess for one paper.

    Zero cloud API keys, zero network calls, publishes canonical ``result-hash.txt``.
    """
    from paperforge.pdf_resolver import resolve_source_pdf
    from paperforge.providers import resolve_ocr_provider

    paths = pipeline_paths(vault)
    meta_path = paths["ocr"] / key / "meta.json"
    if meta is None:
        meta = read_json(meta_path) if meta_path.exists() else {"zotero_key": key}

    resolved_pdf = Path(pdf_path) if pdf_path is not None else resolve_source_pdf(vault, meta.get("source_pdf"))
    if resolved_pdf is None or not resolved_pdf.is_file():
        raise OCRPDFResolveError(f"PDF not found for native extraction: {key}")

    provider = resolve_ocr_provider("native_pdf")
    meta["ocr_provider"] = "native_pdf"
    meta["ocr_model"] = "native-pdfium-v1"
    meta["mode"] = "local"
    meta["submission_pdf_fingerprint"] = compute_pdf_fingerprint(resolved_pdf)
    if not meta.get("source_pdf"):
        meta["source_pdf"] = str(resolved_pdf)
    meta["ocr_started_at"] = datetime.now(timezone.utc).isoformat()

    results = provider.extract_pdf(resolved_pdf)  # type: ignore[attr-defined]
    page_num, md_path, json_path, fulltext_md_path, meta = postprocess_ocr_result(
        vault, key, results, meta=meta
    )
    try:
        _emit_reconstruct_resolved_document(paths["ocr"] / key, key, meta)
    except Exception as _rd_exc:  # noqa: BLE001 — reconstruct bridge is best-effort
        logger.debug("resolved_document.json bridge skipped for %s: %s", key, _rd_exc)
    health_path = paths["ocr"] / key / "health" / "ocr_health.json"
    health_report = read_json(health_path) if health_path.exists() else {}
    hard_reasons = _extract_hard_degraded_reasons(health_report)
    if hard_reasons:
        meta["ocr_status"] = "done_degraded"
        meta["degraded_reason"] = "; ".join(hard_reasons)
    else:
        meta["ocr_status"] = "done"
        meta.pop("degraded_reason", None)
    meta.pop("submission_state", None)
    meta["ocr_finished_at"] = datetime.now(timezone.utc).isoformat()
    meta["page_count"] = page_num
    meta["markdown_path"] = md_path
    meta["json_path"] = json_path
    meta["fulltext_md_path"] = fulltext_md_path
    meta["error"] = ""
    write_json(meta_path, meta)
    return (page_num, md_path, json_path, fulltext_md_path, meta)


def _resolve_zotero_data_dir(vault: Path) -> Path | None:
    """Zotero data directory from the canonical config (zotero_data_dir,
    else system/Zotero).  Needed to resolve storage:KEY/... locators to
    real PDFs (2026-08-16: uploads were silently failing because paths
    never carried a zotero_dir key)."""
    try:
        from paperforge.config import load_vault_config

        vc = load_vault_config(vault)
        zd = str(vc.get("zotero_data_dir", "") or "")
        if zd:
            p = Path(zd)
            return p if p.is_absolute() else (vault / p).resolve()
        system_dir = str(vc.get("system_dir", "System") or "System")
        p = vault / system_dir / "Zotero"
        return p.resolve() if p.exists() else p
    except Exception:  # noqa: BLE001
        return None


def resolve_paddleocr_endpoint(vault: Path) -> tuple[str, str]:
    """PaddleOCR job URL + model from the canonical config (default < file
    < env), with the raw env read kept as the fail-open fallback.

    The declared `paddleocr_job_url` / `paddleocr_model` canonical fields
    were never consumed here, so a plugin-spawned worker — whose child env
    has PADDLEOCR_* stripped — could only ever reach the production
    endpoint.  Routing through load_vault_config keeps the env override
    working for direct CLI use and adds the vault config file for the
    plugin path.
    """
    default_url = "https://paddleocr.aistudio-app.com/api/v2/ocr/jobs"
    default_model = "PaddleOCR-VL-1.6"
    try:
        from paperforge.config import load_vault_config

        vc = load_vault_config(vault)
        job_url = str(vc.get("paddleocr_job_url", "") or "").strip() or default_url
        model = str(vc.get("paddleocr_model", "") or "").strip() or default_model
        return job_url, model
    except Exception:  # noqa: BLE001 — config unreadable: keep the legacy env path
        job_url = os.environ.get("PADDLEOCR_JOB_URL", default_url).strip() or default_url
        model = os.environ.get("PADDLEOCR_MODEL", default_model).strip() or default_model
        return job_url, model


def apply_ocr_error_state(row: dict, meta: dict, error_state: dict) -> None:
    status = error_state["status"]
    row["queue_status"] = status
    meta["ocr_status"] = status
    meta["error"] = error_state["last_error"]
    meta["error_type"] = error_state["error_type"]
    meta["error_stage"] = error_state["error_stage"]
    meta["retryable"] = error_state["retryable"]
    meta["last_error"] = error_state["last_error"]


def ensure_ocr_meta(vault: Path, row: dict) -> dict:
    paths = pipeline_paths(vault)
    key = row["zotero_key"]
    meta_path = paths["ocr"] / key / "meta.json"
    meta_path.parent.mkdir(parents=True, exist_ok=True)
    meta: dict = {}
    corrupt = False
    if meta_path.exists():
        try:
            meta = read_json(meta_path)
        except Exception:  # noqa: BLE001 — restore-damaged / half-written meta
            # P1-1 (owner review): an unreadable meta is unrecoverable —
            # rebuild the minimal meta from the canonical authority and
            # persist it NOW (this is OCR's own writer path; read stays a
            # pure observation elsewhere).  recovery_reason keeps the
            # incident traceable without inventing provenance for existing
            # raw artifacts.
            corrupt = True
            meta = {}
    meta.setdefault("zotero_key", key)
    meta.setdefault("source_pdf", row.get("pdf_path", ""))
    meta.setdefault("ocr_provider", "PaddleOCR-VL-1.6")
    meta.setdefault("mode", "async")
    meta.setdefault("ocr_status", "pending")
    meta.setdefault("ocr_job_id", "")
    meta.setdefault("ocr_started_at", "")
    meta.setdefault("ocr_finished_at", "")
    meta.setdefault("page_count", 0)
    meta.setdefault("markdown_path", "")
    meta.setdefault("json_path", "")
    try:
        assets_path = str((paths["ocr"] / key / "assets").relative_to(vault)).replace("\\", "/")
    except ValueError:
        assets_path = str(paths["ocr"] / key / "assets")
    meta.setdefault("assets_path", assets_path)
    meta.setdefault("fulltext_md_path", "")
    meta.setdefault("error", "")
    meta.setdefault("retry_count", 0)
    meta.setdefault("last_error", None)
    meta.setdefault("last_attempt_at", None)
    if corrupt:
        from datetime import datetime as _dt

        meta["recovery_reason"] = "meta_unreadable"
        meta["recovery_at"] = _dt.now(timezone.utc).isoformat()
        # Metadata loss alone must never auto-upload over existing artifacts:
        # complete local artifacts repair to done, partial ones block for
        # review (explicit redo remains the only re-upload path).
        _root = meta_path.parent
        _ft = _root / "fulltext.md"
        _js = _root / "json" / "result.json"
        if _ft.exists() and _js.exists():
            _rendered = _rendered_page_count(_ft)
            try:
                _complete = (
                    _rendered > 0
                    and _ft.stat().st_size >= 500
                    and _js.stat().st_size >= 1000
                )
            except OSError:
                _complete = False
            if _complete:
                meta["ocr_status"] = "done"
                meta["page_count"] = _rendered
            else:
                meta["ocr_status"] = "blocked"
                meta["error_stage"] = "result"
                meta["error"] = "OCR meta unreadable and local artifacts incomplete"
        elif _ft.exists() or _js.exists():
            meta["ocr_status"] = "blocked"
            meta["error_stage"] = "result"
            meta["error"] = "OCR meta unreadable and local artifacts incomplete"
        write_json(meta_path, meta)
    return meta


def record_restore_provenance(vault: Path, key: str, provenance: dict) -> bool:
    """Persist validated display-restore provenance through the OCR writer."""
    if (
        not key
        or key in {".", ".."}
        or "/" in key
        or "\\" in key
        or not isinstance(provenance, dict)
    ):
        return False

    label = provenance.get("label")
    restored_at = provenance.get("restored_at")
    version_created_at = provenance.get("version_created_at", "")
    if (
        not isinstance(label, str)
        or not label
        or "/" in label
        or "\\" in label
        or not isinstance(restored_at, str)
        or not restored_at
        or not isinstance(version_created_at, str)
    ):
        return False
    try:
        restored_dt = datetime.fromisoformat(restored_at.replace("Z", "+00:00"))
        if restored_dt.tzinfo is None:
            return False
        if version_created_at:
            datetime.fromisoformat(version_created_at.replace("Z", "+00:00"))
    except ValueError:
        return False

    paths = pipeline_paths(vault)
    meta_path = paths["ocr"] / key / "meta.json"
    try:
        meta = read_json(meta_path) if meta_path.exists() else {}
    except Exception:  # noqa: BLE001 — never replace unreadable OCR metadata
        return False
    if not isinstance(meta, dict):
        return False
    stored_key = meta.get("zotero_key")
    if stored_key not in (None, "", key):
        return False

    meta = dict(meta)
    meta.setdefault("zotero_key", key)
    meta["restore_provenance"] = {
        "label": label,
        "restored_at": restored_at,
        "version_created_at": version_created_at,
    }
    try:
        write_json(meta_path, meta)
    except OSError:
        return False
    return True


def clear_restore_provenance(vault: Path, key: str) -> bool:
    """Clear validated display-restore provenance when resetting live display."""
    if not key or key in {".", ".."} or "/" in key or "\\" in key:
        return False
    paths = pipeline_paths(vault)
    meta_path = paths["ocr"] / key / "meta.json"
    if not meta_path.exists():
        return True
    try:
        meta = read_json(meta_path)
    except Exception:  # noqa: BLE001 — never replace unreadable OCR metadata
        return False
    if not isinstance(meta, dict):
        return False
    stored_key = meta.get("zotero_key")
    if stored_key not in (None, "", key):
        return False
    if "restore_provenance" not in meta:
        return True
    updated = dict(meta)
    updated.pop("restore_provenance", None)
    try:
        write_json(meta_path, updated)
    except OSError:
        return False
    return True


def _read_meta_or_empty(meta_path: Path) -> dict:
    try:
        return read_json(meta_path) if meta_path.exists() else {}
    except Exception:
        return {}


def validate_ocr_meta(paths: dict[str, Path], meta: dict) -> tuple[str, str]:
    status = str(meta.get("ocr_status", "pending") or "pending").strip().lower()
    if status == "blocked" and (
        str(meta.get("error_stage") or "").strip().lower() == "auth"
        or meta.get("provider_error_status") in (401, 403)
    ):
        # Auth failure (e.g. HTTP 401 invalid API token) is NOT a paper defect:
        # keep paper-level status as `pending` with the clear auth error message.
        return ("pending", str(meta.get("error") or "PaddleOCR authentication failed"))
    if status not in ("done", "done_degraded"):
        return (status, str(meta.get("error", "") or ""))
    key = str(meta.get("zotero_key", "") or "").strip()
    if not key:
        return ("done_incomplete", "Missing zotero_key in OCR meta")
    ocr_root = paths["ocr"] / key
    fulltext_path = ocr_root / "fulltext.md"
    json_path = ocr_root / "json" / "result.json"
    page_count = int(meta.get("page_count", 0) or 0)
    if not fulltext_path.exists():
        return ("done_incomplete", "OCR fulltext.md missing")
    if not json_path.exists():
        return ("done_incomplete", "OCR result.json missing")
    fulltext_size = fulltext_path.stat().st_size
    json_size = json_path.stat().st_size
    if page_count < 1:
        return ("done_incomplete", "OCR page_count invalid")
    if fulltext_size < 500:
        return ("done_incomplete", "OCR fulltext.md too small")
    if json_size < 1000:
        return ("done_incomplete", "OCR result.json too small")
    try:
        rendered_pages = fulltext_path.read_text(encoding="utf-8").count("<!-- page ")
    except Exception:
        rendered_pages = 0
    if rendered_pages < 1:
        return ("done_incomplete", "OCR fulltext has no rendered pages")
    if rendered_pages != page_count:
        return ("done_incomplete", f"OCR page marker mismatch: meta={page_count}, rendered={rendered_pages}")
    return (status, "")

def read_ocr_queue(paths: dict[str, Path]) -> list[dict]:
    queue_path = paths["ocr_queue"]
    if not queue_path.exists():
        return []
    try:
        data = read_json(queue_path)
        return data if isinstance(data, list) else []
    except JSONDecodeError:
        text = queue_path.read_text(encoding="utf-8")
        recovered = []
        decoder = json.JSONDecoder()
        index = 0
        while True:
            match = re.search("\\{", text[index:])
            if not match:
                break
            start = index + match.start()
            try:
                obj, end = decoder.raw_decode(text, start)
            except JSONDecodeError:
                index = start + 1
                continue
            if isinstance(obj, dict) and obj.get("zotero_key"):
                recovered.append(obj)
            index = end
        deduped = []
        seen = set()
        for row in recovered:
            key = row.get("zotero_key")
            if key in seen:
                continue
            seen.add(key)
            deduped.append(row)
        write_json(queue_path, deduped)
        return deduped


def _ocr_queue_lock(paths: dict[str, Path]):
    """Exclusive advisory lock for ocr_queue.json (O_EXCL + stale
    detection).  Concurrent ocr.run processes share the queue file; an
    unlocked read-modify-write clobbers other processes' pending rows and
    produced batch-wide '0 items processed' runs during recovery."""
    import time as _time

    lock = paths["ocr_queue"].with_name("ocr_queue.lock")
    for _ in range(200):
        try:
            fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            os.close(fd)
            return lock
        except FileExistsError:
            try:
                if _time.time() - lock.stat().st_mtime > 30:
                    lock.unlink()
                    continue
            except OSError:
                pass
            _time.sleep(0.05)
    raise TimeoutError("ocr_queue.lock busy (concurrent writers)")


def _ocr_queue_unlock(lock) -> None:
    try:
        lock.unlink()
    except OSError:
        pass


def write_ocr_queue(
    paths: dict[str, Path],
    queue_rows: list[dict],
    *,
    remove_keys: set[str] | None = None,
) -> None:
    """Merge-write the queue under a short lock: existing rows are kept and
    updated, never wholesale-replaced, so a concurrent ocr.run cannot
    clobber another process's pending rows. Settled keys passed via
    ``remove_keys`` are explicitly removed so completed papers never stay
    frozen at ``pending`` in ``ocr-queue.json`` (PF-P1-19)."""
    deduped = []
    seen = set()
    for row in queue_rows:
        key = row.get("zotero_key")
        if not key or key in seen:
            continue
        seen.add(key)
        deduped.append(row)
    lock = _ocr_queue_lock(paths)
    try:
        existing = read_ocr_queue(paths)
        merged = {r.get("zotero_key"): r for r in existing if r.get("zotero_key")}
        for k in (remove_keys or ()):
            if k not in seen:
                merged.pop(k, None)
        for row in deduped:
            merged[row["zotero_key"]] = row
        write_json(paths["ocr_queue"], list(merged.values()))
    finally:
        _ocr_queue_unlock(lock)


def sync_ocr_queue(paths: dict[str, Path], target_rows: list[dict]) -> list[dict]:
    existing_queue = read_ocr_queue(paths)
    target_map = {row["zotero_key"]: row for row in target_rows}
    synced_queue: list[dict] = []
    queued_keys: set[str] = set()
    settled_or_dropped: set[str] = set()
    for row in existing_queue:
        key = row.get("zotero_key")
        if not key or key not in target_map:
            continue
        target = target_map[key]
        if not target.get("has_pdf"):
            settled_or_dropped.add(key)
            continue
        meta_path = paths["ocr"] / key / "meta.json"
        meta = _read_meta_or_empty(meta_path)
        status = str(meta.get("ocr_status", "pending") or "pending").strip().lower()
        if status == "blocked" and (
            str(meta.get("error_stage") or "").strip().lower() == "auth"
            or meta.get("provider_error_status") in (401, 403)
        ):
            status = "pending"
        if status in OCR_SETTLED_STATUSES:
            settled_or_dropped.add(key)
            continue
        if status == "nopdf":
            status = "pending"
        synced = dict(row)
        synced["has_pdf"] = bool(target.get("has_pdf"))
        synced["pdf_path"] = target.get("pdf_path", "")
        synced["queue_status"] = status
        if not synced.get("queued_at"):
            synced["queued_at"] = datetime.now(timezone.utc).isoformat()
        synced_queue.append(synced)
        queued_keys.add(key)
    now = datetime.now(timezone.utc).isoformat()
    for row in target_rows:
        key = row["zotero_key"]
        if key in queued_keys:
            continue
        if not row.get("has_pdf"):
            continue
        meta_path = paths["ocr"] / key / "meta.json"
        meta = _read_meta_or_empty(meta_path)
        status = str(meta.get("ocr_status", "pending") or "pending").strip().lower()
        if status == "blocked" and (
            str(meta.get("error_stage") or "").strip().lower() == "auth"
            or meta.get("provider_error_status") in (401, 403)
        ):
            status = "pending"
        if status in OCR_SETTLED_STATUSES:
            continue
        if status == "nopdf":
            status = "pending"
            continue
        synced_queue.append(
            {
                "zotero_key": key,
                "has_pdf": bool(row.get("has_pdf")),
                "pdf_path": row.get("pdf_path", ""),
                "queued_at": now,
                "queue_status": status,
            }
        )
    write_ocr_queue(paths, synced_queue, remove_keys=settled_or_dropped)
    return synced_queue


def cleanup_blocked_ocr_dirs(paths: dict[str, Path], selected_keys: set[str] | None = None) -> None:
    for meta_path in paths["ocr"].glob("*/meta.json"):
        if selected_keys is not None and meta_path.parent.name not in selected_keys:
            continue
        try:
            meta = read_json(meta_path)
        except Exception:
            continue
        status = str(meta.get("ocr_status", "") or "").strip().lower()
        str(meta.get("zotero_key", "") or "").strip()
        ocr_dir = meta_path.parent
        if status != "blocked":
            continue
        has_payload = any(
            candidate.exists() for candidate in [ocr_dir / "fulltext.md", ocr_dir / "json" / "result.json"]
        )
        if has_payload:
            continue
        try:
            shutil.rmtree(ocr_dir)
        except OSError as exc:
            logger.warning("ocr: failed to remove %s: %s", ocr_dir, exc)


def normalize_obsidian_markdown(text: str) -> str:
    normalized = text.replace("\r\n", "\n")
    normalized = re.sub("[^\\S\\n]+\\$", "$", normalized)
    normalized = re.sub("\\$[^\\S\\n]+", "$", normalized)
    normalized = re.sub(
        "\\$\\^\\{([^}]+)\\*\\}\\$",
        lambda m: _superscript_to_correspondence_footnote(m.group(1)),
        normalized,
    )
    normalized = re.sub(
        "\\$\\^\\{([^}]*)\\\\dagger\\}\\$", lambda m: _superscript_to_equal_footnote(m.group(1)), normalized
    )
    normalized = re.sub("\\$\\^\\{([^}]*)†\\}\\$", lambda m: _superscript_to_equal_footnote(m.group(1)), normalized)
    normalized = re.sub("\\$\\s+\\^", "$^", normalized)
    normalized = re.sub("\\^\\{\\s+", "^{", normalized)
    normalized = re.sub("\\s+\\}", "}", normalized)
    normalized = normalized.replace("$^{ID}$", "")
    normalized = re.sub("[^\\S\\n]{2,}", " ", normalized)
    normalized = re.sub(
        "(?m)^\\*\\s*Correspondence:\\s*(.+)$", lambda match: f"[^correspondence]: {match.group(1).strip()}", normalized
    )
    normalized = re.sub(
        "(?m)^Correspondence:\\s*(.+)$", lambda match: f"[^correspondence]: {match.group(1).strip()}", normalized
    )
    normalized = re.sub("(?m)^†\\s*(.+)$", lambda match: f"[^equal]: {match.group(1).strip()}", normalized)
    normalized = re.sub(
        r"(?<!\\)(\*{1,3})\s*(?:=\s*)?(p\s*<\s*[\d]+(?:\.[\d]+)?)",
        lambda m: f"${m.group(1)}{m.group(2).strip()}$",
        normalized,
    )
    normalized = re.sub(
        r"\$\^\{\*\}\$\s*=\s*p\s*<\s*([\d]+(?:\.[\d]+)?)",
        lambda m: f"$*p < {m.group(1)}$",
        normalized,
    )
    normalized = re.sub(
        r"\$\^\{\*\}\$\s*(p\s*<\s*[\d]+(?:\.[\d]+)?)",
        lambda m: f"$*{m.group(1).strip()}$",
        normalized,
    )
    normalized = re.sub(
        r"(?<!\$)\bp\s*<\s*[\d]+(?:\.[\d]+)?",
        lambda m: f"${m.group(0).strip()}$" if normalized[: m.start()].count("$") % 2 == 0 else m.group(0),
        normalized,
    )
    normalized = re.sub("([A-Za-z])(\\$[^$\\n]+\\$)", "\\1 \\2", normalized)
    normalized = re.sub("(\\$[^$\\n]+\\$)([A-Za-z])", "\\1 \\2", normalized)
    normalized = re.sub("\\n{3,}", "\n\n", normalized)
    return normalized.strip()


def _image_embed_for_obsidian(vault_rel: Path) -> str:
    return f"![[{str(vault_rel).replace(chr(92), '/')}]]"


def _superscript_to_equal_footnote(content: str) -> str:
    cleaned = re.sub("(,)?\\\\dagger", "", content).replace("†", "").strip(", ")
    if cleaned:
        return f"$^{{{cleaned}}}$[^equal]"
    return "[^equal]"


def _superscript_to_correspondence_footnote(content: str) -> str:
    cleaned = content.replace("*", "").strip(", ")
    if cleaned:
        return f"$^{{{cleaned}}}$[^correspondence]"
    return "[^correspondence]"


def ensure_page_image_cached(url: str, destination: Path) -> Path | None:
    if destination.exists():
        return destination
    if not url:
        return None
    try:
        response = requests.get(url, timeout=120)
        response.raise_for_status()
    except requests.RequestException:
        return None
    write_bytes_atomic(destination, response.content)
    return destination


def render_pdf_page_cached(
    pdf_doc, page_index: int, target_width: int, target_height: int, destination: Path
) -> Path | None:
    if destination.exists():
        return destination
    if not pdf_doc or page_index < 1 or page_index > len(pdf_doc):
        return None
    try:
        import pymupdf

        page = pdf_doc[page_index - 1]
        rect = page.rect
        zoom_x = target_width / rect.width if target_width and rect.width else 2.0
        zoom_y = target_height / rect.height if target_height and rect.height else 2.0
        pix = page.get_pixmap(matrix=pymupdf.Matrix(zoom_x, zoom_y), alpha=False)
        destination.parent.mkdir(parents=True, exist_ok=True)
        pix.save(str(destination))
        return destination
    except Exception:
        return None


def crop_block_asset(page_image_path: Path, bbox: list[int], destination: Path) -> bool:
    if destination.exists():
        return True
    try:
        from PIL import Image

        with Image.open(page_image_path) as img:
            x1, y1, x2, y2 = (max(0, int(v)) for v in bbox)
            if x2 <= x1 or y2 <= y1:
                return False
            crop = img.crop((x1, y1, x2, y2))
            destination.parent.mkdir(parents=True, exist_ok=True)
            crop.save(destination)
            return True
    except Exception:
        return False


def block_sort_key(block: dict) -> tuple:
    bbox = block.get("block_bbox", [0, 0, 0, 0])
    order = block.get("block_order")
    return (0 if order is not None else 1, order or 0, int(bbox[1]), int(bbox[0]))


def _col_xc(block: dict) -> float | None:
    bbox = block.get("block_bbox", [0, 0, 0, 0])
    if len(bbox) < 3 or bbox[2] <= bbox[0]:
        return None
    return (bbox[0] + bbox[2]) / 2


def _column_kind(block: dict, page_width: int) -> str | None:
    bbox = block.get("block_bbox", [0, 0, 0, 0])
    if len(bbox) < 4 or bbox[2] <= bbox[0]:
        return None
    mid = page_width / 2 if page_width else 600
    x1, _, x2, _ = bbox
    width = x2 - x1
    # Full-width or center-spanning blocks should keep their original slot.
    if (x1 < mid and x2 > mid) or (page_width and width >= page_width * 0.55):
        return "S"
    xc = (x1 + x2) / 2
    if xc < mid * 0.95:
        return "L"
    if xc > mid * 1.05:
        return "R"
    return "S"


def _col_switches(blocks: list[dict], page_width: int) -> int:
    switches = 0
    prev_col = None
    for b in blocks:
        col = _column_kind(b, page_width)
        if col is None:
            continue
        if prev_col and col != "S" and prev_col != "S" and col != prev_col:
            switches += 1
        if col != "S":
            prev_col = col
    return switches


def validate_block_order(blocks: list[dict], page_width: int) -> list[dict]:
    if len(blocks) < 4 or not page_width:
        return blocks

    if _col_switches(blocks, page_width) > 3:
        left = [b for b in blocks if _column_kind(b, page_width) == "L"]
        right = [b for b in blocks if _column_kind(b, page_width) == "R"]
        centered = [b for b in blocks if _column_kind(b, page_width) not in {"L", "R"}]
        left.sort(key=lambda b: b.get("block_bbox", [0, 0, 0, 0])[1])
        right.sort(key=lambda b: b.get("block_bbox", [0, 0, 0, 0])[1])
        if not centered:
            return left + right
        result: list[dict] = []
        iters = {"L": iter(left), "R": iter(right)}
        for b in blocks:
            col_key = _column_kind(b, page_width)
            if col_key not in {"L", "R"}:
                result.append(b)
                continue
            try:
                result.append(next(iters[col_key]))
            except StopIteration:
                result.append(b)
        return result

    col_buckets: dict[str, list[dict]] = {"L": [], "R": []}
    for b in blocks:
        col_key = _column_kind(b, page_width)
        if col_key not in {"L", "R"}:
            continue
        col_buckets[col_key].append(b)

    for key in ("L", "R"):
        sorted_col = sorted(col_buckets[key], key=lambda b: b.get("block_bbox", [0, 0, 0, 0])[1])
        if [id(blk) for blk in col_buckets[key]] != [id(blk) for blk in sorted_col]:
            col_buckets[key] = sorted_col

    result: list[dict] = []
    iters = {"L": iter(col_buckets["L"]), "R": iter(col_buckets["R"])}
    for b in blocks:
        col_key = _column_kind(b, page_width)
        if col_key not in {"L", "R"}:
            result.append(b)
            continue
        try:
            result.append(next(iters[col_key]))
        except StopIteration:
            pass
    return result


def clean_block_text(text: str) -> str:
    text = html.unescape(normalize_obsidian_markdown(text)).strip()
    return text


def is_subfigure_label(text: str) -> bool:
    compact = re.sub("\\s+", " ", text.strip().lower())
    return bool(
        re.fullmatch("(?:\\([a-z]\\)\\s*)+", compact)
        or re.fullmatch("[a-z]", compact)
        or re.fullmatch("[a-z]\\)", compact)
    )


def is_affiliation_line(text: str) -> bool:
    compact = " ".join(text.split())
    if re.match("^(?:\\$\\^\\{)?\\d+(?:[,\\d-]*)?(?:\\})?", compact):
        return True
    keywords = (
        "university",
        "department",
        "college",
        "school",
        "institute",
        "hospital",
        "center",
        "centre",
        "laboratory",
        "lab",
        "program",
        "research",
    )
    lower = compact.lower()
    return any(word in lower for word in keywords) and len(compact) > 30


def is_frontmatter_noise_line(text: str) -> bool:
    compact = " ".join(text.split())
    lower = compact.lower()
    if compact in {"Article", "Review"}:
        return True
    prefixes = (
        "academic editor:",
        "copyright:",
        "licensee",
        "this article is an open access article",
        "publisher's note:",
        "check for updates",
    )
    if lower.startswith(prefixes):
        return True
    if re.fullmatch("\\d+\\s+\\w{1,6}", compact):
        return True
    return bool(len(compact) < 18 and re.search("\\d", compact))


def is_reference_tail_noise_line(text: str) -> bool:
    compact = clean_block_text(text)
    lower = compact.lower()
    if "submit your next manuscript" in lower:
        return True
    patterns = (
        "^doi:\\s*10\\.",
        "^Cite this article as:",
        "^Submit your next manuscript",
        "^BioMed Central\\b",
        "^Convenient online submission$",
        "^Thorough peer review$",
        "^No space constraints",
        "^Immediate publication on acceptance$",
        "^Inclusion in PubMed, CAS, Scopus and Google Scholar$",
        "^Research which is freely available for redistribution$",
        "^[•\\-]\\s*(Convenient online submission|Thorough peer review|No space constraints|Immediate publication on acceptance|Inclusion in PubMed|Research which is freely available)",
    )
    return any(re.match(pattern, compact, flags=re.IGNORECASE) for pattern in patterns)


def parse_reference_number(text: str) -> int | None:
    text = clean_block_text(text)
    m = re.match("^\\s*(\\d+)[\\.\\)]\\s*", text)
    if m:
        return int(m.group(1))
    m = re.match("^\\s*\\[(\\d+)\\][\\]\\.\\)\\s]*", text)
    if m:
        return int(m.group(1))
    return None


def is_reference_lead_block(text: str) -> bool:
    text = clean_block_text(text)
    if not text:
        return False
    if parse_reference_number(text) is not None:
        return True
    if re.match(r"^\s*[^\n]{1,160}\(\d{4}[a-z]?\)\.", text):
        return True
    if re.match(r"^\s*[A-Z][A-Za-z'’\-]+(?:\s+[A-Z][A-Za-z'’\-]+)*(?:,\s|\s+et al\.)", text):
        return True
    return False


def _bbox_column_bucket_xc(block: dict) -> float | None:
    bbox = block.get("block_bbox", [0, 0, 0, 0])
    if bbox[2] <= bbox[0]:
        return None
    return (bbox[0] + bbox[2]) / 2


def sort_reference_blocks(blocks: list[dict]) -> list[dict]:
    numbered_count = sum(parse_reference_number(block.get("block_content", "")) is not None for block in blocks)
    if numbered_count >= max(3, len(blocks) // 2):
        return sorted(
            blocks,
            key=lambda block: (
                parse_reference_number(block.get("block_content", "")) is None,
                parse_reference_number(block.get("block_content", "")) or 10**9,
                block_sort_key(block),
            ),
        )
    xcs = [xc for block in blocks if (xc := _bbox_column_bucket_xc(block)) is not None]
    if not xcs:
        mid = 600
    else:
        mid = sum(xcs) / len(xcs)
    left: list[dict] = []
    right: list[dict] = []
    for block in blocks:
        xc = _bbox_column_bucket_xc(block)
        if xc is None or xc < mid - 60:
            left.append(block)
        else:
            right.append(block)
    y_sort = lambda block: int(block.get("block_bbox", [0, 0, 0, 0])[1])
    left.sort(key=y_sort)
    right.sort(key=y_sort)
    return left + right


def assign_reference_continuation(continuation_block: dict, reference_blocks: list[dict]) -> int | None:
    bbox = continuation_block.get("block_bbox", [0, 0, 0, 0])
    x1, y1, x2, _ = bbox
    candidates = []
    for index, ref_block in enumerate(reference_blocks):
        rb = ref_block.get("block_bbox", [0, 0, 0, 0])
        rx1, ry1, rx2, ry2 = rb
        horizontal_overlap = min(x2, rx2) - max(x1, rx1)
        same_column = horizontal_overlap > 0 or abs((x1 + x2) / 2 - (rx1 + rx2) / 2) < 180
        if not same_column or ry1 > y1:
            continue
        candidates.append((index, ry2, abs((x1 + x2) / 2 - (rx1 + rx2) / 2)))
    if not candidates:
        return None
    candidates.sort(key=lambda item: (-item[1], item[2]))
    return candidates[0][0]


def build_reference_section_lines(reference_blocks: list[dict], reference_continuations: list[dict]) -> list[str]:
    if not reference_blocks:
        return []
    lines = [""]
    ordered_reference_blocks = sort_reference_blocks(reference_blocks)
    continuation_map: dict[int, list[str]] = {}
    sorted_continuations = sorted(reference_continuations, key=block_sort_key)
    assigned_continuation_indexes: set[int] = set()
    incomplete_reference_indexes = [
        index
        for index, block in enumerate(ordered_reference_blocks)
        if clean_block_text(block.get("block_content", "")).rstrip().endswith(":")
    ]
    for index, continuation in zip(incomplete_reference_indexes, sorted_continuations, strict=False):
        continuation_text = clean_block_text(continuation.get("block_content", ""))
        if continuation_text:
            continuation_map.setdefault(index, []).append(continuation_text)
            assigned_continuation_indexes.add(id(continuation))
    for continuation in sorted_continuations:
        if id(continuation) in assigned_continuation_indexes:
            continue
        target_index = assign_reference_continuation(continuation, ordered_reference_blocks)
        if target_index is None:
            continue
        continuation_map.setdefault(target_index, []).append(clean_block_text(continuation.get("block_content", "")))
        assigned_continuation_indexes.add(id(continuation))
    unassigned_continuations = [
        clean_block_text(continuation.get("block_content", ""))
        for continuation in sorted_continuations
        if id(continuation) not in assigned_continuation_indexes
    ]
    for index, block in enumerate(ordered_reference_blocks):
        text = clean_block_text(block.get("block_content", ""))
        if text:
            lines.append(text)
        for continuation_text in continuation_map.get(index, []):
            if continuation_text:
                lines.append(continuation_text)
        if text.rstrip().endswith(":") and unassigned_continuations:
            lines.append(unassigned_continuations.pop(0))
    return lines


def append_reference_section(
    rendered: list[str], reference_blocks: list[dict], reference_continuations: list[dict]
) -> None:
    rendered.extend(build_reference_section_lines(reference_blocks, reference_continuations))


def clean_author_line(text: str) -> str:
    text = clean_block_text(text)
    text = text.replace("$^{ID}$", "")
    text = re.sub("\\s*,\\s*", ", ", text)
    text = re.sub("\\s+and\\s+", " and ", text)
    text = re.sub("([a-z])and ([A-Z])", "\\1 and \\2", text)
    return text


def handle_first_page_metadata_lines(
    text: str, rendered: list[str], affiliation_buffer: list[str], deferred_meta: list[str], footnotes: list[str]
) -> bool:
    handled = False
    lines = [part.strip() for part in text.splitlines() if part.strip()]
    if not lines:
        return True
    for line in lines:
        if is_frontmatter_noise_line(line):
            handled = True
            continue
        if line.startswith("Citation:"):
            deferred_meta.append(line)
            handled = True
            continue
        if (
            line.startswith("Received:")
            or line.startswith("Revised:")
            or line.startswith("Accepted:")
            or line.startswith("Published:")
        ):
            deferred_meta.append(line)
            handled = True
            continue
        if line.startswith("Correspondence:") or line.startswith("* Correspondence:"):
            footnotes[:] = [fn for fn in footnotes if not fn.startswith("[^correspondence]:")]
            footnotes.append(f"[^correspondence]: {line.split(':', 1)[1].strip()}")
            handled = True
            continue
        if line.startswith("† "):
            footnotes[:] = [fn for fn in footnotes if not fn.startswith("[^equal]:")]
            footnotes.append(f"[^equal]: {line[2:].strip()}")
            handled = True
            continue
        if is_affiliation_line(line):
            affiliation_buffer.append(line)
            handled = True
            continue
        if "$^{" in line and "," in line and (" and " in line):
            rendered.append(clean_author_line(line))
            handled = True
            continue
        if len(line) < 22 or re.fullmatch("\\d+\\s+\\w+", line):
            handled = True
            continue
    return handled


def footnote_marker_and_body(content: str) -> tuple[str, str]:
    cleaned = clean_block_text(content)
    match = re.match("^\\$?\\^?\\{?([^\\}\\s]+)\\}?\\$?\\s*(.+)$", cleaned)
    if match:
        return (match.group(1).strip(), match.group(2).strip())
    return ("", cleaned)


def attach_footnote_reference(text: str, marker: str, footnote_id: str) -> str:
    if not marker:
        return text
    candidates = [f"$^{{{marker}}}$", f"$^{{{marker},*}}$", f"$^{{*,{marker}}}$"]
    for token in candidates:
        if token in text and f"{token}[^{footnote_id}]" not in text:
            return text.replace(token, f"{token}[^{footnote_id}]", 1)
    return text


def parse_vision_footnote_entries(content: str) -> list[tuple[str, str]]:
    cleaned = clean_block_text(content)
    if not cleaned:
        return []
    matches = re.findall("\\$?\\^\\{?([A-Za-z*]+)\\}?\\$?\\s*([^;]+)", cleaned)
    if matches:
        return [(marker.strip(), body.strip()) for marker, body in matches if body.strip()]
    marker, body = footnote_marker_and_body(content)
    return [(marker, body)] if body else []


def _parse_asset_bbox_from_line(line: str) -> tuple[int, int, int, int] | None:
    match = re.search("page_(\\d+)_(?:figure|table)_(\\d+)_(\\d+)_(\\d+)_(\\d+)\\.jpg", line)
    if not match:
        return None
    return tuple(int(match.group(i)) for i in range(2, 6))


def _bbox_area(bbox: tuple[int, int, int, int]) -> int:
    x1, y1, x2, y2 = bbox
    return max(0, x2 - x1) * max(0, y2 - y1)


def _bbox_contains(outer: tuple[int, int, int, int], inner: tuple[int, int, int, int], margin: int = 12) -> bool:
    ox1, oy1, ox2, oy2 = outer
    ix1, iy1, ix2, iy2 = inner
    return ox1 - margin <= ix1 and oy1 - margin <= iy1 and (ox2 + margin >= ix2) and (oy2 + margin >= iy2)


def dedupe_page_media_lines(lines: list[str]) -> list[str]:
    media_indexes: list[tuple[int, tuple[int, int, int, int]]] = []
    for idx, line in enumerate(lines):
        if not line.startswith("![["):
            continue
        bbox = _parse_asset_bbox_from_line(line)
        if bbox:
            media_indexes.append((idx, bbox))
    drop_indexes: set[int] = set()
    for idx, bbox in media_indexes:
        for other_idx, other_bbox in media_indexes:
            if idx == other_idx:
                continue
            if _bbox_contains(other_bbox, bbox) and _bbox_area(other_bbox) > _bbox_area(bbox) * 1.15:
                drop_indexes.add(idx)
                break
    return [line for i, line in enumerate(lines) if i not in drop_indexes]


def attach_table_footnotes(table_html: str, marker_to_id: dict[str, str]) -> str:
    def replacer(match):
        markers = [part.strip() for part in match.group(1).split(",")]
        refs = []
        for marker in markers:
            ref_id = marker_to_id.get(marker)
            refs.append(f"{marker}[^{ref_id}]" if ref_id else marker)
        return ", ".join(refs) + "</td>"

    return re.sub("([a-z](?:\\s*,\\s*[a-z])*)</td>", replacer, table_html)


def media_clusters(blocks: list[dict]) -> tuple[dict[int, int], list[list[dict]]]:
    media = [b for b in blocks if b.get("block_label") in {"image", "chart"}]
    clusters: list[list[dict]] = []
    block_to_cluster: dict[int, int] = {}
    for block in media:
        x1, y1, x2, y2 = block.get("block_bbox", [0, 0, 0, 0])
        assigned = None
        for idx, cluster in enumerate(clusters):
            cx1 = min(item["block_bbox"][0] for item in cluster) - 40
            cy1 = min(item["block_bbox"][1] for item in cluster) - 40
            cx2 = max(item["block_bbox"][2] for item in cluster) + 40
            cy2 = max(item["block_bbox"][3] for item in cluster) + 40
            vertical_overlap = max(0, min(y2, cy2) - max(y1, cy1))
            min_height = max(1, min(y2 - y1, cy2 - cy1))
            if x2 < cx1:
                horizontal_gap = cx1 - x2
            elif x1 > cx2:
                horizontal_gap = x1 - cx2
            else:
                horizontal_gap = 0
            overlaps_cluster = not (x2 < cx1 or x1 > cx2 or y2 < cy1 or y1 > cy2)
            side_by_side_panel = vertical_overlap >= int(min_height * 0.35) and horizontal_gap <= 60
            if overlaps_cluster or side_by_side_panel:
                assigned = idx
                break
        if assigned is None:
            assigned = len(clusters)
            clusters.append([])
        clusters[assigned].append(block)
        block_to_cluster[block.get("block_id", -1)] = assigned
    return (block_to_cluster, clusters)


def _bbox_width(bbox: list[int]) -> int:
    return max(0, int(bbox[2]) - int(bbox[0]))


def _bbox_height(bbox: list[int]) -> int:
    return max(0, int(bbox[3]) - int(bbox[1]))


def _bbox_horizontal_overlap(a: list[int], b: list[int]) -> int:
    return max(0, min(int(a[2]), int(b[2])) - max(int(a[0]), int(b[0])))


def _bbox_vertical_overlap(a: list[int], b: list[int]) -> int:
    return max(0, min(int(a[3]), int(b[3])) - max(int(a[1]), int(b[1])))


def _bbox_horizontal_overlap_ratio(a: list[int], b: list[int]) -> float:
    width = min(_bbox_width(a), _bbox_width(b))
    if width <= 0:
        return 0.0
    return _bbox_horizontal_overlap(a, b) / width


def _bbox_center_x(bbox: list[int]) -> float:
    return (int(bbox[0]) + int(bbox[2])) / 2


def _bbox_center_y(bbox: list[int]) -> float:
    return (int(bbox[1]) + int(bbox[3])) / 2


def _cluster_bbox(cluster: list[dict]) -> list[int]:
    return [
        min(int(item["block_bbox"][0]) for item in cluster),
        min(int(item["block_bbox"][1]) for item in cluster),
        max(int(item["block_bbox"][2]) for item in cluster),
        max(int(item["block_bbox"][3]) for item in cluster),
    ]


def _union_bboxes(bbox_list: list[list[int]]) -> list[int]:
    return [
        min(int(bbox[0]) for bbox in bbox_list),
        min(int(bbox[1]) for bbox in bbox_list),
        max(int(bbox[2]) for bbox in bbox_list),
        max(int(bbox[3]) for bbox in bbox_list),
    ]


def is_formal_figure_legend(text: str) -> bool:
    cleaned = clean_block_text(text)
    if not cleaned:
        return False
    return bool(
        re.match(
            "^(?:Extended\\s+Data\\s+Fig\\.?\\s+\\w+|Extended\\s+Data\\s+Figure\\s+\\w+|Extended\\s+Data\\s+Table\\s+\\w+|Supplementary\\s+Fig\\.?\\s+\\w+|Supplementary\\s+Figure\\s+\\w+|Supplementary\\s+Table\\s+\\w+|Supplementary\\s+Video\\s+\\w+|Figure\\s+\\d+|Fig\\.?\\s+\\d+|Table\\s+\\d+|Scheme\\s+\\w+|Graphical\\s+Abstract(?:\\s*[:|.\\-].*)?)",
            cleaned,
            flags=re.IGNORECASE,
        )
    )


def is_numbered_figure_caption(text: str) -> bool:
    cleaned = clean_block_text(text)
    if not re.match(r"^(?:Figure|Fig\.?)\s+\d+\b", cleaned, flags=re.IGNORECASE):
        return False
    return not re.match(
        r"^(?:Figure|Fig\.?)\s+\d+\s+(?:shows?|illustrates?|depicts?|describes?|summarizes?)\b",
        cleaned,
        flags=re.IGNORECASE,
    )


def _figure_caption_blocks(blocks: list[dict]) -> list[dict]:
    captions = []
    for block in blocks:
        if block.get("block_label") not in {"figure_title", "paragraph_title", "text"}:
            continue
        text = clean_block_text(block.get("block_content", ""))
        if is_formal_figure_legend(text):
            captions.append(block)
    return captions


def estimate_body_column_width(blocks: list[dict], page_width: int = 0) -> int:
    widths: list[int] = []
    for block in blocks:
        if block.get("block_label") not in {"text", "paragraph_title", "abstract"}:
            continue
        text = clean_block_text(block.get("block_content", ""))
        if (
            not text
            or is_subfigure_label(text)
            or re.match("^(?:Figure|Fig\\.?|Table)\\s+\\w+", text, flags=re.IGNORECASE)
        ):
            continue
        bbox = [int(value) for value in block.get("block_bbox", [0, 0, 0, 0])]
        width = _bbox_width(bbox)
        height = _bbox_height(bbox)
        if width <= 0 or height <= 0:
            continue
        if page_width and width >= int(page_width * 0.82):
            widths.append(width)
            continue
        if width >= 430:
            widths.append(width)
    if not widths:
        return int(page_width * 0.45) if page_width else 520
    widths.sort()
    return widths[len(widths) // 2]


def is_body_paragraph_like_text_block(
    block: dict,
    body_column_width: int = 0,
    cluster_bboxes: list[list[int]] | None = None,
    caption_bbox: list[int] | None = None,
) -> bool:
    if block.get("block_label") not in {"text", "paragraph_title", "abstract"}:
        return False
    text = clean_block_text(block.get("block_content", ""))
    if not text or is_formal_figure_legend(text) or is_subfigure_label(text):
        return False
    bbox = [int(value) for value in block.get("block_bbox", [0, 0, 0, 0])]
    width = _bbox_width(bbox)
    height = _bbox_height(bbox)
    if width <= 0 or height <= 0:
        return False
    if body_column_width and width < int(body_column_width * 0.72):
        return False
    if (not body_column_width) and width < 360:
        return False
    if height < 110:
        return False
    sentence_breaks = len(re.findall(r"[.!?](?:\s|$)", text))
    if len(text) < 180 and sentence_breaks < 2:
        return False
    if caption_bbox is not None:
        caption_gap = int(caption_bbox[1]) - int(bbox[3])
        if not (24 <= caption_gap <= 720):
            return False
    if cluster_bboxes:
        nearest_vertical_gap = None
        for cluster_bbox in cluster_bboxes:
            if _bbox_vertical_overlap(bbox, cluster_bbox) > 0:
                return False
            gap = None
            if int(bbox[3]) <= int(cluster_bbox[1]):
                gap = int(cluster_bbox[1]) - int(bbox[3])
            elif int(cluster_bbox[3]) <= int(bbox[1]):
                gap = int(bbox[1]) - int(cluster_bbox[3])
            if gap is None:
                continue
            if nearest_vertical_gap is None or gap < nearest_vertical_gap:
                nearest_vertical_gap = gap
        if nearest_vertical_gap is not None and nearest_vertical_gap > 140:
            return False
    return True


def _precaption_media_region(
    caption_bbox: list[int],
    cluster_bboxes: list[list[int]],
    blocks: list[dict] | None = None,
    body_column_width: int = 0,
) -> list[int] | None:
    relevant = [bbox for bbox in cluster_bboxes if int(bbox[3]) <= int(caption_bbox[1]) + 24]
    if len(relevant) < 1:
        return None
    if not blocks:
        return _union_bboxes(relevant)
    caption_y1 = int(caption_bbox[1])
    barrier_y = 0
    for block in blocks:
        label = block.get("block_label", "")
        if label not in {"text", "paragraph_title", "abstract"}:
            continue
        bbox = block.get("block_bbox", [0, 0, 0, 0])
        if int(bbox[3]) > caption_y1 + 24 or int(bbox[3]) <= barrier_y:
            continue
        text = clean_block_text(block.get("block_content", ""))
        if not text:
            continue
        if is_subfigure_label(text):
            continue
        if is_formal_figure_legend(text):
            barrier_y = max(barrier_y, int(bbox[3]))
            continue
        width = _bbox_width(bbox)
        height = _bbox_height(bbox)
        if width <= 0 or height <= 0:
            continue
        if body_column_width and width < int(body_column_width * 0.45):
            continue
        if not body_column_width and width < 320:
            continue
        if len(text) < 30:
            continue
        barrier_y = max(barrier_y, int(bbox[3]))
    for block in blocks:
        label = block.get("block_label", "")
        if label not in {"figure_title", "paragraph_title", "text"}:
            continue
        text = clean_block_text(block.get("block_content", ""))
        if not is_formal_figure_legend(text):
            continue
        bbox = block.get("block_bbox", [0, 0, 0, 0])
        if int(bbox[3]) <= caption_y1 and int(bbox[3]) > barrier_y:
            barrier_y = max(barrier_y, int(bbox[3]))
    filtered = [bbox for bbox in relevant if int(bbox[1]) >= barrier_y - 24]
    if len(filtered) < 1:
        return None
    return _union_bboxes(filtered)


def compute_precaption_composite_regions(blocks: list[dict], page_width: int = 0, page_height: int = 0) -> list[dict]:
    caption_blocks = _figure_caption_blocks(blocks)
    _, clusters = media_clusters(blocks)
    cluster_bboxes = [_cluster_bbox(cluster) for cluster in clusters]
    body_column_width = estimate_body_column_width(blocks, page_width=page_width)
    regions: list[dict] = []
    for caption in caption_blocks:
        caption_bbox = [int(value) for value in caption.get("block_bbox", [0, 0, 0, 0])]
        precaption_region = _precaption_media_region(
            caption_bbox, cluster_bboxes, blocks=blocks, body_column_width=body_column_width
        )
        if not precaption_region:
            continue
        region_blocks = []
        for block in blocks:
            label = block.get("block_label", "")
            bbox = [int(value) for value in block.get("block_bbox", [0, 0, 0, 0])]
            if bbox[3] > caption_bbox[1] + 24:
                continue
            if bbox[3] < precaption_region[1] - 240:
                continue
            vertical_overlap_with_region = _bbox_vertical_overlap(bbox, precaption_region)
            near_region_side = vertical_overlap_with_region > 0 and (
                0 <= precaption_region[0] - bbox[2] <= 80 or 0 <= bbox[0] - precaption_region[2] <= 80
            )
            intersects_region = (
                _bbox_horizontal_overlap(bbox, precaption_region) > 0
                or precaption_region[0] - 24 <= _bbox_center_x(bbox) <= precaption_region[2] + 24
                or near_region_side
            )
            if not intersects_region:
                continue
            if label in {"image", "chart"}:
                if _bbox_vertical_overlap(bbox, precaption_region) <= 0 and bbox[3] < precaption_region[1] - 80:
                    continue
                region_blocks.append(block)
                continue
            if label in {"text", "paragraph_title"}:
                if bbox[3] < precaption_region[1] - 80:
                    continue
                width = _bbox_width(bbox)
                text = clean_block_text(block.get("block_content", ""))
                if is_body_paragraph_like_text_block(
                    block,
                    body_column_width=body_column_width,
                    cluster_bboxes=cluster_bboxes,
                    caption_bbox=caption_bbox,
                ):
                    continue
                if (
                    text
                    and (
                        not re.match(
                            "^(?:Extended\\s+Data\\s+Fig\\.?|Extended\\s+Data\\s+Figure|Figure|Fig\\.?|Table)\\s+\\w+",
                            text,
                            flags=re.IGNORECASE,
                        )
                    )
                    and (
                        width <= int(max(body_column_width, 1) * 0.78)
                        or is_embedded_figure_text_block(block, blocks, page_width=page_width, page_height=page_height)
                    )
                ):
                    region_blocks.append(block)
        media_ids = {block.get("block_id") for block in region_blocks if block.get("block_label") in {"image", "chart"}}
        text_ids = {
            block.get("block_id") for block in region_blocks if block.get("block_label") in {"text", "paragraph_title"}
        }
        if len(media_ids) < 1 or not text_ids or len(region_blocks) < 3:
            continue
        region_bbox = [
            min(int(block["block_bbox"][0]) for block in region_blocks),
            min(int(block["block_bbox"][1]) for block in region_blocks),
            max(int(block["block_bbox"][2]) for block in region_blocks),
            max(int(block["block_bbox"][3]) for block in region_blocks),
        ]
        regions.append(
            {
                "bbox": region_bbox,
                "block_ids": {block.get("block_id") for block in region_blocks},
                "caption_block_id": caption.get("block_id"),
            }
        )
    return regions


def is_embedded_figure_text_block(block: dict, blocks: list[dict], page_width: int = 0, page_height: int = 0) -> bool:
    label = block.get("block_label", "")
    if label not in {"text", "paragraph_title"}:
        return False
    if label == "paragraph_title":
        return False
    text = clean_block_text(block.get("block_content", ""))
    if not text:
        return False
    if is_formal_figure_legend(text):
        return False
    bbox = [int(value) for value in block.get("block_bbox", [0, 0, 0, 0])]
    width = _bbox_width(bbox)
    height = _bbox_height(bbox)
    if width <= 0 or height <= 0:
        return False
    if label == "paragraph_title" and is_subfigure_label(text):
        return True
    caption_blocks = _figure_caption_blocks(blocks)
    cluster_index, clusters = media_clusters(blocks)
    cluster_bboxes = [_cluster_bbox(cluster) for cluster in clusters]
    body_column_width = estimate_body_column_width(blocks, page_width=page_width)
    del cluster_index
    nearest_media = None
    nearest_media_distance = None
    close_media_count = 0
    stacked_media_above = False
    stacked_media_below = False
    side_media = False
    for cluster_bbox in cluster_bboxes:
        horizontal_ratio = _bbox_horizontal_overlap_ratio(bbox, cluster_bbox)
        vertical_overlap = _bbox_vertical_overlap(bbox, cluster_bbox)
        top_gap = int(bbox[1]) - int(cluster_bbox[3])
        bottom_gap = int(cluster_bbox[1]) - int(bbox[3])
        center_inside_x = int(cluster_bbox[0]) <= _bbox_center_x(bbox) <= int(cluster_bbox[2])
        center_inside_y = int(cluster_bbox[1]) <= _bbox_center_y(bbox) <= int(cluster_bbox[3])
        if (
            horizontal_ratio >= 0.45
            and (0 <= top_gap <= 48 or 0 <= bottom_gap <= 48 or vertical_overlap > 0)
            or (center_inside_x and abs(_bbox_center_y(bbox) - _bbox_center_y(cluster_bbox)) <= max(80, height * 4))
        ):
            close_media_count += 1
        if horizontal_ratio >= 0.5 and 0 <= top_gap <= 90:
            stacked_media_above = True
        if horizontal_ratio >= 0.5 and 0 <= bottom_gap <= 90:
            stacked_media_below = True
        if vertical_overlap > 0 and (
            0 <= int(bbox[0]) - int(cluster_bbox[2]) <= 60 or 0 <= int(cluster_bbox[0]) - int(bbox[2]) <= 60
        ):
            side_media = True
        dx = 0
        if int(bbox[2]) < int(cluster_bbox[0]):
            dx = int(cluster_bbox[0]) - int(bbox[2])
        elif int(cluster_bbox[2]) < int(bbox[0]):
            dx = int(bbox[0]) - int(cluster_bbox[2])
        dy = 0
        if int(bbox[3]) < int(cluster_bbox[1]):
            dy = int(cluster_bbox[1]) - int(bbox[3])
        elif int(cluster_bbox[3]) < int(bbox[1]):
            dy = int(bbox[1]) - int(cluster_bbox[3])
        distance = dx + dy
        if nearest_media_distance is None or distance < nearest_media_distance:
            nearest_media_distance = distance
            nearest_media = cluster_bbox
            del center_inside_y
    nearest_caption_above = None
    nearest_caption_below = None
    for caption in caption_blocks:
        cb = [int(value) for value in caption.get("block_bbox", [0, 0, 0, 0])]
        if cb[3] <= bbox[1] and (nearest_caption_above is None or cb[3] > nearest_caption_above[3]):
            nearest_caption_above = cb
        if cb[1] >= bbox[3] and (nearest_caption_below is None or cb[1] < nearest_caption_below[1]):
            nearest_caption_below = cb
    media_between_block_and_caption = 0
    media_x_covering_block = 0
    precaption_region = None
    if nearest_caption_below:
        precaption_region = _precaption_media_region(nearest_caption_below, cluster_bboxes)
        for cluster_bbox in cluster_bboxes:
            if cluster_bbox[1] >= nearest_caption_below[1] + 24:
                continue
            if cluster_bbox[3] <= bbox[1] - 24:
                continue
            media_between_block_and_caption += 1
            if (
                cluster_bbox[0] - 24 <= _bbox_center_x(bbox) <= cluster_bbox[2] + 24
                or _bbox_horizontal_overlap_ratio(bbox, cluster_bbox) >= 0.35
            ):
                media_x_covering_block += 1
    if nearest_caption_above:
        caption_gap = bbox[1] - nearest_caption_above[3]
        left_align_gap = abs(bbox[0] - nearest_caption_above[0])
        effective_page_width = max(page_width, width)
        if (
            0 <= caption_gap <= 72
            and left_align_gap <= 80
            and (width >= int(effective_page_width * 0.45))
            and (not stacked_media_above)
        ):
            return False
    if is_body_paragraph_like_text_block(
        block,
        body_column_width=body_column_width,
        cluster_bboxes=cluster_bboxes,
        caption_bbox=nearest_caption_below,
    ):
        return False
    score = 0.0
    if is_subfigure_label(text):
        score += 4.0
    if width <= int(max(body_column_width, 1) * 0.78):
        score += 1.4
    elif width <= int(max(body_column_width, 1) * 0.9):
        score += 0.5
    if label == "paragraph_title" and len(text) <= 24:
        score += 0.8
    if height <= 26:
        score += 0.8
    elif height <= 34:
        score += 0.4
    if page_width and width <= int(page_width * 0.22):
        score += 0.5
    if close_media_count >= 2:
        score += 2.0
    elif close_media_count == 1:
        score += 1.1
    if stacked_media_above and stacked_media_below:
        score += 2.2
    elif stacked_media_above or stacked_media_below:
        score += 0.9
    if side_media:
        score += 1.0
    if nearest_caption_below and nearest_media:
        caption_gap = nearest_caption_below[1] - bbox[3]
        media_gap = min(
            abs(bbox[1] - nearest_media[3]),
            abs(nearest_media[1] - bbox[3]),
            abs(_bbox_center_y(bbox) - _bbox_center_y(nearest_media)),
        )
        if 0 <= caption_gap <= 120 and media_gap <= 80:
            score += 0.8
    if nearest_caption_below:
        caption_gap = nearest_caption_below[1] - bbox[3]
        if 0 <= caption_gap <= 520 and media_between_block_and_caption >= 3:
            score += 0.9
        if 0 <= caption_gap <= 520 and media_x_covering_block >= 2:
            score += 1.3
        if (
            0 <= caption_gap <= 520
            and media_x_covering_block >= 1
            and (width <= int(max(page_width, width) * 0.82))
            and (height <= 96)
        ):
            score += 0.8
        if precaption_region:
            region_overlap = _bbox_horizontal_overlap_ratio(bbox, precaption_region)
            within_region_y = (
                int(precaption_region[1]) - 24 <= int(bbox[1]) <= int(precaption_region[3]) + 24
                and int(bbox[3]) <= int(nearest_caption_below[1]) + 24
            )
            if region_overlap >= 0.55 and within_region_y:
                score += 1.5
            if (
                int(precaption_region[0]) - 24 <= _bbox_center_x(bbox) <= int(precaption_region[2]) + 24
                and within_region_y
                and (media_between_block_and_caption >= 2)
            ):
                score += 1.1
    if len(text) <= 22:
        score += 0.15
    return score >= 2.6


def is_embedded_vision_footnote_block(
    block: dict, blocks: list[dict], page_width: int = 0, page_height: int = 0
) -> bool:
    if block.get("block_label") != "vision_footnote":
        return False
    if is_formal_figure_legend(block.get("block_content", "")):
        return False
    bbox = [int(value) for value in block.get("block_bbox", [0, 0, 0, 0])]
    if _bbox_width(bbox) <= 0 or _bbox_height(bbox) <= 0:
        return False
    composite_regions = compute_precaption_composite_regions(blocks, page_width=page_width, page_height=page_height)
    for region in composite_regions:
        region_bbox = region.get("bbox", [0, 0, 0, 0])
        if _bbox_contains(tuple(region_bbox), tuple(bbox), margin=36):
            return True
    _, clusters = media_clusters(blocks)
    for cluster in clusters:
        cluster_bbox = _cluster_bbox(cluster)
        if _bbox_contains(tuple(cluster_bbox), tuple(bbox), margin=24):
            return True
        if _bbox_horizontal_overlap(bbox, cluster_bbox) > 0 and _bbox_vertical_overlap(bbox, cluster_bbox) > 0:
            return True
        vertical_overlap = _bbox_vertical_overlap(bbox, cluster_bbox)
        near_side = (
            vertical_overlap > 0
            and _bbox_width(bbox) <= 180
            and (0 <= int(cluster_bbox[0]) - int(bbox[2]) <= 60 or 0 <= int(bbox[0]) - int(cluster_bbox[2]) <= 60)
        )
        if near_side:
            return True
    return False


def caption_group_assignments(blocks: list[dict]) -> tuple[dict[int, list[dict]], dict[int, list[dict]]]:
    figure_captions = []
    table_captions = []
    for block in blocks:
        if block.get("block_label") not in {"figure_title", "paragraph_title", "text"}:
            continue
        text = clean_block_text(block.get("block_content", ""))
        if is_numbered_figure_caption(text):
            figure_captions.append(block)
        elif re.match("^(?:Table|Extended\\s+Data\\s+Table|Supplementary\\s+Table)\\s+\\d+", text, flags=re.IGNORECASE):
            table_captions.append(block)
    figure_map: dict[int, list[dict]] = {}
    table_map: dict[int, list[dict]] = {}
    for block in blocks:
        label = block.get("block_label")
        bbox = block.get("block_bbox", [0, 0, 0, 0])
        if label in {"image", "chart"}:
            best_caption = None
            best_distance = None
            for caption in figure_captions:
                if block.get("page") != caption.get("page"):
                    continue
                cb = caption.get("block_bbox", [0, 0, 0, 0])
                if bbox[1] < cb[1]:
                    horizontal_overlap = _bbox_horizontal_overlap(bbox, cb)
                    center_delta = abs(_bbox_center_x(bbox) - _bbox_center_x(cb))
                    width_gate = max(140, min(_bbox_width(bbox), _bbox_width(cb)) * 0.6)
                    if horizontal_overlap <= 0 and center_delta > width_gate:
                        continue
                    distance = cb[1] - bbox[1]
                    if best_distance is None or distance < best_distance:
                        best_caption = caption
                        best_distance = distance
            if best_caption:
                figure_map.setdefault(best_caption["block_id"], []).append(block)
        elif label == "table":
            best_caption = None
            best_distance = None
            for caption in table_captions:
                cb = caption.get("block_bbox", [0, 0, 0, 0])
                distance = min(abs(bbox[1] - cb[3]), abs(cb[1] - bbox[3]))
                if distance < 260 and (best_distance is None or distance < best_distance):
                    best_caption = caption
                    best_distance = distance
            if best_caption:
                table_map.setdefault(best_caption["block_id"], []).append(block)
    return (figure_map, table_map)


def _apply_layered_body_reorder(blocks: list[dict], page_width: int, page_height: int) -> list[dict]:
    """Column-major sort for two-column pages.

    Groups blocks by column (left/center first, right second), each
    sorted by y-position.  Single-column pages pass through unchanged.
    """
    if not page_width or len(blocks) < 4:
        return blocks

    mid = page_width / 2

    def _col(b):
        bb = b.get("block_bbox") or b.get("bbox")
        if not bb or len(bb) < 4:
            return 0
        xc = (bb[0] + bb[2]) / 2
        w = bb[2] - bb[0]
        if (bb[0] < mid and bb[2] > mid) or w >= page_width * 0.55:
            return 0
        return 1 if xc >= mid else 0

    has_left = any(_col(b) == 0 for b in blocks)
    has_right = any(_col(b) == 1 for b in blocks)
    if not (has_left and has_right):
        return blocks

    left = sorted(
        [b for b in blocks if _col(b) == 0],
        key=lambda b: (b.get("block_bbox") or b.get("bbox") or [0, 0, 0, 0])[1],
    )
    right = sorted(
        [b for b in blocks if _col(b) == 1],
        key=lambda b: (b.get("block_bbox") or b.get("bbox") or [0, 0, 0, 0])[1],
    )
    return left + right


def _keep_page_images() -> bool:
    """Legacy override: PAPERFORGE_KEEP_PAGE_IMAGES=1 forces eager whole-page disk files."""
    return os.environ.get("PAPERFORGE_KEEP_PAGE_IMAGES") == "1"

def render_page_blocks(
    vault: Path,
    page_index: int,
    result: dict,
    images_dir: Path,
    page_cache_dir: Path,
    pdf_doc=None,
    page_render_context=None,
    *,
    allow_provider_download: bool = True,
) -> list[str]:
    pruned = result.get("prunedResult", {})
    ocr_width = int(pruned.get("width", 0) or 0)
    blocks = sorted(pruned.get("parsing_res_list", []), key=block_sort_key)
    ocr_height = int(pruned.get("height", 0) or 0)
    if page_index != 1:
        blocks = validate_block_order(blocks, ocr_width)
        blocks = _apply_layered_body_reorder(blocks, ocr_width, ocr_height)
    raw_reference_blocks = [block for block in blocks if block.get("block_label") == "reference_content"]
    first_reference_y = min(
        (block.get("block_bbox", [0, 10**9, 0, 0])[1] for block in raw_reference_blocks), default=10**9
    )
    # Whole-page PNG/JPG files are the disk blowup: only materialize a page
    # file when an actual legacy crop needs it (or KEEP override forces the
    # legacy eager path). Text-only pages never touch pages/ now.
    _page_image: Path | None = None
    _page_image_ready = False
    provider_url = result.get("inputImage", "") if allow_provider_download else ""
    if _keep_page_images():
        _page_image = render_pdf_page_cached(
            pdf_doc, page_index, ocr_width, ocr_height, page_cache_dir / f"page_{page_index:03d}.png"
        )
        if not _page_image:
            _page_image = ensure_page_image_cached(
                provider_url, page_cache_dir / f"page_{page_index:03d}.jpg"
            )
        _page_image_ready = True

    def _ensure_page_image() -> Path | None:
        nonlocal _page_image, _page_image_ready
        if _page_image_ready:
            return _page_image
        _page_image_ready = True
        # Persisted fallback: a downloaded/rendered page file stays in pages/
        # so an offline rebuild can crop from it when the PDF is gone.
        _page_image = render_pdf_page_cached(
            pdf_doc, page_index, ocr_width, ocr_height, page_cache_dir / f"page_{page_index:03d}.png"
        )
        if not _page_image:
            _page_image = ensure_page_image_cached(
                provider_url, page_cache_dir / f"page_{page_index:03d}.jpg"
            )
        return _page_image

    def _has_crop_source() -> bool:
        if page_render_context is not None and ocr_width > 0 and ocr_height > 0:
            try:
                if page_render_context.get_page_image(page_index, ocr_width, ocr_height) is not None:
                    return True
            except Exception:
                pass
        return _ensure_page_image() is not None

    def _crop_legacy(bbox: list[int], asset_path: Path) -> bool:
        # Mirror crop_block_asset: an existing output is success without
        # touching any page source (no fetch, no render).
        if asset_path.exists():
            return True
        if page_render_context is not None and ocr_width > 0 and ocr_height > 0:
            try:
                img = page_render_context.get_page_image(page_index, ocr_width, ocr_height)
            except Exception:
                img = None
            if img is None:
                pass  # no in-memory page: fall through to persisted disk fallback
            else:
                try:
                    x1, y1, x2, y2 = (max(0, int(v)) for v in bbox)
                    if x2 <= x1 or y2 <= y1:
                        return False
                    crop = img.crop((x1, y1, x2, y2))
                    asset_path.parent.mkdir(parents=True, exist_ok=True)
                    crop.save(asset_path)
                    return True
                except Exception:
                    # Crop/save failed: report failure without generating a
                    # full page file just to fail the same crop from disk.
                    return False
        page_image = _ensure_page_image()
        if page_image:
            try:
                return bool(crop_block_asset(page_image, bbox, asset_path))
            except Exception:
                return False
        return False
    cluster_index, clusters = media_clusters(blocks)
    figure_caption_map, table_caption_map = caption_group_assignments(blocks)
    composite_regions = compute_precaption_composite_regions(blocks, page_width=ocr_width, page_height=ocr_height)
    composite_by_block_id: dict[int, dict] = {}
    for region in composite_regions:
        region["rendered"] = False
        for block_id in region.get("block_ids", set()):
            composite_by_block_id[block_id] = region
    caption_linked_media_ids = {
        item.get("block_id")
        for media_list in list(figure_caption_map.values()) + list(table_caption_map.values())
        for item in media_list
    }
    rendered: list[str] = [f"<!-- page {page_index} -->"]
    reference_blocks: list[dict] = []
    reference_continuations: list[dict] = []
    footnotes: list[str] = []
    footnote_counter = 0
    references_heading_seen = False
    references_section_active = False
    references_emitted = False
    references_insert_index: int | None = None
    rendered_cluster_ids: set[int] = set()
    rendered_caption_media_ids: set[int] = set()
    first_page_meta_done = page_index != 1
    affiliation_buffer: list[str] = []
    deferred_meta: list[str] = []
    for block in blocks:
        label = block.get("block_label", "")
        content = block.get("block_content", "")
        bbox = block.get("block_bbox", [0, 0, 0, 0])
        composite_region = composite_by_block_id.get(block.get("block_id"))
        if composite_region:
            if not composite_region.get("rendered"):
                composite_region["rendered"] = True
                region_bbox = composite_region["bbox"]
                asset_path = (
                    images_dir
                    / "blocks"
                    / f"page_{page_index:03d}_figure_{region_bbox[0]}_{region_bbox[1]}_{region_bbox[2]}_{region_bbox[3]}.jpg"
                )
                if _crop_legacy(region_bbox, asset_path):
                    rendered.append(_image_embed_for_obsidian(asset_path.relative_to(vault)))
            continue
        if label in {"header", "header_image", "footer", "footer_image", "number"}:
            continue
        if label == "doc_title":
            rendered.append(f"# {clean_block_text(content)}")
            continue
        if label == "paragraph_title":
            title = clean_block_text(content)
            if (
                title.lower() == "check for updates"
                or is_subfigure_label(title)
                or is_reference_tail_noise_line(title)
                or is_embedded_figure_text_block(block, blocks, page_width=ocr_width, page_height=ocr_height)
            ):
                continue
            if page_index == 1 and affiliation_buffer:
                rendered.extend(affiliation_buffer)
                affiliation_buffer.clear()
            if page_index == 1 and deferred_meta:
                rendered.extend(deferred_meta)
                deferred_meta.clear()
                first_page_meta_done = True
            if references_heading_seen and (not references_emitted) and title.lower() != "references":
                if reference_blocks:
                    append_reference_section(rendered, reference_blocks, reference_continuations)
                    references_emitted = True
                references_section_active = False
            if title.lower() == "abstract" or re.match(r"^\d+\s", title):
                rendered.append(f"## {title}")
            else:
                rendered.append(f"### {title}")
            if title.lower() == "references":
                references_heading_seen = True
                references_section_active = True
                references_insert_index = len(rendered)
            continue
        if label == "abstract":
            if page_index == 1 and affiliation_buffer:
                rendered.extend(affiliation_buffer)
                affiliation_buffer.clear()
            if page_index == 1 and deferred_meta:
                rendered.extend(deferred_meta)
                deferred_meta.clear()
                first_page_meta_done = True
            rendered.append(clean_block_text(content))
            continue
        if label == "reference_content":
            text = clean_block_text(content)
            if text and (not is_reference_tail_noise_line(text)):
                if is_reference_lead_block(text):
                    reference_blocks.append(block)
                else:
                    reference_continuations.append(block)
            continue
        if label == "text":
            text = clean_block_text(content)
            if (
                not text
                or is_subfigure_label(text)
                or is_frontmatter_noise_line(text)
                or is_reference_tail_noise_line(text)
                or is_embedded_figure_text_block(block, blocks, page_width=ocr_width, page_height=ocr_height)
            ):
                continue
            if references_section_active and raw_reference_blocks and bbox[1] >= first_reference_y - 10:
                reference_continuations.append(block)
                continue
            if is_numbered_figure_caption(text):
                linked_media = figure_caption_map.get(block.get("block_id"), []) or table_caption_map.get(
                    block.get("block_id"), []
                )
                if linked_media and _has_crop_source():
                    rendered_caption_media_ids.update(item.get("block_id") for item in linked_media)
                    union_bbox = [
                        min(item["block_bbox"][0] for item in linked_media),
                        min(item["block_bbox"][1] for item in linked_media),
                        max(item["block_bbox"][2] for item in linked_media),
                        max(item["block_bbox"][3] for item in linked_media),
                    ]
                    asset_kind = "figure" if block.get("block_id") in figure_caption_map else "table"
                    asset_path = (
                        images_dir
                        / "blocks"
                        / f"page_{page_index:03d}_{asset_kind}_{union_bbox[0]}_{union_bbox[1]}_{union_bbox[2]}_{union_bbox[3]}.jpg"
                    )
                    if _crop_legacy(union_bbox, asset_path):
                        rendered.append(_image_embed_for_obsidian(asset_path.relative_to(vault)))
                    if asset_kind == "table":
                        for item in linked_media:
                            if item.get("block_label") == "table" and item.get("block_content"):
                                rendered.append(clean_block_text(item.get("block_content", "")))
                                break
                rendered.append(text)
                continue
            if page_index == 1 and (not first_page_meta_done):
                if handle_first_page_metadata_lines(text, rendered, affiliation_buffer, deferred_meta, footnotes):
                    continue
            rendered.append(text)
            continue
        if label == "display_formula":
            formula = clean_block_text(content)
            formula = formula.strip()
            if formula.startswith("$$") and formula.endswith("$$") and (len(formula) >= 4):
                formula = formula[2:-2].strip()
            rendered.append(f"$$\n{formula}\n$$")
            continue
        if label == "formula_number":
            rendered.append(clean_block_text(content))
            continue
        if label in {"table", "image", "chart"}:
            if block.get("block_id") in caption_linked_media_ids:
                continue
            if block.get("block_id") in rendered_caption_media_ids:
                continue
            if label in {"image", "chart"}:
                cluster_id = cluster_index.get(block.get("block_id", -1))
                if cluster_id is None or cluster_id in rendered_cluster_ids:
                    continue
                rendered_cluster_ids.add(cluster_id)
                cluster_blocks = clusters[cluster_id]
                bbox = [
                    min(item["block_bbox"][0] for item in cluster_blocks),
                    min(item["block_bbox"][1] for item in cluster_blocks),
                    max(item["block_bbox"][2] for item in cluster_blocks),
                    max(item["block_bbox"][3] for item in cluster_blocks),
                ]
                asset_name = f"page_{page_index:03d}_figure_{bbox[0]}_{bbox[1]}_{bbox[2]}_{bbox[3]}.jpg"
            else:
                asset_name = f"page_{page_index:03d}_{label}_{bbox[0]}_{bbox[1]}_{bbox[2]}_{bbox[3]}.jpg"
            asset_path = images_dir / "blocks" / asset_name
            if _crop_legacy(bbox, asset_path):
                rendered.append(_image_embed_for_obsidian(asset_path.relative_to(vault)))
            if label == "table" and content:
                rendered.append(clean_block_text(content))
            continue
        if label == "figure_title":
            caption_text = clean_block_text(content)
            if is_subfigure_label(caption_text):
                continue
            if not is_formal_figure_legend(caption_text):
                continue
            linked_media = figure_caption_map.get(block.get("block_id"), []) or table_caption_map.get(
                block.get("block_id"), []
            )
            if linked_media and _has_crop_source():
                rendered_caption_media_ids.update(item.get("block_id") for item in linked_media)
                union_bbox = [
                    min(item["block_bbox"][0] for item in linked_media),
                    min(item["block_bbox"][1] for item in linked_media),
                    max(item["block_bbox"][2] for item in linked_media),
                    max(item["block_bbox"][3] for item in linked_media),
                ]
                asset_kind = "figure" if block.get("block_id") in figure_caption_map else "table"
                asset_path = (
                    images_dir
                    / "blocks"
                    / f"page_{page_index:03d}_{asset_kind}_{union_bbox[0]}_{union_bbox[1]}_{union_bbox[2]}_{union_bbox[3]}.jpg"
                )
                if _crop_legacy(union_bbox, asset_path):
                    rendered.append(_image_embed_for_obsidian(asset_path.relative_to(vault)))
                if asset_kind == "table":
                    for item in linked_media:
                        if item.get("block_label") == "table" and item.get("block_content"):
                            rendered.append(clean_block_text(item.get("block_content", "")))
                            break
            rendered.append(caption_text)
            continue
        if label == "vision_footnote":
            if is_formal_figure_legend(content):
                rendered.append(clean_block_text(content))
                continue
            if is_embedded_vision_footnote_block(block, blocks, page_width=ocr_width, page_height=ocr_height):
                continue
            entries = parse_vision_footnote_entries(content)
            marker_to_id = {}
            for marker, body in entries:
                footnote_counter += 1
                footnote_id = f"p{page_index}-fn{footnote_counter}"
                marker_to_id[marker] = footnote_id
                footnotes.append(f"[^{footnote_id}]: {body or clean_block_text(content)}")
            if rendered and marker_to_id:
                last = rendered[-1]
                if last.startswith("<table>"):
                    rendered[-1] = attach_table_footnotes(last, marker_to_id)
                else:
                    for marker, footnote_id in marker_to_id.items():
                        rendered[-1] = attach_footnote_reference(rendered[-1], marker, footnote_id)
            continue
    if footnotes:
        rendered.append("")
        rendered.extend(footnotes)
    rendered = dedupe_page_media_lines(rendered)
    if reference_blocks and not references_emitted:
        reference_lines = build_reference_section_lines(reference_blocks, reference_continuations)
        if references_insert_index is not None:
            rendered[references_insert_index:references_insert_index] = reference_lines
        else:
            rendered.extend(reference_lines)
    return [part for part in rendered if part]


def postprocess_ocr_result(
    vault: Path,
    key: str,
    all_results: list[dict],
    meta: dict | None = None,
    *,
    preserve_raw_result: bool = False,
) -> tuple[int, str, str, str, dict]:
    """Post-process OCR results into derived artifacts + version payloads.

    Dispatches to ``paperforge_ocr`` when ``resolve_ocr_engine() == "pfocr"``,
    preserving the single-source-of-truth ``meta`` mutation contract.
    """
    from paperforge.integrations.pfocr.engine import resolve_ocr_engine

    if resolve_ocr_engine() == "pfocr":
        from paperforge.integrations.pfocr.adapter import postprocess_with_pfocr
        from paperforge.worker.ocr_artifacts import prune_pfocr_bundle_duplicates

        _pfocr_res = postprocess_with_pfocr(
            vault,
            key,
            all_results,
            meta=meta,
            preserve_raw_result=preserve_raw_result,
        )
        try:
            prune_pfocr_bundle_duplicates(pipeline_paths(vault)["ocr"] / key)
        except Exception:  # noqa: BLE001 — storage dedup must never fail published OCR
            logger.debug("pfocr bundle duplicate prune skipped for %s", key, exc_info=True)
        return _pfocr_res
    _result = _postprocess_ocr_result_legacy(
        vault,
        key,
        all_results,
        meta=meta,
        preserve_raw_result=preserve_raw_result,
    )
    # Legacy success must not inherit a stale local quality receipt (the
    # pfocr adapter clears quality_checked_sig the same way).
    if isinstance(_result[4], dict):
        _result[4].pop("quality_checked_sig", None)
    return _result


def _postprocess_ocr_result_legacy(
    vault: Path,
    key: str,
    all_results: list[dict],
    meta: dict | None = None,
    *,
    preserve_raw_result: bool = False,
) -> tuple[int, str, str, str, dict]:
    """Legacy post-process OCR results into derived artifacts + version payloads.

    Single-source-of-truth contract (2026-08-16): the caller passes its
    meta object (the one it will write back) so the raw_version /
    derived_version / pipeline_version payloads written here land in the
    SAME object that gets persisted — no second read_json that would fork
    the truth and lose fields on the final write.  Returns
    (page_num, markdown_path, json_path, fulltext_md_path, meta)."""
    from paperforge.worker.ocr_hash import (
        clear_result_hash_pending,
        create_result_hash_pending,
        publish_ocr_result_hash,
    )

    paths = pipeline_paths(vault)
    ocr_root = paths["ocr"] / key
    json_dir = ocr_root / "json"
    images_dir = ocr_root / "images"
    page_cache_dir = ocr_root / "pages"
    meta_path = ocr_root / "meta.json"
    # pages/ is created lazily: only a persisted fallback page file (or
    # PAPERFORGE_KEEP_PAGE_IMAGES=1) ever writes there, so a normal first
    # OCR leaves no empty directory behind.
    raw_result_path = json_dir / "result.json"
    page_num = 0
    if meta is None:
        meta = read_json(meta_path) if meta_path.exists() else {}
    from paperforge.worker.ocr_versions import OCR_PIPELINE_VERSION
    meta.setdefault("schema_version", 2)
    meta["normalize_mode"] = "seed_only" if _ocr_pipeline_v3_enabled() else "legacy"
    meta["ocr_pipeline_version"] = OCR_PIPELINE_VERSION
    from paperforge.pdf_resolver import resolve_source_pdf
    from paperforge.providers.paddleocr import iter_paddleocr_page_results

    source_pdf_path = resolve_source_pdf(vault, meta.get("source_pdf"))
    pdf_fingerprint = compute_pdf_fingerprint(source_pdf_path) if source_pdf_path else "unknown"
    preserve_existing_raw = preserve_raw_result and raw_result_path.exists()
    prior_version = meta.get("raw_version")
    if preserve_existing_raw:
        expected_fp = prior_version.get("pdf_fingerprint") if isinstance(prior_version, dict) else None
    else:
        expected_fp = meta.get("submission_pdf_fingerprint")
    # Do not crop or publish against a replacement attachment. If the
    # original is unavailable, retain its identity and use provider evidence.
    if isinstance(expected_fp, str) and expected_fp.startswith("sha256:"):
        if pdf_fingerprint == "unknown":
            source_pdf_path = None
            pdf_fingerprint = expected_fp
        elif pdf_fingerprint != expected_fp:
            raise OCRPostprocessError("source PDF replaced; refusing to bind OCR evidence to replacement bytes")
    json_dir.mkdir(parents=True, exist_ok=True)
    images_dir.mkdir(parents=True, exist_ok=True)
    # #126: publication marker BEFORE any derived mutation — failure mid-way
    # leaves it so the memory layer never consumes half-built artifacts.
    create_result_hash_pending(ocr_root)
    pdf_doc = None
    page_ctx = None
    provider_image_by_page: dict[int, str] = {}
    try:
        if source_pdf_path and source_pdf_path.exists():
            import pymupdf

            pdf_doc = pymupdf.open(str(source_pdf_path))
            try:
                from paperforge.worker.ocr_objects import PageRenderContext

                page_ctx = PageRenderContext(pdf_doc)
            except Exception:
                page_ctx = None
        for res in iter_paddleocr_page_results(all_results):
            page_num += 1
            if not preserve_raw_result and (url := res.get("inputImage")):
                provider_image_by_page[page_num] = url
            render_page_blocks(
                vault, page_num, res, images_dir, page_cache_dir,
                pdf_doc=pdf_doc, page_render_context=page_ctx,
                allow_provider_download=not preserve_raw_result,
            )
    finally:
        if pdf_doc is not None:
            pdf_doc.close()
        page_ctx = None
    if not preserve_existing_raw:
        write_json(raw_result_path, all_results)

    # --- Phase 1: raw metadata and source metadata ---
    artifacts = artifact_paths_for_key(vault, key)

    # raw_meta.json — the resolved file is the PDF identity, not the locator
    result_hash = compute_json_hash(all_results)
    now_iso = datetime.now(timezone.utc).isoformat()
    raw_meta = {
        "ocr_provider": meta.get("ocr_provider", "PaddleOCR"),
        "ocr_model": meta.get("ocr_model", "PaddleOCR"),
        "ocr_raw_schema_version": "1.0.0",
        "created_at": now_iso,
        "updated_at": now_iso,
        "pdf_fingerprint": pdf_fingerprint,
        "result_hash": result_hash,
    }
    write_json(artifacts.raw_meta, raw_meta)

    # source_metadata.json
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
    write_json(artifacts.source_metadata, source_meta)

    # Emit canonical raw blocks
    artifacts.blocks_raw.parent.mkdir(parents=True, exist_ok=True)
    artifacts.blocks_structured.parent.mkdir(parents=True, exist_ok=True)
    all_raw_blocks = build_raw_blocks_for_result_lines(key, all_results)

    if source_pdf_path and source_pdf_path.exists():
        from paperforge.worker.ocr_pdf_spans import (
            backfill_missing_text_from_pdf,
            backfill_span_metadata_from_pdf,
        )

        # Attach PDF-derived font/geometry evidence first
        backfill_span_metadata_from_pdf(all_raw_blocks, source_pdf_path)

        # Recover empty OCR text using the same source PDF
        backfill_missing_text_from_pdf(all_raw_blocks, source_pdf_path)

    from paperforge.worker import ocr_blocks as _ocr_blocks

    _ocr_blocks.write_raw_blocks_jsonl(artifacts.blocks_raw, all_raw_blocks)
    normalize_mode = "seed_only" if _ocr_pipeline_v3_enabled() else "legacy"
    structured, doc_structure = build_structured_blocks(
        all_raw_blocks,
        source_metadata=source_meta,
        structure_output_dir=artifacts.blocks_structured.parent,
        normalize_mode=normalize_mode,
    )
    if normalize_mode == "seed_only":
        from paperforge.worker.ocr_pre_match_normalize import pre_match_normalize

        structured, doc_structure = pre_match_normalize(
            structured,
            source_frontmatter_anchors=getattr(doc_structure, "source_frontmatter_anchors", None),
            document_structure=doc_structure,
        )
    _ocr_blocks.write_structured_blocks_jsonl(artifacts.blocks_structured, structured)
    # Write role-level span profiles
    from paperforge.worker.ocr_profiles import write_role_span_profiles

    write_role_span_profiles(structured, artifacts.blocks_structured.parent)

    # --- Phase 2: metadata resolution ---
    metadata_dir = ocr_root / "metadata"
    metadata_dir.mkdir(parents=True, exist_ok=True)
    frontmatter_candidates = extract_frontmatter_candidates(artifacts.blocks_structured)
    resolved = resolve_metadata(
        source_meta,
        frontmatter_candidates,
        page_blocks=all_raw_blocks,
        structured_blocks=structured,
    )
    write_resolved_metadata(metadata_dir / "resolved_metadata.json", resolved)

    from paperforge.worker.ocr_arbiter import create_ocr_arbiter
    from paperforge.worker.ocr_object_stage import commit_object_roles, run_association_stage

    # Figure matching uses PDF text lines as evidence; rebuild computes them in
    # phase 1, first parse must pass the same evidence or the two paths can
    # disagree on the same page.
    page_pdf_lines_by_page: dict[int, list[dict]] = {}
    if source_pdf_path and source_pdf_path.exists():
        try:
            from paperforge.worker.ocr_pdf_spans import extract_pdf_lines_normalized

            page_pdf_lines_by_page = extract_pdf_lines_normalized(source_pdf_path)
        except Exception:  # missing/corrupt PDF must not fail OCR
            page_pdf_lines_by_page = {}

    arbiter = create_ocr_arbiter(pdf_path=source_pdf_path if (source_pdf_path and source_pdf_path.exists()) else None)
    effective_arbiter_identity = arbiter.runtime_identity()
    try:
        stage = run_association_stage(
            structured,
            page_pdf_lines_by_page=page_pdf_lines_by_page or None,
            arbiter=arbiter,
        )
        figure_inventory, table_inventory = stage.figures, stage.tables
        reader_payload = stage.reader_payload
        reader_figures_dir = ocr_root / "structure"
        reader_figures_dir.mkdir(parents=True, exist_ok=True)
        write_json(reader_figures_dir / "reader_figures.json", reader_payload)

        # --- Phase 2: object writeback (after post-match commits roles) ---
        if _ocr_pipeline_v3_enabled():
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
    write_figure_inventory(
        artifacts.blocks_structured.parent / "figure_inventory.json",
        figure_inventory,
    )
    write_table_inventory(
        artifacts.blocks_structured.parent / "table_inventory.json",
        table_inventory,
    )

    # Re-persist structured blocks with writeback roles (table_html, figure_asset)
    # ponytail: writes entire list again; if throughput matters, write only changed blocks
    _ocr_blocks.write_structured_blocks_jsonl(artifacts.blocks_structured, structured)

    # --- Phase 2: object artifacts ---
    from paperforge.worker.ocr_objects import (
        _finalize_cross_page_delivery,
        extract_and_write_objects,
    )

    ocr_asset_root = ocr_root / "assets"
    ocr_render_root = ocr_root / "render"

    page_dimensions_by_page: dict[int, tuple[int, int]] = {}
    for block in structured:
        page = int(block.get("page", 0) or 0)
        width = int(block.get("page_width", 0) or 0)
        height = int(block.get("page_height", 0) or 0)
        if page and width and height and page not in page_dimensions_by_page:
            page_dimensions_by_page[page] = (width, height)

    # Lazy persisted provider fallback for the object seam: the old eager
    # path downloaded a provider page image for every page when the PDF
    # could not render; now only pages an object crop actually needs are
    # fetched, and the file persists in pages/ for offline rebuild.
    provider_image_lock = Lock()

    def _provider_page_image(page_num: int) -> Path | None:
        if not (url := provider_image_by_page.get(page_num)):
            return None
        # Two crop tasks may request the same fallback concurrently.
        with provider_image_lock:
            return ensure_page_image_cached(url, page_cache_dir / f"page_{page_num:03d}.jpg")

    extract_and_write_objects(
        pdf_path=source_pdf_path,
        figure_inventory=figure_inventory,
        table_inventory=table_inventory,
        asset_root=ocr_asset_root,
        render_root=ocr_render_root,
        page_dimensions_by_page=page_dimensions_by_page,
        structured_blocks=structured,
        # Whole-page disk files off by default: the in-memory
        # PageRenderContext inside extract_and_write_objects renders on
        # demand; disk fallback persists only pages actually cropped.
        use_disk_page_cache=_keep_page_images(),
        page_image_provider=_provider_page_image,
    )

    if any(
        reservation.get("delivery_status") == "FAILED"
        for reservation in figure_inventory.get("association_reservations", [])
    ):
        from paperforge.worker.ocr_figure_reader import synthesize_reader_figures

        reader_payload = synthesize_reader_figures(figure_inventory, structured_blocks=structured)
        write_json(reader_figures_dir / "reader_figures.json", reader_payload)

    # --- Phase 3: structured renderer ---
    from paperforge.worker.ocr_render import render_fulltext_markdown, write_render_outputs, RenderOutput

    rendered = render_fulltext_markdown(
        structured_blocks=structured,
        resolved_metadata=resolved,
        figure_inventory=figure_inventory,
        table_inventory=table_inventory,
        page_count=page_num,
        document_structure=doc_structure,
        reader_payload=reader_payload,
        return_events=True,
    )

    if _finalize_cross_page_delivery(
        figure_inventory,
        asset_root=ocr_asset_root,
        render_root=ocr_render_root,
        fulltext_markdown=rendered.markdown,
    ):
        from paperforge.worker.ocr_figure_reader import synthesize_reader_figures

        reader_payload = synthesize_reader_figures(figure_inventory, structured_blocks=structured)
        write_json(reader_figures_dir / "reader_figures.json", reader_payload)
        rendered = render_fulltext_markdown(
            structured_blocks=structured,
            resolved_metadata=resolved,
            figure_inventory=figure_inventory,
            table_inventory=table_inventory,
            page_count=page_num,
            document_structure=doc_structure,
            reader_payload=reader_payload,
            return_events=True,
        )
    write_figure_inventory(
        artifacts.blocks_structured.parent / "figure_inventory.json",
        figure_inventory,
    )
    

    # --- health report ---
    from paperforge.worker.ocr_health import (
        build_ocr_health,
        build_ocr_raw_integrity_health,
        write_ocr_health,
    )

    ocr_raw_integrity = build_ocr_raw_integrity_health(all_raw_blocks)
    health_report = build_ocr_health(
        page_count=page_num,
        raw_blocks_count=len(all_raw_blocks),
        structured_blocks=structured,
        figure_inventory=figure_inventory,
        table_inventory=table_inventory,
        doc_structure=doc_structure,
        reader_payload=reader_payload,
        rendered_markdown=rendered.markdown,
    )
    health_report["ocr_raw_integrity"] = ocr_raw_integrity
    write_ocr_health(ocr_root / "health", health_report)
    meta["ocr_health_overall"] = health_report["overall"]

    # Persist decision log
    from paperforge.worker.ocr_decisions import collect_decisions, write_decision_log

    write_decision_log(ocr_root / "health" / "decision_log.jsonl", collect_decisions(structured))
    # --- Phase 4: render output ---
    meta = write_render_outputs(
        render_root=ocr_root / "render",
        user_fulltext=ocr_root / "fulltext.md",
        markdown=rendered.markdown,
        heading_events=rendered.heading_events,
        emitted_block_events=rendered.emitted_block_events,
        meta=meta,
        rebuild_increment=False,
    )

    # --- Phase 5: role-based OCR index ---
    from paperforge.worker.ocr_index import build_role_indexes, write_role_index

    role_indexes = build_role_indexes(
        structured_blocks=structured,
        resolved_metadata=resolved,
    )
    write_role_index(ocr_root / "index", role_indexes)
    # --- Phase 6: structure tree ---
    from paperforge.retrieval.structure_tree import build_structure_tree, write_structure_tree

    structure_tree = build_structure_tree(
        heading_events=rendered.heading_events,
        emitted_block_events=rendered.emitted_block_events,
        structured_blocks=structured,
    )
    write_structure_tree(ocr_root / "index", structure_tree)

    # Update meta.json with version payloads
    ocr_model = meta.get("ocr_model", meta.get("ocr_provider", "PaddleOCR"))
    raw_blocks_hash = ""
    try:
        import hashlib as _hashlib

        _raw_path = ocr_root / "canonical" / "blocks.raw.jsonl"
        if _raw_path.exists():
            _h = _hashlib.sha256()
            with _raw_path.open("rb") as _rf:
                while _chunk := _rf.read(65536):
                    _h.update(_chunk)
            raw_blocks_hash = "sha256:" + _h.hexdigest()
    except OSError:
        pass
    version_payload = build_version_payload(
        pdf_fingerprint=pdf_fingerprint,
        result_json_hash=result_hash,
        ocr_model=ocr_model,
        raw_blocks_hash=raw_blocks_hash,
        arbiter_identity=effective_arbiter_identity,
    )
    meta["raw_version"] = version_payload["raw_version"]
    meta["derived_version"] = version_payload["derived_version"]
    meta["ocr_pipeline_version"] = version_payload["ocr_pipeline_version"]

    from paperforge.worker.ocr_versions import classify_version_state, expected_derived_payload, expected_raw_payload

    state = classify_version_state(
        meta=meta,
        expected_raw=expected_raw_payload(ocr_model=meta.get("raw_version", {}).get("ocr_model", "unknown")),
        expected_derived=expected_derived_payload(),
    )
    meta["raw_upgradable"] = state["raw_upgradable"]
    meta["derived_stale"] = state["derived_stale"]
    meta["version_state_updated_at"] = __import__("datetime").datetime.now().isoformat()
    try:
        meta["legacy_images_path"] = str(images_dir.relative_to(vault)).replace("\\", "/")
    except ValueError:
        meta["legacy_images_path"] = str(images_dir)
    meta["path_map"] = {"structured_truth": "assets/", "legacy_compat": "images/"}
    write_json(meta_path, meta)

    fulltext_path = ocr_root / "fulltext.md"
    markdown_dir = ocr_root / "markdown"
    if markdown_dir.exists():
        shutil.rmtree(markdown_dir)
    markdown_path = str(fulltext_path.relative_to(paths["vault"])).replace("\\", "/") if page_num else ""
    json_path = str((json_dir / "result.json").relative_to(paths["vault"])).replace("\\", "/")
    fulltext_md_path = str(fulltext_path.resolve())

    # Materialize per-paper cropped figures/tables into Obsidian workspace assets/.
    # pages/ + images/ history is preserved (no destructive cleanup): fallback
    # page files keep offline rebuild working, and figure_reconciliation reads
    # images/blocks legacy crops.
    try:
        from paperforge.lineage import workspace_dir_for_key
        from paperforge.worker.asset_index import sync_workspace_visual_assets

        ws_dir = workspace_dir_for_key(vault, key)
        if ws_dir is not None and ws_dir.exists():
            sync_workspace_visual_assets(ocr_root, ws_dir, key)
    except Exception:
        pass

    # Emit reconstruct-compatible derived/resolved_document.json for legacy/native_pdf bundles.
    try:
        _emit_reconstruct_resolved_document(ocr_root, key, meta)
    except Exception:
        pass

    # #126: verified success — publish the canonical hash, then clear the
    # publication marker (commit point). Missing artifacts leave the marker.
    if publish_ocr_result_hash(ocr_root) is not None:
        clear_result_hash_pending(ocr_root)
    return (page_num, markdown_path, json_path, fulltext_md_path, meta)


def _workspace_fulltext_candidates(lit_root: Path, zotero_key: str) -> list[Path]:
    if not lit_root.exists():
        return []
    matches: list[Path] = []
    for candidate in lit_root.rglob(f"{zotero_key} - *"):
        if candidate.is_dir():
            fulltext_path = candidate / "fulltext.md"
            if fulltext_path.exists():
                matches.append(fulltext_path)
    return matches


def _rewrite_note_fields(text: str, **fields: object) -> str:
    updated = text
    for field, value in fields.items():
        updated = _sync.update_frontmatter_field(updated, field, value)
    return updated


def _find_notes_by_key(lit_root: Path | None) -> dict[str, Path]:
    """Scan literature directory and build {zotero_key: note_path} map."""
    notes: dict[str, Path] = {}
    if not lit_root or not lit_root.exists():
        return notes
    for note_file in safe_rglob(lit_root, suffix=".md", skip_dirs=LITERATURE_SKIP_DIRS):
        if note_file.name in ("fulltext.md", "deep-reading.md", "discussion.md"):
            continue
        try:
            text = note_file.read_text(encoding="utf-8")
        except Exception:
            continue
        key_match = re.search(r"^zotero_key:\s*(.+)$", text, re.MULTILINE)
        if not key_match:
            continue
        zkey = key_match.group(1).strip().strip('"').strip("'")
        if not zkey or not re.match(r"^[A-Za-z0-9]{8}$", zkey):
            continue
        existing = notes.get(zkey)
        if existing is None or note_file.name == f"{zkey}.md":
            notes[zkey] = note_file
    return notes


def recover_redo_orphans(vault: Path) -> int:
    """#99-B: recover papers interrupted mid-redo from their transaction
    snapshots.

    `_redo_one_paper_transaction` snapshots the paper's ocr dir to a
    `paperforge-redo-<key>-*` tempdir BEFORE deleting it. A crash between
    mutate and commit leaves the live ocr dir deleted (or half-written with
    `ocr_status=pending`) and the previous output only in the snapshot.
    This scan restores such papers; snapshots left behind by completed
    transactions are cleaned up.

    Returns the number of papers restored.
    """
    import tempfile as _tempfile

    from paperforge.worker._utils import pipeline_paths
    from paperforge.worker.ocr_artifacts import artifact_paths_for_root

    ocr_root = pipeline_paths(vault)["ocr"]
    tmp = Path(_tempfile.gettempdir())
    restored = 0
    cleaned = 0
    for snap in sorted(tmp.glob("paperforge-redo-*-*")):
        if not snap.is_dir():
            continue
        # name: paperforge-redo-{key}-{random-suffix}
        rest = snap.name[len("paperforge-redo-"):]
        key = rest.rsplit("-", 1)[0]
        artifacts = artifact_paths_for_root(ocr_root, key)
        ocr_dir = artifacts.paper_root
        snap_ocr = snap / "ocr"
        if not snap_ocr.exists():
            continue
        meta = read_json(artifacts.meta_json) if artifacts.meta_json.exists() else {}
        status = str(meta.get("ocr_status", "") or "").strip().lower()
        interrupted = (not ocr_dir.exists()) or status == "pending"
        if interrupted:
            if ocr_dir.exists():
                shutil.rmtree(ocr_dir)
            shutil.copytree(str(snap_ocr), str(ocr_dir), symlinks=True)
            restored += 1
            logger.warning(
                "Redo orphan recovered for %s from %s (status=%s)",
                key, snap, status or "missing",
            )
        try:
            shutil.rmtree(snap)
        except OSError as exc:
            logger.warning("ocr: failed to remove snapshot %s: %s", snap, exc)
        cleaned += 1
    if restored or cleaned:
        logger.info("Redo orphans: %d restored, %d cleaned", restored, cleaned)
    return restored


def _redo_one_paper_transaction(
    vault: Path,
    key: str,
    note_file: Path,
    *,
    ocr_root: Path | None,
    lit_root: Path | None,
    paths: dict,
    verbose: bool = False,
    stop_check: Callable[[], bool] | None = None,
) -> str:
    """Run one paper's redo as a transaction. Returns "success" or "failed".

    Snapshot (note text, ocr_dir, workspace fulltexts) -> mutate (delete,
    note=pending, run OCR) -> validate (meta done) -> commit (note done,
    index refresh, drop snapshot) or rollback (restore OCR dir, workspace
    fulltexts, note and index). Any exception mid-cycle rolls back too, so
    a crash can never leave a paper with deleted output and no OCR result
    (issue #123).
    """
    import tempfile as _tempfile

    try:
        original_text = note_file.read_text(encoding="utf-8")
        # Byte-exact rollback snapshot: read_text/write_text_atomic would
        # translate CRLF<->LF on the restore path and rewrite the user's
        # handwritten note bytes even though the redo failed.
        original_bytes = note_file.read_bytes()
    except Exception:
        logger.warning("Redo: cannot read note for %s, counting as failed", key)
        return "failed"

    # -- Guard: nopdf papers must not be touched --
    meta_path = ocr_root / key / "meta.json" if ocr_root else None
    _existing_meta = read_json(meta_path) if meta_path and meta_path.exists() else {}
    if str(_existing_meta.get("ocr_status", "") or "").strip().lower() == "nopdf":
        logger.warning("Redo: %s is nopdf - cannot redo (missing PDF), skipping", key)
        return "failed"

    # Explicit redo is the only re-upload path for blocked/source-changed
    # papers, but it still may not run against an unverifiable source or a
    # full disk.  Check BEFORE snapshot/delete so a failure leaves the
    # existing artifacts untouched.
    try:
        _check_upload_preconditions(vault, key, ocr_root or vault)
    except OCRSourceIssueError as _exc:
        logger.warning("Redo: %s blocked by source_issue=%s", key, _exc.issue)
        return "failed"
    except OSError as _exc:
        logger.warning("Redo: %s blocked by storage: %s", key, _exc)
        return "failed"

    # Active/unconfirmed remote evidence must settle by re-poll first:
    # deleting it here would orphan a live job and double-charge on redo.
    # Rust-equivalent states: submission_state submitting/unconfirmed/
    # submitted and status queued/running (incl. download_pending =
    # queued+result stage) forbid new uploads even when the id is missing;
    # pending/done carrying a job id, or result/download/postprocess
    # failures with a job, may only recover by re-polling that job.
    _existing_status = str(_existing_meta.get("ocr_status", "") or "").strip().lower()
    _existing_stage = str(_existing_meta.get("error_stage", "") or "").strip().lower()
    _existing_sub = str(_existing_meta.get("submission_state", "") or "").strip().lower()
    _existing_job = str(_existing_meta.get("ocr_job_id", "") or "")
    _done_incomplete_with_job = False
    if _existing_job and _existing_status in ("done", "done_degraded"):
        try:
            _done_incomplete_with_job = validate_ocr_meta(paths, _existing_meta)[0] == "done_incomplete"
        except Exception:  # noqa: BLE001
            _done_incomplete_with_job = False
    if (
        _existing_sub in ("submitting", "unconfirmed")
        or (_existing_sub == "submitted" and _existing_status not in ("done", "done_degraded", "failed", "fatal_error", "error"))
        or _existing_status in ("queued", "running")
        or (_existing_job and _existing_status == "pending")
        or (_existing_job and _existing_stage in ("result", "download", "postprocess"))
        or _done_incomplete_with_job
    ):
        logger.warning(
            "Redo: %s has an active/recoverable remote job "
            "(status=%s stage=%s submission=%s job=%s) - re-poll first",
            key, _existing_status, _existing_stage, _existing_sub, bool(_existing_job),
        )
        return "failed"

    ocr_dir = ocr_root / key if ocr_root else None

    # ---- 1. Snapshot ----
    snap_dir: Path | None = None
    if ocr_dir and ocr_dir.exists():
        snap_dir = Path(_tempfile.mkdtemp(prefix=f"paperforge-redo-{key}-"))
        shutil.copytree(str(ocr_dir), str(snap_dir / "ocr"), symlinks=True)
    wf_snap: list[tuple[Path, bytes]] = []
    for wf in _workspace_fulltext_candidates(lit_root, key):
        try:
            wf_snap.append((wf, wf.read_bytes()))
        except Exception:
            logger.warning("Redo: cannot snapshot workspace fulltext %s", wf)

    def _rollback() -> None:
        # Capture new remote evidence BEFORE restoring the snapshot: a job
        # submitted (or an unconfirmed submission) during the failed redo
        # must survive rollback so the next run re-polls it, never re-uploads.
        _new_meta: dict = {}
        try:
            if meta_path and meta_path.exists():
                _new_meta = read_json(meta_path)
        except Exception:  # noqa: BLE001
            _new_meta = {}
        if ocr_dir and ocr_dir.exists():
            shutil.rmtree(ocr_dir)
        if snap_dir is not None:
            _src = snap_dir / "ocr"
            if _src.exists():
                # copytree requires the destination to NOT exist; the
                # partial new output was already removed above.
                shutil.copytree(str(_src), str(ocr_dir), symlinks=True)
        for wf, content in wf_snap:
            try:
                wf.parent.mkdir(parents=True, exist_ok=True)
                wf.write_bytes(content)
            except Exception:
                logger.warning("Redo: cannot restore workspace fulltext %s", wf)
        try:
            write_bytes_atomic(note_file, original_bytes)
        except Exception:
            logger.warning("Redo: cannot restore note for %s", key)
        try:
            refresh_index_entry(vault, key)
        except Exception:
            logger.warning("Redo: cannot refresh index for %s after rollback", key)
        # Merge new remote evidence into the restored meta (or re-create a
        # minimal meta when there was no prior ocr dir to snapshot).
        try:
            if _new_meta and meta_path is not None:
                if not meta_path.exists():
                    write_json(meta_path, _new_meta)
                else:
                    _restored = read_json(meta_path)
                    _old_job = str(_restored.get("ocr_job_id", "") or "")
                    _new_job = str(_new_meta.get("ocr_job_id", "") or "")
                    _new_sub = str(_new_meta.get("submission_state", "") or "")
                    _jobs_changed = (_new_meta.get("provider_jobs") or []) != (
                        _restored.get("provider_jobs") or []
                    )
                    if _new_sub == "submitting" or (_new_job and _new_job != _old_job) or _jobs_changed:
                        for _f in (
                            "submission_state", "ocr_job_id", "provider_jobs",
                            "job_attempt", "ocr_started_at",
                            "submission_pdf_fingerprint", "provider_batch_id",
                            "source_page_count",
                        ):
                            if _f in _new_meta:
                                _restored[_f] = _new_meta[_f]
                        if _new_sub == "submitting":
                            _restored.pop("ocr_job_id", None) if not _new_job else None
                            _restored["ocr_status"] = "pending"
                            _restored["error_stage"] = "upload"
                            _restored["error"] = (
                                _new_meta.get("error")
                                or "Submission unconfirmed; do not submit again until the provider is checked."
                            )
                        elif _new_job and _new_job != _old_job:
                            _restored["ocr_status"] = _new_meta.get("ocr_status") or "queued"
                            _restored["error_stage"] = _new_meta.get("error_stage", "")
                            _restored["error"] = _new_meta.get("error", "")
                            _restored["last_error"] = _new_meta.get("last_error")
                        write_json(meta_path, _restored)
        except Exception:
            logger.warning("Redo: cannot preserve new remote evidence for %s after rollback", key)
        _sync_ocr_catalog_best_effort(vault, [key])

    def _drop_snapshot() -> None:
        if snap_dir is not None and snap_dir.exists():
            try:
                shutil.rmtree(snap_dir)
            except OSError as exc:
                logger.warning("ocr: failed to drop snapshot %s: %s", snap_dir, exc)

    # ---- 2. Mutate ----
    try:
        for wf, _content in wf_snap:
            wf.unlink(missing_ok=True)
        if ocr_dir and ocr_dir.exists():
            shutil.rmtree(ocr_dir)

        from paperforge.core.io import write_text_atomic as _write_note_atomic

        pending_text = _rewrite_note_fields(
            original_text,
            do_ocr=True, ocr_status="pending", fulltext_md_path="", ocr_redo=True,
        )
        _write_note_atomic(note_file, pending_text)

        _paper_exit = run_ocr(
            vault, verbose=verbose, no_progress=True, selected_keys={key}, stop_check=stop_check
        )

        # ---- 3. Validate ----
        meta = read_json(meta_path) if meta_path and meta_path.exists() else {}
        status, _error = validate_ocr_meta(paths, meta) if meta else ("pending", "")
        ocr_ok = (status == "done") and (_paper_exit == 0)
    except Exception:
        logger.exception("Redo: transaction error for %s - rolling back", key)
        _rollback()
        _drop_snapshot()
        return "failed"

    # ---- 4. Commit or rollback ----
    if ocr_ok:
        from paperforge.core.io import write_text_atomic as _write_note_atomic

        current_text = note_file.read_text(encoding="utf-8")
        current_text = _rewrite_note_fields(current_text, ocr_status="done", ocr_redo=False)
        _write_note_atomic(note_file, current_text)
        refresh_index_entry(vault, key)
        _drop_snapshot()
        return "success"

    _rollback()
    _drop_snapshot()
    return "failed"


def redo_papers_for_keys(
    vault: Path,
    keys: list[str],
    *,
    verbose: bool = False,
    progress_callback: Callable[[str], None] | None = None,
    stop_check: Callable[[], bool] | None = None,
) -> dict:
    """Redo specific papers as independent per-paper transactions.

    Each paper is processed by _redo_one_paper_transaction: snapshot ->
    mutate -> validate -> commit/rollback. A failure (bad exit code,
    missing meta, or an exception anywhere in the cycle) restores the OCR
    directory, workspace fulltexts and the note, then the next paper
    proceeds. stop_check is honored at paper boundaries; the in-flight
    paper commits or rolls back before the loop continues (paper-boundary
    cooperative stop, issue #123).

    progress_callback fires only after commit/rollback for that paper.
    """
    from paperforge.worker._utils import pipeline_paths

    paths = pipeline_paths(vault)
    ocr_root = paths.get("ocr")
    lit_root = paths.get("literature")

    notes_by_key = _find_notes_by_key(lit_root)

    success_keys: list[str] = []
    failed_keys: list[str] = []
    pending_keys: list[str] = []
    _ocr_exit_code = 0

    for _idx, key in enumerate(keys):
        if stop_check is not None and stop_check():
            pending_keys = list(keys[_idx:])
            break

        note_file = notes_by_key.get(key)
        if note_file is None:
            logger.warning("Redo: note not found for %s, counting as failed", key)
            failed_keys.append(key)
            _ocr_exit_code = 1
            if progress_callback is not None:
                progress_callback(key)
            continue

        outcome = _redo_one_paper_transaction(
            vault, key, note_file,
            ocr_root=ocr_root, lit_root=lit_root, paths=paths,
            verbose=verbose,
            stop_check=stop_check,
        )
        if outcome == "success":
            success_keys.append(key)
        else:
            failed_keys.append(key)
            _ocr_exit_code = _ocr_exit_code or 1

        # Callback only after commit/rollback completed.
        if progress_callback is not None:
            progress_callback(key)
        if stop_check is not None and stop_check():
            pending_keys = list(keys[_idx + 1:])
            break

    return {
        "success_keys": success_keys,
        "failed_keys": failed_keys,
        "pending_keys": pending_keys,
        "stopped": bool(pending_keys),
        "exit_code": 130 if pending_keys else _ocr_exit_code,
    }


def discover_redo_keys(vault: Path, *, verbose: bool = False) -> list[tuple[str, Path, str]]:
    """Scan for papers with ocr_redo: true. Pure discovery - no file changes.

    Returns sorted [(key, note_file, note_text)] deduplicated by key.
    """
    from paperforge.adapters.obsidian_frontmatter import extract_preserved_ocr_redo

    from paperforge.worker._utils import pipeline_paths

    paths = pipeline_paths(vault)
    lit_root = paths.get("literature")
    if not lit_root or not lit_root.exists():
        return []

    redo_entry_map: dict[str, tuple[Path, str]] = {}
    for note_file in safe_rglob(lit_root, suffix=".md", skip_dirs=LITERATURE_SKIP_DIRS):
        if note_file.name in ("fulltext.md", "deep-reading.md", "discussion.md"):
            continue
        try:
            text = note_file.read_text(encoding="utf-8")
        except Exception:
            continue
        if not extract_preserved_ocr_redo(text):
            continue
        key_match = re.search(r"^zotero_key:\s*(.+)$", text, re.MULTILINE)
        if not key_match:
            continue
        zotero_key = key_match.group(1).strip().strip('"').strip("'")
        if not zotero_key or not re.match(r"^[A-Za-z0-9]{8}$", zotero_key):
            if verbose:
                logger.warning("Skipping invalid zotero_key: %s", zotero_key)
            continue
        existing = redo_entry_map.get(zotero_key)
        if existing is None or note_file.name == f"{zotero_key}.md":
            redo_entry_map[zotero_key] = (note_file, text)

    return [(key, note_file, text) for key, (note_file, text) in sorted(redo_entry_map.items())]


def ocr_redo_papers(vault: Path, dry_run: bool = False, verbose: bool = False, no_progress: bool = False) -> int:
    """Scan for papers with ocr_redo: true, reset and immediately rerun OCR.

    Spec 2.6: paperforge ocr redo [--dry-run]

    Unified executor (issue #123): discovery is read-only; the destructive
    delete + OCR cycle runs through redo_papers_for_keys, whose per-paper
    transactions snapshot and restore OCR dir, workspace fulltexts and the
    note on any failure. no_progress is accepted for CLI compatibility but
    redo transactions already run OCR with progress suppressed (same as the
    keyed path).
    """
    from paperforge.worker._utils import pipeline_paths

    paths = pipeline_paths(vault)
    lit_root = paths.get("literature")

    if not lit_root or not lit_root.exists():
        if verbose:
            logger.info("No literature directory found, nothing to redo")
        return 0

    entries = discover_redo_keys(vault, verbose=verbose)
    if not entries:
        print("No papers with ocr_redo: true found", flush=True)
        return 0

    print(f"Found {len(entries)} paper(s) with ocr_redo: true:", flush=True)
    for zotero_key, note_file, _text in entries:
        print(f"  {zotero_key}  ({note_file.parent.name})", flush=True)

    if dry_run:
        print("\nDry-run mode: no changes made. Run without --dry-run to rerun OCR.", flush=True)
        return 0

    keys = [k for k, _n, _t in entries]
    result = redo_papers_for_keys(vault, keys, verbose=verbose)

    if result["success_keys"]:
        print(f"Redo OCR done={len(result['success_keys'])}: {', '.join(result['success_keys'])}", flush=True)
    if result["failed_keys"]:
        print(f"Redo OCR pending/failed={len(result['failed_keys'])}: {', '.join(result['failed_keys'])}", flush=True)
    return result["exit_code"]


def run_ocr(
    vault: Path,
    verbose: bool = False,
    no_progress: bool = False,
    selected_keys: set[str] | None = None,
    stop_check: Callable[[], bool] | None = None,
    progress_callback: Callable[[str], None] | None = None,
    phase_callback: Callable[[str, str], None] | None = None,
    result_sink: dict | None = None,
    batch_id: str | None = None,
    allow_unselected_all: bool = True,
    ocr_provider: str | None = None,
) -> int:
    """#174 RC: cooperative stop at paper boundaries + per-paper progress —
    the #137 NDJSON stream (ocr.run) needs both.  Returns 130 when stopped.

    P0-3 (owner review): ``result_sink`` (optional dict) receives per-key
    settlement — {"per_key": {key: final_status}, "pending_keys": [...],
    "failed_keys": [...]} — so the action layer can report a successful
    subset even when the batch overall ends pending/failed.

    G1 (Control Plane Closure): ``batch_id`` re-attaches an EXISTING
    logical execution (ocr resume --batch) — jobs submitted by this run
    join that batch instead of creating a new one."""
    _held_controller_locks: list[Path] = []
    _http_session = requests.Session()
    try:
        return _run_ocr_impl(
            vault,
            verbose=verbose,
            no_progress=no_progress,
            selected_keys=selected_keys,
            stop_check=stop_check,
            progress_callback=progress_callback,
            phase_callback=phase_callback,
            result_sink=result_sink,
            batch_id=batch_id,
            allow_unselected_all=allow_unselected_all,
            ocr_provider=ocr_provider,
            _held_controller_locks=_held_controller_locks,
            _http_session=_http_session,
        )
    finally:
        _http_session.close()
        for _lock_path in _held_controller_locks:
            try:
                _lock_path.unlink(missing_ok=True)
            except OSError:
                pass


def _run_ocr_impl(
    vault: Path,
    verbose: bool = False,
    no_progress: bool = False,
    selected_keys: set[str] | None = None,
    stop_check: Callable[[], bool] | None = None,
    progress_callback: Callable[[str], None] | None = None,
    phase_callback: Callable[[str, str], None] | None = None,
    result_sink: dict | None = None,
    batch_id: str | None = None,
    allow_unselected_all: bool = True,
    ocr_provider: str | None = None,
    _held_controller_locks: list[Path] | None = None,
    _http_session: requests.Session | None = None,
) -> int:
    _stopped = False
    from paperforge.pdf_resolver import resolve_pdf_path

    paths = pipeline_paths(vault)
    export_rows = [
        item
        for export_path in sorted(paths["exports"].glob("*.json"))
        for item in load_export_rows(export_path)
    ]
    if selected_keys is not None:
        from paperforge.core.keys import normalize_paper_keys

        selected_keys = set(normalize_paper_keys(selected_keys))
        unknown = sorted(selected_keys - {item["key"] for item in export_rows})
        if not selected_keys or unknown:
            message = f"unknown paper keys: {unknown}" if unknown else "explicit OCR scope is empty"
            print(f"Error: {message}; no papers processed", file=sys.stderr)
            return 2
    control_actions = load_control_actions(paths)
    target_keys = set(selected_keys) if selected_keys is not None else {
        key for key, action in control_actions.items() if action.get("do_ocr", False)
    }
    if selected_keys is None and not target_keys and not allow_unselected_all:
        _diag("OCR skipped: 0 papers marked do_ocr: true and allow_unselected_all=False.", flush=True)
        return 0
    process_all = selected_keys is None and not target_keys
    cleanup_blocked_ocr_dirs(paths, None if process_all else target_keys)

    # Zombie reset: reset stale processing jobs to pending
    zombie_timeout = int(os.environ.get("PAPERFORGE_ZOMBIE_TIMEOUT_MINUTES", "30"))
    ocr_root = paths.get("ocr")
    if ocr_root and ocr_root.exists():
        for meta_dir in ocr_root.iterdir():
            if not process_all and meta_dir.name not in target_keys:
                continue
            meta_path = meta_dir / "meta.json"
            if not meta_path.exists():
                continue
            try:
                meta = read_json(meta_path)
            except Exception:
                continue
            zkey = meta.get("zotero_key", meta_dir.name)
            zstatus = str(meta.get("ocr_status", "") or "").strip().lower()
            if zstatus in {"queued", "running"} and not meta.get("ocr_job_id"):
                zstarted = meta.get("ocr_started_at", "")
                if zstarted:
                    try:
                        started_dt = datetime.fromisoformat(zstarted)
                        if (datetime.now(timezone.utc) - started_dt).total_seconds() > zombie_timeout * 60:
                            meta["ocr_status"] = "pending"
                            meta["retry_count"] = int(meta.get("retry_count", 0)) + 1
                            write_json(meta_path, meta)
                            logger.warning(
                                "Zombie reset %s: was %s, started at %s, reset to pending", zkey, zstatus, zstarted
                            )
                    except Exception:
                        pass


    target_rows = []
    skipped_no_pdf: list[str] = []
    # P1-3: the CANONICAL library (formal-library → asset_index) is the
    # authority for the main PDF locator — BBT exports may lag an
    # attachment replacement, and uploads must target the CURRENT PDF, not
    # the stale export locator.
    try:
        from paperforge.worker.asset_index import read_index as _read_index

        _env = _read_index(vault)
        _idx_items = {
            i.get("zotero_key"): i
            for i in (_env.get("items") if isinstance(_env, dict) else (_env or []))
            if i.get("zotero_key")
        }
    except Exception:  # noqa: BLE001 — fall back to export locators
        _idx_items = {}
    for item in export_rows:
        if not process_all and item["key"] not in target_keys:
            continue
        canonical_row = _idx_items.get(item["key"], {})
        pdf_path = str(canonical_row.get("pdf_path", "") or "")
        if not pdf_path:
            pdf_attachments = [a for a in item.get("attachments", []) if a.get("contentType") == "application/pdf"]
            pdf_path = pdf_attachments[0]["path"] if pdf_attachments else ""
        target_rows.append(
            {
                "zotero_key": item["key"],
                "has_pdf": bool(pdf_path),
                "pdf_path": pdf_path,
            }
        )
    for row in target_rows:
        if not row["has_pdf"]:
            skipped_no_pdf.append(row["zotero_key"])
    if skipped_no_pdf:
        # Report skips UP FRONT (owner: 'why does nothing show status?' —
        # no-PDF papers are correctly not queued, but silent skips read as
        # a stall).
        _diag(
            f"OCR: skipped {len(skipped_no_pdf)} papers (no PDF attachment): "
            + ", ".join(skipped_no_pdf[:8])
            + ("..." if len(skipped_no_pdf) > 8 else ""),
            flush=True,
        )
    _reported_progress_keys: set[str] = set()
    # Catalog sync baseline: keys whose meta bytes change this run get an
    # incremental sync_ocr_catalog at every terminal return (incl. stop).
    _catalog_before: dict[str, object] = {}
    for _row in target_rows:
        _k = str(_row.get("zotero_key", "") or "")
        _catalog_before[_k] = _meta_snapshot(paths["ocr"] / _k / "meta.json")
    for row in target_rows:
        key = row["zotero_key"]
        meta = ensure_ocr_meta(vault, row)
        current = str(meta.get("ocr_status", "") or "").strip().lower()
        # P1-3 trigger (owner review): a replaced attachment leaves the OCR
        # stale (provenance_pdf_changed) even though meta says done — the
        # queue would skip it as settled.  Detect it here and re-run against
        # the current canonical PDF automatically, so attachment
        # replacements self-heal through plain `ocr.run` with no manual
        # source_pdf edit.
        if current in ("done", "done_degraded"):
            try:
                from paperforge.lineage import _resolve_canonical_pdf
                from paperforge.materialization.ocr import (
                    PROVENANCE_PDF_CHANGED,
                    provenance_state,
                )

                _canon = _resolve_canonical_pdf(vault, paths["ocr"] / key)
                if provenance_state(paths["ocr"] / key, _canon) == PROVENANCE_PDF_CHANGED:
                    # Source changed: plain runs must NEVER silently reset
                    # and re-upload.  Keep job/artifacts for review; only an
                    # explicit redo (transactional delete + fresh OCR) may
                    # replace them.
                    meta["ocr_status"] = "blocked"
                    meta["error_stage"] = "source"
                    meta["error"] = "Source PDF changed since OCR; explicit redo required"
                    meta["recovery_reason"] = "pdf_replaced_requires_redo"
                    write_json(paths["ocr"] / key / "meta.json", meta)
                    _emit_settlement_progress(
                        progress_callback,
                        _reported_progress_keys,
                        {"zotero_key": key, "queue_status": "blocked"},
                    )
            except Exception:  # noqa: BLE001 — provenance probe is best-effort
                pass
            current = str(meta.get("ocr_status", "") or "").strip().lower()
        if current == "error":
            stage = str(meta.get("error_stage", "") or "")
            if stage == "provider":
                # P0-1: a PROVIDER-terminal failure is a dead job — bounded
                # resubmit counts job_attempt (job lives), NOT transport
                # retries.  Past the cap it fails closed.
                attempt = int(meta.get("job_attempt", 0) or 0) + 1
                meta["job_attempt"] = attempt
                if attempt < MAX_OCR_JOB_ATTEMPTS:
                    meta.pop("submission_state", None)
                    meta["ocr_status"] = "pending"
                    meta["ocr_job_id"] = ""
                    meta["ocr_started_at"] = ""
                    meta["ocr_finished_at"] = ""
                    meta["retry_count"] = 0
                else:
                    meta.pop("submission_state", None)
                    meta["ocr_status"] = "fatal_error"
                    meta["error"] = meta.get("last_error", "Max OCR job attempts exceeded")
            elif meta.get("ocr_job_id"):
                # Result/postprocess/upload failure attached to a live remote
                # job: re-poll THAT job on this run.  Never clear the id and
                # re-upload (would duplicate provider work/quota).
                meta["ocr_status"] = "queued"
            else:
                # No remote job exists (upload never accepted): bounded
                # transport retry, counted across runs (never reset to 0).
                retry_count = int(meta.get("retry_count", 0) or 0) + 1
                meta["retry_count"] = retry_count
                if retry_count > 3:
                    meta["ocr_status"] = "fatal_error"
                    meta["error"] = meta.get("last_error", "Max retries exceeded") or meta.get("error", "")
                else:
                    meta["ocr_status"] = "pending"
                    meta["ocr_started_at"] = ""
                    meta["ocr_finished_at"] = ""
            write_json(paths["ocr"] / key / "meta.json", meta)
        elif current == "retryable_error":
            if meta.get("ocr_job_id") and str(meta.get("error_stage", "") or "") in ("result", "postprocess"):
                # Truncated JSON / postprocess failure on a finished remote
                # job: re-fetch by the original job id, keep quota intact.
                meta["ocr_status"] = "queued"
            else:
                retry_count = int(meta.get("retry_count", 0) or 0) + 1
                meta["retry_count"] = retry_count
                if retry_count > 3:
                    meta["ocr_status"] = "fatal_error"
                    meta["error"] = meta.get("last_error", "Max retries exceeded")
                else:
                    meta["ocr_status"] = "pending"
                    if not meta.get("ocr_job_id"):
                        meta["error"] = meta.get("last_error", "")
            write_json(paths["ocr"] / key / "meta.json", meta)
        elif current == "fatal_error":
            if meta.get("ocr_job_id") and str(meta.get("error_stage", "") or "") in ("result", "postprocess"):
                # Postprocess can fail on a finished remote job; a plain
                # re-run re-pulls the original job instead of staying fatal
                # or re-uploading.  Bounded by per-run poll cycles.
                meta["ocr_status"] = "queued"
                write_json(paths["ocr"] / key / "meta.json", meta)
        elif current == "nopdf":
            if row.get("has_pdf"):
                meta["ocr_status"] = "pending"
                meta["error"] = ""
                meta["retry_count"] = 0
                write_json(paths["ocr"] / key / "meta.json", meta)
        elif current in ("pending", "submitted", "download_pending") and str(meta.get("ocr_job_id", "") or "").strip():
            # Existing remote job must be polled/recovered, never uploaded again.
            meta["ocr_status"] = "queued"
            write_json(paths["ocr"] / key / "meta.json", meta)
        if not row.get("has_pdf"):
            if str(meta.get("ocr_status", "") or "").strip().lower() != "nopdf":
                meta["ocr_status"] = "nopdf"
                meta["error"] = ""
                meta["retry_count"] = 0
                write_json(paths["ocr"] / key / "meta.json", meta)
            _emit_settlement_progress(
                progress_callback,
                _reported_progress_keys,
                {"zotero_key": key, "queue_status": "nopdf"},
            )
            continue
        status, _error = validate_ocr_meta(paths, meta)
        if status == "done_incomplete":
            if _repair_done_incomplete(paths, meta):
                # Only meta fields were lost; complete local artifacts stand.
                pass
            elif meta.get("ocr_job_id"):
                # Re-download/re-postprocess from the ORIGINAL remote job.
                meta["ocr_status"] = "queued"
                meta["error_stage"] = "result"
                meta["error"] = _error
            else:
                # No job to re-pull and artifacts are not locally complete:
                # block for review.  Plain runs never auto-upload on
                # metadata/artifact loss alone (explicit redo only).
                meta["ocr_status"] = "blocked"
                meta["error_stage"] = "result"
                meta["error"] = _error or "OCR artifacts incomplete and no remote job to re-pull"
            write_json(paths["ocr"] / key / "meta.json", meta)
            if str(meta.get("ocr_status", "") or "").strip().lower() in OCR_SETTLED_STATUSES:
                _emit_settlement_progress(
                    progress_callback,
                    _reported_progress_keys,
                    {"zotero_key": key, "queue_status": str(meta.get("ocr_status", "")).strip().lower()},
                )
    ocr_queue = sync_ocr_queue(paths, target_rows)
    # A lost upload response may conceal a job accepted by the provider.
    # Keep the existing write-ahead marker authoritative across fresh runs.
    def _is_unconfirmed_meta(m: dict) -> bool:
        sub = str(m.get("submission_state", "") or "").strip().lower()
        st = str(m.get("ocr_status", "") or "").strip().lower()
        jid = str(m.get("ocr_job_id", "") or "").strip()
        if sub in ("submitting", "unconfirmed") and not jid:
            return True
        if sub == "submitted" and not jid and st not in (
            "done", "done_degraded", "failed", "fatal_error", "error", "blocked", "nopdf",
        ):
            return True
        if st in ("queued", "running", "submitted", "download_pending") and not jid:
            return True
        return False

    unconfirmed_keys = {
        str(row.get("zotero_key", ""))
        for row in ocr_queue
        if _is_unconfirmed_meta(_read_meta_or_empty(paths["ocr"] / str(row.get("zotero_key", "")) / "meta.json"))
    }
    rate_limited_keys: set[str] = set()
    timed_out_keys: set[str] = set()
    result_unavailable_keys: set[str] = set()
    # Keys whose remote job finished but local ingest failed this run:
    # never re-upload in the same run; next plain run re-polls the job.
    no_reupload_keys: set[str] = set()
    logger.debug(
        "OCR queue prepared: target_keys=%d target_rows=%d queue=%d first=%s status=%s",
        len(target_keys),
        len(target_rows),
        len(ocr_queue),
        ocr_queue[0].get("zotero_key") if ocr_queue else None,
        ocr_queue[0].get("queue_status") if ocr_queue else None,
    )
    max_items_raw = os.environ.get("PADDLEOCR_MAX_ITEMS", "").strip()
    max_items = 3
    if max_items_raw:
        try:
            max_items = max(1, int(max_items_raw))
        except ValueError:
            max_items = 3
    effective_provider = resolve_ocr_provider_name(vault, explicit_provider=ocr_provider)
    token = "" if effective_provider == "native_pdf" else _resolve_paddleocr_token(vault)
    job_url, model = resolve_paddleocr_endpoint(vault)
    optional_payload = {"useDocOrientationClassify": False, "useDocUnwarping": False, "useChartRecognition": False}
    changed = 0
    active_submitted: set[str] = set()
    queue_changed = False
    _submitted: set[str] = set()  # keys newly uploaded in this run
    _rate_limit_attempts: dict[str, int] = {}
    try:
        _max_429_retries = max(1, int(os.environ.get("PAPERFORGE_OCR_429_MAX_RETRIES", "3")))
    except ValueError:
        _max_429_retries = 3

    def _http_get(url: str, *, timeout: float | tuple[float, float] = 60, **kwargs):
        if _http_session is not None and requests.get is _REAL_REQUESTS_GET:
            return _http_session.get(url, timeout=timeout, **kwargs)
        return requests.get(url, timeout=timeout, **kwargs)

    def _http_post(url: str, *, timeout: float | tuple[float, float] = 120, **kwargs):
        if _http_session is not None and requests.post is _REAL_REQUESTS_POST:
            return _http_session.post(url, timeout=timeout, **kwargs)
        return requests.post(url, timeout=timeout, **kwargs)

    def _do_poll(job_id: str, token_val: str) -> requests.Response:
        resp = _http_get(f"{job_url}/{job_id}", headers={"Authorization": f"bearer {token_val}"}, timeout=60)
        resp.raise_for_status()
        return resp

    def _mark_ocr_result_unavailable(
        row_obj: dict,
        meta_obj: dict,
        meta_file: Path,
        paper_key: str,
        message: str,
    ) -> None:
        meta_obj["ocr_status"] = "queued"
        meta_obj["error"] = message
        meta_obj["error_stage"] = "result"
        row_obj["queue_status"] = "queued"
        timed_out_keys.add(paper_key)
        result_unavailable_keys.add(paper_key)
        active_submitted.discard(paper_key)
        write_json(meta_file, meta_obj)

    # Real per-paper phase telemetry (observable stages only, no fake
    # percent/ETA); consecutive duplicates suppressed, callback failures
    # never break OCR.
    _last_phase: dict[str, str] = {}

    def _emit_phase(key: str, phase: str) -> None:
        if phase_callback is None or not key or _last_phase.get(key) == phase:
            return
        _last_phase[key] = phase
        try:
            phase_callback(key, phase)
        except Exception:  # noqa: BLE001 — telemetry must not break OCR
            pass

    for queue_row in progress_bar(ocr_queue, desc="Processing OCR", disable=no_progress):
        if stop_check is not None and stop_check():
            _stopped = True
            break
        key = queue_row["zotero_key"]
        meta = ensure_ocr_meta(vault, queue_row)
        status = str(meta.get("ocr_status", "pending") or "pending").strip().lower()
        queue_row["queue_status"] = status
        if status in {"done", "done_degraded"}:
            queue_changed = True
            continue
        if status in {"queued", "running"} and meta.get("ocr_job_id"):
            active_submitted.add(key)
            _emit_phase(key, "remote_running" if status == "running" else "remote_queued")
            if _source_issue_safe(vault, key) == "source_conflict":
                # Strong evidence the source changed/conflicts: never ingest
                # the old job's result under the new source.  Keep the job
                # id for review; explicit redo is the only way forward.
                meta["ocr_status"] = "blocked"
                meta["error_stage"] = "source"
                meta["source_issue"] = "source_conflict"
                meta["error"] = "source_issue: source_conflict"
                queue_row["queue_status"] = "blocked"
                active_submitted.discard(key)
                write_json(paths["ocr"] / key / "meta.json", meta)
                changed += 1
                _emit_settlement_progress(progress_callback, _reported_progress_keys, queue_row)
                continue
            if not token:
                continue
            meta_path_poll = paths["ocr"] / key / "meta.json"
            try:
                response = retry_with_meta(_do_poll, meta_path_poll, meta["ocr_job_id"], token)
            except Exception as e:
                # Poll failure says nothing about the remote job's outcome.
                meta["error"] = "Unable to confirm remote OCR status; the submitted job may still be running."
                meta["last_error"] = type(e).__name__
                meta["error_stage"] = "poll"
                queue_row["queue_status"] = status
                write_json(paths["ocr"] / key / "meta.json", meta)
                timed_out_keys.add(key)
                active_submitted.discard(key)
                changed += 1
                continue
            try:
                payload = response.json()["data"]
                state = payload["state"]
            except (json.JSONDecodeError, KeyError) as e:
                meta["error"] = "Unable to confirm remote OCR status; the submitted job may still be running."
                meta["last_error"] = type(e).__name__
                meta["error_stage"] = "poll"
                queue_row["queue_status"] = status
                timed_out_keys.add(key)
                meta["raw_response"] = response.text[:1000]
                write_json(paths["ocr"] / key / "meta.json", meta)
                json_dir = paths["ocr"] / key / "json"
                json_dir.mkdir(parents=True, exist_ok=True)
                raw_error_dir = paths["ocr"] / key / "raw"
                raw_error_dir.mkdir(parents=True, exist_ok=True)
                write_json(raw_error_dir / "api_error_payload.json", {"raw_response": response.text[:5000]})
                changed += 1
                active_submitted.discard(key)
                continue
            if state in {"pending", "running"}:
                _emit_phase(key, "remote_running" if state == "running" else "remote_queued")
                if _paper_timed_out(meta):
                    meta["ocr_status"] = "running" if state == "running" else "queued"
                    meta["error"] = f"OCR job exceeded per-paper timeout ({_paper_timeout_minutes(meta)} min); remote job may still run"
                    queue_row["queue_status"] = meta["ocr_status"]
                    timed_out_keys.add(key)
                    # A timed-out remote job keeps its identity but no longer
                    # consumes a local upload slot.
                    active_submitted.discard(key)
                else:
                    # Provider "pending" = job submitted, waiting in provider
                    # queue — semantically OUR "queued", never the pre-upload
                    # "pending". Writing the raw provider state here breaks the
                    # poll rhythm (sleep gate skips "pending") and re-uploads
                    # the same papers every cycle (upload gate selects
                    # "pending"), so the batch never advances.
                    meta["ocr_status"] = "running" if state == "running" else "queued"
                    queue_row["queue_status"] = meta["ocr_status"]
                    meta["error"] = ""
            elif state == "done":
                from paperforge.providers.paddleocr import extract_paddleocr_result_url

                try:
                    result_url = extract_paddleocr_result_url(payload)
                    if not result_url:
                        _mark_ocr_result_unavailable(
                            queue_row,
                            meta,
                            paths["ocr"] / key / "meta.json",
                            key,
                            "Remote OCR finished, but its result URL is not yet available; check provider status before retrying.",
                        )
                        continue
                    try:
                        _emit_phase(key, "downloading")
                        result_response = _http_get(result_url, timeout=120)
                        result_response.raise_for_status()
                    except requests.RequestException:
                        _mark_ocr_result_unavailable(
                            queue_row,
                            meta,
                            paths["ocr"] / key / "meta.json",
                            key,
                            "Remote OCR finished, but its result could not be retrieved; check provider status before retrying.",
                        )
                        continue
                    lines = [line.strip() for line in result_response.text.splitlines() if line.strip()]
                    try:
                        parsed_lines = [json.loads(line) for line in lines]
                    except json.JSONDecodeError as exc:
                        # Truncated or malformed HTTP NDJSON body is recoverable; classify as
                        # OCRAPISchemaError (retryable_error, stage='result') preserving ocr_job_id (PF-OCR-009).
                        from paperforge.worker.ocr_errors import OCRAPISchemaError

                        error_state = classify_ocr_error(
                            OCRAPISchemaError(f"Incomplete OCR result payload: {exc}"),
                            stage="result",
                        )
                        apply_ocr_error_state(queue_row, meta, error_state)
                        write_json(paths["ocr"] / key / "meta.json", meta)
                        changed += 1
                        active_submitted.discard(key)
                        no_reupload_keys.add(key)
                        _emit_settlement_progress(progress_callback, _reported_progress_keys, queue_row)
                        continue
                    all_results = [p["result"] for p in parsed_lines]
                    _emit_phase(key, "postprocessing")
                    page_num, markdown_path, json_path, fulltext_md_path, meta = postprocess_ocr_result(
                        vault, key, all_results, meta=meta
                    )
                    if not _postprocess_output_ok(paths, key, page_num):
                        error_state = classify_ocr_error(
                            OCRAPISchemaError("OCR postprocess output invalid or incomplete"),
                            stage="result",
                        )
                        apply_ocr_error_state(queue_row, meta, error_state)
                        write_json(paths["ocr"] / key / "meta.json", meta)
                        changed += 1
                        active_submitted.discard(key)
                        no_reupload_keys.add(key)
                        _emit_settlement_progress(progress_callback, _reported_progress_keys, queue_row)
                        continue
                except (KeyboardInterrupt, SystemExit):
                    raise
                except (OCRPDFResolveError, OCRArtifactIntegrityError, OCRPostprocessError) as exc:
                    error_state = classify_ocr_error(exc, stage="postprocess")
                    apply_ocr_error_state(queue_row, meta, error_state)
                    write_json(paths["ocr"] / key / "meta.json", meta)
                    changed += 1
                    active_submitted.discard(key)
                    no_reupload_keys.add(key)
                    _emit_settlement_progress(progress_callback, _reported_progress_keys, queue_row)
                    continue
                except Exception as exc:
                    error_state = classify_ocr_error(OCRPostprocessError(str(exc)), stage="postprocess")
                    apply_ocr_error_state(queue_row, meta, error_state)
                    write_json(paths["ocr"] / key / "meta.json", meta)
                    changed += 1
                    active_submitted.discard(key)
                    no_reupload_keys.add(key)
                    _emit_settlement_progress(progress_callback, _reported_progress_keys, queue_row)
                    continue
                health_path_poll = paths["ocr"] / key / "health" / "ocr_health.json"
                health_report_poll = read_json(health_path_poll) if health_path_poll.exists() else {}
                hard_reasons_poll = _extract_hard_degraded_reasons(health_report_poll)
                if hard_reasons_poll:
                    meta["ocr_status"] = "done_degraded"
                    meta["degraded_reason"] = "; ".join(hard_reasons_poll)
                else:
                    meta["ocr_status"] = "done"
                    meta.pop("degraded_reason", None)
                meta.pop("submission_state", None)
                # Per D-01: auto_analyze_after_ocr opt-in workflow streamlining
                cfg_path = vault / "paperforge.json"
                if cfg_path.exists():
                    try:
                        pf_cfg = read_json(cfg_path)
                        if pf_cfg.get("auto_analyze_after_ocr", False):
                            note_glob = list(paths["literature"].rglob(f"{key}.md"))
                            if not note_glob:
                                note_glob = list(paths["literature"].rglob(f"{key} - *.md"))
                            if note_glob:
                                note_path = max(note_glob, key=lambda p: len(p.parents))
                                text = note_path.read_text(encoding="utf-8")
                                text = re.sub(
                                    r"^analyze:.*$",
                                    "analyze: true",
                                    text,
                                    count=1,
                                    flags=re.MULTILINE,
                                )
                                from paperforge.core.io import write_text_atomic as _write_note_atomic

                                _write_note_atomic(note_path, text)
                    except Exception:
                        logger.warning("auto_analyze_after_ocr: failed for %s", key, exc_info=True)
                meta["ocr_finished_at"] = datetime.now(timezone.utc).isoformat()
                meta["page_count"] = page_num
                meta["markdown_path"] = markdown_path
                meta["json_path"] = json_path
                meta["fulltext_md_path"] = fulltext_md_path
                meta["error"] = ""
                queue_row["queue_status"] = meta["ocr_status"]
                queue_changed = True
                active_submitted.discard(key)
            else:
                meta.pop("submission_state", None)
                meta["ocr_status"] = "error"
                meta["error"] = payload.get("errorMsg", "Unknown OCR failure")
                meta["error_stage"] = "provider"
                meta["last_error"] = meta["error"]
                meta["library_record"] = key
                queue_row["queue_status"] = "error"
                active_submitted.discard(key)
            write_json(paths["ocr"] / key / "meta.json", meta)
            changed += 1
            _emit_settlement_progress(progress_callback, _reported_progress_keys, queue_row)

    # Upload pending items in batches until none remain (processes all do_ocr items, not just max_items)
    class _UploadStopped(Exception):
        pass

    def _do_upload(token_val: str, pdf_path: Path) -> requests.Response:
        if stop_check is not None and stop_check():
            raise _UploadStopped
        with open(pdf_path, "rb") as file_handle:
            resp = _http_post(
                job_url,
                headers={"Authorization": f"bearer {token_val}"},
                data={
                    "model": model,
                    "optionalPayload": json.dumps(optional_payload),
                    # No batchId field: the provider silently fails jobs
                    # submitted with it (accepted then failed/pending).
                    # Local batch bookkeeping lives in meta.provider_batch_id.
                },
                files={"file": file_handle},
                timeout=120,
            )
        resp.raise_for_status()
        return resp

    # F2/G1 (Control Plane Closure): one logical OCR execution = one batch.
    # resume re-attaches the existing batch; a fresh run creates one.
    import secrets as _secrets

    if batch_id:
        _exec_batch_id = batch_id
    else:
        _exec_batch_id = (
            f"pf-{datetime.now(timezone.utc).strftime('%Y%m%d-%H%M%S')}-{_secrets.token_hex(3)}"
        )
    batch_id = _exec_batch_id

    # F4 (Control Plane Closure): ONE mutating OCR controller at a time —
    # the provider already parallelizes jobs; PaperForge never needs two
    # concurrent ocr.run/resume controllers (the queue-file merge lock only
    # covered the write instant).  Read-only observers (ocr status, probe)
    # never take this lock.
    _controller_lock = paths["ocr"] / "controller.lock"
    if not _acquire_controller_lock(_controller_lock):
        print("OCR: another controller is running — re-run later", file=sys.stderr)
        _sync_ocr_catalog_best_effort(
            vault,
            [
                _k
                for _k, _before in _catalog_before.items()
                if _meta_snapshot(paths["ocr"] / _k / "meta.json") != _before
            ],
        )
        return 1
    if _held_controller_locks is not None:
        _held_controller_locks.append(_controller_lock)

    # Combined upload + poll loop: process all items in batches up to max_items concurrency
    import time as _time

    poll_interval = int(os.environ.get("PAPERFORGE_POLL_INTERVAL", "15"))
    poll_fast_interval = int(os.environ.get("PAPERFORGE_POLL_FAST_INTERVAL", "2"))
    max_poll_cycles = int(os.environ.get("PAPERFORGE_POLL_MAX_CYCLES", "60"))
    _completed_count = 0
    _failed_count = 0
    _token_warned = False
    # Wall-clock deadline preserves the old budget (cycles * max interval)
    # under fast polling; max_interval==0 keeps fixed-cycle test semantics.
    _poll_deadline = (
        _time.monotonic() + _poll_budget_seconds(max_poll_cycles, poll_interval)
        if poll_interval > 0
        else None
    )
    _cycle = 0
    _backoff_step = 0
    _retry_after_wait = 0.0
    _refill_next = False
    while True:
        if _poll_deadline is not None:
            if _time.monotonic() >= _poll_deadline:
                break
        elif _cycle >= max_poll_cycles:
            break
        _refill_next = False
        if stop_check is not None and stop_check():
            # Ctrl+C / PAPERFORGE_STOP detaches the LOCAL watcher
            # immediately: no new uploads, no further polling, no sleep.
            # Remote provider jobs keep running (meta stays queued/running);
            # rc 130 + lock release happen after the loop.
            _stopped = True
            break
        remaining = [r for r in ocr_queue if r.get("queue_status", "") not in OCR_SETTLED_STATUSES]
        if not remaining:
            break
        if all(str(row.get("zotero_key", "")) in (unconfirmed_keys | timed_out_keys) for row in remaining):
            break
        _cycle_progressed = False
        available_slots = max(0, max_items - len(active_submitted))
        _sanitized_temp = None
        if available_slots > 0:
            upload_items = [
                r for r in remaining
                if r.get("queue_status", "") not in ("queued", "running")
                and str(r.get("zotero_key", "")) not in unconfirmed_keys
                and str(r.get("zotero_key", "")) not in no_reupload_keys
            ][:available_slots]
            if upload_items:
                _cycle_progressed = True
            for queue_row in upload_items:
                if stop_check is not None and stop_check():
                    _stopped = True
                    break
                key = queue_row["zotero_key"]
                meta = ensure_ocr_meta(vault, queue_row)
                _sanitized_temp = None
                status = str(meta.get("ocr_status", "pending") or "pending").strip().lower()
                sub_state = str(meta.get("submission_state", "") or "").strip().lower()
                job_id = str(meta.get("ocr_job_id", "") or "").strip()
                if status in {
                    "done", "done_degraded", "queued", "running", "submitted",
                    "download_pending", "fatal_error", "blocked", "nopdf",
                    "error", "retryable_error",
                }:
                    if status in ("submitted", "download_pending") and not job_id:
                        unconfirmed_keys.add(key)
                    continue
                if job_id:
                    meta["ocr_status"] = "queued"
                    queue_row["queue_status"] = "queued"
                    active_submitted.add(key)
                    write_json(paths["ocr"] / key / "meta.json", meta)
                    _emit_phase(key, "remote_queued")
                    continue
                if sub_state in ("submitting", "unconfirmed", "submitted"):
                    unconfirmed_keys.add(key)
                    continue
                resolved_pdf = resolve_pdf_path(
                    queue_row.get("pdf_path", ""),
                    queue_row.get("has_pdf", False),
                    vault,
                    _resolve_zotero_data_dir(vault),
                )
                if not resolved_pdf:
                    if queue_row.get("has_pdf"):
                        # authority (Zotero) EXPECTS a PDF but the file is
                        # gone (restore loss / never downloaded) — an
                        # environment defect, NOT the legitimate no-pdf
                        # terminal state.  blocked keeps it out of every
                        # eligible set; error names the defect.
                        meta["ocr_status"] = "blocked"
                        meta["error"] = "canonical PDF missing (has_pdf expected)"
                        meta["error_stage"] = "source"
                        queue_row["queue_status"] = "blocked"
                        _diag(f"OCR: {key} blocked (PDF file missing)")
                    else:
                        meta["ocr_status"] = "nopdf"
                        queue_row["queue_status"] = "nopdf"
                        _diag(f"OCR: {key} skipped (no PDF attachment)")
                    write_json(paths["ocr"] / key / "meta.json", meta)
                    changed += 1
                    _emit_settlement_progress(progress_callback, _reported_progress_keys, queue_row)
                    continue
                _use_native_pdf = effective_provider == "native_pdf"
                if not _use_native_pdf and not token:
                    if (
                        effective_provider == "auto"
                        and _native_fallback_enabled()
                        and Path(resolved_pdf).is_file()
                    ):
                        from paperforge.providers.native_pdf import is_born_digital_pdf

                        _is_bd, _bd_stats = is_born_digital_pdf(Path(resolved_pdf))
                        if _is_bd:
                            _use_native_pdf = True
                    if not _use_native_pdf:
                        meta["ocr_status"] = "blocked"
                        queue_row["queue_status"] = "blocked"
                        write_json(paths["ocr"] / key / "meta.json", meta)
                        changed += 1
                        _emit_settlement_progress(progress_callback, _reported_progress_keys, queue_row)
                        if not _token_warned:
                            _diag("OCR: no API token configured — run `paperforge auth set ocr --stdin`")
                            _token_warned = True
                        continue
                # Confirm-upload gate: source identity + free space, BEFORE
                # the write-ahead submission marker and any POST.  A blocked
                # source/storage result never uploads and never clears a
                # previous job id.
                try:
                    _rp = Path(resolved_pdf)
                    _pdf_size = _rp.stat().st_size if _rp.exists() else 0
                except OSError:
                    _pdf_size = 0
                try:
                    _check_upload_preconditions(
                        vault, key, paths.get("ocr", vault), required_bytes=_pdf_size
                    )
                except OCRSourceIssueError as _exc:
                    meta["ocr_status"] = "nopdf" if _exc.issue == "no_pdf" else "blocked"
                    meta["error_stage"] = "source"
                    meta["source_issue"] = _exc.issue
                    meta["error"] = f"source_issue: {_exc.issue}"
                    queue_row["queue_status"] = meta["ocr_status"]
                    write_json(paths["ocr"] / key / "meta.json", meta)
                    changed += 1
                    _emit_settlement_progress(progress_callback, _reported_progress_keys, queue_row)
                    _diag(f"OCR: {key} blocked (source_issue={_exc.issue})")
                    continue
                except OSError as _exc:
                    meta["ocr_status"] = "blocked"
                    meta["error_stage"] = "storage"
                    meta["error"] = f"insufficient free space: {_exc}"
                    queue_row["queue_status"] = "blocked"
                    write_json(paths["ocr"] / key / "meta.json", meta)
                    changed += 1
                    _emit_settlement_progress(progress_callback, _reported_progress_keys, queue_row)
                    _diag(f"OCR: {key} blocked (storage): {_exc}")
                    continue
                if _use_native_pdf:
                    canonical_locator = str(queue_row.get("pdf_path", "") or "")
                    if canonical_locator and str(meta.get("source_pdf", "")) != canonical_locator:
                        meta["source_pdf"] = canonical_locator
                    _emit_phase(key, "postprocessing")
                    _diag(f"OCR: {key} extracting locally via NativePdfTextProvider (pypdfium2)...")
                    try:
                        page_num, md_path, json_path, fulltext_md_path, meta = run_native_pdf_ocr_for_key(
                            vault,
                            key,
                            Path(resolved_pdf),
                            meta=meta,
                        )
                        if not _postprocess_output_ok(paths, key, page_num):
                            from paperforge.worker.ocr_errors import OCRAPISchemaError

                            error_state = classify_ocr_error(
                                OCRAPISchemaError("Native PDF postprocess output invalid or incomplete"),
                                stage="postprocess",
                            )
                            apply_ocr_error_state(queue_row, meta, error_state)
                            write_json(paths["ocr"] / key / "meta.json", meta)
                            changed += 1
                            _emit_settlement_progress(progress_callback, _reported_progress_keys, queue_row)
                            continue
                        queue_row["queue_status"] = meta["ocr_status"]
                        queue_changed = True
                        changed += 1
                        _completed_count += 1
                        _emit_settlement_progress(progress_callback, _reported_progress_keys, queue_row)
                        _diag(f"OCR: {key} completed locally ({page_num} pages, native_pdf)")
                    except Exception as _native_exc:  # noqa: BLE001
                        error_state = classify_ocr_error(
                            OCRPostprocessError(str(_native_exc)), stage="postprocess"
                        )
                        apply_ocr_error_state(queue_row, meta, error_state)
                        write_json(paths["ocr"] / key / "meta.json", meta)
                        changed += 1
                        _emit_settlement_progress(progress_callback, _reported_progress_keys, queue_row)
                        _diag(f"OCR: {key} native_pdf extraction failed: {_native_exc}")
                    continue
                upload_pdf = resolved_pdf
                # P1-3 (owner review): the canonical locator is the
                # authority — a replaced attachment must re-OCR against the
                # CURRENT PDF, and the recorded locator must follow, so
                # provenance_pdf_changed self-heals on the next run instead
                # of needing a manual source_pdf edit.
                canonical_locator = str(queue_row.get("pdf_path", "") or "")
                if canonical_locator and str(meta.get("source_pdf", "")) != canonical_locator:
                    meta["source_pdf"] = canonical_locator
                # P0-2 (owner review): capture the SOURCE page count BEFORE
                # submitting — meta.page_count is only written after
                # postprocess, so a first-time run had no pages to size the
                # per-paper timeout with (a 34-page paper got the flat
                # 10-minute base and timed out mid-run).  The timeout then
                # uses source_page_count (input fact) instead of page_count
                # (output fact).
                try:
                    import pymupdf

                    _src_doc = pymupdf.open(str(resolved_pdf))
                    meta["source_page_count"] = _src_doc.page_count
                    _src_doc.close()
                except Exception:  # noqa: BLE001 — page count is best-effort
                    meta.setdefault("source_page_count", 0)
                if meta.get("needs_sanitize"):
                    try:
                        import tempfile
                        import pymupdf

                        doc = pymupdf.open(str(resolved_pdf))
                        _sanitized_temp = Path(tempfile.mktemp(suffix=".pdf"))
                        doc.save(str(_sanitized_temp), garbage=4, deflate=True, clean=True)
                        doc.close()
                        upload_pdf = _sanitized_temp
                        meta["needs_sanitize"] = False
                    except Exception:
                        pass
                if int(meta.get("retry_count", 0)) >= 3:
                    # upload exhaustion is TRANSPORT terminal — fail closed
                    # instead of writing a bare 'error' that the next run's
                    # reset would silently loop forever (P0-1 boundary).
                    meta["ocr_status"] = "fatal_error"
                    meta["error_stage"] = "upload"
                    meta["error"] = meta.get("error", "") or "Upload failed after 3 retries"
                    queue_row["queue_status"] = "fatal_error"
                    write_json(paths["ocr"] / key / "meta.json", meta)
                    changed += 1
                    _emit_settlement_progress(progress_callback, _reported_progress_keys, queue_row)
                    continue
                _emit_phase(key, "uploading")
                _diag(f"OCR: {key} uploading to PaddleOCR...")
                # M1.1 write-ahead (owner review): persist the SUBMISSION
                # INTENT before the remote POST — a crash between 'provider
                # accepted' and 'job_id persisted' would otherwise leave an
                # orphan remote job that looks like a fresh pending paper
                # (double-submit risk).  submission_state=submitting marks
                # the window; recovery (ocr resume) treats it conservatively.
                _attempt = int(meta.get("job_attempt", 0) or 0)
                meta["submission_state"] = "submitting"
                meta["provider_batch_id"] = batch_id  # F2: execution identity
                meta["job_attempt"] = _attempt
                meta["ocr_job_id"] = meta.get("ocr_job_id", "") or ""
                meta["submission_pdf_fingerprint"] = compute_pdf_fingerprint(Path(resolved_pdf))
                write_json(paths["ocr"] / key / "meta.json", meta)
                try:
                    # Uploads are not idempotent: a lost response cannot be
                    # retried as though the provider had not accepted it.
                    response = _do_upload(token, upload_pdf)
                    _job_id = str(response.json()["data"]["jobId"])
                    meta["ocr_job_id"] = _job_id
                    meta["submission_state"] = "submitted"
                    # bounded provider-attempt provenance (M1.1): one key may
                    # have several provider jobs across attempts; keep the
                    # mapping so recovery can tell claimed vs orphan jobs.
                    _jobs = meta.get("provider_jobs") or []
                    if not isinstance(_jobs, list):
                        _jobs = []
                    _jobs = [j for j in _jobs if isinstance(j, dict) and j.get("job_id") != _job_id]
                    _jobs.append({"attempt": _attempt + 1, "job_id": _job_id})
                    meta["provider_jobs"] = _jobs[-3:]  # bounded history
                    write_json(paths["ocr"] / key / "meta.json", meta)
                except _UploadStopped:
                    _stopped = True
                    if _sanitized_temp is not None:
                        _sanitized_temp.unlink(missing_ok=True)
                    break
                except Exception as e:
                    if _sanitized_temp is not None and _sanitized_temp.exists():
                        _sanitized_temp.unlink(missing_ok=True)
                    import requests as _requests

                    if isinstance(e, _requests.exceptions.HTTPError):
                        _status = getattr(getattr(e, "response", None), "status_code", 0)
                        _body = ""
                        try:
                            _body = str(getattr(e.response, "text", ""))[:500]
                        except Exception:  # noqa: BLE001
                            pass
                        if _status in (401, 403):
                            meta.pop("submission_state", None)
                            meta["ocr_status"] = "blocked"
                            meta["error"] = "PaddleOCR token invalid" if _status == 401 else "PaddleOCR access denied"
                            meta["error_stage"] = "auth"
                            meta["provider_error_status"] = _status
                            meta["retry_count"] = 3
                            queue_row["queue_status"] = "blocked"
                            write_json(paths["ocr"] / key / "meta.json", meta)
                            changed += 1
                            _emit_settlement_progress(progress_callback, _reported_progress_keys, queue_row)
                            _diag(f"OCR: {key} blocked ({'invalid API token' if _status == 401 else 'access denied'})")
                            continue
                        # Honour Retry-After on throttling instead of
                        # hammering the provider with the fast poll delay.
                        _hdr = getattr(getattr(e, "response", None), "headers", None) or {}
                        _ra = _parse_retry_after_seconds(
                            _hdr, max_wait=float(max(poll_interval, 300))
                        )
                        if _ra > 0:
                            _retry_after_wait = max(_retry_after_wait, _ra)
                        if _status in (400, 429) and "10010" in _body:
                            # Provider queue full: nothing was accepted, no
                            # quota consumed.  Back off (poll-interval sleep
                            # at cycle end) and retry within this run's
                            # bounded cycles; never counts as a job attempt.
                            meta.pop("submission_state", None)
                            meta["ocr_status"] = "pending"
                            meta["error_stage"] = "upload"
                            meta["error"] = f"provider queue full (10010): {_body[:200]}"
                            meta["provider_error"] = _body
                            meta["provider_error_status"] = _status
                            queue_row["queue_status"] = "pending"
                            rate_limited_keys.add(key)
                            write_json(paths["ocr"] / key / "meta.json", meta)
                            changed += 1
                            _diag(f"OCR: {key} provider queue full (10010) — backing off")
                            continue
                        if _status == 429:
                            meta.pop("submission_state", None)
                            _rl_attempt = _rate_limit_attempts.get(key, 0) + 1
                            _rate_limit_attempts[key] = _rl_attempt
                            rate_limited_keys.add(key)
                            _rl_wait = _compute_rate_limit_backoff(
                                _rl_attempt,
                                _ra,
                                base_interval=float(poll_fast_interval if poll_interval > 0 else 0.0),
                                max_delay=float(max(poll_interval, 300)),
                            )
                            if _rl_wait > 0:
                                _retry_after_wait = max(_retry_after_wait, _rl_wait)
                            meta["error_stage"] = "upload"
                            meta["provider_error"] = _body
                            meta["provider_error_status"] = 429
                            if not _is_quota_exhausted_429(_body, _ra) and _rl_attempt < _max_429_retries:
                                meta["ocr_status"] = "pending"
                                meta["error"] = (
                                    f"rate limited (429, attempt {_rl_attempt}/{_max_429_retries}): {_body[:200]}"
                                )
                                queue_row["queue_status"] = "pending"
                                write_json(paths["ocr"] / key / "meta.json", meta)
                                changed += 1
                                _diag(
                                    f"OCR: {key} rate limited (429, attempt {_rl_attempt}/{_max_429_retries}) — backing off"
                                )
                                continue
                            # Persistent 429 across all bounded retries settles as error
                            meta["error"] = f"upload rejected (429): {_body[:200]}"
                            meta["ocr_status"] = "error"
                            queue_row["queue_status"] = "error"
                            write_json(paths["ocr"] / key / "meta.json", meta)
                            changed += 1
                            _emit_settlement_progress(progress_callback, _reported_progress_keys, queue_row)
                            _diag(f"OCR: {key} upload rejected (429): {_body[:120]}")
                            continue
                        if _status == 400:
                            meta.pop("submission_state", None)
                            # 400: provider error codes 10001-10008 (empty /
                            # size / format / pages / params). Persist the body
                            # so the failure is diagnosable without re-running.
                            meta["error_stage"] = "upload"
                            meta["error"] = f"upload rejected ({_status}): {_body[:200]}"
                            meta["provider_error"] = _body
                            meta["provider_error_status"] = _status
                            meta["ocr_status"] = "error"
                            queue_row["queue_status"] = "error"
                            write_json(paths["ocr"] / key / "meta.json", meta)
                            changed += 1
                            _emit_settlement_progress(progress_callback, _reported_progress_keys, queue_row)
                            _diag(f"OCR: {key} upload rejected ({_status}): {_body[:120]}")
                            continue
                    if isinstance(e, FileNotFoundError):
                        # The canonical PDF resolved earlier but disappeared
                        # before upload (TOCTOU) — this is NOT a legal nopdf
                        # terminal (authority expects the file); it is a
                        # source defect that must stay on the repair
                        # frontier: blocked + error_stage=source.
                        meta.pop("submission_state", None)
                        meta["ocr_status"] = "blocked"
                        meta["error"] = "PDF not found"
                        meta["error_stage"] = "source"
                        queue_row["queue_status"] = "blocked"
                        write_json(paths["ocr"] / key / "meta.json", meta)
                        changed += 1
                        _emit_settlement_progress(progress_callback, _reported_progress_keys, queue_row)
                        continue
                    unconfirmed_keys.add(key)
                    meta["error_stage"] = "upload"
                    meta["error"] = "Submission unconfirmed; do not submit again until the provider is checked."
                    meta["last_error"] = type(e).__name__
                    meta["ocr_status"] = "pending"
                    queue_row["queue_status"] = "pending"
                    write_json(paths["ocr"] / key / "meta.json", meta)
                    changed += 1
                    _diag(f"OCR: {key} submission unconfirmed; inspect provider before retry")
                    continue
                meta["ocr_status"] = "queued"
                meta["ocr_started_at"] = datetime.now(timezone.utc).isoformat()
                meta["error"] = ""
                queue_row["queue_status"] = "queued"
                write_json(paths["ocr"] / key / "meta.json", meta)
                changed += 1
                active_submitted.add(key)
                # A new task entering an active slot deserves a fresh fast
                # polling budget: reset exponential backoff and extend the
                # wall-clock budget from the latest upload so large batches
                # and a last-batch upload near the old deadline still finish.
                _backoff_step = 0
                if poll_interval > 0:
                    _poll_deadline = _time.monotonic() + _poll_budget_seconds(
                        max_poll_cycles, poll_interval
                    )
                _emit_phase(key, "remote_queued")
                _diag(f"OCR: {key} queued (job {meta['ocr_job_id']})")
            if _sanitized_temp is not None and _sanitized_temp.exists():
                _sanitized_temp.unlink(missing_ok=True)
        if stop_check is not None and stop_check():
            _stopped = True
            break
        poll_items = [r for r in remaining if r.get("queue_status") in ("queued", "running")
                      and str(r.get("zotero_key", "")) not in timed_out_keys]
        if not poll_items and not _cycle_progressed:
            break
        # Per-job observation over the reused pooled HTTP session: PaddleOCR
        # uploads intentionally omit batchId (jobs submitted with batchId fail
        # silently on the provider), so querying /batch/{batch_id} every cycle
        # wasted a round-trip and leaked a requests.Session.
        from paperforge.providers.paddleocr import extract_paddleocr_result_url

        _active_before_poll = len(active_submitted)
        for queue_row in poll_items:
            key = queue_row["zotero_key"]
            meta = ensure_ocr_meta(vault, queue_row)
            job_id = meta.get("ocr_job_id", "")
            if not job_id:
                continue
            try:
                response = retry_with_meta(_do_poll, paths["ocr"] / key / "meta.json", job_id, token)
                payload = response.json()["data"]
                state = payload["state"]
            except Exception:
                continue
            if state == "done":
                try:
                    result_url = extract_paddleocr_result_url(payload)
                    if not result_url:
                        _mark_ocr_result_unavailable(
                            queue_row,
                            meta,
                            paths["ocr"] / key / "meta.json",
                            key,
                            "Remote OCR finished, but its result URL is not yet available; check provider status before retrying.",
                        )
                        continue
                    try:
                        _emit_phase(key, "downloading")
                        result_response = _http_get(result_url, timeout=120)
                        result_response.raise_for_status()
                    except requests.RequestException:
                        _mark_ocr_result_unavailable(
                            queue_row,
                            meta,
                            paths["ocr"] / key / "meta.json",
                            key,
                            "Remote OCR finished, but its result could not be retrieved; check provider status before retrying.",
                        )
                        continue
                    lines = [l.strip() for l in result_response.text.splitlines() if l.strip()]
                    try:
                        parsed_lines = [json.loads(l) for l in lines]
                    except json.JSONDecodeError as exc:
                        # Truncated/malformed HTTP NDJSON body is retryable; preserve ocr_job_id (PF-OCR-009).
                        from paperforge.worker.ocr_errors import OCRAPISchemaError

                        error_state = classify_ocr_error(
                            OCRAPISchemaError(f"Incomplete OCR result payload: {exc}"),
                            stage="result",
                        )
                        apply_ocr_error_state(queue_row, meta, error_state)
                        write_json(paths["ocr"] / key / "meta.json", meta)
                        changed += 1
                        active_submitted.discard(key)
                        no_reupload_keys.add(key)
                        _emit_settlement_progress(progress_callback, _reported_progress_keys, queue_row)
                        continue
                    results = [p["result"] for p in parsed_lines]
                    _emit_phase(key, "postprocessing")
                    page_num, md_path, json_path, fulltext_md_path, meta = postprocess_ocr_result(
                        vault, key, results, meta=meta
                    )
                    if not _postprocess_output_ok(paths, key, page_num):
                        error_state = classify_ocr_error(
                            OCRAPISchemaError("OCR postprocess output invalid or incomplete"),
                            stage="result",
                        )
                        apply_ocr_error_state(queue_row, meta, error_state)
                        write_json(paths["ocr"] / key / "meta.json", meta)
                        changed += 1
                        active_submitted.discard(key)
                        no_reupload_keys.add(key)
                        _emit_settlement_progress(progress_callback, _reported_progress_keys, queue_row)
                        continue
                except (KeyboardInterrupt, SystemExit):
                    raise
                except (OCRPDFResolveError, OCRArtifactIntegrityError, OCRPostprocessError) as exc:
                    error_state = classify_ocr_error(exc, stage="postprocess")
                    apply_ocr_error_state(queue_row, meta, error_state)
                    write_json(paths["ocr"] / key / "meta.json", meta)
                    changed += 1
                    active_submitted.discard(key)
                    no_reupload_keys.add(key)
                    _emit_settlement_progress(progress_callback, _reported_progress_keys, queue_row)
                    continue
                except Exception as exc:
                    error_state = classify_ocr_error(OCRPostprocessError(str(exc)), stage="postprocess")
                    apply_ocr_error_state(queue_row, meta, error_state)
                    write_json(paths["ocr"] / key / "meta.json", meta)
                    changed += 1
                    active_submitted.discard(key)
                    no_reupload_keys.add(key)
                    _emit_settlement_progress(progress_callback, _reported_progress_keys, queue_row)
                    continue
                health_path_loop = paths["ocr"] / key / "health" / "ocr_health.json"
                health_report_loop = read_json(health_path_loop) if health_path_loop.exists() else {}
                hard_reasons_loop = _extract_hard_degraded_reasons(health_report_loop)
                if hard_reasons_loop:
                    meta["ocr_status"] = "done_degraded"
                    meta["degraded_reason"] = "; ".join(hard_reasons_loop)
                else:
                    meta["ocr_status"] = "done"
                    meta.pop("degraded_reason", None)
                meta.pop("submission_state", None)
                meta["ocr_finished_at"] = datetime.now(timezone.utc).isoformat()
                meta["page_count"] = page_num
                meta["markdown_path"] = md_path
                meta["json_path"] = json_path
                meta["fulltext_md_path"] = fulltext_md_path
                meta["error"] = ""
                queue_row["queue_status"] = meta["ocr_status"]
                queue_changed = True
                active_submitted.discard(key)
                _completed_count += 1
                _diag(f"OCR: {key} completed ({page_num} pages)")
            elif state in ("error", "failed"):
                meta["error"] = payload.get("errorMsg", "Unknown OCR failure")
                # P0-1 (owner review): a terminal PROVIDER failure must NOT
                # stay 'queued' — the next poll cycle would keep polling the
                # same dead job forever (observed as infinite queued in the
                # 709-paper recovery; manual reset → resubmit always fixed
                # it).  Release the slot, clear the job id, bump the job
                # attempt, and either resubmit (bounded) or fail closed.
                # Transport/HTTP retries stay on retry_count and never
                # consume a job attempt.
                meta.pop("submission_state", None)
                meta["ocr_job_id"] = ""
                meta["ocr_started_at"] = ""
                meta["error_stage"] = "provider"
                active_submitted.discard(key)
                attempt = int(meta.get("job_attempt", 0) or 0) + 1
                meta["job_attempt"] = attempt
                meta["last_error"] = meta["error"]
                if attempt < MAX_OCR_JOB_ATTEMPTS:
                    meta["ocr_status"] = "pending"
                    queue_row["queue_status"] = "pending"
                    _emit_phase(key, "retrying")
                    _diag(
                        f"OCR: {key} provider failed (attempt {attempt}/{MAX_OCR_JOB_ATTEMPTS}) — will resubmit: {meta['error']}"
                    )
                else:
                    # Fail closed on the final allowed attempt: the row MUST
                    # settle terminal.  Leaving it queued/running with an
                    # empty job id would hang it forever — no upload (status
                    # queued/running), no poll (no job id), no settlement.
                    meta["ocr_status"] = "fatal_error"
                    queue_row["queue_status"] = "fatal_error"
                    _diag(
                        f"OCR: {key} fatal after {attempt} attempts: {meta['error']}"
                    )
                _failed_count += 1
            else:
                _emit_phase(key, "remote_running" if state == "running" else "remote_queued")
                if _paper_timed_out(meta):
                    meta["ocr_status"] = "running" if state == "running" else "queued"
                    meta["error"] = f"OCR job exceeded per-paper timeout ({_paper_timeout_minutes(meta)} min); remote job may still run"
                    queue_row["queue_status"] = meta["ocr_status"]
                    timed_out_keys.add(key)
                    # Release the local slot once; the provider job ID stays
                    # attached so later runs poll rather than resubmit it.
                    active_submitted.discard(key)
                else:
                    # Provider "pending" = job submitted — never downgrade to
                    # our pre-upload "pending" (breaks sleep/upload gates).
                    meta["ocr_status"] = "running" if state == "running" else "queued"
                    queue_row["queue_status"] = meta["ocr_status"]
            write_json(paths["ocr"] / key / "meta.json", meta)
            changed += 1
            if queue_row.get("queue_status") == "fatal_error":
                _emit_phase(key, "failed")
            _emit_settlement_progress(progress_callback, _reported_progress_keys, queue_row)
        # Same-cycle refill: a settled/timed-out job freed a slot — loop
        # back to upload BEFORE any sleep (and without consuming a poll
        # cycle or advancing backoff), instead of waiting out the interval.
        _has_uploadable = any(
            r.get("queue_status", "") not in OCR_SETTLED_STATUSES
            and r.get("queue_status", "") not in ("queued", "running")
            and str(r.get("zotero_key", "")) not in unconfirmed_keys
            and str(r.get("zotero_key", "")) not in no_reupload_keys
            for r in ocr_queue
        )
        _refill_next = bool(
            not _stopped
            and _retry_after_wait <= 0
            and len(active_submitted) != _active_before_poll
            and _has_uploadable
        )
        if not _refill_next:
            _cycle += 1
        if _refill_next:
            continue
        if any(
            (r.get("queue_status") in ("queued", "running") and str(r.get("zotero_key", "")) not in timed_out_keys)
            or (r.get("queue_status") == "pending" and str(r.get("zotero_key", "")) in rate_limited_keys)
            for r in ocr_queue
        ):
            # Periodic live summary (owner: 'no status while waiting is
            # painful') — one compact line per poll interval showing the
            # batch's active/done counts instead of silence.
            if progress_callback is None:
                _active = sum(1 for r in ocr_queue if r.get("queue_status") in ("queued", "running"))
                _done_now = sum(
                    1 for r in ocr_queue if r.get("queue_status") in ("done", "done_degraded")
                )
                _diag(
                    f"  [{datetime.now(timezone.utc).strftime('%H:%M:%S')}] "
                    f"active={_active} done={_done_now} total={len(ocr_queue)}"
                )
            # Cooperative stop must land inside the client's grace window
            # (5s): a full-interval sleep is always hard-killed, which ends
            # the stream with no terminal event (exitCode 1) and leaves meta
            # running.  Sleep in 1s slices and re-check the stop token.
            _remaining_sleep = _next_poll_delay(poll_fast_interval, poll_interval, _backoff_step)
            if _retry_after_wait > 0:
                _remaining_sleep = max(_remaining_sleep, _retry_after_wait)
                _retry_after_wait = 0.0
            _backoff_step += 1
            while _remaining_sleep > 0:
                if stop_check is not None and stop_check():
                    break
                if _poll_deadline is not None:
                    _budget_left = _poll_deadline - _time.monotonic()
                    if _budget_left <= 0:
                        break
                    _remaining_sleep = min(_remaining_sleep, _budget_left)
                _slice = min(1.0, _remaining_sleep)
                _time.sleep(_slice)
                _remaining_sleep -= _slice
    # Collect completed OCR keys for incremental index refresh (before filtering)
    _done_ocr_keys = (
        [
            r.get("zotero_key", "")
            for r in ocr_queue
            if r.get("queue_status") in ("done", "done_degraded")
        ]
        if queue_changed
        else []
    )
    # P0-3: snapshot every requested paper's terminal state before dropping
    # completed queue rows. Settled rows are normally absent from the queue,
    # so read their OCR meta to make no-work runs report honestly.
    queued_keys = {str(r.get("zotero_key", "") or "") for r in ocr_queue}
    settled_snapshot = {
        str(row.get("zotero_key", "") or ""): str(
            _read_meta_or_empty(
                paths["ocr"] / str(row.get("zotero_key", "")) / "meta.json"
            ).get("ocr_status", "?")
            or "?"
        ).strip().lower()
        for row in target_rows
        if str(row.get("zotero_key", "") or "") not in queued_keys
        and str(
            _read_meta_or_empty(
                paths["ocr"] / str(row.get("zotero_key", "")) / "meta.json"
            ).get("ocr_status", "")
            or ""
        ).strip().lower()
        in OCR_SETTLED_STATUSES
    }
    settled_snapshot.update(
        {r.get("zotero_key", ""): r.get("queue_status", "?") for r in ocr_queue}
    )
    settled_keys = {
        str(k)
        for k, st in settled_snapshot.items()
        if k and str(st).strip().lower() in OCR_SETTLED_STATUSES
    }
    if queue_changed:
        for row in ocr_queue:
            rk = str(row.get("zotero_key", "") or "")
            if rk and str(row.get("queue_status", "")).lower() in OCR_SETTLED_STATUSES:
                settled_keys.add(rk)
        ocr_queue = [
            row
            for row in ocr_queue
            if str(row.get("queue_status", "")).lower() not in OCR_SETTLED_STATUSES
        ]
    write_ocr_queue(paths, ocr_queue, remove_keys=settled_keys)
    # Determine exit code: 0 = all settled, 1 = some items still pending.
    final_remaining = [
        r
        for r in ocr_queue
        if r.get("queue_status", "") not in OCR_SETTLED_STATUSES
    ]
    pending_keys = [r["zotero_key"] for r in final_remaining]
    done_count = sum(
        1 for s in settled_snapshot.values() if s in ("done", "done_degraded")
    )
    failed_count = sum(
        1
        for s in settled_snapshot.values()
        if s in ("error", "fatal_error", "blocked")
    )
    skipped_count = sum(1 for s in settled_snapshot.values() if s == "nopdf")
    pending_count = len(final_remaining)

    summary_parts = []
    if done_count:
        summary_parts.append(f"done={done_count}")
    if failed_count:
        summary_parts.append(f"failed={failed_count}")
    if skipped_count:
        summary_parts.append(f"skipped={skipped_count}")
    if pending_count:
        summary_parts.append(f"pending={pending_count} ({', '.join(pending_keys)})")
    summary = f"OCR: {' '.join(summary_parts) if summary_parts else 'no items processed'}"
    if progress_callback is None:
        _diag(summary)
        if unconfirmed_keys:
            _diag("OCR: submission unconfirmed; check provider before any retry")
        elif pending_keys:
            _diag("OCR: re-run to continue polling incomplete items")
    else:
        logger.info(summary)

    try:
        # Machine contexts (action stream or progress callback) keep stdout
        # free of human lines (#137).
        _sync.run_selection_sync(
            vault, json_output=progress_callback is not None or _STREAM_DIAGNOSTICS
        )
        if _done_ocr_keys:
            done_keys = [k for k in _done_ocr_keys if k]
            for ocr_key in done_keys:
                _emit_phase(ocr_key, "indexing")
                try:
                    refresh_index_entry(vault, ocr_key)
                except Exception as _idx_exc:  # noqa: BLE001 — report phase failure, keep batch moving
                    logger.warning("Post-OCR index refresh failed for %s: %s", ocr_key, _idx_exc)
                    _emit_phase(ocr_key, "failed")
                    continue
                _emit_phase(ocr_key, "done")
            if verbose and progress_callback is None:
                _diag(f"ocr: refreshed {len(done_keys)} index entries incrementally")
        else:
            _sync.run_index_refresh(
                vault,
                json_output=progress_callback is not None or _STREAM_DIAGNOSTICS,
            )
    except ImportError:
        _sync.run_index_refresh(
            vault, json_output=progress_callback is not None or _STREAM_DIAGNOSTICS
        )
    except Exception as e:
        logger.error("Post-OCR index refresh failed: %s", e)
    if progress_callback is None:
        _diag(f"ocr: updated {changed} records")
    else:
        logger.info("ocr: updated %d records", changed)
    # P0-3: expose per-key settlement (successful subset survives a batch
    # that overall ended pending/failed).
    if result_sink is not None:
        result_sink["per_key"] = settled_snapshot
        result_sink["pending_keys"] = pending_keys
        result_sink["unconfirmed_keys"] = sorted(unconfirmed_keys)
        result_sink["rate_limited_keys"] = sorted(rate_limited_keys)
        result_sink["result_unavailable_keys"] = sorted(result_unavailable_keys)
        result_sink["failed_keys"] = [
            k for k, s in settled_snapshot.items() if s in ("error", "fatal_error", "blocked")
        ]
        result_sink["no_reupload_keys"] = sorted(no_reupload_keys)
    # Incremental catalog refresh for keys changed this run — incl. failed,
    # blocked and stopped (130) outcomes below — so Rust-side OCR state is
    # current without a migration sweep.  No meta change, no sync call.
    _catalog_changed: list[str] = []
    for _k, _before in _catalog_before.items():
        if _meta_snapshot(paths["ocr"] / _k / "meta.json") != _before:
            _catalog_changed.append(_k)
    _sync_ocr_catalog_best_effort(vault, _catalog_changed)
    # Fail closed: blocked (e.g. invalid/missing API token) and error items
    # are NOT a successful run — the frontend shows "OCR complete" on rc 0.
    try:
        _controller_lock.unlink()  # F4: release the mutating controller
    except OSError:
        pass
    if _stopped:
        # H1 (Control Plane Closure): Ctrl+C / PAPERFORGE_STOP detaches the
        # LOCAL watcher — provider jobs keep running remotely.  meta stays
        # queued/running; rc 130 keeps the existing cancellation contract.
        print("", file=sys.stderr)
        print(f"Detached from OCR batch {batch_id}.", file=sys.stderr)
        print("Remote OCR jobs continue.", file=sys.stderr)
        print(f"Status: paperforge ocr status --batch {batch_id}", file=sys.stderr)
        print(f"Resume: paperforge ocr resume --batch {batch_id}", file=sys.stderr)
        return 130
    return 1 if (pending_keys or failed_count) else 0
