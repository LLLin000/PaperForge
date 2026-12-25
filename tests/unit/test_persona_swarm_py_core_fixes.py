"""Regression tests for the 7-Day Real-Researcher Persona Swarm Python Core fixes.

Covers:
  1. PF-P0-01: Sync-then-Search Black Hole (`sync` -> SQLite `papers`/`paper_fts`,
     and `get_base_table_snapshot` fallback when `papers` table is empty).
  2. PF-P0-02: Python vs Rust sync parity (full hierarchical `collection_path`,
     top-level `domain`, canonical `<KEY>.md` + duplicate `<KEY> - *.md` cleanup
     in `sync`, `repair`, and `prune`).
  3. PF-P0-03: EasyScholar domain `.cc`, `parse_extra_journal_metric` JCR/CAS
     regexes, `easyscholar` precedence over stale `extra`, `ssci` & `: ABBR`
     title-strip fallback, sync enrichment hook, and frontmatter/DB persistence.
  4. PF-P1-10: `config init` v2 `.paperforge` layout + `vault-manifest.json`;
     skip `heal_pending=True` when `progressive_heal_count == 0`.
  5. PF-P1-11: `config validate` exits `rc=1` on missing/corrupt JSON; human-readable
     `config list`/`get` output.
  6. PF-P1-12: `probe ocr` passes loaded config to `ocr_doctor` and demotes readiness
     when provider auth/reachability fails (never fake-ready on 401).
  7. PF-P1-13 & CN-09: Corrupt `paperforge.db` quarantine+rebuild in `lineage.py` &
     `refresh_papers`; explicit corrupt `vault-manifest.json` & `ocr-queue.json` detection.
  8. PF-P1-14 & ON-11: External PDFs never wrapped in `[[...]]`, `paper_state.py` strips
     `[[...]]` for `exists_on_disk`, numeric YAML `impact_factor`, quoted/sanitized numeric
     tags, and no duplicate `abstract:` in YAML frontmatter.
  9. PF-P1-15 & PF-P1-16: `reading-log --write` & `annotations promote` mirror to SQLite
     `reading_log`; `paperforge search` recalls `paper_memory_cards`, `paper_annotations`,
     and `reading_log`, and keeps underscore tokens intact.
 10. PF-P1-17: OCR Stage V3 Page-1 body-prose rescue guard (`XIBL7H2B` `p1_b8`) and
     health gate (`audit_dropped_body_blocks` + `_sync_health_report`).
 11. PF-P1-18 & PF-P1-20b: Default `embed build` is incremental (`resume=True` unless
     `--force`); `retrieve` reports `vector_state="empty"` instead of `"ready. Rebuild required."`.
 12. PF-P1-19 & P2/P3 polish: `ocr-queue.json` drops settled keys, `!has_pdf` excluded
     from `ocr.run` intents, `status.py` distinct `- records:` label & accurate `pdf=`
     count, `ocr rebuild --json` single JSON envelope, `.paperforge/logs/` creation &
     `runtime-health`, `doctor` valid setup hint, and `easyscholar` in `auth status --json`.
"""

from __future__ import annotations

import argparse
import io
import json
import sqlite3
from pathlib import Path

import pytest
import yaml

from tests.conftest import canonical_test_config


