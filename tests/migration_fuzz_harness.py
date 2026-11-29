"""Zero-dependency stateful migration fuzzing harness (stdlib random only).

Drives chaotic interleaved sequences of user edits, OS junk, read-only attributes,
transient file locks, mid-cutover crashes, nested `.paperforge/indexes/indexes`,
upgrade, heal, sync, rollback, and trash/restore, verifying strict invariants after
every single operation.
"""

from __future__ import annotations

import contextlib
import json
import os
import random
import sqlite3
import stat
from pathlib import Path
from typing import Any

from paperforge.config import load_config
from paperforge.services.storage_migration import _ENGINE_SUBDIR_NAMES
from paperforge.services.sync_service import SyncService
from paperforge.services.upgrade_reconcile import CURRENT_RECONCILE_EPOCH
from paperforge.services.vault_engine import read_vault_manifest
from paperforge.services.vault_upgrade import (
    detect_vault_provenance,
    execute_vault_upgrade,
    heal_vault_progressive,
    rollback_vault_upgrade,
)
from paperforge.worker.trash import restore_trash, trash_remove
from tests.conftest import canonical_test_config


def create_zotero_fixture(base: Path) -> Path:
    """Create a minimal readable Zotero SQLite + attachment storage fixture."""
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


def seed_rich_paperforge_db(db_path: Path, *, paper_count: int = 2) -> None:
    """Create a schema-valid PaperForge SQLite DB with *paper_count* rows."""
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


def _find_active_db(vault: Path) -> Path:
    dot_db = vault / ".paperforge" / "indexes" / "paperforge.db"
    leg_db = vault / "System" / "PaperForge" / "indexes" / "paperforge.db"
    if dot_db.is_file():
        return dot_db
    return leg_db


def _assert_fuzz_invariants(
    vault: Path,
    *,
    seed: int,
    step_idx: int,
    trace: list[str],
    note_path: Path,
    ann_path: Path,
    expected_paragraphs: list[str],
    expected_annotations: list[str],
    expected_user_files: dict[Path, str],
    last_upgrade_clean: bool,
) -> None:
    ctx = f"[seed={seed} step={step_idx} trace={trace}]"
    note_txt = note_path.read_text(encoding="utf-8")
    for para in expected_paragraphs:
        assert para in note_txt, f"Lost user paragraph {para!r} {ctx}"

    ann_txt = ann_path.read_text(encoding="utf-8") if ann_path.is_file() else ""
    for line in expected_annotations:
        assert line in ann_txt, f"Lost user annotation {line!r} {ctx}"

    for ufile, ucontent in expected_user_files.items():
        assert ufile.is_file(), f"Lost sovereign user file {ufile} {ctx}"
        assert ufile.read_text(encoding="utf-8") == ucontent, f"Altered sovereign user file {ufile} {ctx}"

    dot_pf = vault / ".paperforge"
    for sub in _ENGINE_SUBDIR_NAMES:
        nested = dot_pf / sub / sub
        assert not nested.exists(), f"Forbidden self-nested directory {nested} {ctx}"

    if last_upgrade_clean:
        prov = detect_vault_provenance(vault)
        assert prov["state"] == "standard_current", f"Expected standard_current, got {prov} {ctx}"
        assert prov["needs_upgrade"] is False, f"Unexpected needs_upgrade=True {ctx}"

    active_db = _find_active_db(vault)
    assert active_db.is_file(), f"Active paperforge.db missing {ctx}"
    con = sqlite3.connect(str(active_db))
    try:
        qc = con.execute("PRAGMA quick_check").fetchone()
        assert qc and str(qc[0]).lower() == "ok", f"DB quick_check failed: {qc} {ctx}"
        cnt = con.execute("SELECT COUNT(*) FROM papers").fetchone()[0]
        assert int(cnt) >= 1, f"papers table unexpectedly empty ({cnt}) {ctx}"
    finally:
        con.close()


