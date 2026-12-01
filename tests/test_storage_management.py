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


def test_db_compaction_cleans_temp_only_inside_writer_lock(tmp_path: Path, monkeypatch) -> None:
    import pytest
    from paperforge.memory import db as memory_db

    vault = _make_vault(tmp_path)
    tmp_file = vault / ".paperforge" / "indexes" / "paperforge.db.compact-tmp"
    tmp_file.write_bytes(b"in-flight-by-other-writer")

    class _FailLock:
        def __init__(self, *_a, **_kw):
            pass

        def __enter__(self):
            raise RuntimeError("lock held by another writer")

        def __exit__(self, *_a):
            return False

    monkeypatch.setattr(memory_db, "WriterLock", _FailLock)
    with pytest.raises(RuntimeError, match="lock held"):
        db_compaction.compact_database(vault, apply=True, force=True)
    # Must NOT touch the temp file before acquiring WriterLock!
    assert tmp_file.exists() and tmp_file.read_bytes() == b"in-flight-by-other-writer"


def test_db_compaction_checks_all_tables_and_digests(tmp_path: Path) -> None:
    vault = _make_vault(tmp_path)
    db_path = vault / ".paperforge" / "indexes" / "paperforge.db"
    conn = sqlite3.connect(str(db_path))
    conn.execute("CREATE TABLE custom_user_notes (id INTEGER PRIMARY KEY, body TEXT)")
    conn.execute("INSERT INTO custom_user_notes VALUES (1, 'important research note')")
    conn.commit()
    conn.close()

    res = db_compaction.compact_database(vault, apply=True, force=True)
    assert res["applied"] is True
    assert res["counts"]["custom_user_notes"] == 1
    assert res["content_hashes"]["papers"].startswith("sha256:")

    # Cryptographic content hash must distinguish equal-length different payloads.
    c1 = sqlite3.connect(":memory:")
    c1.execute("CREATE TABLE paper_memory_cards (id INTEGER PRIMARY KEY, content TEXT)")
    c1.execute("INSERT INTO paper_memory_cards VALUES (1, 'aaaa')")
    c2 = sqlite3.connect(":memory:")
    c2.execute("CREATE TABLE paper_memory_cards (id INTEGER PRIMARY KEY, content TEXT)")
    c2.execute("INSERT INTO paper_memory_cards VALUES (1, 'bbbb')")
    assert db_compaction._table_content_sha256(c1, "paper_memory_cards") != db_compaction._table_content_sha256(
        c2, "paper_memory_cards"
    )
    c1.close()
    c2.close()


def test_db_compaction_swap_failure_honest_rollback_ok(tmp_path: Path, monkeypatch) -> None:
    vault = _make_vault(tmp_path)
    db_path = vault / ".paperforge" / "indexes" / "paperforge.db"

    def _boom(_src, _dst):
        raise OSError("simulated replace failure")

    monkeypatch.setattr(db_compaction.os, "replace", _boom)
    res = db_compaction.compact_database(vault, apply=True, force=True)
    assert res["applied"] is False
    assert res["rollback_ok"] is True
    assert res["rollback_integrity_ok"] is True
    assert res["reason"].startswith("swap_failed_rolled_back:")
    assert db_path.exists()
    conn = sqlite3.connect(str(db_path))
    assert conn.execute("SELECT COUNT(*) FROM papers").fetchone()[0] == 2
    conn.close()


def test_db_compaction_swap_failure_detects_corrupt_restored_db(tmp_path: Path, monkeypatch) -> None:
    from paperforge.worker import trash as worker_trash

    vault = _make_vault(tmp_path)
    db_path = vault / ".paperforge" / "indexes" / "paperforge.db"

    def _boom_replace(_src, _dst):
        raise OSError("simulated replace failure")

    def _corrupt_restore(_vault, _tid):
        db_path.write_bytes(b"not-a-valid-sqlite-database")
        return db_path

    monkeypatch.setattr(db_compaction.os, "replace", _boom_replace)
    monkeypatch.setattr(worker_trash, "restore_trash", _corrupt_restore)
    res = db_compaction.compact_database(vault, apply=True, force=True)
    assert res["applied"] is False
    assert res["rollback_ok"] is False
    assert res["rollback_integrity_ok"] is False
    assert res["reason"].startswith("swap_failed_rollback_incomplete:")


def test_db_compaction_swap_failure_honest_rollback_incomplete(tmp_path: Path, monkeypatch) -> None:
    from paperforge.worker import trash as worker_trash

    vault = _make_vault(tmp_path)

    def _boom_replace(_src, _dst):
        raise OSError("simulated replace failure")

    def _boom_restore(_vault, _tid):
        raise OSError("simulated restore failure")

    monkeypatch.setattr(db_compaction.os, "replace", _boom_replace)
    monkeypatch.setattr(worker_trash, "restore_trash", _boom_restore)
    res = db_compaction.compact_database(vault, apply=True, force=True)
    assert res["applied"] is False
    assert res["rollback_ok"] is False
    assert res["reason"].startswith("swap_failed_rollback_incomplete:")
    assert len(res["rollback_errors"]) >= 1
    assert len(res["unrestored_trash_ids"]) >= 1


def test_rollback_refuses_hybrid_layout_snapshot_fail_closed(tmp_path: Path) -> None:
    from paperforge.services.vault_upgrade import rollback_vault_upgrade

    vault = _make_vault(tmp_path)
    dot_pf = vault / ".paperforge"
    (dot_pf / "vault-manifest.json").write_text(json.dumps({"schema_version": 2}), encoding="utf-8")
    snap = dot_pf / "backups" / "upgrade-20261201T000000Z"
    snap.mkdir(parents=True)
    (snap / "cutover-meta.json").write_text(
        json.dumps(
            {
                "previous_system_dir": "System",
                "legacy_engine_root": str(dot_pf),
            }
        ),
        encoding="utf-8",
    )
    (snap / "moved-pairs.json").write_text("[]", encoding="utf-8")
    (snap / "paperforge.json").write_text(
        json.dumps({"schema_version": 1, "vault_config": {"system_dir": "System"}}),
        encoding="utf-8",
    )

    res = rollback_vault_upgrade(vault)
    assert res["rolled_back"] is False
    assert res["reason"] == "unsupported_hybrid_layout_snapshot"
    # Must leave live config and vault-manifest untouched!
    assert (dot_pf / "vault-manifest.json").is_file()
    live_cfg = json.loads((vault / "paperforge.json").read_text(encoding="utf-8"))
    assert live_cfg["vault_config"]["system_dir"] == ".paperforge"
