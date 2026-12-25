"""Unified incremental Index pipeline orchestrating OCR -> Memory -> Embedding."""

from __future__ import annotations

import hashlib
import json
import logging
import os
import sqlite3
import time
import urllib.parse
from pathlib import Path
from typing import Any, Callable, Iterable

from paperforge.config import ConfigError, load_config, paperforge_paths
from paperforge.core import timing
from paperforge.credentials import CredentialKey
from paperforge.credentials import status as credential_status
from paperforge.memory.builder import build_for_keys
from paperforge.memory.db import get_connection, get_memory_db_path
from paperforge.worker.asset_index import read_index

logger = logging.getLogger(__name__)

_NATIVE_PDF_ALIASES = frozenset({"native_pdf", "native", "pdfium", "local_native"})


def _resolve_effective_ocr_provider(vault: Path | None = None) -> str:
    """Resolve effective OCR provider honoring `PAPERFORGE_OCR_PROVIDER` and vault config."""
    env_raw = str(os.environ.get("PAPERFORGE_OCR_PROVIDER", "") or "").strip().lower()
    if env_raw in _NATIVE_PDF_ALIASES:
        return "native_pdf"
    if env_raw in ("paddleocr", "mineru"):
        return env_raw
    if vault is not None:
        try:
            vals = load_config(vault).values
            cv = vals.get("ocr_provider")
            val = str(cv.value if cv is not None else "").strip().lower()
            if val in _NATIVE_PDF_ALIASES:
                return "native_pdf"
            if val in ("paddleocr", "mineru"):
                return val
        except Exception as exc:  # noqa: BLE001
            logger.debug("ocr_provider config lookup skipped: %s", exc)
    return "paddleocr"


def _is_ocr_configured() -> bool:
    """Return True when offline native_pdf env is active OR OCR credential is available."""
    if _resolve_effective_ocr_provider(None) == "native_pdf":
        return True
    return credential_status(CredentialKey("ocr")).state == "available"


def _is_embedding_remote(vault: Path) -> bool:
    """Return True when the configured embedding provider sends text to a remote host."""
    try:
        vals = load_config(vault).values
    except ConfigError:
        vals = {}
    provider_cv = vals.get("vector_db_provider_type")
    provider_type = str(provider_cv.value if provider_cv is not None else "").strip().lower()
    if provider_type == "onnx_local":
        return False
    base_cv = vals.get("vector_db_api_base")
    base_url = str(base_cv.value if base_cv is not None else "").strip()
    if base_url:
        host = (urllib.parse.urlparse(base_url).hostname or "").strip().lower()
        if host in {"127.0.0.1", "localhost", "::1"}:
            return False
    return True


def _resolve_provider_labels(vault: Path) -> tuple[str, str]:
    """Return human-readable OCR and Embedding provider/model labels from canonical config."""
    effective_ocr = _resolve_effective_ocr_provider(vault)
    ocr_label = "Native PDF (Local)" if effective_ocr == "native_pdf" else "PaddleOCR"
    embed_label = "未配置"
    try:
        vals = load_config(vault).values
    except ConfigError as exc:
        logger.debug("provider label lookup skipped: %s", exc)
        return ocr_label, embed_label

    if effective_ocr != "native_pdf":
        ocr_cv = vals.get("paddleocr_job_url")
        ocr_url = str(ocr_cv.value if ocr_cv is not None else "").strip()
        if ocr_url:
            host = urllib.parse.urlparse(ocr_url).hostname or ""
            if host and "aistudio.baidu.com" not in host:
                ocr_label = f"PaddleOCR ({host})"

    provider_cv = vals.get("vector_db_provider_type")
    provider_type = str(provider_cv.value if provider_cv is not None else "").strip().lower()
    base_cv = vals.get("vector_db_api_base")
    model_cv = vals.get("vector_db_api_model")
    base_url = str(base_cv.value if base_cv is not None else "").strip()
    model = str(model_cv.value if model_cv is not None else "").strip()
    if provider_type == "onnx_local":
        eff_model = model or "potion-multilingual-128M"
        low_model = eff_model.lower()
        if "potion" in low_model or "model2vec" in low_model:
            embed_label = f"Local Built-in ({eff_model})"
        else:
            embed_label = f"Local ONNX ({eff_model})"
    elif base_url:
        parsed = urllib.parse.urlparse(base_url)
        host = parsed.hostname or base_url
        if host in {"127.0.0.1", "localhost", "::1"} and parsed.port == 11434:
            embed_label = f"Local Ollama ({model or 'default'})"
        elif host in {"127.0.0.1", "localhost", "::1"}:
            embed_label = f"Local ({model or host})"
        elif model:
            embed_label = f"{model} ({host})"
        else:
            embed_label = host
    elif model:
        embed_label = model
    return ocr_label, embed_label


def _resolve_auth_binding_context(vault: Path) -> dict[str, str]:
    """Return canonical vault, config, endpoint, and model identifiers for plan_token binding."""
    vault_id = "sha256:" + hashlib.sha256(str(vault.resolve()).encode("utf-8")).hexdigest()[:16]
    effective_ocr = _resolve_effective_ocr_provider(vault)
    if effective_ocr == "native_pdf":
        ocr_endpoint = "local://native_pdf"
        ocr_model = "native-pdfium-v1"
    else:
        ocr_endpoint = "https://paddleocr.aistudio-app.com/api/v2/ocr/jobs"
        ocr_model = "PaddleOCR-VL-1.6"
    embed_provider_type = ""
    embed_endpoint = ""
    embed_model = ""
    embed_dims = ""
    try:
        vals = load_config(vault).values
        if effective_ocr != "native_pdf":
            ocr_endpoint = str(getattr(vals.get("paddleocr_job_url"), "value", "") or "").strip() or ocr_endpoint
            ocr_model = str(getattr(vals.get("paddleocr_model"), "value", "") or "").strip() or ocr_model
        embed_provider_type = str(getattr(vals.get("vector_db_provider_type"), "value", "") or "").strip()
        embed_endpoint = str(getattr(vals.get("vector_db_api_base"), "value", "") or "").strip()
        embed_model = str(getattr(vals.get("vector_db_api_model"), "value", "") or "").strip()
        dims_cv = vals.get("vector_db_dimensions") or vals.get("vector_db_api_dimensions")
        embed_dims = str(getattr(dims_cv, "value", "") or "").strip()
    except ConfigError as exc:
        logger.debug("auth binding context config read skipped: %s", exc)

    if not embed_endpoint:
        try:
            from paperforge.embedding.substrate import assess_vector_substrate

            embed_endpoint = str(assess_vector_substrate(vault).current_endpoint or "").strip()
        except Exception:  # noqa: BLE001
            embed_endpoint = "https://api.openai.com/v1"

    cfg_snapshot = {
        "ocr_endpoint": ocr_endpoint,
        "ocr_model": ocr_model,
        "embedding_provider_type": embed_provider_type,
        "embedding_endpoint": embed_endpoint,
        "embedding_model": embed_model,
        "embedding_dimensions": embed_dims,
    }
    config_version_hash = "sha256:" + hashlib.sha256(
        json.dumps(cfg_snapshot, sort_keys=True, ensure_ascii=False).encode("utf-8")
    ).hexdigest()[:16]
    return {
        "vault_id": vault_id,
        "config_version_hash": config_version_hash,
        **cfg_snapshot,
    }


def _is_embedding_configured(vault: Path) -> bool:
    """Return True when local ONNX, an embedding API key, or a local loopback endpoint is configured."""
    try:
        vals = load_config(vault).values
    except ConfigError as exc:
        logger.debug("embedding config check skipped: %s", exc)
        vals = {}

    provider_cv = vals.get("vector_db_provider_type")
    provider_type = str(provider_cv.value if provider_cv is not None else "").strip().lower()
    if provider_type == "onnx_local":
        return True

    if credential_status(CredentialKey("embedding")).state == "available":
        return True

    cv = vals.get("vector_db_api_base")
    base_url = str(cv.value if cv is not None else "").strip()
    if not base_url:
        return False
    parsed = urllib.parse.urlparse(base_url)
    return (parsed.hostname or "").strip().lower() in {"127.0.0.1", "localhost", "::1"}


def _resolve_entry_pdf(vault: Path, entry: dict[str, Any]) -> Path | None:
    """Best-effort resolution of the local PDF path for a canonical index entry."""
    raw = str(entry.get("pdf_path") or "").strip()
    if raw:
        cleaned = raw
        if cleaned.startswith("[[") and cleaned.endswith("]]"):
            cleaned = cleaned[2:-2]
        cleaned = cleaned.split("|", 1)[0].strip()
        if cleaned:
            cand = Path(cleaned)
            if not cand.is_absolute():
                cand = vault / cleaned.replace("\\", "/")
            if cand.is_file():
                return cand
    paper_root = str(entry.get("paper_root") or "").strip().rstrip("/")
    key = str(entry.get("zotero_key") or "").strip()
    if paper_root and key:
        cand = vault / paper_root / f"{key}.pdf"
        if cand.is_file():
            return cand
    return None


def _is_no_embeddable_content(
    *,
    ocr_usable: bool,
    expected_total: int,
    manifest_ocr_hash: str,
    published_ocr_hash: str,
    ocr_hash_pending: bool,
    lineage_stale: bool,
) -> bool:
    """True when memory was built for the CURRENT OCR result and yielded no
    body or object units at all.  Such a paper has nothing to embed: it is a
    normal text-only terminal state, not a pipeline failure."""
    return bool(
        ocr_usable
        and expected_total == 0
        and not lineage_stale
        and not ocr_hash_pending
        and manifest_ocr_hash
        and published_ocr_hash
        and manifest_ocr_hash == published_ocr_hash
    )


def _estimate_pdf_pages(pdf_path: Path | None) -> int:
    """Count PDF pages using lazy PyMuPDF import so hot CLI paths stay light."""
    if pdf_path is None or not pdf_path.is_file():
        return 0
    # Prefer the modern ``pymupdf`` name: newer PyMuPDF prints a deprecation
    # warning to STDOUT on ``import fitz``, which corrupts --json / MCP output.
    try:
        import pymupdf as fitz
    except ImportError:  # pragma: no cover — older builds only ship `fitz`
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


_OCR_RECOVERABLE_MARKERS = (
    ("json", "result.json"),
    ("canonical", "blocks.raw.jsonl"),
    ("raw", "result.json"),
    ("raw", "raw_blocks.jsonl"),
)


def _inspect_raw_ocr_asset(paper_dir: Path, meta: dict[str, Any] | None) -> str:
    """Classify raw/canonical OCR recoverability as ``valid``, ``corrupt``, or ``missing``."""
    raw_ver = meta.get("raw_version") if isinstance(meta, dict) and isinstance(meta.get("raw_version"), dict) else {}
    expected_res_hash = str(raw_ver.get("result_json_hash") or "").strip()
    expected_raw_hash = str(raw_ver.get("raw_blocks_hash") or "").strip()

    found_any = False
    for parts in _OCR_RECOVERABLE_MARKERS:
        cand = paper_dir.joinpath(*parts)
        try:
            if not cand.is_file():
                continue
            found_any = True
            raw_bytes = cand.read_bytes()
            if not raw_bytes.strip():
                continue
        except OSError:
            found_any = True
            continue

        if cand.suffix == ".json":
            try:
                parsed = json.loads(raw_bytes.decode("utf-8"))
            except (UnicodeDecodeError, ValueError):
                continue
            if not isinstance(parsed, (dict, list)) or len(parsed) == 0:
                continue
            if expected_res_hash.startswith("sha256:"):
                from paperforge.worker.ocr_artifacts import compute_json_hash

                raw_sha = "sha256:" + hashlib.sha256(raw_bytes).hexdigest()
                canon_sha = compute_json_hash(parsed)
                if expected_res_hash not in {raw_sha, canon_sha}:
                    continue
            return "valid"

        # .jsonl candidate (canonical/blocks.raw.jsonl or raw/raw_blocks.jsonl)
        try:
            lines = raw_bytes.decode("utf-8").splitlines()
            any_row = False
            all_dicts = True
            for line in lines:
                stripped = line.strip()
                if not stripped:
                    continue
                obj = json.loads(stripped)
                if not isinstance(obj, dict):
                    all_dicts = False
                    break
                any_row = True
            if not (any_row and all_dicts):
                continue
        except (UnicodeDecodeError, ValueError):
            continue
        if parts == ("canonical", "blocks.raw.jsonl") and expected_raw_hash.startswith("sha256:"):
            raw_sha = "sha256:" + hashlib.sha256(raw_bytes).hexdigest()
            if raw_sha != expected_raw_hash:
                continue
        return "valid"

    return "corrupt" if found_any else "missing"