def run_stateful_migration_fuzz_session(
    tmp_root: Path,
    *,
    seed: int,
    steps: int = 12,
) -> dict[str, Any]:
    """Run one deterministic chaotic sequence of user/env operations and check invariants after each step."""
    import paperforge.services.storage_migration as sm_mod

    rng = random.Random(seed)
    session_dir = tmp_root / f"fuzz_seed_{seed}"
    session_dir.mkdir(parents=True, exist_ok=True)
    zdir = create_zotero_fixture(session_dir)
    vault = session_dir / f"Vault Fuzz {seed}"
    legacy_pf = vault / "System" / "PaperForge"
    (legacy_pf / "indexes").mkdir(parents=True)
    (legacy_pf / "exports").mkdir(parents=True)
    (legacy_pf / "logs").mkdir(parents=True)
    seed_rich_paperforge_db(legacy_pf / "indexes" / "paperforge.db", paper_count=2)
    (legacy_pf / "exports" / "BoneRegen.json").write_text('{"items": []}', encoding="utf-8")
    (legacy_pf / "logs" / "reading-log.jsonl").write_text('{"id": "init"}\n', encoding="utf-8")

    ws_dir = vault / "Resources" / "Literature" / "BoneRegen" / "ZOTKEY01 - Cartilage Hydrogel Scaffolds"
    ws_dir.mkdir(parents=True, exist_ok=True)
    note_path = ws_dir / "ZOTKEY01.md"
    init_para = f"Initial seed content {seed}"
    note_path.write_text(f"---\n---\n\n# Note\n\n{init_para}\n", encoding="utf-8")
    ann_path = ws_dir / "annotations.jsonl"
    init_ann = json.dumps({"id": f"ann_init_{seed}", "comment": "initial"})
    ann_path.write_text(init_ann + "\n", encoding="utf-8")

    canonical_test_config(vault, system_dir="System", zotero_source_mode="bbt")

    expected_paragraphs: list[str] = [init_para]
    expected_annotations: list[str] = [init_ann]
    expected_user_files: dict[Path, str] = {}
    trace: list[str] = []
    upgraded_clean = False
    has_ever_upgraded = False

    actions = (
        "user_edit_note",
        "user_add_annotation",
        "user_drop_sovereign_file",
        "inject_os_or_cloud_junk",
        "flip_readonly_bit",
        "click_upgrade_apply",
        "click_upgrade_with_transient_lock",
        "inject_nested_indexes_and_retry",
        "click_heal",
        "click_sync",
        "click_rollback",
        "trash_and_restore_temp_item",
    )

    try:
        for step_idx in range(steps):
            # Force at least two upgrades and varied transitions in a short session
            if step_idx == 1 and not has_ever_upgraded:
                op = "click_upgrade_apply"
            else:
                op = rng.choice(actions)
            trace.append(op)

            if op == "user_edit_note":
                para = f"Fuzz edit s{seed}_t{step_idx}_{rng.randint(100, 999)}"
                note_path.write_text(
                    note_path.read_text(encoding="utf-8") + f"\n## {para}\n",
                    encoding="utf-8",
                )
                expected_paragraphs.append(para)

            elif op == "user_add_annotation":
                ann_obj = {"id": f"ann_{seed}_{step_idx}", "comment": f"fuzz_{step_idx}"}
                ann_line = json.dumps(ann_obj)
                with open(ann_path, "a", encoding="utf-8") as fh:
                    fh.write(ann_line + "\n")
                expected_annotations.append(ann_line)

            elif op == "user_drop_sovereign_file":
                legacy_pf.mkdir(parents=True, exist_ok=True)
                uf = legacy_pf / f"user_note_{step_idx}.md"
                ucontent = f"# Sovereign {seed} step {step_idx}\n"
                uf.write_text(ucontent, encoding="utf-8")
                expected_user_files[uf] = ucontent

            elif op == "inject_os_or_cloud_junk":
                target_root = vault / ".paperforge" if upgraded_clean else legacy_pf
                (target_root / "indexes").mkdir(parents=True, exist_ok=True)
                (target_root / ".DS_Store").write_text("junk", encoding="utf-8")
                (target_root / "indexes" / ".daemon-state.json").write_text('{"pid": 999}', encoding="utf-8")
                (target_root / "indexes" / "paperforge.db-wal").write_bytes(b"")

            elif op == "flip_readonly_bit":
                for sub_rel in (".paperforge/exports/BoneRegen.json", "System/PaperForge/exports/BoneRegen.json"):
                    fp = vault / sub_rel
                    if fp.is_file():
                        with contextlib.suppress(OSError):
                            os.chmod(str(fp), stat.S_IREAD)

            elif op == "click_upgrade_apply":
                res = execute_vault_upgrade(
                    vault,
                    dry_run=False,
                    fast_cutover=True,
                    zotero_source_mode="sqlite",
                    zotero_selected_collections='["COLTOP01"]',
                    zotero_data_dir=str(zdir),
                )
                assert res["applied"] is True, f"upgrade failed: {res} [seed={seed} step={step_idx} trace={trace}]"
                assert res["errors"] == [], f"upgrade errors: {res['errors']} [seed={seed} step={step_idx}]"
                upgraded_clean = True
                has_ever_upgraded = True

            elif op == "click_upgrade_with_transient_lock":
                if not (legacy_pf / "indexes" / "paperforge.db").is_file():
                    (legacy_pf / "cache").mkdir(parents=True, exist_ok=True)
                    (vault / ".paperforge" / "cache").mkdir(parents=True, exist_ok=True)
                    (legacy_pf / "cache" / "locked.json").write_text("{}", encoding="utf-8")
                    target_name = "locked.json"
                else:
                    (vault / ".paperforge" / "indexes").mkdir(parents=True, exist_ok=True)
                    target_name = "paperforge.db"
                real_move = sm_mod._move_file_safe

                def _inject_lock(src_file: Path, dst_file: Path, **kw: Any) -> None:
                    if src_file.name == target_name:
                        raise PermissionError(13, f"Simulated fuzz lock on {target_name}", str(src_file))
                    real_move(src_file, dst_file, **kw)

                sm_mod._move_file_safe = _inject_lock
                try:
                    execute_vault_upgrade(
                        vault,
                        dry_run=False,
                        fast_cutover=True,
                        zotero_source_mode="sqlite",
                        zotero_selected_collections='["COLTOP01"]',
                        zotero_data_dir=str(zdir),
                    )
                finally:
                    sm_mod._move_file_safe = real_move
                upgraded_clean = False
                # Immediate user retry should now recover cleanly
                res_retry = execute_vault_upgrade(
                    vault,
                    dry_run=False,
                    fast_cutover=True,
                    zotero_source_mode="sqlite",
                    zotero_selected_collections='["COLTOP01"]',
                    zotero_data_dir=str(zdir),
                )
                assert res_retry["applied"] is True and res_retry["errors"] == [], (
                    f"retry after lock failed: {res_retry} [seed={seed} step={step_idx}]"
                )
                upgraded_clean = True
                has_ever_upgraded = True

            elif op == "inject_nested_indexes_and_retry":
                nested = vault / ".paperforge" / "indexes" / "indexes"
                nested.mkdir(parents=True, exist_ok=True)
                (nested / f"stale_{step_idx}.json").write_text('{"from":"nested"}', encoding="utf-8")
                (vault / ".paperforge" / ".migration-journal.json").write_text('{"state":"in_progress"}', encoding="utf-8")
                upgraded_clean = False
                res_heal_nest = execute_vault_upgrade(
                    vault,
                    dry_run=False,
                    fast_cutover=True,
                    zotero_source_mode="sqlite",
                    zotero_selected_collections='["COLTOP01"]',
                    zotero_data_dir=str(zdir),
                )
                assert res_heal_nest["applied"] is True and res_heal_nest["errors"] == []
                assert (vault / ".paperforge" / "indexes" / f"stale_{step_idx}.json").is_file()
                upgraded_clean = True
                has_ever_upgraded = True

            elif op == "click_heal":
                if (vault / ".paperforge" / "indexes").is_dir():
                    hres = heal_vault_progressive(vault)
                    assert hres["reconcile_epoch"]["reconcile_epoch"] == CURRENT_RECONCILE_EPOCH
                    assert (read_vault_manifest(vault) or {}).get("heal_pending") is False

            elif op == "click_sync":
                sres = SyncService(vault).run(json_output=True)
                heal_pending = (read_vault_manifest(vault) or {}).get("heal_pending")
                if upgraded_clean and heal_pending is False:
                    assert sres.ok is True, f"Post-upgrade sync failed: {sres} [seed={seed} step={step_idx}]"
                elif upgraded_clean and heal_pending is True:
                    assert sres.ok is False and sres.error is not None and sres.error.code.value == "vault.healing_in_progress", (
                        f"Expected vault.healing_in_progress before heal, got {sres} [seed={seed} step={step_idx}]"
                    )
                # Otherwise on un-upgraded vault sync may cleanly reject with upgrade_required without data loss

            elif op == "click_rollback":
                rb = rollback_vault_upgrade(vault)
                if rb.get("rolled_back"):
                    upgraded_clean = False
                    assert load_config(vault).values["system_dir"].value == "System"

            elif op == "trash_and_restore_temp_item":
                tmp_item = ws_dir / f"temp_junk_{step_idx}.txt"
                tmp_item.write_text(f"restore-me-{step_idx}", encoding="utf-8")
                rec = trash_remove(tmp_item, vault=vault, allowed_root=vault, operation="fuzz.test")
                assert rec is not None and not tmp_item.exists()
                restored_p = restore_trash(vault, rec["trash_id"])
                assert restored_p == tmp_item and tmp_item.read_text(encoding="utf-8") == f"restore-me-{step_idx}"

            _assert_fuzz_invariants(
                vault,
                seed=seed,
                step_idx=step_idx,
                trace=trace,
                note_path=note_path,
                ann_path=ann_path,
                expected_paragraphs=expected_paragraphs,
                expected_annotations=expected_annotations,
                expected_user_files=expected_user_files,
                last_upgrade_clean=upgraded_clean,
            )

        # Final convergence check: upgrade + heal + sync must converge even after chaotic sequence
        res_fin = execute_vault_upgrade(
            vault,
            dry_run=False,
            fast_cutover=True,
            zotero_source_mode="sqlite",
            zotero_selected_collections='["COLTOP01"]',
            zotero_data_dir=str(zdir),
        )
        assert res_fin["applied"] is True and res_fin["errors"] == []
        heal_vault_progressive(vault)
        sync_fin = SyncService(vault).run(json_output=True)
        assert sync_fin.ok is True
        _assert_fuzz_invariants(
            vault,
            seed=seed,
            step_idx=steps,
            trace=trace + ["final_converge"],
            note_path=note_path,
            ann_path=ann_path,
            expected_paragraphs=expected_paragraphs,
            expected_annotations=expected_annotations,
            expected_user_files=expected_user_files,
            last_upgrade_clean=True,
        )
        return {"seed": seed, "steps": steps, "trace": trace}
    finally:
        for p in session_dir.rglob("*"):
            with contextlib.suppress(OSError):
                os.chmod(str(p), stat.S_IWRITE | stat.S_IREAD)
