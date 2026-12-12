from __future__ import annotations

import json
import sqlite3
from pathlib import Path

from paperforge.services.storage_backups import (
    build_backups_cleanup_summary,
    check_backup_cleanup_eligibility,
    list_reclaimable_backups,
    quarantine_historical_backups,
)
from paperforge.worker.trash import list_trash, restore_trash


def _make_healthy_migrated_vault(vault: Path) -> None:
    pf = vault / ".paperforge"
    (pf / "indexes").mkdir(parents=True, exist_ok=True)
    (pf / "backups" / "upgrade-20261209T141414Z").mkdir(parents=True, exist_ok=True)
    (pf / "backups" / "upgrade-20261209T141414Z" / "cutover-meta.json").write_text("{}", encoding="utf-8")
    (vault / "paperforge.json").write_text(
        json.dumps({"schema_version": 2, "vault_config": {"system_dir": ".paperforge"}}),
        encoding="utf-8",
    )
    (pf / "vault-manifest.json").write_text(
        json.dumps(
            {
                "schema_version": 1,
                "layout_version": 2,
                "heavy_cutover_pending": False,
                "heal_pending": False,
                "post_upgrade_sync_pending": False,
            }
        ),
        encoding="utf-8",
    )
    (pf / ".migration-journal.json").write_text(
        json.dumps({"state": "completed"}),
        encoding="utf-8",
    )
    db = pf / "indexes" / "paperforge.db"
    conn = sqlite3.connect(str(db))
    conn.execute("CREATE TABLE papers (zotero_key TEXT PRIMARY KEY)")
    conn.execute("INSERT INTO papers (zotero_key) VALUES ('ABC12345')")
    conn.commit()
    conn.close()
    (pf / "indexes" / "paperforge.db.bak-recovery-20260816").write_bytes(b"backup-bytes-here")


def test_backup_cleanup_blocks_when_migration_incomplete_or_unhealthy(tmp_path: Path) -> None:
    vault = tmp_path / "vault"
    _make_healthy_migrated_vault(vault)
    mf = vault / ".paperforge" / "vault-manifest.json"

    for field, code in [
        ("heavy_cutover_pending", "backup_cleanup.heavy_cutover_pending"),
        ("heal_pending", "backup_cleanup.heal_pending"),
        ("post_upgrade_sync_pending", "backup_cleanup.post_upgrade_sync_pending"),
    ]:
        data = json.loads(mf.read_text(encoding="utf-8"))
        data[field] = True
        mf.write_text(json.dumps(data), encoding="utf-8")
        gate = check_backup_cleanup_eligibility(vault)
        assert gate["eligible"] is False
        assert gate["blocked_code"] == code
        res = quarantine_historical_backups(vault)
        assert res["applied"] is False
        assert res["quarantined"] == 0
        data[field] = False
        mf.write_text(json.dumps(data), encoding="utf-8")

    # Incomplete journal blocks
    journal = vault / ".paperforge" / ".migration-journal.json"
    journal.write_text(json.dumps({"state": "in_progress"}), encoding="utf-8")
    assert check_backup_cleanup_eligibility(vault)["blocked_code"] == "backup_cleanup.migration_journal_incomplete"
    journal.write_text(json.dumps({"state": "completed"}), encoding="utf-8")

    # Remaining legacy engine artifacts block
    (vault / "System" / "PaperForge" / "ocr").mkdir(parents=True, exist_ok=True)
    assert check_backup_cleanup_eligibility(vault)["blocked_code"] == "backup_cleanup.legacy_artifacts_remaining"
    (vault / "System" / "PaperForge" / "ocr").rmdir()
    (vault / "System" / "PaperForge").rmdir()

    # Unmigrated paperforge.json (missing schema_version) fails closed cleanly
    (vault / "paperforge.json").write_text(
        json.dumps({"vault_config": {"system_dir": ".paperforge"}}),
        encoding="utf-8",
    )
    gate_unmigrated = check_backup_cleanup_eligibility(vault)
    assert gate_unmigrated["eligible"] is False
    assert gate_unmigrated["blocked_code"] == "backup_cleanup.config_not_ready"
    (vault / "paperforge.json").write_text(
        json.dumps({"schema_version": 2, "vault_config": {"system_dir": ".paperforge"}}),
        encoding="utf-8",
    )

    # Corrupt DB blocks
    db = vault / ".paperforge" / "indexes" / "paperforge.db"
    orig_db = db.read_bytes()
    db.write_bytes(b"not a sqlite file")
    assert check_backup_cleanup_eligibility(vault)["blocked_code"] == "backup_cleanup.database_unreadable"
    db.write_bytes(orig_db)

    # Missing manifest blocks
    mf.unlink()
    assert check_backup_cleanup_eligibility(vault)["blocked_code"] == "backup_cleanup.manifest_missing_or_outdated"


def test_backup_cleanup_quarantines_recoverable_to_trash_and_protects_live_db(tmp_path: Path) -> None:
    vault = tmp_path / "vault_ok"
    _make_healthy_migrated_vault(vault)
    conflict = vault / ".paperforge/backups/legacy-conflicts/ocr/P1/fulltext.md"
    conflict.parent.mkdir(parents=True)
    conflict.write_bytes(b"only old copy")

    summary = build_backups_cleanup_summary(vault)
    assert summary["eligible"] is True
    assert summary["item_count"] == 2
    assert {i["name"] for i in list_reclaimable_backups(vault)} == {
        "upgrade-20261209T141414Z",
        "paperforge.db.bak-recovery-20260816",
    }

    res = quarantine_historical_backups(vault)
    assert res["applied"] is True
    assert res["eligible"] is True
    assert res["quarantined"] == 2
    assert conflict.read_bytes() == b"only old copy"
    assert len(res["trash_ids"]) == 2
    assert res["errors"] == []

    # Active DB untouched; backup snapshot and *.bak moved into Trash
    assert (vault / ".paperforge" / "indexes" / "paperforge.db").is_file()
    assert not (vault / ".paperforge" / "indexes" / "paperforge.db.bak-recovery-20260816").exists()
    assert not (vault / ".paperforge" / "backups" / "upgrade-20261209T141414Z").exists()

    records = list_trash(vault)
    assert len(records) == 2
    assert all(r["operation"] == "backup_cleanup" for r in records)

    # Verify recoverability via Trash restore
    restore_trash(vault, res["trash_ids"][0])
    assert (
        (vault / ".paperforge" / "indexes" / "paperforge.db.bak-recovery-20260816").is_file()
        or (vault / ".paperforge" / "backups" / "upgrade-20261209T141414Z").is_dir()
    )
