"""Tests for the unified incremental Index pipeline (OCR -> Memory -> Embedding)."""

from __future__ import annotations

import json
import sqlite3
import struct
import subprocess
import sys
from pathlib import Path

import pytest

from paperforge.actions.registry import ACTION_REGISTRY
from paperforge.actions.types import ActionContext, ActionRequest, AllScope, PapersScope
from paperforge.memory.builder import build_for_keys
from paperforge.memory.db import ensure_vec_extension, get_connection, get_memory_db_path
from paperforge.memory.schema import ensure_schema
from paperforge.services.index_pipeline import plan_index_run, run_index_pipeline
from paperforge.services.state_signal import read_state_seq
from paperforge.worker.asset_index import atomic_write_index
from tests.conftest import canonical_test_config


def _seed_real_vectors(vault: Path, keys: list[str], *, start_rowid: int = 1) -> int:
    """Insert genuine sqlite-vec ``vec_body`` + ``vec_body_meta`` rows for all indexable body_units."""
    import re

    conn = get_connection(get_memory_db_path(vault), read_only=False)
    try:
        ensure_vec_extension(conn)
        ensure_schema(conn)
        row = conn.execute("SELECT sql FROM sqlite_master WHERE name='vec_body' AND type='table'").fetchone()
        m = re.search(r"float\[(\d+)\]", str(row[0])) if row and row[0] else None
        dim = int(m.group(1)) if m else 1536
        if not row:
            conn.execute(f"CREATE VIRTUAL TABLE vec_body USING vec0(embedding float[{dim}])")
        vec_blob = struct.pack(f"<{dim}f", *([0.1] * dim))
        rid = start_rowid
        for k in keys:
            unit_rows = conn.execute(
                "SELECT unit_id, unit_text FROM body_units WHERE paper_id = ? AND indexable = 1 ORDER BY rowid ASC",
                (k,),
            ).fetchall()
            for uid, utext in unit_rows:
                conn.execute("INSERT OR REPLACE INTO vec_body (rowid, embedding) VALUES (?, ?)", (rid, vec_blob))
                conn.execute(
                    "INSERT OR REPLACE INTO vec_body_meta (rowid, paper_id, chunk_index, unit_id, text) VALUES (?, ?, 0, ?, ?)",
                    (rid, k, uid, utext),
                )
                rid += 1
        conn.commit()
        return rid
    finally:
        conn.close()


def _write_minimal_ocr_artifacts(vault: Path, key: str, *, snippet: str = "Rotator cuff cohort n=120.") -> None:
    ocr_dir = vault / ".paperforge" / "ocr" / key
    (ocr_dir / "structure").mkdir(parents=True, exist_ok=True)
    (ocr_dir / "index").mkdir(parents=True, exist_ok=True)
    (ocr_dir / "fulltext.md").write_text(f"<!-- page 1 -->\n# Methods\n{snippet}\n", encoding="utf-8")
    (ocr_dir / "index" / "structure-tree.json").write_text(
        json.dumps(
            {
                "paper_id": key,
                "nodes": [
                    {
                        "node_id": "n1",
                        "title": "Methods",
                        "level": 1,
                        "own_block_ids": ["p1:1"],
                        "children": [],
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    (ocr_dir / "index" / "role-index.json").write_text(json.dumps({}), encoding="utf-8")
    block = {
        "block_id": 1,
        "page": 1,
        "role": "body",
        "text": snippet,
        "bbox": [10, 10, 100, 40],
        "section_path": ["Methods"],
    }
    (ocr_dir / "structure" / "blocks.structured.jsonl").write_text(
        json.dumps(block, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )


def _seed_library(vault: Path, items: list[dict]) -> None:
    vault.mkdir(parents=True, exist_ok=True)
    canonical_test_config(vault, system_dir=".paperforge")
    pf = vault / ".paperforge"
    for entry in items:
        key = entry["zotero_key"]
        ws = vault / entry["paper_root"].rstrip("/")
        ws.mkdir(parents=True, exist_ok=True)
        (ws / f"{key}.md").write_text(f'---\nzotero_key: "{key}"\n---\n', encoding="utf-8")
    atomic_write_index(pf / "indexes" / "formal-library.json", {"version": 1, "items": items})


def _make_item(key: str, *, has_pdf: bool = True, ocr_status: str = "pending", pdf_rel: str = "") -> dict:
    return {
        "zotero_key": key,
        "title": f"Paper {key}",
        "domain": "Ortho",
        "ocr_status": ocr_status,
        "deep_reading_status": "pending",
        "has_pdf": has_pdf,
        "pdf_path": pdf_rel,
        "paper_root": f"Resources/Literature/Ortho/{key} - Paper/",
        "main_note_path": f"Resources/Literature/Ortho/{key} - Paper/{key}.md",
    }


def test_plan_index_run_classifies_statuses_and_skips_ocr(tmp_path: Path, monkeypatch) -> None:
    vault = tmp_path / "vault"
    items = [
        _make_item("PAP_IDX", ocr_status="done"),
        _make_item("PAP_OCR", ocr_status="done"),
        _make_item("PAP_PDF", ocr_status="pending"),
        _make_item("PAP_NOPDF", has_pdf=False, ocr_status="pending"),
    ]
    _seed_library(vault, items)
    _write_minimal_ocr_artifacts(vault, "PAP_IDX")
    _write_minimal_ocr_artifacts(vault, "PAP_OCR")
    build_for_keys(vault, keys=None)
    _seed_real_vectors(vault, ["PAP_IDX"], start_rowid=1)

    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: True)

    plan = plan_index_run(vault)
    assert plan["already_indexed_keys"] == ["PAP_IDX"]
    assert plan["needs_ocr_keys"] == ["PAP_PDF"]
    assert set(plan["skip_ocr_keys"]) == {"PAP_IDX", "PAP_OCR"}
    assert plan["needs_embed_keys"] == ["PAP_OCR", "PAP_PDF"]
    assert plan["no_pdf_keys"] == ["PAP_NOPDF"]
    assert plan["target_status"] == "indexed"
    assert plan["target_label"] == "已索引"


def test_incremental_index_preserves_untouched_paper_vectors(tmp_path: Path, monkeypatch) -> None:
    vault = tmp_path / "vault"
    items = [
        _make_item("PAPER_A", ocr_status="done"),
        _make_item("PAPER_B", ocr_status="pending"),
    ]
    _seed_library(vault, items)
    _write_minimal_ocr_artifacts(vault, "PAPER_A", snippet="Existing paper A finding.")
    build_for_keys(vault, keys=None)
    _seed_real_vectors(vault, ["PAPER_A"], start_rowid=101)

    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: True)

    ocr_calls: list[list[str]] = []
    embed_calls: list[list[str]] = []

    def _fake_ocr(v: Path, target_keys: list[str]) -> dict:
        ocr_calls.append(list(target_keys))
        for k in target_keys:
            _write_minimal_ocr_artifacts(v, k, snippet="Newly OCR'd paper B method.")
        return {"succeeded": list(target_keys), "failed": []}

    def _fake_embed(v: Path, target_keys: list[str]) -> dict:
        embed_calls.append(list(target_keys))
        _seed_real_vectors(v, target_keys, start_rowid=201)
        return {"ok": True, "succeeded": list(target_keys), "failed": []}

    res = run_index_pipeline(vault, keys=["PAPER_B"], ocr_runner=_fake_ocr, embed_runner=_fake_embed)
    assert res["ok"] is True
    assert ocr_calls == [["PAPER_B"]]
    assert embed_calls == [["PAPER_B"]]
    assert res["final_status_by_key"]["PAPER_B"] == "indexed"

    # Paper A's vector row AND body_units MUST still be intact!
    conn2 = get_connection(get_memory_db_path(vault), read_only=True)
    try:
        a_vecs = conn2.execute(
            "SELECT m.unit_id FROM vec_body_meta m JOIN vec_body_rowids vr ON vr.rowid = m.rowid WHERE m.paper_id='PAPER_A'"
        ).fetchall()
        b_units = conn2.execute(
            "SELECT COUNT(*) FROM body_units WHERE paper_id='PAPER_B' AND indexable=1"
        ).fetchone()[0]
    finally:
        conn2.close()
    assert len(a_vecs) == 1
    assert b_units > 0


def test_index_degrades_gracefully_to_ocr_only_without_embedding(tmp_path: Path, monkeypatch) -> None:
    vault = tmp_path / "vault"
    _seed_library(vault, [_make_item("PAP_1", ocr_status="pending")])
    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: False)

    def _fake_ocr(v: Path, target_keys: list[str]) -> dict:
        for k in target_keys:
            _write_minimal_ocr_artifacts(v, k, snippet="Degraded OCR-only content.")
        return {"succeeded": list(target_keys), "failed": []}

    res = run_index_pipeline(vault, keys=["PAP_1"], ocr_runner=_fake_ocr)
    assert res["ok"] is True
    assert res["stages"]["embedding"]["status"] == "skipped_unconfigured"
    assert res["final_status_by_key"]["PAP_1"] == "indexed_text_only"


def test_upgrade_ocr_only_to_indexed_skips_ocr_stage(tmp_path: Path, monkeypatch) -> None:
    vault = tmp_path / "vault"
    _seed_library(vault, [_make_item("PAP_UPG", ocr_status="done")])
    _write_minimal_ocr_artifacts(vault, "PAP_UPG", snippet="Already OCR content.")
    build_for_keys(vault, keys=None)

    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: True)

    ocr_called = False

    def _never_ocr(_v: Path, _k: list[str]) -> dict:
        nonlocal ocr_called
        ocr_called = True
        return {"succeeded": [], "failed": []}

    def _fake_embed(v: Path, target_keys: list[str]) -> dict:
        _seed_real_vectors(v, target_keys, start_rowid=1)
        return {"ok": True, "succeeded": list(target_keys), "failed": []}

    res = run_index_pipeline(vault, keys=["PAP_UPG"], ocr_runner=_never_ocr, embed_runner=_fake_embed)
    assert res["ok"] is True
    assert ocr_called is False
    assert res["stages"]["ocr"]["status"] == "skipped_fresh"
    assert res["final_status_by_key"]["PAP_UPG"] == "indexed"


def test_fresh_db_auto_bootstraps_during_scoped_index(tmp_path: Path, monkeypatch) -> None:
    vault = tmp_path / "vault"
    _seed_library(vault, [_make_item("PAP_FIRST", ocr_status="pending")])
    assert not get_memory_db_path(vault).exists()

    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: False)

    def _fake_ocr(v: Path, target_keys: list[str]) -> dict:
        for k in target_keys:
            _write_minimal_ocr_artifacts(v, k, snippet="First paper indexed.")
        return {"succeeded": list(target_keys), "failed": []}

    res = run_index_pipeline(vault, keys=["PAP_FIRST"], ocr_runner=_fake_ocr)
    assert res["ok"] is True
    assert get_memory_db_path(vault).is_file()
    assert res["final_status_by_key"]["PAP_FIRST"] == "indexed_text_only"


def test_action_registry_preflight_and_cli_dry_run(tmp_path: Path, monkeypatch) -> None:
    vault = tmp_path / "vault"
    _seed_library(vault, [_make_item("PAP_CLI", ocr_status="pending")])

    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: True)

    spec = ACTION_REGISTRY["index.run"]
    ctx = ActionContext(vault=vault, config={"vault_path": str(vault)}, paths={})
    pre = spec.preflight(ctx, ActionRequest(action_id="index.run", scope=PapersScope(kind="papers", keys=("PAP_CLI",))))
    assert pre.availability == "available"
    assert pre.availability_reason_code == "action.available"

    pre_all = spec.preflight(ctx, ActionRequest(action_id="index.run", scope=AllScope(kind="all")))
    assert pre_all.availability == "available"

    proc = subprocess.run(
        [sys.executable, "-m", "paperforge", "--vault", str(vault), "index", "--key", "PAP_CLI", "--dry-run", "--json"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=30,
    )
    assert proc.returncode == 0, proc.stderr
    payload = json.loads(proc.stdout)
    assert payload["ok"] is True
    assert payload["command"] == "index"
    assert payload["data"]["needs_ocr_keys"] == ["PAP_CLI"]
    assert "PaddleOCR" in payload["data"]["upload_disclosure"]


def test_derive_paper_index_status_parity_edge_cases() -> None:
    from paperforge.services.index_pipeline import derive_paper_index_status

    for processing_st in ("processing", "queued", "running", "in_progress"):
        assert derive_paper_index_status(has_pdf=True, has_ocr=True, body_units_count=5, valid_vector_count=5, ocr_status=processing_st) == "indexing"
    for err_st in ("failed", "error", "done_incomplete"):
        assert derive_paper_index_status(has_pdf=True, has_ocr=True, body_units_count=5, valid_vector_count=5, ocr_status=err_st) == "needs_repair"
    assert derive_paper_index_status(has_pdf=False, has_ocr=True, body_units_count=3, valid_vector_count=0, ocr_status="done") == "indexed_text_only"
    assert derive_paper_index_status(has_pdf=False, has_ocr=False, body_units_count=0, valid_vector_count=0, ocr_status="pending") == "no_pdf"


def test_pdf_replacement_invalidates_stale_ocr_artifacts(tmp_path: Path, monkeypatch) -> None:
    from paperforge.worker.ocr_artifacts import compute_pdf_fingerprint

    vault = tmp_path / "vault"
    pdf_file = vault / "Resources" / "Literature" / "Ortho" / "PAP_REP - Test" / "PAP_REP.pdf"
    pdf_file.parent.mkdir(parents=True, exist_ok=True)
    pdf_file.write_bytes(b"%PDF-1.4 original content")
    orig_fp = compute_pdf_fingerprint(pdf_file)

    item = _make_item("PAP_REP", ocr_status="done")
    item["pdf_path"] = "Resources/Literature/Ortho/PAP_REP - Test/PAP_REP.pdf"
    _seed_library(vault, [item])
    _write_minimal_ocr_artifacts(vault, "PAP_REP")
    (vault / ".paperforge" / "ocr" / "PAP_REP" / "meta.json").write_text(
        json.dumps({"ocr_status": "done", "raw_version": {"pdf_fingerprint": orig_fp}}),
        encoding="utf-8",
    )

    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: False)

    plan_fresh = plan_index_run(vault, keys=["PAP_REP"])
    assert plan_fresh["skip_ocr_keys"] == ["PAP_REP"]
    assert plan_fresh["needs_ocr_keys"] == []

    # Replace PDF bytes -> old fingerprint must invalidate OCR skip
    pdf_file.write_bytes(b"%PDF-1.4 replaced edition")
    plan_stale = plan_index_run(vault, keys=["PAP_REP"])
    assert plan_stale["needs_ocr_keys"] == ["PAP_REP"]
    assert plan_stale["pdf_replaced_keys"] == ["PAP_REP"]


