"""Unit tests for EasyScholar anti-ban guardrails in journal_metrics & asset_index.

Covers:
  a) SQLite negative caching (7d TTL for easyscholar_miss, 90d TTL for valid hits);
  b) Per-sync live lookup cap (PAPERFORGE_EASYSCHOLAR_MAX_PER_SYNC) & multi-sync backfill;
  c) HTTP 429 / 403 & 3-consecutive-error circuit breaker with cooldown persistence;
  d) Normalized-name in-memory dedup across 5 papers (varying case / ISSN) -> 1 HTTP call;
  e) Per-request politeness throttle (PAPERFORGE_EASYSCHOLAR_MIN_INTERVAL_S);
  f) End-to-end build_index() batch integration.
"""

from __future__ import annotations

import io
import json
import time
import urllib.error
from contextlib import closing
from pathlib import Path

import pytest

from paperforge import journal_metrics as jm
from paperforge.memory.db import get_connection, get_memory_db_path
from tests.conftest import canonical_test_config


class _FakeResp(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


def _reset_jm_state() -> None:
    jm._INMEM_CACHE.clear()
    jm._INMEM_MISS_OFFLINE.clear()
    jm._INMEM_MISS_NETWORK.clear()
    jm._LOCAL_DB_CACHE.clear()
    jm._MODE_CACHE.clear()
    jm.reset_easyscholar_sync_budget(clear_cooldown=True)


def _setup_vault(tmp_path: Path, *, mode: str = "easyscholar") -> Path:
    vault = tmp_path / "vault"
    vault.mkdir(parents=True, exist_ok=True)
    canonical_test_config(vault, system_dir=".paperforge", journal_metrics_mode=mode)
    return vault


def test_sqlite_negative_cache_miss_persists_and_respects_7d_vs_90d_ttl(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _reset_jm_state()
    vault = _setup_vault(tmp_path, mode="easyscholar")
    monkeypatch.setenv("PAPERFORGE_EASYSCHOLAR_MIN_INTERVAL_S", "0")
    monkeypatch.setattr("paperforge.credentials.resolve", lambda key: "test-es-key")

    calls: list[str] = []

    def _fake_urlopen(req, timeout=3.5):
        url = req.full_url if hasattr(req, "full_url") else str(req)
        calls.append(url)
        if "Nature+Medicine" in url:
            return _FakeResp(
                json.dumps(
                    {
                        "code": 200,
                        "data": {"officialRank": {"all": {"sciif": "58.7", "sci": "Q1", "sciUp": "医学1区"}}},
                    }
                ).encode("utf-8")
            )
        # Unmatched journal (genuinely unknown title, no alias fallback)
        return _FakeResp(json.dumps({"code": 200, "data": {"officialRank": {"all": {}}}}).encode("utf-8"))

    monkeypatch.setattr("urllib.request.urlopen", _fake_urlopen)

    # 1st lookup of unmatched journal -> 1 HTTP call, persists easyscholar_miss
    res1 = jm.lookup_journal_metric("Unknown Quarterly Journal", "", vault, allow_network=True)
    assert res1 == {"impact_factor": "", "impact_factor_source": "", "journal_partition": ""}
    assert len(calls) == 1

    # Verify persisted row in SQLite
    db_path = get_memory_db_path(vault)
    with closing(get_connection(db_path)) as conn:
        row = conn.execute(
            "SELECT impact_factor, impact_factor_source FROM journal_metrics WHERE journal_key = ?",
            (jm.normalize_journal_key("Unknown Quarterly Journal", ""),),
        ).fetchone()
    assert row is not None
    assert tuple(row) == ("", "easyscholar_miss")

    # Simulate a brand-new sync process (clear all in-memory caches)
    jm._INMEM_CACHE.clear()
    jm._INMEM_MISS_OFFLINE.clear()
    jm._INMEM_MISS_NETWORK.clear()
    jm.reset_easyscholar_sync_budget(clear_cooldown=True)

    # 2nd lookup MUST make 0 HTTP calls!
    res2 = jm.lookup_journal_metric("Unknown Quarterly Journal", "", vault, allow_network=True)
    assert res2 == {"impact_factor": "", "impact_factor_source": "", "journal_partition": ""}
    assert len(calls) == 1

    # Also test a valid hit ("Nature Medicine") has 90-day TTL while miss expires after 7 days
    hit1 = jm.lookup_journal_metric("Nature Medicine", "", vault, allow_network=True)
    assert hit1["impact_factor"] == "58.7"
    assert len(calls) == 2

    # Age miss by 8 days (>7d) and "Nature Medicine" hit by 30 days (<90d)
    now = time.time()
    with closing(get_connection(db_path)) as conn:
        conn.execute(
            "UPDATE journal_metrics SET fetched_at = ? WHERE journal_key = ?",
            (now - 8 * 86400, jm.normalize_journal_key("Unknown Quarterly Journal", "")),
        )
        conn.execute(
            "UPDATE journal_metrics SET fetched_at = ? WHERE journal_key = ?",
            (now - 30 * 86400, jm.normalize_journal_key("Nature Medicine", "")),
        )
        conn.commit()

    jm._INMEM_CACHE.clear()
    jm._INMEM_MISS_OFFLINE.clear()
    jm._INMEM_MISS_NETWORK.clear()
    jm.reset_easyscholar_sync_budget(clear_cooldown=True)

    # 30-day-old valid hit still served from SQLite (0 HTTP calls)
    hit2 = jm.lookup_journal_metric("Nature Medicine", "", vault, allow_network=True)
    assert hit2["impact_factor"] == "58.7"
    assert len(calls) == 2

    # 8-day-old miss has expired and re-queries EasyScholar (1 HTTP call)
    res3 = jm.lookup_journal_metric("Unknown Quarterly Journal", "", vault, allow_network=True)
    assert res3["impact_factor"] == ""
    assert len(calls) == 3


def test_per_sync_cap_limits_live_unique_journals_and_backfills_next_sync(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _reset_jm_state()
    vault = _setup_vault(tmp_path, mode="easyscholar")
    monkeypatch.setenv("PAPERFORGE_EASYSCHOLAR_MIN_INTERVAL_S", "0")
    monkeypatch.setenv("PAPERFORGE_EASYSCHOLAR_MAX_PER_SYNC", "3")
    monkeypatch.setattr("paperforge.credentials.resolve", lambda key: "test-es-key")

    calls: list[str] = []

    def _fake_urlopen(req, timeout=3.5):
        url = req.full_url if hasattr(req, "full_url") else str(req)
        calls.append(url)
        return _FakeResp(
            json.dumps(
                {
                    "code": 200,
                    "data": {"officialRank": {"all": {"sciif": "5.2", "sci": "Q1"}}},
                }
            ).encode("utf-8")
        )

    monkeypatch.setattr("urllib.request.urlopen", _fake_urlopen)

    journals = [f"Unique Journal {i}" for i in range(1, 8)]

    # Sync batch #1: only first 3 live uncached journals should hit HTTP
    with jm.easyscholar_sync_batch():
        results_1 = [jm.lookup_journal_metric(j, "", vault, allow_network=True) for j in journals]

    assert len(calls) == 3
    assert [r["impact_factor"] for r in results_1[:3]] == ["5.2", "5.2", "5.2"]
    assert [r["impact_factor"] for r in results_1[3:]] == ["", "", "", ""]

    # Sync batch #2: journals 1..3 come from cache (0 HTTP, 0 budget), journals 4..6 backfill!
    with jm.easyscholar_sync_batch():
        results_2 = [jm.lookup_journal_metric(j, "", vault, allow_network=True) for j in journals]

    assert len(calls) == 6
    assert [r["impact_factor"] for r in results_2[:6]] == ["5.2"] * 6
    assert results_2[6]["impact_factor"] == ""


def test_http_429_and_403_immediately_trip_circuit_breaker(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    for status_code in (429, 403):
        _reset_jm_state()
        vault = _setup_vault(tmp_path / f"v_{status_code}", mode="easyscholar")
        monkeypatch.setenv("PAPERFORGE_EASYSCHOLAR_MIN_INTERVAL_S", "0")
        monkeypatch.setenv("PAPERFORGE_EASYSCHOLAR_MAX_PER_SYNC", "25")
        monkeypatch.setattr("paperforge.credentials.resolve", lambda key: "test-es-key")

        calls: list[str] = []

        def _fake_urlopen(req, timeout=3.5, _code=status_code, _calls=calls):
            url = req.full_url if hasattr(req, "full_url") else str(req)
            _calls.append(url)
            raise urllib.error.HTTPError(url, _code, "Rate limited", hdrs=None, fp=None)

        monkeypatch.setattr("urllib.request.urlopen", _fake_urlopen)

        with jm.easyscholar_sync_batch():
            for i in range(5):
                res = jm.lookup_journal_metric(f"Blocked Journal {i}", "", vault, allow_network=True)
                assert res["impact_factor"] == ""

        # Immediately stopped after the 1st 429/403 -> 0 further HTTP calls!
        assert len(calls) == 1
        stats = jm.get_easyscholar_guard_stats()
        assert stats["breaker_tripped"] is True
        assert float(stats["cooldown_until"]) > time.time()

        # Starting another sync immediately still honors active cooldown (0 HTTP calls)
        with jm.easyscholar_sync_batch():
            res_after = jm.lookup_journal_metric("Another Journal", "", vault, allow_network=True)
            assert res_after["impact_factor"] == ""
        assert len(calls) == 1

        # Rate-limited journal must NOT be poisoned into SQLite as easyscholar_miss
        db_path = get_memory_db_path(vault)
        assert not db_path.is_file()


def test_three_consecutive_errors_trip_circuit_breaker(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _reset_jm_state()
    vault = _setup_vault(tmp_path, mode="easyscholar")
    monkeypatch.setenv("PAPERFORGE_EASYSCHOLAR_MIN_INTERVAL_S", "0")
    monkeypatch.setattr("paperforge.credentials.resolve", lambda key: "test-es-key")

    calls: list[str] = []

    def _fake_urlopen(req, timeout=3.5):
        url = req.full_url if hasattr(req, "full_url") else str(req)
        calls.append(url)
        raise urllib.error.URLError("connection reset")

    monkeypatch.setattr("urllib.request.urlopen", _fake_urlopen)

    with jm.easyscholar_sync_batch():
        for i in range(6):
            res = jm.lookup_journal_metric(f"Error Journal {i}", "", vault, allow_network=True)
            assert res["impact_factor"] == ""

    assert len(calls) == 3
    stats = jm.get_easyscholar_guard_stats()
    assert stats["breaker_tripped"] is True
    assert stats["consecutive_errors"] == 3


def test_same_journal_across_5_papers_makes_only_1_http_call(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _reset_jm_state()
    vault = _setup_vault(tmp_path, mode="easyscholar")
    monkeypatch.setenv("PAPERFORGE_EASYSCHOLAR_MIN_INTERVAL_S", "0")
    monkeypatch.setattr("paperforge.credentials.resolve", lambda key: "test-es-key")

    calls: list[str] = []

    def _fake_urlopen(req, timeout=3.5):
        url = req.full_url if hasattr(req, "full_url") else str(req)
        calls.append(url)
        if "Unmatched" in url:
            return _FakeResp(json.dumps({"code": 200, "data": {"officialRank": {"all": {}}}}).encode("utf-8"))
        return _FakeResp(
            json.dumps(
                {
                    "code": 200,
                    "data": {"officialRank": {"all": {"sciif": "18.4", "sci": "Q1", "sciUp": "医学1区"}}},
                }
            ).encode("utf-8")
        )

    monkeypatch.setattr("urllib.request.urlopen", _fake_urlopen)

    # 5 papers from same journal with varying casing, punctuation, and ISSNs
    variants = [
        ("Bioactive Materials", "2452-199X"),
        ("bioactive materials", ""),
        ("BIOACTIVE MATERIALS.", "9999-8888"),
        ("Bioactive  Materials", "2452-199X"),
        ("Bioactive Materials", ""),
    ]
    with jm.easyscholar_sync_batch():
        for name, issn in variants:
            res = jm.lookup_journal_metric(name, "", vault, issn=issn, allow_network=True)
            assert res["impact_factor"] == "18.4"
            assert res["impact_factor_source"] == "jcr"

    assert len(calls) == 1

    # Also verify 5 papers sharing an unmatched journal trigger only 1 HTTP call
    miss_variants = [
        ("Unmatched Quarterly", "1111-2222"),
        ("unmatched quarterly", ""),
        ("UNMATCHED QUARTERLY.", "3333-4444"),
        ("Unmatched  Quarterly", ""),
        ("Unmatched Quarterly", "1111-2222"),
    ]
    with jm.easyscholar_sync_batch():
        for name, issn in miss_variants:
            res = jm.lookup_journal_metric(name, "", vault, issn=issn, allow_network=True)
            assert res["impact_factor"] == ""

    assert len(calls) == 2


def test_per_request_politeness_throttle_enforces_min_interval(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _reset_jm_state()
    vault = _setup_vault(tmp_path, mode="easyscholar")
    monkeypatch.setenv("PAPERFORGE_EASYSCHOLAR_MIN_INTERVAL_S", "0.35")
    monkeypatch.setattr("paperforge.credentials.resolve", lambda key: "test-es-key")

    fake_now = [100.0]
    sleeps: list[float] = []

    def _fake_monotonic() -> float:
        return fake_now[0]

    def _fake_sleep(sec: float) -> None:
        sleeps.append(sec)
        fake_now[0] += sec

    monkeypatch.setattr(jm.time, "monotonic", _fake_monotonic)
    monkeypatch.setattr(jm.time, "sleep", _fake_sleep)

    def _fake_urlopen(req, timeout=3.5):
        fake_now[0] += 0.05  # simulate 50ms HTTP latency
        return _FakeResp(
            json.dumps({"code": 200, "data": {"officialRank": {"all": {"sciif": "4.0", "sci": "Q2"}}}}).encode("utf-8")
        )

    monkeypatch.setattr("urllib.request.urlopen", _fake_urlopen)

    with jm.easyscholar_sync_batch():
        jm.lookup_journal_metric("Throttle Journal A", "", vault, allow_network=True)
        jm.lookup_journal_metric("Throttle Journal B", "", vault, allow_network=True)
        jm.lookup_journal_metric("Throttle Journal C", "", vault, allow_network=True)

    # First call doesn't sleep; 2nd & 3rd sleep ~0.30s (0.35 - 0.05) each
    assert len(sleeps) == 2
    assert all(pytest.approx(0.30, abs=1e-6) == s for s in sleeps)


def test_build_index_uses_easyscholar_sync_batch_dedup_and_cap(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _reset_jm_state()
    vault = _setup_vault(tmp_path, mode="easyscholar")
    monkeypatch.setenv("PAPERFORGE_EASYSCHOLAR_MIN_INTERVAL_S", "0")
    monkeypatch.setenv("PAPERFORGE_EASYSCHOLAR_MAX_PER_SYNC", "2")
    monkeypatch.setattr("paperforge.credentials.resolve", lambda key: "test-es-key")

    from paperforge.worker._utils import pipeline_paths
    from paperforge.worker.asset_index import build_index

    paths = pipeline_paths(vault)
    paths["exports"].mkdir(parents=True, exist_ok=True)
    paths["config"].parent.mkdir(parents=True, exist_ok=True)
    paths["config"].write_text(
        json.dumps({"collections": {}, "domains": [{"export_file": "demo.json", "domain": "Demo"}]}),
        encoding="utf-8",
    )
    export_items = [
        {"key": "P0000001", "title": "Paper 1", "publicationTitle": "Alpha Journal", "creators": [], "date": "2025"},
        {"key": "P0000002", "title": "Paper 2", "publicationTitle": "Alpha Journal", "creators": [], "date": "2025"},
        {"key": "P0000003", "title": "Paper 3", "publicationTitle": "Beta Journal", "creators": [], "date": "2025"},
        {"key": "P0000004", "title": "Paper 4", "publicationTitle": "Gamma Journal", "creators": [], "date": "2025"},
    ]
    (paths["exports"] / "demo.json").write_text(json.dumps({"items": export_items}), encoding="utf-8")

    calls: list[str] = []

    def _fake_urlopen(req, timeout=3.5):
        url = req.full_url if hasattr(req, "full_url") else str(req)
        calls.append(url)
        return _FakeResp(
            json.dumps({"code": 200, "data": {"officialRank": {"all": {"sciif": "7.5", "sci": "Q1"}}}}).encode("utf-8")
        )

    monkeypatch.setattr("urllib.request.urlopen", _fake_urlopen)

    count = build_index(vault, force_rebuild=True)
    assert count == 4
    # Alpha (deduped across P1+P2 -> 1 call) + Beta (1 call); Gamma capped -> total 2 calls!
    assert len(calls) == 2

    # 2nd rebuild backfills Gamma (1 call) while Alpha & Beta come from cache (0 calls)!
    count2 = build_index(vault, force_rebuild=True)
    assert count2 == 4
    assert len(calls) == 3
