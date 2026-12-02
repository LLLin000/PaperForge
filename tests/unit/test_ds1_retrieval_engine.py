"""Unit & integration tests for DS-1A (R6 Retrieval Engine) and DS-1B (EvidenceResult Contract)."""

from __future__ import annotations

import json
from pathlib import Path
from unittest.mock import patch

from paperforge.cli import main as cli_main
from paperforge.embedding.search import hybrid_search
from paperforge.memory.db import get_connection, get_memory_db_path
from paperforge.memory.schema import (
    CREATE_BODY_UNITS,
    CREATE_BODY_UNITS_FTS,
    CREATE_META,
    CREATE_OBJECT_UNITS,
    CREATE_PAPERS,
)
from paperforge.retrieval.engine import (
    RetrievalPolicy,
    build_candidate_pool,
    detect_query_intent,
    rank_candidate_pool,
)
from paperforge.retrieval.evidence import build_evidence_contract
from tests.conftest import canonical_test_config


def test_detect_query_intent_variants() -> None:
    assert detect_query_intent("脉冲电磁场修复关节软骨缺损") == "cjk"
    assert detect_query_intent("图：肩胛骨Y形切面示意图") == "obj_cjk"
    assert detect_query_intent("forest plot of VAS pain scores") == "object"
    assert detect_query_intent("75 Hz 5 mT 3 h/day for 4 weeks") == "param"
    assert detect_query_intent("piezoelectric hydrogel chondrogenesis mechanism") == "general"


def test_candidate_pool_deduplicates_3_channels_and_tracks_ranks() -> None:
    bm25 = [{"paper_id": "P1", "unit_id": "P1:u1", "source": "body", "text": "alpha", "bm25_score": 0.7}]
    body_vec = [{"paper_id": "P1", "unit_id": "P1:u1", "source": "body", "text": "alpha", "vec_score": 0.82}]
    obj_vec = [{"paper_id": "P2", "unit_id": "P2:fig1", "source": "object", "text": "Fig. 1 plot", "vec_score": 0.91}]

    pool = build_candidate_pool("alpha mechanism", bm25, body_vec, obj_vec)
    assert pool.query_intent == "general"
    assert len(pool.unified_candidates) == 2

    by_uid = {c["unit_id"]: c for c in pool.unified_candidates}
    assert by_uid["P1:u1"]["channels"] == ["bm25", "body_vec"]
    assert by_uid["P1:u1"]["bm25_rank"] == 1
    assert by_uid["P1:u1"]["body_vec_rank"] == 1
    assert by_uid["P2:fig1"]["channels"] == ["object_vec"]
    assert by_uid["P2:fig1"]["object_vec_score"] == 0.91


def test_r6_object_intent_prioritizes_object_units_over_body() -> None:
    body_vec = [
        {"paper_id": "P1", "unit_id": "P1:b1", "source": "body", "text": "General body text", "vec_score": 0.85},
    ]
    obj_vec = [
        {"paper_id": "P2", "unit_id": "P2:fig1", "source": "object", "text": "Forest plot of VAS scores", "vec_score": 0.84},
    ]
    pool = build_candidate_pool("forest plot of VAS scores", [], body_vec, obj_vec)
    assert pool.query_intent == "object"
    ranked = rank_candidate_pool(pool, limit=5)
    assert ranked[0]["unit_id"] == "P2:fig1"
    assert ranked[0]["source"] == "object"


def test_scene_aware_diversity_cross_paper_vs_single_paper() -> None:
    body_vec = [
        {"paper_id": "P1", "unit_id": f"P1:u{i}", "source": "body", "text": f"text {i}", "vec_score": 0.95 - i * 0.01}
        for i in range(4)
    ] + [
        {"paper_id": "P2", "unit_id": "P2:u1", "source": "body", "text": "other paper", "vec_score": 0.70},
    ]
    pool = build_candidate_pool("chondrogenesis mechanism", [], body_vec, [])

    # Cross-paper exploration caps P1 to 2 slots in top-3 so P2 surfaces
    cross = rank_candidate_pool(pool, limit=3, policy=RetrievalPolicy(max_per_paper=2))
    assert [r["paper_id"] for r in cross] == ["P1", "P1", "P2"]

    # Single-paper reading (max_per_paper=None) preserves all top-3 P1 units
    single = rank_candidate_pool(pool, limit=3, policy=RetrievalPolicy(max_per_paper=None))
    assert [r["paper_id"] for r in single] == ["P1", "P1", "P1"]