def test_inter_stage_cancellation_preserves_ocr_and_skips_downstream(tmp_path: Path, monkeypatch) -> None:
    vault = tmp_path / "vault"
    _seed_library(vault, [_make_item("PAP_CAN", ocr_status="pending")])
    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: True)

    stopped = {"flag": False}

    class _Hooks:
        phase = staticmethod(lambda _p: None)
        progress = None

        @staticmethod
        def is_stopped() -> bool:
            return stopped["flag"]

    def _fake_ocr(v: Path, target_keys: list[str]) -> dict:
        for k in target_keys:
            _write_minimal_ocr_artifacts(v, k, snippet="OCR before cancel.")
        stopped["flag"] = True
        return {"succeeded": list(target_keys), "failed": []}

    called = {"mem": False, "emb": False}

    res = run_index_pipeline(
        vault,
        keys=["PAP_CAN"],
        hooks=_Hooks(),
        ocr_runner=_fake_ocr,
        memory_runner=lambda _v, _k: called.__setitem__("mem", True) or {"ok": True},
        embed_runner=lambda _v, _k: called.__setitem__("emb", True) or {"ok": True},
    )
    assert res["ok"] is False
    assert res["cancelled"] is True
    assert res["error_code"] == "action.cancelled"
    assert res["stages"]["ocr"]["status"] == "completed"
    assert res["stages"]["memory"]["status"] == "cancelled"
    assert res["stages"]["embedding"]["status"] == "cancelled"
    assert called["mem"] is False and called["emb"] is False


def test_concurrent_lock_and_embed_only_failure_preserves_ocr_status(tmp_path: Path, monkeypatch) -> None:
    from filelock import FileLock

    vault = tmp_path / "vault"
    _seed_library(vault, [_make_item("PAP_LOCK", ocr_status="done")])
    _write_minimal_ocr_artifacts(vault, "PAP_LOCK")
    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: True)

    lock_file = get_memory_db_path(vault).parent / "paperforge.index.lock"
    lock_file.parent.mkdir(parents=True, exist_ok=True)
    holder = FileLock(str(lock_file), timeout=0)
    holder.acquire()
    try:
        busy = run_index_pipeline(vault, keys=["PAP_LOCK"])
        assert busy["ok"] is False
        assert busy["error_code"] == "action.busy"
    finally:
        holder.release()

    res = run_index_pipeline(
        vault,
        keys=["PAP_LOCK"],
        embed_runner=lambda _v, ks: {"ok": False, "succeeded": [], "failed": list(ks)},
    )
    assert res["ok"] is False
    assert res["failed_keys"] == ["PAP_LOCK"]
    assert res["final_status_by_key"]["PAP_LOCK"] == "indexed_text_only"


def test_embedding_model_change_flags_rebuild_and_blocks_mixed_scoped_vectors(tmp_path: Path, monkeypatch) -> None:
    vault = tmp_path / "vault"
    _seed_library(vault, [_make_item("PAP_MOD", ocr_status="done")])
    _write_minimal_ocr_artifacts(vault, "PAP_MOD")
    build_for_keys(vault, keys=None)
    _seed_real_vectors(vault, ["PAP_MOD"], start_rowid=1)

    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: True)
    monkeypatch.setattr(
        "paperforge.services.index_pipeline._assess_vector_compat",
        lambda _v: ("incompatible", ("vector.identity_changed",), True, "old-embed-model", "new-embed-model"),
    )

    plan = plan_index_run(vault, keys=["PAP_MOD"])
    assert plan["vector_rebuild_required"] is True
    assert plan["already_indexed_keys"] == []
    assert plan["needs_embed_keys"] == ["PAP_MOD"]
    assert "old-embed-model" in plan["upload_disclosure"]
    assert "new-embed-model" in plan["upload_disclosure"]

    res = run_index_pipeline(vault, keys=["PAP_MOD"])
    assert res["ok"] is False
    assert res["stages"]["embedding"]["reason"] == "vector_substrate_incompatible"
    assert res["final_status_by_key"]["PAP_MOD"] == "indexed_text_only"