def _has_recoverable_raw_ocr(
    ocr_root: Path,
    key: str,
    *,
    pdf_path: Path | None = None,
    strict_fingerprint: bool = False,
) -> bool:
    """Return True when raw OCR is valid AND (when ``pdf_path`` is known) safe for 0-cost local rebuild."""
    if pdf_path is not None:
        return bool(
            inspect_ocr_asset_facts(
                ocr_root,
                key,
                pdf_path=pdf_path,
                strict_fingerprint=strict_fingerprint,
            )["can_rebuild_derived"]
        )
    paper_dir = ocr_root / key
    _exists, meta = _read_ocr_meta_dict(paper_dir)
    return _inspect_raw_ocr_asset(paper_dir, meta) == "valid"


_OCR_CACHE_CAP = 2048
_OCR_META_CACHE: dict[tuple[str, int, int], dict[str, Any] | None] = {}
_OCR_STRUCT_CACHE: dict[tuple[str, int, int, str], tuple[bool, bool]] = {}
_PDF_FP_MEM_CACHE: dict[tuple[str, int, int], str] = {}


def _read_ocr_meta_dict(paper_dir: Path) -> tuple[bool, dict[str, Any] | None]:
    """Read `meta.json` returning ``(exists, parsed_dict_or_None_on_corrupt)``."""
    meta_path = paper_dir / "meta.json"
    if not meta_path.is_file():
        return False, None
    try:
        st = meta_path.stat()
        ck = (str(meta_path), int(st.st_mtime_ns), int(st.st_size))
    except OSError:
        return True, None
    if ck in _OCR_META_CACHE:
        cached = _OCR_META_CACHE[ck]
        return True, (dict(cached) if cached is not None else None)
    try:
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, ValueError) as exc:
        logger.debug("failed to parse meta.json at %s: %s", meta_path, exc)
        if len(_OCR_META_CACHE) >= _OCR_CACHE_CAP:
            _OCR_META_CACHE.clear()
        _OCR_META_CACHE[ck] = None
        return True, None
    parsed = meta if isinstance(meta, dict) else None
    if len(_OCR_META_CACHE) >= _OCR_CACHE_CAP:
        _OCR_META_CACHE.clear()
    _OCR_META_CACHE[ck] = parsed
    return True, (dict(parsed) if parsed is not None else None)


def _cached_pdf_fingerprint(pdf_path: Path) -> str:
    """Compute SHA-256 fingerprint via bounded memory cache + persistent ``stat_cache_v1``."""
    from paperforge.core.stat_cache import cached_sha256_hex

    try:
        st = pdf_path.stat()
        ck = (str(pdf_path), int(st.st_mtime_ns), int(st.st_size))
    except OSError:
        return "unknown"
    if ck in _PDF_FP_MEM_CACHE:
        return _PDF_FP_MEM_CACHE[ck]
    try:
        digest = cached_sha256_hex(pdf_path)
    except OSError:
        return "unknown"
    fp = f"sha256:{digest}" if digest else "unknown"
    if fp != "unknown":
        if len(_PDF_FP_MEM_CACHE) >= _OCR_CACHE_CAP:
            _PDF_FP_MEM_CACHE.clear()
        _PDF_FP_MEM_CACHE[ck] = fp
    return fp


def _inspect_blocks_file(blocks_path: Path, *, fast_batch: bool) -> tuple[bool, bool]:
    """Return ``(valid, corrupt)`` for ``structure/blocks.structured.jsonl``."""
    if not blocks_path.is_file():
        return False, False
    try:
        st = blocks_path.stat()
        if st.st_size <= 0:
            return False, True
        ck = (str(blocks_path), int(st.st_mtime_ns), int(st.st_size), "blocks")
    except OSError:
        return False, True
    if fast_batch:
        return True, False
    if ck in _OCR_STRUCT_CACHE:
        return _OCR_STRUCT_CACHE[ck]
    try:
        any_block = False
        for line in blocks_path.read_text(encoding="utf-8").splitlines():
            stripped = line.strip()
            if not stripped:
                continue
            parsed = json.loads(stripped)
            if not isinstance(parsed, dict):
                res = (False, True)
                break
            any_block = True
        else:
            res = (True, False) if any_block else (False, True)
    except (OSError, UnicodeDecodeError, ValueError):
        res = (False, True)
    if len(_OCR_STRUCT_CACHE) >= _OCR_CACHE_CAP:
        _OCR_STRUCT_CACHE.clear()
    _OCR_STRUCT_CACHE[ck] = res
    return res


def _inspect_tree_file(tree_path: Path, *, fast_batch: bool) -> tuple[bool, bool]:
    """Return ``(valid, corrupt)`` for ``index/structure-tree.json``."""
    if not tree_path.is_file():
        return False, False
    try:
        st = tree_path.stat()
        if st.st_size <= 0:
            return False, True
        ck = (str(tree_path), int(st.st_mtime_ns), int(st.st_size), "tree")
    except OSError:
        return False, True
    if fast_batch:
        return True, False
    if ck in _OCR_STRUCT_CACHE:
        return _OCR_STRUCT_CACHE[ck]
    try:
        tree_val = json.loads(tree_path.read_text(encoding="utf-8"))
        if not isinstance(tree_val, dict) or not isinstance(tree_val.get("nodes"), list):
            res = (False, True)
        else:
            res = (True, False)
    except (OSError, UnicodeDecodeError, ValueError):
        res = (False, True)
    if len(_OCR_STRUCT_CACHE) >= _OCR_CACHE_CAP:
        _OCR_STRUCT_CACHE.clear()
    _OCR_STRUCT_CACHE[ck] = res
    return res


def inspect_ocr_asset_facts(
    ocr_root: Path,
    key: str,
    *,
    pdf_path: Path | None = None,
    verify_pdf_fingerprint: bool = True,
    fast_batch: bool = False,
    strict_fingerprint: bool = False,
    check_raw_asset: bool = True,
) -> dict[str, Any]:
    """Inspect source identity, raw OCR asset, and derived artifacts as 3 explicit axes."""
    paper_dir = ocr_root / key
    meta_exists, meta = _read_ocr_meta_dict(paper_dir)
    meta_corrupt = meta_exists and meta is None
    raw_ver = meta.get("raw_version") if isinstance(meta, dict) and isinstance(meta.get("raw_version"), dict) else {}
    stored_fp = str(raw_ver.get("pdf_fingerprint") or "").strip()
    result_json_hash = str(raw_ver.get("result_json_hash") or "").strip()
    runtime_degraded = False
    derived_version_stale = False
    if isinstance(meta, dict):
        from paperforge.worker.ocr_versions import is_derived_asset_stale, is_runtime_degraded_only

        runtime_degraded = bool(is_runtime_degraded_only(meta))
        derived_version_stale = bool(is_derived_asset_stale(meta))
    derived_flag_stale = bool(
        isinstance(meta, dict) and meta.get("derived_stale") is True and not runtime_degraded
    )
    meta_status = str(meta.get("ocr_status") or "").strip().lower() if isinstance(meta, dict) else ""

    cur_fp = ""
    if pdf_path is not None and pdf_path.is_file():
        if strict_fingerprint:
            from paperforge.worker.ocr_artifacts import compute_pdf_fingerprint

            cur_fp = compute_pdf_fingerprint(pdf_path)
        else:
            cur_fp = _cached_pdf_fingerprint(pdf_path)

    # Axis 1: Source identity MUST be evaluated BEFORE derived checks so PDF replacement never masquerades as corrupt/missing.
    if stored_fp.startswith("sha256:"):
        if not verify_pdf_fingerprint:
            source_identity = "matched"
        elif cur_fp.startswith("sha256:"):
            source_identity = "matched" if cur_fp == stored_fp else "replaced"
        else:
            source_identity = "unknown"
    else:
        source_identity = "unknown"

    # Axis 2: Raw asset integrity (optional on retrieval fast-path)
    raw_asset = _inspect_raw_ocr_asset(paper_dir, meta) if check_raw_asset else "skipped"

    # Axis 3: Derived structural & display artifacts
    blocks_valid, blocks_corrupt = _inspect_blocks_file(paper_dir / "structure" / "blocks.structured.jsonl", fast_batch=fast_batch)
    tree_valid, tree_corrupt = _inspect_tree_file(paper_dir / "index" / "structure-tree.json", fast_batch=fast_batch)
    fulltext_valid = False
    for ft_cand in (paper_dir / "fulltext.md", paper_dir / "render" / "fulltext.md"):
        try:
            if ft_cand.is_file() and ft_cand.stat().st_size > 0:
                fulltext_valid = True
                break
        except OSError:
            continue

    if meta_corrupt or blocks_corrupt or tree_corrupt:
        derived_asset = "corrupt"
    elif not (blocks_valid and tree_valid and fulltext_valid):
        derived_asset = "missing"
    elif derived_flag_stale or meta_status in {"failed", "error", "done_incomplete"}:
        derived_asset = "stale"
    else:
        derived_asset = "valid"

    if source_identity == "replaced":
        usable, state = False, "pdf_replaced"
    elif derived_asset == "corrupt":
        usable, state = False, "corrupt"
    elif derived_asset == "stale":
        usable, state = False, "stale"
    elif derived_asset == "missing":
        usable, state = False, "missing"
    else:
        usable = True
        state = "fresh" if source_identity == "matched" else "unverified"

    can_rebuild_derived = bool(
        source_identity == "matched"
        and raw_asset == "valid"
        and derived_asset in {"corrupt", "stale", "missing"}
    )

    return {
        "source_identity": source_identity,
        "raw_asset": raw_asset,
        "derived_asset": derived_asset,
        "state": state,
        "usable": usable,
        "can_rebuild_derived": can_rebuild_derived,
        "runtime_degraded": runtime_degraded,
        "derived_version_stale": derived_version_stale,
        "can_upgrade_derived": bool(
            source_identity != "replaced"
            and raw_asset == "valid"
            and derived_version_stale
            and derived_asset == "valid"
        ),
        "meta_present": meta_exists,
        "blocks_valid": blocks_valid,
        "tree_valid": tree_valid,
        "fulltext_valid": fulltext_valid,
        "result_json_hash": result_json_hash,
        "pdf_fingerprint_stored": stored_fp,
        "pdf_fingerprint_current": cur_fp or ("unknown" if pdf_path is not None else "none"),
    }