def test_custom_reranker_seam_ds5_ready() -> None:
    class _ReverseReranker:
        def rerank(self, query: str, candidates: list[dict], *, limit: int) -> list[dict]:
            return list(reversed(candidates))[:limit]

    body_vec = [
        {"paper_id": "P1", "unit_id": "P1:u1", "source": "body", "text": "first", "vec_score": 0.9},
        {"paper_id": "P2", "unit_id": "P2:u2", "source": "body", "text": "second", "vec_score": 0.7},
    ]
    pool = build_candidate_pool("test query", [], body_vec, [])
    ranked = rank_candidate_pool(pool, limit=2, reranker=_ReverseReranker())
    assert [r["unit_id"] for r in ranked] == ["P2:u2", "P1:u1"]


def test_evidence_contract_honest_degradation_for_sectionless_and_hold() -> None:
    sectionless = build_evidence_contract({
        "paper_id": "P1",
        "unit_id": "P1:body:root",
        "source": "body",
        "node_id": "root",
        "structure_path": [],
        "text": "Unheaded letter prose.",
        "page_span": [2, 2],
        "source_block_ids": ["p2:3"],
        "score": 0.8,
        "channels": ["bm25"],
    })
    assert sectionless.evidence_type == "body"
    assert sectionless.status.structure_status == "sectionless"
    assert sectionless.status.asset_status == "not_applicable"
    assert sectionless.status.grounding_status == "page_fallback"
    assert sectionless.pdf_anchor.status == "page_fallback"
    assert sectionless.pdf_anchor.page == 2

    hold_obj = build_evidence_contract({
        "paper_id": "P2",
        "unit_id": "P2:obj:figure:p4:5",
        "source": "object",
        "object_kind": "figure",
        "object_label": "figure:p4:5",
        "caption_text": "Fig. 2 unlinked caption.",
        "quality_hints": ["hold_unmatched_asset"],
        "page_span": [],
        "score": 0.75,
        "channels": ["object_vec"],
    })
    assert hold_obj.evidence_type == "figure"
    assert hold_obj.status.asset_status == "hold"
    assert hold_obj.status.grounding_status == "unresolved"
    assert hold_obj.pdf_anchor.status == "unresolved"


def test_hybrid_search_and_cli_emit_ds1_contract_and_disable_cap_on_scoped_paper(
    tmp_path: Path, capsys
) -> None:
    canonical_test_config(tmp_path, system_dir=".paperforge")
    db_path = get_memory_db_path(tmp_path)
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = get_connection(db_path)
    conn.executescript(CREATE_META + CREATE_PAPERS + CREATE_BODY_UNITS + CREATE_BODY_UNITS_FTS + CREATE_OBJECT_UNITS)
    conn.execute(
        "INSERT INTO papers (zotero_key, title, year, first_author, journal, domain) VALUES (?, ?, ?, ?, ?, ?)",
        ("P1", "Cartilage PEMF Study", "2024", "Lin", "Biomaterials", "Ortho"),
    )
    for idx in range(3):
        uid = f"P1:u{idx}"
        conn.execute(
            """INSERT INTO body_units
               (unit_id, paper_id, section_path, section_path_json, section_level, section_title,
                node_id, unit_text, unit_kind, part_ordinal, page_span_json, block_span_json,
                token_estimate, indexable, veto_reason, quality_hints_json)
               VALUES (?, 'P1', 'Methods', '["Methods"]', 1, 'Methods',
                       'sec:p2:1', ?, 'body', ?, '[2, 2]', '["p2:4"]', 20, 1, '', '[]')""",
            (uid, f"PEMF stimulation chondrogenesis protocol part {idx}.", idx),
        )
        conn.execute(
            """INSERT INTO body_units_fts(rowid, unit_id, paper_id, section_path, unit_text)
               SELECT rowid, unit_id, paper_id, section_path, unit_text
               FROM body_units WHERE unit_id = ?""",
            (uid,),
        )
    conn.commit()
    conn.close()

    with patch("paperforge.embedding.search._vec_search", return_value=[]):
        with patch("paperforge.embedding.search.OpenAICompatibleProvider") as mock_prov:
            mock_prov.return_value.encode_single.return_value = [0.1, 0.2]
            scoped = hybrid_search(tmp_path, "PEMF stimulation chondrogenesis", limit=5, paper_id="P1")
            assert len(scoped) == 3  # single-paper mode disables max_per_paper=2 cap
            first = scoped[0]
            assert first["evidence_type"] == "body"
            assert first["source_block_ids"] == ["p2:4"]
            assert first["pdf_anchor"]["status"] == "page_fallback"
            assert first["pdf_anchor"]["page"] == 2
            assert first["status"]["structure_status"] == "resolved"

    with patch("paperforge.embedding.search._vec_search", return_value=[]):
        with patch("paperforge.embedding.search.OpenAICompatibleProvider") as mock_prov:
            with patch(
                "paperforge.lineage.observe_lineage_papers",
                return_value={"papers": {"P1": {"ocr": "current", "retrieval": "current", "vector": "missing"}}},
            ):
                mock_prov.return_value.encode_single.return_value = [0.1, 0.2]
                rc = cli_main(["--vault", str(tmp_path), "retrieve", "PEMF stimulation", "--deep", "--json"])
                assert rc == 0
                payload = json.loads(capsys.readouterr().out)
                assert payload["ok"] is True
                assert payload["data"]["route_explanation"]["engine"] == "ds1a_r6"
                assert payload["data"]["matches"][0]["evidence_type"] == "body"


