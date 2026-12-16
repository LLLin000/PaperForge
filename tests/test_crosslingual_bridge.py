"""Cross-lingual bridge tests: fake GTE encoder, fixture DB, no network/vault."""

from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from paperforge.embedding.crosslingual_bridge import (
    bridge_cache_path,
    bridge_candidate_papers,
    fetch_paper_titles,
    has_cjk,
    spawn_detached_build,
    start_title_cache_build_status,
    title_cache_warm,
)
from paperforge.embedding.search import hybrid_search
from paperforge.memory.db import get_memory_db_path
from paperforge.memory.schema import CREATE_BODY_UNITS, CREATE_BODY_UNITS_FTS, CREATE_OBJECT_UNITS, CREATE_PAPERS
from tests.conftest import canonical_test_config

EN_TITLE = "Ultrasound therapy for knee osteoarthritis cartilage repair"
ZH_TITLE = "中文无关论文标题"
ZH_QUERY = "超声治疗膝骨关节炎"
_VECTORS = {
    EN_TITLE: [1.0, 0.0, 0.0],
    ZH_TITLE: [0.0, 1.0, 0.0],
    ZH_QUERY: [0.95, 0.05, 0.0],
}


def _fake_encode(texts):
    return [list(_VECTORS.get(t, [0.0, 0.0, 1.0])) for t in texts]


class _CountingEncoder:
    def __init__(self, fn=_fake_encode):
        self.fn = fn
        self.texts: list[str] = []

    def __call__(self, texts):
        self.texts.extend(texts)
        return self.fn(texts)


def _titles():
    return {"EN1": EN_TITLE, "ZH1": ZH_TITLE}


def test_has_cjk_and_bridge_ranks_english_title_for_chinese_query(tmp_path: Path) -> None:
    assert has_cjk(ZH_QUERY)
    assert not has_cjk("ultrasound therapy")
    ranked, reason = bridge_candidate_papers(
        _titles(), ZH_QUERY, _fake_encode, cache_path=tmp_path / "c.json"
    )
    assert reason is None
    assert ranked and ranked[0][0] == "EN1"


def test_bridge_cache_invalidates_on_title_change(tmp_path: Path) -> None:
    cache = tmp_path / "c.json"
    enc = _CountingEncoder()
    bridge_candidate_papers(_titles(), ZH_QUERY, enc, cache_path=cache)
    first_count = len(enc.texts)

    bridge_candidate_papers(_titles(), ZH_QUERY, enc, cache_path=cache)
    assert len(enc.texts) == first_count + 1  # warm: query only

    changed = _titles()
    changed["EN1"] = "A completely different english title"
    bridge_candidate_papers(changed, ZH_QUERY, enc, cache_path=cache)
    assert len(enc.texts) > first_count + 1  # title change forces rebuild


def test_bridge_corrupt_and_wrong_model_cache_rebuilds(tmp_path: Path) -> None:
    cache = tmp_path / "c.json"
    cache.write_text("{not json", encoding="utf-8")
    ranked, reason = bridge_candidate_papers(
        _titles(), ZH_QUERY, _fake_encode, cache_path=cache
    )
    assert reason is None and ranked[0][0] == "EN1"

    data = json.loads(cache.read_text(encoding="utf-8"))
    data["model"] = "some-other-model"
    cache.write_text(json.dumps(data), encoding="utf-8")
    ranked, reason = bridge_candidate_papers(
        _titles(), ZH_QUERY, _fake_encode, cache_path=cache
    )
    assert reason is None and ranked[0][0] == "EN1"


def test_bridge_degraded_when_encoder_fails(tmp_path: Path) -> None:
    def boom(texts):
        raise RuntimeError("onnx missing")

    ranked, reason = bridge_candidate_papers(
        _titles(), ZH_QUERY, boom, cache_path=tmp_path / "c.json"
    )
    assert ranked == []
    assert reason == "bridge_encode_failed"


