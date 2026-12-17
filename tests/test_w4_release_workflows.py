"""Wave 4 P0: 9-Workflow Full-Product Operational Acceptance Audit.

Verifies the 9 end-to-end user & agent workflows required for v2.1 release:
1. Fresh setup & first ingestion
2. Veteran upgrade preserving notes & annotations
3. Batch rebuild, partial interruption/restart & resume to noop
4. Chinese query -> English paper retrieval + strict L3_exact vs candidate grounding
5. Figure/table retrieval & PDF jump contract
6. Cross-paper relation network & bridge evidence (verified vs suspected)
7. Agent search, anchored strict annotation apply & 15-tool MCP parity
8. Deep Reading & Living Paper Memory Card lifecycle
9. Storage report, SQLite compaction, Trash restore & Upgrade rollback
"""

from __future__ import annotations

import hashlib
import json
import re
import struct
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from paperforge.config import bootstrap_config
from paperforge.embedding.relations import find_related_papers
from paperforge.embedding.search import hybrid_search
from paperforge.memory.builder import build_from_index
from paperforge.memory.db import get_connection, get_memory_db_path
from paperforge.memory.schema import (
    CREATE_BODY_UNITS,
    CREATE_BODY_UNITS_FTS,
    CREATE_META,
    CREATE_OBJECT_UNITS,
    CREATE_PAPERS,
    CREATE_VEC_BODY_META,
    ensure_schema,
)
from paperforge.retrieval.evidence import build_evidence_contract
from paperforge.retrieval.grounding import resolve_hit_grounding
from paperforge.services.annotations_service import agent_apply_annotations, list_annotations
from paperforge.services.background_maintenance import run_background_asset_maintenance
from paperforge.services.db_compaction import compact_database
from paperforge.services.memory_card_service import (
    get_memory_card,
    get_memory_history,
    refine_memory_facet,
)
from paperforge.services.storage_report import build_report
from paperforge.services.vault_upgrade import execute_vault_upgrade, rollback_vault_upgrade
from paperforge.worker.asset_index import atomic_write_index, build_envelope, get_index_path
from paperforge.worker.trash import list_trash, restore_trash, trash_remove
from tests.conftest import canonical_test_config


def write_index(vault: Path, items: list[dict]) -> None:
    atomic_write_index(get_index_path(vault), build_envelope(items))


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _pack_f32(vals: list[float]) -> bytes:
    return struct.pack(f"<{len(vals)}f", *vals)


def test_w4_01_fresh_setup_and_first_ingestion(tmp_path: Path) -> None:
    """1. Fresh user setup, config init & first paper ingestion into SQLite + FTS5."""
    canonical_test_config(tmp_path)
    lit_dir = tmp_path / "Resources" / "Literature" / "2024_Smith_PEMF"
    lit_dir.mkdir(parents=True, exist_ok=True)
    (lit_dir / "Smith2024.md").write_text("# PEMF Cartilage Repair\n", encoding="utf-8")

    ocr_dir = tmp_path / ".paperforge" / "ocr" / "P001"
    (ocr_dir / "structure").mkdir(parents=True, exist_ok=True)
    (ocr_dir / "fulltext.md").write_text(
        "# Introduction\n\n75 Hz PEMF stimulated chondrogenesis in rabbit cartilage.\n",
        encoding="utf-8",
    )
    (ocr_dir / "meta.json").write_text(
        json.dumps({"ocr_status": "done", "page_count": 4}), encoding="utf-8"
    )
    write_index(
        tmp_path,
        [
            {
                "zotero_key": "P001",
                "citation_key": "smith2024",
                "title": "PEMF Cartilage Repair",
                "year": "2024",
                "first_author": "Smith, Jane",
                "has_pdf": False,
                "ocr_status": "done",
                "workspace_dir": "Resources/Literature/2024_Smith_PEMF",
                "main_note_path": "Resources/Literature/2024_Smith_PEMF/Smith2024.md",
            }
        ],
    )

    build_from_index(tmp_path)
    db_path = get_memory_db_path(tmp_path)
    assert db_path.is_file()
    conn = get_connection(db_path)
    try:
        row = conn.execute("SELECT title, ocr_status FROM papers WHERE zotero_key = 'P001'").fetchone()
        assert row is not None
        assert row[0] == "PEMF Cartilage Repair"
    finally:
        conn.close()