def test_detect_mixed_intents_and_boundary_param_matching() -> None:
    assert detect_query_intent("骨关节炎 50 mg 治疗剂量") == "param_cjk"
    assert detect_query_intent("Figure 2 shows 5 mg/mL hydrogel") == "obj_param"

    pool = build_candidate_pool(
        "5 mg dosage",
        [],
        [
            {"paper_id": "P50", "unit_id": "P50:u1", "source": "body", "text": "Patients received 50 mg daily.", "vec_score": 0.85},
            {"paper_id": "PUG", "unit_id": "PUG:u1", "source": "body", "text": "Patients received 5 μg daily.", "vec_score": 0.85},
            {"paper_id": "P5", "unit_id": "P5:u1", "source": "body", "text": "Patients received 5 mg daily.", "vec_score": 0.85},
        ],
        [],
    )
    ranked = rank_candidate_pool(pool, limit=3)
    assert ranked[0]["paper_id"] == "P5"
    assert ranked[0]["score"] > ranked[1]["score"]

    # μg / ug equivalence
    pool_ug = build_candidate_pool(
        "5 μg dose",
        [],
        [
            {"paper_id": "PM", "unit_id": "PM:u1", "source": "body", "text": "Administered 5 mg dose.", "vec_score": 0.85},
            {"paper_id": "PU", "unit_id": "PU:u1", "source": "body", "text": "Administered 5 ug dose.", "vec_score": 0.85},
        ],
        [],
    )
    ranked_ug = rank_candidate_pool(pool_ug, limit=2)
    assert ranked_ug[0]["paper_id"] == "PU"


def test_pagination_offset_with_diversity_cap() -> None:
    body_vec = [
        {"paper_id": "P1", "unit_id": "P1:u1", "source": "body", "text": "alpha 1", "vec_score": 0.95},
        {"paper_id": "P1", "unit_id": "P1:u2", "source": "body", "text": "alpha 2", "vec_score": 0.94},
        {"paper_id": "P1", "unit_id": "P1:u3", "source": "body", "text": "alpha 3", "vec_score": 0.93},
        {"paper_id": "P2", "unit_id": "P2:u1", "source": "body", "text": "beta 1", "vec_score": 0.85},
        {"paper_id": "P3", "unit_id": "P3:u1", "source": "body", "text": "gamma 1", "vec_score": 0.80},
    ]
    pool = build_candidate_pool("alpha beta gamma", [], body_vec, [])
    page1 = rank_candidate_pool(pool, limit=2, offset=0, policy=RetrievalPolicy(max_per_paper=2))
    page2 = rank_candidate_pool(pool, limit=2, offset=2, policy=RetrievalPolicy(max_per_paper=2))
    assert [r["unit_id"] for r in page1] == ["P1:u1", "P1:u2"]
    assert [r["unit_id"] for r in page2] == ["P2:u1", "P3:u1"]
    assert page1[-1]["score"] >= page2[0]["score"]