def _create_nested_zotero_db(tmp_path: Path) -> tuple[Path, Path]:
    """Create a read-only mock Zotero directory with 3-level nested collection and 2 items (1 PDF, 1 URL-only)."""
    zdir = tmp_path / "zotero_mock"
    att_dir = zdir / "storage" / "ATT00001"
    att_dir.mkdir(parents=True)
    pdf_file = att_dir / "scaffold.pdf"
    pdf_file.write_bytes(b"%PDF-1.4\nmock pdf content\n%%EOF\n")

    conn = sqlite3.connect(str(zdir / "zotero.sqlite"))
    conn.executescript(
        """
        CREATE TABLE itemTypes (itemTypeID INTEGER PRIMARY KEY, typeName TEXT);
        CREATE TABLE items (
            itemID INTEGER PRIMARY KEY, itemTypeID INTEGER, key TEXT, libraryID INTEGER DEFAULT 1,
            dateAdded TEXT, dateModified TEXT
        );
        CREATE TABLE deletedItems (itemID INTEGER PRIMARY KEY);
        CREATE TABLE fields (fieldID INTEGER PRIMARY KEY, fieldName TEXT);
        CREATE TABLE itemDataValues (valueID INTEGER PRIMARY KEY, value TEXT);
        CREATE TABLE itemData (itemID INTEGER, fieldID INTEGER, valueID INTEGER);
        CREATE TABLE creators (creatorID INTEGER PRIMARY KEY, firstName TEXT, lastName TEXT, fieldMode INTEGER DEFAULT 0);
        CREATE TABLE creatorTypes (creatorTypeID INTEGER PRIMARY KEY, creatorType TEXT);
        CREATE TABLE itemCreators (itemID INTEGER, creatorID INTEGER, creatorTypeID INTEGER, orderIndex INTEGER);
        CREATE TABLE itemAttachments (
            itemID INTEGER PRIMARY KEY, parentItemID INTEGER, linkMode INTEGER,
            contentType TEXT, path TEXT
        );
        CREATE TABLE collections (
            collectionID INTEGER PRIMARY KEY, collectionName TEXT,
            parentCollectionID INTEGER, key TEXT, libraryID INTEGER DEFAULT 1
        );
        CREATE TABLE deletedCollections (collectionID INTEGER PRIMARY KEY);
        CREATE TABLE collectionItems (collectionID INTEGER, itemID INTEGER);

        INSERT INTO itemTypes VALUES (1, 'journalArticle'), (2, 'attachment');
        INSERT INTO creatorTypes VALUES (1, 'author');
        INSERT INTO creators VALUES (1, 'Bin', 'Luo', 0), (2, 'Jane', 'Doe', 0);

        INSERT INTO items VALUES
            (10, 1, 'XIBL7H2B', 1, '2025-01-01', '2025-01-01'),
            (11, 2, 'ATT00001', 1, '2025-01-01', '2025-01-01'),
            (20, 1, 'ML2BJ8HS', 1, '2025-01-01', '2025-01-01');

        INSERT INTO itemCreators VALUES (10, 1, 1, 0), (20, 2, 1, 0);
        INSERT INTO itemAttachments VALUES (11, 10, 0, 'application/pdf', 'storage:scaffold.pdf');

        INSERT INTO fields VALUES
            (1, 'title'), (2, 'abstractNote'), (3, 'publicationTitle'),
            (4, 'date'), (5, 'DOI'), (6, 'extra'), (7, 'ISSN');

        INSERT INTO itemDataValues VALUES
            (1, 'Triboelectric Scaffold for Cartilage Regeneration'),
            (2, 'Electrotherapy promotes hyaline cartilage healing in vivo.'),
            (3, 'Advanced Materials'),
            (4, '2024'),
            (5, '10.1002/adma.202401009'),
            (6, '影响因子: 26.8\nJCR分区: Q1\n中科院分区升级版: 材料科学1区'),
            (7, '0935-9648'),
            (8, 'URL Only Cartilage Paper'),
            (9, 'Bioactive Materials');

        INSERT INTO itemData VALUES
            (10, 1, 1), (10, 2, 2), (10, 3, 3), (10, 4, 4), (10, 5, 5), (10, 6, 6), (10, 7, 7),
            (20, 1, 8), (20, 3, 9), (20, 4, 4);

        INSERT INTO collections VALUES
            (100, '骨科', NULL, 'COL_ORTHO', 1),
            (101, '电刺激软骨修复综述', 100, 'COL_ESTIM', 1),
            (102, '1', 101, 'RNXWR5WV', 1);

        INSERT INTO collectionItems VALUES (102, 10), (102, 20);
        """
    )
    conn.commit()
    conn.close()
    return zdir, pdf_file


# ---------------------------------------------------------------------------
# 1, 2, 8: PF-P0-01 + PF-P0-02 + PF-P1-14 + ON-11 + PF-P1-19 (end-to-end sync)
# ---------------------------------------------------------------------------

