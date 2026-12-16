"""Embedding configuration — consumed exclusively through the #142 config seam.

No plugin ``data.json`` reads and no ``.env`` file reads: provider/model/base
come from the canonical paperforge.json + process environment via
``load_config``; API keys come from the process environment only (the #138 /
C1 credential provider owns durable secrets).

Fail-closed: a missing/invalid configuration raises ConfigError — the CLI
already refuses to run domain commands on guessed paths.
"""

from __future__ import annotations

import os
from pathlib import Path

from paperforge.config import ConfigError, load_config

DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1"
LOCAL_FAST_MODEL_ID = "potion-multilingual-128M"
LOCAL_FAST_HF_REPO = "minishlab/potion-multilingual-128M"
LOCAL_FAST_ENDPOINT = "local://onnx/potion-multilingual-128M"
LOCAL_FAST_DIM = 256

LOCAL_ONNX_MODEL_ID = "gte-multilingual-base-int8"
LOCAL_ONNX_HF_REPO = "onnx-community/gte-multilingual-base"
LOCAL_ONNX_ENDPOINT = "local://onnx/gte-multilingual-base"


def is_fast_local_model(model_name: str | None) -> bool:
    """Return True when *model_name* refers to the fast static Model2Vec engine."""
    low = str(model_name or "").strip().lower()
    return "potion" in low or "model2vec" in low


def is_local_keyless_endpoint(base_url: str | None) -> bool:
    """Return True for local loopback OpenAI-compatible endpoints (e.g. Ollama) that do not require an API key."""
    raw = str(base_url or "").strip()
    if not raw:
        return False
    import urllib.parse

    parsed = urllib.parse.urlparse(raw)
    host = (parsed.hostname or "").strip().lower()
    return host in {"127.0.0.1", "localhost", "::1"}


def _snapshot_values(vault: Path) -> dict[str, str | bool]:
    try:
        snapshot = load_config(vault)
    except ConfigError:
        raise
    return {key: cv.value for key, cv in snapshot.values.items()}


def get_api_key(vault: Path) -> str:
    """Resolve the embedding API key from the #138 credential authority
    (#173/C1): explicit canonical env → keyring.  Legacy plugin-data.json,
    .env and legacy env-name fallbacks are removed.
    """
    from paperforge.credentials import MISSING, CredentialError, CredentialKey, resolve

    try:
        return resolve(CredentialKey("embedding"))
    except CredentialError as exc:
        if exc.code == MISSING:
            return ""
        raise


def get_api_base_url(vault: Path) -> str:
    values = _snapshot_values(vault)
    return str(values.get("vector_db_api_base", "") or "")


def get_effective_api_base_url(vault: Path) -> str:
    """The endpoint the provider ACTUALLY uses — empty config means the
    OpenAI default (or ``LOCAL_ONNX_ENDPOINT`` when provider_type is ``onnx_local``).
    Identity comparison must use this, not the raw value."""
    if get_provider_type(vault) == "onnx_local":
        try:
            model_name = get_api_model(vault)
        except ConfigError:
            model_name = ""
        if is_fast_local_model(model_name):
            return LOCAL_FAST_ENDPOINT
        return LOCAL_ONNX_ENDPOINT
    return (get_api_base_url(vault) or DEFAULT_OPENAI_BASE_URL).rstrip("/")


def get_local_embedding_enabled(vault: Path) -> bool:
    values = _snapshot_values(vault)
    return bool(values.get("local_embedding_enabled", False))


def get_api_model(vault: Path) -> str:
    values = _snapshot_values(vault)
    return str(values.get("vector_db_api_model", "") or "text-embedding-3-small")


def get_provider_type(vault: Path) -> str:
    values = _snapshot_values(vault)
    return str(values.get("vector_db_provider_type", "") or "openai_sdk")


def get_api_dimensions(vault: Path) -> int | None:
    """Optional Matryoshka output dimension override (only sent when positive int)."""
    try:
        values = _snapshot_values(vault)
        raw = str(values.get("vector_db_dimensions", "") or "").strip()
        if raw.isdigit() and int(raw) > 0:
            return int(raw)
    except Exception:
        pass
    return None