def test_fts5_safe_query_builder_handles_hyphens_slashes_and_percent(tmp_path: Path) -> None:
    from paperforge.embedding.search import _bm25_search

    db_path = tmp_path / "fts.db"
    conn = get_connection(db_path)
    conn.executescript(CREATE_PAPERS + CREATE_BODY_UNITS + CREATE_BODY_UNITS_FTS)
    conn.execute(
        "INSERT INTO papers (zotero_key, title, year, first_author, journal, domain) VALUES ('P1', 'Study', '2024', 'Lin', 'J', 'Ortho')"
    )
    texts = [
        ("P1:u1", "Re-rupture rate of 8% after VA-4-4 scaffold repair."),
        ("P1:u2", "PLGA 85L/15G copolymer compressive modulus 0.227 MPa."),
    ]
    for idx, (uid, txt) in enumerate(texts):
        conn.execute(
            """INSERT INTO body_units
               (unit_id, paper_id, section_path, section_path_json, section_level, section_title,
                node_id, unit_text, unit_kind, part_ordinal, page_span_json, block_span_json,
                token_estimate, indexable, veto_reason, quality_hints_json)
               VALUES (?, 'P1', 'Results', '["Results"]', 1, 'Results', 's1', ?, 'body', ?, '[1, 1]', '[]', 20, 1, '', '[]')""",
            (uid, txt, idx),
        )
        conn.execute(
            "INSERT INTO body_units_fts(rowid, unit_id, paper_id, section_path, unit_text) SELECT rowid, unit_id, paper_id, section_path, unit_text FROM body_units WHERE unit_id = ?",
            (uid,),
        )
    conn.commit()
    try:
        for q in ("re-rupture 8% VA-4-4", "85L/15G 0.227 MPa"):
            hits = _bm25_search(conn, [q], limit=5)
            assert hits, f"Expected FTS5 hits for {q!r}"
    finally:
        conn.close()


