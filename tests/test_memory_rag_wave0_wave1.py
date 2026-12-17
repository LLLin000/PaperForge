"""Regression tests for Wave 0 + Wave 1 Memory DB v7, Embeddings, Hybrid RAG & Context fixes."""

from __future__ import annotations

import builtins
import hashlib
import io
import json
import sqlite3
import struct
import time
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

from tests.conftest import canonical_test_config


# ---------------------------------------------------------------------------
# P0-1: L2-vs-Cosine Vector Math
# ---------------------------------------------------------------------------


def test_vec_distance_to_cosine_exact_for_l2_and_cosine() -> None:
    import math

    from paperforge.embedding.vectors import (
        detect_vec_distance_metric,
        pack_float32_vector,
        vec_distance_to_cosine,
    )
    from paperforge.memory.db import ensure_vec_extension
    from paperforge.memory.schema import _vec_table_ddl

    conn = sqlite3.connect(":memory:")
    ensure_vec_extension(conn)
    conn.execute("CREATE VIRTUAL TABLE vec_legacy_l2 USING vec0(embedding float[4])")
    conn.execute(_vec_table_ddl("vec_new_cos", dim=4))

    assert detect_vec_distance_metric(conn, "vec_legacy_l2") == "l2"
    assert detect_vec_distance_metric(conn, "vec_new_cos") == "cosine"

    # Unit query q = [1, 0, 0, 0]; unit doc d1 with cos = 0.45, d2 with cos = 0.85
    q = [1.0, 0.0, 0.0, 0.0]
    d1 = [0.45, math.sqrt(1.0 - 0.45**2), 0.0, 0.0]
    d2 = [0.85, math.sqrt(1.0 - 0.85**2), 0.0, 0.0]

    for tbl in ("vec_legacy_l2", "vec_new_cos"):
        conn.execute(f"INSERT INTO {tbl}(rowid, embedding) VALUES (1, ?)", (pack_float32_vector(d1),))
        conn.execute(f"INSERT INTO {tbl}(rowid, embedding) VALUES (2, ?)", (pack_float32_vector(d2),))

    for tbl, expected_metric in (("vec_legacy_l2", "l2"), ("vec_new_cos", "cosine")):
        metric = detect_vec_distance_metric(conn, tbl)
        assert metric == expected_metric
        rows = conn.execute(
            f"SELECT rowid, distance FROM {tbl} WHERE embedding MATCH ? AND k = 2 ORDER BY distance",
            (pack_float32_vector(q),),
        ).fetchall()
        sims = {rid: round(vec_distance_to_cosine(dist, metric), 4) for rid, dist in rows}
        assert abs(sims[1] - 0.45) < 1e-4, f"{tbl}: cos=0.45 must not collapse negative, got {sims[1]}"
        assert abs(sims[2] - 0.85) < 1e-4, f"{tbl}: expected 0.85, got {sims[2]}"

    # Edge-case guards
    assert vec_distance_to_cosine(None, "l2") == 0.0
    assert vec_distance_to_cosine(float("nan"), "cosine") == 0.0
    assert vec_distance_to_cosine(2.0, "l2") == -1.0
    assert vec_distance_to_cosine(0.0, "cosine") == 1.0
    conn.close()


# ---------------------------------------------------------------------------
# P0-2: Unblock Zero-API-Key Local ONNX & Keyless Local Ollama + SHA-256
# ---------------------------------------------------------------------------


