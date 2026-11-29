"""Tests for the unified incremental Index pipeline (OCR -> Memory -> Embedding)."""

from __future__ import annotations

import json
import sqlite3
import subprocess
import sys
from pathlib import Path

from paperforge.actions.registry import ACTION_REGISTRY
from paperforge.actions.types import ActionContext, ActionRequest, AllScope, PapersScope
from paperforge.memory.builder import build_for_keys
from paperforge.memory.db import get_connection, get_memory_db_path
from paperforge.memory.schema import ensure_schema
from paperforge.services.index_pipeline import plan_index_run, run_index_pipeline
from paperforge.worker.asset_index import atomic_write_index
from tests.conftest import canonical_test_config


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

    conn = get_connection(get_memory_db_path(vault), read_only=False)
    try:
        ensure_schema(conn)
        conn.execute(
            "INSERT INTO vec_body_meta (rowid, paper_id, chunk_index, unit_id, text) VALUES (1, 'PAP_IDX', 0, 'PAP_IDX:u1', 'sample')"
        )
        conn.commit()
    finally:
        conn.close()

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

    conn = get_connection(get_memory_db_path(vault), read_only=False)
    try:
        ensure_schema(conn)
        conn.execute(
            "INSERT INTO vec_body_meta (rowid, paper_id, chunk_index, unit_id, text) VALUES (101, 'PAPER_A', 0, 'PAPER_A:u1', 'finding')"
        )
        conn.commit()
    finally:
        conn.close()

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
        c = sqlite3.connect(get_memory_db_path(v))
        try:
            for idx, k in enumerate(target_keys, start=201):
                c.execute(
                    "INSERT INTO vec_body_meta (rowid, paper_id, chunk_index, unit_id, text) VALUES (?, ?, 0, ?, 'embed')",
                    (idx, k, f"{k}:u1"),
                )
            c.commit()
        finally:
            c.close()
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
            "SELECT unit_id FROM vec_body_meta WHERE paper_id='PAPER_A'"
        ).fetchall()
        b_units = conn2.execute(
            "SELECT COUNT(*) FROM body_units WHERE paper_id='PAPER_B' AND indexable=1"
        ).fetchone()[0]
    finally:
        conn2.close()
    assert [r[0] for r in a_vecs] == ["PAPER_A:u1"]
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

    def _fake_embed(_v: Path, target_keys: list[str]) -> dict:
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