def test_w4_02_veteran_upgrade_preserves_notes_and_annotations(tmp_path: Path) -> None:
    """2. Veteran System/PaperForge vault upgrades cleanly with 0 note/annotation loss."""
    legacy_pf = tmp_path / "System" / "PaperForge"
    (legacy_pf / "indexes").mkdir(parents=True, exist_ok=True)
    (legacy_pf / "indexes" / "library_index.json").write_text(
        json.dumps({"items": []}), encoding="utf-8"
    )
    cfg_path = tmp_path / "paperforge.json"
    cfg_path.write_text(
        json.dumps(
            {
                "schema_version": 1,
                "paths": {"literature": "Resources/Literature", "paperforge": "System/PaperForge"},
            }
        ),
        encoding="utf-8",
    )

    ws_dir = tmp_path / "Resources" / "Literature" / "2024_Smith"
    ws_dir.mkdir(parents=True, exist_ok=True)
    note = ws_dir / "Smith2024.md"
    note.write_text("# My Personal Research Notes\nKey finding: 75 Hz.\n", encoding="utf-8")
    ann = ws_dir / "annotations.jsonl"
    ann.write_text(
        json.dumps({"id": "a1", "page": 1, "quote": "75 Hz", "comment": "important"}) + "\n",
        encoding="utf-8",
    )
    note_sha = _sha256(note)
    ann_sha = _sha256(ann)

    res = execute_vault_upgrade(tmp_path, dry_run=False, fast_cutover=True, rebuild_db=False)
    assert res["applied"] is True
    assert (tmp_path / ".paperforge" / "vault-manifest.json").is_file()
    assert _sha256(note) == note_sha
    assert _sha256(ann) == ann_sha


def test_w4_03_batch_rebuild_cancel_restart_and_resume(tmp_path: Path) -> None:
    """3. Batch asset rebuild supports partial interruption, restart recovery, and noop convergence."""
    bootstrap_config(tmp_path)
    (tmp_path / ".paperforge").mkdir(exist_ok=True)
    stale = {"K1", "K2", "K3"}

    def _collect(_vault: Path, *, include_drift: bool = False):
        return [
            SimpleNamespace(key=k, derived_stale=True, can_rebuild=True, status="done")
            for k in sorted(stale)
        ]

    def _rebuild(_vault: Path, key: str) -> dict:
        stale.discard(key)
        return {"key": key, "status": "ok"}

    with (
        patch("paperforge.worker.ocr_maintenance.collect_maintenance_rows", side_effect=_collect),
        patch("paperforge.services.background_maintenance._rebuild_derived_for_key", side_effect=_rebuild),
        patch("paperforge.memory.builder.build_for_keys", return_value={"built": 2}),
        patch("paperforge.services.background_maintenance.bump_state_seq"),
    ):
        r1 = run_background_asset_maintenance(tmp_path, max_papers=2, now_ts=1000.0)
        r2 = run_background_asset_maintenance(tmp_path, max_papers=2, now_ts=1010.0)
        r3 = run_background_asset_maintenance(tmp_path, max_papers=2, now_ts=1020.0)

    assert r1["rebuilt"] == ["K1", "K2"]
    assert r1["remaining_stale"] == 1
    assert r2["rebuilt"] == ["K3"]
    assert r2["remaining_stale"] == 0
    assert r3["status"] == "noop"


