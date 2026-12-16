from __future__ import annotations

import json as _json
import logging
from pathlib import Path

from paperforge.embedding._config import get_api_model
from paperforge.memory.db import ensure_vec_extension, get_connection, get_memory_db_path
from paperforge.memory.schema import ensure_schema

logger = logging.getLogger(__name__)


def get_embed_status(vault: Path, *, probe: bool = False) -> dict:
    """Get vector DB status from sqlite-vec companion tables.

    RC UX Seam (single source): observes the EFFECTIVE carrier (shadow
    candidate when it holds rows, else live) so status agrees with
    substrate/reconcile during an interrupted or in-flight shadow build.
    """
    from paperforge.embedding.substrate import effective_vector_db

    return get_embed_status_for_path(vault, effective_vector_db(vault), probe=probe)


def get_embed_status_for_path(vault: Path, db_path: Path, *, probe: bool = False) -> dict:
    exists = db_path.exists()
    chunk_count = 0
    object_chunk_count = 0
    body_chunk_count = 0
    error = ""
    healthy = True
    dimension = 0
    valid_body = 0
    valid_object = 0
    total_valid = 0
    if exists:
        conn = None
        reader = None
        try:
            from paperforge.memory.db import open_live_reader

            reader = open_live_reader(vault, db_path)
            conn = reader.__enter__()
            vec_tables = {"vec_fulltext", "vec_body", "vec_objects"}
            meta_tables = {
                "vec_fulltext_meta",
                "vec_body_meta",
                "vec_objects_meta",
            }
            present_tables = {
                row[0]
                for row in conn.execute(
                    "SELECT name FROM sqlite_master WHERE type='table'"
                ).fetchall()
            }
            meta_rows = sum(
                conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
                for table in meta_tables & present_tables
            )
            if vec_tables & present_tables or meta_rows:
                row_ft = conn.execute("SELECT COUNT(*) AS cnt FROM vec_fulltext_meta").fetchone()
                chunk_count = row_ft["cnt"] if row_ft else 0
                row_body = conn.execute("SELECT COUNT(*) AS cnt FROM vec_body_meta").fetchone()
                body_chunk_count = row_body["cnt"] if row_body else 0
                row_obj = conn.execute("SELECT COUNT(*) AS cnt FROM vec_objects_meta").fetchone()
                object_chunk_count = row_obj["cnt"] if row_obj else 0
                row_vb = conn.execute("SELECT COUNT(*) FROM vec_body_meta WHERE unit_id <> ''").fetchone()
                valid_body = row_vb[0] if row_vb else 0
                row_vo = conn.execute("SELECT COUNT(*) FROM vec_objects_meta WHERE unit_id <> ''").fetchone()
                valid_object = row_vo[0] if row_vo else 0

                # A partially present vector layout is damaged. A memory DB
                # with no vector tables is simply not built yet.
                from paperforge.embedding.dim_detect import inspect_vector_layout

                layout = inspect_vector_layout(conn)
                if not layout.compatible or not layout.tables_complete:
                    healthy = False
                    error = layout.reason

                try:
                    row = conn.execute(
                        "SELECT sql FROM sqlite_master WHERE name='vec_body' AND type='table'"
                    ).fetchone()
                    if row:
                        import re

                        match = re.search(r"float\[(\d+)\]", row[0])
                        if match:
                            dimension = int(match.group(1))
                except Exception:
                    pass

                total_valid = valid_body + valid_object
                if probe and total_valid > 0 and dimension > 0:
                    from paperforge.embedding.vectors import pack_float32_vector

                    probe_vec = [1.0] + [0.0] * (dimension - 1)
                    conn.execute(
                        "SELECT 1 FROM vec_body WHERE embedding MATCH ? AND k = 1",
                        (pack_float32_vector(probe_vec),),
                    )
        except Exception as exc:
            healthy = False
            error = str(exc)
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass
            if reader is not None:
                try:
                    reader.__exit__(None, None, None)
                except Exception:
                    pass

    model = get_api_model(vault)
    raw_total = body_chunk_count + object_chunk_count  # exclude legacy vec_fulltext_meta

    # RC UX Seam: `vector_state` must reflect the PUBLISHED identity, not
    # just row counts.  A live DB holding vectors built under an OLD
    # model/endpoint (e.g. before a config switch to Qwen@siliconflow) is
    # NOT searchable with the current config — reporting ready there made
    # the vector UI claim "已建立索引并可搜索" while reconcile/probe said
    # the substrate is incompatible.  Both sources must agree.
    identity_mismatch = False
    try:
        from paperforge.embedding.substrate import assess_vector_substrate

        substrate = assess_vector_substrate(vault, db_path=db_path)
        identity_mismatch = substrate.identity_changed
    except Exception:  # noqa: BLE001
        identity_mismatch = False

    if (not healthy) or identity_mismatch:
        vector_state = "stale"
    elif total_valid > 0:
        vector_state = "ready"
    elif raw_total > 0:
        vector_state = "stale"
    else:
        # RC UX Seam (single source): `vector_state` must reflect the
        # build_state LIFECYCLE, not just row counts.  A running/interrupted/
        # failed build has few-or-zero published rows yet is NOT "not_built"
        # (that would say "no index, build from scratch" while the user is
        # mid-resume).  Only a genuine idle/absent claim yields not_built.
        try:
            from paperforge.embedding.build_state import read_vector_build_state

            _bs = read_vector_build_state(vault)
            _bs_status = _bs.get("status", "idle")
        except Exception:  # noqa: BLE001
            _bs_status = "idle"
        if _bs_status in ("running", "interrupted", "failed", "completed"):
            vector_state = "stale" if _bs_status != "completed" else "ready"
        else:
            vector_state = "not_built"

    import importlib.util as _ilu
    from paperforge.embedding._config import get_provider_type

    ptype = get_provider_type(vault).strip().lower() or "openai_sdk"
    local_model_info = None
    if ptype == "onnx_local":
        from paperforge.embedding._config import is_fast_local_model
        from paperforge.embedding.local_model_manager import get_active_local_model_status

        local_model_info = get_active_local_model_status(vault)
        is_fast = is_fast_local_model(model)
        vec_avail = (
            _ilu.find_spec("tokenizers") is not None
            and _ilu.find_spec("sqlite_vec") is not None
            and (is_fast or _ilu.find_spec("onnxruntime") is not None)
        )
    else:
        vec_avail = _ilu.find_spec("openai") is not None and _ilu.find_spec("sqlite_vec") is not None

    out = {
        "db_exists": exists,
        "chunk_count": chunk_count,
        "body_chunk_count": body_chunk_count,
        "object_chunk_count": object_chunk_count,
        "total_chunks": raw_total,
        "dimension": dimension,
        "model": model,
        "mode": "local_onnx" if ptype == "onnx_local" else "api",
        "provider_type": ptype,
        "healthy": healthy,
        "corrupted": not healthy,
        "error": error,
        "valid_body_chunk_count": valid_body,
        "valid_object_chunk_count": valid_object,
        "valid_total_chunks": total_valid,
        "vector_state": vector_state,
        "identity_changed": identity_mismatch,
        "vector_available": vec_avail,
    }
    if local_model_info is not None:
        out["local_model"] = local_model_info
    return out