def test_p0_01_fully_indexed_paper_pdf_replacement_invalidates_skip_and_old_vectors(tmp_path: Path, monkeypatch) -> None:
    from paperforge.worker.ocr_artifacts import compute_pdf_fingerprint

    vault = tmp_path / "vault"
    pdf_file = vault / "Resources" / "Literature" / "Ortho" / "P_FULL - Study" / "P_FULL.pdf"
    pdf_file.parent.mkdir(parents=True, exist_ok=True)
    pdf_file.write_bytes(b"%PDF-1.4 original full paper bytes")

    item = _make_item("P_FULL", ocr_status="done", pdf_rel="Resources/Literature/Ortho/P_FULL - Study/P_FULL.pdf")
    item["paper_root"] = "Resources/Literature/Ortho/P_FULL - Study/"
    _seed_library(vault, [item])
    _write_minimal_ocr_artifacts(vault, "P_FULL", snippet="Original version finding.")
    (vault / ".paperforge" / "ocr" / "P_FULL" / "meta.json").write_text(
        json.dumps({"ocr_status": "done", "raw_version": {"pdf_fingerprint": compute_pdf_fingerprint(pdf_file)}}),
        encoding="utf-8",
    )
    build_for_keys(vault, keys=None)
    _seed_real_vectors(vault, ["P_FULL"], start_rowid=1)

    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: True)

    plan_ok = plan_index_run(vault, keys=["P_FULL"])
    assert plan_ok["already_indexed_keys"] == ["P_FULL"]
    assert plan_ok["papers"][0]["semantic_ready"] is True

    # P0-01 regression: even though old body_units + real vec_body rows remain in DB,
    # replacing the source PDF MUST invalidate skip and require full OCR -> Memory -> Embed.
    pdf_file.write_bytes(b"%PDF-1.4 revised edition uploaded later")
    plan_rep = plan_index_run(vault, keys=["P_FULL"])
    assert plan_rep["pdf_replaced_keys"] == ["P_FULL"]
    assert plan_rep["already_indexed_keys"] == []
    assert plan_rep["skip_ocr_keys"] == []
    assert plan_rep["needs_ocr_keys"] == ["P_FULL"]
    assert plan_rep["needs_memory_keys"] == ["P_FULL"]
    assert plan_rep["needs_embed_keys"] == ["P_FULL"]
    assert plan_rep["papers"][0]["current_status"] == "needs_repair"
    assert plan_rep["papers"][0]["semantic_ready"] is False
    assert "需解析 PDF" in plan_rep["upload_disclosure"]


def test_p0_02_metadata_only_rejected_and_real_sqlite_vec_knn_verified(tmp_path: Path, monkeypatch) -> None:
    import struct

    vault = tmp_path / "vault"
    _seed_library(vault, [_make_item("P_VEC", ocr_status="done")])
    ocr_dir = vault / ".paperforge" / "ocr" / "P_VEC"
    (ocr_dir / "structure").mkdir(parents=True, exist_ok=True)
    (ocr_dir / "index").mkdir(parents=True, exist_ok=True)
    (ocr_dir / "fulltext.md").write_text("<!-- page 1 -->\n# Intro\nUnit A.\n# Methods\nUnit B.\n", encoding="utf-8")
    (ocr_dir / "index" / "structure-tree.json").write_text(
        json.dumps({"paper_id": "P_VEC", "nodes": [{"node_id": "n1", "title": "Intro", "level": 1, "own_block_ids": ["p1:1", "p1:2"], "children": []}]}),
        encoding="utf-8",
    )
    (ocr_dir / "index" / "role-index.json").write_text(json.dumps({}), encoding="utf-8")
    blocks = [
        {"block_id": 1, "page": 1, "role": "body", "text": "Unit A baseline.", "bbox": [10, 10, 100, 40], "section_path": ["Intro"]},
        {"block_id": 2, "page": 1, "role": "body", "text": "Unit B protocol.", "bbox": [10, 50, 100, 80], "section_path": ["Methods"]},
    ]
    (ocr_dir / "structure" / "blocks.structured.jsonl").write_text("\n".join(json.dumps(b) for b in blocks) + "\n", encoding="utf-8")
    build_for_keys(vault, keys=None)

    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: True)

    # 1. Insert metadata rows WITHOUT vec_body backing -> must be rejected as not semantically indexed
    conn = get_connection(get_memory_db_path(vault), read_only=False)
    try:
        ensure_schema(conn)
        uids = [r[0] for r in conn.execute("SELECT unit_id FROM body_units WHERE paper_id='P_VEC' ORDER BY rowid").fetchall()]
        assert len(uids) >= 1
        conn.execute(
            "INSERT INTO vec_body_meta (rowid, paper_id, chunk_index, unit_id, text) VALUES (50, 'P_VEC', 0, ?, 'fake meta')",
            (uids[0],),
        )
        conn.commit()
    finally:
        conn.close()

    plan_meta_only = plan_index_run(vault, keys=["P_VEC"])
    assert plan_meta_only["papers"][0]["vector_metadata_count"] == 1
    assert plan_meta_only["papers"][0]["valid_vector_count"] == 0
    assert plan_meta_only["papers"][0]["semantic_ready"] is False
    assert plan_meta_only["already_indexed_keys"] == []
    assert plan_meta_only["needs_embed_keys"] == ["P_VEC"]

    # 2. Clean fake row and insert REAL sqlite-vec vector backing -> semantic_ready=True & KNN query works
    conn = get_connection(get_memory_db_path(vault), read_only=False)
    try:
        conn.execute("DELETE FROM vec_body_meta WHERE paper_id='P_VEC'")
        conn.commit()
    finally:
        conn.close()
    _seed_real_vectors(vault, ["P_VEC"], start_rowid=1)

    plan_real = plan_index_run(vault, keys=["P_VEC"])
    assert plan_real["already_indexed_keys"] == ["P_VEC"]
    assert plan_real["papers"][0]["semantic_ready"] is True
    assert plan_real["papers"][0]["valid_vector_count"] >= 1

    conn_ro = get_connection(get_memory_db_path(vault), read_only=True)
    try:
        ensure_vec_extension(conn_ro)
        q_blob = struct.pack("<1536f", *([0.1] * 1536))
        knn = conn_ro.execute(
            "SELECT m.paper_id, v.distance FROM vec_body v JOIN vec_body_meta m ON m.rowid = v.rowid WHERE v.embedding MATCH ? AND k = 1",
            (q_blob,),
        ).fetchall()
        assert len(knn) == 1 and knn[0][0] == "P_VEC"
    finally:
        conn_ro.close()


