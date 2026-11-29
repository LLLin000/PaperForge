"""Multi-operation end-to-end integration journeys for vault upgrade, recovery, rollback, and sync."""

from __future__ import annotations

import json
import os
import shutil
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

import pytest

from paperforge.adapters.zotero_sqlite import open_zotero_snapshot_ro
from paperforge.config import load_config
from paperforge.services.storage_migration import _ENGINE_SUBDIR_NAMES
from paperforge.services.sync_service import SyncService
from paperforge.services.upgrade_reconcile import CURRENT_RECONCILE_EPOCH
from paperforge.services.vault_engine import read_vault_manifest
from paperforge.services.vault_upgrade import (
    detect_vault_provenance,
    execute_vault_upgrade,
    heal_vault_progressive,
    inspect_vault_upgrade,
    rollback_vault_upgrade,
)
from tests.conftest import canonical_test_config
from tests.migration_fuzz_harness import run_stateful_migration_fuzz_session


REPO_ROOT = Path(__file__).resolve().parents[2]


def _create_zotero_fixture(base: Path) -> Path:
    zdir = base / "ZoteroData"
    zdir.mkdir(parents=True, exist_ok=True)
    for att_key, pdf_name in (("ATT00001", "hydrogel.pdf"), ("ATT00002", "biomech.pdf")):
        st = zdir / "storage" / att_key
        st.mkdir(parents=True, exist_ok=True)
        (st / pdf_name).write_bytes(b"%PDF-1.4\n%mock\n")

    conn = sqlite3.connect(str(zdir / "zotero.sqlite"))
    conn.executescript(
        """
        CREATE TABLE itemTypes (itemTypeID INTEGER PRIMARY KEY, typeName TEXT);
        CREATE TABLE items (itemID INTEGER PRIMARY KEY, itemTypeID INTEGER, key TEXT);
        CREATE TABLE deletedItems (itemID INTEGER PRIMARY KEY);
        CREATE TABLE fields (fieldID INTEGER PRIMARY KEY, fieldName TEXT);
        CREATE TABLE itemDataValues (valueID INTEGER PRIMARY KEY, value TEXT);
        CREATE TABLE itemData (itemID INTEGER, fieldID INTEGER, valueID INTEGER);
        CREATE TABLE creators (creatorID INTEGER PRIMARY KEY, firstName TEXT, lastName TEXT, fieldMode INTEGER);
        CREATE TABLE creatorTypes (creatorTypeID INTEGER PRIMARY KEY, creatorType TEXT);
        CREATE TABLE itemCreators (itemID INTEGER, creatorID INTEGER, creatorTypeID INTEGER, orderIndex INTEGER);
        CREATE TABLE collections (collectionID INTEGER PRIMARY KEY, collectionName TEXT, parentCollectionID INTEGER, key TEXT);
        CREATE TABLE deletedCollections (collectionID INTEGER PRIMARY KEY);
        CREATE TABLE collectionItems (collectionID INTEGER, itemID INTEGER);
        CREATE TABLE itemAttachments (itemID INTEGER PRIMARY KEY, parentItemID INTEGER, linkMode INTEGER, contentType TEXT, path TEXT);

        INSERT INTO itemTypes VALUES (1, 'journalArticle'), (2, 'attachment');
        INSERT INTO items VALUES
            (10, 1, 'ZOTKEY01'), (11, 2, 'ATT00001'),
            (20, 1, 'ZOTKEY02'), (21, 2, 'ATT00002');

        INSERT INTO fields VALUES (1, 'title'), (2, 'date'), (3, 'citationKey');
        INSERT INTO itemDataValues VALUES
            (1, 'Cartilage Hydrogel Scaffolds'),
            (2, '2025-04-01'),
            (3, 'linCartilage2025'),
            (4, 'Rotator Cuff Fixation'),
            (5, '2025-05-01'),
            (6, 'linRotator2025');
        INSERT INTO itemData VALUES
            (10,1,1), (10,2,2), (10,3,3),
            (20,1,4), (20,2,5), (20,3,6);

        INSERT INTO creatorTypes VALUES (1, 'author');
        INSERT INTO creators VALUES (1, 'Wei', 'Lin', 0);
        INSERT INTO itemCreators VALUES (10, 1, 1, 0), (20, 1, 1, 0);

        INSERT INTO collections VALUES
            (100, 'BoneRegen', NULL, 'COLTOP01'),
            (200, 'SportsMed', NULL, 'COL_SPRT');
        INSERT INTO collectionItems VALUES (100, 10), (200, 20);

        INSERT INTO itemAttachments VALUES
            (11, 10, 0, 'application/pdf', 'storage:hydrogel.pdf'),
            (21, 20, 0, 'application/pdf', 'storage:biomech.pdf');
        """
    )
    conn.commit()
    conn.close()
    return zdir