def test_bridge_deferred_build_does_not_block_first_query(tmp_path: Path) -> None:
    cache = tmp_path / "c.json"

    def slow_encode(texts):
        if len(texts) > 1:
            time.sleep(0.6)
        return _fake_encode(texts)

    start = time.monotonic()
    ranked, reason = bridge_candidate_papers(
        _titles(), ZH_QUERY, slow_encode, cache_path=cache, build_mode="deferred"
    )
    elapsed = time.monotonic() - start
    assert ranked == []
    assert reason == "bridge_building"
    assert elapsed < 0.4  # interactive path never waits on the full encode

    deadline = time.monotonic() + 10
    while time.monotonic() < deadline and not title_cache_warm(_titles(), cache_path=cache):
        time.sleep(0.05)
    assert title_cache_warm(_titles(), cache_path=cache)

    ranked, reason = bridge_candidate_papers(
        _titles(), ZH_QUERY, _fake_encode, cache_path=cache, build_mode="deferred"
    )
    assert reason is None and ranked[0][0] == "EN1"


def test_bridge_warm_cache_latency(tmp_path: Path) -> None:
    cache = tmp_path / "c.json"
    titles = {f"P{i}": f"Paper title number {i}" for i in range(200)}
    titles["EN1"] = EN_TITLE
    bridge_candidate_papers(titles, ZH_QUERY, _fake_encode, cache_path=cache)

    enc = _CountingEncoder()
    start = time.monotonic()
    ranked, reason = bridge_candidate_papers(titles, ZH_QUERY, enc, cache_path=cache)
    elapsed = time.monotonic() - start
    print(f"warm bridge elapsed={elapsed:.3f}s encoded_texts={len(enc.texts)}")
    assert reason is None and ranked[0][0] == "EN1"
    assert enc.texts == [ZH_QUERY]  # titles served from cache, not re-encoded
    assert elapsed < 2.0


def test_detached_builder_survives_caller_process_exit(tmp_path: Path) -> None:
    """Regression: a daemon thread dies with a short-lived CLI process, so
    the deferred build must run in a detached child that survives exit."""
    import paperforge

    cache = tmp_path / "c.json"
    encoder_file = tmp_path / "fake_encoder.py"
    encoder_file.write_text(
        "import time\n"
        f"_V = {dict(_VECTORS)!r}\n"
        "def encode(texts):\n"
        "    if len(texts) > 1:\n"
        "        time.sleep(1.0)\n"
        "    return [list(_V.get(t, [0.0, 0.0, 1.0])) for t in texts]\n",
        encoding="utf-8",
    )
    driver = tmp_path / "driver.py"
    driver.write_text(
        "import os, sys\n"
        f"sys.path.insert(0, {str(Path(paperforge.__file__).resolve().parents[1])!r})\n"
        "from paperforge.embedding.crosslingual_bridge import bridge_candidate_papers\n"
        f"titles = {{'EN1': {EN_TITLE!r}, 'ZH1': {ZH_TITLE!r}}}\n"
        "def enc(texts):\n"
        "    return [[1.0, 0.0, 0.0] for _ in texts]\n"
        "ranked, reason = bridge_candidate_papers(\n"
        "    titles, " + repr(ZH_QUERY) + ", enc,\n"
        f"    cache_path={str(cache)!r}, build_mode='deferred', vault={str(tmp_path)!r})\n"
        "print(reason, flush=True)\n"
        "os._exit(0)  # simulate CLI process death right after responding\n",
        encoding="utf-8",
    )
    env = dict(os.environ)
    env["PAPERFORGE_BRIDGE_BUILDER_ENCODER"] = str(encoder_file)
    env["PYTHONPATH"] = str(Path(paperforge.__file__).resolve().parents[1])

    start = time.monotonic()
    proc = subprocess.run(
        [sys.executable, str(driver)], capture_output=True, text=True, env=env, timeout=60
    )
    assert proc.returncode == 0, proc.stderr
    assert "bridge_building" in proc.stdout
    assert time.monotonic() - start < 20

    deadline = time.monotonic() + 30
    while time.monotonic() < deadline and not title_cache_warm(_titles(), cache_path=cache):
        time.sleep(0.1)
    assert title_cache_warm(_titles(), cache_path=cache), "detached builder never warmed cache"

    enc = _CountingEncoder()
    ranked, reason = bridge_candidate_papers(_titles(), ZH_QUERY, enc, cache_path=cache)
    assert reason is None and ranked[0][0] == "EN1"
    assert enc.texts == [ZH_QUERY]


