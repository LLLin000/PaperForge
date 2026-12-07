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