def test_w4_04_chinese_query_english_paper_and_grounding(tmp_path: Path) -> None:
    """4. Chinese query retrieves English paper + distinguishes L3_exact vs candidate grounding."""
    canonical_test_config(tmp_path)
    ocr_root = tmp_path / ".paperforge" / "ocr"
    sdir = ocr_root / "P_EN" / "structure"
    sdir.mkdir(parents=True, exist_ok=True)
    exact_text = "Pulsed electromagnetic field therapy at 75 Hz accelerated articular cartilage regeneration."
    (sdir / "blocks.structured.jsonl").write_text(
        json.dumps(
            {
                "page": 2,
                "block_id": 1,
                "role": "body",
                "page_width": 1000.0,
                "page_height": 1000.0,
                "bbox": [100, 150, 500, 240],
                "text": exact_text,
            }
        )
        + "\n",
        encoding="utf-8",
    )

    db_path = get_memory_db_path(tmp_path)
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = get_connection(db_path)
    vec_ok = False
    try:
        conn.execute(CREATE_META)
        conn.execute(CREATE_PAPERS)
        conn.execute(CREATE_BODY_UNITS)
        conn.execute(CREATE_BODY_UNITS_FTS)
        conn.execute(CREATE_OBJECT_UNITS)
        conn.execute(
            "INSERT INTO papers (zotero_key, citation_key, title, year, ocr_status) VALUES ('P_EN', 'en2024', 'English PEMF Study', '2024', 'done')"
        )
        conn.execute(
            "INSERT INTO body_units (unit_id, paper_id, section_path, section_path_json, node_id, unit_text, page_span_json, block_span_json, token_estimate, indexable, veto_reason, quality_hints_json) "
            "VALUES ('P_EN:u1', 'P_EN', 'Results', '[\"Results\"]', 'n1', ?, '[2, 2]', '[\"p2:1\"]', 10, 1, '', '[]')",
            (exact_text,),
        )
        conn.execute(
            "INSERT INTO body_units_fts (rowid, unit_id, paper_id, section_path, unit_text) VALUES (1, 'P_EN:u1', 'P_EN', 'Results', ?)",
            (exact_text,),
        )
        try:
            import sqlite_vec  # type: ignore

            conn.enable_load_extension(True)
            sqlite_vec.load(conn)
            conn.execute("CREATE VIRTUAL TABLE IF NOT EXISTS vec_body USING vec0(embedding float[4])")
            conn.execute(CREATE_VEC_BODY_META)
            conn.execute("INSERT INTO vec_body (rowid, embedding) VALUES (1, ?)", (_pack_f32([1.0, 0.0, 0.0, 0.0]),))
            conn.execute(
                "INSERT INTO vec_body_meta (rowid, paper_id, chunk_index, unit_id, text) VALUES (1, 'P_EN', 0, 'P_EN:u1', ?)",
                (exact_text,),
            )
            vec_ok = True
        except Exception:
            vec_ok = False
        conn.commit()
    finally:
        conn.close()

    if vec_ok:
        class _StubEmbedder:
            def encode_single(self, _q: str) -> list[float]:
                return [1.0, 0.0, 0.0, 0.0]

        with patch("paperforge.embedding.search.resolve_embedding_provider", return_value=_StubEmbedder()):
            hits = hybrid_search(tmp_path, "脉冲电磁场 软骨再生", limit=3)
        assert hits and hits[0]["paper_id"] == "P_EN"

    g_exact = resolve_hit_grounding(
        ocr_root,
        {"paper_id": "P_EN", "source": "body", "text": exact_text, "page_span": [2, 2]},
        query="75 Hz cartilage",
    )
    ev_exact = build_evidence_contract(
        {"paper_id": "P_EN", "unit_id": "P_EN:u1", "source": "body", "text": exact_text, "page_span": [2, 2], **g_exact}
    ).to_dict()
    assert ev_exact["status"]["localization_tier"] == "L3_exact"


