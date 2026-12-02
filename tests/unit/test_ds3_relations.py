"""Unit & integration tests for DS-3 (Related Papers & Bridge Evidence)."""

from __future__ import annotations

import json
import struct
from pathlib import Path

import pytest

from paperforge.cli import main as cli_main
from paperforge.embedding.relations import find_related_papers
from paperforge.memory.db import get_connection, get_memory_db_path
from paperforge.memory.schema import (
    CREATE_BODY_UNITS,
    CREATE_BODY_UNITS_FTS,
    CREATE_META,
    CREATE_OBJECT_UNITS,
    CREATE_PAPERS,
)
from paperforge.retrieval.relations import (
    compute_normalized_centroid,
    cosine_similarity_unit,
    detect_citation_mention,
    l2_distance_to_cosine,
    score_and_build_relation_graph,
)
from tests.conftest import canonical_test_config


def _pack_f32(vals: list[float]) -> bytes:
    return struct.pack(f"<{len(vals)}f", *vals)


def test_compute_normalized_centroid_and_cosine() -> None:
    b1 = _pack_f32([1.0, 0.0, 0.0])
    b2 = _pack_f32([0.0, 1.0, 0.0])
    centroid = compute_normalized_centroid([b1, b2])
    assert len(centroid) == 3
    assert pytest.approx(sum(x * x for x in centroid), rel=1e-5) == 1.0
    assert pytest.approx(centroid[0], rel=1e-5) == pytest.approx(centroid[1], rel=1e-5)
    assert cosine_similarity_unit(centroid, centroid) == pytest.approx(1.0, rel=1e-5)
    assert cosine_similarity_unit(centroid, [0.0, 0.0, 1.0]) == pytest.approx(0.0, abs=1e-6)


def test_l2_distance_to_cosine() -> None:
    assert l2_distance_to_cosine(0.0) == pytest.approx(1.0, rel=1e-6)
    assert l2_distance_to_cosine(0.64) == pytest.approx(1.0 - 0.64 * 0.64 / 2.0, rel=1e-5)
    assert l2_distance_to_cosine(1.41421356) == pytest.approx(0.0, abs=1e-6)
    assert l2_distance_to_cosine(2.5) == 0.0


def test_detect_citation_mention_doi_author_title_and_negative() -> None:
    assert detect_citation_mention(
        target_title="Pulsed electromagnetic field therapy in cartilage repair",
        target_doi="10.1016/j.joca.2024.01.005",
        target_first_author="Smith, Jane",
        target_year=2024,
        candidate_texts=["See https://doi.org/10.1016/j.joca.2024.01.005 for details."],
    )
    assert detect_citation_mention(
        target_title="Short",
        target_doi="",
        target_first_author="Jane Smith",
        target_year=2024,
        candidate_texts=["As previously shown by Smith et al. (2024), 75 Hz improved healing."],
    )
    assert detect_citation_mention(
        target_title="Pulsed electromagnetic field therapy in cartilage repair",
        target_doi="",
        target_first_author="Unknown",
        target_year=1999,
        candidate_texts=["We build upon Pulsed Electromagnetic Field Therapy in Cartilage Repair."],
    )
    assert not detect_citation_mention(
        target_title="Pulsed electromagnetic field therapy in cartilage repair",
        target_doi="10.1016/j.joca.2024.01.005",
        target_first_author="Smith, Jane",
        target_year=2024,
        candidate_texts=["Completely unrelated paper on astrophysics by Doe (2019)."],
    )


def test_score_and_build_relation_graph_hybrid_and_citation_boost() -> None:
    center = {
        "zotero_key": "CENTER01",
        "citation_key": "smith2024",
        "title": "PEMF Cartilage Repair",
        "year": 2024,
        "journal": "Osteoarthritis",
        "first_author": "Smith, Jane",
        "domain": "cartilage",
        "collections": ["PEMF"],
    }
    candidates = [
        {
            "zotero_key": "REL_CIT",
            "citation_key": "lee2025",
            "title": "Follow-up PEMF Trial",
            "year": 2025,
            "journal": "Osteoarthritis",
            "first_author": "Lee, Tom",
            "domain": "cartilage",
            "collections": ["PEMF"],
            "semantic_sim": 0.72,
            "cites_center": True,
            "cited_by_center": False,
            "bridge_evidence": [{"unit_id": "REL_CIT:u1", "text": "Smith 2024 used 75 Hz."}],
        },
        {
            "zotero_key": "REL_SEM",
            "citation_key": "wang2023",
            "title": "Chondrogenesis Hydrogel",
            "year": 2023,
            "journal": "Biomaterials",
            "first_author": "Wang, Li",
            "domain": "cartilage",
            "collections": [],
            "semantic_sim": 0.78,
            "cites_center": False,
            "cited_by_center": False,
            "bridge_evidence": [],
        },
    ]

    graph = score_and_build_relation_graph(center=center, candidates=candidates, limit=5)
    assert graph["center"]["zotero_key"] == "CENTER01"
    assert len(graph["related"]) == 2
    assert graph["related"][0]["zotero_key"] == "REL_CIT"
    assert "citation" in graph["related"][0]["relation_types"]
    assert graph["summary"]["citation_edges"] == 1
    assert len(graph["graph"]["nodes"]) == 3
    assert len(graph["graph"]["edges"]) == 2


