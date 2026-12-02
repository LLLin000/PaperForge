"""Wave 4 P1: Permanent Retrieval Quality & Performance Regression Baseline.

Locks Recall@5, strict L3_exact vs candidate grounding, verified vs suspected
citation separation, and bounded latency on a deterministic 6-paper corpus.
"""

from __future__ import annotations

import json
import struct
import time
from pathlib import Path
from unittest.mock import patch

from paperforge.embedding.relations import find_related_papers
from paperforge.embedding.search import hybrid_search
from paperforge.memory.db import get_connection, get_memory_db_path
from paperforge.memory.schema import (
    CREATE_BODY_UNITS,
    CREATE_BODY_UNITS_FTS,
    CREATE_META,
    CREATE_OBJECT_UNITS,
    CREATE_PAPERS,
    CREATE_VEC_BODY_META,
    CREATE_VEC_OBJECTS_META,
)
from paperforge.retrieval.evidence import build_evidence_contract
from paperforge.retrieval.grounding import PaperOcrGroundingCache, _resolve_body_grounding
from tests.conftest import canonical_test_config


def _pack_f32(vals: list[float]) -> bytes:
    return struct.pack(f"<{len(vals)}f", *vals)


def _seed_regression_vault(vault: Path) -> bool:
    """Create a 6-paper deterministic corpus. Returns True if sqlite_vec is active."""
    canonical_test_config(vault)
    ocr_root = vault / ".paperforge" / "ocr"
    ocr_root.mkdir(parents=True, exist_ok=True)

    db_path = get_memory_db_path(vault)
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = get_connection(db_path)
    vec_enabled = False
    try:
        conn.execute(CREATE_META)
        conn.execute(CREATE_PAPERS)
        conn.execute(CREATE_BODY_UNITS)
        conn.execute(CREATE_BODY_UNITS_FTS)
        conn.execute(CREATE_OBJECT_UNITS)
        try:
            import sqlite_vec  # type: ignore

            conn.enable_load_extension(True)
            sqlite_vec.load(conn)
            conn.execute("CREATE VIRTUAL TABLE IF NOT EXISTS vec_body USING vec0(embedding float[4])")
            conn.execute("CREATE VIRTUAL TABLE IF NOT EXISTS vec_objects USING vec0(embedding float[4])")
            conn.execute(CREATE_VEC_BODY_META)
            conn.execute(CREATE_VEC_OBJECTS_META)
            vec_enabled = True
        except Exception:
            vec_enabled = False

        papers = [
            ("P_PEMF1", "smith2024", "Pulsed Electromagnetic Field Cartilage Repair", "Smith, Jane", "2024", "Osteoarthritis", "10.1016/j.joca.2024.01.005", "PEMF"),
            ("P_PEMF2", "lee2025", "75 Hz PEMF Clinical Trial in Knee Osteoarthritis", "Lee, Tom", "2025", "Osteoarthritis", "10.1016/j.joca.2025.02.011", "PEMF"),
            ("P_SUSP", "chen2025", "Electromagnetic Stimulation Review", "Chen, Wei", "2025", "Bioelectromagnetics", "10.1002/bem.22501", "PEMF"),
            ("P_HYDRO", "wang2023", "Piezoelectric Hydrogel Chondrogenesis", "Wang, Li", "2023", "Biomaterials", "10.1016/j.biomaterials.2023.122001", "Hydrogel"),
            ("P_FIG", "garcia2024", "Meta-Analysis of VAS Pain Outcomes", "Garcia, Ana", "2024", "Pain", "10.1097/j.pain.2024.0001", "Clinical"),
            ("P_NOISE", "doe2020", "Astrophysics Magnetosphere Survey", "Doe, John", "2020", "Astrophysics", "10.1086/astro.2020.01", "Physics"),
        ]
        for key, cite, title, author, year, journal, doi, domain in papers:
            conn.execute(
                "INSERT INTO papers (zotero_key, citation_key, title, first_author, year, journal, doi, domain, ocr_status) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'done')",
                (key, cite, title, author, year, journal, doi, domain),
            )
            pdir = ocr_root / key / "structure"
            pdir.mkdir(parents=True, exist_ok=True)
            (ocr_root / key / "meta.json").write_text(json.dumps({"ocr_status": "done", "page_count": 6}), encoding="utf-8")

        body_rows = [
            ("P_PEMF1", "P_PEMF1:b1", "Methods", "Pulsed electromagnetic field therapy at 75 Hz and 2.0 mT promoted articular cartilage repair and chondrogenesis (n = 48, p < 0.01).", "[1, 1]", '["p1:1"]', [1.0, 0.0, 0.0, 0.0]),
            ("P_PEMF2", "P_PEMF2:b1", "Results", "Daily 75 Hz 2.0 mT stimulation for 15 min/day significantly reduced knee osteoarthritis pain.", "[2, 2]", '["p2:2"]', [0.92, 0.39, 0.0, 0.0]),
            ("P_PEMF2", "P_PEMF2:ref1", "References", "1. Smith J. Pulsed Electromagnetic Field Cartilage Repair. doi:10.1016/j.joca.2024.01.005", "[5, 5]", '["p5:1"]', [0.85, 0.52, 0.0, 0.0]),
            ("P_SUSP", "P_SUSP:b1", "Discussion", "Recent protocols by Smith (2024) reported positive chondrogenic outcomes.", "[3, 3]", '["p3:1"]', [0.80, 0.60, 0.0, 0.0]),
            ("P_HYDRO", "P_HYDRO:b1", "Results", "Piezoelectric hydrogel scaffolds accelerated chondrogenesis in rabbit cartilage defects.", "[2, 2]", '["p2:1"]', [0.70, 0.0, 0.71, 0.0]),
            ("P_NOISE", "P_NOISE:b1", "Introduction", "Solar wind interactions in the outer magnetosphere.", "[1, 1]", '["p1:1"]', [0.0, 0.0, 0.0, 1.0]),
        ]
        for idx, (pid, uid, sec, txt, pspan, sbids, vec) in enumerate(body_rows, start=1):
            conn.execute(
                "INSERT INTO body_units (unit_id, paper_id, section_path, section_path_json, node_id, unit_text, page_span_json, block_span_json, token_estimate, indexable, veto_reason, quality_hints_json) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, '', '[]')",
                (uid, pid, sec, json.dumps([sec]), f"n{idx}", txt, pspan, sbids, len(txt.split())),
            )
            conn.execute(
                "INSERT INTO body_units_fts (rowid, unit_id, paper_id, section_path, unit_text) VALUES (?, ?, ?, ?, ?)",
                (idx, uid, pid, sec, txt),
            )
            if vec_enabled:
                conn.execute("INSERT INTO vec_body (rowid, embedding) VALUES (?, ?)", (idx, _pack_f32(vec)))
                conn.execute(
                    "INSERT INTO vec_body_meta (rowid, paper_id, chunk_index, unit_id, text) VALUES (?, ?, ?, ?, ?)",
                    (idx, pid, 0, uid, txt),
                )

        # Structured OCR blocks for P_PEMF1 (for strict L3_exact vs candidate grounding check)
        (ocr_root / "P_PEMF1" / "structure" / "blocks.structured.jsonl").write_text(
            "\n".join(
                [
                    json.dumps({
                        "block_id": 1,
                        "page": 1,
                        "page_width": 1000.0,
                        "page_height": 1000.0,
                        "bbox": [100, 120, 480, 200],
                        "role": "body",
                        "text": "Pulsed electromagnetic field therapy at 75 Hz and 2.0 mT promoted articular cartilage repair and chondrogenesis (n = 48, p < 0.01).",
                    }),
                    json.dumps({
                        "block_id": 2,
                        "page": 1,
                        "page_width": 1000.0,
                        "page_height": 1000.0,
                        "bbox": [100, 220, 480, 300],
                        "role": "body",
                        "text": "Control sham coils were unpowered throughout the 4-week study period.",
                    }),
                ]
            )
            + "\n",
            encoding="utf-8",
        )
        # Reference item for P_PEMF2 -> P_PEMF1 (verified citation)
        (ocr_root / "P_PEMF2" / "structure" / "blocks.structured.jsonl").write_text(
            json.dumps({
                "block_id": "p5:1",
                "page": 5,
                "bbox": [60, 400, 500, 430],
                "role": "reference_item",
                "text": "1. Smith J. Pulsed Electromagnetic Field Cartilage Repair. doi:10.1016/j.joca.2024.01.005",
            })
            + "\n",
            encoding="utf-8",
        )

        # Object unit (forest plot) for P_FIG
        conn.execute(
            "INSERT INTO object_units (unit_id, paper_id, section_path, node_id, section_path_json, object_kind, object_label, caption_text, page_span_json, block_span_json) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                "P_FIG:fig:2",
                "P_FIG",
                "Results",
                "n_fig2",
                '["Results"]',
                "figure",
                "Fig. 2",
                "Forest plot of VAS pain scores across PEMF trials.",
                "[4, 4]",
                '["p4:1"]',
            ),
        )
        if vec_enabled:
            conn.execute("INSERT INTO vec_objects (rowid, embedding) VALUES (?, ?)", (1, _pack_f32([0.6, 0.8, 0.0, 0.0])))
            conn.execute(
                "INSERT INTO vec_objects_meta (rowid, paper_id, chunk_index, unit_id, text) VALUES (?, ?, ?, ?, ?)",
                (1, "P_FIG", 0, "P_FIG:fig:2", "Fig. 2: Forest plot of VAS pain scores across PEMF trials."),
            )

        conn.execute("INSERT OR REPLACE INTO meta (key, value) VALUES ('embed_dim', '4')")
        conn.commit()
    finally:
        conn.close()
    return vec_enabled


