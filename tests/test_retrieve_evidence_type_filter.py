"""Tests for whole-library --evidence-type filtering and object caption lexical recall."""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path
from types import SimpleNamespace

import pytest

from paperforge.commands.retrieve import run as retrieve_run
from paperforge.embedding.search import hybrid_search
from paperforge.memory.db import get_memory_db_path
from paperforge.memory.schema import CREATE_OBJECT_UNITS, CREATE_PAPERS, CREATE_BODY_UNITS, CREATE_BODY_UNITS_FTS
from tests.conftest import canonical_test_config


def _seed_memory_db(vault: Path) -> None:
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
            """
            INSERT INTO papers (zotero_key, title, first_author, year, journal, domain)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            ("K1", "PEMF Cartilage Study", "Smith", 2024, "JOR", "ortho"),
        )
        conn.execute(
            """
            INSERT INTO body_units (unit_id, paper_id, section_path, section_title, unit_text, page_span_json, block_span_json, token_estimate, veto_reason, quality_hints_json, indexable)
            VALUES (?, ?, ?, ?, ?, ?, ?, 12, '', '[]', 1)
            """,
            (
                "K1:b1",
                "K1",
                "Methods",
                "Methods",
                "Cells received forest plot meta analysis and 75 Hz stimulation.",
                "[2, 2]",
                '["p2_b1"]',
            ),
        )
        conn.execute(
            """
            INSERT INTO body_units_fts (unit_id, paper_id, section_path, unit_text)
            VALUES (?, ?, ?, ?)
            """,
            (
                "K1:b1",
                "K1",
                "Methods",
                "Cells received forest plot meta analysis and 75 Hz stimulation.",
            ),
        )
        conn.execute(
            """
            INSERT INTO object_units (unit_id, paper_id, section_path, object_kind, object_label, caption_text, nearby_body_text, page_span_json, block_span_json, indexable)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
            """,
            (
                "K1:obj:fig1",
                "K1",
                "Results",
                "figure",
                "Figure 2",
                "Figure 2. Forest plot of functional outcome scores.",
                "Meta-analysis summary.",
                "[4, 4]",
                '["p4_b2"]',
            ),
        )
        conn.commit()
    finally:
        conn.close()


def test_hybrid_search_evidence_type_filtering(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    canonical_test_config(tmp_path)
    _seed_memory_db(tmp_path)

    # Make all papers readable and non-invalidated in synthetic test DB
    monkeypatch.setattr(
        "paperforge.services.index_pipeline.batch_check_ocr_invalidated",
        lambda vault, pids, **kw: {pid: (False, "current") for pid in pids},
    )
    monkeypatch.setattr(
        "paperforge.reader_gate.filter_readable",
        lambda vault, chunks, **kw: chunks,
    )

    obj_hits = hybrid_search(tmp_path, "forest plot", limit=5, evidence_type="object")
    assert len(obj_hits) == 1
    assert obj_hits[0]["unit_id"] == "K1:obj:fig1"
    assert obj_hits[0]["evidence_type"] == "figure"

    body_hits = hybrid_search(tmp_path, "forest plot", limit=5, evidence_type="body")
    assert len(body_hits) == 1
    assert body_hits[0]["unit_id"] == "K1:b1"
    assert body_hits[0]["evidence_type"] == "body"

    all_hits = hybrid_search(tmp_path, "forest plot", limit=5, evidence_type="all")
    unit_ids = {h["unit_id"] for h in all_hits}
    assert unit_ids == {"K1:b1", "K1:obj:fig1"}


def test_retrieve_cli_forwards_evidence_type(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys) -> None:
    canonical_test_config(tmp_path)
    _seed_memory_db(tmp_path)
    monkeypatch.setattr(
        "paperforge.services.index_pipeline.batch_check_ocr_invalidated",
        lambda vault, pids, **kw: {pid: (False, "current") for pid in pids},
    )
    monkeypatch.setattr(
        "paperforge.reader_gate.filter_readable",
        lambda vault, chunks, **kw: chunks,
    )

    args = SimpleNamespace(
        vault_path=tmp_path,
        query="forest plot",
        limit=5,
        offset=0,
        deep=True,
        paper=None,
        domain=None,
        expand=True,
        evidence_type="object",
        json=True,
    )
    rc = retrieve_run(args)
    assert rc == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["ok"] is True
    assert payload["data"]["evidence_type"] == "object"
    assert len(payload["data"]["matches"]) == 1
    assert payload["data"]["matches"][0]["unit_id"] == "K1:obj:fig1"