def test_sync_end_to_end_sqlite_projection_hierarchy_frontmatter_and_dups(tmp_path: Path) -> None:
    """PF-P0-01, PF-P0-02, PF-P1-14, ON-11, PF-P1-19: full isolated sandbox sync."""
    from paperforge.config import bootstrap_config, set_config
    from paperforge.memory.db import get_connection, get_memory_db_path
    from paperforge.memory.fts import search_papers
    from paperforge.services.memory_card_service import get_base_table_snapshot
    from paperforge.services.sync_service import SyncService
    from paperforge.worker.prune import prune_orphan_papers
    from paperforge.worker.repair import run_repair

    zdir, pdf_file = _create_nested_zotero_db(tmp_path)
    vault = tmp_path / "vault"
    vault.mkdir()

    # PF-P1-10: blank vault `config init` creates .paperforge + vault-manifest.json
    mut = bootstrap_config(vault)
    assert mut.changed is True
    assert mut.snapshot.values["system_dir"].value == ".paperforge"
    assert (vault / ".paperforge" / "vault-manifest.json").is_file()

    set_config(vault, "zotero_data_dir", str(zdir))
    set_config(vault, "zotero_source_mode", "sqlite")
    set_config(vault, "domain_mode", "per_collection")
    set_config(vault, "zotero_selected_collections", '["RNXWR5WV"]')
    set_config(vault, "journal_metrics_mode", "local_only")

    svc = SyncService(vault)
    res = svc.run(json_output=True)
    assert res.ok is True, f"Fresh vault sync failed: {res.error}"

    # PF-P1-19 / CN-10: .paperforge/logs/ initialized by sync
    assert (vault / ".paperforge" / "logs").is_dir()

    # PF-P0-01: paperforge.db populated immediately after sync -> search & base-snapshot work!
    db_path = get_memory_db_path(vault)
    assert db_path.is_file()
    conn = get_connection(db_path)
    try:
        assert conn.execute("SELECT COUNT(*) FROM papers").fetchone()[0] == 2
        hits = search_papers(conn, "cartilage")
        assert len(hits) == 2
        # PF-P1-14: paper_assets.exists_on_disk == 1 for real external PDF
        asset_row = conn.execute(
            "SELECT path, exists_on_disk FROM paper_assets WHERE paper_id='XIBL7H2B' AND asset_type='pdf'"
        ).fetchone()
        assert asset_row is not None
        assert not str(asset_row["path"]).startswith("[[")
        assert int(asset_row["exists_on_disk"]) == 1
        # PF-P0-03: journal_partition & impact_factor_source persisted into SQLite papers
        p_row = conn.execute(
            "SELECT domain, collection_path, impact_factor, impact_factor_source, journal_partition "
            "FROM papers WHERE zotero_key='XIBL7H2B'"
        ).fetchone()
        assert p_row["domain"] == "骨科"
        assert "骨科/电刺激软骨修复综述/1" in str(p_row["collection_path"])
        assert float(p_row["impact_factor"]) == pytest.approx(26.8)
        assert p_row["impact_factor_source"] == "extra"
        assert "Q1" in str(p_row["journal_partition"])
        assert "材料科学1区" in str(p_row["journal_partition"])
    finally:
        conn.close()

    snap = get_base_table_snapshot(vault)
    assert set(snap["rows"].keys()) == {"XIBL7H2B", "ML2BJ8HS"}

    # PF-P0-02 + PF-P1-14 + ON-11: canonical note path & frontmatter hygiene
    ws_dir = next((vault / "Resources" / "Literature" / "骨科").glob("XIBL7H2B - *"))
    canonical_note = ws_dir / "XIBL7H2B.md"
    assert canonical_note.is_file()
    note_text = canonical_note.read_text(encoding="utf-8")
    fm_block = note_text.split("---", 2)[1]
    fm = yaml.safe_load(fm_block)
    assert fm["collection_path"] == ["骨科/电刺激软骨修复综述/1"]
    assert isinstance(fm["impact_factor"], (int, float))
    assert fm["impact_factor"] == pytest.approx(26.8)
    assert "Q1" in fm["journal_partition"]
    assert fm["impact_factor_source"] == "extra"
    assert not str(fm["pdf_path"]).startswith("[[")
    assert Path(fm["pdf_path"]).resolve() == pdf_file.resolve()
    # ON-11: abstract omitted from YAML frontmatter, kept in body
    assert "abstract" not in fm
    assert "## 摘要" in note_text
    assert "Electrotherapy promotes hyaline cartilage healing" in note_text

    # PF-P0-02: plant duplicate `<KEY> - <Title>.md` -> repair & prune detect and clean it
    dup_note = ws_dir / f"{ws_dir.name}.md"
    dup_note.write_text("---\nzotero_key: XIBL7H2B\n---\n# Duplicate\n", encoding="utf-8")
    paths = svc.resolve_paths()
    rep_dry = run_repair(vault, paths, fix=False)
    assert len(rep_dry["duplicate_notes"]) == 1
    prn_dry = prune_orphan_papers(vault, fresh_keys={"XIBL7H2B", "ML2BJ8HS"}, dry_run=True, source_ok=True)
    assert len(prn_dry.get("duplicate_notes", [])) == 1
    rep_fix = run_repair(vault, paths, fix=True)
    assert rep_fix["fixed"] >= 1
    assert not dup_note.exists()
    assert canonical_note.is_file()

    # PF-P1-19: reconcile excludes !has_pdf item (`ML2BJ8HS`) from `ocr.run` intents
    from paperforge.lineage import probe_lineage
    from paperforge.reconcile import reconcile as run_reconcile

    lin = probe_lineage(vault)
    assert lin["papers"]["ML2BJ8HS"]["details"]["ocr"] == "no_pdf"
    rec = run_reconcile(vault)
    assert rec.ok is True
    ocr_run_keys = [
        k
        for action in (rec.next_actions or [])
        if action.get("action_id") == "ocr.run"
        for k in ((action.get("scope") or {}).get("keys") or [])
    ]
    assert "ML2BJ8HS" not in ocr_run_keys
    assert "XIBL7H2B" in ocr_run_keys


# ---------------------------------------------------------------------------
# 3: PF-P0-03 EasyScholar domain, regex, precedence, ssci & : ABBR fallback
# ---------------------------------------------------------------------------