def test_assess_embedding_preconditions_onnx_local_without_openai_or_key(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from paperforge.services.embedding import assess_embedding_preconditions

    vault = tmp_path / "vault"
    vault.mkdir()
    canonical_test_config(
        vault,
        vector_db_provider_type="onnx_local",
        vector_db_api_model="potion-multilingual-128M",
    )
    monkeypatch.delenv("PAPERFORGE_CREDENTIAL_EMBEDDING__DEFAULT", raising=False)

    real_import = builtins.__import__

    def _no_openai(name, *args, **kwargs):
        if name == "openai":
            raise ModuleNotFoundError("openai intentionally absent")
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", _no_openai)
    monkeypatch.setattr(
        "paperforge.embedding.providers.check_embedding_provider_prereqs",
        lambda _v: {"ok": True},
    )
    monkeypatch.setattr(
        "paperforge.embedding.local_model_manager.get_active_local_model_status",
        lambda _v: {"status": "ready"},
    )

    res = assess_embedding_preconditions(vault)
    assert res["ok"] is True


def test_keyless_local_ollama_allowed_in_preconditions_and_providers(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from paperforge.embedding._config import is_local_keyless_endpoint
    from paperforge.embedding.providers import fast_query
    from paperforge.embedding.providers.requests_fallback import (
        OpenAICompatibleProvider as RequestsProvider,
    )
    from paperforge.services.embedding import assess_embedding_preconditions

    assert is_local_keyless_endpoint("http://127.0.0.1:11434/v1") is True
    assert is_local_keyless_endpoint("http://localhost:11434/v1") is True
    assert is_local_keyless_endpoint("https://api.openai.com/v1") is False

    vault = tmp_path / "vault"
    vault.mkdir()
    canonical_test_config(
        vault,
        vector_db_provider_type="requests",
        vector_db_api_base="http://127.0.0.1:11434/v1",
        vector_db_api_model="nomic-embed-text",
    )
    monkeypatch.setattr("paperforge.embedding._config.get_api_key", lambda _v: "")
    monkeypatch.setattr("paperforge.embedding.providers.fast_query.get_api_key", lambda _v: "")
    monkeypatch.setattr(
        "paperforge.embedding.providers.requests_fallback.get_api_key", lambda _v: ""
    )

    assert assess_embedding_preconditions(vault)["ok"] is True
    prov = RequestsProvider(vault)
    assert prov._api_key == "ollama"

    captured: dict[str, str] = {}

    def _fake_http(base_url, api_key, model, dims, query):
        captured["api_key"] = api_key
        captured["base_url"] = base_url
        return [0.1, 0.2, 0.3]

    monkeypatch.setattr(fast_query, "_http_encode_single", _fake_http)
    monkeypatch.setenv("PAPERFORGE_BYPASS_QUERY_CACHE", "1")
    vec = fast_query.encode_query_fast(vault, "test query")
    assert vec == [0.1, 0.2, 0.3]
    assert captured["api_key"] == "ollama"


def test_index_pipeline_and_runtime_health_support_onnx_local(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from paperforge.memory.runtime_health import _check_vector
    from paperforge.services.index_pipeline import (
        _is_embedding_configured,
        _resolve_provider_labels,
    )

    vault = tmp_path / "vault"
    vault.mkdir()
    canonical_test_config(
        vault,
        vector_db_provider_type="onnx_local",
        vector_db_api_model="potion-multilingual-128M",
    )
    settings_dir = vault / ".obsidian" / "plugins" / "paperforge"
    settings_dir.mkdir(parents=True)
    (settings_dir / "data.json").write_text('{"features": {"vector_db": true}}', encoding="utf-8")

    assert _is_embedding_configured(vault) is True
    _, embed_label = _resolve_provider_labels(vault)
    assert embed_label != "未配置"
    assert "potion-multilingual-128M" in embed_label

    real_import = builtins.__import__

    def _no_openai(name, *args, **kwargs):
        if name == "openai":
            raise ModuleNotFoundError("openai intentionally absent")
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", _no_openai)
    monkeypatch.setattr(
        "paperforge.embedding.providers.check_embedding_provider_prereqs",
        lambda _v: {"ok": True},
    )
    monkeypatch.setattr(
        "paperforge.memory.runtime_health._check_vector_backend",
        lambda _v: {"status": "ok", "evidence": ["Vector DB ready"]},
    )

    vec_health = _check_vector(vault)
    assert vec_health["status"] == "ok"
    assert vec_health["enabled"] is True


def test_local_model_manager_paperforge_home_and_sha256_verification(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from paperforge.embedding.local_model_manager import (
        _download_one_artifact,
        _models_root,
        verify_file_sha256,
    )

    custom_home = tmp_path / "pf-home"
    monkeypatch.delenv("PAPERFORGE_MODELS_DIR", raising=False)
    monkeypatch.setenv("PAPERFORGE_HOME", str(custom_home))
    assert _models_root() == (custom_home / "models").resolve()

    payload = b"onnx-model-test-bytes-123456"
    good_sha = hashlib.sha256(payload).hexdigest()
    bad_sha = "0" * 64

    class _FakeResp:
        def __init__(self, data: bytes, etag: str | None = None) -> None:
            self._buf = io.BytesIO(data)
            self.status = 200
            self.headers = {"Content-Length": str(len(data))}
            if etag:
                self.headers["X-Linked-Etag"] = f'"{etag}"'

        def read(self, n: int = -1) -> bytes:
            return self._buf.read(n)

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    # 1. Valid SHA-256 succeeds
    dest_ok = tmp_path / "ok" / "model_int8.onnx"
    monkeypatch.setattr(
        "paperforge.embedding.local_model_manager._open_url",
        lambda req, timeout=30.0: _FakeResp(payload, etag=good_sha),
    )
    n = _download_one_artifact(
        "https://example.test/model_int8.onnx",
        dest_ok,
        0,
        len(payload),
        lambda _a, _b: None,
        expected_sha256=good_sha,
    )
    assert n == len(payload)
    assert verify_file_sha256(dest_ok, good_sha) == good_sha

    # 2. Mismatched SHA-256 fails closed and never lands dest
    dest_bad = tmp_path / "bad" / "model_int8.onnx"
    with pytest.raises(ValueError, match="SHA-256 checksum mismatch"):
        _download_one_artifact(
            "https://example.test/model_int8.onnx",
            dest_bad,
            0,
            len(payload),
            lambda _a, _b: None,
            expected_sha256=bad_sha,
        )
    assert not dest_bad.exists()
    assert not dest_bad.with_name(".model_int8.onnx.part").exists()


# ---------------------------------------------------------------------------
# P0-3: Biomedical/CJK Search, Query Routing, Locking & AI Context
# ---------------------------------------------------------------------------


def test_query_rewrite_no_rct_rotator_cuff_hijack() -> None:
    from paperforge.embedding.query_rewrite import ABBREVIATIONS, expand_query

    assert "RCT" not in ABBREVIATIONS
    variants = expand_query("RCT meta-analysis outcomes")
    assert all("rotator cuff" not in v.lower() for v in variants)


def test_query_planning_identifier_and_domain_fixes() -> None:
    from paperforge.query_planning import (
        build_query_plan,
        classify_signals,
        detect_citation_key,
        detect_zotero_key,
    )

    # Ordinary 8-letter English words are NEVER Zotero keys
    for word in ("patients", "diabetes", "cortisol", "fracture", "survival", "medicine"):
        assert detect_zotero_key(word) is None, f"{word} misclassified as zotero_key"
        plan = build_query_plan(word, "discover")
        assert plan["identifier"]["type"] is None

    # Real Zotero keys with digits still match
    assert detect_zotero_key("8LZUYXMH") == "8LZUYXMH"
    assert detect_zotero_key("3ceun7t3") == "3CEUN7T3"

    # Biomedical hyphenated symbols are NEVER citation keys
    for bio in ("COVID-19", "PD-1", "anti-PD-1", "T2-weighted", "IL-6", "SARS-CoV-2", "BRCA1-mut"):
        assert detect_citation_key(bio) is None, f"{bio} misclassified as citation_key"

    # Real citation keys still match
    assert detect_citation_key("lin2024electrical") == "lin2024electrical"
    assert detect_citation_key("smith_2023_hcc") == "smith_2023_hcc"

    # Capitalized bio-terms without a year are not author tokens, and ortho terms not hardcoded
    sig = classify_signals("CRISPR Alzheimer galvanotaxis pemf")
    assert sig.author_tokens == []
    assert "galvanotaxis" not in sig.content_terms
    assert "pemf" not in sig.content_terms

    # query_rules and fallback_plan are returned
    plan = build_query_plan("PD-1 immunotherapy", "discover")
    assert isinstance(plan.get("query_rules"), list) and len(plan["query_rules"]) > 0
    assert isinstance(plan.get("fallback_plan"), list) and len(plan["fallback_plan"]) > 0


def test_fts_biomedical_hyphens_and_mixed_en_cjk() -> None:
    from paperforge.embedding.search import _bm25_search
    from paperforge.memory.fts import search_papers, tokenize_for_fts
    from paperforge.memory.schema import ensure_schema

    assert tokenize_for_fts("PD-1") == '"PD-1"'
    assert tokenize_for_fts("COVID-19") == '"COVID-19"'
    assert 'OR "1"' not in tokenize_for_fts("PD-1")

    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    ensure_schema(conn)

    papers = [
        ("P_PD1", "PD-1 blockade in melanoma", "Anti-PD-1 therapy improved survival.", "oncology"),
        ("P_NOISE", "Phase 1 knee trial", "Group 1 received placebo.", "ortho"),
        ("P_HCC", "MRI diagnosis of 肝细胞癌", "肝脏MRI对肝细胞癌早期检出率高。", "radiology"),
        ("P_MRI_KNEE", "MRI of knee meniscus", "Standard 3T MRI protocol for knee.", "radiology"),
    ]
    for idx, (zk, title, abstract, dom) in enumerate(papers, start=1):
        conn.execute(
            "INSERT INTO papers (zotero_key, citation_key, title, year, abstract, domain, lifecycle, ocr_status, deep_reading_status, next_step) "
            "VALUES (?, ?, ?, '2024', ?, ?, 'indexed', 'done', 'pending', 'read')",
            (zk, f"key2024_{idx}", title, abstract, dom),
        )
        conn.execute(
            "INSERT INTO body_units (unit_id, paper_id, section_path, section_title, unit_text, page_span_json, block_span_json, token_estimate, indexable, veto_reason, quality_hints_json) "
            "VALUES (?, ?, 'Results', 'Results', ?, '[1,1]', '[]', 20, 1, '', '[]')",
            (f"{zk}:u1", zk, f"{title}. {abstract}"),
        )
    conn.execute("INSERT INTO body_units_fts(body_units_fts) VALUES('rebuild')")
    conn.commit()

    # Hyphenated biomedical query matches P_PD1, NEVER P_NOISE ("1")
    pd1_hits = search_papers(conn, "PD-1")
    assert [h["zotero_key"] for h in pd1_hits] == ["P_PD1"]

    # Mixed EN+CJK query matches ONLY P_HCC (never drops 肝细胞癌 to match P_MRI_KNEE!)
    hcc_paper_hits = search_papers(conn, "MRI 肝细胞癌")
    assert [h["zotero_key"] for h in hcc_paper_hits] == ["P_HCC"]

    hcc_bm25_hits = _bm25_search(conn, ["MRI 肝细胞癌"], limit=5)
    assert [h["paper_id"] for h in hcc_bm25_hits] == ["P_HCC"]
    conn.close()


def test_paper_context_excludes_agent_annotations_from_user_annotations(tmp_path: Path) -> None:
    from paperforge.commands.paper_context import _load_partitioned_annotations
    from paperforge.memory.schema import ensure_schema

    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    ensure_schema(conn)
    conn.execute(
        "INSERT INTO papers (zotero_key, title, year) VALUES ('K1', 'Test Paper', '2024')"
    )
    conn.execute(
        """INSERT INTO paper_annotations
           (ann_id, paper_id, page, kind, color, intent, author, exact_text, comment, created_at, updated_at)
           VALUES
           ('ann_u1', 'K1', 1, 'highlight', 'yellow', 'question', 'user', 'Sample size n=12', 'Is power sufficient?', '2026-01-01', '2026-01-01'),
           ('ann_a1', 'K1', 2, 'highlight', 'red', 'question', 'agent', 'No blinding reported', 'AI critique: selection bias', '2026-01-02', '2026-01-02')"""
    )
    conn.commit()

    with patch("paperforge.services.annotations_service.list_annotations", return_value=[]):
        user_anns, agent_anns = _load_partitioned_annotations(tmp_path, "K1", conn)

    assert user_anns["total"] == 1
    assert [q["ann_id"] for q in user_anns["questions"]] == ["ann_u1"]
    assert user_anns["questions"][0]["author"] == "user"
    assert agent_anns["total"] == 1
    assert [a["ann_id"] for a in agent_anns["items"]] == ["ann_a1"]
    assert agent_anns["items"][0]["author"] == "agent"
    conn.close()


def test_annotations_service_bounded_writer_lock_raises_busy_error(tmp_path: Path) -> None:
    from filelock import FileLock

    from paperforge.memory.db import get_connection, get_memory_db_path
    from paperforge.memory.schema import ensure_schema
    from paperforge.services.annotations_service import (
        DatabaseBusyError,
        _sync_sqlite_annotation_batch,
    )

    vault = tmp_path / "vault"
    vault.mkdir()
    canonical_test_config(vault)
    db_path = get_memory_db_path(vault)
    conn = get_connection(db_path)
    ensure_schema(conn)
    conn.close()

    # Hold the writer lock as if an embed build is running in another process
    ext_lock = FileLock(str(db_path) + ".write.lock", timeout=1)
    ext_lock.acquire()
    try:
        t0 = time.monotonic()
        with pytest.raises(DatabaseBusyError, match="Database is busy"):
            _sync_sqlite_annotation_batch(
                vault,
                [{"ann_id": "a1", "paper_id": "K1", "page": 1}],
                lock_timeout=0.15,
            )
        elapsed = time.monotonic() - t0
        assert elapsed < 2.0, f"Should fail fast with bounded timeout, took {elapsed:.2f}s"
    finally:
        ext_lock.release()


def test_compaction_and_restore_acquire_reader_barrier(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from contextlib import contextmanager

    from paperforge.commands.memory import _restore_backup
    from paperforge.memory.db import get_connection, get_memory_db_path
    from paperforge.memory.schema import ensure_schema
    from paperforge.services.db_compaction import compact_database

    vault = tmp_path / "vault"
    vault.mkdir()
    canonical_test_config(vault)
    db_path = get_memory_db_path(vault)
    conn = get_connection(db_path)
    ensure_schema(conn)
    conn.execute("INSERT INTO papers (zotero_key, title, year) VALUES ('K1', 'Paper 1', '2024')")
    conn.commit()
    conn.close()

    # 1. Verify compact_database acquires reader_barrier
    barrier_calls: list[Path] = []

    @contextmanager
    def _spy_barrier(p: Path, *, timeout: float = 15.0):
        barrier_calls.append(Path(p))
        yield None

    monkeypatch.setattr("paperforge.memory.db.reader_barrier", _spy_barrier)
    res = compact_database(vault, apply=True, force=True)
    assert res["applied"] is True
    assert db_path in barrier_calls

    # 2. Verify _restore_backup acquires reader_barrier and cleans stale -wal/-shm
    bak = db_path.parent / "paperforge.db.backup"
    c_bak = sqlite3.connect(str(bak))
    ensure_schema(c_bak)
    c_bak.commit()
    c_bak.close()
    Path(str(db_path) + "-wal").write_bytes(b"stale-wal")
    Path(str(db_path) + "-shm").write_bytes(b"stale-shm")

    barrier_calls.clear()
    restore_res = _restore_backup(vault)
    assert restore_res.ok is True
    assert db_path in barrier_calls


# ---------------------------------------------------------------------------
# P1: Binary vec0, Meta Text Dedup, Cloud-Sync WAL Restore, Contextual Retrieval & Reranker
# ---------------------------------------------------------------------------


def test_binary_vec0_and_meta_text_dedup_roundtrip() -> None:
    from paperforge.embedding.builder import (
        EncodedPayload,
        compute_text_sha256,
        write_encoded_payload_to_conn,
    )
    from paperforge.embedding.search import _vec_search
    from paperforge.memory.db import ensure_vec_extension
    from paperforge.memory.schema import _vec_table_ddl, ensure_schema

    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    ensure_vec_extension(conn)
    ensure_schema(conn)
    for t in ("vec_fulltext", "vec_body", "vec_objects"):
        conn.execute(f"DROP TABLE IF EXISTS {t}")
        conn.execute(_vec_table_ddl(t, dim=4))

    conn.execute("INSERT INTO papers (zotero_key, title, year) VALUES ('P1', 'Liver MRI', '2024')")
    conn.execute(
        "INSERT INTO body_units (unit_id, paper_id, section_path, section_title, unit_text, page_span_json, block_span_json, token_estimate, indexable, veto_reason, quality_hints_json) "
        "VALUES ('P1:b1', 'P1', 'Results', 'Results', 'Actual body unit text from body_units', '[1,1]', '[]', 10, 1, '', '[]')"
    )

    outbound = "[Liver MRI | 2024 | Results]\nActual body unit text from body_units"
    payload = EncodedPayload(
        collection_name="paperforge_body",
        texts=[outbound],
        ids=["P1:b1"],
        metadatas=[
            {
                "paper_id": "P1",
                "chunk_index": 0,
                "unit_id": "P1:b1",
                "body_units_hash": "h1",
                "retrieval_policy_version": "l4.body.v3",
            }
        ],
        embeddings=[[1.0, 0.0, 0.0, 0.0]],
    )
    write_encoded_payload_to_conn(conn, payload)
    conn.commit()

    # Meta table deduplicates text (empty text + exact text_sha256)
    mrow = conn.execute("SELECT text, text_sha256 FROM vec_body_meta WHERE unit_id='P1:b1'").fetchone()
    assert mrow["text"] == ""
    assert mrow["text_sha256"] == compute_text_sha256(outbound)

    # vec0 stores packed binary float32 (4 * 4 = 16 bytes)
    vrow = conn.execute("SELECT embedding FROM vec_body LIMIT 1").fetchone()
    assert isinstance(vrow[0], bytes) and len(vrow[0]) == 16
    assert list(struct.unpack("<4f", vrow[0])) == [1.0, 0.0, 0.0, 0.0]

    # _vec_search joins body_units transparently and returns full text + cosine=1.0
    hits = _vec_search(conn, Path("."), "query", limit=5, query_embedding=[1.0, 0.0, 0.0, 0.0])
    assert len(hits) == 1
    assert hits[0]["text"] == "Actual body unit text from body_units"
    assert hits[0]["vec_score"] == 1.0
    conn.close()


def test_cloud_sync_detection_and_wal_restore_after_shadow_publish(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from paperforge.embedding.build_target import BuildTarget, ShadowBuild
    from paperforge.memory.db import is_cloud_synced_path, restore_journal_mode_if_safe

    monkeypatch.delenv("PAPERFORGE_FORCE_DELETE_JOURNAL", raising=False)
    monkeypatch.delenv("PAPERFORGE_ALLOW_WAL", raising=False)

    assert is_cloud_synced_path(tmp_path / "OneDrive" / "vault" / "paperforge.db") is True
    assert is_cloud_synced_path(tmp_path / "Dropbox" / "vault" / "paperforge.db") is True
    assert is_cloud_synced_path(tmp_path / "Google Drive" / "vault" / "paperforge.db") is True
    assert is_cloud_synced_path(tmp_path / "iCloud" / "vault" / "paperforge.db") is True

    # Syncthing .stfolder detection
    sync_dir = tmp_path / "synced_vault"
    (sync_dir / ".stfolder").mkdir(parents=True)
    assert is_cloud_synced_path(sync_dir / "paperforge.db") is True

    # Non-cloud-synced local path restores WAL after ShadowBuild.publish()
    local_dir = tmp_path / "local_vault"
    local_dir.mkdir()
    live = local_dir / "paperforge.db"
    c = sqlite3.connect(str(live))
    c.execute("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)")
    c.commit()
    c.close()

    target = BuildTarget(source_path=live, vector_path=live.with_suffix(".db.build"))
    shadow = ShadowBuild(target)
    shadow.prepare()
    shadow.building()
    shadow.seal()
    shadow.verified()
    shadow.publish()

    check = sqlite3.connect(str(live))
    mode = str(check.execute("PRAGMA journal_mode;").fetchone()[0]).lower()
    check.close()
    assert mode == "wal"

    # Cloud-synced path stays DELETE safely
    cloud_db = tmp_path / "OneDrive" / "paperforge.db"
    cloud_db.parent.mkdir(parents=True)
    c2 = sqlite3.connect(str(cloud_db))
    c2.execute("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)")
    c2.commit()
    c2.close()
    assert restore_journal_mode_if_safe(cloud_db) == "delete"


def test_contextual_prefix_cjk_chunking_and_real_spans() -> None:
    from paperforge.embedding.builder import body_outbound_text
    from paperforge.retrieval.units import (
        build_body_units,
        build_object_units,
        estimate_tokens,
    )

    # Contextual prefix [Title | Year | Section]
    ctx = body_outbound_text(
        {
            "paper_title": "Hepatic MRI Screening",
            "paper_year": "2024",
            "section_path": "Results/Diagnostic Accuracy",
            "unit_text": "Sensitivity reached 92%.",
        }
    )
    assert ctx.startswith("[Hepatic MRI Screening | 2024 | Results/Diagnostic Accuracy]\n")
    assert "Sensitivity reached 92%." in ctx

    # CJK-safe token budgeting splits long Chinese text (~384 tok budget, with overlap)
    cjk_para1 = "肝细胞癌的磁共振成像特征分析显示动脉期明显强化与门脉期廓清。" * 15
    cjk_para2 = "本研究共纳入三百例慢性乙型肝炎肝硬化患者并随访五年统计生存率。" * 15
    assert estimate_tokens(cjk_para1) > 384

    tree = {
        "paper_id": "P_CJK",
        "nodes": [
            {
                "node_id": "sec:results",
                "title": "结果",
                "level": 1,
                "page_span": [1, 2],
                "own_block_ids": ["p1:b1", "p2:b2"],
                "subtree_block_ids": ["p1:b1", "p2:b2", "p2:fig1"],
                "children": [],
            }
        ],
    }
    blocks = [
        {"block_id": "b1", "page": 1, "role": "body_paragraph", "text": cjk_para1},
        {
            "block_id": "b2",
            "page": 2,
            "role": "body_paragraph",
            "text": "As shown in Figure 1, sensitivity reached 92% across cohorts. " + cjk_para2,
        },
        {"block_id": "fig1", "page": 2, "role": "figure_caption", "text": "Figure 1. ROC curve."},
    ]
    body_units = build_body_units(tree=tree, structured_blocks=blocks)
    assert len(body_units) >= 2
    assert all(u["block_span"] for u in body_units), "block_span must be populated"
    assert any("p1:b1" in u["block_span"] for u in body_units)
    assert any("p2:b2" in u["block_span"] for u in body_units)

    obj_units = build_object_units(
        tree=tree,
        structured_blocks=blocks,
        role_index={
            "figure_captions": [
                {"figure_id": "Figure 1", "page": 2, "block_id": "fig1", "text": "Figure 1. ROC curve."}
            ]
        },
    )
    assert len(obj_units) == 1
    assert obj_units[0]["block_span"] == ["p2:fig1"]
    assert "Figure 1" in obj_units[0]["nearby_body_text"]


def test_rule_reranker_confidence_calibration_and_post_rerank_diversity() -> None:
    from paperforge.commands.retrieve import _is_low_confidence_semantic_result
    from paperforge.retrieval.engine import (
        RetrievalPolicy,
        build_candidate_pool,
        rank_candidate_pool,
    )

    # 1. Weak vector-only pool must NOT clamp top score >= 0.85; triggers low-confidence warning
    weak_pool = build_candidate_pool(
        "obscure clinical term",
        bm25_hits=[],
        body_vec_hits=[
            {"paper_id": "P1", "unit_id": "u1", "source": "body", "text": "Marginally related text here.", "vec_score": 0.28},
            {"paper_id": "P2", "unit_id": "u2", "source": "body", "text": "Another distant passage here.", "vec_score": 0.21},
        ],
        object_vec_hits=[],
    )
    weak_ranked = rank_candidate_pool(weak_pool, limit=5)
    assert weak_ranked[0]["score"] < 0.62
    assert _is_low_confidence_semantic_result(weak_ranked) is True

    # 2. Strong multi-channel pool retains high calibrated confidence
    strong_pool = build_candidate_pool(
        "hepatic MRI sensitivity",
        bm25_hits=[
            {"paper_id": "P1", "unit_id": "u1", "source": "body", "text": "Hepatic MRI sensitivity was 92%.", "bm25_score": 0.82},
        ],
        body_vec_hits=[
            {"paper_id": "P1", "unit_id": "u1", "source": "body", "text": "Hepatic MRI sensitivity was 92%.", "vec_score": 0.84},
        ],
        object_vec_hits=[],
    )
    strong_ranked = rank_candidate_pool(strong_pool, limit=5)
    assert strong_ranked[0]["score"] >= 0.80
    assert _is_low_confidence_semantic_result(strong_ranked) is False

    # 3. Post-rerank max_per_paper diversity enforced AFTER custom cross-encoder reranker
    class _BiasedReranker:
        """Ranks all 4 chunks of paper P_DOM above paper P_ALT."""

        def rerank(self, query, candidates, *, limit, offset=0):
            ordered = sorted(
                candidates,
                key=lambda c: (1 if c["paper_id"] == "P_DOM" else 0, float(c.get("vec_score") or 0.0)),
                reverse=True,
            )
            return ordered[offset : offset + limit]

    div_pool = build_candidate_pool(
        "clinical outcomes",
        bm25_hits=[],
        body_vec_hits=[
            {"paper_id": "P_DOM", "unit_id": f"d{i}", "source": "body", "text": f"Dominant chunk {i}", "vec_score": 0.85 - i * 0.01}
            for i in range(4)
        ]
        + [
            {"paper_id": "P_ALT", "unit_id": "a1", "source": "body", "text": "Alternative paper chunk", "vec_score": 0.78},
            {"paper_id": "P_ALT2", "unit_id": "a2", "source": "body", "text": "Second alternative paper", "vec_score": 0.77},
        ],
        object_vec_hits=[],
    )
    reranked = rank_candidate_pool(
        div_pool,
        limit=4,
        policy=RetrievalPolicy(max_per_paper=2),
        reranker=_BiasedReranker(),
    )
    assert len(reranked) == 4
    p_dom_count = sum(1 for r in reranked if r["paper_id"] == "P_DOM")
    assert p_dom_count <= 2, f"max_per_paper=2 violated after reranker: {[r['paper_id'] for r in reranked]}"
