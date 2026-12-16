"""Fast stdlib HTTP + bounded SQLite LRU cache for single-query embeddings.

Eliminates the ~2.7s ``import openai`` cold-start cost on CLI / daemon Deep
Search calls and avoids redundant network round-trips for repeated queries
(e.g., switching between All / Body / Object filters or paginating).
"""

from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

from paperforge.core.stat_cache import resolve_user_cache_dir
from paperforge.embedding._config import (
    get_api_dimensions,
    get_api_key,
    get_api_model,
    get_effective_api_base_url,
    get_provider_type,
)

QUERY_EMBED_CACHE_MAX_ENTRIES = 256
QUERY_EMBED_CACHE_TTL_S = 7 * 86400

_WARM_LOCAL_PROVIDERS: dict[tuple[str, int], Any] = {}


def get_warm_local_provider(
    vault: Path, *, dims: int | None = None, model_name: str = ""
) -> Any:
    """Return a cached local embedding provider inside the warm worker process."""
    from paperforge.embedding._config import (
        LOCAL_FAST_DIM,
        get_api_model,
        is_fast_local_model,
    )

    eff_model = model_name
    if not eff_model:
        try:
            eff_model = get_api_model(vault)
        except Exception:  # noqa: BLE001
            eff_model = ""
    fast = is_fast_local_model(eff_model)
    default_dim = LOCAL_FAST_DIM if fast else 768
    key_dim = int(dims) if dims and dims > 0 else default_dim
    cache_key = ("fast" if fast else "onnx", key_dim)
    prov = _WARM_LOCAL_PROVIDERS.get(cache_key)
    if prov is None:
        if fast:
            from paperforge.embedding.providers.model2vec_local import (
                Model2VecEmbeddingProvider,
            )

            prov = Model2VecEmbeddingProvider(
                vault, dimension=key_dim, idle_unload_s=300.0
            )
        else:
            from paperforge.embedding.providers.onnx_local import (
                OnnxLocalEmbeddingProvider,
            )

            prov = OnnxLocalEmbeddingProvider(
                vault, dimension=key_dim, mode="interactive", idle_unload_s=300.0
            )
        _WARM_LOCAL_PROVIDERS[cache_key] = prov
    return prov


def unload_warm_local_providers() -> None:
    """Release any cached warm ONNX providers."""
    for prov in list(_WARM_LOCAL_PROVIDERS.values()):
        try:
            prov.unload()
        except Exception:
            pass
    _WARM_LOCAL_PROVIDERS.clear()


def _cache_db_path() -> Path:
    return resolve_user_cache_dir() / "query_embed_cache_v1.sqlite3"