def test_p0_04_cli_confirmation_gate_and_plan_token_mismatch(tmp_path: Path, monkeypatch) -> None:
    vault = tmp_path / "vault"
    _seed_library(vault, [_make_item("P_AUTH", ocr_status="pending")])
    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: False)

    # CLI without --confirm must exit 3 (ACTION_CONFIRMATION_REQUIRED) when OCR upload is needed
    env_ok = plan_index_run(vault, keys=["P_AUTH"])
    assert env_ok["plan_token"].startswith("pfplan:")

    # Test wrong plan_token rejection in run_index_pipeline before OCR runs
    called = {"ocr": False}
    rejected = run_index_pipeline(
        vault,
        keys=["P_AUTH"],
        expected_plan_token="pfplan:stale0000000000",
        ocr_runner=lambda _v, _k: called.__setitem__("ocr", True) or {"succeeded": _k, "failed": []},
    )
    assert rejected["ok"] is False
    assert rejected["error_code"] == "action.confirmation_required"
    assert called["ocr"] is False

    # CLI integration check (when OCR credential absent/mocked env, dry-run returns token;
    # unconfirmed index with remote upload env exits 3)
    proc_dry = subprocess.run(
        [sys.executable, "-m", "paperforge", "--vault", str(vault), "index", "--key", "P_AUTH", "--dry-run", "--json"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=30,
    )
    assert proc_dry.returncode == 0
    assert json.loads(proc_dry.stdout)["data"]["plan_token"].startswith("pfplan:")

    proc_unconfirmed = subprocess.run(
        [sys.executable, "-m", "paperforge", "--vault", str(vault), "index", "--key", "P_AUTH", "--json"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=30,
    )
    assert proc_unconfirmed.returncode == 3
    err_payload = json.loads(proc_unconfirmed.stdout)
    assert err_payload["error"]["code"] == "action.confirmation_required"


def test_p0_05_real_subprocess_lock_kill_recovery_and_writer_lock(tmp_path: Path, monkeypatch) -> None:
    import time

    vault = tmp_path / "vault"
    _seed_library(vault, [_make_item("P_LK", ocr_status="done")])
    _write_minimal_ocr_artifacts(vault, "P_LK")
    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: False)

    lock_file = get_memory_db_path(vault).parent / "paperforge.index.lock"
    lock_file.parent.mkdir(parents=True, exist_ok=True)
    holder = subprocess.Popen(
        [
            sys.executable,
            "-c",
            "import sys, time; from filelock import FileLock; fl = FileLock(sys.argv[1]); fl.acquire(); print('LOCKED', flush=True); time.sleep(30)",
            str(lock_file),
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        assert holder.stdout is not None
        assert holder.stdout.readline().strip() == "LOCKED"
        busy = run_index_pipeline(vault, keys=["P_LK"])
        assert busy["ok"] is False
        assert busy["error_code"] == "action.busy"
    finally:
        holder.kill()
        holder.wait(timeout=5)

    # OS kernel auto-releases FileLock immediately on SIGKILL/TerminateProcess; no stale PID wait needed.
    time.sleep(0.05)
    res_ok = run_index_pipeline(vault, keys=["P_LK"])
    assert res_ok["ok"] is True
    assert res_ok["final_status_by_key"]["P_LK"] == "indexed_text_only"


def test_p1_02_cancellation_7_state_settlement_and_action_handler_error_fidelity(tmp_path: Path, monkeypatch) -> None:
    vault = tmp_path / "vault"
    items = [
        _make_item("P_CUR", ocr_status="done"),
        _make_item("P_PART", ocr_status="pending"),
        _make_item("P_NOPDF", has_pdf=False, ocr_status="pending"),
    ]
    _seed_library(vault, items)
    _write_minimal_ocr_artifacts(vault, "P_CUR")
    build_for_keys(vault, keys=None)
    _seed_real_vectors(vault, ["P_CUR"], start_rowid=1)

    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: True)

    before = read_state_seq(vault)
    noop = run_index_pipeline(vault, keys=["P_CUR"])
    assert noop["already_current_keys"] == ["P_CUR"]
    assert noop["changed_keys"] == []
    assert read_state_seq(vault) == before

    stopped = {"flag": False}

    class _CancelHooks:
        phase = staticmethod(lambda _p: None)
        progress = None

        @staticmethod
        def is_stopped() -> bool:
            return stopped["flag"]

    def _ocr_then_cancel(v: Path, ks: list[str]) -> dict:
        for k in ks:
            _write_minimal_ocr_artifacts(v, k)
        stopped["flag"] = True
        return {"succeeded": list(ks), "failed": []}

    res = run_index_pipeline(vault, keys=None, hooks=_CancelHooks(), ocr_runner=_ocr_then_cancel)
    assert res["ok"] is False
    assert res["error_code"] == "action.cancelled"
    assert res["outcomes_by_key"]["P_CUR"] == "already_current"
    assert res["outcomes_by_key"]["P_PART"] == "partial"
    assert res["outcomes_by_key"]["P_NOPDF"] == "blocked"
    # successful_keys MUST NEVER contain partial/cancelled/blocked/not_started!
    assert res["successful_keys"] == ["P_CUR"]
    assert res["changed_keys"] == ["P_PART"]
    signal = read_state_seq(vault)
    assert signal["seq"] > before["seq"]
    assert signal["changed_keys"] == ["P_PART"]

    # Verify ACTION_REGISTRY['index.run'].handler preserves ACTION_CANCELLED & ACTION_BUSY (not flattened to PARTIAL_FAILURE)
    monkeypatch.setattr("paperforge.services.index_pipeline.run_index_pipeline", lambda *_a, **_kw: {"ok": False, "error_code": "action.cancelled", "message": "cancelled"})
    handler_res = ACTION_REGISTRY["index.run"].handler(ActionContext(vault=vault, config={}, paths={}), ActionRequest(action_id="index.run", scope=AllScope()))
    assert handler_res.error is not None
    assert handler_res.error.code.value == "action.cancelled"

    monkeypatch.setattr("paperforge.services.index_pipeline.run_index_pipeline", lambda *_a, **_kw: {"ok": False, "error_code": "action.busy", "message": "busy"})
    busy_res = ACTION_REGISTRY["index.run"].handler(ActionContext(vault=vault, config={}, paths={}), ActionRequest(action_id="index.run", scope=AllScope()))
    assert busy_res.error is not None
    assert busy_res.error.code.value == "action.busy"


def test_p1_03_and_p1_05_unverified_corrupt_ocr_and_fail_closed_vector_substrate(tmp_path: Path, monkeypatch) -> None:
    import struct
    from paperforge.worker.ocr_artifacts import compute_json_hash, compute_pdf_fingerprint

    vault = tmp_path / "vault"
    items = [
        _make_item("P_LEG", ocr_status="done"),
        _make_item("P_COR", ocr_status="done", pdf_rel="Resources/Literature/Ortho/P_COR - Paper/P_COR.pdf"),
    ]
    _seed_library(vault, items)
    _write_minimal_ocr_artifacts(vault, "P_LEG")
    _write_minimal_ocr_artifacts(vault, "P_COR")
    cor_pdf = vault / "Resources" / "Literature" / "Ortho" / "P_COR - Paper" / "P_COR.pdf"
    cor_pdf.write_bytes(b"%PDF-1.4\n%P_COR\n")
    raw_obj = {"ok": True}
    # Simulate recoverable raw JSON matching current PDF while corrupting structured JSONL
    (vault / ".paperforge" / "ocr" / "P_COR" / "json").mkdir(parents=True, exist_ok=True)
    (vault / ".paperforge" / "ocr" / "P_COR" / "json" / "result.json").write_text(json.dumps(raw_obj), encoding="utf-8")
    (vault / ".paperforge" / "ocr" / "P_COR" / "meta.json").write_text(
        json.dumps(
            {
                "ocr_status": "done",
                "raw_version": {
                    "pdf_fingerprint": compute_pdf_fingerprint(cor_pdf),
                    "result_json_hash": compute_json_hash(raw_obj),
                },
            }
        ),
        encoding="utf-8",
    )
    (vault / ".paperforge" / "ocr" / "P_COR" / "structure" / "blocks.structured.jsonl").write_text("{BROKEN JSON\n", encoding="utf-8")
    build_for_keys(vault, keys=None)
    _seed_real_vectors(vault, ["P_LEG"], start_rowid=1)

    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: True)

    plan = plan_index_run(vault)
    by_k = {p["key"]: p for p in plan["papers"]}
    assert by_k["P_LEG"]["ocr_asset_state"] == "unverified"
    assert "P_LEG" in plan["skip_ocr_keys"]  # preserves paid OCR without false re-charge
    assert by_k["P_COR"]["ocr_asset_state"] == "corrupt"
    assert by_k["P_COR"]["can_rebuild_derived"] is True
    assert by_k["P_COR"]["current_status"] == "needs_repair"

    # P1-05: If assess_vector_substrate raises, _assess_vector_compat must fail CLOSED ('unknown') and block vector writes
    def _boom(_v: Path):
        raise RuntimeError("corrupt vector catalog")

    monkeypatch.setattr("paperforge.embedding.substrate.assess_vector_substrate", _boom)
    res_blocked = run_index_pipeline(vault, keys=["P_LEG"])
    assert res_blocked["ok"] is False
    assert res_blocked["error_code"] == "precondition.failed"
    assert res_blocked["stages"]["embedding"]["status"] == "blocked"

    # Live sqlite-vec table from before failed check must remain intact and queryable
    conn_ro = get_connection(get_memory_db_path(vault), read_only=True)
    try:
        ensure_vec_extension(conn_ro)
        q_blob = struct.pack("<1536f", *([0.1] * 1536))
        knn = conn_ro.execute(
            "SELECT m.paper_id FROM vec_body v JOIN vec_body_meta m ON m.rowid = v.rowid WHERE v.embedding MATCH ? AND k = 1",
            (q_blob,),
        ).fetchall()
        assert len(knn) == 1 and knn[0][0] == "P_LEG"
    finally:
        conn_ro.close()


def test_p0_r2_plan_token_binding_and_cli_confirm_contract(tmp_path: Path, monkeypatch) -> None:
    import os
    from paperforge.config import set_config

    vault = tmp_path / "vault_a"
    vault_b = tmp_path / "vault_b"
    pdf_a = vault / "Resources" / "Literature" / "Ortho" / "P_TOK - Paper" / "P_TOK.pdf"
    _seed_library(vault, [_make_item("P_TOK", ocr_status="pending")])
    _seed_library(vault_b, [_make_item("P_TOK", ocr_status="pending")])
    pdf_a.write_bytes(b"%PDF-1.4\n%same-length-AAAA\n")
    (vault_b / "Resources" / "Literature" / "Ortho" / "P_TOK - Paper" / "P_TOK.pdf").write_bytes(
        b"%PDF-1.4\n%same-length-AAAA\n"
    )

    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: True)

    plan1 = plan_index_run(vault, keys=["P_TOK"])
    plan_vault_b = plan_index_run(vault_b, keys=["P_TOK"])
    assert plan1["plan_token"] != plan_vault_b["plan_token"]

    # Same byte length & same page structure PDF mutation MUST invalidate plan_token
    pdf_a.write_bytes(b"%PDF-1.4\n%same-length-BBBB\n")
    plan2 = plan_index_run(vault, keys=["P_TOK"])
    assert plan2["plan_token"] != plan1["plan_token"]

    # Mutating embedding endpoint/model MUST invalidate plan_token
    set_config(vault, "vector_db_api_base", "http://127.0.0.1:18080/v1")
    set_config(vault, "vector_db_api_model", "mock-embed-v2")
    plan3 = plan_index_run(vault, keys=["P_TOK"])
    assert plan3["plan_token"] != plan2["plan_token"]

    # Missing plan_token under require_plan_token_for_remote=True rejects & settles all 7-state keys
    missing_tok = run_index_pipeline(
        vault,
        keys=["P_TOK"],
        require_plan_token_for_remote=True,
        expected_plan_token=None,
    )
    assert missing_tok["ok"] is False
    assert missing_tok["error_code"] == "action.confirmation_required"
    assert missing_tok["reason"] == "plan_token_missing"
    assert missing_tok["outcomes_by_key"] == {"P_TOK": "blocked"}
    assert missing_tok["final_status_by_key"] == {"P_TOK": "pdf_only"}

    # CLI `--confirm` WITHOUT `--plan-token` MUST exit 3 with ACTION_CONFIRMATION_REQUIRED
    env = os.environ.copy()
    env["PAPERFORGE_CREDENTIAL_OCR__DEFAULT"] = "mock-ocr-key"
    proc_no_tok = subprocess.run(
        [sys.executable, "-m", "paperforge", "--vault", str(vault), "index", "--key", "P_TOK", "--confirm", "--json"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        env=env,
        timeout=30,
    )
    diag = f"rc={proc_no_tok.returncode} stdout={proc_no_tok.stdout!r} stderr={proc_no_tok.stderr[-2000:]!r}"
    assert proc_no_tok.returncode == 3, diag
    assert json.loads(proc_no_tok.stdout)["error"]["code"] == "action.confirmation_required", diag

    # CLI `--confirm --plan-token <tok>` passes confirmation guard (may still fail later on offline dummy key, never exit 3)
    proc_dry = subprocess.run(
        [sys.executable, "-m", "paperforge", "--vault", str(vault), "index", "--key", "P_TOK", "--dry-run", "--json"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        env=env,
        check=True,
        timeout=30,
    )
    cli_tok = json.loads(proc_dry.stdout)["data"]["plan_token"]
    proc_wrong_tok = subprocess.run(
        [
            sys.executable,
            "-m",
            "paperforge",
            "--vault",
            str(vault),
            "index",
            "--key",
            "P_TOK",
            "--confirm",
            "--plan-token",
            "pfplan:0000000000000000",
            "--json",
        ],
        capture_output=True,
        text=True,
        encoding="utf-8",
        env=env,
        timeout=30,
    )
    assert proc_wrong_tok.returncode == 3
    assert json.loads(proc_wrong_tok.stdout)["error"]["code"] == "action.confirmation_required"

    # With active OCR controller lock, valid `--confirm --plan-token <cli_tok>` passes auth gate and hits busy (exit != 3)
    lock_file = vault / ".paperforge" / "ocr" / "controller.lock"
    lock_file.parent.mkdir(parents=True, exist_ok=True)
    lock_file.write_text("busy", encoding="utf-8")
    try:
        proc_with_tok = subprocess.run(
            [
                sys.executable,
                "-m",
                "paperforge",
                "--vault",
                str(vault),
                "index",
                "--key",
                "P_TOK",
                "--confirm",
                "--plan-token",
                cli_tok,
                "--json",
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            env=env,
            timeout=30,
        )
        assert proc_with_tok.returncode != 3
        assert json.loads(proc_with_tok.stdout)["error"]["code"] == "action.busy"
    finally:
        lock_file.unlink(missing_ok=True)


def test_p0_r3_partial_body_and_object_vectors_plus_lineage_and_unverified_settlement(
    tmp_path: Path, monkeypatch
) -> None:
    vault = tmp_path / "vault"
    _seed_library(vault, [_make_item("P_OBJ", ocr_status="done")])
    ocr_dir = vault / ".paperforge" / "ocr" / "P_OBJ"
    (ocr_dir / "structure").mkdir(parents=True, exist_ok=True)
    (ocr_dir / "index").mkdir(parents=True, exist_ok=True)
    (ocr_dir / "fulltext.md").write_text(
        "<!-- page 1 -->\n# 1. Introduction\nBaseline osteogenesis body chunk A with extended cohort details.\n\n"
        "# 2. Methods\nStimulation protocol body chunk B with randomized assignment.\n",
        encoding="utf-8",
    )
    (ocr_dir / "index" / "structure-tree.json").write_text(
        json.dumps(
            {
                "paper_id": "P_OBJ",
                "nodes": [
                    {"node_id": "n1", "title": "1. Introduction", "level": 1, "page_span": [1, 1], "own_block_ids": ["p1:1"], "subtree_block_ids": ["p1:1"], "children": []},
                    {"node_id": "n2", "title": "2. Methods", "level": 1, "page_span": [1, 1], "own_block_ids": ["p1:2"], "subtree_block_ids": ["p1:2", "p1:3"], "children": []},
                ],
            }
        ),
        encoding="utf-8",
    )
    (ocr_dir / "index" / "role-index.json").write_text(
        json.dumps(
            {
                "table_captions": [
                    {"table_id": "table_001", "page": 1, "block_id": 3, "text": "Table 1. Cohort summary metrics for randomized arms."}
                ]
            }
        ),
        encoding="utf-8",
    )
    (ocr_dir / "structure" / "blocks.structured.jsonl").write_text(
        "\n".join(
            [
                json.dumps({"block_id": 1, "page": 1, "role": "body", "bbox": [0, 0, 10, 10], "section_path": "1. Introduction", "text": "Baseline osteogenesis body chunk A with extended cohort details."}),
                json.dumps({"block_id": 2, "page": 1, "role": "body", "bbox": [0, 20, 10, 30], "section_path": "2. Methods", "text": "Stimulation protocol body chunk B with randomized assignment."}),
                json.dumps({"block_id": 3, "page": 1, "role": "table_caption", "bbox": [0, 40, 10, 50], "section_path": "2. Methods", "text": "Table 1. Cohort summary metrics for randomized arms."}),
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    (ocr_dir / "structure" / "table_inventory.json").write_text(
        json.dumps(
            {
                "matched_tables": [
                    {"table_id": "table_001", "page": 1, "caption_text": "Table 1 Cohort summary", "markdown": "| A | B |\n|---|---|\n| 1 | 2 |"}
                ]
            }
        ),
        encoding="utf-8",
    )
    build_for_keys(vault, keys=None)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: True)

    conn = get_connection(get_memory_db_path(vault), read_only=False)
    try:
        ensure_vec_extension(conn)
        body_units = conn.execute(
            "SELECT unit_id, unit_text FROM body_units WHERE paper_id = 'P_OBJ' AND indexable = 1 ORDER BY rowid ASC"
        ).fetchall()
        obj_units = conn.execute(
            "SELECT unit_id, caption_text FROM object_units WHERE paper_id = 'P_OBJ' AND indexable = 1 ORDER BY rowid ASC"
        ).fetchall()
        assert len(body_units) >= 2 and len(obj_units) >= 1
        conn.execute("CREATE VIRTUAL TABLE IF NOT EXISTS vec_body USING vec0(embedding float[1536])")
        conn.execute("CREATE VIRTUAL TABLE IF NOT EXISTS vec_objects USING vec0(embedding float[1536])")
        blob = struct.pack("<1536f", *([0.1] * 1536))
        # Seed ONLY 1 of 2 body units -> partial body vector coverage must NOT count as semantic_ready
        conn.execute("INSERT INTO vec_body (rowid, embedding) VALUES (1, ?)", (blob,))
        conn.execute(
            "INSERT INTO vec_body_meta (rowid, paper_id, chunk_index, unit_id, text) VALUES (1, 'P_OBJ', 0, ?, ?)",
            (body_units[0][0], body_units[0][1]),
        )
        conn.commit()
    finally:
        conn.close()

    plan_partial = plan_index_run(vault, keys=["P_OBJ"])
    p_part = plan_partial["papers"][0]
    assert p_part["body_semantic_ready"] is False
    assert p_part["semantic_ready"] is False
    assert p_part["current_status"] == "indexed_text_only"
    assert plan_partial["needs_embed_keys"] == ["P_OBJ"]

    # Fake embed_runner claiming success without writing vectors MUST fail settlement
    before = read_state_seq(vault)
    lying_res = run_index_pipeline(
        vault,
        keys=["P_OBJ"],
        embed_runner=lambda _v, _k: {"ok": True, "succeeded": ["P_OBJ"], "failed": []},
    )
    assert lying_res["ok"] is False
    assert lying_res["outcomes_by_key"]["P_OBJ"] == "partial"
    assert "P_OBJ" not in lying_res["successful_keys"]
    assert "P_OBJ" in lying_res["failed_keys"]
    assert lying_res["changed_keys"] == []
    assert read_state_seq(vault) == before

    # Complete all body vectors, still missing object vectors -> semantic_ready still False
    conn = get_connection(get_memory_db_path(vault), read_only=False)
    try:
        ensure_vec_extension(conn)
        blob = struct.pack("<1536f", *([0.1] * 1536))
        for idx, (uid, utext) in enumerate(body_units[1:], start=2):
            conn.execute("INSERT INTO vec_body (rowid, embedding) VALUES (?, ?)", (idx, blob))
            conn.execute(
                "INSERT INTO vec_body_meta (rowid, paper_id, chunk_index, unit_id, text) VALUES (?, 'P_OBJ', ?, ?, ?)",
                (idx, idx - 1, uid, utext),
            )
        conn.commit()
    finally:
        conn.close()

    plan_no_obj = plan_index_run(vault, keys=["P_OBJ"])
    p_no_obj = plan_no_obj["papers"][0]
    assert p_no_obj["body_semantic_ready"] is True
    assert p_no_obj["object_semantic_ready"] is False
    assert p_no_obj["semantic_ready"] is False
    assert p_no_obj["current_status"] == "indexed_text_only"
    assert plan_no_obj["needs_embed_keys"] == ["P_OBJ"]

    # Seed object vectors too -> full semantic_ready + indexed
    conn = get_connection(get_memory_db_path(vault), read_only=False)
    try:
        ensure_vec_extension(conn)
        blob = struct.pack("<1536f", *([0.1] * 1536))
        for idx, (uid, summary) in enumerate(obj_units, start=10):
            conn.execute("INSERT INTO vec_objects (rowid, embedding) VALUES (?, ?)", (idx, blob))
            conn.execute(
                "INSERT INTO vec_objects_meta (rowid, paper_id, chunk_index, unit_id, text) VALUES (?, 'P_OBJ', ?, ?, ?)",
                (idx, idx - 10, uid, summary),
            )
        conn.commit()
    finally:
        conn.close()

    plan_full = plan_index_run(vault, keys=["P_OBJ"])
    assert plan_full["already_indexed_keys"] == ["P_OBJ"]
    assert plan_full["papers"][0]["object_semantic_ready"] is True
    assert plan_full["papers"][0]["semantic_ready"] is True

    # Missing manifest & lineage -> explicit 'unverified', never silently 'current'
    conn = get_connection(get_memory_db_path(vault), read_only=False)
    try:
        conn.execute("DELETE FROM lineage WHERE paper_id = 'P_OBJ'")
        conn.execute("DELETE FROM meta WHERE key = 'manifest:P_OBJ'")
        conn.commit()
    finally:
        conn.close()
    plan_unver = plan_index_run(vault, keys=["P_OBJ"])
    assert plan_unver["papers"][0]["lineage_state"] == "unverified"


@pytest.mark.parametrize("interruption", ["corrupt", "pending"])
def test_unpublished_structure_with_verified_raw_rebuilds_without_ocr(
    tmp_path: Path, monkeypatch, interruption: str
) -> None:
    from paperforge.worker.ocr_artifacts import compute_json_hash, compute_pdf_fingerprint
    from paperforge.worker.ocr_hash import clear_result_hash_pending, create_result_hash_pending

    vault = tmp_path / "vault"
    _seed_library(
        vault,
        [_make_item("P_REC", ocr_status="done", pdf_rel="Resources/Literature/Ortho/P_REC - Paper/P_REC.pdf")],
    )
    _write_minimal_ocr_artifacts(vault, "P_REC")
    rec_pdf = vault / "Resources" / "Literature" / "Ortho" / "P_REC - Paper" / "P_REC.pdf"
    rec_pdf.write_bytes(b"%PDF-1.4\n%P_REC\n")
    raw_dir = vault / ".paperforge" / "ocr" / "P_REC" / "json"
    raw_dir.mkdir(parents=True, exist_ok=True)
    raw_obj = {"ok": True}
    (raw_dir / "result.json").write_text(json.dumps(raw_obj), encoding="utf-8")
    (vault / ".paperforge" / "ocr" / "P_REC" / "meta.json").write_text(
        json.dumps(
            {
                "ocr_status": "done",
                "raw_version": {
                    "pdf_fingerprint": compute_pdf_fingerprint(rec_pdf),
                    "result_json_hash": compute_json_hash(raw_obj),
                },
            }
        ),
        encoding="utf-8",
    )
    paper_dir = raw_dir.parent
    if interruption == "pending":
        create_result_hash_pending(paper_dir)
    else:
        (paper_dir / "structure" / "blocks.structured.jsonl").write_text(
            "{CORRUPT JSONL\n", encoding="utf-8"
        )
    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: False)

    plan = plan_index_run(vault, keys=["P_REC"])
    assert plan["needs_ocr_keys"] == []
    assert plan["needs_derived_rebuild_keys"] == ["P_REC"]
    assert "0 OCR 费用" in plan["upload_disclosure"]

    calls = {"ocr": 0, "derived": 0}

    def _rec_derived(v: Path, ks: list[str]) -> dict:
        calls["derived"] += 1
        for k in ks:
            _write_minimal_ocr_artifacts(v, k)
        clear_result_hash_pending(paper_dir)
        return {"ok": True, "succeeded": list(ks), "failed": []}

    res = run_index_pipeline(
        vault,
        keys=["P_REC"],
        ocr_runner=lambda _v, _k: calls.__setitem__("ocr", calls["ocr"] + 1) or {"succeeded": [], "failed": []},
        derived_rebuild_runner=_rec_derived,
    )
    assert res["ok"] is True
    assert calls["ocr"] == 0
    assert calls["derived"] == 1
    assert res["stages"]["derived_rebuild"]["status"] == "completed"
    assert res["outcomes_by_key"]["P_REC"] == "succeeded"


def test_p1_r3_writer_lock_after_ocr_and_controller_lock_settle_honestly(
    tmp_path: Path, monkeypatch
) -> None:
    from paperforge.memory.db import WriterLock

    vault = tmp_path / "vault"
    _seed_library(vault, [_make_item("P_BUSY", ocr_status="pending")])
    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: True)

    # 1. Active controller.lock settles 7-state maps rather than returning empty dicts
    ctrl_lock = vault / ".paperforge" / "ocr" / "controller.lock"
    ctrl_lock.parent.mkdir(parents=True, exist_ok=True)
    ctrl_lock.write_text("active", encoding="utf-8")
    try:
        ctrl_res = run_index_pipeline(vault, keys=["P_BUSY"])
        assert ctrl_res["ok"] is False
        assert ctrl_res["error_code"] == "action.busy"
        assert ctrl_res["outcomes_by_key"] == {"P_BUSY": "blocked"}
        assert ctrl_res["final_status_by_key"] == {"P_BUSY": "pdf_only"}
        assert ctrl_res["blocked_keys"] == ["P_BUSY"]
    finally:
        ctrl_lock.unlink(missing_ok=True)

    # 2. Cross-process WriterLock contention AFTER OCR completes settles OCR key as partial (NEVER in successful_keys)
    held_proc = {"proc": None}

    def _ocr_then_contend_writer(v: Path, ks: list[str]) -> dict:
        for k in ks:
            _write_minimal_ocr_artifacts(v, k)
        holder = subprocess.Popen(
            [
                sys.executable,
                "-c",
                "import sys, time; from pathlib import Path; from paperforge.memory.db import WriterLock; "
                "wl = WriterLock(Path(sys.argv[1]), timeout=0); wl.__enter__(); print('LOCKED', flush=True); time.sleep(30)",
                str(v),
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        assert holder.stdout is not None
        assert holder.stdout.readline().strip() == "LOCKED"
        held_proc["proc"] = holder
        return {"succeeded": list(ks), "failed": []}

    try:
        busy_res = run_index_pipeline(vault, keys=["P_BUSY"], ocr_runner=_ocr_then_contend_writer)
    finally:
        if held_proc["proc"] is not None:
            held_proc["proc"].kill()
            held_proc["proc"].wait(timeout=5)

    assert busy_res["ok"] is False
    assert busy_res["error_code"] == "action.busy"
    assert busy_res["successful_keys"] == []
    assert busy_res["partial_keys"] == ["P_BUSY"]
    assert busy_res["outcomes_by_key"]["P_BUSY"] == "partial"
    assert busy_res["final_status_by_key"]["P_BUSY"] == "indexed_text_only"
    assert busy_res["incurred_ocr_keys"] == ["P_BUSY"]
    assert busy_res["changed_keys"] == ["P_BUSY"]
    assert read_state_seq(vault)["changed_keys"] == ["P_BUSY"]


def test_p0_r4_source_raw_derived_combination_matrix(tmp_path: Path, monkeypatch) -> None:
    from paperforge.worker.ocr_artifacts import compute_json_hash, compute_pdf_fingerprint

    vault = tmp_path / "vault"
    keys = ["C1_REPL_COR", "C2_REPL_STALE", "C3_REPL_MISS", "C4_COR_RAW", "C5_UNK_SRC", "C6_MATCH_MISS"]
    items = [
        _make_item(k, ocr_status="done", pdf_rel=f"Resources/Literature/Ortho/{k} - Paper/{k}.pdf")
        for k in keys
    ]
    _seed_library(vault, items)

    old_pdf_bytes = b"%PDF-1.4\n%OLD_CONTENT_VERSION_1\n"
    tmp_old = tmp_path / "old.pdf"
    tmp_old.write_bytes(old_pdf_bytes)
    old_fp = compute_pdf_fingerprint(tmp_old)
    valid_raw = {"pages": [{"page": 1}]}
    valid_raw_hash = compute_json_hash(valid_raw)

    for idx, k in enumerate(keys):
        _write_minimal_ocr_artifacts(vault, k)
        ocr_dir = vault / ".paperforge" / "ocr" / k
        (ocr_dir / "json").mkdir(parents=True, exist_ok=True)
        (ocr_dir / "json" / "result.json").write_text(json.dumps(valid_raw), encoding="utf-8")
        pdf_path = vault / "Resources" / "Literature" / "Ortho" / f"{k} - Paper" / f"{k}.pdf"
        pdf_path.write_bytes(f"%PDF-1.4\n%CURRENT_{k}_{idx}\n".encode("utf-8"))
        cur_fp = compute_pdf_fingerprint(pdf_path)

        if k in {"C1_REPL_COR", "C2_REPL_STALE", "C3_REPL_MISS"}:
            fp_meta = old_fp  # replaced source PDF
        elif k == "C5_UNK_SRC":
            fp_meta = ""  # unknown source
        else:
            fp_meta = cur_fp

        meta_doc = {
            "ocr_status": "done",
            "derived_stale": (k == "C2_REPL_STALE"),
            "raw_version": {"result_json_hash": valid_raw_hash},
        }
        if fp_meta:
            meta_doc["raw_version"]["pdf_fingerprint"] = fp_meta
        (ocr_dir / "meta.json").write_text(json.dumps(meta_doc), encoding="utf-8")

        if k in {"C1_REPL_COR", "C4_COR_RAW", "C5_UNK_SRC"}:
            (ocr_dir / "structure" / "blocks.structured.jsonl").write_text("{BROKEN JSON\n", encoding="utf-8")
        if k in {"C3_REPL_MISS", "C6_MATCH_MISS"}:
            (ocr_dir / "index" / "structure-tree.json").unlink()
        if k == "C4_COR_RAW":
            (ocr_dir / "json" / "result.json").write_text("{CORRUPT_RAW", encoding="utf-8")

    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: False)

    plan = plan_index_run(vault)
    by_k = {p["key"]: p for p in plan["papers"]}

    for k in ("C1_REPL_COR", "C2_REPL_STALE", "C3_REPL_MISS"):
        assert by_k[k]["source_identity"] == "replaced", k
        assert by_k[k]["ocr_asset_state"] == "pdf_replaced", k
        assert by_k[k]["can_rebuild_derived"] is False, k
        assert k in plan["needs_ocr_keys"], k
        assert k not in plan["needs_derived_rebuild_keys"], k

    assert by_k["C4_COR_RAW"]["source_identity"] == "matched"
    assert by_k["C4_COR_RAW"]["raw_asset_state"] == "corrupt"
    assert by_k["C4_COR_RAW"]["can_rebuild_derived"] is False
    assert "C4_COR_RAW" in plan["needs_ocr_keys"]
    assert "C4_COR_RAW" not in plan["needs_derived_rebuild_keys"]

    assert by_k["C5_UNK_SRC"]["source_identity"] == "unknown"
    assert by_k["C5_UNK_SRC"]["raw_asset_state"] == "valid"
    assert by_k["C5_UNK_SRC"]["can_rebuild_derived"] is False
    assert "C5_UNK_SRC" in plan["needs_ocr_keys"]
    assert "C5_UNK_SRC" not in plan["needs_derived_rebuild_keys"]

    assert by_k["C6_MATCH_MISS"]["source_identity"] == "matched"
    assert by_k["C6_MATCH_MISS"]["raw_asset_state"] == "valid"
    assert by_k["C6_MATCH_MISS"]["derived_asset_state"] == "missing"
    assert by_k["C6_MATCH_MISS"]["can_rebuild_derived"] is True
    assert plan["needs_derived_rebuild_keys"] == ["C6_MATCH_MISS"]
    assert "C6_MATCH_MISS" not in plan["needs_ocr_keys"]


def test_p1_r4_text_only_settlement_rejects_stale_manifest_ocr_hash(tmp_path: Path, monkeypatch) -> None:
    vault = tmp_path / "vault"
    _seed_library(
        vault,
        [_make_item("P_STALE", ocr_status="done", pdf_rel="Resources/Literature/Ortho/P_STALE - Paper/P_STALE.pdf")],
    )
    _write_minimal_ocr_artifacts(vault, "P_STALE")
    pdf_path = vault / "Resources" / "Literature" / "Ortho" / "P_STALE - Paper" / "P_STALE.pdf"
    pdf_path.write_bytes(b"%PDF-1.4\n%P_STALE\n")
    from paperforge.worker.ocr_artifacts import compute_pdf_fingerprint

    (vault / ".paperforge" / "ocr" / "P_STALE" / "meta.json").write_text(
        json.dumps(
            {
                "ocr_status": "done",
                "raw_version": {
                    "pdf_fingerprint": compute_pdf_fingerprint(pdf_path),
                    "result_json_hash": "sha256:raw_json_hash",
                },
            }
        ),
        encoding="utf-8",
    )
    (vault / ".paperforge" / "ocr" / "P_STALE" / "index" / "result-hash.txt").write_text(
        "new_canonical_ocr_hash_hex",
        encoding="utf-8",
    )
    build_for_keys(vault, keys=None)
    # Overwrite manifest:P_STALE with an older ocr_result_hash so retrieval is stale despite body_units > 0
    conn = get_connection(get_memory_db_path(vault), read_only=False)
    try:
        old_man = json.dumps({"paper_id": "P_STALE", "ocr_result_hash": "old_canonical_ocr_hash_hex", "retrieval_identity": "ret_old"})
        conn.execute("INSERT OR REPLACE INTO meta (key, value) VALUES ('manifest:P_STALE', ?)", (old_man,))
        conn.commit()
    finally:
        conn.close()

    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: False)

    # Simulate a buggy/stale memory runner that exits ok:True without updating manifest hash
    res = run_index_pipeline(
        vault,
        keys=["P_STALE"],
        memory_runner=lambda _v, ks: {"ok": True, "succeeded": list(ks), "failed": []},
    )
    assert res["ok"] is False
    assert "P_STALE" not in res["successful_keys"]
    assert "P_STALE" in res["failed_keys"]
    assert res["outcomes_by_key"]["P_STALE"] == "failed"
    assert res["final_status_by_key"]["P_STALE"] == "needs_repair"


def test_p1_r5_lineage_unverified_clarity_without_forced_paid_rebuild(tmp_path: Path, monkeypatch) -> None:
    vault = tmp_path / "vault"
    _seed_library(vault, [_make_item("P_UNVER", ocr_status="done")])
    _write_minimal_ocr_artifacts(vault, "P_UNVER")
    build_for_keys(vault, keys=None)
    _seed_real_vectors(vault, ["P_UNVER"], start_rowid=1)

    conn = get_connection(get_memory_db_path(vault), read_only=False)
    try:
        conn.execute("DELETE FROM lineage WHERE paper_id = 'P_UNVER'")
        conn.execute("DELETE FROM meta WHERE key = 'manifest:P_UNVER'")
        conn.commit()
    finally:
        conn.close()

    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: True)

    plan = plan_index_run(vault, keys=["P_UNVER"])
    p = plan["papers"][0]
    assert p["lineage_state"] == "unverified"
    assert p["semantic_ready"] is True
    assert p["semantic_verified"] is False
    assert p["semantic_compatibility_mode"] == "legacy_unverified"
    assert "P_UNVER" in plan["unverified_lineage_keys"]
    assert plan["already_indexed_keys"] == ["P_UNVER"]
    assert plan["needs_embed_keys"] == []


def test_p1_r6_strict_uncached_auth_fingerprint_defeats_mtime_size_cache(tmp_path: Path, monkeypatch) -> None:
    import os
    import paperforge.services.index_pipeline as ip_mod

    vault = tmp_path / "vault"
    _seed_library(
        vault,
        [_make_item("P_AUTH", ocr_status="pending", pdf_rel="[[Resources/Literature/Ortho/P_AUTH - Paper/P_AUTH.pdf]]")],
    )
    pdf_path = vault / "Resources" / "Literature" / "Ortho" / "P_AUTH - Paper" / "P_AUTH.pdf"
    original_bytes = b"%PDF-1.4\n%AUTH_ORIGINAL_BYTES\n"
    mutated_bytes = b"%PDF-1.4\n%AUTH_MUTATED_BYTE_S\n"
    assert len(original_bytes) == len(mutated_bytes)
    pdf_path.write_bytes(original_bytes)
    st_orig = pdf_path.stat()

    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: False)

    cached_before = ip_mod._cached_pdf_fingerprint(pdf_path)
    plan1 = plan_index_run(vault, keys=["P_AUTH"])

    # Simulate stale stat_cache returning the old hash even after bytes changed (same size + restored mtime_ns)
    pdf_path.write_bytes(mutated_bytes)
    os.utime(pdf_path, ns=(st_orig.st_atime_ns, st_orig.st_mtime_ns))
    monkeypatch.setattr(ip_mod, "_cached_pdf_fingerprint", lambda _p: cached_before)
    assert ip_mod._cached_pdf_fingerprint(pdf_path) == cached_before

    ocr_calls = {"n": 0}
    res = run_index_pipeline(
        vault,
        keys=["P_AUTH"],
        expected_plan_token=plan1["plan_token"],
        require_plan_token_for_remote=True,
        ocr_runner=lambda _v, _ks: ocr_calls.__setitem__("n", ocr_calls["n"] + 1) or {"succeeded": [], "failed": []},
    )
    assert res["ok"] is False
    assert res["error_code"] == "action.confirmation_required"
    assert res["reason"] == "plan_token_mismatch"
    assert ocr_calls["n"] == 0


def test_plan_treats_recorded_but_absent_pdf_as_no_pdf(tmp_path: Path, monkeypatch) -> None:
    """has_pdf + a recorded locator whose file is gone must not promise an OCR upload."""
    vault = tmp_path / "vault"
    _seed_library(
        vault,
        [_make_item("PAP_GONE", ocr_status="pending", pdf_rel="[[System/Zotero/storage/GONE0001/missing.pdf]]")],
    )
    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: True)

    plan = plan_index_run(vault)
    assert plan["no_pdf_keys"] == ["PAP_GONE"]
    assert plan["pdf_file_missing_keys"] == ["PAP_GONE"]
    assert plan["needs_ocr_keys"] == []
    assert plan["needs_ocr_pages"] == 0
    assert plan["papers"][0]["pdf_file_missing"] is True
    assert plan["papers"][0]["current_status"] == "no_pdf"


