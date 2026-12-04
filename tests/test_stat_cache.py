"""Unit tests for pooled stat_cache, cached_stat_verdict, and batch_stat_cache."""

from __future__ import annotations

import os
import time
from pathlib import Path

import pytest

from paperforge.core.stat_cache import (
    batch_stat_cache,
    bypass_stat_cache,
    cached_concat_sha256_hex,
    cached_sha256_hex,
    cached_stat_verdict,
    clear_memory_cache,
    reset_stat_cache_connections,
)


@pytest.fixture(autouse=True)
def _isolated_cache(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    cache_dir = tmp_path / "pf_cache"
    monkeypatch.setenv("PAPERFORGE_CACHE_DIR", str(cache_dir))
    clear_memory_cache()
    reset_stat_cache_connections()
    yield
    clear_memory_cache()
    reset_stat_cache_connections()


def _age_file(path: Path, seconds_ago: float = 10.0) -> None:
    past = time.time() - seconds_ago
    os.utime(path, (past, past))


def test_cached_stat_verdict_hits_and_invalidates_on_mutation(tmp_path: Path):
    target = tmp_path / "sample.jsonl"
    target.write_text('{"a": 1}\n', encoding="utf-8")
    _age_file(target, 15.0)

    calls = 0

    def compute():
        nonlocal calls
        calls += 1
        return None if "bad" not in target.read_text(encoding="utf-8") else "invalid"

    # First call computes & persists
    assert cached_stat_verdict([target], "test_ns", compute) is None
    assert calls == 1

    # Second call hits memory cache
    assert cached_stat_verdict([target], "test_ns", compute) is None
    assert calls == 1

    # Clearing memory cache still hits SQLite DB
    clear_memory_cache()
    assert cached_stat_verdict([target], "test_ns", compute) is None
    assert calls == 1

    # Mutating file invalidates cache (different size/mtime)
    target.write_text("bad json\n", encoding="utf-8")
    _age_file(target, 10.0)
    assert cached_stat_verdict([target], "test_ns", compute) == "invalid"
    assert calls == 2


def test_cached_stat_verdict_skips_cache_within_racy_window(tmp_path: Path):
    target = tmp_path / "fresh.jsonl"
    target.write_text('{"ok": true}\n', encoding="utf-8")
    # File was just written (<2s ago) -> racy window -> never cached
    calls = 0

    def compute():
        nonlocal calls
        calls += 1
        return "ok"

    assert cached_stat_verdict([target], "racy_ns", compute) == "ok"
    assert cached_stat_verdict([target], "racy_ns", compute) == "ok"
    assert calls == 2


def test_batch_stat_cache_defers_commit_and_persists_all(tmp_path: Path):
    files = []
    for idx in range(5):
        f = tmp_path / f"f{idx}.jsonl"
        f.write_text(f'{{"i": {idx}}}\n', encoding="utf-8")
        _age_file(f, 20.0)
        files.append(f)

    calls = 0
    with batch_stat_cache():
        for f in files:
            assert cached_stat_verdict([f], "batch_ns", lambda: "clean") == "clean"
            calls += 1

    clear_memory_cache()
    reset_stat_cache_connections()

    # All 5 must be persisted in SQLite after batch exit
    recompute_calls = 0
    for f in files:
        def _recompute():
            nonlocal recompute_calls
            recompute_calls += 1
            return "clean"

        assert cached_stat_verdict([f], "batch_ns", _recompute) == "clean"
    assert calls == 5
    assert recompute_calls == 0


def test_atomic_replace_preserving_size_and_mtime_invalidates_all_caches(tmp_path: Path):
    """Backup restore / sync-tool replacement with identical size & mtime_ns must miss via ctime_ns/inode."""
    target = tmp_path / "payload.json"
    other = tmp_path / "other.json"
    target.write_bytes(b"AAAA_BBBB_1111")
    other.write_bytes(b"HEADER")
    fixed_ns = time.time_ns() - 20_000_000_000  # 20s ago (non-racy)
    os.utime(target, ns=(fixed_ns, fixed_ns))
    os.utime(other, ns=(fixed_ns, fixed_ns))

    digest1 = cached_sha256_hex(target)
    concat1 = cached_concat_sha256_hex([other, target])
    verdict_calls = 0

    def compute_verdict():
        nonlocal verdict_calls
        verdict_calls += 1
        return target.read_text(encoding="ascii")

    assert cached_stat_verdict([other, target], "replace_ns", compute_verdict) == "AAAA_BBBB_1111"
    assert verdict_calls == 1

    # Replace target via atomic rename with exact same byte length and identical mtime_ns
    staging = tmp_path / "payload.json.tmp"
    staging.write_bytes(b"AAAA_BBBB_2222")
    os.utime(staging, ns=(fixed_ns, fixed_ns))
    os.replace(staging, target)

    # Force SQLite check as well by clearing memory cache
    clear_memory_cache()
    digest2 = cached_sha256_hex(target)
    concat2 = cached_concat_sha256_hex([other, target])
    verdict2 = cached_stat_verdict([other, target], "replace_ns", compute_verdict)

    assert digest2 != digest1
    assert concat2 != concat1
    assert verdict2 == "AAAA_BBBB_2222"
    assert verdict_calls == 2


def test_bypass_stat_cache_forces_recompute(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    target = tmp_path / "strict.json"
    target.write_text("v1", encoding="utf-8")
    _age_file(target, 20.0)

    calls = 0

    def compute():
        nonlocal calls
        calls += 1
        return f"call_{calls}"

    assert cached_stat_verdict([target], "strict_ns", compute) == "call_1"
    assert cached_stat_verdict([target], "strict_ns", compute) == "call_1"
    assert calls == 1

    with bypass_stat_cache():
        assert cached_stat_verdict([target], "strict_ns", compute) == "call_2"
        assert calls == 2

    monkeypatch.setenv("PAPERFORGE_BYPASS_STAT_CACHE", "1")
    assert cached_stat_verdict([target], "strict_ns", compute) == "call_3"
    assert calls == 3



def test_batch_stat_cache_preload_and_write_visibility(tmp_path: Path):
    target = tmp_path / "batch_preload.json"
    target.write_text("hello-batch", encoding="utf-8")
    _age_file(target, 20.0)

    # Populate persistent cache outside batch
    h1 = cached_sha256_hex(target)
    clear_memory_cache()

    # Inside batch_stat_cache(), preload serves hit without touching SQLite per-get,
    # and new writes within the same batch are immediately visible.
    other = tmp_path / "batch_new.json"
    other.write_text("new-in-batch", encoding="utf-8")
    _age_file(other, 20.0)
    with batch_stat_cache():
        assert cached_sha256_hex(target) == h1
        h2 = cached_sha256_hex(other)
        clear_memory_cache()
        assert cached_sha256_hex(other) == h2