def _seed_rich_paperforge_db(db_path: Path, *, paper_count: int = 2) -> None:
    from paperforge.memory.schema import ensure_schema

    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path))
    ensure_schema(conn)
    if paper_count >= 1:
        conn.execute(
            """
            INSERT INTO papers (
                zotero_key, citation_key, title, year, doi, journal, first_author, abstract,
                domain, lifecycle, ocr_status, deep_reading_status, next_step,
                ocr_md_path, ocr_json_path, fulltext_path
            ) VALUES (
                'ZOTKEY01','linCartilage2025','Cartilage Hydrogel Scaffolds','2025','10.1000/1','Nature','Lin',
                'Injectable cartilage hydrogel scaffold','BoneRegen','ocr_ready','done','pending','analyze',
                '.paperforge/ocr/ZOTKEY01/full.md','.paperforge/ocr/ZOTKEY01/result.json',''
            )
            """
        )
        conn.execute(
            """
            INSERT INTO workspace_registry (
                zotero_key, domain, workspace_relpath, main_note_relpath, verified_at
            ) VALUES (
                'ZOTKEY01', 'BoneRegen',
                'Resources/Literature/BoneRegen/ZOTKEY01 - Cartilage Hydrogel Scaffolds',
                'Resources/Literature/BoneRegen/ZOTKEY01 - Cartilage Hydrogel Scaffolds/ZOTKEY01.md',
                '2026-11-28T00:00:00Z'
            )
            """
        )
        conn.execute(
            """
            INSERT INTO ocr_catalog (zotero_key, ocr_status, tier0_truth_intact, salvage_action, updated_at)
            VALUES ('ZOTKEY01', 'done', 1, 'none', '2026-11-28T00:00:00Z')
            """
        )
        conn.execute(
            """
            INSERT INTO paper_annotations (ann_id, paper_id, page, comment, created_at, updated_at)
            VALUES ('ann0', 'ZOTKEY01', 1, 'Keep baseline', '2026-11-28T00:00:00Z', '2026-11-28T00:00:00Z')
            """
        )
    if paper_count >= 2:
        conn.execute(
            """
            INSERT INTO papers (
                zotero_key, citation_key, title, year, doi, journal, first_author, abstract,
                domain, lifecycle, ocr_status, deep_reading_status, next_step,
                ocr_md_path, ocr_json_path, fulltext_path
            ) VALUES (
                'ZOTKEY02','linRotator2025','Rotator Cuff Fixation','2025','10.1000/2','AJSM','Lin',
                'Rotator cuff repair','SportsMed','synced','pending','pending','ocr','','',''
            )
            """
        )
    conn.commit()
    conn.close()


def _find_native_daemon() -> Path | None:
    exe_name = "paperforge-daemon.exe" if os.name == "nt" else "paperforge-daemon"
    for profile in ("debug", "release"):
        cand = REPO_ROOT / "crates" / "paperforge-daemon" / "target" / profile / exe_name
        if cand.is_file():
            return cand
    return None