def test_embedding_stage_clean_exit_without_vectors_is_reported_failed(tmp_path: Path, monkeypatch) -> None:
    """A runner exiting 0 with no verified vectors must not leave the stage 'completed'."""
    vault = tmp_path / "vault"
    _seed_library(vault, [_make_item("PAP_NOVEC", ocr_status="done")])
    _write_minimal_ocr_artifacts(vault, "PAP_NOVEC", snippet="Body text that should be embedded.")
    build_for_keys(vault, keys=None)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: True)

    res = run_index_pipeline(
        vault,
        keys=["PAP_NOVEC"],
        embed_runner=lambda _v, ks: {"ok": True, "succeeded": list(ks), "failed": []},
    )
    stage = res["stages"]["embedding"]
    assert stage["status"] == "failed"
    assert stage["failed"] == ["PAP_NOVEC"]
    assert stage["succeeded"] == []
    assert stage["reason"] == "vectors_not_verified"
    assert res["final_status_by_key"]["PAP_NOVEC"] == "indexed_text_only"
    assert "PAP_NOVEC" in res["message"]


def test_stage_failure_reasons_are_surfaced(tmp_path: Path, monkeypatch) -> None:
    """OCR/embedding failure reasons reach stages[...] and the top-level message."""
    vault = tmp_path / "vault"
    _seed_library(vault, [_make_item("PAP_WHY", ocr_status="pending")])
    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: True)

    def _failing_ocr(v: Path, target_keys: list[str]) -> dict:
        for k in target_keys:
            d = v / ".paperforge" / "ocr" / k
            d.mkdir(parents=True, exist_ok=True)
            (d / "meta.json").write_text(json.dumps({"error": "canonical PDF missing (has_pdf expected)"}), encoding="utf-8")
        return {"succeeded": [], "failed": list(target_keys)}

    res = run_index_pipeline(vault, keys=["PAP_WHY"], ocr_runner=_failing_ocr)
    assert res["ok"] is False
    assert res["stages"]["ocr"]["errors"] == {"PAP_WHY": "canonical PDF missing (has_pdf expected)"}
    assert "canonical PDF missing" in res["message"]


