"""Upgrade, restart recovery, and cross-model shadow safety tests."""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path

import pytest

from paperforge.embedding._config import (
    LOCAL_FAST_ENDPOINT,
    LOCAL_FAST_HF_REPO,
    LOCAL_ONNX_ENDPOINT,
    LOCAL_ONNX_HF_REPO,
)
from paperforge.embedding.build_target import BuildTarget, BuildTargetError, ShadowBuild
from paperforge.embedding.dim_detect import ensure_vec_tables
from paperforge.embedding.substrate import (
    candidate_matches_configured_identity,
    effective_vector_db,
)
from paperforge.memory.db import WriterLock, ensure_vec_extension, get_connection
from paperforge.memory.schema import ensure_schema
from paperforge.services.embedding import run_embedding_build


def _write_vault_config(vault: Path, *, provider: str, base: str, model: str) -> None:
    cfg = {
        "schema_version": 2,
        "vault_config": {"system_dir": ".paperforge"},
        "local_embedding_enabled": provider == "onnx_local",
        "vector_db_provider_type": provider,
        "vector_db_api_base": base,
        "vector_db_api_model": model,
    }
    (vault / "paperforge.json").write_text(json.dumps(cfg), encoding="utf-8")


def _seed_paper_with_body(vault: Path, live: Path, key: str, text: str) -> dict:
    conn = get_connection(live)
    ensure_vec_extension(conn)
    ensure_schema(conn)
    conn.execute(
        "INSERT OR REPLACE INTO papers(zotero_key, title, ocr_status) VALUES (?, ?, 'done')",
        (key, f"Paper {key}"),
    )
    conn.execute(
        "INSERT OR REPLACE INTO body_units(unit_id, paper_id, section_path, section_level, section_title, unit_text, unit_kind, part_ordinal, page_span_json, block_span_json, token_estimate, indexable, veto_reason, quality_hints_json) "
        "VALUES (?, ?, 'intro', 1, 'Intro', ?, 'paragraph', 0, '[1]', '[]', 10, 1, '', '{}')",
        (f"{key}:b0", key, text),
    )
    conn.commit()
    conn.close()
    return {"zotero_key": key, "title": f"Paper {key}", "ocr_status": "done"}


def _seed_shadow_with_identity(
    cand: Path, *, dim: int, model: str, endpoint: str, key: str = "P1"
) -> None:
    conn = get_connection(cand)
    ensure_vec_extension(conn)
    ensure_schema(conn)
    for tbl in ("vec_fulltext", "vec_body", "vec_objects"):
        conn.execute(f"DROP TABLE IF EXISTS {tbl}")
        conn.execute(f"CREATE VIRTUAL TABLE {tbl} USING vec0(embedding float[{dim}])")
    vec_json = json.dumps([0.1] * dim)
    cur = conn.execute("INSERT INTO vec_body(embedding) VALUES (?)", (vec_json,))
    conn.execute(
        "INSERT INTO vec_body_meta(rowid, paper_id, chunk_index, unit_id, text) VALUES (?, ?, 0, ?, 'seed')",
        (cur.lastrowid, key, f"{key}:b0"),
    )
    conn.execute(
        "INSERT OR REPLACE INTO build_state(key, value) VALUES ('model', ?)",
        (model,),
    )
    conn.execute(
        "INSERT OR REPLACE INTO build_state(key, value) VALUES ('vector_provider_endpoint', ?)",
        (endpoint,),
    )
    conn.execute(
        "INSERT OR REPLACE INTO build_state(key, value) VALUES ('vector_dimension', ?)",
        (str(dim),),
    )
    conn.execute(
        "INSERT OR REPLACE INTO build_state(key, value) VALUES ('vector_identity_version', '1')"
    )
    conn.execute("INSERT OR REPLACE INTO build_state(key, value) VALUES ('current', '1')")
    conn.execute("INSERT OR REPLACE INTO build_state(key, value) VALUES ('total', '2')")
    conn.commit()
    conn.close()


def test_shadow_recover_rejects_mismatched_dim_and_identity(tmp_path: Path) -> None:
    live = tmp_path / ".paperforge" / "indexes" / "paperforge.db"
    cand = live.with_suffix(".db.build")
    _seed_shadow_with_identity(
        cand,
        dim=768,
        model=LOCAL_ONNX_HF_REPO,
        endpoint=LOCAL_ONNX_ENDPOINT,
    )
    sb_dim = ShadowBuild(BuildTarget(source_path=live, vector_path=cand))
    with pytest.raises(BuildTargetError):
        sb_dim.recover(expected_dim=256)
    sb_dim.close_candidate_conn()

    sb_model = ShadowBuild(BuildTarget(source_path=live, vector_path=cand))
    with pytest.raises(BuildTargetError, match="identity|model|endpoint"):
        sb_model.recover(
            expected_model=LOCAL_FAST_HF_REPO,
            expected_endpoint=LOCAL_FAST_ENDPOINT,
        )
    sb_model.close_candidate_conn()