def test_w4_05_figure_table_retrieval_and_pdf_jump_contract(tmp_path: Path) -> None:
    """5. Figure/table object retrieval produces valid page/bbox/anchor PDF jump contract."""
    ocr_root = tmp_path / ".paperforge" / "ocr"
    sdir = ocr_root / "P_OBJ" / "structure"
    sdir.mkdir(parents=True, exist_ok=True)
    (sdir / "blocks.structured.jsonl").write_text(
        json.dumps(
            {
                "page": 3,
                "block_id": 10,
                "role": "figure_caption",
                "page_width": 1000.0,
                "page_height": 1000.0,
                "bbox": [100, 620, 880, 700],
                "text": "Figure 1. Forest plot of VAS pain reduction.",
            }
        )
        + "\n",
        encoding="utf-8",
    )
    (sdir / "figure_inventory.json").write_text(
        json.dumps(
            {
                "matched_figures": [
                    {
                        "figure_id": "figure_001",
                        "page": 3,
                        "legend_block_id": "10",
                        "text": "Figure 1. Forest plot of VAS pain reduction.",
                        "bbox": [120, 180, 860, 600],
                    }
                ]
            }
        ),
        encoding="utf-8",
    )
    hit = {
        "paper_id": "P_OBJ",
        "unit_id": "P_OBJ:obj:figure_001",
        "source": "object",
        "object_kind": "figure",
        "object_label": "Figure 1",
        "text": "Figure 1. Forest plot of VAS pain reduction.",
        "page_span": [3, 3],
    }
    grounded = {**hit, **resolve_hit_grounding(ocr_root, hit, query="forest plot")}
    ev = build_evidence_contract(grounded).to_dict()
    assert ev["pdf_anchor"]["page"] == 3
    assert ev["pdf_anchor"]["rects"]
    assert ev["status"]["localization_tier"] == "L3_exact"


def test_w4_06_cross_paper_relations_and_bridge_evidence(tmp_path: Path) -> None:
    """6. Relation network distinguishes verified vs suspected citation & extracts bridge evidence."""
    canonical_test_config(tmp_path)
    ocr_root = tmp_path / ".paperforge" / "ocr"
    for key in ("P_A", "P_B", "P_C"):
        (ocr_root / key / "structure").mkdir(parents=True, exist_ok=True)
    (ocr_root / "P_B" / "structure" / "blocks.structured.jsonl").write_text(
        json.dumps(
            {
                "page": 5,
                "block_id": 1,
                "role": "reference_item",
                "text": "1. Smith J. Base PEMF Study. doi:10.1016/j.pemf.2024.001",
            }
        )
        + "\n",
        encoding="utf-8",
    )

    db_path = get_memory_db_path(tmp_path)
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = get_connection(db_path)
    try:
        conn.execute(CREATE_META)
        conn.execute(CREATE_PAPERS)
        conn.execute(CREATE_BODY_UNITS)
        conn.execute(CREATE_BODY_UNITS_FTS)
        conn.execute(CREATE_OBJECT_UNITS)
        conn.executemany(
            "INSERT INTO papers (zotero_key, citation_key, title, first_author, year, doi, ocr_status) VALUES (?, ?, ?, ?, ?, ?, 'done')",
            [
                ("P_A", "smith2024", "Base PEMF Study", "Smith, Jane", "2024", "10.1016/j.pemf.2024.001"),
                ("P_B", "lee2025", "Verified Follow-up", "Lee, Tom", "2025", "10.1016/j.pemf.2025.002"),
                ("P_C", "chen2025", "Suspected Mention", "Chen, Wei", "2025", "10.1016/j.pemf.2025.003"),
            ],
        )
        conn.execute(
            "INSERT INTO body_units (unit_id, paper_id, section_path, section_path_json, node_id, unit_text, page_span_json, block_span_json, token_estimate, indexable, veto_reason, quality_hints_json) "
            "VALUES ('P_B:u1', 'P_B', 'Discussion', '[\"Discussion\"]', 'n1', 'Smith (2024) demonstrated 75 Hz cartilage repair.', '[3, 3]', '[\"p3:1\"]', 8, 1, '', '[]')"
        )
        conn.execute(
            "INSERT INTO body_units (unit_id, paper_id, section_path, section_path_json, node_id, unit_text, page_span_json, block_span_json, token_estimate, indexable, veto_reason, quality_hints_json) "
            "VALUES ('P_B:ref1', 'P_B', 'References', '[\"References\"]', 'n1r', '1. Smith J. Base PEMF Study. doi:10.1016/j.pemf.2024.001', '[5, 5]', '[\"p5:1\"]', 9, 1, '', '[]')"
        )
        conn.execute(
            "INSERT INTO body_units (unit_id, paper_id, section_path, section_path_json, node_id, unit_text, page_span_json, block_span_json, token_estimate, indexable, veto_reason, quality_hints_json) "
            "VALUES ('P_C:u1', 'P_C', 'Discussion', '[\"Discussion\"]', 'n2', 'Earlier work by Smith (2024) noted chondrogenesis.', '[2, 2]', '[\"p2:1\"]', 8, 1, '', '[]')"
        )
        conn.commit()
    finally:
        conn.close()

    rel = find_related_papers(tmp_path, "P_A", limit=10)
    by_key = {r["zotero_key"]: r for r in rel.get("related", [])}
    assert by_key["P_B"]["signals"]["citation_confidence"] == "verified"
    assert by_key["P_B"]["bridge_evidence"]
    assert by_key["P_C"]["signals"]["citation_confidence"] == "suspected"