def test_find_related_papers_and_cli_integration(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    vault = tmp_path / "vault"
    vault.mkdir()
    canonical_test_config(vault)
    db_path = get_memory_db_path(vault)
    db_path.parent.mkdir(parents=True, exist_ok=True)

    conn = get_connection(db_path)
    try:
        conn.executescript(
            f"""
            {CREATE_META}
            {CREATE_PAPERS}
            {CREATE_BODY_UNITS}
            {CREATE_BODY_UNITS_FTS}
            {CREATE_OBJECT_UNITS}
            """
        )
        conn.execute(
            """INSERT INTO papers(
                   zotero_key, citation_key, title, year, doi, journal,
                   first_author, abstract, domain, collections_json
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                "KEY_CENTER",
                "smith2024",
                "Pulsed electromagnetic field stimulation for cartilage repair",
                2024,
                "10.1000/pemf.2024",
                "Bone Research",
                "Smith, Jane",
                "We evaluated 75 Hz pulsed electromagnetic field stimulation.",
                "musculoskeletal",
                '["PEMF"]',
            ),
        )
        conn.execute(
            """INSERT INTO papers(
                   zotero_key, citation_key, title, year, doi, journal,
                   first_author, abstract, domain, collections_json
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                "KEY_PEER",
                "chen2025",
                "Electromagnetic stimulation parameters in chondrocyte regeneration",
                2025,
                "10.1000/pemf.2025",
                "Bone Research",
                "Chen, Wei",
                "Follow-up study on pulsed electromagnetic field stimulation.",
                "musculoskeletal",
                '["PEMF"]',
            ),
        )
        conn.execute(
            """INSERT INTO body_units(
                   unit_id, paper_id, section_path, section_path_json, section_level,
                   section_title, node_id, unit_text, unit_kind, part_ordinal,
                   page_span_json, block_span_json, token_estimate, indexable,
                   veto_reason, quality_hints_json
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                "KEY_CENTER:u1",
                "KEY_CENTER",
                "Introduction",
                '["Introduction"]',
                1,
                "Introduction",
                "sec_intro",
                "Pulsed electromagnetic field stimulation promotes cartilage repair.",
                "body",
                0,
                "[1, 1]",
                '["p1:1"]',
                16,
                1,
                "",
                "[]",
            ),
        )
        conn.execute(
            """INSERT INTO body_units(
                   unit_id, paper_id, section_path, section_path_json, section_level,
                   section_title, node_id, unit_text, unit_kind, part_ordinal,
                   page_span_json, block_span_json, token_estimate, indexable,
                   veto_reason, quality_hints_json
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                "KEY_PEER:u1",
                "KEY_PEER",
                "Methods",
                '["Methods"]',
                1,
                "Methods",
                "sec_methods",
                "Following Smith (2024) and 10.1000/pemf.2024, we applied pulsed electromagnetic field stimulation.",
                "body",
                0,
                "[2, 2]",
                '["p2:3"]',
                20,
                1,
                "",
                "[]",
            ),
        )
        conn.execute("INSERT INTO body_units_fts(body_units_fts) VALUES('rebuild')")
        conn.commit()
    finally:
        conn.close()

    for key, text in (
        ("KEY_CENTER", "Pulsed electromagnetic field stimulation promotes cartilage repair."),
        ("KEY_PEER", "Following Smith (2024) and 10.1000/pemf.2024, we applied pulsed electromagnetic field stimulation."),
    ):
        pdir = vault / ".paperforge" / "ocr" / key
        pdir.mkdir(parents=True, exist_ok=True)
        (pdir / "fulltext.md").write_text(f"<!-- page 2 -->\n# Methods\n{text}\n", encoding="utf-8")

    res = find_related_papers(vault, "KEY_CENTER", limit=5, mode="bm25")
    assert res["center"]["zotero_key"] == "KEY_CENTER"
    assert len(res["related"]) == 1
    peer = res["related"][0]
    assert peer["zotero_key"] == "KEY_PEER"
    assert "citation" in peer["relation_types"]
    assert peer["signals"]["cites_center"] is True
    assert len(peer["bridge_evidence"]) >= 1
    bridge = peer["bridge_evidence"][0]
    assert bridge["pdf_anchor"]["page"] == 2
    assert bridge["status"]["localization_tier"] in ("L2_page", "L3_exact", "L1_section", "L0_unresolved")

    with pytest.raises(LookupError):
        find_related_papers(vault, "DOES_NOT_EXIST")

    rc = cli_main(["--vault", str(vault), "related", "KEY_CENTER", "--mode", "bm25", "--json"])
    assert rc == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["ok"] is True
    assert payload["command"] == "related"
    assert payload["data"]["related"][0]["zotero_key"] == "KEY_PEER"