def test_effective_vector_db_prefers_live_when_shadow_identity_mismatches_and_live_has_rows(
    tmp_path: Path,
) -> None:
    vault = tmp_path / "vault"
    vault.mkdir()
    _write_vault_config(
        vault,
        provider="openai_sdk",
        base="https://api.example.com/v1",
        model="text-embedding-3-small",
    )
    live = vault / ".paperforge" / "indexes" / "paperforge.db"
    _seed_shadow_with_identity(
        live,
        dim=1536,
        model="text-embedding-3-small",
        endpoint="https://api.example.com/v1",
    )
    cand = live.with_suffix(".db.build")
    _seed_shadow_with_identity(
        cand,
        dim=768,
        model=LOCAL_ONNX_HF_REPO,
        endpoint=LOCAL_ONNX_ENDPOINT,
    )
    assert not candidate_matches_configured_identity(vault, cand)
    assert effective_vector_db(vault) == live


def test_switch_from_midbuild_gte_shadow_to_potion_discards_stale_shadow_cleanly(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    vault = tmp_path / "vault"
    vault.mkdir()
    idx_dir = vault / ".paperforge" / "indexes"
    idx_dir.mkdir(parents=True)
    # Vault upgraded from 768-d gte to 256-d potion while a 768-d .db.build existed
    _write_vault_config(
        vault,
        provider="onnx_local",
        base=LOCAL_FAST_ENDPOINT,
        model=LOCAL_FAST_HF_REPO,
    )
    live = idx_dir / "paperforge.db"
    item1 = _seed_paper_with_body(vault, live, "P1", "Alpha text")
    item2 = _seed_paper_with_body(vault, live, "P2", "Beta text")
    (idx_dir / "formal-library.json").write_text(
        json.dumps({"items": [item1, item2]}), encoding="utf-8"
    )
    cand = live.with_suffix(".db.build")
    _seed_shadow_with_identity(
        cand,
        dim=768,
        model=LOCAL_ONNX_HF_REPO,
        endpoint=LOCAL_ONNX_ENDPOINT,
        key="P1",
    )

    class _FakeFastProvider:
        model = LOCAL_FAST_HF_REPO
        dimension = 256

        def encode(self, texts: list[str]) -> list[list[float]]:
            return [[0.25] * 256 for _ in texts]

        def encode_single(self, text: str) -> list[float]:
            return [0.25] * 256

    monkeypatch.setattr(
        "paperforge.embedding.builder.resolve_embedding_provider",
        lambda *_a, **_kw: _FakeFastProvider(),
    )
    monkeypatch.setattr(
        "paperforge.embedding.dim_detect.resolve_embedding_provider",
        lambda *_a, **_kw: _FakeFastProvider(),
    )
    monkeypatch.setattr(
        "paperforge.services.embedding.select_embedding_candidates",
        lambda _v, keys: {"eligible": list(keys), "no_content": [], "not_ready": []},
    )
    monkeypatch.setattr(
        "paperforge.embedding.dim_detect._DETECTED_DIM", None, raising=False
    )

    rc = run_embedding_build(
        vault, [item1, item2], resume=True, json=True, emit_events=False
    )
    assert rc == 0
    assert not cand.exists()
    conn = sqlite3.connect(str(live))
    try:
        ddl = conn.execute(
            "SELECT sql FROM sqlite_master WHERE name='vec_body'"
        ).fetchone()[0]
        assert "float[256]" in ddl
        cnt = conn.execute("SELECT COUNT(DISTINCT paper_id) FROM vec_body_meta").fetchone()[0]
        assert cnt == 2
    finally:
        conn.close()


def test_writer_lock_timeout_fails_cleanly_without_hanging(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    vault = tmp_path / "vault"
    vault.mkdir()
    idx_dir = vault / ".paperforge" / "indexes"
    idx_dir.mkdir(parents=True)
    _write_vault_config(
        vault,
        provider="onnx_local",
        base=LOCAL_FAST_ENDPOINT,
        model=LOCAL_FAST_HF_REPO,
    )
    live = idx_dir / "paperforge.db"
    item1 = _seed_paper_with_body(vault, live, "P1", "Alpha text")
    monkeypatch.setattr(
        "paperforge.services.embedding._WRITER_LOCK_TIMEOUT_SECS", 0.15
    )
    monkeypatch.setattr(
        "paperforge.services.embedding.select_embedding_candidates",
        lambda _v, keys: {"eligible": list(keys), "no_content": [], "not_ready": []},
    )

    from filelock import FileLock

    sink: dict = {}
    with FileLock(str(live) + ".write.lock", timeout=1.0):
        rc = run_embedding_build(
            vault, [item1], resume=True, json=True, emit_events=False, result_sink=sink
        )
    assert rc == 1
    assert sink["result"].ok is False
    assert sink["result"].error.code.value == "action.busy"