def _ocr_artifact_status(
    ocr_root: Path,
    key: str,
    pdf_path: Path | None = None,
    *,
    verify_pdf_fingerprint: bool = True,
    fast_batch: bool = False,
    strict_fingerprint: bool = False,
) -> tuple[bool, str]:
    """Check OCR structural artifact existence, health, and source PDF fingerprint.

    Returns ``(usable, state)`` where ``state`` distinguishes:
    ``fresh`` | ``unverified`` | ``stale`` | ``pdf_replaced`` | ``missing`` | ``corrupt``.
    """
    facts = inspect_ocr_asset_facts(
        ocr_root,
        key,
        pdf_path=pdf_path,
        verify_pdf_fingerprint=verify_pdf_fingerprint,
        fast_batch=fast_batch,
        strict_fingerprint=strict_fingerprint,
    )
    if facts["usable"]:
        from paperforge.worker.ocr_hash import has_result_hash_pending

        if has_result_hash_pending(ocr_root / key):
            return False, "stale"
    return bool(facts["usable"]), str(facts["state"])


def get_ocr_artifact_status(
    ocr_root: Path,
    key: str,
    *,
    pdf_path: Path | None = None,
    strict_fingerprint: bool = False,
) -> tuple[bool, str]:
    """Return ``(usable, state)`` for a paper's published OCR artifacts."""
    return _ocr_artifact_status(ocr_root, key, pdf_path=pdf_path, strict_fingerprint=strict_fingerprint)


def _is_legacy_db_only_compatible(vault: Path, paper_key: str) -> bool:
    """Explicit compatibility policy: DB-only synthetic/legacy papers with no expected OCR artifacts."""
    db_path = get_memory_db_path(vault)
    if not db_path.is_file():
        return True
    try:
        conn = get_connection(db_path, read_only=True)
        try:
            tables = {
                str(r[0])
                for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
            }
            if "papers" in tables:
                cols = {str(r[1]) for r in conn.execute("PRAGMA table_info(papers)").fetchall()}
                if "fulltext_path" in cols:
                    row = conn.execute(
                        "SELECT fulltext_path FROM papers WHERE zotero_key = ? LIMIT 1",
                        (paper_key,),
                    ).fetchone()
                    if row and str(row[0] or "").strip():
                        return False
            if "meta" in tables:
                mrow = conn.execute(
                    "SELECT value FROM meta WHERE key = ? LIMIT 1",
                    (f"manifest:{paper_key}",),
                ).fetchone()
                if mrow and mrow[0]:
                    try:
                        man = json.loads(str(mrow[0]))
                        if isinstance(man, dict) and str(man.get("ocr_result_hash") or "").strip():
                            return False
                    except ValueError:
                        return False
        finally:
            conn.close()
    except Exception as exc:  # noqa: BLE001
        logger.debug("legacy DB-only policy check failed for %s: %s", paper_key, exc)
        return False
    return True


def is_ocr_dir_usable_for_blocks(
    ocr_root: Path,
    key: str,
    *,
    pdf_path: Path | None = None,
) -> tuple[bool, str]:
    """Check whether OCR dir can safely supply structured blocks (with explicit blocks-only legacy policy)."""
    paper_dir = ocr_root / key
    if not paper_dir.is_dir():
        return False, "missing"
    facts = inspect_ocr_asset_facts(ocr_root, key, pdf_path=pdf_path, strict_fingerprint=False)
    if facts["usable"]:
        return True, str(facts["state"])
    if (
        not facts["meta_present"]
        and facts["source_identity"] != "replaced"
        and facts["derived_asset"] == "missing"
        and facts["blocks_valid"]
        and not (paper_dir / "index").is_dir()
    ):
        return True, str(facts["state"])
    return False, str(facts["state"])


def is_ocr_dir_usable_for_fulltext(
    ocr_root: Path,
    key: str,
    *,
    pdf_path: Path | None = None,
) -> tuple[bool, str]:
    """Check whether OCR dir can safely supply fulltext (with explicit fulltext-only legacy policy)."""
    paper_dir = ocr_root / key
    if not paper_dir.is_dir():
        return False, "missing"
    facts = inspect_ocr_asset_facts(ocr_root, key, pdf_path=pdf_path, strict_fingerprint=False)
    if facts["usable"]:
        return True, str(facts["state"])
    if (
        not facts["meta_present"]
        and facts["source_identity"] != "replaced"
        and facts["derived_asset"] == "missing"
        and facts["fulltext_valid"]
        and not (paper_dir / "structure").is_dir()
        and not (paper_dir / "index").is_dir()
    ):
        return True, str(facts["state"])
    return False, str(facts["state"])


def is_paper_ocr_invalidated(
    vault: Path,
    paper_key: str,
    *,
    pdf_path: Path | None = None,
    allow_incomplete_no_fulltext: bool = False,
) -> tuple[bool, str]:
    """Return ``(True, state)`` when OCR assets are missing/replaced/stale/corrupt vs explicit legacy policy."""
    try:
        ocr_root = paperforge_paths(vault)["ocr"]
    except Exception:  # noqa: BLE001
        return False, "unverified"
    if not (ocr_root / paper_key).is_dir():
        if _is_legacy_db_only_compatible(vault, paper_key):
            return False, "legacy_db_only"
        return True, "missing"
    resolved_pdf = pdf_path
    if resolved_pdf is None or not resolved_pdf.is_file():
        db_path = get_memory_db_path(vault)
        if db_path.is_file():
            try:
                conn = get_connection(db_path, read_only=True)
                try:
                    row = conn.execute(
                        "SELECT pdf_path, paper_root FROM papers WHERE zotero_key = ? LIMIT 1",
                        (paper_key,),
                    ).fetchone()
                    if row:
                        entry = {"zotero_key": paper_key, "pdf_path": str(row[0] or ""), "paper_root": str(row[1] or "")}
                        resolved_pdf = _resolve_entry_pdf(vault, entry)
                finally:
                    conn.close()
            except Exception as exc:  # noqa: BLE001
                logger.debug("pdf lookup for OCR invalidation check failed for %s: %s", paper_key, exc)
    facts = inspect_ocr_asset_facts(ocr_root, paper_key, pdf_path=resolved_pdf, strict_fingerprint=False)
    if (
        allow_incomplete_no_fulltext
        and not facts["usable"]
        and facts["state"] == "missing"
        and facts["source_identity"] != "replaced"
        and facts["blocks_valid"]
        and facts["tree_valid"]
        and not facts["fulltext_valid"]
    ):
        return False, "incomplete_no_fulltext"
    return not bool(facts["usable"]), str(facts["state"])


def batch_check_ocr_invalidated(
    vault: Path,
    paper_keys: Iterable[str],
    *,
    conn: sqlite3.Connection | None = None,
    allow_incomplete_no_fulltext: bool = False,
    fast_batch: bool = False,
) -> dict[str, tuple[bool, str]]:
    """Batch version of :func:`is_paper_ocr_invalidated` using one config + DB query."""
    unique_keys = list(dict.fromkeys(str(k).strip() for k in paper_keys if str(k).strip()))
    if not unique_keys:
        return {}
    try:
        ocr_root = paperforge_paths(vault)["ocr"]
    except Exception:  # noqa: BLE001
        return {k: (False, "unverified") for k in unique_keys}

    out: dict[str, tuple[bool, str]] = {}
    existing_keys: list[str] = []
    for k in unique_keys:
        if not (ocr_root / k).is_dir():
            if _is_legacy_db_only_compatible(vault, k):
                out[k] = (False, "legacy_db_only")
            else:
                out[k] = (True, "missing")
        else:
            existing_keys.append(k)

    if not existing_keys:
        return out

    pdf_rows: dict[str, tuple[str, str]] = {}
    own_conn: sqlite3.Connection | None = None
    active_conn = conn
    try:
        if active_conn is None:
            db_path = get_memory_db_path(vault)
            if db_path.is_file():
                own_conn = get_connection(db_path, read_only=True)
                active_conn = own_conn
        if active_conn is not None:
            placeholders = ",".join("?" for _ in existing_keys)
            rows = active_conn.execute(
                f"SELECT zotero_key, pdf_path, paper_root FROM papers WHERE zotero_key IN ({placeholders})",
                existing_keys,
            ).fetchall()
            for row in rows:
                pdf_rows[str(row[0])] = (str(row[1] or ""), str(row[2] or ""))
    except Exception as exc:  # noqa: BLE001
        logger.debug("batch pdf lookup for OCR invalidation failed: %s", exc)
    finally:
        if own_conn is not None:
            own_conn.close()

    for k in existing_keys:
        resolved_pdf: Path | None = None
        if k in pdf_rows:
            raw_pdf, raw_root = pdf_rows[k]
            resolved_pdf = _resolve_entry_pdf(
                vault,
                {"zotero_key": k, "pdf_path": raw_pdf, "paper_root": raw_root},
            )
        facts = inspect_ocr_asset_facts(
            ocr_root,
            k,
            pdf_path=resolved_pdf,
            fast_batch=fast_batch,
            strict_fingerprint=False,
            check_raw_asset=False,
        )
        if (
            allow_incomplete_no_fulltext
            and not facts["usable"]
            and facts["state"] == "missing"
            and facts["source_identity"] != "replaced"
            and facts["blocks_valid"]
            and facts["tree_valid"]
            and not facts["fulltext_valid"]
        ):
            out[k] = (False, "incomplete_no_fulltext")
        else:
            out[k] = (not bool(facts["usable"]), str(facts["state"]))

    return out


def _has_fresh_ocr_artifacts(ocr_root: Path, key: str, pdf_path: Path | None = None) -> bool:
    """Return True when published OCR structural artifacts exist, are healthy, and match PDF."""
    fresh, _ = _ocr_artifact_status(ocr_root, key, pdf_path=pdf_path)
    return fresh


def _ocr_result_hash_from_meta(ocr_root: Path, key: str) -> str:
    """Extract ``raw_version.result_json_hash`` from ``meta.json`` when present."""
    _exists, meta = _read_ocr_meta_dict(ocr_root / key)
    if not isinstance(meta, dict):
        return ""
    raw_ver = meta.get("raw_version")
    if isinstance(raw_ver, dict):
        return str(raw_ver.get("result_json_hash") or "").strip()
    return ""


def _published_ocr_result_hash(ocr_root: Path, key: str) -> tuple[str, bool]:
    """Return ``(canonical_ocr_result_hash, is_pending)`` matching ``materialization.published_identity_hash``."""
    paper_dir = ocr_root / key
    if (paper_dir / "index" / "result-hash.pending").is_file():
        return "", True
    rp = paper_dir / "index" / "result-hash.txt"
    if rp.is_file():
        try:
            return rp.read_text(encoding="utf-8").strip(), False
        except OSError:
            return "", False
    try:
        from paperforge.worker.ocr_hash import compute_ocr_result_hash

        digest = compute_ocr_result_hash(paper_dir)
        return str(digest or "").strip(), False
    except Exception:  # noqa: BLE001
        return "", False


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


def _compat_state_str(compat_val: Any) -> str:
    if isinstance(compat_val, bool):
        return "compatible" if compat_val else "incompatible"
    s = str(compat_val or "").strip().lower()
    if s in {"compatible", "incompatible", "unknown"}:
        return s
    return "unknown"


def _assess_vector_compat(vault: Path) -> tuple[str, tuple[str, ...], bool, str, str]:
    """Fail-closed observation of vector substrate compatibility (model/endpoint/dimension).

    Returns ``(state, reason_codes, has_any_rows, stored_model, current_model)`` where
    ``state`` is ``compatible`` | ``incompatible`` | ``unknown``.
    """
    try:
        from paperforge.embedding.substrate import assess_vector_substrate

        sub = assess_vector_substrate(vault)
        state = "incompatible" if (sub.identity_changed or sub.layout_incompatible) else "compatible"
        return (
            state,
            sub.reason_codes,
            sub.has_any_rows,
            sub.stored_model,
            sub.current_model,
        )
    except (ConfigError, OSError, RuntimeError, ValueError, sqlite3.Error) as exc:
        logger.warning("vector substrate check failed (fail-closed): %s", exc)
        return "unknown", ("vector.substrate_check_failed",), True, "", ""