def test_embedding_connection(vault: Path) -> dict[str, object]:
    """Run a fast live probe against the configured embedding provider and return dimension + latency."""
    import time as _time

    from paperforge.embedding._config import get_api_model, get_effective_api_base_url
    from paperforge.embedding.dim_detect import reset_dim_cache
    from paperforge.embedding.providers import resolve_embedding_provider
    from paperforge.embedding.providers.openai_compatible import OpenAICompatibleProvider

    reset_dim_cache()
    t0 = _time.perf_counter()
    model = get_api_model(vault)
    base_url = get_effective_api_base_url(vault)
    provider = resolve_embedding_provider(vault, default_cls=OpenAICompatibleProvider)
    vec = provider.encode_single("paperforge connection probe")
    dim = len(vec) if isinstance(vec, list) else 0
    latency_ms = round((_time.perf_counter() - t0) * 1000.0, 1)
    return {
        "model": model,
        "base_url": base_url,
        "dimension": dim,
        "latency_ms": latency_ms,
    }


_EMBEDDING_MODEL_RE = None


def _is_embedding_model_id(model_id: str) -> bool:
    import re

    global _EMBEDDING_MODEL_RE
    if _EMBEDDING_MODEL_RE is None:
        _EMBEDDING_MODEL_RE = re.compile(
            r"(embed|bge|bce|m3|nomic|mxbai|gte|e5|jina|snowflake)", re.IGNORECASE
        )
    return bool(_EMBEDDING_MODEL_RE.search(str(model_id or "")))