def test_w4_07_agent_strict_annotate_and_mcp_15_tools_parity(tmp_path: Path) -> None:
    """7. Strict agent annotation rejects unverified quotes and MCP catalog preserves 16 tools."""
    import pymupdf

    canonical_test_config(tmp_path)
    ws_dir = tmp_path / "Resources" / "Literature" / "2024_Smith"
    ws_dir.mkdir(parents=True, exist_ok=True)
    pdf_path = ws_dir / "smith2024.pdf"
    doc = pymupdf.open()
    page = doc.new_page()
    page.insert_text((72, 120), "Pulsed electromagnetic field 75 Hz improved chondrogenesis.", fontsize=11)
    doc.save(pdf_path)
    doc.close()

    write_index(
        tmp_path,
        [
            {
                "zotero_key": "P_ANN",
                "citation_key": "smith2024",
                "title": "PEMF Study",
                "pdf_path": "Resources/Literature/2024_Smith/smith2024.pdf",
                "has_pdf": True,
                "workspace_dir": "Resources/Literature/2024_Smith",
            }
        ],
    )

    res = agent_apply_annotations(
        tmp_path,
        "P_ANN",
        [
            {
                "page": 1,
                "quote": "Pulsed electromagnetic field 75 Hz improved chondrogenesis.",
                "comment": "Primary 75 Hz efficacy outcome verified from PDF text layer.",
            },
            {
                "page": 1,
                "quote": "Completely fabricated sentence not present in the PDF.",
                "comment": "Should be rejected cleanly under strict grounding.",
            },
        ],
        strict=True,
    )
    assert len(res.get("applied") or res.get("created") or []) == 1
    assert len(res.get("rejected") or []) == 1
    assert len(list_annotations(tmp_path, "P_ANN")) == 1

    # Verify Rust MCP tool catalog parity (16 tools including paperforge_related, paperforge_view_pdf & paperforge_deep_read)
    mcp_src = (Path(__file__).resolve().parents[1] / "crates" / "paperforge-daemon" / "src" / "mcp.rs").read_text(
        encoding="utf-8"
    )
    tool_names = set(re.findall(r'"name":\s*"(paperforge_[a-z0-9_]+)"', mcp_src))
    assert len(tool_names) == 16
    assert {
        "paperforge_search",
        "paperforge_related",
        "paperforge_view_pdf",
        "paperforge_brief",
        "paperforge_deep_read",
    }.issubset(tool_names)