def _normalize_scope_keys(keys: list[str] | tuple[str, ...] | set[str] | None) -> list[str] | None:
    """Normalize an optional per-paper scope to a sorted key list (``None`` = whole vault)."""
    if keys is None:
        return None
    return sorted({str(k).strip() for k in keys if str(k).strip()})


def _scope_placeholders(scope: list[str] | None) -> str:
    return "" if not scope else ",".join(["?"] * len(scope))


def observe_vault_vector_truth(
    vault: Path,
    *,
    require_unit_join: bool = True,
    keys: list[str] | tuple[str, ...] | set[str] | None = None,
) -> dict[str, Any]:
    """Observe real per-paper vector coverage & generation validity from ``paperforge.db``.

    Never trusts bare ``vec_*_meta`` rows as proof of valid vectors: verifies
    backing rows in sqlite-vec shadow ``*_rowids`` tables, live ``body_units`` /
    ``object_units`` membership, ``lineage`` vs ``manifest`` generation match,
    and vector substrate identity compatibility.

    ``keys`` optionally bounds per-paper SQL to the requested papers (planner
    scope); substrate globals are always observed vault-wide. ``None`` keeps
    the legacy whole-vault observation.
    """
    scope = _normalize_scope_keys(keys)
    if scope is not None and len(scope) > 900:
        scope = None  # ponytail: huge explicit scope falls back to whole-vault scan; chunked IN-lists if this ever triggers
    if scope is not None and not scope:
        base = _assess_vector_compat(vault)
        return {
            "compat_state": _compat_state_str(base[0]),
            "reasons": tuple(base[1]),
            "has_any_rows": bool(base[2]),
            "stored_model": str(base[3] or ""),
            "current_model": str(base[4] or ""),
            "papers": {},
        }
    raw_compat = _assess_vector_compat(vault)
    compat_state = _compat_state_str(raw_compat[0])
    vec_reasons = tuple(raw_compat[1])
    vec_has_rows = bool(raw_compat[2])
    stored_model = str(raw_compat[3] or "")
    current_model = str(raw_compat[4] or "")
    ph = _scope_placeholders(scope)

    db_path = get_memory_db_path(vault)
    if not db_path.is_file():
        return {
            "compat_state": compat_state,
            "reasons": vec_reasons,
            "has_any_rows": vec_has_rows,
            "stored_model": stored_model,
            "current_model": current_model,
            "papers": {},
        }

    expected_body: dict[str, int] = {}
    expected_obj: dict[str, int] = {}
    meta_body: dict[str, int] = {}
    meta_obj: dict[str, int] = {}
    valid_body_units: dict[str, int] = {}
    valid_obj_units: dict[str, int] = {}
    manifests: dict[str, dict[str, Any]] = {}
    vec_lineage: dict[str, dict[str, str]] = {}
    build_state: dict[str, str] = {}

    conn = get_connection(db_path, read_only=True)
    try:
        tables = {
            str(row[0])
            for row in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            ).fetchall()
        }
        if "body_units" in tables:
            sql = "SELECT paper_id, COUNT(*) FROM body_units WHERE indexable = 1"
            params: list[str] = []
            if scope is not None:
                sql += f" AND paper_id IN ({ph})"
                params.extend(scope)
            sql += " GROUP BY paper_id"
            for paper_id, cnt in conn.execute(sql, params).fetchall():
                expected_body[str(paper_id)] = int(cnt or 0)
        if "object_units" in tables:
            sql = "SELECT paper_id, COUNT(*) FROM object_units WHERE indexable = 1"
            params = []
            if scope is not None:
                sql += f" AND paper_id IN ({ph})"
                params.extend(scope)
            sql += " GROUP BY paper_id"
            for paper_id, cnt in conn.execute(sql, params).fetchall():
                expected_obj[str(paper_id)] = int(cnt or 0)

        if "vec_body_meta" in tables:
            sql = "SELECT paper_id, COUNT(*) FROM vec_body_meta WHERE unit_id <> ''"
            params = []
            if scope is not None:
                sql += f" AND paper_id IN ({ph})"
                params.extend(scope)
            sql += " GROUP BY paper_id"
            for paper_id, cnt in conn.execute(sql, params).fetchall():
                meta_body[str(paper_id)] = int(cnt or 0)
        if "vec_objects_meta" in tables:
            sql = "SELECT paper_id, COUNT(*) FROM vec_objects_meta WHERE unit_id <> ''"
            params = []
            if scope is not None:
                sql += f" AND paper_id IN ({ph})"
                params.extend(scope)
            sql += " GROUP BY paper_id"
            for paper_id, cnt in conn.execute(sql, params).fetchall():
                meta_obj[str(paper_id)] = int(cnt or 0)

        # Require real sqlite-vec shadow rowid backing; bare metadata is NOT valid vectors.
        if {"vec_body_meta", "vec_body_rowids", "body_units"} <= tables:
            sql_body = (
                "SELECT m.paper_id, COUNT(DISTINCT m.unit_id) "
                "FROM vec_body_meta m "
                "JOIN vec_body_rowids vr ON vr.rowid = m.rowid "
                + (
                    "JOIN body_units b ON b.unit_id = m.unit_id AND b.paper_id = m.paper_id AND b.indexable = 1 "
                    if require_unit_join
                    else ""
                )
                + "WHERE m.unit_id <> ''"
            )
            params = []
            if scope is not None:
                sql_body += f" AND m.paper_id IN ({ph})"
                params.extend(scope)
            sql_body += " GROUP BY m.paper_id"
            for paper_id, cnt in conn.execute(sql_body, params).fetchall():
                valid_body_units[str(paper_id)] = int(cnt or 0)

        if {"vec_objects_meta", "vec_objects_rowids", "object_units"} <= tables:
            sql_obj = (
                "SELECT m.paper_id, COUNT(DISTINCT m.unit_id) "
                "FROM vec_objects_meta m "
                "JOIN vec_objects_rowids vr ON vr.rowid = m.rowid "
                + (
                    "JOIN object_units o ON o.unit_id = m.unit_id AND o.paper_id = m.paper_id AND o.indexable = 1 "
                    if require_unit_join
                    else ""
                )
                + "WHERE m.unit_id <> ''"
            )
            params = []
            if scope is not None:
                sql_obj += f" AND m.paper_id IN ({ph})"
                params.extend(scope)
            sql_obj += " GROUP BY m.paper_id"
            for paper_id, cnt in conn.execute(sql_obj, params).fetchall():
                valid_obj_units[str(paper_id)] = int(cnt or 0)

        if "build_state" in tables:
            for k_row, v_row in conn.execute("SELECT key, value FROM build_state").fetchall():
                build_state[str(k_row)] = str(v_row or "")

        if "meta" in tables:
            if scope is None:
                man_rows = conn.execute(
                    "SELECT key, value FROM meta WHERE key LIKE 'manifest:%'"
                ).fetchall()
            else:
                man_rows = conn.execute(
                    f"SELECT key, value FROM meta WHERE key LIKE 'manifest:%' AND key IN ({_scope_placeholders([f'manifest:{k}' for k in scope])})",
                    [f"manifest:{k}" for k in scope],
                ).fetchall()
            for k_row, v_row in man_rows:
                pid = str(k_row).removeprefix("manifest:")
                try:
                    parsed = json.loads(str(v_row or ""))
                    if isinstance(parsed, dict):
                        manifests[pid] = parsed
                except ValueError:
                    continue

        if "lineage" in tables:
            sql = (
                "SELECT paper_id, COALESCE(identity,''), COALESCE(derived_from,''), COALESCE(embedding_identity,'') "
                "FROM lineage WHERE layer = 'vector'"
            )
            params = []
            if scope is not None:
                sql += f" AND paper_id IN ({ph})"
                params.extend(scope)
            for pid, ident, d_from, emb_id in conn.execute(sql, params).fetchall():
                vec_lineage[str(pid)] = {
                    "identity": str(ident),
                    "derived_from": str(d_from),
                    "embedding_identity": str(emb_id),
                }
    finally:
        conn.close()

    bs_model = stored_model or build_state.get("model", "")
    bs_endpoint = build_state.get("vector_provider_endpoint", "")
    bs_dim = build_state.get("vector_dimension", "")
    fallback_vec_id = (
        f"{bs_model}@{bs_endpoint}:{bs_dim}".strip("@:")
        if (bs_model or bs_endpoint or bs_dim)
        else ""
    )

    all_keys = (
        set(expected_body)
        | set(expected_obj)
        | set(meta_body)
        | set(meta_obj)
        | set(manifests)
        | set(vec_lineage)
    )
    papers: dict[str, dict[str, Any]] = {}
    for pid in all_keys:
        exp_b = expected_body.get(pid, 0)
        exp_o = expected_obj.get(pid, 0)
        meta_cnt = meta_body.get(pid, 0) + meta_obj.get(pid, 0)
        man = manifests.get(pid, {})
        lin = vec_lineage.get(pid, {})
        ret_id = str(man.get("retrieval_identity") or "")
        ocr_hash = str(man.get("ocr_result_hash") or "")
        lin_derived = str(lin.get("derived_from") or "")
        lineage_stale = bool(
            lin_derived
            and lin_derived != "legacy-fulltext-v1"
            and ret_id
            and lin_derived != ret_id
        )
        if lineage_stale:
            lineage_state = "stale"
        elif lin_derived == "legacy-fulltext-v1" or (lin_derived and ret_id and lin_derived == ret_id):
            lineage_state = "current"
        else:
            lineage_state = "unverified"

        if compat_state != "compatible" or lineage_stale:
            val_b = 0
            val_o = 0
            body_sem_ready = False
            obj_sem_ready = False
            sem_ready = False
        else:
            val_b = valid_body_units.get(pid, 0)
            val_o = valid_obj_units.get(pid, 0)
            # A paper whose only embeddable content is figure/table captions
            # (no body units) is body-ready by vacuity: objects carry the check.
            body_sem_ready = bool((exp_b > 0 and val_b >= exp_b) or (exp_b == 0 and exp_o > 0))
            obj_sem_ready = bool(exp_o == 0 or val_o >= exp_o)
            sem_ready = bool(body_sem_ready and obj_sem_ready)

        semantic_verified = bool(sem_ready and lineage_state == "current")
        if compat_state != "compatible" or lineage_stale:
            semantic_compatibility_mode = "stale"
        elif sem_ready and lineage_state == "current":
            semantic_compatibility_mode = "verified"
        elif sem_ready and lineage_state == "unverified":
            semantic_compatibility_mode = "legacy_unverified"
        else:
            semantic_compatibility_mode = "missing"

        papers[pid] = {
            "expected_unit_count": exp_b,
            "expected_object_count": exp_o,
            "vector_metadata_count": meta_cnt,
            "valid_body_units": val_b,
            "valid_object_units": val_o,
            "valid_vector_count": val_b + val_o,
            "body_semantic_ready": body_sem_ready,
            "object_semantic_ready": obj_sem_ready,
            "semantic_ready": sem_ready,
            "semantic_verified": semantic_verified,
            "semantic_compatibility_mode": semantic_compatibility_mode,
            "lineage_stale": lineage_stale,
            "lineage_state": lineage_state,
            "vector_identity": lin.get("embedding_identity") or fallback_vec_id,
            "index_generation": ret_id or ocr_hash,
            "manifest_ocr_hash": ocr_hash,
        }

    return {
        "compat_state": compat_state,
        "reasons": vec_reasons,
        "has_any_rows": vec_has_rows,
        "stored_model": stored_model,
        "current_model": current_model,
        "papers": papers,
    }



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