def test_no_embeddable_content_helper_requires_current_memory_and_zero_units() -> None:
    from paperforge.services.index_pipeline import _is_no_embeddable_content

    base = dict(
        ocr_usable=True,
        expected_total=0,
        manifest_ocr_hash="h1",
        published_ocr_hash="h1",
        ocr_hash_pending=False,
        lineage_stale=False,
    )
    assert _is_no_embeddable_content(**base) is True
    assert _is_no_embeddable_content(**{**base, "expected_total": 1}) is False  # has content
    assert _is_no_embeddable_content(**{**base, "ocr_usable": False}) is False
    assert _is_no_embeddable_content(**{**base, "manifest_ocr_hash": ""}) is False  # memory never built
    assert _is_no_embeddable_content(**{**base, "manifest_ocr_hash": "h0"}) is False  # memory stale
    assert _is_no_embeddable_content(**{**base, "ocr_hash_pending": True}) is False
    assert _is_no_embeddable_content(**{**base, "lineage_stale": True}) is False


def test_paper_with_nothing_embeddable_is_a_terminal_text_only_state(tmp_path: Path, monkeypatch) -> None:
    """Memory current + zero body AND zero object units: no failure, no retry, no upload."""
    from paperforge.worker.ocr_hash import publish_ocr_result_hash

    vault = tmp_path / "vault"
    _seed_library(vault, [_make_item("PAP_EMPTY", ocr_status="done")])
    _write_minimal_ocr_artifacts(vault, "PAP_EMPTY", snippet="x")
    # A block that never becomes a body/object unit (page furniture only).
    ocr_dir = vault / ".paperforge" / "ocr" / "PAP_EMPTY"
    (ocr_dir / "structure" / "blocks.structured.jsonl").write_text(
        json.dumps({"block_id": 1, "page": 1, "role": "header", "text": "J Orthop 2024", "bbox": [1, 1, 5, 5],
                    "section_path": []}) + "\n",
        encoding="utf-8",
    )
    (ocr_dir / "index" / "structure-tree.json").write_text(
        json.dumps({"paper_id": "PAP_EMPTY", "nodes": []}), encoding="utf-8"
    )
    publish_ocr_result_hash(ocr_dir)
    build_for_keys(vault, keys=None)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: True)

    plan = plan_index_run(vault, keys=["PAP_EMPTY"])
    assert plan["no_embeddable_keys"] == ["PAP_EMPTY"]
    assert plan["needs_embed_keys"] == []
    assert plan["requires_remote_upload"] is False

    embed_calls: list[list[str]] = []
    res = run_index_pipeline(
        vault,
        keys=["PAP_EMPTY"],
        embed_runner=lambda _v, ks: embed_calls.append(list(ks)) or {"ok": True, "succeeded": list(ks), "failed": []},
    )
    assert res["ok"] is True
    assert embed_calls == []
    assert res["outcomes_by_key"] == {"PAP_EMPTY": "already_current"}
    assert res["final_status_by_key"] == {"PAP_EMPTY": "indexed_text_only"}