def test_top_k_grounding_resolver_l3_l2_l1_l0_and_held_assets(tmp_path: Path) -> None:
    from paperforge.retrieval import PaperOcrGroundingCache, resolve_hit_grounding

    ocr_root = tmp_path / ".paperforge" / "ocr"
    struct_dir = ocr_root / "P1" / "structure"
    struct_dir.mkdir(parents=True)
    blocks = [
        {"page": 2, "block_id": 1, "page_width": 1000, "page_height": 1000, "role": "body", "bbox": [100, 100, 400, 200], "text": "Unrelated introductory paragraph about sham surgery."},
        {"page": 2, "block_id": 2, "page_width": 1000, "page_height": 1000, "role": "body", "bbox": [100, 300, 450, 450], "text": "Pulsed electromagnetic field 75 Hz improved chondrogenesis markers."},
        {"page": 3, "block_id": 10, "page_width": 1000, "page_height": 1000, "role": "figure_caption", "bbox": [100, 600, 900, 680], "text": "Figure 1. Histology of cartilage repair."},
        {"page": 4, "block_id": 5, "page_width": 1000, "page_height": 1000, "role": "table_caption", "bbox": [100, 100, 900, 160], "text": "Table 1. Cohort outcomes."},
        {"page": 5, "block_id": 20, "page_width": 1000, "page_height": 1000, "role": "figure_caption", "bbox": [100, 420, 500, 470], "text": "Figure 2. Held figure."},
    ]
    (struct_dir / "blocks.structured.jsonl").write_text("\n".join(json.dumps(b) for b in blocks) + "\n", encoding="utf-8")
    (struct_dir / "figure_inventory.json").write_text(
        json.dumps({
            "matched_figures": [{
                "figure_id": "figure_001", "page": 3, "legend_block_id": "10",
                "text": "Figure 1. Histology of cartilage repair.",
                "matched_assets": [{"block_id": 9, "bbox": [150, 200, 850, 580], "page": 3}],
                "asset_block_ids": ["9"], "confidence": 0.94,
            }],
            "held_figures": [{
                "figure_id": "figure_002", "page": 5, "legend_block_id": "20",
                "text": "Figure 2. Held figure.", "bbox": [100, 100, 500, 400],
            }],
        }),
        encoding="utf-8",
    )
    (struct_dir / "table_inventory.json").write_text(
        json.dumps({
            "tables": [{
                "caption_block_id": "5", "page": 4, "caption_text": "Table 1. Cohort outcomes.",
                "asset_block_id": 6, "asset_bbox": [100, 180, 900, 520],
            }]
        }),
        encoding="utf-8",
    )

    cache = PaperOcrGroundingCache()
    # Body hit -> L3_exact selecting block 2 (query-relevant)
    body_hit = {
        "paper_id": "P1", "unit_id": "P1:u1", "source": "body", "page_span": [2, 2],
        "text": "Unrelated introductory paragraph about sham surgery. Pulsed electromagnetic field 75 Hz improved chondrogenesis markers.",
    }
    body_hit.update(resolve_hit_grounding(ocr_root, body_hit, query="75 Hz chondrogenesis", cache=cache))
    c_body = build_evidence_contract(body_hit)
    assert c_body.status.localization_tier == "L3_exact"
    assert c_body.pdf_anchor.page == 2
    assert c_body.pdf_anchor.rects == [[0.1, 0.3, 0.45, 0.45]]

    # Figure hit -> L3_exact (matched)
    fig_hit = {"paper_id": "P1", "unit_id": "P1:obj:figure:p3:10", "source": "object", "object_kind": "figure", "object_label": "Figure 1", "caption_text": "Figure 1. Histology of cartilage repair."}
    fig_hit.update(resolve_hit_grounding(ocr_root, fig_hit, cache=cache))
    c_fig = build_evidence_contract(fig_hit)
    assert c_fig.status.localization_tier == "L3_exact"
    assert c_fig.status.asset_status == "matched"
    assert len(c_fig.pdf_anchor.rects) == 2

    # Held figure -> asset_status="hold" preserved with L3_exact
    held_hit = {"paper_id": "P1", "unit_id": "P1:obj:figure:p5:20", "source": "object", "object_kind": "figure", "object_label": "figure:p5:20", "caption_text": "Figure 2. Held figure."}
    held_hit.update(resolve_hit_grounding(ocr_root, held_hit, cache=cache))
    c_held = build_evidence_contract(held_hit)
    assert c_held.status.asset_status == "hold"
    assert c_held.status.localization_tier == "L3_exact"

    # Table hit -> L3_exact
    tbl_hit = {"paper_id": "P1", "unit_id": "P1:obj:table:p4:5", "source": "object", "object_kind": "table", "object_label": "Table 1", "caption_text": "Table 1. Cohort outcomes."}
    tbl_hit.update(resolve_hit_grounding(ocr_root, tbl_hit, cache=cache))
    c_tbl = build_evidence_contract(tbl_hit)
    assert c_tbl.status.localization_tier == "L3_exact"
    assert c_tbl.pdf_anchor.page == 4

    # Object without OCR files -> L2_page fallback via :p6:12
    no_ocr_obj = {"paper_id": "MISSING", "unit_id": "MISSING:obj:figure:p6:12", "source": "object", "object_kind": "figure", "object_label": "Figure 3", "caption_text": "Figure 3"}
    no_ocr_obj.update(resolve_hit_grounding(ocr_root, no_ocr_obj, cache=cache))
    c_no_ocr = build_evidence_contract(no_ocr_obj)
    assert c_no_ocr.status.localization_tier == "L2_page"
    assert c_no_ocr.pdf_anchor.page == 6

    # Section-only -> L1_section
    c_sec = build_evidence_contract({"paper_id": "P1", "unit_id": "P1:s", "source": "body", "structure_path": ["Methods"], "text": "x"})
    assert c_sec.status.localization_tier == "L1_section"


