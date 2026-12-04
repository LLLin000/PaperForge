"""Tests for fast stdlib query embedding + bounded SQLite LRU cache."""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

from paperforge.embedding.providers import fast_query
from tests.conftest import canonical_test_config


def test_fast_query_cache_hit_skips_http_and_openai(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    canonical_test_config(tmp_path)
    monkeypatch.setenv("PAPERFORGE_CACHE_DIR", str(tmp_path / "cache"))
    monkeypatch.setattr(fast_query, "get_provider_type", lambda v: "openai_sdk")
    monkeypatch.setattr(fast_query, "get_api_key", lambda v: "sk-test-key")
    monkeypatch.setattr(fast_query, "get_api_model", lambda v: "text-embedding-3-small")
    monkeypatch.setattr(fast_query, "get_api_dimensions", lambda v: 4)
    monkeypatch.setattr(fast_query, "get_effective_api_base_url", lambda v: "https://example.invalid/v1")

    http_calls = 0

    def _fake_http(base_url: str, api_key: str, model: str, dimensions: int | None, query: str) -> list[float]:
        nonlocal http_calls
        http_calls += 1
        return [0.1, 0.2, 0.3, 0.4]

    monkeypatch.setattr(fast_query, "_http_encode_single", _fake_http)

    # Simulate openai not being imported
    monkeypatch.setitem(sys.modules, "openai", None)

    v1 = fast_query.encode_query_fast(tmp_path, "75 Hz PEMF")
    assert v1 == [0.1, 0.2, 0.3, 0.4]
    assert http_calls == 1

    # Second call hits SQLite LRU cache -> zero HTTP calls
    v2 = fast_query.encode_query_fast(tmp_path, "75 Hz PEMF")
    assert v2 == [0.1, 0.2, 0.3, 0.4]
    assert http_calls == 1

    # Different model -> distinct cache key
    monkeypatch.setattr(fast_query, "get_api_model", lambda v: "Qwen/Qwen3-Embedding-4B")
    v3 = fast_query.encode_query_fast(tmp_path, "75 Hz PEMF")
    assert v3 == [0.1, 0.2, 0.3, 0.4]
    assert http_calls == 2


def test_fast_query_cache_evicts_beyond_max_entries(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PAPERFORGE_CACHE_DIR", str(tmp_path / "cache"))
    for i in range(10):
        fast_query._cache_put(f"k-{i}", [float(i)], max_entries=5)

    hits = sum(1 for i in range(10) if fast_query._cache_get(f"k-{i}") is not None)
    assert hits == 5
    # Newest 5 retained
    assert fast_query._cache_get("k-9") == [9.0]
    assert fast_query._cache_get("k-0") is None