def test_easyscholar_cc_domain_precedence_ssci_and_colon_strip(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from paperforge import journal_metrics as jm

    vault = tmp_path / "vault"
    vault.mkdir()
    canonical_test_config(vault, system_dir=".paperforge", journal_metrics_mode="easyscholar")
    jm._INMEM_CACHE.clear()
    jm._INMEM_MISS_OFFLINE.clear()
    jm._INMEM_MISS_NETWORK.clear()

    # Regex handles JCR分区: and 中科院分区升级版:
    parsed = jm.parse_extra_journal_metric(
        "影响因子: 20.3\nJCR分区: Q1\n中科院分区升级版: 医学1区\n"
    )
    assert parsed["impact_factor"] == "20.3"
    assert parsed["journal_partition"] == "Q1 · 医学1区"

    called_urls: list[str] = []

    class _FakeResp(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    def _fake_urlopen(req, timeout=3.5):
        url = req.full_url if hasattr(req, "full_url") else str(req)
        called_urls.append(url)
        assert "www.easyscholar.cc" in url
        assert "www.easyscholar.cn" not in url
        if "JIDR" in url:
            return _FakeResp(json.dumps({"code": 200, "data": {"officialRank": {"all": {}}}}).encode("utf-8"))
        if "Journal+of+intellectual+disability+research" in url:
            return _FakeResp(
                json.dumps(
                    {
                        "code": 200,
                        "data": {"officialRank": {"all": {"sciif": "2.4", "ssci": "Q1", "sciUp": "医学2区"}}},
                    }
                ).encode("utf-8")
            )
        return _FakeResp(
            json.dumps(
                {
                    "code": 200,
                    "data": {"officialRank": {"all": {"sciif": "23.6", "sci": "Q1", "sciUp": "医学1区"}}},
                }
            ).encode("utf-8")
        )

    monkeypatch.setattr("paperforge.credentials.resolve", lambda key: "test-es-key")
    monkeypatch.setattr("urllib.request.urlopen", _fake_urlopen)

    # Fresh EasyScholar overrides stale Zotero extra (20.3 -> 23.6) in mode="easyscholar"
    res = jm.lookup_journal_metric(
        "Bioactive Materials",
        "影响因子: 20.3\nJCR分区: Q1\n中科院分区升级版: 医学1区",
        vault,
        allow_network=True,
    )
    assert res["impact_factor"] == "23.6"
    assert res["impact_factor_source"] == "jcr"
    assert "Q1" in res["journal_partition"]

    # PubMed ": ABBR" strip + ssci quartile fallback
    jidr = jm.lookup_journal_metric(
        "Journal of intellectual disability research: JIDR",
        "",
        vault,
        allow_network=True,
    )
    assert jidr["impact_factor"] == "2.4"
    assert "Q1" in jidr["journal_partition"]
    assert any("easyscholar.cc" in u for u in called_urls)


# ---------------------------------------------------------------------------
# 4, 5: PF-P1-10 + PF-P1-11 Config validate / list / get + heal_pending
# ---------------------------------------------------------------------------

def test_config_validate_exits_nonzero_on_missing_and_corrupt_and_human_output(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    from paperforge.commands import config as cfg_cmd
    from paperforge.config import bootstrap_config

    vault = tmp_path / "blank_vault"
    vault.mkdir()

    # Missing paperforge.json -> rc=1
    rc_missing = cfg_cmd.run(argparse.Namespace(vault_path=vault, config_verb="validate", json=False))
    assert rc_missing == 1
    capsys.readouterr()
    rc_missing_json = cfg_cmd.run(argparse.Namespace(vault_path=vault, config_verb="validate", json=True))
    assert rc_missing_json == 1
    out_j = json.loads(capsys.readouterr().out)
    assert out_j["ok"] is False
    assert out_j["data"]["state"] == "missing"

    # Corrupt paperforge.json -> rc=1
    (vault / "paperforge.json").write_text("{broken json", encoding="utf-8")
    rc_corrupt = cfg_cmd.run(argparse.Namespace(vault_path=vault, config_verb="validate", json=False))
    assert rc_corrupt == 1

    # Valid init -> rc=0, human-readable list/get
    (vault / "paperforge.json").unlink()
    bootstrap_config(vault)
    capsys.readouterr()
    rc_ok = cfg_cmd.run(argparse.Namespace(vault_path=vault, config_verb="validate", json=False))
    assert rc_ok == 0
    assert "ok" in capsys.readouterr().out

    rc_list = cfg_cmd.run(argparse.Namespace(vault_path=vault, config_verb="list", json=False))
    assert rc_list == 0
    list_out = capsys.readouterr().out
    assert "system_dir = .paperforge" in list_out

    rc_get = cfg_cmd.run(argparse.Namespace(vault_path=vault, config_verb="get", key="system_dir", json=False))
    assert rc_get == 0
    assert "system_dir = .paperforge" in capsys.readouterr().out


# ---------------------------------------------------------------------------
# 6: PF-P1-12 probe ocr passes config and demotes on 401/unreachable
# ---------------------------------------------------------------------------

def test_probe_ocr_passes_custom_config_and_demotes_on_401(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from paperforge.probes.ocr import probe_ocr

    vault = tmp_path / "vault"
    vault.mkdir()
    canonical_test_config(
        vault,
        system_dir=".paperforge",
        paddleocr_job_url="http://127.0.0.1:59999/v2/ocr/jobs",
    )

    seen_configs: list[dict | None] = []

    def _fake_doctor(config=None, live=False, cache_path=None):
        seen_configs.append(config)
        return {"level": 2, "passed": False, "error": "HTTP 401 Unauthorized"}

    class _PendingRow:
        status = "pending"
        health = "green"
        display_action = "none"

    monkeypatch.setattr("paperforge.ocr_diagnostics.ocr_doctor", _fake_doctor)
    monkeypatch.setattr("paperforge.worker.ocr_maintenance.collect_maintenance_rows", lambda v, **kw: [_PendingRow()])

    env = probe_ocr(vault)
    assert seen_configs and seen_configs[0] is not None
    assert seen_configs[0].get("paddleocr_job_url") == "http://127.0.0.1:59999/v2/ocr/jobs"
    assert env["capability_state"] == "limited"
    assert env["severity"] == "warning"
    assert env["user_state"] == "action_required"


# ---------------------------------------------------------------------------
# 7: PF-P1-13 & CN-09 Corrupt DB self-heal + corrupt manifest/queue detection
# ---------------------------------------------------------------------------

def test_corrupt_db_self_heals_and_corrupt_manifest_and_queue_detected(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    from paperforge.commands import ocr as ocr_cmd
    from paperforge.lineage import probe_lineage
    from paperforge.memory.db import get_memory_db_path
    from paperforge.services.sync_service import SyncService
    from paperforge.services.vault_upgrade import detect_vault_provenance
    from paperforge.worker.asset_index import atomic_write_index, build_envelope

    vault = tmp_path / "vault"
    vault.mkdir()
    canonical_test_config(vault, system_dir=".paperforge")

    # Seed valid formal-library.json + corrupt paperforge.db
    idx_path = vault / ".paperforge" / "indexes" / "formal-library.json"
    idx_path.parent.mkdir(parents=True, exist_ok=True)
    atomic_write_index(
        idx_path,
        build_envelope([{"zotero_key": "KCORR001", "title": "Self Heal Paper", "has_pdf": False}], "hash1"),
    )
    db_path = get_memory_db_path(vault)
    db_path.write_bytes(b"THIS IS NOT A SQLITE DATABASE AT ALL" * 50)

    # PF-P1-13: probe_lineage must NOT crash with sqlite3.DatabaseError; it quarantines & rebuilds!
    lin = probe_lineage(vault)
    assert "KCORR001" in lin.get("papers", {})

    # CN-09a: Corrupt vault-manifest.json is explicitly flagged (never misclassified as veteran_legacy)
    (vault / ".paperforge" / "vault-manifest.json").write_text("{truncated", encoding="utf-8")
    prov = detect_vault_provenance(vault)
    assert prov["state"] == "manifest_corrupt"
    assert prov.get("manifest_corrupt") is True
    res = SyncService(vault).run(json_output=True)
    assert res.ok is False
    assert "corrupt" in (res.error.message if res.error else "").lower()

    # CN-09b: Corrupt ocr-queue.json is flagged by `ocr status` (never falsely prints "complete")
    q_path = vault / ".paperforge" / "ocr" / "ocr-queue.json"
    q_path.parent.mkdir(parents=True, exist_ok=True)
    q_path.write_text("[{broken", encoding="utf-8")
    rc = ocr_cmd._run_ocr_status(vault, json_output=True)
    assert rc == 1
    out = json.loads(capsys.readouterr().out)
    assert out["status"] == "corrupt_queue"


# ---------------------------------------------------------------------------
# 9: PF-P1-15 & PF-P1-16 reading_log SQLite mirror + searchable Memory/Annotations
# ---------------------------------------------------------------------------

def test_reading_log_mirrors_to_sqlite_and_memory_annotations_searchable(tmp_path: Path) -> None:
    from paperforge.memory.db import get_connection, get_memory_db_path
    from paperforge.memory.fts import search_papers
    from paperforge.memory.permanent import append_reading_note
    from paperforge.memory.refresh import refresh_papers

    vault = tmp_path / "vault"
    vault.mkdir()
    canonical_test_config(vault, system_dir=".paperforge")

    refresh_papers(
        vault,
        [
            {
                "zotero_key": "EQAZ2EL5",
                "title": "PEMF Cartilage Study",
                "abstract": "Pulsed electromagnetic fields aid repair.",
                "domain": "骨科",
                "year": "2024",
                "has_pdf": False,
            },
            {
                "zotero_key": "OTHER001",
                "title": "Unrelated PEMF Bone Study",
                "abstract": "General PEMF discussion.",
                "domain": "骨科",
                "year": "2023",
                "has_pdf": False,
            },
        ],
    )

    # PF-P1-15: append_reading_note writes both JSONL and SQLite `reading_log`
    wr = append_reading_note(
        vault,
        paper_id="EQAZ2EL5",
        section="Results",
        excerpt="UniqueReadingLogToken9911 confirmed in hydrogel group.",
        usage="evidence",
        note="Key quantitative anchor",
    )
    assert wr["ok"] is True

    db_path = get_memory_db_path(vault)
    conn = get_connection(db_path, read_only=False)
    try:
        rl_cnt = conn.execute("SELECT COUNT(*) FROM reading_log WHERE paper_id='EQAZ2EL5'").fetchone()[0]
        assert rl_cnt == 1

        # Seed a Memory Card and Annotation with unique tokens (including underscore token)
        conn.execute(
            "INSERT INTO paper_memory_cards (zotero_key, facet, content, updated_at) VALUES (?, ?, ?, ?)",
            ("EQAZ2EL5", "overview", "ZirconiumQuasar7749 and QA_UNIQUE_PEMF_15HZ_TOKEN_OVERVIEW", "2026-12-25T00:00:00Z"),
        )
        conn.execute(
            "INSERT INTO paper_annotations (ann_id, paper_id, page, kind, color, exact_text, comment, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            ("ann_1", "EQAZ2EL5", 2, "highlight", "yellow", "HyperionChondrocyte8822", "Note", "2026-12-25", "2026-12-25"),
        )
        conn.commit()

        # PF-P1-16: Memory card, annotation, and reading log are all searchable via search_papers
        h_mem = search_papers(conn, "ZirconiumQuasar7749")
        assert [r["zotero_key"] for r in h_mem] == ["EQAZ2EL5"]

        h_und = search_papers(conn, "QA_UNIQUE_PEMF_15HZ_TOKEN_OVERVIEW")
        assert [r["zotero_key"] for r in h_und] == ["EQAZ2EL5"]

        h_ann = search_papers(conn, "HyperionChondrocyte8822")
        assert [r["zotero_key"] for r in h_ann] == ["EQAZ2EL5"]

        h_rl = search_papers(conn, "UniqueReadingLogToken9911")
        assert [r["zotero_key"] for r in h_rl] == ["EQAZ2EL5"]
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# 10: PF-P1-17 OCR Stage V3 Page-1 body-prose rescue & health gate
# ---------------------------------------------------------------------------

def test_ocr_v3_page1_body_prose_rescue_and_health_gate(tmp_path: Path) -> None:
    from paperforge.integrations.pfocr.adapter import (
        _recover_rescued_body_blocks_in_markdown,
        _sync_health_report,
        _sync_structured_blocks,
    )
    from paperforge.worker.ocr_document import is_substantive_body_prose_block
    from paperforge.worker.ocr_health import audit_dropped_body_blocks

    p1_b8 = {
        "block_id": "p1_b8",
        "page": 1,
        "raw_label": "text",
        "raw_order": 6,
        "seed_role": "body_paragraph",
        "role": "frontmatter_support",
        "zone": "FRONTMATTER",
        "text": (
            "method of stimulating endogenous repair and modulating endogenous electric fields "
            "to improve the tissue growth microenvironment, has been approved by the United States "
            "Food and Drug Administration (FDA).[4] Previous studies have shown that electrotherapy "
            "can effectively regulate tissue growth and even help patients after paralysis restore "
            "walking.[5-7] Consequently, integrating electrotherapy and tissue engineering in one "
            "single device would greatly promote the outcome.[8]"
        ),
    }
    p1_b7 = {
        "block_id": "p1_b7",
        "page": 1,
        "raw_label": "text",
        "raw_order": 5,
        "seed_role": "body_paragraph",
        "role": "body_paragraph",
        "zone": "BODY",
        "text": "Tissue engineering has been a promising approach to tissue repair.[1-3] Electrotherapy, another clinical",
    }
    correspondence = {
        "block_id": "p1_b11",
        "page": 1,
        "raw_label": "footnote",
        "seed_role": "footnote",
        "role": "frontmatter_support",
        "text": "B. Luo, Donghua University, Shanghai 201620, China. E-mail: xhqin@dhu.edu.cn",
    }

    assert is_substantive_body_prose_block(p1_b8) is True
    assert is_substantive_body_prose_block(correspondence) is False

    # 1. Health gate MUST catch dropped p1_b8 when missing from fulltext.md
    md_missing = "# Title\n\n## 1. Introduction\n\n" + p1_b7["text"] + "\n"
    gap = audit_dropped_body_blocks(rendered_markdown=md_missing, structured_blocks=[p1_b7, p1_b8, correspondence])
    assert gap["rendered_text_gap_count"] == 1
    assert "p1_b8" in gap["rendered_text_gap_examples"][0]

    # _sync_health_report must demote overall from "green" when body block is dropped
    src_health = tmp_path / "health.json"
    dst_health = tmp_path / "ocr_health.json"
    src_health.write_text(
        json.dumps(
            {
                "overall": "green",
                "rendered_text_gap_count": 0,
                "grouped_figure_match_count": 5,
                "status_reasons": [{"scope": "figure", "reason": "no_numbered_figures"}],
            }
        ),
        encoding="utf-8",
    )
    synced_h = _sync_health_report(
        src_health,
        dst_health,
        "XIBL7H2B",
        (),
        structured_rows=[p1_b7, p1_b8],
        rendered_markdown=md_missing,
    )
    assert synced_h["rendered_text_gap_count"] == 1
    assert synced_h["overall"] != "green"
    assert synced_h["status_reasons"][0]["reason"] == "figure_accounting_ok:5/5"

    # 2. _sync_structured_blocks rescues p1_b8 -> body_paragraph & splices it back into fulltext.md
    src_blk = tmp_path / "src.jsonl"
    dst_blk = tmp_path / "dst.jsonl"
    src_blk.write_text("\n".join(json.dumps(b) for b in (p1_b7, p1_b8, correspondence)) + "\n", encoding="utf-8")
    rows = _sync_structured_blocks(src_blk, dst_blk, "XIBL7H2B")
    rescued_b8 = next(r for r in rows if r["block_id"] == "p1_b8")
    assert rescued_b8["role"] == "body_paragraph"
    assert rescued_b8["render_default"] is True

    recovered_md = _recover_rescued_body_blocks_in_markdown(md_missing, rows)
    assert "Electrotherapy, another clinical method of stimulating endogenous repair" in recovered_md
    gap_after = audit_dropped_body_blocks(rendered_markdown=recovered_md, structured_blocks=rows)
    assert gap_after["rendered_text_gap_count"] == 0


# ---------------------------------------------------------------------------
# 11, 12: PF-P1-18, PF-P1-20b, PF-P1-19, PI-10, CN-11, PI-12
# ---------------------------------------------------------------------------

def test_embed_default_incremental_and_retrieve_empty_state(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    from paperforge.commands import embed as embed_cmd
    from paperforge.commands import retrieve as retrieve_cmd
    from paperforge.worker.asset_index import atomic_write_index, build_envelope

    vault = tmp_path / "vault"
    vault.mkdir()
    canonical_test_config(vault, system_dir=".paperforge")
    idx_path = vault / ".paperforge" / "indexes" / "formal-library.json"
    idx_path.parent.mkdir(parents=True, exist_ok=True)
    atomic_write_index(idx_path, build_envelope([{"zotero_key": "E1", "title": "T"}], "h"))

    captured: dict = {}

    def _fake_build(v, items, *, keys=None, force=False, resume=False, json=False):
        captured["force"] = force
        captured["resume"] = resume
        return 0

    monkeypatch.setattr("paperforge.services.embedding.assess_embedding_preconditions", lambda v: {"ok": True})
    monkeypatch.setattr("paperforge.services.embedding.run_embedding_build", _fake_build)

    # PF-P1-18: default `embed build` -> incremental (resume=True, force=False)
    embed_cmd.run(argparse.Namespace(vault_path=vault, embed_subcommand="build", force=False, resume=False, json=True, stream=False))
    assert captured == {"force": False, "resume": True}

    # `--force` -> full wipe (force=True, resume=False)
    embed_cmd.run(argparse.Namespace(vault_path=vault, embed_subcommand="build", force=True, resume=False, json=True, stream=False))
    assert captured == {"force": True, "resume": False}

    # PF-P1-20b: retrieve with healthy=True, valid_total_chunks=0, vector_state="ready" -> "empty" (not "ready. Rebuild required.")
    monkeypatch.setattr(
        "paperforge.embedding.get_embed_status",
        lambda v: {"healthy": True, "corrupted": False, "valid_total_chunks": 0, "vector_state": "ready", "total_body_units": 0},
    )
    rc = retrieve_cmd.run(
        argparse.Namespace(
            vault_path=vault,
            query="cartilage",
            limit=5,
            offset=0,
            paper=None,
            domain=None,
            expand=False,
            deep=False,
            evidence_type="all",
            json=True,
        )
    )
    assert rc == 1
    out = json.loads(capsys.readouterr().out)
    assert out["data"]["vector_state"] == "empty"
    assert out["data"]["next_action_id"] == "ocr.run"
    assert "Vector index is ready" not in out["error"]["message"]


def test_ocr_queue_clears_settled_keys_and_ocr_rebuild_single_json(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    from paperforge.commands import ocr as ocr_cmd
    from paperforge.worker.ocr import read_ocr_queue, write_ocr_queue

    paths = {"ocr_queue": tmp_path / "ocr-queue.json"}
    write_ocr_queue(
        paths,
        [
            {"zotero_key": "DONE0001", "queue_status": "pending"},
            {"zotero_key": "PEND0002", "queue_status": "pending"},
        ],
    )
    assert len(read_ocr_queue(paths)) == 2
    # Settled DONE0001 removed while PEND0002 preserved
    write_ocr_queue(
        paths,
        [{"zotero_key": "PEND0002", "queue_status": "pending"}],
        remove_keys={"DONE0001"},
    )
    remaining = read_ocr_queue(paths)
    assert [r["zotero_key"] for r in remaining] == ["PEND0002"]

    # PI-10: `ocr rebuild --json` without `--stream` emits a single parseable JSON object
    vault = tmp_path / "vault_reb"
    vault.mkdir()
    canonical_test_config(vault, system_dir=".paperforge")

    class _Row:
        key = "XIBL7H2B"
        status = "done"
        can_rebuild = True

    monkeypatch.setattr("paperforge.worker.ocr_maintenance.collect_maintenance_rows", lambda v: [_Row()])
    monkeypatch.setattr(
        "paperforge.worker.ocr_rebuild.run_derived_rebuild_for_keys",
        lambda v, sel, **kw: {
            "success_keys": list(sel),
            "failed_keys": [],
            "skipped": [],
            "results": [{"key": sel[0], "status": "ok"}],
        },
    )
    capsys.readouterr()
    rc = ocr_cmd._run_ocr_rebuild(vault, keys=["XIBL7H2B"], json_output=True, stream=False)
    assert rc == 0
    stdout_raw = capsys.readouterr().out.strip()
    parsed = json.loads(stdout_raw)  # Must be ONE valid JSON object, NOT multi-line NDJSON
    assert parsed["ok"] is True
    assert parsed["data"]["rebuilt"] == 1


def test_status_labels_and_auth_status_includes_easyscholar(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    from paperforge.commands.auth import run_status
    from paperforge.worker.asset_index import atomic_write_index, build_envelope
    from paperforge.worker.status import run_status as run_vault_status

    vault = tmp_path / "vault_st"
    vault.mkdir()
    canonical_test_config(vault, system_dir=".paperforge")
    idx_path = vault / ".paperforge" / "indexes" / "formal-library.json"
    idx_path.parent.mkdir(parents=True, exist_ok=True)
    atomic_write_index(
        idx_path,
        build_envelope(
            [
                {"zotero_key": "P1", "title": "With PDF", "has_pdf": True, "lifecycle": "pdf_ready", "health": {"pdf_health": "healthy", "ocr_health": "pending", "note_health": "healthy", "asset_health": "healthy"}, "maturity": {"level": 2}},
                {"zotero_key": "P2", "title": "No PDF", "has_pdf": False, "lifecycle": "indexed", "health": {"pdf_health": "healthy", "ocr_health": "pending", "note_health": "healthy", "asset_health": "healthy"}, "maturity": {"level": 1}},
            ],
            "h",
        ),
    )
    rc = run_vault_status(vault, json_output=False)
    assert rc == 0
    out = capsys.readouterr().out
    assert out.count("- formal_notes:") == 1
    assert "- records:" in out
    assert "pdf=1/1" in out

    # PI-12a: `auth status --json` includes easyscholar
    rc_a = run_status(argparse.Namespace(kind=None, profile="default", json=True))
    assert rc_a == 0
    payload = json.loads(capsys.readouterr().out)
    kinds = {c["kind"] for c in payload["data"]["credentials"]}
    assert "easyscholar" in kinds


def test_fast_cutover_skips_heal_pending_when_zero_progressive_items_and_runtime_health_ok(tmp_path: Path) -> None:
    """PF-P1-10 (fast-cutover heal_pending=False on 0 items) & CN-10 (runtime-health without logs/)."""
    from paperforge.commands.runtime_health import _normalize_health_for_cli
    from paperforge.services.vault_engine import read_vault_manifest
    from paperforge.services.vault_upgrade import execute_vault_upgrade

    vault = tmp_path / "legacy_empty_vault"
    vault.mkdir()
    # Minimal legacy v1.5 paperforge.json with 0 workspaces -> progressive_heal_count == 0
    (vault / "paperforge.json").write_text(
        json.dumps({"system_dir": "System", "resources_dir": "Resources", "literature_dir": "Literature"}),
        encoding="utf-8",
    )
    (vault / "System" / "PaperForge" / "config").mkdir(parents=True)
    (vault / "System" / "PaperForge" / "config" / "domain-collections.json").write_text(
        json.dumps({"collections": {}, "domains": []}), encoding="utf-8"
    )
    res = execute_vault_upgrade(vault, dry_run=False, fast_cutover=True)
    assert res.get("applied") is True
    assert (res.get("post_check") or {}).get("manifest_state", {}).get("heal_pending") is False
    manifest = read_vault_manifest(vault)
    assert manifest is not None
    assert manifest.get("heal_pending") is False

    # CN-10: runtime-health does not degrade read layer on writable vault with missing logs/
    fake_health = {
        "layers": {
            "bootstrap": {"status": "ok"},
            "read": {
                "status": "degraded",
                "next_action": "Run paperforge sync to initialize logs directory",
                "repair_command": 'mkdir -p "$logs_dir"',
            },
            "write": {"status": "blocked"},
            "index": {"status": "ok"},
            "vector": {"status": "ok"},
        },
        "summary": {"status": "degraded", "safe_read": False, "safe_write": False, "reason": "Read degraded"},
        "capabilities": {},
    }
    norm = _normalize_health_for_cli(vault, fake_health)
    assert norm["layers"]["read"]["status"] == "ok"
    assert norm["summary"]["status"] == "ok"