def _make_cache_key(base_url: str, model: str, dimensions: int | None, query: str) -> str:
    raw = f"{base_url.rstrip('/')}|{model}|{dimensions or ''}|{query}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _init_cache_db(conn: sqlite3.Connection) -> None:
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA synchronous=NORMAL;")
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS query_embeddings (
            cache_key TEXT PRIMARY KEY,
            vector_json TEXT NOT NULL,
            created_at REAL NOT NULL,
            last_used_at REAL NOT NULL
        );
        """
    )


def _cache_get(cache_key: str) -> list[float] | None:
    db_path = _cache_db_path()
    if not db_path.is_file():
        return None
    conn: sqlite3.Connection | None = None
    try:
        conn = sqlite3.connect(str(db_path), timeout=2.0)
        _init_cache_db(conn)
        row = conn.execute(
            "SELECT vector_json, created_at FROM query_embeddings WHERE cache_key = ?",
            (cache_key,),
        ).fetchone()
        if row is None:
            return None
        now = time.time()
        if now - float(row[1]) > QUERY_EMBED_CACHE_TTL_S:
            conn.execute("DELETE FROM query_embeddings WHERE cache_key = ?", (cache_key,))
            conn.commit()
            return None
        conn.execute(
            "UPDATE query_embeddings SET last_used_at = ? WHERE cache_key = ?",
            (now, cache_key),
        )
        conn.commit()
        vec = json.loads(row[0])
        if isinstance(vec, list) and vec:
            return [float(x) for x in vec]
    except (sqlite3.Error, OSError, ValueError, TypeError):
        return None
    finally:
        if conn is not None:
            try:
                conn.close()
            except sqlite3.Error:
                pass
    return None


def _cache_put(cache_key: str, vector: list[float], *, max_entries: int = QUERY_EMBED_CACHE_MAX_ENTRIES) -> None:
    db_path = _cache_db_path()
    conn: sqlite3.Connection | None = None
    try:
        db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(db_path), timeout=2.0)
        _init_cache_db(conn)
        now = time.time()
        conn.execute(
            """
            INSERT OR REPLACE INTO query_embeddings (cache_key, vector_json, created_at, last_used_at)
            VALUES (?, ?, ?, ?)
            """,
            (cache_key, json.dumps(vector, separators=(",", ":")), now, now),
        )
        conn.execute(
            """
            DELETE FROM query_embeddings
            WHERE cache_key NOT IN (
                SELECT cache_key FROM query_embeddings
                ORDER BY last_used_at DESC
                LIMIT ?
            )
            """,
            (int(max_entries),),
        )
        conn.commit()
    except (sqlite3.Error, OSError):
        pass
    finally:
        if conn is not None:
            try:
                conn.close()
            except sqlite3.Error:
                pass


def _http_encode_single(base_url: str, api_key: str, model: str, dimensions: int | None, query: str) -> list[float]:
    url = f"{base_url.rstrip('/')}/embeddings"
    payload: dict[str, Any] = {"model": model, "input": [query]}
    if dimensions:
        payload["dimensions"] = dimensions
    body = json.dumps(payload).encode("utf-8")
    headers = {
        "Content-Type": "application/json",
        "Authorization": f"Bearer {api_key}",
    }
    last_exc: Exception | None = None
    for attempt in range(2):
        req = urllib.request.Request(url, data=body, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=30.0) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            items = data.get("data") if isinstance(data, dict) else None
            if isinstance(items, list) and items and isinstance(items[0], dict):
                emb = items[0].get("embedding")
                if isinstance(emb, list) and emb:
                    return [float(x) for x in emb]
            raise ValueError("Unexpected embedding response payload")
        except urllib.error.HTTPError as exc:
            last_exc = exc
            if exc.code in (429, 500, 502, 503, 504) and attempt == 0:
                time.sleep(0.3)
                continue
            raise
        except Exception as exc:
            last_exc = exc
            if attempt == 0:
                continue
            raise
    assert last_exc is not None
    raise last_exc


def encode_query_fast(vault: Path, query: str) -> list[float]:
    """Encode a single search query using bounded LRU cache + stdlib HTTP POST."""
    provider_type = get_provider_type(vault).strip().lower() or "openai_sdk"
    if provider_type == "onnx_local":
        from paperforge.embedding._config import LOCAL_FAST_DIM, is_fast_local_model

        model_name = get_api_model(vault)
        fast = is_fast_local_model(model_name)
        dims = get_api_dimensions(vault) or (LOCAL_FAST_DIM if fast else 768)
        if fast or os.environ.get("PAPERFORGE_WARM_ONNX", "").strip() == "1":
            return get_warm_local_provider(
                vault, dims=dims, model_name=model_name
            ).encode_single(query)
        from paperforge.embedding.providers.onnx_local import OnnxLocalEmbeddingProvider

        return OnnxLocalEmbeddingProvider(vault, dimension=dims, mode="interactive").encode_single(query)
    if provider_type not in ("openai_sdk", "openai", "requests"):
        from paperforge.embedding.providers import resolve_embedding_provider
        from paperforge.embedding.providers.openai_compatible import OpenAICompatibleProvider

        return resolve_embedding_provider(vault, default_cls=OpenAICompatibleProvider).encode_single(query)

    base_url = get_effective_api_base_url(vault)
    api_key = get_api_key(vault)
    if not api_key:
        from paperforge.embedding._config import is_local_keyless_endpoint

        if is_local_keyless_endpoint(base_url):
            api_key = "ollama"
        else:
            raise ValueError("No API key configured for embedding.")
    model = get_api_model(vault)
    dimensions = get_api_dimensions(vault)

    bypass = os.environ.get("PAPERFORGE_BYPASS_QUERY_CACHE", "").strip() == "1"
    cache_key = _make_cache_key(base_url, model, dimensions, query)
    if not bypass:
        cached = _cache_get(cache_key)
        if cached is not None:
            return cached

    vec = _http_encode_single(base_url, api_key, model, dimensions, query)
    if not bypass:
        _cache_put(cache_key, vec)
    return vec