def test_cold_deferred_path_does_not_call_encoder_factory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Cold deferred build must not construct/load GTE in the parent:
    the detached child loads it. A short-lived CLI pays no model load
    just to return bridge_building."""
    cache = tmp_path / "c.json"
    encoder_file = tmp_path / "fake_encoder.py"
    encoder_file.write_text(
        "import time\n"
        f"_V = {dict(_VECTORS)!r}\n"
        "def encode(texts):\n"
        "    if len(texts) > 1:\n"
        "        time.sleep(0.5)\n"
        "    return [list(_V.get(t, [0.0, 0.0, 1.0])) for t in texts]\n",
        encoding="utf-8",
    )
    monkeypatch.setenv("PAPERFORGE_BRIDGE_BUILDER_ENCODER", str(encoder_file))

    factory_calls: list[bool] = []

    def _factory():
        factory_calls.append(True)
        raise AssertionError("parent must not construct the GTE encoder on cold deferred path")

    start = time.monotonic()
    ranked, reason = bridge_candidate_papers(
        _titles(), ZH_QUERY, None,
        cache_path=cache, build_mode="deferred", vault=tmp_path,
        encode_factory=_factory,
    )
    elapsed = time.monotonic() - start
    assert ranked == []
    assert reason == "bridge_building"
    assert factory_calls == []
    assert elapsed < 2.0

    # The detached child (fake encoder via env seam) still warms the cache.
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline and not title_cache_warm(_titles(), cache_path=cache):
        time.sleep(0.1)
    assert title_cache_warm(_titles(), cache_path=cache)


def _seed(vault: Path) -> None:
    db_path = get_memory_db_path(vault)
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path))
    try:
        conn.executescript(
            f"""
            CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
            {CREATE_PAPERS}
            {CREATE_BODY_UNITS}
            {CREATE_BODY_UNITS_FTS}
            {CREATE_OBJECT_UNITS}
            """
        )
        conn.execute(
            "INSERT INTO papers (zotero_key, title, first_author, year, journal, domain) VALUES (?,?,?,?,?,?)",
            ("EN1", EN_TITLE, "Smith", 2024, "JOR", "ortho"),
        )
        conn.execute(
            "INSERT INTO papers (zotero_key, title, first_author, year, journal, domain) VALUES (?,?,?,?,?,?)",
            ("ZH1", ZH_TITLE, "Li", 2023, "JCN", "ortho"),
        )
        conn.execute(
            """
            INSERT INTO body_units (unit_id, paper_id, section_path, section_title, unit_text, page_span_json, block_span_json, token_estimate, veto_reason, quality_hints_json, indexable)
            VALUES (?,?,?,?,?, ?, ?, 12, '', '[]', 1)
            """,
            ("EN1:b1", "EN1", "Results", "Results",
             "Ultrasound treatment improved cartilage repair in knee osteoarthritis patients.",
             "[1, 1]", '["p1_b1"]'),
        )
        conn.execute(
            """
            INSERT INTO body_units (unit_id, paper_id, section_path, section_title, unit_text, page_span_json, block_span_json, token_estimate, veto_reason, quality_hints_json, indexable)
            VALUES (?,?,?,?,?, ?, ?, 12, '', '[]', 1)
            """,
            ("ZH1:b1", "ZH1", "结果", "结果", "超声治疗膝骨关节炎的中文正文内容，讨论软骨修复效果。",
             "[1, 1]", '["p1_b9"]'),
        )
        conn.execute(
            "INSERT INTO body_units_fts (unit_id, paper_id, section_path, unit_text) VALUES (?,?,?,?)",
            ("ZH1:b1", "ZH1", "结果", "超声治疗膝骨关节炎的中文正文内容，讨论软骨修复效果。"),
        )
        conn.commit()
    finally:
        conn.close()


def _wire_fakes(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        "paperforge.services.index_pipeline.batch_check_ocr_invalidated",
        lambda vault, pids, **kw: {pid: (False, "current") for pid in pids},
    )
    monkeypatch.setattr("paperforge.reader_gate.filter_readable", lambda vault, chunks, **kw: chunks)

    def fake_vec(conn, vault, query, limit, paper_id=None, **kw):
        zh = {"paper_id": "ZH1", "unit_id": "ZH1:b1", "source": "body",
              "text": "超声治疗膝骨关节炎的中文正文内容，讨论软骨修复效果。", "vec_score": 0.65}
        en = {"paper_id": "EN1", "unit_id": "EN1:b1", "source": "body",
              "text": "Ultrasound treatment improved cartilage repair in knee osteoarthritis patients.",
              "vec_score": 0.42}
        if paper_id == "EN1":
            return [en]
        return [zh]

    monkeypatch.setattr("paperforge.embedding.search._vec_search", fake_vec)


def test_hybrid_bridge_surfaces_english_evidence_for_chinese_query(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    canonical_test_config(tmp_path)
    _seed(tmp_path)
    _wire_fakes(monkeypatch)

    hits = hybrid_search(
        tmp_path, ZH_QUERY, limit=5,
        bridge_encode_fn=_fake_encode, bridge_cache_path=tmp_path / "c.json",
    )
    unit_ids = [h["unit_id"] for h in hits]
    assert "EN1:b1" in unit_ids  # English evidence via bridge, not only Chinese
    assert "ZH1:b1" in unit_ids
    diag = hits[0]["_route_diagnostics"]
    assert diag["crosslingual_bridge"] is True
    assert diag["bridge_attempted"] is True
    assert diag["body_vec"] is True
    assert diag["degraded"] is False
    en_hit = next(h for h in hits if h["unit_id"] == "EN1:b1")
    assert en_hit.get("bridge_rank") == 1
    assert "crosslingual_bridge" in (en_hit.get("channels") or [])


def test_hybrid_bridge_degrades_cleanly_when_encoder_missing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    canonical_test_config(tmp_path)
    _seed(tmp_path)
    _wire_fakes(monkeypatch)

    def boom(texts):
        raise RuntimeError("no gte")

    hits = hybrid_search(
        tmp_path, ZH_QUERY, limit=5,
        bridge_encode_fn=boom, bridge_cache_path=tmp_path / "c.json",
    )
    assert hits  # falls back to existing channels
    diag = hits[0]["_route_diagnostics"]
    assert diag["crosslingual_bridge"] is False
    assert diag["degraded"] is True
    assert diag["degraded_reason"] == "bridge_encode_failed"


def test_route_explanation_is_truthful_not_hardcoded() -> None:
    from paperforge.commands.retrieve import _route_explanation

    # BM25-only hits: hybrid must be False, not hardcoded True.
    bm25_only = [{"bm25_score": 0.8, "vec_score": 0.0, "source": "body"}]
    route = _route_explanation(bm25_only, {"primary_arm": "deep_search"})
    assert route["bm25"] is True
    assert route["body_vec"] is False
    assert route["hybrid"] is False
    assert route["crosslingual_bridge"] is False

    # Diagnostics payload wins and propagates the degraded reason.
    diag_hit = [{
        "bm25_score": 0.0, "vec_score": 0.5, "source": "body",
        "_route_diagnostics": {
            "bm25": False, "body_vec": True, "object_vec": False,
            "crosslingual_bridge": False, "bridge_attempted": True,
            "bridge_hit_count": 0, "degraded": True,
            "degraded_reason": "bridge_building",
        },
    }]
    route = _route_explanation(diag_hit, {"primary_arm": "deep_search"})
    assert route["body_vec"] is True
    assert route["hybrid"] is False
    assert route["degraded"] is True
    assert route["degraded_reason"] == "bridge_building"
    assert route["channels_run"] == ["body_vec"]


def test_retrieve_cli_route_explanation_carries_bridge_diagnostics(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    canonical_test_config(tmp_path)
    _seed(tmp_path)
    _wire_fakes(monkeypatch)
    monkeypatch.setattr("paperforge.reader_gate.filter_readable", lambda vault, chunks, **kw: chunks)

    real_hybrid = hybrid_search

    def hybrid_with_bridge(vault, query, **kw):
        kw.setdefault("bridge_encode_fn", _fake_encode)
        kw.setdefault("bridge_cache_path", tmp_path / "cli_c.json")
        return real_hybrid(vault, query, **kw)

    monkeypatch.setattr("paperforge.embedding.search.hybrid_search", hybrid_with_bridge)

    args = SimpleNamespace(
        vault_path=tmp_path, query=ZH_QUERY, limit=5, offset=0, deep=True,
        paper=None, domain=None, expand=True, evidence_type="all", json=True,
    )
    from paperforge.commands.retrieve import run as retrieve_run

    assert retrieve_run(args) == 0
    payload = json.loads(capsys.readouterr().out)
    runtime = payload["data"]["runtime"]
    assert runtime["package_version"]
    assert runtime["capabilities"]["crosslingual_retrieval"] is True
    route = payload["data"]["route_explanation"]
    assert route["crosslingual_bridge"] is True
    assert route["bridge_attempted"] is True
    assert "body_vec" in route["channels_run"]
    assert route["degraded"] is False
    unit_ids = [m["unit_id"] for m in payload["data"]["matches"]]
    assert "EN1:b1" in unit_ids


def test_bridge_cache_path_isolates_vault_model_and_home(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "pf-home"
    monkeypatch.setenv("PAPERFORGE_HOME", str(home))
    monkeypatch.delenv("PAPERFORGE_BRIDGE_CACHE_DIR", raising=False)
    p_a = bridge_cache_path(tmp_path / "vault_a")
    p_b = bridge_cache_path(tmp_path / "vault_b")
    assert p_a != p_b
    assert str(p_a).startswith(str(home))
    assert "gte-multilingual-base-int8_v" in p_a.name
    assert p_a == bridge_cache_path(tmp_path / "vault_a")
    # explicit env override still namespaces per vault
    override = tmp_path / "override"
    monkeypatch.setenv("PAPERFORGE_BRIDGE_CACHE_DIR", str(override))
    assert bridge_cache_path(tmp_path / "vault_a") != bridge_cache_path(tmp_path / "vault_b")
    assert str(bridge_cache_path(tmp_path / "vault_a")).startswith(str(override))


def test_detached_builder_reports_already_running_and_failed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cache = tmp_path / "c.json"
    marker = cache.with_suffix(".building")
    marker.write_text('{"pid": 99999, "token": "old"}', encoding="utf-8")

    def boom(*args, **kwargs):
        raise AssertionError("duplicate builder must not be spawned")

    monkeypatch.setattr(subprocess, "Popen", boom)
    assert spawn_detached_build(tmp_path / "v", _titles(), cache_path=cache) == "already_running"

    # A spawn failure releases the marker and reports "failed".
    marker.unlink()
    assert spawn_detached_build(tmp_path / "v", _titles(), cache_path=cache) == "failed"
    assert not marker.exists()

    # Already-running never falls back to a second in-process thread.
    marker.write_text('{"pid": 99999, "token": "other"}', encoding="utf-8")
    monkeypatch.setattr(
        "paperforge.embedding.crosslingual_bridge.spawn_detached_build",
        lambda *a, **kw: "already_running",
    )
    monkeypatch.setattr(
        threading,
        "Thread",
        lambda *a, **kw: (_ for _ in ()).throw(AssertionError("thread fallback duplicated build")),
    )
    assert (
        start_title_cache_build_status(
            _titles(), lambda: _fake_encode, cache_path=cache, vault=tmp_path / "v"
        )
        == "already_running"
    )


def test_stale_build_marker_is_reclaimed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cache = tmp_path / "c.json"
    marker = cache.with_suffix(".building")
    marker.write_text('{"pid": 1, "token": "stale"}', encoding="utf-8")
    old = time.time() - 10_000
    os.utime(marker, (old, old))
    spawned: list[list[str]] = []

    class _FakeProc:
        pass

    def fake_popen(cmd, **kwargs):
        spawned.append(list(cmd))
        return _FakeProc()

    monkeypatch.setattr(subprocess, "Popen", fake_popen)
    assert spawn_detached_build(tmp_path / "v", _titles(), cache_path=cache) == "started"
    assert spawned and "--build-token" in spawned[0]


def test_fetch_paper_titles_respects_domain(tmp_path: Path) -> None:
    vault = tmp_path / "v"
    vault.mkdir(parents=True, exist_ok=True)
    canonical_test_config(vault)
    _seed(vault)
    conn = sqlite3.connect(str(get_memory_db_path(vault)))
    try:
        conn.execute(
            "INSERT INTO papers (zotero_key, title, first_author, year, journal, domain) VALUES (?,?,?,?,?,?)",
            ("NEURO1", "Synaptic pruning in Alzheimer disease", "Wang", 2024, "JNR", "neuro"),
        )
        conn.commit()
        all_titles = fetch_paper_titles(conn)
        ortho_titles = fetch_paper_titles(conn, domain="ortho")
        neuro_titles = fetch_paper_titles(conn, domain="neuro")
        assert set(all_titles) >= {"EN1", "ZH1", "NEURO1"}
        assert set(ortho_titles) == {"EN1", "ZH1"}
        assert set(neuro_titles) == {"NEURO1"}
    finally:
        conn.close()


def test_hybrid_bridge_missing_gte_artifacts_reports_truthful_degraded(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    canonical_test_config(tmp_path)
    _seed(tmp_path)
    _wire_fakes(monkeypatch)
    monkeypatch.setattr(
        "paperforge.embedding.providers.fast_query.encode_query_fast",
        lambda _vault, _query: [0.1, 0.2],
    )
    monkeypatch.setattr(
        "paperforge.embedding.crosslingual_bridge.is_potion_active", lambda _v: True
    )
    monkeypatch.setattr(
        "paperforge.embedding.crosslingual_bridge.gte_artifacts_present", lambda: False
    )
    hits = hybrid_search(
        tmp_path, ZH_QUERY, limit=5, bridge_cache_path=tmp_path / "c.json"
    )
    assert hits
    diag = hits[0]["_route_diagnostics"]
    assert diag["bridge_attempted"] is True
    assert diag["degraded"] is True
    assert diag["degraded_reason"] == "gte_artifacts_missing"


def test_crosslingual_eval_harness_has_30_multidomain_pairs() -> None:
    import importlib.util

    root = Path(__file__).resolve().parents[1]
    script = root / "scripts" / "dev" / "retrieval_crosslingual_eval.py"
    spec = importlib.util.spec_from_file_location("_pf_crosslingual_eval", script)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    assert len(mod.PAIRS) == 30
    assert len({p["id"] for p in mod.PAIRS}) == 30
    assert len({p["domain"] for p in mod.PAIRS}) >= 15
    result = mod.evaluate(mod._fake_encode)
    assert result["queries"] == 30
    assert len(result["rows"]) == 30
    for key in ("recall@1", "recall@5", "mrr", "ndcg@5", "warm_query_p95_s"):
        assert 0.0 <= result[key] <= 1.0 or key == "warm_query_p95_s"