def test_standard_retrieve_uses_ds1a_r6_and_batch_invalidation_matches(tmp_path: Path, capsys) -> None:
    from paperforge.services.index_pipeline import batch_check_ocr_invalidated, is_paper_ocr_invalidated

    canonical_test_config(tmp_path, system_dir=".paperforge")
    db_path = get_memory_db_path(tmp_path)
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = get_connection(db_path)
    conn.executescript(CREATE_META + CREATE_PAPERS + CREATE_BODY_UNITS + CREATE_BODY_UNITS_FTS + CREATE_OBJECT_UNITS)
    conn.execute(
        "INSERT INTO papers (zotero_key, title, year, first_author, journal, domain) VALUES ('P1', 'Study', '2024', 'Lin', 'J', 'Ortho')"
    )
    conn.execute(
        """INSERT INTO body_units
           (unit_id, paper_id, section_path, section_path_json, section_level, section_title,
            node_id, unit_text, unit_kind, part_ordinal, page_span_json, block_span_json,
            token_estimate, indexable, veto_reason, quality_hints_json)
           VALUES ('P1:u1', 'P1', 'Methods', '["Methods"]', 1, 'Methods',
                   'sec:p1:1', 'PEMF stimulation protocol.', 'body', 0, '[1, 1]', '["p1:1"]', 15, 1, '', '[]')"""
    )
    conn.execute(
        "INSERT INTO body_units_fts(rowid, unit_id, paper_id, section_path, unit_text) SELECT rowid, unit_id, paper_id, section_path, unit_text FROM body_units"
    )
    conn.commit()
    conn.close()

    batched = batch_check_ocr_invalidated(tmp_path, ["P1", "MISSING_KEY"])
    assert batched["P1"] == is_paper_ocr_invalidated(tmp_path, "P1")
    assert batched["MISSING_KEY"] == is_paper_ocr_invalidated(tmp_path, "MISSING_KEY")

    with patch("paperforge.embedding.get_embed_status", return_value={"healthy": True, "valid_total_chunks": 1, "vector_state": "ready"}):
        with patch("paperforge.embedding.search._vec_search", return_value=[]):
            with patch("paperforge.embedding.search.OpenAICompatibleProvider") as mock_prov:
                with patch(
                    "paperforge.lineage.observe_lineage_papers",
                    return_value={"papers": {"P1": {"ocr": "current", "retrieval": "current", "vector": "missing"}}},
                ):
                    mock_prov.return_value.encode_single.return_value = [0.1, 0.2]
                    rc = cli_main(["--vault", str(tmp_path), "retrieve", "PEMF stimulation", "--json"])
                    assert rc == 0
                    payload = json.loads(capsys.readouterr().out)
                    assert payload["data"]["route_explanation"]["engine"] == "ds1a_r6"
                    m0 = payload["data"]["matches"][0]
                    assert m0["paper_id"] == "P1"
                    assert m0["zotero_key"] == "P1"
                    assert m0["status"]["localization_tier"] == "L2_page"


def test_grounding_strict_exact_vs_candidate_tier(tmp_path: Path) -> None:
    from paperforge.retrieval.evidence import build_evidence_contract
    from paperforge.retrieval.grounding import resolve_hit_grounding

    ocr_root = tmp_path / "ocr"
    sdir = ocr_root / "P_STRICT" / "structure"
    sdir.mkdir(parents=True)
    blocks = [
        {
            "page": 2,
            "block_id": 1,
            "role": "body",
            "page_width": 1000,
            "page_height": 1000,
            "bbox": [100, 100, 450, 200],
            "text": "Daily 75 Hz pulsed electromagnetic stimulation accelerated osteochondral repair in rabbits.",
        },
        {
            "page": 2,
            "block_id": 2,
            "role": "body",
            "page_width": 1000,
            "page_height": 1000,
            "bbox": [100, 220, 450, 320],
            "text": "Daily 75 Hz pulsed electromagnetic stimulation accelerated osteochondral repair in rats.",
        },
    ]
    (sdir / "blocks.structured.jsonl").write_text(
        "\n".join(json.dumps(b) for b in blocks) + "\n", encoding="utf-8"
    )

    # 1. Verbatim unique match -> L3_exact
    hit_exact = {
        "paper_id": "P_STRICT",
        "unit_id": "P_STRICT:u1",
        "source": "body",
        "text": "Daily 75 Hz pulsed electromagnetic stimulation accelerated osteochondral repair in rabbits.",
        "page_span": [2, 2],
    }
    hit_exact.update(resolve_hit_grounding(ocr_root, hit_exact, query="75 Hz rabbits"))
    ev_exact = build_evidence_contract(hit_exact).to_dict()
    assert ev_exact["status"]["grounding_status"] == "exact"
    assert ev_exact["status"]["localization_tier"] == "L3_exact"

    # 2. Ambiguous token-overlap match without verbatim hit -> candidate (L2_page, never L3_exact)
    hit_cand = {
        "paper_id": "P_STRICT",
        "unit_id": "P_STRICT:u2",
        "source": "body",
        "text": "Electromagnetic stimulation at 75 Hz accelerated repair across animal models.",
        "page_span": [2, 2],
    }
    hit_cand.update(resolve_hit_grounding(ocr_root, hit_cand, query="75 Hz"))
    ev_cand = build_evidence_contract(hit_cand).to_dict()
    assert ev_cand["status"]["grounding_status"] == "candidate"
    assert ev_cand["status"]["localization_tier"] == "L2_page"
    assert "candidate_block_grounding" in ev_cand["status"]["quality_hints"]


