"""Embedding provider factory and prerequisite checks."""

from __future__ import annotations

import threading
from pathlib import Path
from typing import Any

from paperforge.embedding._config import get_provider_type
from paperforge.embedding.providers.base import EmbeddingProvider

__all__ = [
    "EmbeddingProvider",
    "check_embedding_provider_prereqs",
    "clear_local_provider_cache",
    "resolve_embedding_provider",
]

_LOCAL_PROVIDER_LOCK = threading.Lock()
_LOCAL_PROVIDER_CACHE: dict[tuple[str, str, int], EmbeddingProvider] = {}


def clear_local_provider_cache() -> None:
    """Unload and clear process-wide cached local embedding providers (for tests)."""
    with _LOCAL_PROVIDER_LOCK:
        providers = list(_LOCAL_PROVIDER_CACHE.values())
        _LOCAL_PROVIDER_CACHE.clear()
    for p in providers:
        unload_fn = getattr(p, "unload", None)
        if callable(unload_fn):
            try:
                unload_fn()
            except Exception:  # noqa: BLE001
                pass


def check_embedding_provider_prereqs(vault: Path) -> dict[str, Any]:
    """Verify transport dependencies required by the configured embedding provider."""
    provider_type = get_provider_type(vault).strip().lower() or "openai_sdk"
    if provider_type in ("openai_sdk", "openai"):
        try:
            import openai  # noqa: F401
        except ImportError:
            return {
                "ok": False,
                "error": "openai is not installed",
                "fix": 'Run: pip install "paperforge[vector]"',
            }
        return {"ok": True}
    if provider_type == "requests":
        try:
            import requests  # noqa: F401
        except ImportError:
            return {
                "ok": False,
                "error": "requests is not installed",
                "fix": "Run: pip install requests",
            }
        return {"ok": True}
    if provider_type == "onnx_local":
        try:
            from paperforge.embedding._config import get_api_model, is_fast_local_model

            is_fast = is_fast_local_model(get_api_model(vault))
        except Exception:  # noqa: BLE001
            is_fast = False
        try:
            import numpy  # noqa: F401
            import tokenizers  # noqa: F401

            if not is_fast:
                import onnxruntime  # noqa: F401
        except ImportError as exc:
            return {
                "ok": False,
                "error": f"Local embedding dependency missing: {exc}",
                "fix": 'Run: pip install "paperforge[vector]" tokenizers',
            }
        return {"ok": True}
    return {
        "ok": False,
        "error": f"Unsupported embedding provider type: {provider_type}",
        "fix": "Set vector_db_provider_type to 'openai_sdk', 'requests', or 'onnx_local'",
    }


def _is_default_openai_provider(cls: Any) -> bool:
    return (
        isinstance(cls, type)
        and getattr(cls, "__module__", None)
        == "paperforge.embedding.providers.openai_compatible"
        and getattr(cls, "__name__", None) == "OpenAICompatibleProvider"
    )


def resolve_embedding_provider(
    vault: Path,
    *,
    default_cls: type[EmbeddingProvider] | None = None,
) -> EmbeddingProvider:
    """Instantiate the configured embedding provider adapter for *vault*."""
    # Allow unit tests that patch module-level OpenAICompatibleProvider on fake
    # vault paths (without paperforge.json) to intercept before config resolution.
    if default_cls is not None and not _is_default_openai_provider(default_cls):
        return default_cls(vault)

    provider_type = get_provider_type(vault).strip().lower() or "openai_sdk"
    if provider_type in ("openai_sdk", "openai"):
        if default_cls is not None:
            return default_cls(vault)
        from paperforge.embedding.providers.openai_compatible import (
            OpenAICompatibleProvider,
        )

        return OpenAICompatibleProvider(vault)
    if provider_type == "requests":
        from paperforge.embedding.providers.requests_fallback import (
            OpenAICompatibleProvider as RequestsEmbeddingProvider,
        )

        return RequestsEmbeddingProvider(vault)
    if provider_type == "onnx_local":
        from paperforge.embedding._config import (
            LOCAL_FAST_DIM,
            get_api_dimensions,
            get_api_model,
            is_fast_local_model,
        )

        model_name = get_api_model(vault)
        if is_fast_local_model(model_name):
            from paperforge.embedding.providers.model2vec_local import (
                Model2VecEmbeddingProvider,
                resolve_fast_model_paths,
            )

            dims = get_api_dimensions(vault) or LOCAL_FAST_DIM
            mat_path, _ = resolve_fast_model_paths()
            cache_key = ("model2vec", str(mat_path), int(dims))
            with _LOCAL_PROVIDER_LOCK:
                cached = _LOCAL_PROVIDER_CACHE.get(cache_key)
                if cached is None:
                    cached = Model2VecEmbeddingProvider(vault, dimension=dims)
                    _LOCAL_PROVIDER_CACHE[cache_key] = cached
                return cached

        from paperforge.embedding.providers.onnx_local import (
            OnnxLocalEmbeddingProvider,
            resolve_local_onnx_paths,
        )

        dims = get_api_dimensions(vault) or 768
        onnx_path, _ = resolve_local_onnx_paths()
        cache_key = ("onnx", str(onnx_path), int(dims))
        with _LOCAL_PROVIDER_LOCK:
            cached = _LOCAL_PROVIDER_CACHE.get(cache_key)
            if cached is None:
                cached = OnnxLocalEmbeddingProvider(
                    vault, dimension=dims, mode="background"
                )
                _LOCAL_PROVIDER_CACHE[cache_key] = cached
            return cached
    raise ValueError(f"Unsupported embedding provider type: {provider_type}")
