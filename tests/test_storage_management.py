from __future__ import annotations

import json
import sqlite3
from pathlib import Path

from paperforge.cli import main as cli_main
from paperforge.services import db_compaction, storage_report
from paperforge.worker.trash import list_trash, purge_trash_records, restore_trash, trash_remove


def _make_vault(tmp_path: Path) -> Path:
    vault = tmp_path / "vault"
    engine = vault / ".paperforge"
    (engine / "indexes").mkdir(parents=True)
    (vault / "paperforge.json").write_text(
        json.dumps({"schema_version": 2, "vault_config": {"system_dir": ".paperforge"}}),
        encoding="utf-8",
    )
    (engine / "ocr" / "P_SEARCH" / "raw").mkdir(parents=True)
    (engine / "ocr" / "P_SEARCH" / "pages").mkdir(parents=True)
    (engine / "ocr" / "P_NEVER" / "render").mkdir(parents=True)

    (engine / "ocr" / "P_SEARCH" / "meta.json").write_text(
        json.dumps({"ocr_status": "done"}), encoding="utf-8"
    )
    (engine / "ocr" / "P_SEARCH" / "raw" / "source_metadata.json").write_text("{}", encoding="utf-8")
    (engine / "ocr" / "P_SEARCH" / "pages" / "page_001.png").write_bytes(b"\x89PNG\r\n\x1a\n" + b"0" * 100)
    (engine / "ocr" / "P_SEARCH" / "pages" / "page_002.png").write_bytes(b"corrupt-bytes")

    db_path = engine / "indexes" / "paperforge.db"
    conn = sqlite3.connect(str(db_path))
    conn.execute("CREATE TABLE papers (zotero_key TEXT PRIMARY KEY, ocr_status TEXT, lifecycle TEXT)")
    conn.execute("CREATE TABLE body_units (unit_id TEXT PRIMARY KEY, paper_id TEXT)")
    conn.execute("CREATE TABLE paper_assets (paper_id TEXT, asset_type TEXT, exists_on_disk INTEGER)")
    conn.execute("INSERT INTO papers VALUES ('P_SEARCH', 'done', 'indexed')")
    conn.execute("INSERT INTO papers VALUES ('P_NEVER', 'pending', 'pdf_ready')")
    conn.execute("INSERT INTO body_units VALUES ('P_SEARCH:u1', 'P_SEARCH')")
    conn.commit()
    conn.close()
    return vault


def test_storage_report_classifies_components_and_never_ocr(tmp_path: Path) -> None:
    vault = _make_vault(tmp_path)
    rep = storage_report.build_report(vault)
    assert rep["total_bytes"] > 0
    by_id = {c["id"]: c for c in rep["components"]}
    assert by_id["ocr_raw"]["bytes"] > 0 and by_id["ocr_raw"]["kind"] == "permanent"
    assert by_id["ocr_pages"]["bytes"] > 0 and by_id["ocr_pages"]["kind"] == "cache"
    assert rep["page_cache"]["png_valid_header"]["pages"] == 1
    assert rep["page_cache"]["png_damaged_header"]["pages"] == 1
    states = rep["papers"]["states"]
    assert states["searchable"]["count"] == 1
    assert states["never_ocr"]["keys"] == ["P_NEVER"]
    assert storage_report.read_cached_report(vault) is not None


def test_scoped_purge_only_removes_selected_group(tmp_path: Path) -> None:
    vault = _make_vault(tmp_path)
    engine = vault / ".paperforge"
    f1 = engine / "ocr" / "P_SEARCH" / "pages" / "page_001.png"
    f2 = engine / "backups" / "keep.txt"
    f2.parent.mkdir(parents=True, exist_ok=True)
    f2.write_text("keep-me", encoding="utf-8")

    r1 = trash_remove(f1, vault=vault, allowed_root=engine, operation="upgrade_quarantine:cleanup.ocr_page_cache:abc")
    r2 = trash_remove(f2, vault=vault, allowed_root=engine, operation="manual_backup")
    assert r1 and r2

    res = purge_trash_records(vault, [r1["trash_id"]])
    assert res["purged"] == 1
    remaining = list_trash(vault)
    assert len(remaining) == 1 and remaining[0]["trash_id"] == r2["trash_id"]
    assert restore_trash(vault, r2["trash_id"]) == f2.resolve()


def test_db_compaction_dry_run_and_verified_apply(tmp_path: Path) -> None:
    vault = _make_vault(tmp_path)
    dry = db_compaction.compact_database(vault, apply=False)
    assert dry["applied"] is False and dry["reason"] == "dry_run"

    applied = db_compaction.compact_database(vault, apply=True, force=True)
    assert applied["applied"] is True and applied["counts"]["papers"] == 2
    assert len(applied["original_in_trash"]) >= 1


def test_storage_cli_report_json(tmp_path: Path, capsys) -> None:
    vault = _make_vault(tmp_path)
    rc = cli_main(["--vault", str(vault), "storage", "report", "--json"])
    assert rc == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["ok"] is True
    assert payload["data"]["papers"]["states"]["never_ocr"]["keys"] == ["P_NEVER"]