def test_fc04_duplicate_verbatim_degrades_to_candidate_and_exact_rects_must_verify(
    tmp_path: Path,
) -> None:
    """FC-04: duplicate verbatim blocks degrade to candidate; exact never attaches unverified rects."""
    from paperforge.retrieval import resolve_hit_grounding

    ocr_root = tmp_path / ".paperforge" / "ocr"

    # Case A: Two identical verbatim blocks on page 2 -> must NOT claim L3_exact
    sdir_dup = ocr_root / "P_DUP" / "structure"
    sdir_dup.mkdir(parents=True, exist_ok=True)
    dup_text = "Daily 75 Hz pulsed electromagnetic stimulation accelerated osteochondral repair in rabbits."
    (sdir_dup / "blocks.structured.jsonl").write_text(
        "\n".join(
            [
                json.dumps(
                    {
                        "page": 2,
                        "block_id": 1,
                        "role": "body",
                        "page_width": 1000,
                        "page_height": 1000,
                        "bbox": [100, 100, 450, 200],
                        "text": dup_text,
                    }
                ),
                json.dumps(
                    {
                        "page": 2,
                        "block_id": 2,
                        "role": "body",
                        "page_width": 1000,
                        "page_height": 1000,
                        "bbox": [100, 300, 450, 400],
                        "text": dup_text,
                    }
                ),
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    hit_dup = {
        "paper_id": "P_DUP",
        "unit_id": "P_DUP:u1",
        "source": "body",
        "text": dup_text,
        "page_span": [2, 2],
    }
    hit_dup.update(resolve_hit_grounding(ocr_root, hit_dup, query="75 Hz rabbits"))
    ev_dup = build_evidence_contract(hit_dup).to_dict()
    assert ev_dup["status"]["grounding_status"] == "candidate"
    assert ev_dup["status"]["localization_tier"] == "L2_page"

    # Case B: One exact verbatim block + one query-only neighbor block (unit_align < 0.85)
    # Exact anchor must keep ONLY the verified exact rect and NOT attach the neighbor rect.
    sdir_rect = ocr_root / "P_RECT" / "structure"
    sdir_rect.mkdir(parents=True, exist_ok=True)
    exact_text = "Pulsed electromagnetic field therapy at 75 Hz significantly increased COL2A1 and SOX9 expression."
    neighbor_text = "75 Hz pulsed electromagnetic field therapy was also noted in supplementary discussion notes about unrelated cytokines."
    (sdir_rect / "blocks.structured.jsonl").write_text(
        "\n".join(
            [
                json.dumps(
                    {
                        "page": 4,
                        "block_id": 1,
                        "role": "body",
                        "page_width": 1000,
                        "page_height": 1000,
                        "bbox": [100, 100, 450, 200],
                        "text": exact_text,
                    }
                ),
                json.dumps(
                    {
                        "page": 4,
                        "block_id": 2,
                        "role": "body",
                        "page_width": 1000,
                        "page_height": 1000,
                        "bbox": [100, 400, 450, 500],
                        "text": neighbor_text,
                    }
                ),
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    hit_rect = {
        "paper_id": "P_RECT",
        "unit_id": "P_RECT:u1",
        "source": "body",
        "text": exact_text,
        "page_span": [4, 4],
    }
    hit_rect.update(resolve_hit_grounding(ocr_root, hit_rect, query="75 Hz pulsed electromagnetic field therapy"))
    ev_rect = build_evidence_contract(hit_rect).to_dict()
    assert ev_rect["status"]["grounding_status"] == "exact"
    assert ev_rect["status"]["localization_tier"] == "L3_exact"
    assert len(ev_rect["pdf_anchor"]["rects"]) == 1
    assert hit_rect["source_block_ids"] == ["p4:1"]