def test_p1_retrieval_quality_and_latency_baseline(tmp_path: Path) -> None:
    """Verify Recall@5, grounding strictness, citation semantics, and <250ms latency."""
    vec_enabled = _seed_regression_vault(tmp_path)

    queries = [
        ("general", "chondrogenesis cartilage repair", "P_PEMF1"),
        ("param", "75 Hz 2.0 mT", "P_PEMF1"),
        ("object", "forest plot VAS pain", "P_FIG"),
    ]
    if vec_enabled:
        queries.append(("cjk", "脉冲电磁场 修复 关节软骨", "P_PEMF1"))

    class _StubEmbedder:
        def encode_single(self, q: str) -> list[float]:
            if "forest" in q or "VAS" in q:
                return [0.6, 0.8, 0.0, 0.0]
            return [1.0, 0.0, 0.0, 0.0]

    latencies_ms: list[float] = []
    with patch("paperforge.embedding.search.resolve_embedding_provider", return_value=_StubEmbedder()):
        for _kind, q, expected_pid in queries:
            t0 = time.perf_counter()
            hits = hybrid_search(tmp_path, q, limit=5)
            dt_ms = (time.perf_counter() - t0) * 1000.0
            latencies_ms.append(dt_ms)
            assert hits, f"Expected hits for query {q!r}"
            hit_pids = [h.get("paper_id") for h in hits]
            assert expected_pid in hit_pids, f"{expected_pid} missing from top-5 for {q!r}: {hit_pids}"

    assert max(latencies_ms) < 250.0, f"Regression latency exceeded 250ms: {latencies_ms}"

    # Strict L3_exact vs candidate grounding gate
    ocr_root = tmp_path / ".paperforge" / "ocr"
    g_cache = PaperOcrGroundingCache()
    exact_hit = {
        "paper_id": "P_PEMF1",
        "unit_id": "P_PEMF1:b1",
        "source": "body",
        "node_id": "n1",
        "structure_path": ["Methods"],
        "text": "Pulsed electromagnetic field therapy at 75 Hz and 2.0 mT promoted articular cartilage repair and chondrogenesis (n = 48, p < 0.01).",
        "page_span": [1, 1],
        "source_block_ids": ["p1:1"],
        "score": 0.95,
        "channels": ["bm25"],
    }
    exact_g = _resolve_body_grounding(ocr_root, exact_hit, "75 Hz cartilage repair", g_cache)
    assert exact_g["pdf_anchor"]["grounding_tier"] == "exact"

    cand_hit = {
        "paper_id": "P_PEMF1",
        "unit_id": "P_PEMF1:b1",
        "source": "body",
        "node_id": "n1",
        "structure_path": ["Methods"],
        "text": "In this protocol, articular cartilage repair and chondrogenesis were promoted by 75 Hz and 2.0 mT pulsed electromagnetic field therapy.",
        "page_span": [1, 1],
        "source_block_ids": [],
        "score": 0.78,
        "channels": ["bm25"],
    }
    cand_g = _resolve_body_grounding(ocr_root, cand_hit, "cartilage repair 75 Hz", g_cache)
    assert cand_g["pdf_anchor"]["grounding_tier"] == "candidate"
    assert cand_g["pdf_anchor"]["status"] == "candidate"

    ev_cand = build_evidence_contract({**cand_hit, **cand_g})
    assert ev_cand.status.localization_tier == "L2_page"
    assert ev_cand.status.grounding_status == "candidate"

    # Strict verified vs suspected_citation relation baseline
    rel = find_related_papers(tmp_path, "P_PEMF1", limit=10)
    by_key = {r["zotero_key"]: r for r in rel.get("related", [])}
    assert by_key["P_PEMF2"]["primary_type"] == "citation"
    assert by_key["P_PEMF2"]["signals"]["citation_confidence"] == "verified"
    assert "suspected_citation" in by_key["P_SUSP"]["relation_types"]
    assert "citation" not in by_key["P_SUSP"]["relation_types"]
    assert by_key["P_SUSP"]["signals"]["citation_confidence"] == "suspected"