def test_scoped_vector_observation_bounds_db_to_requested_keys(tmp_path: Path, monkeypatch) -> None:
    """Wave 3 I/O: a scoped plan observes only its papers' DB rows, identically to full scan."""
    from paperforge.services import index_pipeline as ip

    vault = tmp_path / "vault"
    items = [
        _make_item("PAP_A", ocr_status="done"),
        _make_item("PAP_B", ocr_status="done"),
        _make_item("PAP_C", ocr_status="done"),
    ]
    _seed_library(vault, items)
    for k in ("PAP_A", "PAP_B", "PAP_C"):
        _write_minimal_ocr_artifacts(vault, k, snippet=f"Finding for {k}.")
    build_for_keys(vault, keys=None)
    _seed_real_vectors(vault, ["PAP_A", "PAP_B"], start_rowid=1)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: True)

    statements: list[str] = []
    real_get_connection = ip.get_connection

    class _RecordingConnection:
        def __init__(self, conn) -> None:
            self._conn = conn

        def execute(self, sql, *args):
            statements.append(str(sql))
            return self._conn.execute(sql, *args)

        def close(self) -> None:
            self._conn.close()

    def _recording_get_connection(db_path, read_only=True):
        return _RecordingConnection(real_get_connection(db_path, read_only=read_only))

    monkeypatch.setattr(ip, "get_connection", _recording_get_connection)

    full = ip.observe_vault_vector_truth(vault)
    assert set(full["papers"]) == {"PAP_A", "PAP_B", "PAP_C"}

    statements.clear()
    scoped = ip.observe_vault_vector_truth(vault, keys=["PAP_C", "PAP_A", "PAP_A"])
    assert set(scoped["papers"]) == {"PAP_A", "PAP_C"}
    assert scoped["papers"]["PAP_A"] == full["papers"]["PAP_A"]
    for field in ("compat_state", "reasons", "has_any_rows", "stored_model", "current_model"):
        assert scoped[field] == full[field]
    per_paper = [s for s in statements if "paper_id" in s and "sqlite_master" not in s]
    assert per_paper and all("paper_id IN" in s for s in per_paper)
    assert "PAP_B" not in scoped["papers"]

    empty = ip.observe_vault_vector_truth(vault, keys=[])
    assert empty["papers"] == {}
    for field in ("compat_state", "reasons", "has_any_rows", "stored_model", "current_model"):
        assert empty[field] == full[field]

    scoped_plan = plan_index_run(vault, keys=["PAP_A"])
    assert scoped_plan["selected_keys"] == ["PAP_A"]
    full_plan = plan_index_run(vault)
    assert scoped_plan["papers"][0]["expected_unit_count"] == full_plan["papers"][0]["expected_unit_count"]