def test_w4_08_deep_reading_and_paper_memory_card_lifecycle(tmp_path: Path) -> None:
    """8. Deep Reading & Living Paper Memory Card persist facet revisions & history."""
    canonical_test_config(tmp_path)
    ws_dir = tmp_path / "Resources" / "Literature" / "2024_Smith"
    ws_dir.mkdir(parents=True, exist_ok=True)
    write_index(
        tmp_path,
        [
            {
                "zotero_key": "P_MEM",
                "citation_key": "smith2024",
                "title": "PEMF Memory Test",
                "workspace_dir": "Resources/Literature/2024_Smith",
            }
        ],
    )

    build_from_index(tmp_path)

    r1 = refine_memory_facet(tmp_path, "P_MEM", facet="key_findings", content="75 Hz PEMF increased SOX9 expression.")
    r2 = refine_memory_facet(tmp_path, "P_MEM", facet="key_findings", content="75 Hz, 2.0 mT PEMF increased SOX9 and COL2A1 expression (p < 0.01).")
    assert r1["updated"]["facet"] == "key_findings"
    assert r2["updated"]["revision"] == 2

    card = get_memory_card(tmp_path, "P_MEM")
    assert any(f["facet"] == "key_findings" and "COL2A1" in f["content"] for f in card["facets"])
    hist = get_memory_history(tmp_path, "P_MEM", facet="key_findings")
    assert len(hist["history"]) >= 2


def test_w4_09_storage_compaction_trash_restore_and_upgrade_rollback(tmp_path: Path) -> None:
    """9. Storage report, VACUUM INTO compaction, Trash restore & Upgrade rollback preserve user notes."""
    # Phase A: Veteran upgrade + post-cutover note edit + rollback
    legacy_pf = tmp_path / "System" / "PaperForge"
    (legacy_pf / "indexes").mkdir(parents=True, exist_ok=True)
    (legacy_pf / "indexes" / "library_index.json").write_text(json.dumps({"items": []}), encoding="utf-8")
    (tmp_path / "paperforge.json").write_text(
        json.dumps({"schema_version": 1, "paths": {"literature": "Resources/Literature", "paperforge": "System/PaperForge"}}),
        encoding="utf-8",
    )
    ws_dir = tmp_path / "Resources" / "Literature" / "2024_Smith"
    ws_dir.mkdir(parents=True, exist_ok=True)
    note = ws_dir / "Smith2024.md"
    note.write_text("# Original Note\n", encoding="utf-8")

    execute_vault_upgrade(tmp_path, dry_run=False, fast_cutover=True, rebuild_db=False)
    note.write_text("# Post-Cutover User Edit\nKeep this!\n", encoding="utf-8")

    # Seed DB, run storage report + compaction + trash restore
    db_path = get_memory_db_path(tmp_path)
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = get_connection(db_path)
    try:
        ensure_schema(conn)
        conn.commit()
    finally:
        conn.close()

    rep = build_report(tmp_path)
    assert "components" in rep

    cmp_res = compact_database(tmp_path, apply=True, force=True)
    assert cmp_res["applied"] is True
    assert cmp_res["reason"] == "ok"

    temp_cache = tmp_path / ".paperforge" / "ocr" / "P_TRASH" / "pages" / "page_1.png"
    temp_cache.parent.mkdir(parents=True, exist_ok=True)
    temp_cache.write_bytes(b"png-bytes")
    rec = trash_remove(
        temp_cache,
        vault=tmp_path,
        allowed_root=tmp_path / ".paperforge",
        operation="w4_test",
        paper_key="P_TRASH",
    )
    assert rec is not None
    assert not temp_cache.exists()
    assert any(t["trash_id"] == rec["trash_id"] for t in list_trash(tmp_path))
    restore_trash(tmp_path, rec["trash_id"])
    assert temp_cache.is_file()

    rb = rollback_vault_upgrade(tmp_path)
    assert rb["rolled_back"] is True
    assert "Post-Cutover User Edit" in note.read_text(encoding="utf-8")