def test_journey_concurrent_daemon_upgrade_heal_quarantine_sync_search(tmp_path: Path) -> None:
    """Journey 1: Concurrent probe all + fast-cutover -> config set -> heal -> quarantine -> sync -> search -> probe."""
    zdir = _create_zotero_fixture(tmp_path)
    vault = tmp_path / "veteran_live"
    legacy_pf = vault / "System" / "PaperForge"
    _seed_rich_paperforge_db(legacy_pf / "indexes" / "paperforge.db", paper_count=2)
    (legacy_pf / "indexes" / "formal-library.json").write_text(
        json.dumps({"version": 1, "items": [{"zotero_key": "ZOTKEY01", "title": "Cartilage Hydrogel Scaffolds"}]}),
        encoding="utf-8",
    )
    (legacy_pf / "indexes" / ".daemon-state.json").write_text('{"pid": 111}', encoding="utf-8")
    (legacy_pf / "indexes" / "paperforge.db-wal").write_bytes(b"")
    (legacy_pf / "ocr" / "ZOTKEY01" / "assets").mkdir(parents=True, exist_ok=True)
    (legacy_pf / "ocr" / "ZOTKEY01" / "result.json").write_text('{"pages": 1, "blocks": []}', encoding="utf-8")
    (legacy_pf / "ocr" / "ZOTKEY01" / "assets" / "fig_001.jpg").write_bytes(b"\xff\xd8\xff\xe0")
    (legacy_pf / "exports").mkdir(parents=True, exist_ok=True)
    (legacy_pf / "exports" / "BoneRegen.json").write_text("[]", encoding="utf-8")
    (legacy_pf / "logs").mkdir(parents=True, exist_ok=True)
    (legacy_pf / "logs" / "reading-log.jsonl").write_text('{"id": "r1"}\n', encoding="utf-8")
    (legacy_pf / "user-keep.md").write_text("# Personal note stays in place\n", encoding="utf-8")

    # Realistic pre-existing .paperforge dirt (earlier trash + daemon state + empty stub DB)
    (vault / ".paperforge" / "trash" / "old").mkdir(parents=True, exist_ok=True)
    _seed_rich_paperforge_db(vault / ".paperforge" / "indexes" / "paperforge.db", paper_count=0)
    (vault / ".paperforge" / "indexes" / ".daemon-state.json").write_text('{"pid": 222}', encoding="utf-8")

    ws_dir = vault / "Resources" / "Literature" / "BoneRegen" / "ZOTKEY01 - Cartilage Hydrogel Scaffolds"
    ws_dir.mkdir(parents=True, exist_ok=True)
    (ws_dir / "ZOTKEY01.md").write_text("---\nzotero_key: ZOTKEY01\n---\n\n# Cartilage\n", encoding="utf-8")

    skill_dir = vault / ".agents" / "skills" / "paperforge"
    skill_dir.mkdir(parents=True, exist_ok=True)
    (skill_dir / "SKILL.md").write_text("# Stale local skill\n", encoding="utf-8")

    canonical_test_config(vault, system_dir="System", zotero_source_mode="bbt", zotero_selected_collections="")

    daemon_bin = _find_native_daemon()
    if daemon_bin is not None:
        env = dict(os.environ)
        env["PAPERFORGE_PYTHON_EXE"] = sys.executable
        env["PAPERFORGE_DAEMON_PUSH"] = "1"
        proc = subprocess.Popen(
            [str(daemon_bin), "--stdio", "--idle-timeout", "120"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=env,
        )
        assert proc.stdin is not None and proc.stdout is not None
        try:
            def _send(req: dict[str, Any]) -> None:
                proc.stdin.write(json.dumps({"vault": str(vault), **req}) + "\n")
                proc.stdin.flush()

            def _read_until(target_id: int | None = None, *, event_pred=None, timeout: float = 120.0) -> dict[str, Any]:
                deadline = time.monotonic() + timeout
                while time.monotonic() < deadline:
                    line = proc.stdout.readline()
                    if not line:
                        raise AssertionError("daemon stdout closed prematurely")
                    s = line.strip()
                    if not s:
                        continue
                    msg = json.loads(s)
                    if target_id is not None and msg.get("id") == target_id:
                        return msg
                    if event_pred is not None and event_pred(msg):
                        return msg
                raise TimeoutError(f"Timed out waiting for daemon message (id={target_id})")

            # Fire concurrent probe all + base-snapshot before cutover
            _send({"id": 1, "argv": ["probe", "all", "--json"]})
            _send({"id": 2, "argv": ["memory-card", "base-snapshot", "--json"]})
            time.sleep(0.15)
            _send(
                {
                    "id": 3,
                    "argv": [
                        "upgrade",
                        "--apply",
                        "--json",
                        "--fast-cutover",
                        "--zotero-source-mode",
                        "sqlite",
                        "--zotero-selected-collections",
                        '["COLTOP01"]',
                        "--zotero-data-dir",
                        str(zdir),
                    ],
                }
            )
            apply_resp = _read_until(3)
            assert apply_resp["exit_code"] == 0, apply_resp["stderr"]
            apply_payload = json.loads(apply_resp["stdout"])["data"]
            assert apply_payload["applied"] is True
            assert apply_payload["errors"] == []
            cut_step = [s for s in apply_payload["executed_steps"] if s["step"] == "fast_storage_cutover"][0]
            assert cut_step["result"]["remaining_legacy_items"] == ["System/PaperForge/user-keep.md"]

            # Commit config via native Rust RPC + heal job
            for req_id, (k, v) in enumerate(
                [
                    ("zotero_source_mode", "sqlite"),
                    ("zotero_selected_collections", '["COLTOP01"]'),
                    ("zotero_data_dir", str(zdir)),
                ],
                start=10,
            ):
                _send({"id": req_id, "argv": ["config", "set", k, v, "--json"]})
                c_resp = _read_until(req_id)
                assert c_resp["exit_code"] == 0

            _send({"id": 20, "op": "job.submit", "kind": "upgrade.heal", "backfill_ocr": True})
            sub_resp = _read_until(20)
            assert json.loads(sub_resp["stdout"])["accepted"] is True
            heal_ev = _read_until(
                event_pred=lambda m: m.get("event") == "task.updated"
                and (m.get("data") or {}).get("kind") == "upgrade.heal"
                and (m.get("data") or {}).get("status") in ("succeeded", "failed", "cancelled")
            )
            assert heal_ev["data"]["status"] == "succeeded", heal_ev

            # Post-heal plan + quarantine-only residual cleanup + real sync + search + snapshot + probe
            _send({"id": 30, "argv": ["upgrade", "--plan", "--json"]})
            plan2 = json.loads(_read_until(30)["stdout"])["data"]
            assert plan2["provenance"]["state"] == "standard_current"
            assert plan2["provenance"]["needs_upgrade"] is False
            assert plan2["manifest_state"]["heal_pending"] is False
            skill_cands = [c for c in plan2["cleanup_candidates"] if "skill" in c["id"]]
            assert skill_cands

            _send(
                {
                    "id": 31,
                    "argv": [
                        "upgrade",
                        "--apply",
                        "--json",
                        "--quarantine-only",
                        "--quarantine-ids",
                        skill_cands[0]["id"],
                        "--no-rebuild-db",
                    ],
                }
            )
            q_resp = _read_until(31)
            assert q_resp["exit_code"] == 0
            assert not skill_dir.exists()

            _send({"id": 32, "argv": ["sync", "--json"]})
            s_resp = _read_until(32)
            assert s_resp["exit_code"] == 0, s_resp["stderr"]
            assert json.loads(s_resp["stdout"])["ok"] is True

            _send({"id": 33, "argv": ["search", "Cartilage", "--json"]})
            sr_resp = _read_until(33)
            assert sr_resp["exit_code"] == 0
            assert json.loads(sr_resp["stdout"])["data"]["count"] >= 1

            _send({"id": 34, "argv": ["memory-card", "base-snapshot", "--json"]})
            bs_resp = _read_until(34)
            assert bs_resp["exit_code"] == 0
            assert "ZOTKEY01" in json.loads(bs_resp["stdout"])["data"]["rows"]

            _send({"id": 35, "argv": ["probe", "installation", "--json"]})
            pr_resp = _read_until(35)
            assert pr_resp["exit_code"] == 0
            assert json.loads(pr_resp["stdout"])["module"] == "installation"
        finally:
            try:
                proc.stdin.write('{"id":999,"op":"shutdown"}\n')
                proc.stdin.flush()
            except OSError:
                pass
            proc.terminate()
            proc.wait(timeout=5)
    else:
        res = execute_vault_upgrade(
            vault,
            dry_run=False,
            fast_cutover=True,
            zotero_source_mode="sqlite",
            zotero_selected_collections='["COLTOP01"]',
            zotero_data_dir=str(zdir),
        )
        assert res["applied"] is True and res["errors"] == []
        heal_res = heal_vault_progressive(vault, backfill_ocr=True)
        assert heal_res["reconcile_epoch"]["reconcile_epoch"] == CURRENT_RECONCILE_EPOCH
        plan2 = inspect_vault_upgrade(vault, fast_summary=False)
        skill_cands = [c for c in plan2["cleanup_candidates"] if "skill" in c["id"]]
        execute_vault_upgrade(vault, dry_run=False, quarantine_only=True, quarantine_ids=[skill_cands[0]["id"]])
        sync_res = SyncService(vault).run(json_output=True)
        assert sync_res.ok is True

    assert not (vault / ".paperforge" / "indexes" / "indexes").exists()
    assert (legacy_pf / "user-keep.md").is_file()
    assert (vault / ".paperforge" / "exports" / "BoneRegen.json").is_file()
    assert not (vault / ".paperforge" / "exports" / "SportsMed.json").exists()
    mf = read_vault_manifest(vault)
    assert mf is not None
    assert mf["heal_pending"] is False
    assert mf["post_upgrade_sync_pending"] is False


def test_journey_broken_2014_retry_self_heal_edit_rollback_reupgrade_sync(tmp_path: Path) -> None:
    """Journey 2: Broken `.paperforge/indexes/indexes` -> retry self-heal -> heal -> edit -> rollback -> reupgrade -> sync."""
    zdir = _create_zotero_fixture(tmp_path)
    vault = tmp_path / "broken_2014_journey"
    (vault / "System" / "PaperForge" / "indexes").mkdir(parents=True)
    _seed_rich_paperforge_db(vault / "System" / "PaperForge" / "indexes" / "paperforge.db", paper_count=2)

    nested = vault / ".paperforge" / "indexes" / "indexes"
    nested.mkdir(parents=True)
    _seed_rich_paperforge_db(nested / "paperforge.db", paper_count=2)
    (nested / "nested-artifact.json").write_text('{"healed": true}', encoding="utf-8")
    (vault / ".paperforge" / ".migration-journal.json").write_text('{"state":"in_progress"}', encoding="utf-8")

    ws_dir = vault / "Resources" / "Literature" / "BoneRegen" / "ZOTKEY01 - Cartilage Hydrogel Scaffolds"
    ws_dir.mkdir(parents=True, exist_ok=True)
    note_path = ws_dir / "ZOTKEY01.md"
    note_path.write_text("---\nzotero_key: ZOTKEY01\n---\n\n# Initial\n", encoding="utf-8")

    canonical_test_config(vault, system_dir="System", zotero_source_mode="bbt", zotero_selected_collections="")

    # 1. Retry upgrade self-heals nested dir & removes empty System dir
    res1 = execute_vault_upgrade(
        vault,
        dry_run=False,
        fast_cutover=True,
        zotero_source_mode="sqlite",
        zotero_selected_collections='["COLTOP01"]',
        zotero_data_dir=str(zdir),
    )
    assert res1["applied"] is True and res1["errors"] == []
    assert not (vault / ".paperforge" / "indexes" / "indexes").exists()
    assert (vault / ".paperforge" / "indexes" / "nested-artifact.json").is_file()
    assert not (vault / "System").exists()

    # 2. Progressive heal converges
    heal1 = heal_vault_progressive(vault)
    assert heal1["reconcile_epoch"]["reconcile_epoch"] == CURRENT_RECONCILE_EPOCH
    assert (read_vault_manifest(vault) or {}).get("heal_pending") is False

    # 3. User edits note + annotations after upgrade
    edited_note = "---\nzotero_key: ZOTKEY01\n---\n\n# Initial\n\n## Edited post-upgrade\n"
    note_path.write_text(edited_note, encoding="utf-8")
    ann_path = ws_dir / "annotations.jsonl"
    ann_line = json.dumps({"id": "ann_post", "page": 2, "comment": "Never lose"}) + "\n"
    ann_path.write_text(ann_line, encoding="utf-8")

    # 4. Rollback restores legacy System/PaperForge & config WITHOUT re-creating indexes/indexes or touching user edits
    rb = rollback_vault_upgrade(vault)
    assert rb["rolled_back"] is True
    assert not (vault / ".paperforge" / "indexes" / "indexes").exists()
    assert (vault / "System" / "PaperForge").is_dir()
    assert load_config(vault).values["system_dir"].value == "System"
    assert detect_vault_provenance(vault)["needs_upgrade"] is True
    assert note_path.read_text(encoding="utf-8") == edited_note
    assert ann_path.read_text(encoding="utf-8") == ann_line

    # 5. Re-upgrade -> heal -> real sync
    res2 = execute_vault_upgrade(
        vault,
        dry_run=False,
        fast_cutover=True,
        zotero_source_mode="sqlite",
        zotero_selected_collections='["COLTOP01"]',
        zotero_data_dir=str(zdir),
    )
    assert res2["applied"] is True and res2["errors"] == []
    heal_vault_progressive(vault)
    sync_res = SyncService(vault).run(json_output=True)
    assert sync_res.ok is True
    note_after_sync = note_path.read_text(encoding="utf-8")
    assert "## Edited post-upgrade" in note_after_sync
    assert "Cartilage Hydrogel Scaffolds" in note_after_sync and "linCartilage2025" in note_after_sync
    assert ann_path.read_text(encoding="utf-8") == ann_line


def test_journey_all_ten_overlapping_subdirs_permission_fallback_and_clash(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Journey 3: All 10 engine subdirs overlap + dir PermissionError + file-vs-dir clash -> clean merge & prune."""
    vault = tmp_path / "all_ten_overlap"
    src_pf = vault / "System" / "PaperForge"
    dst_pf = vault / ".paperforge"

    for sub in _ENGINE_SUBDIR_NAMES:
        (src_pf / sub / "nested").mkdir(parents=True, exist_ok=True)
        (dst_pf / sub / "nested").mkdir(parents=True, exist_ok=True)
        (src_pf / sub / "nested" / f"src_only_{sub}.txt").write_text(f"from src {sub}", encoding="utf-8")
        (src_pf / sub / f"shared_{sub}.txt").write_text(f"src version {sub}", encoding="utf-8")
        (dst_pf / sub / f"shared_{sub}.txt").write_text(f"dst version {sub}", encoding="utf-8")
        (src_pf / sub / ".daemon-state.json").write_text('{"pid": 1}', encoding="utf-8")

    # Richer DB on src, plus file-vs-dir clash inside state/
    _seed_rich_paperforge_db(src_pf / "indexes" / "paperforge.db", paper_count=2)
    _seed_rich_paperforge_db(dst_pf / "indexes" / "paperforge.db", paper_count=0)
    (src_pf / "logs" / "reading-log.jsonl").write_text('{"id":"1"}\n{"id":"2"}\n', encoding="utf-8")
    (dst_pf / "logs" / "reading-log.jsonl").write_text('{"id":"1"}\n', encoding="utf-8")
    (src_pf / "state" / "clash_dir").mkdir(parents=True, exist_ok=True)
    (src_pf / "state" / "clash_dir" / "inside.txt").write_text("inside", encoding="utf-8")
    (dst_pf / "state" / "clash_dir").write_text("stale file in dir slot", encoding="utf-8")

    canonical_test_config(vault, system_dir="System", zotero_source_mode="bbt")

    real_rename = os.rename

    def _fail_all_dir_renames(src: str | os.PathLike[str], dst: str | os.PathLike[str]) -> None:
        if os.path.isdir(src):
            raise PermissionError(13, "Simulated dir lock on all subdirs", str(src))
        real_rename(src, dst)

    monkeypatch.setattr(os, "rename", _fail_all_dir_renames)

    res = execute_vault_upgrade(vault, dry_run=False, fast_cutover=True)
    assert res["applied"] is True
    assert res["errors"] == []

    for sub in _ENGINE_SUBDIR_NAMES:
        assert not (dst_pf / sub / sub).exists(), f"Nested {sub}/{sub} must not exist"
        assert (dst_pf / sub / "nested" / f"src_only_{sub}.txt").is_file()
        assert not (dst_pf / sub / ".daemon-state.json").exists()

    assert (dst_pf / "state" / "clash_dir" / "inside.txt").is_file()
    con = sqlite3.connect(str(dst_pf / "indexes" / "paperforge.db"))
    count = con.execute("SELECT COUNT(*) FROM papers").fetchone()[0]
    con.close()
    assert count == 2
    assert len((dst_pf / "logs" / "reading-log.jsonl").read_text(encoding="utf-8").splitlines()) == 2
    assert not (vault / "System" / "PaperForge").exists()
    assert not (vault / "System").exists()


def test_journey_dual_legacy_roots_readonly_os_junk_and_unicode_vault(tmp_path: Path) -> None:
    """Journey 5: Dual legacy roots (System + 99_System) + readonly 0o444 + OS junk + Unicode/spaces path."""
    zdir = _create_zotero_fixture(tmp_path)
    vault = tmp_path / "科研 文献库 (测试)"
    sys_pf = vault / "System" / "PaperForge"
    alt_pf = vault / "99_System" / "PaperForge"
    (sys_pf / "indexes").mkdir(parents=True, exist_ok=True)
    (sys_pf / "exports").mkdir(parents=True, exist_ok=True)
    (alt_pf / "ocr" / "ZOTKEY01" / "json").mkdir(parents=True, exist_ok=True)

    _seed_rich_paperforge_db(sys_pf / "indexes" / "paperforge.db", paper_count=2)
    ro_export = sys_pf / "exports" / "BoneRegen.json"
    ro_export.write_text('{"items": []}', encoding="utf-8")
    ro_ocr = alt_pf / "ocr" / "ZOTKEY01" / "json" / "result.json"
    ro_ocr.write_text('{"pages": [{"text": "Hydrogel"}]}', encoding="utf-8")
    ro_user_note = sys_pf / "user-notes.md"
    ro_user_note.write_text("# User sovereign note\n", encoding="utf-8")

    # Add OS junk files marked readonly as well
    for junk in (
        sys_pf / ".DS_Store",
        sys_pf / "desktop.ini",
        sys_pf / "Thumbs.db",
        alt_pf / ".DS_Store",
    ):
        junk.write_text("junk", encoding="utf-8")
        os.chmod(str(junk), stat.S_IREAD)
    for ro_f in (ro_export, ro_ocr, ro_user_note):
        os.chmod(str(ro_f), stat.S_IREAD)

    ws_dir = vault / "Resources" / "Literature" / "BoneRegen" / "ZOTKEY01 - Cartilage Hydrogel Scaffolds"
    ws_dir.mkdir(parents=True, exist_ok=True)
    (ws_dir / "ZOTKEY01.md").write_text("---\n---\n\n# Note\n", encoding="utf-8")

    canonical_test_config(vault, system_dir="System", zotero_source_mode="bbt")
    try:
        res = execute_vault_upgrade(
            vault,
            dry_run=False,
            fast_cutover=True,
            zotero_source_mode="sqlite",
            zotero_selected_collections='["COLTOP01"]',
            zotero_data_dir=str(zdir),
        )
        assert res["applied"] is True and res["errors"] == []
        assert not (vault / "99_System").exists()
        assert (vault / ".paperforge" / "ocr" / "ZOTKEY01" / "json" / "result.json").is_file()
        assert ro_user_note.is_file()
        for sub in ("indexes", "exports", "ocr"):
            assert not (sys_pf / sub).exists()
        prov = detect_vault_provenance(vault)
        assert prov["state"] == "standard_current"
        assert prov["needs_upgrade"] is False

        heal = heal_vault_progressive(vault)
        assert heal["reconcile_epoch"]["reconcile_epoch"] == CURRENT_RECONCILE_EPOCH
        sync_res = SyncService(vault).run(json_output=True)
        assert sync_res.ok is True
    finally:
        for p in vault.rglob("*"):
            try:
                os.chmod(str(p), stat.S_IWRITE | stat.S_IREAD)
            except OSError:
                pass


def test_journey_flat_legacy_config_without_zotero_converges_cleanly(tmp_path: Path) -> None:
    """Journey 6: Flat legacy paperforge.json (no vault_config) + no Zotero installed -> clean upgrade & heal."""
    vault = tmp_path / "flat_no_zotero"
    (vault / "System" / "PaperForge" / "indexes").mkdir(parents=True)
    _seed_rich_paperforge_db(vault / "System" / "PaperForge" / "indexes" / "paperforge.db", paper_count=2)
    (vault / "paperforge.json").write_text(
        json.dumps(
            {
                "system_dir": "System",
                "resources_dir": "Resources",
                "base_dir": "Bases",
                "zotero_source_mode": "bbt",
            },
            indent=2,
        ),
        encoding="utf-8",
    )

    plan = inspect_vault_upgrade(vault)
    assert plan["provenance"]["state"] == "veteran_legacy"
    res = execute_vault_upgrade(vault, dry_run=False, fast_cutover=True)
    assert res["applied"] is True and res["errors"] == []
    assert not (vault / "System").exists()
    assert detect_vault_provenance(vault)["state"] == "standard_current"
    assert load_config(vault).values["system_dir"].value == ".paperforge"
    heal = heal_vault_progressive(vault)
    assert heal["reconcile_epoch"]["reconcile_epoch"] == CURRENT_RECONCILE_EPOCH
    assert (read_vault_manifest(vault) or {}).get("heal_pending") is False


def test_journey_external_hard_lock_aborts_cleanly_then_retry_succeeds(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Journey 7: External hard lock (antivirus/WPS) fails cleanly without corrupting/nesting -> unlock -> retry succeeds."""
    vault = tmp_path / "hard_lock_retry"
    src_db = vault / "System" / "PaperForge" / "indexes" / "paperforge.db"
    src_db.parent.mkdir(parents=True)
    _seed_rich_paperforge_db(src_db, paper_count=2)
    (vault / ".paperforge" / "indexes").mkdir(parents=True)
    (vault / ".paperforge" / "indexes" / ".daemon-state.json").write_text('{"pid": 1}', encoding="utf-8")
    canonical_test_config(vault, system_dir="System", zotero_source_mode="bbt")

    import paperforge.services.storage_migration as sm_mod

    real_move_file = sm_mod._move_file_safe
    locked = {"active": True}

    def _lock_on_db(src_file: Path, dst_file: Path, **kw: Any) -> None:
        if locked["active"] and src_file.name == "paperforge.db":
            raise PermissionError(13, "Simulated external lock (WPS/antivirus)", str(src_file))
        real_move_file(src_file, dst_file, **kw)

    monkeypatch.setattr(sm_mod, "_move_file_safe", _lock_on_db)
    res_fail = execute_vault_upgrade(vault, dry_run=False, fast_cutover=True)
    assert len(res_fail["errors"]) >= 1
    assert src_db.is_file()
    assert not (vault / ".paperforge" / "indexes" / "indexes").exists()

    # Release external lock and retry
    locked["active"] = False
    res_ok = execute_vault_upgrade(vault, dry_run=False, fast_cutover=True)
    assert res_ok["applied"] is True and res_ok["errors"] == []
    assert (vault / ".paperforge" / "indexes" / "paperforge.db").is_file()
    assert not (vault / ".paperforge" / "indexes" / "indexes").exists()
    assert not (vault / "System").exists()
    heal_vault_progressive(vault)
    assert (read_vault_manifest(vault) or {}).get("heal_pending") is False


def test_journey_foreign_vault_isolation_and_low_temp_zotero_fallback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Journey 8: Foreign vault with own System/ folder + multi-vault isolation + low-C:-space Zotero snapshot fallback."""
    foreign_vault = tmp_path / "plain_obsidian_vault"
    (foreign_vault / ".obsidian").mkdir(parents=True)
    (foreign_vault / "System").mkdir(parents=True)
    foreign_note = foreign_vault / "System" / "MyTemplate.md"
    foreign_note.write_text("# My Obsidian Template\n", encoding="utf-8")
    f_prov = detect_vault_provenance(foreign_vault)
    assert f_prov["state"] == "fresh_or_foreign"
    assert f_prov["needs_upgrade"] is False

    # Multi-vault isolation
    vault_a = tmp_path / "vault_a"
    vault_b = tmp_path / "vault_b"
    for v in (vault_a, vault_b):
        (v / "System" / "PaperForge" / "indexes").mkdir(parents=True)
        _seed_rich_paperforge_db(v / "System" / "PaperForge" / "indexes" / "paperforge.db", paper_count=2)
        canonical_test_config(v, system_dir="System", zotero_source_mode="bbt")

    res_a = execute_vault_upgrade(vault_a, dry_run=False, fast_cutover=True)
    assert res_a["applied"] is True
    assert (vault_b / "System" / "PaperForge" / "indexes" / "paperforge.db").is_file()
    assert detect_vault_provenance(vault_b)["state"] == "veteran_legacy"
    assert foreign_note.read_text(encoding="utf-8") == "# My Obsidian Template\n"

    # Low system temp space fallback for Zotero snapshot -> zdir.parent (cleaned up on close)
    zdir = _create_zotero_fixture(tmp_path / "zot_host")
    sys_tmp = Path(tempfile.gettempdir()).resolve()
    real_disk_usage = shutil.disk_usage

    def _low_sys_tmp_usage(path: Any):
        resolved = Path(str(path)).resolve()
        real_res = real_disk_usage(path)
        if resolved == sys_tmp:
            return real_res.__class__(real_res.total, real_res.total - 1024, 1024)
        return real_res.__class__(real_res.total, 0, 10 * 1024**3)

    monkeypatch.setattr(shutil, "disk_usage", _low_sys_tmp_usage)
    with open_zotero_snapshot_ro(zdir) as (conn, _):
        row = conn.execute("SELECT COUNT(*) FROM collections").fetchone()
        assert int(row[0]) == 2
        assert list(zdir.glob("pf-zot-snap-*")) == []
        assert len(list(zdir.parent.glob("pf-zot-snap-*"))) == 1
    assert list(zdir.parent.glob("pf-zot-snap-*")) == []


def test_journey_pull_the_plug_mid_cutover_crash_recovery(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Journey 9: Simulated mid-cutover crash leaving journal in_progress -> both Retry and Rollback recover cleanly."""
    import paperforge.services.storage_migration as sm_mod

    # Branch A: mid-cutover crash after moving 1st file -> retry converges cleanly
    v_retry = tmp_path / "crash_then_retry"
    (v_retry / "System" / "PaperForge" / "logs").mkdir(parents=True)
    (v_retry / "System" / "PaperForge" / "indexes").mkdir(parents=True)
    (v_retry / ".paperforge" / "indexes").mkdir(parents=True)
    (v_retry / "System" / "PaperForge" / "logs" / "reading-log.jsonl").write_text('{"id":"r1"}\n', encoding="utf-8")
    _seed_rich_paperforge_db(v_retry / "System" / "PaperForge" / "indexes" / "paperforge.db", paper_count=2)
    canonical_test_config(v_retry, system_dir="System", zotero_source_mode="bbt")

    real_move_file = sm_mod._move_file_safe
    boom = {"active": True}

    def _crash_on_db(src_file: Path, dst_file: Path, **kw: Any) -> None:
        if boom["active"] and src_file.name == "paperforge.db":
            raise RuntimeError("Simulated power loss mid-cutover")
        real_move_file(src_file, dst_file, **kw)

    monkeypatch.setattr(sm_mod, "_move_file_safe", _crash_on_db)
    res_crash = execute_vault_upgrade(v_retry, dry_run=False, fast_cutover=True)
    assert res_crash["errors"]
    journal = json.loads((v_retry / ".paperforge" / ".migration-journal.json").read_text(encoding="utf-8"))
    assert journal["state"] == "in_progress"
    assert not (v_retry / ".paperforge" / "indexes" / "indexes").exists()

    boom["active"] = False
    res_rec = execute_vault_upgrade(v_retry, dry_run=False, fast_cutover=True)
    assert res_rec["applied"] is True and res_rec["errors"] == []
    assert (v_retry / ".paperforge" / "indexes" / "paperforge.db").is_file()
    assert not (v_retry / "System").exists()
    heal_vault_progressive(v_retry)
    assert (read_vault_manifest(v_retry) or {}).get("heal_pending") is False

    # Branch B: mid-cutover crash -> 1-Click Rollback restores legacy dir -> subsequent upgrade succeeds
    v_rb = tmp_path / "crash_then_rollback"
    (v_rb / "System" / "PaperForge" / "logs").mkdir(parents=True)
    (v_rb / "System" / "PaperForge" / "indexes").mkdir(parents=True)
    (v_rb / ".paperforge" / "indexes").mkdir(parents=True)
    (v_rb / "System" / "PaperForge" / "logs" / "reading-log.jsonl").write_text('{"id":"rb1"}\n', encoding="utf-8")
    _seed_rich_paperforge_db(v_rb / "System" / "PaperForge" / "indexes" / "paperforge.db", paper_count=2)
    canonical_test_config(v_rb, system_dir="System", zotero_source_mode="bbt")

    boom["active"] = True
    res_crash_b = execute_vault_upgrade(v_rb, dry_run=False, fast_cutover=True)
    assert res_crash_b["errors"]
    boom["active"] = False

    rb = rollback_vault_upgrade(v_rb)
    assert rb["rolled_back"] is True
    assert (v_rb / "System" / "PaperForge" / "indexes" / "paperforge.db").is_file()
    assert load_config(v_rb).values["system_dir"].value == "System"

    res_reup = execute_vault_upgrade(v_rb, dry_run=False, fast_cutover=True)
    assert res_reup["applied"] is True and res_reup["errors"] == []
    assert (v_rb / ".paperforge" / "logs" / "reading-log.jsonl").is_file()


def test_journey_python_rust_provenance_parity_matrix(tmp_path: Path) -> None:
    """Journey 10: 8-variant dirty vault matrix checks exact parity between Python and Rust zero-Python provenance."""
    cases: list[tuple[str, Path, str, bool]] = []

    # 1. Foreign Obsidian vault with user's own System/MyTemplate.md
    v1 = tmp_path / "m1_foreign"
    (v1 / ".obsidian").mkdir(parents=True)
    (v1 / "System").mkdir(parents=True)
    (v1 / "System" / "MyTemplate.md").write_text("# Template\n", encoding="utf-8")
    cases.append(("foreign", v1, "fresh_or_foreign", False))

    # 2. Standard System/PaperForge legacy vault
    v2 = tmp_path / "m2_sys_legacy"
    (v2 / "System" / "PaperForge" / "indexes").mkdir(parents=True)
    _seed_rich_paperforge_db(v2 / "System" / "PaperForge" / "indexes" / "paperforge.db", paper_count=1)
    canonical_test_config(v2, system_dir="System", zotero_source_mode="bbt")
    cases.append(("sys_legacy", v2, "veteran_legacy", True))

    # 3. 99_System/PaperForge legacy vault
    v3 = tmp_path / "m3_99_sys"
    (v3 / "99_System" / "PaperForge" / "indexes").mkdir(parents=True)
    cases.append(("99_sys", v3, "veteran_legacy", True))

    # 4. Custom system_dir legacy vault
    v4 = tmp_path / "m4_custom_dir"
    (v4 / "00_Meta" / "PaperForge" / "indexes").mkdir(parents=True)
    canonical_test_config(v4, system_dir="00_Meta", zotero_source_mode="bbt")
    cases.append(("custom_dir", v4, "veteran_legacy", True))

    # 5. Clean upgraded vault
    v5 = tmp_path / "m5_clean_current"
    (v5 / "System" / "PaperForge" / "indexes").mkdir(parents=True)
    canonical_test_config(v5, system_dir="System", zotero_source_mode="bbt")
    assert execute_vault_upgrade(v5, dry_run=False, fast_cutover=True)["applied"] is True
    cases.append(("clean_current", v5, "standard_current", False))

    # 6. Upgraded vault with preserved user file in System/PaperForge
    v6 = tmp_path / "m6_current_with_user_file"
    (v6 / "System" / "PaperForge" / "indexes").mkdir(parents=True)
    (v6 / "System" / "PaperForge" / "user-keep.md").write_text("# Keep\n", encoding="utf-8")
    canonical_test_config(v6, system_dir="System", zotero_source_mode="bbt")
    assert execute_vault_upgrade(v6, dry_run=False, fast_cutover=True)["applied"] is True
    cases.append(("current_with_user_file", v6, "standard_current", False))

    # 7. v2 manifest present, BUT un-migrated System/PaperForge/indexes still exists -> must upgrade
    v7 = tmp_path / "m7_v2_plus_unmigrated_artifacts"
    (v7 / "System" / "PaperForge" / "indexes").mkdir(parents=True)
    _seed_rich_paperforge_db(v7 / "System" / "PaperForge" / "indexes" / "paperforge.db", paper_count=1)
    canonical_test_config(v7, system_dir="System", zotero_source_mode="bbt")
    assert execute_vault_upgrade(v7, dry_run=False, fast_cutover=True)["applied"] is True
    (v7 / "System" / "PaperForge" / "indexes").mkdir(parents=True)
    cases.append(("v2_with_legacy_indexes", v7, "veteran_legacy", True))

    # 8. Corrupt paperforge.json
    v8 = tmp_path / "m8_corrupt_cfg"
    v8.mkdir(parents=True)
    (v8 / "paperforge.json").write_text("{corrupt", encoding="utf-8")
    cases.append(("corrupt_cfg", v8, "veteran_legacy", True))

    py_results: dict[str, dict[str, Any]] = {}
    for label, vpath, exp_state, exp_needs in cases:
        prov = detect_vault_provenance(vpath)
        assert prov["state"] == exp_state, f"Python mismatch on {label}: {prov}"
        assert prov["needs_upgrade"] is exp_needs, f"Python needs_upgrade mismatch on {label}: {prov}"
        py_results[label] = prov

    daemon_bin = _find_native_daemon()
    if daemon_bin is not None:
        iso_home = tmp_path / "iso_home"
        iso_home.mkdir(parents=True)
        env = {
            "SYSTEMROOT": os.environ.get("SYSTEMROOT", r"C:\Windows"),
            "TEMP": str(tmp_path),
            "TMP": str(tmp_path),
            "HOME": str(iso_home),
            "USERPROFILE": str(iso_home),
            "PATH": "",
            "PAPERFORGE_PYTHON_EXE": str(iso_home / "missing_python.exe"),
        }
        proc = subprocess.Popen(
            [str(daemon_bin), "--stdio", "--idle-timeout", "30"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=env,
        )
        assert proc.stdin is not None and proc.stdout is not None
        try:
            for req_id, (label, vpath, _exp_s, _exp_n) in enumerate(cases, start=1):
                proc.stdin.write(
                    json.dumps({"id": req_id, "vault": str(vpath), "argv": ["upgrade", "--plan", "--json"]}) + "\n"
                )
                proc.stdin.flush()
                deadline = time.monotonic() + 15.0
                resp = None
                while time.monotonic() < deadline:
                    line = proc.stdout.readline()
                    if not line:
                        break
                    s = line.strip()
                    if s:
                        msg = json.loads(s)
                        if msg.get("id") == req_id:
                            resp = msg
                            break
                assert resp is not None and resp["exit_code"] == 0, f"Rust daemon failed on {label}: {resp}"
                rust_prov = json.loads(resp["stdout"])["data"]["provenance"]
                assert rust_prov["state"] == py_results[label]["state"], f"Parity state mismatch on {label}: {rust_prov}"
                assert rust_prov["needs_upgrade"] is py_results[label]["needs_upgrade"], (
                    f"Parity needs_upgrade mismatch on {label}: {rust_prov}"
                )
        finally:
            proc.terminate()
            proc.wait(timeout=5)


def test_journey_windows_deep_paths_and_cloud_conflict_copies(tmp_path: Path) -> None:
    """Journey 11: Deep nested folder path (~200 chars) + OneDrive/Syncthing conflict copies converge cleanly."""
    zdir = _create_zotero_fixture(tmp_path)
    deep_parent = tmp_path / ("Dept_Research_2026_" + "A" * 35) / ("Orthopedics_Spine_Lab_" + "B" * 35)
    vault = deep_parent / "Literature Vault"
    leg = vault / "System" / "PaperForge"
    (leg / "indexes").mkdir(parents=True)
    (leg / "logs").mkdir(parents=True)
    _seed_rich_paperforge_db(leg / "indexes" / "paperforge.db", paper_count=2)
    (leg / "indexes" / "paperforge (冲突副本).db").write_bytes(b"cloud-conflict-copy")
    (leg / "logs" / "reading-log.jsonl").write_text('{"id":"c1"}\n', encoding="utf-8")
    (leg / "logs" / "reading-log.sync-conflict-20260101.jsonl").write_text('{"id":"c2"}\n', encoding="utf-8")

    ws_dir = vault / "Resources" / "Literature" / "BoneRegen" / "ZOTKEY01 - Cartilage Hydrogel Scaffolds"
    ws_dir.mkdir(parents=True)
    note_p = ws_dir / "ZOTKEY01.md"
    note_p.write_text("---\n---\n\n# Deep Path Note\n", encoding="utf-8")
    canonical_test_config(vault, system_dir="System", zotero_source_mode="bbt")

    res = execute_vault_upgrade(
        vault,
        dry_run=False,
        fast_cutover=True,
        zotero_source_mode="sqlite",
        zotero_selected_collections='["COLTOP01"]',
        zotero_data_dir=str(zdir),
    )
    assert res["applied"] is True and res["errors"] == []
    assert not (vault / "System").exists()
    heal = heal_vault_progressive(vault)
    assert heal["reconcile_epoch"]["reconcile_epoch"] == CURRENT_RECONCILE_EPOCH
    sync_res = SyncService(vault).run(json_output=True)
    assert sync_res.ok is True
    assert "# Deep Path Note" in note_p.read_text(encoding="utf-8")


@pytest.mark.parametrize("seed", [101, 202, 303])
def test_stateful_random_user_journey_smoke(tmp_path: Path, seed: int) -> None:
    """PR smoke stateful fuzzer: 3 deterministic seeds x 10 chaotic user/OS steps."""
    run_stateful_migration_fuzz_session(tmp_path, seed=seed, steps=10)