def test_scoped_run_reuses_single_index_extraction_with_token_parity(tmp_path: Path, monkeypatch) -> None:
    """Wave 3 I/O: the lock-held run extracts formal-library.json once; plan token matches dry-run."""
    from paperforge.services import index_pipeline as ip

    vault = tmp_path / "vault"
    _seed_library(vault, [_make_item("PAP_X", ocr_status="done"), _make_item("PAP_Y", ocr_status="pending")])
    _write_minimal_ocr_artifacts(vault, "PAP_X", snippet="Existing paper X finding.")
    build_for_keys(vault, keys=None)
    _seed_real_vectors(vault, ["PAP_X"], start_rowid=1)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: True)

    read_calls = 0
    real_read_index = ip.read_index

    def _counting_read_index(vault_arg):
        nonlocal read_calls
        read_calls += 1
        return real_read_index(vault_arg)

    monkeypatch.setattr(ip, "read_index", _counting_read_index)

    def _fake_ocr(v: Path, target_keys: list[str]) -> dict:
        for k in target_keys:
            _write_minimal_ocr_artifacts(v, k, snippet="Newly OCR'd paper Y method.")
        return {"succeeded": list(target_keys), "failed": []}

    def _fake_embed(v: Path, target_keys: list[str]) -> dict:
        _seed_real_vectors(v, target_keys, start_rowid=101)
        return {"ok": True, "succeeded": list(target_keys), "failed": []}

    dry = plan_index_run(vault, keys=["PAP_Y"])
    baseline_reads = read_calls
    res = run_index_pipeline(vault, keys=["PAP_Y"], ocr_runner=_fake_ocr, embed_runner=_fake_embed)
    assert res["ok"] is True
    assert read_calls - baseline_reads == 1
    assert res["plan"]["plan_token"] == dry["plan_token"]
    assert res["final_status_by_key"]["PAP_Y"] == "indexed"
