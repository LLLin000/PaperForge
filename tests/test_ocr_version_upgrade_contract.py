"""Contract tests for 3-layer OCR versioning, ocr_catalog migration, and manifest parity."""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path

from paperforge.integrations.pfocr.engine import (
    derive_signal_flags_from_health,
    load_ocr_engine_lock,
)
from paperforge.materialization.ocr import assess_ocr_bundle_atoms
from paperforge.memory.schema import ensure_schema
from paperforge.services.vault_engine import sync_ocr_catalog


def test_lockfile_matches_upstream_pfocr_manifest() -> None:
    lock = load_ocr_engine_lock()
    assert lock["manifest_schema_version"] == 1
    assert lock["stage_versions"]["table_assoc"] >= 2
    assert lock["stage_versions"]["figure_assoc"] >= 2
    assert lock["signal_bits"]["HAS_SIGNAL_FINGERPRINT"] == 52
    assert len(lock["upgrade_rules"]) >= 2

    try:
        import paperforge_ocr

        upstream = Path(paperforge_ocr.__file__).resolve().parent / "engine_manifest.json"
    except Exception:
        upstream = None
    if upstream is not None and upstream.is_file():
        up_data = json.loads(upstream.read_text(encoding="utf-8"))
        assert lock["stage_versions"] == up_data["stage_versions"]
        assert lock["signal_bits"] == up_data["signal_bits"]
        assert lock["upgrade_rules"] == up_data["upgrade_rules"]


def test_ocr_catalog_additive_migration_preserves_existing_rows() -> None:
    conn = sqlite3.connect(":memory:")
    conn.execute(
        """
        CREATE TABLE ocr_catalog (
            zotero_key            TEXT PRIMARY KEY,
            ocr_status            TEXT NOT NULL DEFAULT '',
            tier0_truth_intact    INTEGER NOT NULL DEFAULT 0,
            result_json_sha256    TEXT NOT NULL DEFAULT '',
            has_blocks_raw        INTEGER NOT NULL DEFAULT 0,
            has_blocks_structured INTEGER NOT NULL DEFAULT 0,
            has_fulltext          INTEGER NOT NULL DEFAULT 0,
            pipeline_version      TEXT NOT NULL DEFAULT '',
            salvage_action        TEXT NOT NULL DEFAULT '',
            derived_defects_json  TEXT NOT NULL DEFAULT '[]',
            updated_at            TEXT NOT NULL
        );
        """
    )
    conn.execute(
        "INSERT INTO ocr_catalog (zotero_key, ocr_status, tier0_truth_intact, updated_at) "
        "VALUES ('OLDKEY1', 'done', 1, '2026-01-01T00:00:00Z')"
    )
    ensure_schema(conn)

    cols = {str(r[1]) for r in conn.execute("PRAGMA table_info(ocr_catalog)").fetchall()}
    assert {"ocr_engine_version", "stage_versions_json", "signal_flags"}.issubset(cols)

    row = conn.execute(
        "SELECT ocr_status, ocr_engine_version, stage_versions_json, signal_flags "
        "FROM ocr_catalog WHERE zotero_key = 'OLDKEY1'"
    ).fetchone()
    assert row == ("done", "", "{}", 0)
    conn.close()


def test_assess_and_sync_extracts_versioning_and_health_signals(tmp_path: Path) -> None:
    from tests.conftest import canonical_test_config

    vault = tmp_path / "vault"
    vault.mkdir(parents=True)
    canonical_test_config(vault, system_dir=".paperforge")
    paper_dir = vault / ".paperforge" / "ocr" / "D3QUAEJW"
    (paper_dir / "json").mkdir(parents=True)
    (paper_dir / "health").mkdir(parents=True)
    (paper_dir / "json" / "result.json").write_text('{"pages": [{}]}', encoding="utf-8")
    (paper_dir / "meta.json").write_text(
        json.dumps({"zotero_key": "D3QUAEJW", "ocr_status": "done", "ocr_pipeline_version": "2.0.0"}),
        encoding="utf-8",
    )
    (paper_dir / "health" / "ocr_health.json").write_text(
        json.dumps(
            {
                "table_caption_count": 2,
                "formal_table_count": 1,
                "table_asset_count": 1,
                "media_without_caption_count": 1,
            }
        ),
        encoding="utf-8",
    )

    rep = assess_ocr_bundle_atoms(paper_dir, fast=True)
    expected_flags = derive_signal_flags_from_health(
        {
            "table_caption_count": 2,
            "formal_table_count": 1,
            "table_asset_count": 1,
            "media_without_caption_count": 1,
        }
    )
    assert rep["signal_flags"] == expected_flags
    assert rep["signal_flags"] & (1 << 52)
    assert rep["signal_flags"] & (1 << 2)  # HAS_UNMATCHED_TABLE_CAPTION

    res = sync_ocr_catalog(vault, keys=["D3QUAEJW"])
    assert res["total"] == 1
    conn = sqlite3.connect(vault / ".paperforge" / "indexes" / "paperforge.db")
    row = conn.execute(
        "SELECT stage_versions_json, signal_flags FROM ocr_catalog WHERE zotero_key = 'D3QUAEJW'"
    ).fetchone()
    conn.close()
    assert row == ("{}", expected_flags)


def test_plan_refresh_includes_uncatalogued_papers_and_preserves_quarantine(tmp_path: Path) -> None:
    from paperforge.services.vault_engine import refresh_ocr_plan
    from tests.conftest import canonical_test_config

    canonical_test_config(tmp_path, system_dir=".paperforge")
    idx = tmp_path / ".paperforge" / "indexes"
    idx.mkdir(parents=True, exist_ok=True)
    (idx / "formal-library.json").write_text(json.dumps({"items": [
        {"zotero_key": "MISSING1", "has_pdf": True, "pdf_path": "gone.pdf"},
        {"zotero_key": "QUEUED01", "has_pdf": True, "pdf_path": "original.pdf"},
    ]}), encoding="utf-8")
    paper = idx.parent / "ocr" / "QUEUED01"
    paper.mkdir(parents=True)
    (paper / "meta.json").write_text(json.dumps({
        "ocr_status": "queued", "error_stage": "result", "ocr_job_id": "not-for-export",
    }), encoding="utf-8")
    db = sqlite3.connect(idx / "paperforge.db")
    ensure_schema(db)
    db.executemany("INSERT INTO papers(zotero_key,title,has_pdf,pdf_path) VALUES(?,'paper',?,?)",
                   [("MISSING1", 1, "gone.pdf"), ("QUEUED01", 1, "original.pdf"), ("NONE0001", 0, "")])
    db.execute("INSERT INTO ocr_catalog(zotero_key,upgrade_failed_sig,updated_at) VALUES('QUEUED01','old','')")
    db.commit()
    assert refresh_ocr_plan(tmp_path)["refreshed"] == 2
    assert refresh_ocr_plan(tmp_path)["refreshed"] == 0
    facts = dict(db.execute("SELECT zotero_key,plan_facts_json FROM ocr_catalog"))
    assert "NONE0001" not in facts
    assert json.loads(facts["MISSING1"])["source_issue"] == "pdf_missing"
    assert json.loads(facts["QUEUED01"])["has_job"] is True
    assert "not-for-export" not in facts["QUEUED01"]
    assert db.execute("SELECT upgrade_failed_sig FROM ocr_catalog WHERE zotero_key='QUEUED01'").fetchone() == ("old",)
    db.execute("UPDATE papers SET pdf_path='new.pdf' WHERE zotero_key='MISSING1'")
    db.commit()
    assert refresh_ocr_plan(tmp_path)["refreshed"] == 1
    db.close()
