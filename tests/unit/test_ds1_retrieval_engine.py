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