def list_embedding_models(vault: Path, base_url: str | None = None) -> dict[str, object]:
    """Probe local Ollama `/api/tags` or OpenAI-compatible `/models` for embedding candidates."""
    import json as _json
    import urllib.parse
    import urllib.request

    from paperforge.embedding._config import get_api_key, get_effective_api_base_url

    raw = (base_url or get_effective_api_base_url(vault) or "").strip().rstrip("/")
    if raw.lower().endswith("/embeddings"):
        raw = raw[: -len("/embeddings")].rstrip("/")

    parsed = urllib.parse.urlparse(raw)
    is_ollama = parsed.hostname in {"127.0.0.1", "localhost"} and parsed.port == 11434

    if is_ollama:
        origin = f"{parsed.scheme or 'http'}://{parsed.netloc}"
        tags_url = f"{origin}/api/tags"
        try:
            req = urllib.request.Request(tags_url, headers={"Accept": "application/json"})
            with urllib.request.urlopen(req, timeout=5.0) as resp:
                payload = _json.loads(resp.read().decode("utf-8", errors="replace"))
            items = payload.get("models") if isinstance(payload, dict) else []
            names = [
                str(it.get("name") or "").strip()
                for it in (items or [])
                if isinstance(it, dict) and str(it.get("name") or "").strip()
            ]
            emb_names = [n for n in names if _is_embedding_model_id(n)]
            return {
                "source": "ollama",
                "base_url": raw,
                "reachable": True,
                "models": names,
                "embedding_models": emb_names,
            }
        except Exception as exc:
            return {
                "source": "ollama",
                "base_url": raw,
                "reachable": False,
                "models": [],
                "embedding_models": [],
                "error": f"ollama_offline: {str(exc)[:120]}",
            }

    if not raw:
        return {
            "source": "openai_compatible",
            "base_url": raw,
            "reachable": False,
            "models": [],
            "embedding_models": [],
            "error": "missing_base_url",
        }

    models_url = f"{raw}/models"
    headers = {"Accept": "application/json"}
    try:
        api_key = get_api_key(vault)
        if api_key:
            headers["Authorization"] = f"Bearer {api_key}"
    except Exception:
        pass

    try:
        req = urllib.request.Request(models_url, headers=headers)
        with urllib.request.urlopen(req, timeout=8.0) as resp:
            payload = _json.loads(resp.read().decode("utf-8", errors="replace"))
        data = payload.get("data") if isinstance(payload, dict) else []
        names = sorted(
            {
                str(it.get("id") or "").strip()
                for it in (data or [])
                if isinstance(it, dict) and str(it.get("id") or "").strip()
            }
        )
        emb_names = [n for n in names if _is_embedding_model_id(n)]
        return {
            "source": "openai_compatible",
            "base_url": raw,
            "reachable": True,
            "models": names[:100],
            "embedding_models": emb_names,
        }
    except Exception as exc:
        return {
            "source": "openai_compatible",
            "base_url": raw,
            "reachable": False,
            "models": [],
            "embedding_models": [],
            "error": str(exc)[:160],
        }