def _plan_index_run_from_items(
    vault: Path,
    target_items: list[dict[str, Any]],
    *,
    scope_kind: str,
    strict_fingerprint: bool = True,
) -> dict[str, Any]:
    """Build the incremental index plan from already-extracted canonical items.

    Shares one extraction/validation with the lock-held run path so a scoped
    run reads ``formal-library.json`` once; authorization binding, provider
    labels, and strict uncached fingerprinting are unchanged.
    """
    ocr_root = paperforge_paths(vault)["ocr"]
    vec_truth = observe_vault_vector_truth(
        vault,
        require_unit_join=True,
        keys=None
        if scope_kind == "all"
        else [str(e.get("zotero_key") or "") for e in target_items],
    )
    db_papers = vec_truth["papers"]
    compat_state = str(vec_truth["compat_state"])
    vec_reasons = list(vec_truth["reasons"])
    vec_has_rows = bool(vec_truth["has_any_rows"])
    stored_model = str(vec_truth["stored_model"] or "")
    current_model = str(vec_truth["current_model"] or "")

    effective_ocr_provider = _resolve_effective_ocr_provider(vault)
    ocr_configured = (effective_ocr_provider == "native_pdf") or _is_ocr_configured()
    embedding_configured = _is_embedding_configured(vault)
    ocr_is_remote = effective_ocr_provider != "native_pdf"
    embed_is_remote = embedding_configured and _is_embedding_remote(vault)
    ocr_provider_label, embedding_provider_label = _resolve_provider_labels(vault)
    auth_ctx = _resolve_auth_binding_context(vault)
    vector_rebuild_required = bool(
        embedding_configured and vec_has_rows and compat_state == "incompatible"
    )
    vector_substrate_unknown = bool(embedding_configured and compat_state == "unknown")

    no_pdf_keys: list[str] = []
    pdf_file_missing_keys: list[str] = []
    no_embeddable_keys: list[str] = []
    needs_ocr_keys: list[str] = []
    needs_derived_rebuild_keys: list[str] = []
    skip_ocr_keys: list[str] = []
    pdf_replaced_keys: list[str] = []
    unverified_ocr_keys: list[str] = []
    corrupt_ocr_keys: list[str] = []
    stale_ocr_keys: list[str] = []
    unverified_lineage_keys: list[str] = []
    needs_memory_keys: list[str] = []
    needs_embed_keys: list[str] = []
    already_indexed_keys: list[str] = []
    target_fingerprints: dict[str, dict[str, Any]] = {}
    papers: list[dict[str, Any]] = []
    needs_ocr_pages = 0

    for entry in target_items:
        key = str(entry.get("zotero_key") or "")
        if not key:
            continue
        has_pdf = bool(entry.get("has_pdf")) or bool(str(entry.get("pdf_path") or "").strip())
        ocr_status = str(entry.get("ocr_status") or "")
        pdf_path = _resolve_entry_pdf(vault, entry) if has_pdf else None
        ocr_facts = inspect_ocr_asset_facts(
            ocr_root,
            key,
            pdf_path=pdf_path,
            strict_fingerprint=strict_fingerprint,
        )
        ocr_usable = bool(ocr_facts["usable"])
        ocr_state = str(ocr_facts["state"])
        can_rebuild_derived = bool(ocr_facts["can_rebuild_derived"])
        cur_pdf_fp = (
            str(ocr_facts["pdf_fingerprint_current"])
            if (pdf_path is not None and pdf_path.is_file())
            else ("none" if not has_pdf else "unknown")
        )

        if ocr_state == "pdf_replaced":
            pdf_replaced_keys.append(key)
        elif ocr_state == "unverified":
            unverified_ocr_keys.append(key)
        elif ocr_state == "corrupt":
            corrupt_ocr_keys.append(key)
        elif ocr_state == "stale":
            stale_ocr_keys.append(key)

        pt = db_papers.get(key, {})
        expected_unit_count = int(pt.get("expected_unit_count", 0) or 0)
        vector_metadata_count = int(pt.get("vector_metadata_count", 0) or 0)
        valid_vector_count = int(pt.get("valid_vector_count", 0) or 0)
        semantic_ready = bool(pt.get("semantic_ready", False))
        lineage_stale = bool(pt.get("lineage_stale", False))
        lineage_state = str(pt.get("lineage_state") or "unverified")
        manifest_ocr_hash = str(pt.get("manifest_ocr_hash") or "")
        pub_ocr_hash, pub_pending = _published_ocr_result_hash(ocr_root, key) if ocr_usable else ("", False)
        if pub_pending and ocr_facts["source_identity"] == "matched" and ocr_facts["raw_asset"] == "valid":
            # A failed worker may leave all derived files present but unpublished.
            # Memory refuses that snapshot; retry the local publisher instead.
            can_rebuild_derived = True
        ocr_hash_mismatch = bool(
            ocr_usable
            and (
                pub_pending
                or (pub_ocr_hash and manifest_ocr_hash and pub_ocr_hash != manifest_ocr_hash)
            )
        )
        expected_object_count_pt = int(pt.get("expected_object_count", 0) or 0)
        expected_total = expected_unit_count + expected_object_count_pt
        # Retrieval content = body units OR object (figure/table) units: a paper
        # whose only embeddable text is its captions is still searchable.
        retrieval_current = bool(
            ocr_usable and expected_total > 0 and not ocr_hash_mismatch and not lineage_stale
        )
        no_embeddable = _is_no_embeddable_content(
            ocr_usable=ocr_usable,
            expected_total=expected_total,
            manifest_ocr_hash=manifest_ocr_hash,
            published_ocr_hash=pub_ocr_hash,
            ocr_hash_pending=pub_pending,
            lineage_stale=lineage_stale,
        )
        if no_embeddable:
            no_embeddable_keys.append(key)
        effective_semantic_ready = bool(ocr_usable and retrieval_current and semantic_ready)
        effective_semantic_verified = bool(effective_semantic_ready and lineage_state == "current")
        if compat_state != "compatible" or lineage_stale or ocr_hash_mismatch or not ocr_usable:
            effective_compat_mode = (
                "stale"
                if (vector_metadata_count > 0 or lineage_stale or ocr_hash_mismatch or compat_state != "compatible")
                else "missing"
            )
        elif effective_semantic_verified:
            effective_compat_mode = "verified"
        elif effective_semantic_ready:
            effective_compat_mode = "legacy_unverified"
            unverified_lineage_keys.append(key)
        else:
            effective_compat_mode = "missing"
        effective_valid_vecs = valid_vector_count if effective_semantic_ready else 0

        pages = 0
        # A PDF flag/path whose file is absent on disk must not promise an OCR
        # upload: with no usable (or locally rebuildable) OCR there is nothing
        # to process, so settle it like a paper without a PDF and say why.
        pdf_file_missing = bool(
            has_pdf
            and str(entry.get("pdf_path") or "").strip()
            and (pdf_path is None or not pdf_path.is_file())
            and not ocr_usable
            and not can_rebuild_derived
        )
        if pdf_file_missing:
            pdf_file_missing_keys.append(key)
        if not has_pdf or pdf_file_missing:
            current_status = "no_pdf"
            no_pdf_keys.append(key)
        elif not ocr_usable or (pub_pending and can_rebuild_derived):
            # P0-01: Upstream asset invalidation MUST win over stale downstream DB rows.
            if ocr_state in {"pdf_replaced", "corrupt", "stale"} or can_rebuild_derived:
                current_status = "needs_repair"
            else:
                current_status = derive_paper_index_status(
                    has_pdf=True,
                    has_ocr=False,
                    body_units_count=0,
                    valid_vector_count=0,
                    ocr_status=ocr_status,
                )
            # P0-R4 / P1-R2: Only recover locally when source PDF matched AND raw OCR integrity verified.
            if can_rebuild_derived:
                needs_derived_rebuild_keys.append(key)
            else:
                needs_ocr_keys.append(key)
                pages = _estimate_pdf_pages(pdf_path)
                needs_ocr_pages += pages
            needs_memory_keys.append(key)
            if embedding_configured:
                needs_embed_keys.append(key)
        else:
            skip_ocr_keys.append(key)
            current_status = derive_paper_index_status(
                has_pdf=True,
                has_ocr=True,
                body_units_count=expected_total if retrieval_current else 0,
                valid_vector_count=effective_valid_vecs,
                ocr_status=ocr_status,
            )
            if (
                current_status == "indexed"
                and retrieval_current
                and effective_semantic_ready
                and compat_state == "compatible"
                and not vector_rebuild_required
            ):
                already_indexed_keys.append(key)
            elif no_embeddable:
                pass  # memory is current and yielded nothing embeddable: terminal, nothing to do
            else:
                if not retrieval_current:
                    needs_memory_keys.append(key)
                if embedding_configured and (
                    not effective_semantic_ready
                    or vector_rebuild_required
                    or compat_state != "compatible"
                ):
                    needs_embed_keys.append(key)

        if (
            key in needs_ocr_keys
            or key in needs_derived_rebuild_keys
            or key in needs_memory_keys
            or key in needs_embed_keys
        ):
            target_fingerprints[key] = {
                "pdf_fingerprint": cur_pdf_fp,
                "ocr_hash": pub_ocr_hash or _ocr_result_hash_from_meta(ocr_root, key),
                "index_generation": str(pt.get("index_generation") or ""),
                "expected_unit_count": expected_unit_count,
                "expected_object_count": int(pt.get("expected_object_count", 0) or 0),
            }

        papers.append(
            {
                "key": key,
                "title": str(entry.get("title") or key),
                "has_pdf": has_pdf,
                "pdf_file_missing": pdf_file_missing,
                "current_status": current_status,
                "ocr_asset_state": ocr_state,
                "published_ocr_hash": pub_ocr_hash,
                "ocr_publish_pending": pub_pending,
                "source_identity": str(ocr_facts["source_identity"]),
                "raw_asset_state": str(ocr_facts["raw_asset"]),
                "derived_asset_state": str(ocr_facts["derived_asset"]),
                "can_rebuild_derived": can_rebuild_derived,
                "expected_unit_count": expected_unit_count,
                "expected_object_count": int(pt.get("expected_object_count", 0) or 0),
                "vector_metadata_count": vector_metadata_count,
                "valid_body_units": int(pt.get("valid_body_units", 0) or 0) if ocr_usable else 0,
                "valid_object_units": int(pt.get("valid_object_units", 0) or 0) if ocr_usable else 0,
                "valid_vector_count": effective_valid_vecs,
                "body_semantic_ready": bool(pt.get("body_semantic_ready", False)) and ocr_usable,
                "object_semantic_ready": bool(pt.get("object_semantic_ready", False)) and ocr_usable,
                "semantic_ready": effective_semantic_ready,
                "semantic_verified": effective_semantic_verified,
                "semantic_compatibility_mode": effective_compat_mode,
                "lineage_state": lineage_state,
                "vector_identity": str(pt.get("vector_identity") or ""),
                "index_generation": str(pt.get("index_generation") or ""),
                "needs_ocr": key in needs_ocr_keys,
                "needs_derived_rebuild": key in needs_derived_rebuild_keys,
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
        if ocr_is_remote:
            disclosure_parts.append(
                f"将上传 {len(needs_ocr_keys)} 篇需解析 PDF（共 {needs_ocr_pages} 页）至 {ocr_provider_label}"
                + (f"（含 {len(pdf_replaced_keys)} 篇源 PDF 已更新）" if pdf_replaced_keys else "")
                + (f"；已有 OCR 产物的 {len(skip_ocr_keys)} 篇将跳过 OCR 计费" if skip_ocr_keys else "")
                + "。"
            )
        else:
            disclosure_parts.append(
                f"将本地离线解析 {len(needs_ocr_keys)} 篇 PDF（共 {needs_ocr_pages} 页，{ocr_provider_label}，0 云端上传）"
                + (f"（含 {len(pdf_replaced_keys)} 篇源 PDF 已更新）" if pdf_replaced_keys else "")
                + "。"
            )
    else:
        disclosure_parts.append("本次无需上传 PDF 至 OCR 服务商，仅执行本地结构化/向量增量补齐。")
    if needs_derived_rebuild_keys:
        disclosure_parts.append(
            f"其中 {len(needs_derived_rebuild_keys)} 篇保留完整原始 OCR 数据，将本地免费重建派生结构（0 OCR 费用）。"
        )
    if needs_embed_keys and embedding_configured:
        if embed_is_remote:
            disclosure_parts.append(f"文本单元将发送至语义服务「{embedding_provider_label}」生成向量。")
        else:
            disclosure_parts.append(f"文本单元将在本地使用「{embedding_provider_label}」生成向量（0 云端上传）。")
    if vector_rebuild_required:
        disclosure_parts.append(
            f"检测到向量模型变化（{stored_model or '?'} → {current_model or '?'}），"
            "请运行全库 `embed rebuild` 或全量 `index --all` 以避免混用不同维度向量。"
        )
    if vector_substrate_unknown:
        disclosure_parts.append("向量基底兼容性检查失败，本次将阻止未经验证的向量写入，仅保留全文索引。")

    plan_out: dict[str, Any] = {
        "scope_kind": scope_kind,
        "selected_keys": sorted(p["key"] for p in papers),
        "vault_id": auth_ctx["vault_id"],
        "config_version_hash": auth_ctx["config_version_hash"],
        "total_selected": len(papers),
        "needs_ocr_keys": needs_ocr_keys,
        "needs_derived_rebuild_keys": needs_derived_rebuild_keys,
        "skip_ocr_keys": skip_ocr_keys,
        "pdf_replaced_keys": pdf_replaced_keys,
        "unverified_ocr_keys": unverified_ocr_keys,
        "corrupt_ocr_keys": corrupt_ocr_keys,
        "stale_ocr_keys": stale_ocr_keys,
        "unverified_lineage_keys": unverified_lineage_keys,
        "needs_memory_keys": needs_memory_keys,
        "needs_embed_keys": needs_embed_keys,
        "already_indexed_keys": already_indexed_keys,
        "no_pdf_keys": no_pdf_keys,
        "pdf_file_missing_keys": pdf_file_missing_keys,
        "no_embeddable_keys": no_embeddable_keys,
        "needs_ocr_pages": needs_ocr_pages,
        "ocr_provider": effective_ocr_provider,
        "ocr_configured": ocr_configured,
        "embedding_configured": embedding_configured,
        "requires_remote_upload": bool(
            (needs_ocr_keys and ocr_is_remote) or (needs_embed_keys and embed_is_remote)
        ),
        "ocr_provider_label": ocr_provider_label,
        "ocr_endpoint": auth_ctx["ocr_endpoint"],
        "ocr_model": auth_ctx["ocr_model"],
        "embedding_provider_label": embedding_provider_label,
        "embedding_endpoint": auth_ctx["embedding_endpoint"],
        "embedding_model": auth_ctx["embedding_model"],
        "embedding_dimensions": auth_ctx["embedding_dimensions"],
        "target_fingerprints": target_fingerprints,
        "vector_substrate_state": compat_state,
        "vector_substrate_compatible": compat_state == "compatible",
        "vector_substrate_reasons": vec_reasons,
        "vector_rebuild_required": vector_rebuild_required,
        "target_status": target_status,
        "target_label": target_label,
        "degraded_to_ocr_only": not embedding_configured,
        "upload_disclosure": " ".join(disclosure_parts),
        "papers": papers,
    }
    plan_out["plan_token"] = compute_plan_token(plan_out)
    return plan_out


def plan_index_run(
    vault: Path,
    keys: list[str] | None = None,
    *,
    strict_fingerprint: bool = True,
) -> dict[str, Any]:
    """Compute a dry-run incremental indexing plan without mutating disk or DB.

    Asset validity gate runs strictly BEFORE product-status skip checks so replaced
    PDFs or corrupt/stale OCR assets invalidate downstream memory/vectors even
    when stale rows still sit in SQLite.
    """
    _, target_items = _extract_index_items(vault, keys)
    return _plan_index_run_from_items(
        vault,
        target_items,
        scope_kind="all" if keys is None else "papers",
        strict_fingerprint=strict_fingerprint,
    )


def compute_plan_token(plan: dict[str, Any]) -> str:
    """Compute a deterministic TOCTOU-integrity token bound to vault, scope, endpoints, models, and pending fingerprints."""
    raw_fps = plan.get("target_fingerprints") or {}
    sorted_fps = {str(k): raw_fps[k] for k in sorted(raw_fps)} if isinstance(raw_fps, dict) else {}
    payload = {
        "vault_id": str(plan.get("vault_id") or ""),
        "config_version_hash": str(plan.get("config_version_hash") or ""),
        "scope_kind": str(plan.get("scope_kind") or "all"),
        "selected_keys": sorted(str(k) for k in (plan.get("selected_keys") or [])),
        "needs_ocr_keys": sorted(str(k) for k in (plan.get("needs_ocr_keys") or [])),
        "needs_derived_rebuild_keys": sorted(str(k) for k in (plan.get("needs_derived_rebuild_keys") or [])),
        "needs_memory_keys": sorted(str(k) for k in (plan.get("needs_memory_keys") or [])),
        "needs_embed_keys": sorted(str(k) for k in (plan.get("needs_embed_keys") or [])),
        "needs_ocr_pages": int(plan.get("needs_ocr_pages") or 0),
        "ocr_provider_label": str(plan.get("ocr_provider_label") or ""),
        "ocr_endpoint": str(plan.get("ocr_endpoint") or ""),
        "ocr_model": str(plan.get("ocr_model") or ""),
        "embedding_provider_label": str(plan.get("embedding_provider_label") or ""),
        "embedding_endpoint": str(plan.get("embedding_endpoint") or ""),
        "embedding_model": str(plan.get("embedding_model") or ""),
        "embedding_dimensions": str(plan.get("embedding_dimensions") or ""),
        "vector_rebuild_required": bool(plan.get("vector_rebuild_required")),
        "target_fingerprints": sorted_fps,
    }
    digest = hashlib.sha256(
        json.dumps(payload, sort_keys=True, ensure_ascii=False).encode("utf-8")
    ).hexdigest()[:16]
    return f"pfplan:{digest}"


def _ocr_failure_reasons(vault: Path, keys: Any) -> dict[str, str]:
    """Best-effort per-key OCR failure reason from each paper's ``meta.json``."""
    reasons: dict[str, str] = {}
    try:
        ocr_root = paperforge_paths(vault)["ocr"]
    except Exception:  # noqa: BLE001
        return reasons
    for key in sorted(keys):
        try:
            meta = json.loads((ocr_root / key / "meta.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not isinstance(meta, dict):
            continue
        msg = str(meta.get("error") or meta.get("last_error") or "").strip()
        if msg:
            reasons[key] = msg
    return reasons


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


def _run_default_derived_rebuild_stage(vault: Path, target_keys: list[str], hooks: Any) -> dict[str, Any]:
    """Locally rebuild derived OCR artifacts from intact raw OCR data (0 remote API calls)."""
    from paperforge.worker.ocr_rebuild import run_derived_rebuild_for_keys

    progress_seen: list[str] = []

    def _on_progress(key: str, _res: dict[str, Any] | None = None) -> None:
        progress_seen.append(key)
        if hooks is not None and hooks.progress is not None:
            hooks.progress(len(progress_seen), len(target_keys), key)

    res = run_derived_rebuild_for_keys(
        vault,
        list(target_keys),
        on_progress=_on_progress,
        stop_check=hooks.is_stopped if hooks is not None else None,
    )
    succeeded = sorted(str(k) for k in (res.get("success_keys") or []))
    failed = sorted(set(target_keys) - set(succeeded))
    return {"ok": len(failed) == 0, "succeeded": succeeded, "failed": failed, "raw": res}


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
    res: dict[str, Any] = {"ok": ok, "rc": rc, "succeeded": sorted(succeeded), "failed": sorted(failed)}
    err = getattr(pf_res, "error", None) if pf_res is not None else None
    if err is not None and not ok:
        code = getattr(err, "code", "")
        res["error"] = {
            "code": str(getattr(code, "value", code) or ""),
            "message": str(getattr(err, "message", "") or ""),
        }
    return res


def _ocr_controller_lock_active(vault: Path) -> bool:
    """Return True if an independent OCR controller currently holds ``controller.lock``."""
    lock_path = paperforge_paths(vault)["ocr"] / "controller.lock"
    try:
        if lock_path.is_file() and (time.time() - lock_path.stat().st_mtime) <= 30.0:
            return True
    except OSError:
        return False
    return False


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
    *,
    derived_succeeded: set[str] | None = None,
    derived_failed: set[str] | None = None,
    embed_blocked: set[str] | None = None,
    cancelled: bool = False,
    cancelled_stage: str | None = None,
    lock_blocked: bool = False,
    writer_busy: bool = False,
    embedding_skipped_unconfigured: bool = False,
    pdf_by_key: dict[str, Path | None] | None = None,
) -> tuple[list[str], list[str], dict[str, str], dict[str, str], list[str]]:
    """Settle outcomes and detect changes in the observed asset state independently."""
    blocked_embed_set = set(embed_blocked or ())
    der_succ_set = set(derived_succeeded or ())
    der_fail_set = set(derived_failed or ())
    ocr_root = paperforge_paths(vault)["ocr"]
    _settle_scope = None if str(plan.get("scope_kind") or "all") == "all" else list(plan.get("selected_keys") or [])
    vec_truth = observe_vault_vector_truth(vault, require_unit_join=True, keys=_settle_scope)
    db_papers = vec_truth["papers"]
    compat_ok = str(vec_truth.get("compat_state") or "") == "compatible"

    resolved_pdfs = dict(pdf_by_key or {})
    if not resolved_pdfs:
        try:
            idx_items, _ = _extract_index_items(vault, None)
            for it in idx_items:
                zk = str(it.get("zotero_key") or "")
                if zk:
                    resolved_pdfs[zk] = _resolve_entry_pdf(vault, it) if it.get("has_pdf") or it.get("pdf_path") else None
        except Exception:  # noqa: BLE001
            resolved_pdfs = {}

    needs_ocr_set = set(plan.get("needs_ocr_keys") or [])
    needs_pending_set = (
        needs_ocr_set
        | set(plan.get("needs_derived_rebuild_keys") or [])
        | set(plan.get("needs_memory_keys") or [])
        | set(plan.get("needs_embed_keys") or [])
    )
    already_set = set(plan.get("already_indexed_keys") or [])
    no_pdf_set = set(plan.get("no_pdf_keys") or [])
    embedding_configured = bool(plan.get("embedding_configured"))

    outcomes_by_key: dict[str, str] = {}
    final_status_by_key: dict[str, str] = {}
    changed_keys: list[str] = []
    unverified_asset_failed: set[str] = set()
    writer_busy_partial: set[str] = set()
    for paper in plan["papers"]:
        key = paper["key"]
        ocr_usable, ocr_state = _ocr_artifact_status(
            ocr_root,
            key,
            pdf_path=resolved_pdfs.get(key),
            strict_fingerprint=True,
        )
        has_ocr_now = bool(ocr_usable)
        pt = db_papers.get(key, {})
        expected_total_real = int(pt.get("expected_unit_count", 0) or 0) + int(
            pt.get("expected_object_count", 0) or 0
        )
        has_mem_real = expected_total_real > 0
        sem_ready_real = bool(pt.get("semantic_ready", False))
        lineage_stale = bool(pt.get("lineage_stale", False))
        manifest_ocr_hash = str(pt.get("manifest_ocr_hash") or "")
        pub_ocr_hash, pub_pending = _published_ocr_result_hash(ocr_root, key) if ocr_usable else ("", False)
        ocr_hash_mismatch = bool(
            ocr_usable
            and (
                pub_pending
                or (pub_ocr_hash and manifest_ocr_hash and pub_ocr_hash != manifest_ocr_hash)
            )
        )
        retrieval_current = bool(has_ocr_now and has_mem_real and not lineage_stale and not ocr_hash_mismatch)
        fully_indexed_real = bool(
            retrieval_current and compat_ok and sem_ready_real
        )
        partial_text_safe = bool(has_ocr_now and not ocr_hash_mismatch and not lineage_stale)

        if not lock_blocked and key in needs_pending_set and (
            paper["ocr_asset_state"] != ocr_state
            or paper["published_ocr_hash"] != pub_ocr_hash
            or paper["ocr_publish_pending"] != pub_pending
            or paper["index_generation"] != str(pt.get("index_generation") or "")
            or paper["vector_identity"] != str(pt.get("vector_identity") or "")
            or paper["lineage_state"] != str(pt.get("lineage_state") or "unverified")
            or paper["valid_body_units"] != (int(pt.get("valid_body_units") or 0) if ocr_usable else 0)
            or paper["valid_object_units"] != (int(pt.get("valid_object_units") or 0) if ocr_usable else 0)
        ):
            changed_keys.append(key)

        if key in no_pdf_set or not paper["has_pdf"]:
            outcomes_by_key[key] = "blocked"
            final_status_by_key[key] = "no_pdf"
        elif key in ocr_failed or key in der_fail_set or key in mem_failed:
            # Do NOT flip a paper to `needs_repair` when PaddleOCR failed solely due to
            # an authentication error (HTTP 401/403 invalid API token) with no corrupt artifacts.
            _auth_only_fail = False
            if key in ocr_failed and key not in der_fail_set and key not in mem_failed:
                _meta_ok, _meta_dict = _read_ocr_meta_dict(ocr_root / key)
                if _meta_ok and isinstance(_meta_dict, dict):
                    _err_stage = str(_meta_dict.get("error_stage") or "").strip().lower()
                    _http_st = _meta_dict.get("provider_error_status")
                    if _err_stage == "auth" or _http_st in (401, 403):
                        _auth_only_fail = True
            if _auth_only_fail:
                outcomes_by_key[key] = "blocked"
                final_status_by_key[key] = paper["current_status"]
            else:
                outcomes_by_key[key] = "failed"
                final_status_by_key[key] = "needs_repair"
        elif _is_no_embeddable_content(
            ocr_usable=bool(has_ocr_now),
            expected_total=expected_total_real,
            manifest_ocr_hash=manifest_ocr_hash,
            published_ocr_hash=pub_ocr_hash,
            ocr_hash_pending=pub_pending,
            lineage_stale=lineage_stale,
        ):
            # Memory is current for this OCR and produced nothing embeddable
            # (no body and no figure/table units): a normal text-only terminal
            # state — never a failure, never retried.
            outcomes_by_key[key] = "already_current"
            final_status_by_key[key] = "indexed_text_only"
        elif key in embed_failed or key in blocked_embed_set:
            if retrieval_current:
                outcomes_by_key[key] = "blocked" if key in blocked_embed_set else "partial"
                final_status_by_key[key] = "indexed_text_only"
            else:
                outcomes_by_key[key] = "failed"
                final_status_by_key[key] = "needs_repair"
        elif key in already_set and fully_indexed_real:
            outcomes_by_key[key] = "already_current"
            final_status_by_key[key] = "indexed"
        elif writer_busy:
            if key in ocr_succeeded or key in der_succ_set:
                writer_busy_partial.add(key)
                outcomes_by_key[key] = "partial"
                final_status_by_key[key] = "indexed_text_only" if partial_text_safe else "needs_repair"
            elif key in needs_pending_set:
                outcomes_by_key[key] = "blocked"
                final_status_by_key[key] = paper["current_status"]
            else:
                outcomes_by_key[key] = "not_started"
                final_status_by_key[key] = paper["current_status"]
        elif lock_blocked:
            if key in needs_pending_set:
                outcomes_by_key[key] = "blocked"
                final_status_by_key[key] = paper["current_status"]
            else:
                outcomes_by_key[key] = "not_started"
                final_status_by_key[key] = paper["current_status"]
        elif cancelled:
            if key in ocr_succeeded or key in der_succ_set or key in mem_succeeded:
                outcomes_by_key[key] = "partial"
                final_status_by_key[key] = "indexed_text_only" if partial_text_safe else "needs_repair"
            elif cancelled_stage == "ocr" and key in needs_ocr_set:
                outcomes_by_key[key] = "cancelled"
                final_status_by_key[key] = paper["current_status"]
            else:
                outcomes_by_key[key] = "not_started"
                final_status_by_key[key] = paper["current_status"]
        elif key in embed_succeeded:
            if fully_indexed_real:
                outcomes_by_key[key] = "succeeded"
                final_status_by_key[key] = "indexed"
            else:
                # P0-R3 Problem B: Runner exit 0 without verified sqlite-vec + retrieval assets is NOT success.
                unverified_asset_failed.add(key)
                if retrieval_current:
                    outcomes_by_key[key] = "partial"
                    final_status_by_key[key] = "indexed_text_only"
                else:
                    outcomes_by_key[key] = "failed"
                    final_status_by_key[key] = "needs_repair"
        elif not embedding_configured or embedding_skipped_unconfigured:
            if retrieval_current:
                outcomes_by_key[key] = "succeeded"
                final_status_by_key[key] = "indexed" if fully_indexed_real else "indexed_text_only"
            elif ocr_hash_mismatch or lineage_stale:
                unverified_asset_failed.add(key)
                outcomes_by_key[key] = "failed"
                final_status_by_key[key] = "needs_repair"
            elif key in mem_succeeded or key in ocr_succeeded or key in der_succ_set or has_ocr_now:
                unverified_asset_failed.add(key)
                outcomes_by_key[key] = "partial" if has_ocr_now else "failed"
                final_status_by_key[key] = "indexed_text_only" if partial_text_safe else "needs_repair"
            else:
                outcomes_by_key[key] = "not_started"
                final_status_by_key[key] = paper["current_status"]
        elif fully_indexed_real:
            outcomes_by_key[key] = "already_current"
            final_status_by_key[key] = "indexed"
        elif retrieval_current:
            outcomes_by_key[key] = "partial" if embedding_configured else "succeeded"
            final_status_by_key[key] = "indexed_text_only"
        elif ocr_state in {"pdf_replaced", "corrupt", "stale", "missing"} or ocr_hash_mismatch or lineage_stale:
            outcomes_by_key[key] = "failed"
            final_status_by_key[key] = "needs_repair"
        else:
            outcomes_by_key[key] = "not_started"
            final_status_by_key[key] = paper["current_status"]

    successful_all = sorted(
        k for k, o in outcomes_by_key.items() if o in {"succeeded", "already_current"}
    )
    failed_all = sorted(
        ocr_failed | der_fail_set | mem_failed | embed_failed | blocked_embed_set | unverified_asset_failed | writer_busy_partial
    )
    return successful_all, failed_all, final_status_by_key, outcomes_by_key, sorted(changed_keys)


def _notify_index_changes(vault: Path, changed_keys: list[str]) -> None:
    # Heal any projection lag for the touched papers (and previously marked ones)
    # BEFORE notifying, so listeners re-read a consistent index/DB pair.
    try:
        from paperforge.memory.reconcile import heal_after_publish

        heal_after_publish(vault, changed_keys)
    except Exception as exc:  # noqa: BLE001 — never fail the run on a heal pass
        logger.warning("projection heal after index.run skipped: %s", exc)
    if not changed_keys:
        return
    try:
        from paperforge.services.state_signal import bump_state_seq

        bump_state_seq(vault, reason="index.run", changed_keys=changed_keys)
    except (OSError, RuntimeError, ValueError) as exc:
        logger.debug("state_seq bump after index.run skipped: %s", exc)


def run_index_pipeline(
    vault: Path,
    keys: list[str] | None = None,
    *,
    hooks: Any = None,
    expected_plan_token: str | None = None,
    require_plan_token_for_remote: bool = False,
    ocr_runner: Callable[[Path, list[str]], dict[str, Any]] | None = None,
    derived_rebuild_runner: Callable[[Path, list[str]], dict[str, Any]] | None = None,
    memory_runner: Callable[[Path, list[str]], dict[str, Any]] | None = None,
    embed_runner: Callable[[Path, list[str]], dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Run incremental OCR -> Derived Rebuild -> Memory -> Embedding for selected papers or whole library."""
    from filelock import FileLock, Timeout as FileLockTimeout
    from paperforge.memory.db import WriterLock

    lock_path = get_memory_db_path(vault).parent / "paperforge.index.lock"
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    index_lock = FileLock(str(lock_path), timeout=0)
    try:
        index_lock.acquire()
    except FileLockTimeout:
        return {
            "ok": False,
            "error_code": "action.busy",
            "message": "Another index.run operation is already in progress on this vault",
            "plan": {},
            "stages": {},
            "successful_keys": [],
            "changed_keys": [],
            "already_current_keys": [],
            "partial_keys": [],
            "cancelled_keys": [],
            "not_started_keys": [],
            "blocked_keys": [],
            "failed_keys": [],
            "outcomes_by_key": {},
            "final_status_by_key": {},
        }

    try:
        # P0-05 / P1-R6: Compute/re-compute strict uncached plan inside the exclusive index lock.
        # One shared extraction/validation feeds both the lock-held plan and
        # pdf resolution, so a scoped run reads formal-library.json once.
        all_items, target_items = _extract_index_items(vault, keys)
        with timing.phase("index.plan"):
            plan = _plan_index_run_from_items(
                vault,
                target_items,
                scope_kind="all" if keys is None else "papers",
                strict_fingerprint=True,
            )
        pdf_by_key: dict[str, Path | None] = {
            str(it.get("zotero_key") or ""): (
                _resolve_entry_pdf(vault, it) if it.get("has_pdf") or it.get("pdf_path") else None
            )
            for it in all_items
            if it.get("zotero_key")
        }

        def _settled_error(
            error_code: str,
            message: str,
            *,
            reason: str | None = None,
            stages_map: dict[str, Any] | None = None,
            lock_blocked: bool = False,
            writer_busy_flag: bool = False,
            ocr_s: set[str] | None = None,
            ocr_f: set[str] | None = None,
            der_s: set[str] | None = None,
            der_f: set[str] | None = None,
            extra: dict[str, Any] | None = None,
        ) -> dict[str, Any]:
            with timing.phase("index.settle"):
                s_all, f_all, f_status, outcomes, changed = _settle_final_statuses(
                    vault,
                    plan,
                    ocr_s or set(),
                    set(),
                    set(),
                    ocr_f or set(),
                    set(),
                    set(),
                    derived_succeeded=der_s,
                    derived_failed=der_f,
                    lock_blocked=lock_blocked,
                    writer_busy=writer_busy_flag,
                    pdf_by_key=pdf_by_key,
                )
            _notify_index_changes(vault, changed)
            res: dict[str, Any] = {
                "ok": False,
                "error_code": error_code,
                "message": message,
                "plan": plan,
                "stages": stages_map or {},
                "successful_keys": s_all,
                "changed_keys": changed,
                "already_current_keys": sorted(k for k, o in outcomes.items() if o == "already_current"),
                "partial_keys": sorted(k for k, o in outcomes.items() if o == "partial"),
                "cancelled_keys": sorted(k for k, o in outcomes.items() if o == "cancelled"),
                "not_started_keys": sorted(k for k, o in outcomes.items() if o == "not_started"),
                "blocked_keys": sorted(k for k, o in outcomes.items() if o == "blocked"),
                "failed_keys": f_all,
                "outcomes_by_key": outcomes,
                "final_status_by_key": f_status,
            }
            if reason:
                res["reason"] = reason
            if extra:
                res.update(extra)
            return res

        tok = str(expected_plan_token or "").strip()
        if require_plan_token_for_remote and plan.get("requires_remote_upload") and not tok:
            return _settled_error(
                "action.confirmation_required",
                "Remote upload requires both confirmation and a valid --plan-token from preflight/dry-run.",
                reason="plan_token_missing",
                lock_blocked=True,
            )
        if tok and tok != str(plan.get("plan_token") or ""):
            return _settled_error(
                "action.confirmation_required",
                "Index plan changed since preflight; re-run dry-run/preflight and re-confirm.",
                reason="plan_token_mismatch",
                lock_blocked=True,
            )

        needs_ocr = list(plan["needs_ocr_keys"])
        if needs_ocr and not plan["ocr_configured"] and ocr_runner is None:
            return _settled_error(
                "credential.missing",
                "OCR credential is not configured — configure OCR service first",
                lock_blocked=True,
                extra={"failed_keys": needs_ocr},
            )

        if needs_ocr and ocr_runner is None and _ocr_controller_lock_active(vault):
            return _settled_error(
                "action.busy",
                "Another OCR controller is already active on this vault",
                lock_blocked=True,
            )

        stages: dict[str, Any] = {}
        ocr_succeeded: set[str] = set()
        ocr_failed: set[str] = set()
        derived_succeeded: set[str] = set()
        derived_failed: set[str] = set()
        mem_succeeded: set[str] = set()
        mem_failed: set[str] = set()
        embed_succeeded: set[str] = set()
        embed_failed: set[str] = set()
        embed_blocked: set[str] = set()
        cancelled = False
        cancelled_stage: str | None = None

        # Stage 1: OCR (only for papers lacking fresh matching OCR artifacts and unrecoverable locally)
        if _is_stopped(hooks):
            cancelled = True
            cancelled_stage = "ocr"
            stages["ocr"] = {"status": "cancelled", "requested": needs_ocr, "succeeded": [], "failed": []}
        elif needs_ocr:
            if hooks is not None and hooks.phase is not None:
                hooks.phase("ocr")
            with timing.phase("index.ocr"):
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
            if ocr_failed:
                ocr_reasons = _ocr_failure_reasons(vault, ocr_failed)
                if ocr_reasons:
                    stages["ocr"]["errors"] = ocr_reasons
        else:
            stages["ocr"] = {"status": "skipped_fresh", "requested": [], "succeeded": [], "failed": []}

        # Stage 1b: Local Derived Rebuild for recoverable corrupt/stale OCR (0 remote OCR cost)
        needs_derived = list(plan.get("needs_derived_rebuild_keys") or [])
        if not cancelled and _is_stopped(hooks):
            cancelled = True
            cancelled_stage = "derived_rebuild"
        if cancelled:
            if needs_derived:
                stages["derived_rebuild"] = {"status": "cancelled", "requested": needs_derived, "succeeded": [], "failed": []}
        elif needs_derived:
            if hooks is not None and hooks.phase is not None:
                hooks.phase("derived_rebuild")
            with timing.phase("index.derived_rebuild"):
                der_res = (
                    derived_rebuild_runner(vault, needs_derived)
                    if derived_rebuild_runner is not None
                    else _run_default_derived_rebuild_stage(vault, needs_derived, hooks)
                )
            derived_succeeded = set(der_res.get("succeeded", []))
            derived_failed = set(der_res.get("failed", []))
            stages["derived_rebuild"] = {
                "status": "failed" if derived_failed else "completed",
                "requested": needs_derived,
                "succeeded": sorted(derived_succeeded),
                "failed": sorted(derived_failed),
            }
        else:
            stages["derived_rebuild"] = {"status": "skipped_not_needed", "requested": [], "succeeded": [], "failed": []}

        # Stages 2 & 3 hold non-blocking WriterLock so concurrent memory.rebuild / embed.build fail fast as busy
        memory_targets = sorted((set(plan["needs_memory_keys"]) | ocr_succeeded | derived_succeeded) - ocr_failed - derived_failed)
        embed_targets: list[str] = []
        writer_busy = False
        db_writer_lock: WriterLock | None = None
        if not cancelled and (memory_targets or plan["needs_embed_keys"]):
            db_writer_lock = WriterLock(vault, timeout=0)
            try:
                db_writer_lock.__enter__()
            except FileLockTimeout:
                db_writer_lock = None
                writer_busy = True

        if writer_busy:
            return _settled_error(
                "action.busy",
                "Database write lock is held by another memory/embedding operation on this vault",
                stages_map=stages,
                writer_busy_flag=True,
                ocr_s=ocr_succeeded,
                ocr_f=ocr_failed,
                der_s=derived_succeeded,
                der_f=derived_failed,
                extra={"incurred_ocr_keys": sorted(ocr_succeeded)},
            )

        try:
            # Stage 2: Incremental Memory Upsert (preserving untouched papers' vectors)
            if not cancelled and _is_stopped(hooks):
                cancelled = True
                cancelled_stage = "memory"
            if cancelled:
                stages["memory"] = {"status": "cancelled", "requested": memory_targets, "succeeded": [], "failed": []}
            elif memory_targets:
                if hooks is not None and hooks.phase is not None:
                    hooks.phase("memory")
                with timing.phase("index.memory"):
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

            # Stage 3: Incremental Embedding (fail-closed on incompatible/unknown substrate; degrades cleanly to indexed_text_only)
            embed_targets = sorted((set(plan["needs_embed_keys"]) | mem_succeeded) - ocr_failed - derived_failed - mem_failed)
            if not cancelled and _is_stopped(hooks):
                cancelled = True
                cancelled_stage = "embedding"
            if cancelled:
                stages["embedding"] = {"status": "cancelled", "requested": embed_targets, "succeeded": [], "failed": []}
            elif embed_targets and plan.get("vector_substrate_state") == "unknown" and embed_runner is None:
                embed_blocked = set(embed_targets)
                stages["embedding"] = {
                    "status": "blocked",
                    "requested": embed_targets,
                    "succeeded": [],
                    "failed": embed_targets,
                    "reason": "vector_substrate_unverified",
                    "error": "Embedding substrate compatibility check failed; vector writes blocked while FTS5 text remains intact.",
                }
            elif embed_targets and plan.get("vector_rebuild_required") and keys is not None and embed_runner is None:
                embed_blocked = set(embed_targets)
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
                with timing.phase("index.embedding"):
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
                if isinstance(emb_res.get("error"), dict) and emb_res["error"].get("message"):
                    stages["embedding"]["error"] = emb_res["error"]
            elif embed_targets:
                stages["embedding"] = {
                    "status": "skipped_unconfigured",
                    "requested": [],
                    "skipped": embed_targets,
                    "reason": "embedding_not_configured",
                }
            else:
                stages["embedding"] = {"status": "skipped_current", "requested": [], "succeeded": [], "failed": []}
        finally:
            if db_writer_lock is not None:
                db_writer_lock.__exit__(None, None, None)

        emb_unconf = stages.get("embedding", {}).get("status") == "skipped_unconfigured"
        with timing.phase("index.settle"):
            successful_all, failed_all, final_status_by_key, outcomes_by_key, changed = _settle_final_statuses(
                vault,
                plan,
                ocr_succeeded,
                mem_succeeded,
                embed_succeeded,
                ocr_failed,
                mem_failed,
                embed_failed,
                derived_succeeded=derived_succeeded,
                derived_failed=derived_failed,
                embed_blocked=embed_blocked,
                cancelled=cancelled,
                cancelled_stage=cancelled_stage,
                embedding_skipped_unconfigured=emb_unconf,
                pdf_by_key=pdf_by_key,
            )

        # A runner that exited cleanly but left no verified vectors is not a
        # stage success: reflect the per-paper verdict in the stage report.
        emb_stage = stages.get("embedding")
        if isinstance(emb_stage, dict) and emb_stage.get("status") == "completed":
            unverified_keys = sorted(
                k
                for k in embed_succeeded
                if outcomes_by_key.get(k) not in {"succeeded", "already_current"}
            )
            if unverified_keys:
                emb_stage["status"] = "failed"
                emb_stage["succeeded"] = sorted(set(emb_stage.get("succeeded", [])) - set(unverified_keys))
                emb_stage["failed"] = sorted(set(emb_stage.get("failed", [])) | set(unverified_keys))
                emb_stage["unverified_keys"] = unverified_keys
                emb_stage["reason"] = "vectors_not_verified"
                emb_stage["error"] = {
                    "code": "embedding.vectors_not_verified",
                    "message": (
                        "Embedding runner exited cleanly but no verified vectors/lineage were written for "
                        + ", ".join(unverified_keys)
                    ),
                }

        _notify_index_changes(vault, changed)

        already_current_keys = sorted(k for k, o in outcomes_by_key.items() if o == "already_current")
        partial_keys = sorted(k for k, o in outcomes_by_key.items() if o == "partial")
        cancelled_keys = sorted(k for k, o in outcomes_by_key.items() if o == "cancelled")
        not_started_keys = sorted(k for k, o in outcomes_by_key.items() if o == "not_started")
        blocked_keys = sorted(k for k, o in outcomes_by_key.items() if o == "blocked")

        ok = (not cancelled) and len(failed_all) == 0
        out: dict[str, Any] = {
            "ok": ok,
            "plan": plan,
            "stages": stages,
            "successful_keys": successful_all,
            "changed_keys": changed,
            "already_current_keys": already_current_keys,
            "partial_keys": partial_keys,
            "cancelled_keys": cancelled_keys,
            "not_started_keys": not_started_keys,
            "blocked_keys": blocked_keys,
            "failed_keys": failed_all,
            "outcomes_by_key": outcomes_by_key,
            "final_status_by_key": final_status_by_key,
        }
        if cancelled:
            out["cancelled"] = True
            out["error_code"] = "action.cancelled"
            out["message"] = "Indexing cancelled by user"
        elif embed_blocked and plan.get("vector_substrate_state") == "unknown":
            out["error_code"] = "precondition.failed"
            out["message"] = "Embedding substrate compatibility unverified; vector writes blocked"
        elif not ok:
            parts: list[str] = []
            for stage_name, stage in stages.items():
                if not isinstance(stage, dict):
                    continue
                for k, msg in sorted((stage.get("errors") or {}).items()):
                    parts.append(f"{stage_name} {k}: {msg}")
                err = stage.get("error")
                if isinstance(err, dict) and err.get("message"):
                    parts.append(f"{stage_name}: {err['message']}")
            if parts:
                out["message"] = "Incremental index run incomplete — " + "; ".join(parts)
        return out
    finally:
        try:
            index_lock.release()
        except Exception:
            pass
