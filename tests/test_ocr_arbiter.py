"""Unit & contract tests for the Layer 2 Neuro-Symbolic OCR Arbiter."""

from __future__ import annotations

import json
import shutil
from pathlib import Path
from typing import Any

import pytest

from paperforge.worker.ocr_arbiter import (
    DEFAULT_MODELS_DIR,
    HybridOCRArbiter,
    NoOpArbiter,
    _BUNDLE_CACHE,
    create_ocr_arbiter,
    resolve_arbiter_mode,
)
from paperforge.worker.ocr_document import DocumentStructure
from paperforge.worker.ocr_figures import _cluster_semantic_page_assets, build_figure_inventory
from paperforge.worker.ocr_object_writeback import apply_object_writebacks
from paperforge.worker.ocr_post_match_normalize import post_match_normalize


class _StubArbiter:
    """Deterministic stub arbiter for testing all 4 seam contracts without I/O."""

    def __init__(
        self,
        *,
        mode: str = "hybrid",
        same_figure_map: dict[tuple[str, str], float] | None = None,
        caption_match_map: dict[tuple[str, str], float] | None = None,
        inner_text_map: dict[str, float] | None = None,
        role_decisions: list[dict[str, Any]] | None = None,
    ) -> None:
        self.mode = mode
        self.has_vision = True
        self._same = same_figure_map or {}
        self._cap = caption_match_map or {}
        self._inner = inner_text_map or {}
        self._role_decisions = role_decisions or []
        self.events: list[dict[str, Any]] = []

    def score_same_figure_pair(
        self, page: int, asset_a: dict, asset_b: dict, page_blocks: list[dict]
    ) -> float | None:
        a, b = str(asset_a.get("block_id")), str(asset_b.get("block_id"))
        return self._same.get((a, b), self._same.get((b, a)))

    def score_caption_match_group(
        self, page: int, legend: dict, asset_blocks: list[dict], page_blocks: list[dict]
    ) -> float | None:
        lid = str(legend.get("block_id"))
        vals = [self._cap[(lid, str(a.get("block_id")))] for a in asset_blocks if (lid, str(a.get("block_id"))) in self._cap]
        return sum(vals) / len(vals) if vals else None

    def score_inner_text_ownership(
        self, page: int, text_block: dict, figure: dict, page_blocks: list[dict]
    ) -> float | None:
        return self._inner.get(str(text_block.get("block_id")))

    def arbitrate_ambiguous_roles(self, structured_blocks: list[dict]) -> list[dict[str, Any]]:
        applied = []
        for spec in self._role_decisions:
            for b in structured_blocks:
                if str(b.get("block_id")) == str(spec["block_id"]):
                    ev = dict(spec, applied=(self.mode == "hybrid"))
                    self.events.append(ev)
                    applied.append(ev)
                    if self.mode == "hybrid":
                        b["role"] = spec["new_role"]
                        b["role_source"] = "ocr_arbiter_hybrid"
        return applied

    def record_shadow_event(self, event: dict[str, Any]) -> None:
        self.events.append(event)

    def drain_shadow_events(self) -> list[dict[str, Any]]:
        out = list(self.events)
        self.events.clear()
        return out

    def close(self) -> None:
        pass


# ── Mode & bundle integrity tests ──


def test_resolve_arbiter_mode_variants(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("PAPERFORGE_OCR_ARBITER", raising=False)
    assert resolve_arbiter_mode() == "hybrid"
    assert resolve_arbiter_mode("off") == "off"
    assert resolve_arbiter_mode("0") == "off"
    assert resolve_arbiter_mode("shadow") == "shadow"
    assert resolve_arbiter_mode("hybrid") == "hybrid"

    monkeypatch.setenv("PAPERFORGE_OCR_ARBITER", "shadow")
    assert resolve_arbiter_mode() == "shadow"
    assert isinstance(create_ocr_arbiter(mode="off"), NoOpArbiter)


def test_shipped_model_bundle_loads_and_verifies_sha256() -> None:
    manifest_path = DEFAULT_MODELS_DIR / "manifest.json"
    assert manifest_path.is_file()
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    assert manifest["schema_version"] == 1
    assert manifest["total_size_kb"] < 2048.0  # strict <2 MB budget

    arb = create_ocr_arbiter(mode="hybrid", allow_onnx=False)
    try:
        assert isinstance(arb, HybridOCRArbiter)
        assert arb.mode == "hybrid"
        assert arb.has_vision is False  # pure-NumPy geom fallback when ONNX disabled
    finally:
        arb.close()


def test_corrupt_heads_checksum_fails_closed_to_noop(tmp_path: Path) -> None:
    shutil.copytree(DEFAULT_MODELS_DIR, tmp_path / "models")
    models_dir = tmp_path / "models"
    # Tamper with manifest SHA-256 for heads archive
    mf_path = models_dir / "manifest.json"
    mf = json.loads(mf_path.read_text(encoding="utf-8"))
    mf["files"]["ocr_arbiter_heads.npz"]["sha256"] = "0" * 64
    mf_path.write_text(json.dumps(mf), encoding="utf-8")

    _BUNDLE_CACHE.clear()
    arb = create_ocr_arbiter(mode="hybrid", models_dir=models_dir)
    try:
        assert isinstance(arb, NoOpArbiter)
    finally:
        arb.close()
        _BUNDLE_CACHE.clear()


def test_corrupt_onnx_checksum_degrades_to_geom_only(tmp_path: Path) -> None:
    shutil.copytree(DEFAULT_MODELS_DIR, tmp_path / "models")
    models_dir = tmp_path / "models"
    mf_path = models_dir / "manifest.json"
    mf = json.loads(mf_path.read_text(encoding="utf-8"))
    mf["files"]["mobilenetv3_small_s16.onnx"]["sha256"] = "f" * 64
    mf_path.write_text(json.dumps(mf), encoding="utf-8")

    _BUNDLE_CACHE.clear()
    arb = create_ocr_arbiter(mode="hybrid", models_dir=models_dir, allow_onnx=True)
    try:
        assert isinstance(arb, HybridOCRArbiter)
        assert arb.mode == "hybrid"
        assert arb.has_vision is False
    finally:
        arb.close()
        _BUNDLE_CACHE.clear()


def test_real_bundle_geom_fallback_scores_all_three_pair_seams() -> None:
    arb = create_ocr_arbiter(mode="hybrid", allow_onnx=False)
    try:
        a1 = {"block_id": "1", "page": 3, "raw_label": "image", "role": "figure_asset", "bbox": [100, 100, 500, 400], "page_width": 1200, "page_height": 1600, "text": ""}
        a2 = {"block_id": "2", "page": 3, "raw_label": "image", "role": "figure_asset", "bbox": [520, 100, 920, 400], "page_width": 1200, "page_height": 1600, "text": ""}
        cap = {"block_id": "3", "page": 3, "raw_label": "figure_title", "role": "figure_caption", "bbox": [100, 420, 920, 500], "page_width": 1200, "page_height": 1600, "text": "Figure 1. Representative immunohistochemistry staining across groups."}
        axis = {"block_id": "4", "page": 3, "raw_label": "text", "role": "body_paragraph", "bbox": [70, 200, 98, 260], "page_width": 1200, "page_height": 1600, "text": "Voltage (mV)"}
        blocks = [a1, a2, cap, axis]

        p_same = arb.score_same_figure_pair(3, a1, a2, blocks)
        p_cap = arb.score_caption_match_group(3, cap, [a1, a2], blocks)
        p_inner = arb.score_inner_text_ownership(
            3, axis, {"figure_id": "figure_1", "page": 3, "matched_assets": [a1, a2]}, blocks
        )
        assert p_same is not None and 0.0 <= p_same <= 1.0
        assert p_cap is not None and 0.0 <= p_cap <= 1.0
        assert p_inner is not None and 0.0 <= p_inner <= 1.0
        assert p_same > 0.5  # side-by-side panels with tiny gap
        assert p_cap > 0.5  # formal Figure 1 caption directly below assets
    finally:
        arb.close()


# ── Seam 1: Post-match ambiguous role arbitration ──


def test_seam1_real_model_shadow_vs_hybrid_and_bio_guard() -> None:
    blocks_base = [
        {
            "block_id": "1", "page": 1, "raw_label": "paragraph_title", "role": "section_heading",
            "seed_role": "section_heading", "bbox": [100, 100, 600, 140], "page_width": 1200, "page_height": 1600,
            "text": "3. Results",
        },
        {
            "block_id": "2", "page": 3, "raw_label": "paragraph_title", "role": "unknown_structural",
            "seed_role": "subsection_heading", "bbox": [100, 200, 620, 235], "page_width": 1200, "page_height": 1600,
            "text": "3.2. Hypoxia-induced cellular apoptosis",
            "span_metadata": {"relative_font_size": 1.15, "is_bold": True},
        },
        {
            "block_id": "3", "page": 3, "raw_label": "text", "role": "unknown_structural",
            "seed_role": "body_paragraph", "bbox": [100, 260, 1050, 420], "page_width": 1200, "page_height": 1600,
            "text": "To investigate whether hypoxia modulates apoptotic signaling in primary hepatocytes, we measured caspase-3 cleavage and mitochondrial membrane potential across all four experimental cohorts using flow cytometry.",
        },
        {
            "block_id": "4", "page": 10, "raw_label": "text", "role": "unknown_structural",
            "seed_role": "body_paragraph", "bbox": [100, 1200, 1050, 1340], "page_width": 1200, "page_height": 1600,
            "text": "Jane Doe received the Ph.D. degree in biomedical engineering from Stanford University in 2018. Her research interests include medical imaging.",
        },
    ]

    # Shadow mode: zero mutation
    shadow_blocks = [dict(b) for b in blocks_base]
    arb_shadow = create_ocr_arbiter(mode="shadow", allow_onnx=False)
    try:
        events_shadow = arb_shadow.arbitrate_ambiguous_roles(shadow_blocks)
        assert shadow_blocks[1]["role"] == "unknown_structural"
        assert shadow_blocks[2]["role"] == "unknown_structural"
        assert shadow_blocks[3]["role"] == "unknown_structural"
        assert all(ev["applied"] is False for ev in events_shadow)
    finally:
        arb_shadow.close()

    # Hybrid mode: rescues unknown heading & prose, respects Bio Guard on block 4
    hybrid_blocks = [dict(b) for b in blocks_base]
    arb_hybrid = create_ocr_arbiter(mode="hybrid", allow_onnx=False)
    try:
        arb_hybrid.arbitrate_ambiguous_roles(hybrid_blocks)
        assert hybrid_blocks[1]["role"] == "subsection_heading"
        assert hybrid_blocks[2]["role"] == "body_paragraph"
        assert hybrid_blocks[3]["role"] == "unknown_structural"  # Bio Guard blocked flip
    finally:
        arb_hybrid.close()


def test_seam1_post_match_normalize_inventory_claim_outranks_arbiter() -> None:
    """Layer 1 inventory claims must always outrank Layer 2 Seam 1 edits."""
    rows = [
        {
            "block_id": "10", "page": 2, "raw_label": "figure_title", "role": "figure_caption",
            "seed_role": "figure_caption", "bbox": [100, 500, 900, 560], "page_width": 1200, "page_height": 1600,
            "text": "Figure 1 shows the architecture.",
        },
        {
            "block_id": "11", "page": 2, "raw_label": "text", "role": "unknown_structural",
            "seed_role": "subsection_heading", "bbox": [100, 600, 500, 635], "page_width": 1200, "page_height": 1600,
            "text": "2.1. Dataset Preparation",
        },
    ]
    fig_inv = {
        "matched_figures": [
            {"figure_id": "figure_1", "page": 2, "legend_block_id": "10", "matched_assets": []}
        ]
    }
    stub = _StubArbiter(
        mode="hybrid",
        role_decisions=[
            {"seam": "seam1_role", "block_id": "10", "old_role": "figure_caption", "new_role": "body_paragraph"},
            {"seam": "seam1_role", "block_id": "11", "old_role": "unknown_structural", "new_role": "subsection_heading"},
        ],
    )
    out_rows, _ = post_match_normalize(
        rows,
        fig_inv,
        {"tables": []},
        document_structure=DocumentStructure(),
        arbiter=stub,
    )
    by_id = {r["block_id"]: r for r in out_rows}
    # Block 10 was claimed by figure_inventory -> _reassert_claimed_roles restores figure_caption!
    assert by_id["10"]["role"] == "figure_caption"
    # Block 11 was unclaimed unknown_structural -> rescued cleanly!
    assert by_id["11"]["role"] == "subsection_heading"


# ── Seam 3: Multi-panel asset clustering ──


def test_seam3_cluster_semantic_veto_and_rescue() -> None:
    a1 = {"block_id": "a1", "page": 2, "raw_label": "image", "role": "figure_asset", "bbox": [100, 100, 500, 400]}
    a2 = {"block_id": "a2", "page": 2, "raw_label": "image", "role": "figure_asset", "bbox": [520, 100, 920, 400]}
    # By Layer 1 rule: h_gap=20 <= 40 -> merged into 1 cluster
    assert len(_cluster_semantic_page_assets([a1, a2], [a1, a2], 1200.0, 1600.0)) == 1

    # Shadow veto: still 1 cluster, but event recorded
    stub_shadow = _StubArbiter(mode="shadow", same_figure_map={("a1", "a2"): 0.08})
    clusters_shadow = _cluster_semantic_page_assets([a1, a2], [a1, a2], 1200.0, 1600.0, arbiter=stub_shadow)
    assert len(clusters_shadow) == 1
    assert any(e["action"] == "veto_merge" and e["applied"] is False for e in stub_shadow.events)

    # Hybrid veto: split into 2 distinct figure clusters!
    stub_hybrid = _StubArbiter(mode="hybrid", same_figure_map={("a1", "a2"): 0.08})
    clusters_hybrid = _cluster_semantic_page_assets([a1, a2], [a1, a2], 1200.0, 1600.0, arbiter=stub_hybrid)
    assert len(clusters_hybrid) == 2

    # Hybrid rescue: wider gap (120px > 40px rule threshold), no text separator, high p_same -> merged!
    a3 = {"block_id": "a3", "page": 2, "raw_label": "image", "role": "figure_asset", "bbox": [620, 100, 1020, 400]}
    assert len(_cluster_semantic_page_assets([a1, a3], [a1, a3], 1200.0, 1600.0)) == 2
    stub_rescue = _StubArbiter(mode="hybrid", same_figure_map={("a1", "a3"): 0.91})
    assert len(_cluster_semantic_page_assets([a1, a3], [a1, a3], 1200.0, 1600.0, arbiter=stub_rescue)) == 1


# ── Seam 2: Orthogonal caption matching on multi-figure pages ──


def test_seam2_multifigure_caption_veto_and_late_fusion() -> None:
    blocks = [
        {"block_id": "a1", "page": 4, "raw_label": "image", "role": "figure_asset", "bbox": [80, 100, 540, 420], "page_width": 1200, "page_height": 1600, "text": ""},
        {"block_id": "a2", "page": 4, "raw_label": "image", "role": "figure_asset", "bbox": [660, 100, 1120, 420], "page_width": 1200, "page_height": 1600, "text": ""},
        {"block_id": "c1", "page": 4, "raw_label": "figure_title", "role": "figure_caption", "bbox": [80, 435, 540, 500], "page_width": 1200, "page_height": 1600, "text": "Figure 1. Left column experimental results."},
        {"block_id": "c2", "page": 4, "raw_label": "figure_title", "role": "figure_caption", "bbox": [660, 435, 1120, 500], "page_width": 1200, "page_height": 1600, "text": "Figure 2. Right column validation curves."},
    ]
    stub = _StubArbiter(
        mode="hybrid",
        same_figure_map={("a1", "a2"): 0.05},
        caption_match_map={
            ("c1", "a1"): 0.95,
            ("c1", "a2"): 0.05,
            ("c2", "a2"): 0.94,
            ("c2", "a1"): 0.04,
        },
    )
    inv = build_figure_inventory(blocks, page_width=1200, arbiter=stub)
    by_fig = {m["figure_number"]: m for m in inv["matched_figures"]}
    assert by_fig[1]["asset_block_ids"] == ["a1"]
    assert by_fig[2]["asset_block_ids"] == ["a2"]
    assert "arbiter_late_fusion" in by_fig[1]["match_score"]["evidence"]


# ── Seam 4: Inner-text ownership evidence contract (AGENTS.md Rules 3 & 4) ──


def test_seam4_inner_text_veto_body_swallow_and_rescue_axis_label() -> None:
    asset = {
        "block_id": "a1", "page": 10, "raw_label": "image", "role": "figure_asset",
        "bbox": [100, 100, 900, 700], "page_width": 1200, "page_height": 1600, "text": "",
    }
    swallowed_body = {
        "block_id": "b17", "page": 10, "raw_label": "text", "role": "body_paragraph",
        "bbox": [120, 520, 880, 660], "page_width": 1200, "page_height": 1600,
        "text": "As demonstrated in our secondary cohort analysis, serum lactate levels normalized within six hours after resuscitation across all enrolled ICU patients.",
    }
    axis_label = {
        "block_id": "b8", "page": 10, "raw_label": "text", "role": "body_paragraph",
        # 52px left of asset x0=100 -> misses Layer 1 side-adjacent 40px cutoff, rescued by Seam 4!
        "bbox": [18, 260, 48, 340], "page_width": 1200, "page_height": 1600,
        "text": "Voltage (mV)",
    }
    formal_cap = {
        "block_id": "c2", "page": 10, "raw_label": "text", "role": "body_paragraph",
        "bbox": [100, 710, 900, 750], "page_width": 1200, "page_height": 1600,
        "text": "Figure 2. Electrophysiological recordings.",
    }

    def _make_fig_inv() -> dict[str, Any]:
        return {
            "matched_figures": [
                {
                    "figure_id": "figure_1",
                    "page": 10,
                    "cluster_bbox": [100, 100, 900, 700],
                    "matched_assets": [dict(asset)],
                    "asset_block_ids": ["a1"],
                }
            ]
        }

    # Shadow mode: b17 still swallowed by contained rule, b8 not claimed, events recorded
    blocks_shadow = [dict(asset), dict(swallowed_body), dict(axis_label), dict(formal_cap)]
    stub_shadow = _StubArbiter(
        mode="shadow",
        inner_text_map={"b17": 0.05, "b8": 0.91, "c2": 0.99},
    )
    apply_object_writebacks(
        structured_blocks=blocks_shadow,
        figure_inventory=_make_fig_inv(),
        table_inventory={"tables": []},
        arbiter=stub_shadow,
    )
    by_id_s = {b["block_id"]: b for b in blocks_shadow}
    assert by_id_s["b17"]["role"] == "figure_inner_text"
    assert by_id_s["b8"]["role"] == "body_paragraph"
    assert any(e["action"] == "veto_contained_swallow" and e["applied"] is False for e in stub_shadow.events)
    assert any(e["action"] == "rescue_inner_text" and e["applied"] is False for e in stub_shadow.events)

    # Hybrid mode: b17 rescued back to body, b8 claimed with ownership evidence, c2 protected!
    blocks_hybrid = [dict(asset), dict(swallowed_body), dict(axis_label), dict(formal_cap)]
    fig_inv_h = _make_fig_inv()
    stub_hybrid = _StubArbiter(
        mode="hybrid",
        inner_text_map={"b17": 0.05, "b8": 0.91, "c2": 0.99},
    )
    apply_object_writebacks(
        structured_blocks=blocks_hybrid,
        figure_inventory=fig_inv_h,
        table_inventory={"tables": []},
        arbiter=stub_hybrid,
    )
    by_id_h = {b["block_id"]: b for b in blocks_hybrid}
    assert by_id_h["b17"]["role"] == "body_paragraph"
    assert "_object_owner_id" not in by_id_h["b17"]
    assert by_id_h["b8"]["role"] == "figure_inner_text"
    assert by_id_h["b8"]["_object_owner_id"] == "figure_1"
    assert by_id_h["b8"]["_object_association_reason"] == "arbiter_inner_text"
    assert "b8" in fig_inv_h["matched_figures"][0]["associated_text_block_ids"]
    # Formal caption c2 must NEVER be swallowed as inner_text
    assert by_id_h["c2"]["role"] == "body_paragraph"
    assert "_object_owner_id" not in by_id_h["c2"]


def test_seam4_never_claims_noise_page_number_and_seam1_guards_boilerplate() -> None:
    """Regression from 56-paper independent holdout audit:
    - Seam 4 must never claim page numbers / headers with role='noise' as inner_text.
    - Seam 1 must never promote Keywords / email / publisher boilerplate to heading.
    """
    asset = {
        "block_id": "a1", "page": 24, "raw_label": "image", "role": "figure_asset",
        "bbox": [100, 120, 900, 700], "page_width": 1200, "page_height": 1600, "text": "",
    }
    page_num = {
        "block_id": "p24", "page": 24, "raw_label": "number", "role": "noise",
        "bbox": [820, 60, 900, 95], "page_width": 1200, "page_height": 1600,
        "text": "Page 24",
    }
    blocks = [dict(asset), dict(page_num)]
    fig_inv = {
        "matched_figures": [
            {"figure_id": "figure_2", "page": 24, "cluster_bbox": [100, 120, 900, 700], "matched_assets": [dict(asset)], "asset_block_ids": ["a1"]}
        ]
    }
    stub = _StubArbiter(mode="hybrid", inner_text_map={"p24": 0.99})
    apply_object_writebacks(structured_blocks=blocks, figure_inventory=fig_inv, table_inventory={"tables": []}, arbiter=stub)
    assert blocks[1]["role"] == "noise"
    assert "_object_owner_id" not in blocks[1]

    # Seam 1 boilerplate / Keywords / email guard
    role_blocks = [
        {"block_id": "1", "page": 1, "raw_label": "paragraph_title", "role": "unknown_structural", "bbox": [100, 100, 900, 130], "page_width": 1200, "page_height": 1600, "text": "Keywords: total hip arthroplasty; preoperative planning"},
        {"block_id": "2", "page": 10, "raw_label": "text", "role": "unknown_structural", "bbox": [100, 200, 900, 230], "page_width": 1200, "page_height": 1600, "text": "• Matthew S. Harkey, PhD (harkeym1@msu.edu)"},
        {"block_id": "3", "page": 9, "raw_label": "paragraph_title", "role": "unknown_structural", "bbox": [100, 300, 900, 340], "page_width": 1200, "page_height": 1600, "text": "Submit your next manuscript to BioMed Central and take full advantage of:"},
    ]
    arb = create_ocr_arbiter(mode="hybrid", allow_onnx=False)
    try:
        arb.arbitrate_ambiguous_roles(role_blocks)
        assert all(b["role"] == "unknown_structural" for b in role_blocks)
    finally:
        arb.close()


def test_pdf_native_style_authority_heading_rescue_and_hierarchy() -> None:
    """PDF native typography (span_signature) drives missed-heading rescue & H1/H2/H3 hierarchy."""
    blocks = [
        # Frontmatter spaced Abstract + ARTICLE INFO
        {"block_id": "f1", "page": 1, "raw_label": "paragraph_title", "role": "section_heading", "bbox": [50, 100, 200, 120], "page_width": 1200, "page_height": 1600, "text": "ARTICLE INFO", "span_signature": {"font_size_median": 7.0, "font_family_norm": "CharisSIL", "bold": False, "italic": False}},
        {"block_id": "f2", "page": 1, "raw_label": "paragraph_title", "role": "section_heading", "bbox": [250, 100, 450, 120], "page_width": 1200, "page_height": 1600, "text": "A B S T R A C T", "span_signature": {"font_size_median": 7.0, "font_family_norm": "CharisSIL", "bold": False, "italic": False}},
        # Body paragraphs establishing 8.0pt CharisSIL regular baseline
        {"block_id": "b1", "page": 2, "raw_label": "text", "role": "body_paragraph", "bbox": [80, 200, 560, 340], "page_width": 1200, "page_height": 1600, "text": "Nanocomposite hydrogels were prepared via ionic cross-linking under ambient temperature and characterized by dynamic light scattering and FTIR spectroscopy.", "span_signature": {"font_size_median": 8.0, "font_family_norm": "CharisSIL", "bold": False, "italic": False}},
        {"block_id": "b2", "page": 2, "raw_label": "text", "role": "body_paragraph", "bbox": [80, 360, 560, 500], "page_width": 1200, "page_height": 1600, "text": "All experimental measurements were performed in triplicate and expressed as mean plus or minus standard deviation with statistical significance set at p less than 0.05.", "span_signature": {"font_size_median": 8.0, "font_family_norm": "CharisSIL", "bold": False, "italic": False}},
        # Existing H2 subsection establishing CharisSIL-Italic style
        {"block_id": "h2a", "page": 3, "raw_label": "paragraph_title", "role": "subsection_heading", "bbox": [80, 120, 520, 145], "page_width": 1200, "page_height": 1600, "text": "2.2. Synthesis of nanoparticles", "span_signature": {"font_size_median": 8.0, "font_family_norm": "CharisSIL-Italic", "bold": False, "italic": True}},
        # Missed numbered heading labeled raw_label="text" -> body_paragraph, but matching CharisSIL-Italic!
        {"block_id": "h2b", "page": 3, "raw_label": "text", "role": "body_paragraph", "bbox": [80, 420, 540, 450], "page_width": 1200, "page_height": 1600, "text": "2.3. Preparation of chitosan chloride composites", "span_signature": {"font_size_median": 8.0, "font_family_norm": "CharisSIL-Italic", "bold": False, "italic": True}},
        # Inverted H3 heading with huge 16pt SimHei font (2.0x body!) -> must calibrate to H1 section_heading!
        {"block_id": "h1_inv", "page": 4, "raw_label": "paragraph_title", "role": "sub_subsection_heading", "bbox": [80, 100, 300, 140], "page_width": 1200, "page_height": 1600, "text": "目录", "span_signature": {"font_size_median": 16.0, "font_family_norm": "SimHei", "bold": False, "italic": False}},
        # Display formula & formula number stuck at unknown_structural
        {"block_id": "eq1", "page": 4, "raw_label": "display_formula", "role": "unknown_structural", "bbox": [100, 300, 700, 360], "page_width": 1200, "page_height": 1600, "text": "$$ \\nabla \\cdot \\sigma = 0 $$"},
        {"block_id": "eqn1", "page": 4, "raw_label": "formula_number", "role": "unknown_structural", "bbox": [720, 315, 760, 345], "page_width": 1200, "page_height": 1600, "text": "(1)"},
    ]
    arb = create_ocr_arbiter(mode="hybrid", allow_onnx=False)
    try:
        arb.arbitrate_ambiguous_roles(blocks)
    finally:
        arb.close()

    by_id = {b["block_id"]: b for b in blocks}
    assert by_id["f1"]["role"] == "frontmatter_noise"
    assert by_id["f2"]["role"] == "abstract_heading"
    assert by_id["h2b"]["role"] == "subsection_heading"
    assert by_id["h1_inv"]["role"] == "section_heading"
    assert by_id["eq1"]["role"] == "display_formula" and by_id["eq1"]["render_default"] is True
    assert by_id["eqn1"]["role"] == "formula_number" and by_id["eqn1"]["render_default"] is False


def test_p0_chinese_table_micro_label_split_caption_and_bio_prune() -> None:
    """Verify P0 blind spots: Chinese table routing, Fig5.a micro-labels, AJR split captions, and bio prune."""
    from paperforge.worker.ocr_bio import post_ref_bio_cleanup, prune_figure_inventory_after_bio
    from paperforge.worker.ocr_roles import assign_block_role

    # 1. Chinese "表 1" with raw_label="figure_title" routes deterministically to table_caption
    assign = assign_block_role(
        {"block_id": "t1", "page": 5, "raw_label": "figure_title", "text": "表 1 AI 组和 2D 组术前一般资料比较", "bbox": [100, 100, 600, 140]},
        page_blocks=[],
    )
    assert assign.role == "table_caption"

    # 2. Sub-panel micro-labels (Fig5.a/b) excluded when full Fig 5 caption exists; AJR split caption merged
    blocks = [
        {"block_id": "a1", "page": 9, "raw_label": "image", "role": "figure_asset", "bbox": [80, 100, 500, 400], "page_width": 1200, "page_height": 1600, "text": ""},
        {"block_id": "m1", "page": 9, "raw_label": "figure_title", "role": "figure_caption", "bbox": [100, 410, 180, 430], "page_width": 1200, "page_height": 1600, "text": "Fig5.a"},
        {"block_id": "c5", "page": 9, "raw_label": "figure_title", "role": "figure_caption", "bbox": [80, 450, 900, 510], "page_width": 1200, "page_height": 1600, "text": "Fig 5. (a) Use of baicalein as adjunct therapy with standard regimen."},
        {"block_id": "a3", "page": 3, "raw_label": "image", "role": "figure_asset", "bbox": [80, 100, 540, 400], "page_width": 1200, "page_height": 1600, "text": ""},
        {"block_id": "c3a", "page": 3, "raw_label": "figure_title", "role": "figure_caption", "bbox": [80, 420, 540, 450], "page_width": 1200, "page_height": 1600, "text": "Fig. 3—MRI-gross anatomic correlation in coronal plane."},
        {"block_id": "c3b", "page": 3, "raw_label": "figure_title", "role": "figure_caption", "bbox": [80, 458, 540, 510], "page_width": 1200, "page_height": 1600, "text": "A and B, Coronal oblique fast-spin proton density image (A) and macroscopic section (B)."},
    ]
    inv = build_figure_inventory(blocks, page_width=1200)
    unm_ids = {str(u.get("block_id")) for u in inv["unmatched_legends"]}
    assert "m1" not in unm_ids
    assert "c3b" not in unm_ids
    fig3 = next(m for m in inv["matched_figures"] if m["figure_number"] == 3)
    assert "A and B, Coronal oblique" in fig3["text"]

    # 3. Post-ref bio cleanup prunes figure_caption_candidate author bios from unmatched_legends
    bio_block = {
        "block_id": "bio1", "page": 11, "role": "figure_caption_candidate", "zone": "",
        "text": "Yang Liu received his Ph.D. degree from Peking University in 2018. He is now a postdoctoral research fellow at the University of Connecticut.",
    }
    fig_inv = {"matched_figures": [], "ambiguous_figures": [], "held_figures": [], "unmatched_legends": [bio_block]}
    post_ref_bio_cleanup(fig_inv, [bio_block], ref_start_page=10)
    prune_figure_inventory_after_bio(fig_inv)
    assert bio_block["role"] == "backmatter_body"
    assert fig_inv["unmatched_legends"] == []


def test_document_blueprint_chrome_formula_connectors_and_body_style_sharing() -> None:
    """Layer 0 DocumentBlueprint detects repeating chrome, formula connectors, and shares body style."""
    from paperforge.worker.ocr_blueprint import build_document_blueprint

    blocks = [
        # Repeating rotated watermark across 4 pages -> deterministic noise
        {"block_id": "w1", "page": 1, "raw_label": "aside_text", "role": "unknown_structural", "bbox": [10, 400, 35, 1100], "page_width": 1200, "page_height": 1600, "text": "Journal of Orthopaedic Translation 42 (2023) 73-81"},
        {"block_id": "w2", "page": 2, "raw_label": "aside_text", "role": "unknown_structural", "bbox": [10, 400, 35, 1100], "page_width": 1200, "page_height": 1600, "text": "Journal of Orthopaedic Translation 42 (2023) 73-81"},
        {"block_id": "w3", "page": 3, "raw_label": "aside_text", "role": "unknown_structural", "bbox": [10, 400, 35, 1100], "page_width": 1200, "page_height": 1600, "text": "Journal of Orthopaedic Translation 42 (2023) 73-81"},
        {"block_id": "w4", "page": 4, "raw_label": "aside_text", "role": "unknown_structural", "bbox": [10, 400, 35, 1100], "page_width": 1200, "page_height": 1600, "text": "Journal of Orthopaedic Translation 42 (2023) 73-81"},
        # Formula connector "where" sandwiched between equations -> deterministic body_paragraph
        {"block_id": "eq1", "page": 2, "raw_label": "display_formula", "role": "display_formula", "bbox": [100, 300, 700, 360], "page_width": 1200, "page_height": 1600, "text": "$$ a = b + c $$"},
        {"block_id": "conn1", "page": 2, "raw_label": "text", "role": "unknown_structural", "bbox": [100, 370, 180, 395], "page_width": 1200, "page_height": 1600, "text": "where"},
        # Body paragraphs (10pt Times) & distinct caption style (8pt Helvetica)
        {"block_id": "b1", "page": 2, "raw_label": "text", "role": "body_paragraph", "bbox": [100, 500, 1000, 620], "page_width": 1200, "page_height": 1600, "text": "Biomechanical loading significantly enhanced chondrocyte proliferation and matrix synthesis in all experimental groups across time points.", "span_signature": {"font_size_median": 10.0, "font_family_norm": "Times", "bold": False, "italic": False}},
        {"block_id": "cap1", "page": 3, "raw_label": "figure_title", "role": "figure_caption", "bbox": [100, 600, 1000, 660], "page_width": 1200, "page_height": 1600, "text": "Figure 1. Representative histology staining of articular cartilage at 4 weeks.", "span_signature": {"font_size_median": 8.0, "font_family_norm": "Helvetica", "bold": False, "italic": False}},
        # Inline body mention masquerading as figure_caption in 10pt Times body font!
        {"block_id": "fake_cap", "page": 3, "raw_label": "figure_title", "role": "figure_caption_candidate", "bbox": [100, 700, 1000, 780], "page_width": 1200, "page_height": 1600, "text": "Fig. 6(a) presents Zeta potential measurements of an aqueous suspension across pH levels.", "span_signature": {"font_size_median": 10.0, "font_family_norm": "Times", "bold": False, "italic": False}},
    ]
    bp = build_document_blueprint(blocks)
    assert (1, "w1") in bp.repeating_chrome_keys
    assert (4, "w4") in bp.repeating_chrome_keys
    assert (2, "conn1") in bp.formula_connector_keys
    assert bp.caption_style_distinct_from_body is True
    assert bp.is_body_prose_masquerading_as_caption(blocks[-1]) is True
    assert bp.is_body_prose_masquerading_as_caption(blocks[-2]) is False

    arb = create_ocr_arbiter(mode="hybrid", allow_onnx=False)
    try:
        arb.arbitrate_ambiguous_roles(blocks)
    finally:
        arb.close()

    by_id = {b["block_id"]: b for b in blocks}
    assert by_id["w1"]["role"] == "noise"
    assert by_id["w4"]["role"] == "noise"
    assert by_id["conn1"]["role"] == "body_paragraph"
    assert by_id["fake_cap"]["role"] == "body_paragraph"


def test_phase2_solvers_micro_icons_asset_head_and_multitable_bipartite() -> None:
    """Verify Phase 2: Correlation Clustering, Optimal Bipartite Table Matching,
    Cross-Page Completeness, Micro-Icon filter, and Asset Semantic head."""
    from paperforge.worker.ocr_blueprint import build_document_blueprint
    from paperforge.worker.ocr_pairing_solver import (
        plan_cross_page_completeness_matches,
        solve_correlation_clustering,
        solve_optimal_bipartite_assignment,
    )
    from paperforge.worker.ocr_tables import build_table_inventory

    # 1. Correlation clustering prevents single-edge false bridge between 2 distinct 2-panel figures
    clusters = solve_correlation_clustering(
        4,
        {
            (0, 1): 0.92,
            (2, 3): 0.94,
            (1, 2): 0.85,  # single false bridge
            (0, 2): 0.08,
            (0, 3): 0.05,
            (1, 3): 0.10,
        },
    )
    assert clusters == [[0, 1], [2, 3]]

    # 2. Optimal bipartite assignment resolves 3-table same-page deadlock (Table I/II/III)
    tbl_blocks = [
        {"block_id": "c1", "page": 5, "raw_label": "figure_title", "role": "table_caption", "bbox": [80, 80, 900, 120], "page_width": 1200, "page_height": 1600, "text": "Table I Demographic data"},
        {"block_id": "t1", "page": 5, "raw_label": "table", "role": "table_html", "bbox": [80, 130, 900, 350], "page_width": 1200, "page_height": 1600, "text": "<table><tr><td>A</td></tr></table>"},
        {"block_id": "c2", "page": 5, "raw_label": "figure_title", "role": "table_caption", "bbox": [80, 420, 900, 460], "page_width": 1200, "page_height": 1600, "text": "Table II Univariate results"},
        {"block_id": "t2", "page": 5, "raw_label": "table", "role": "table_html", "bbox": [80, 470, 900, 720], "page_width": 1200, "page_height": 1600, "text": "<table><tr><td>B</td></tr></table>"},
        {"block_id": "c3", "page": 5, "raw_label": "figure_title", "role": "table_caption", "bbox": [80, 780, 900, 820], "page_width": 1200, "page_height": 1600, "text": "Table III Multivariate regression"},
        {"block_id": "t3", "page": 5, "raw_label": "table", "role": "table_html", "bbox": [80, 830, 900, 1100], "page_width": 1200, "page_height": 1600, "text": "<table><tr><td>C</td></tr></table>"},
    ]
    tinv = build_table_inventory(tbl_blocks, arbiter=_StubArbiter(mode="hybrid"))
    assert len(tinv["tables"]) == 3
    assert len(tinv["unmatched_captions"]) == 0
    by_cap = {t["caption_block_id"]: t["asset_block_id"] for t in tinv["tables"]}
    assert by_cap == {"c1": "t1", "c2": "t2", "c3": "t3"}

    # 3. Cross-page completeness closes trailing figure page gap
    plans = plan_cross_page_completeness_matches(
        matched_figures=[{"figure_number": 1, "page": 3}],
        unmatched_legends=[{"block_id": "l2", "page": 8, "text": "Figure 2. Comprehensive qRT-PCR expression profiles across all cohorts."}],
        unmatched_assets=[{"block_id": "a2", "page": 9, "bbox": [100, 100, 900, 800], "page_width": 1200, "page_height": 1600}],
        extract_figure_number=lambda s: 2 if "2" in s else None,
    )
    assert len(plans) == 1 and plans[0][0]["block_id"] == "l2" and plans[0][1][0]["block_id"] == "a2"

    # 4. Blueprint micro-icon filter + real Asset Semantic head
    icon_blk = {"block_id": "ic1", "page": 1, "raw_label": "image", "role": "media_asset", "bbox": [120, 350, 150, 380], "page_width": 1200, "page_height": 1600, "text": ""}
    big_fig = {"block_id": "fg1", "page": 4, "raw_label": "image", "role": "figure_asset", "bbox": [100, 100, 1000, 750], "page_width": 1200, "page_height": 1600, "text": ""}
    bp = build_document_blueprint([icon_blk, big_fig])
    assert (1, "ic1") in bp.non_figure_icon_keys
    assert (4, "fg1") not in bp.non_figure_icon_keys

    arb = create_ocr_arbiter(mode="hybrid", allow_onnx=False)
    try:
        probs = arb.score_assets_real_figure_batch(4, [big_fig], [big_fig], total_pages=10)
        assert probs is not None and len(probs) == 1 and 0.0 <= probs[0] <= 1.0
    finally:
        arb.close()


def test_cross_page_figure_asset_page_never_pollutes_legend_page() -> None:
    """Regression for 3ZVVGILX p8: when a figure's assets live on p7 and its
    continuation legend lives on p8 (page=8, legend_page=8, asset_pages=[7]),
    neither _inventory_claimed_roles, write_back_figure_roles, nor
    apply_object_writebacks/tag_figure_contained_text may overwrite p8 blocks
    sharing the same block_id or falling inside p7's cluster_bbox.
    """
    from paperforge.worker.ocr_figures import write_back_figure_roles
    from paperforge.worker.ocr_post_match_normalize import _inventory_claimed_roles

    blocks = [
        {
            "block_id": "11", "page": 7, "raw_label": "image", "role": "media_asset",
            "bbox": [100, 100, 1000, 1200], "page_width": 1200, "page_height": 1600, "text": "",
        },
        {
            "block_id": "2", "page": 8, "raw_label": "paragraph_title", "role": "figure_caption",
            "bbox": [110, 200, 300, 225], "page_width": 1200, "page_height": 1600,
            "text": "Figure 3. Continued",
        },
        {
            "block_id": "11", "page": 8, "raw_label": "paragraph_title", "role": "subsection_heading",
            "bbox": [110, 700, 600, 730], "page_width": 1200, "page_height": 1600,
            "text": "Fabrication and evaluation of 3D scaffolds",
        },
        {
            "block_id": "12", "page": 8, "raw_label": "text", "role": "body_paragraph",
            "bbox": [110, 740, 760, 1150], "page_width": 1200, "page_height": 1600,
            "text": "To achieve integrated remodeling of cartilage and subchondral bone, we designed a scaffold.",
        },
    ]
    fig_inv = {
        "matched_figures": [
            {
                "figure_id": "figure_3",
                "page": 8,
                "legend_page": 8,
                "legend_block_id": "2",
                "asset_pages": [7],
                "asset_block_ids": ["11"],
                "cluster_bbox": [100, 100, 1000, 1200],
                "matched_assets": [
                    {"block_id": "11", "page": 7, "bbox": [100, 100, 1000, 1200]},
                ],
            }
        ]
    }

    claimed, _ = _inventory_claimed_roles(blocks, fig_inv, {"tables": []})
    assert claimed.get((7, "11")) == "figure_asset"
    assert claimed.get((8, "2")) == "figure_caption"
    assert (8, "11") not in claimed

    write_back_figure_roles(fig_inv, blocks)
    by_pk = {(b["page"], b["block_id"]): b for b in blocks}
    assert by_pk[(7, "11")]["role"] == "figure_asset"
    assert by_pk[(8, "11")]["role"] == "subsection_heading"

    apply_object_writebacks(
        structured_blocks=blocks,
        figure_inventory=fig_inv,
        table_inventory={"tables": []},
    )
    assert by_pk[(7, "11")]["_object_owner_id"] == "figure_3"
    assert by_pk[(8, "11")]["role"] == "subsection_heading"
    assert "_object_owner_id" not in by_pk[(8, "11")]
    assert by_pk[(8, "12")]["role"] == "body_paragraph"
    assert "_object_owner_id" not in by_pk[(8, "12")]


def test_batch2_vector_layout_citations_viterbi_and_split_paragraphs() -> None:
    from paperforge.worker.ocr_blueprint import (
        build_document_blueprint,
        build_page_vector_layout_from_drawings,
    )
    from paperforge.worker.ocr_pairing_solver import plan_cross_page_completeness_matches

    # 1. PDF native vector layout: header rule, three-line table band, horizontal separator
    drawings = [
        {"rect": (50.0, 60.0, 550.0, 61.0)},    # header separator rule (y=0.075)
        {"rect": (60.0, 200.0, 540.0, 201.0)},  # table top rule (y=0.25)
        {"rect": (60.0, 230.0, 540.0, 231.0)},  # table header mid rule (y=0.288)
        {"rect": (60.0, 420.0, 540.0, 421.0)},  # table bottom rule (y=0.525)
        {"rect": (50.0, 740.0, 550.0, 741.0)},  # footer rule (y=0.925)
    ]
    vl = build_page_vector_layout_from_drawings(page=3, drawings=drawings, page_w=600.0, page_h=800.0)
    assert vl.header_rule_y is not None and 0.07 <= vl.header_rule_y <= 0.08
    assert vl.footer_rule_y is not None and 0.92 <= vl.footer_rule_y <= 0.93
    assert vl.is_above_header_rule((0.1, 0.03, 0.5, 0.06))
    assert vl.is_below_footer_rule((0.1, 0.94, 0.5, 0.97))
    assert len(vl.three_line_table_bands) == 1
    assert vl.count_h_rules_in_box((0.1, 0.24, 0.9, 0.53)) == 3
    assert vl.overlaps_table_band((0.1, 0.25, 0.9, 0.52))
    assert vl.has_separator_between((0.1, 0.10, 0.9, 0.22), (0.1, 0.55, 0.9, 0.70))

    # 2. In-text citation anchors + 1D Viterbi macro zones + split paragraph continuation
    body_sig = {"font_size_median": 10.0, "font_family_norm": "times", "bold": False, "italic": False}
    blocks = [
        {"block_id": "t0", "page": 1, "raw_label": "doc_title", "role": "paper_title", "bbox": [80, 80, 900, 140], "text": "Novel Scaffold Design"},
        {"block_id": "a0", "page": 1, "raw_label": "paragraph_title", "role": "unknown_structural", "bbox": [80, 180, 300, 210], "text": "Lay Summary"},
        {"block_id": "a1", "page": 1, "raw_label": "abstract", "role": "abstract_body", "bbox": [80, 220, 900, 360], "span_signature": body_sig, "text": "This study investigates scaffold mechanics in detail across cohorts."},
        {"block_id": "h1", "page": 2, "raw_label": "paragraph_title", "role": "section_heading", "bbox": [80, 100, 300, 130], "text": "Introduction"},
        {"block_id": "b1", "page": 2, "raw_label": "text", "role": "body_paragraph", "bbox": [80, 150, 900, 400], "span_signature": body_sig, "text": "As shown in Fig. 2 and Table 1, the biomechanical stiffness increased significantly across all groups and"},
        {"block_id": "img1", "page": 2, "raw_label": "image", "role": "figure_asset", "bbox": [80, 420, 900, 900], "text": ""},
        {"block_id": "b2", "page": 3, "raw_label": "text", "role": "body_paragraph", "bbox": [80, 120, 900, 350], "span_signature": body_sig, "text": "remained stable over 12 weeks of cyclic physiological loading in vivo."},
        {"block_id": "r0", "page": 5, "raw_label": "paragraph_title", "role": "reference_heading", "bbox": [80, 100, 300, 130], "text": "References"},
        {"block_id": "r1", "page": 5, "raw_label": "reference_content", "role": "reference_item", "bbox": [80, 140, 900, 200], "text": "1. Smith et al. Nature 2023; 10:1-8."},
    ]
    bp = build_document_blueprint(blocks)
    assert bp.first_fig_mention_page(2) == 2
    assert bp.first_table_mention_page(1) == 2
    assert bp.macro_zone_for(blocks[0]) == "FRONTMATTER"
    assert bp.macro_zone_for(blocks[2]) == "ABSTRACT"
    assert bp.macro_zone_for(blocks[4]) == "BODY"
    assert bp.macro_zone_for(blocks[8]) == "REFERENCES"
    assert bp.split_continuation_prev.get((3, "b2")) == (2, "b1")

    # 3. Citation-anchor cross-page completeness resolves non-adjacent gap
    plans = plan_cross_page_completeness_matches(
        matched_figures=[{"figure_number": 1, "page": 2}],
        unmatched_legends=[{"block_id": "l2", "page": 5, "text": "Figure 2. Biomechanical stiffness profiles across all experimental groups."}],
        unmatched_assets=[{"block_id": "a2", "page": 3, "bbox": [100, 100, 900, 800], "page_width": 1200, "page_height": 1600}],
        extract_figure_number=lambda s: 2 if "2" in s else None,
        fig_mention_pages={2: (2, 3)},
    )
    assert len(plans) == 1 and plans[0][2] == "cross_page_citation_anchor"


def test_batch3_pair_pdf_style_features_and_image_table_rescue() -> None:
    from paperforge.worker.ocr_arbiter import extract_pair_geom_features
    from paperforge.worker.ocr_blueprint import build_document_blueprint, build_page_vector_layout_from_drawings
    from paperforge.worker.ocr_tables import build_table_inventory

    # 1. 50-dim pair features include PDF style & Blueprint matches
    body_sig = {"font_size_median": 10.0, "font_family_norm": "times", "bold": False, "italic": False}
    cap_sig = {"font_size_median": 8.5, "font_family_norm": "arial", "bold": True, "italic": False}
    body_b = {"block_id": "b1", "page": 2, "raw_label": "text", "role": "body_paragraph", "bbox": [80, 100, 900, 300], "page_width": 1200, "page_height": 1600, "span_signature": body_sig, "text": "Long body paragraph describing baseline characteristics across all enrolled patients in our cohort."}
    cap_b = {"block_id": "c1", "page": 2, "raw_label": "figure_title", "role": "figure_caption", "bbox": [80, 820, 900, 880], "page_width": 1200, "page_height": 1600, "span_signature": cap_sig, "text": "Figure 1. Representative immunohistochemistry staining across groups."}
    img_b = {"block_id": "a1", "page": 2, "raw_label": "image", "role": "figure_asset", "bbox": [80, 350, 900, 800], "page_width": 1200, "page_height": 1600, "text": ""}
    bp = build_document_blueprint([body_b, cap_b, img_b])

    f_body = extract_pair_geom_features(body_b, img_b, [body_b, cap_b, img_b], [img_b], blueprint=bp)
    f_cap = extract_pair_geom_features(cap_b, img_b, [body_b, cap_b, img_b], [img_b], blueprint=bp)
    assert f_body.shape == (50,) and f_cap.shape == (50,)
    assert f_body[46] == 1.0 and f_body[47] == 0.0  # matches_body=1, matches_cap=0
    assert f_cap[46] == 0.0 and f_cap[47] == 1.0    # matches_body=0, matches_cap=1

    # 2. Real bundle asset_is_table head runs cleanly
    arb = create_ocr_arbiter(mode="hybrid", allow_onnx=False)
    try:
        vl = build_page_vector_layout_from_drawings(
            page=4,
            drawings=[
                {"rect": (50.0, 200.0, 550.0, 201.0)},
                {"rect": (50.0, 230.0, 550.0, 231.0)},
                {"rect": (50.0, 480.0, 550.0, 481.0)},
            ],
            page_w=600.0,
            page_h=800.0,
        )
        tcap = {"block_id": "tc1", "page": 4, "raw_label": "table_title", "role": "table_caption", "bbox": [100, 340, 1100, 390], "page_width": 1200, "page_height": 1600, "text": "Table 2. Baseline demographic characteristics of the study cohort."}
        timg = {"block_id": "ti1", "page": 4, "raw_label": "image", "role": "media_asset", "bbox": [100, 400, 1100, 960], "page_width": 1200, "page_height": 1600, "text": ""}
        probs = arb.score_assets_is_table_batch(4, [timg], [tcap, timg], vlayout=vl)
        assert probs is not None and len(probs) == 1 and probs[0] >= 0.72

        # 3. TableSamePagePass rescues image-based table using vector rules + asset_is_table head
        arb._vector_cache[4] = vl
        tinv = build_table_inventory([tcap, timg], arbiter=arb)
        assert len(tinv["tables"]) == 1
        assert tinv["tables"][0]["asset_block_id"] == "ti1"
        assert len(tinv["unmatched_captions"]) == 0
    finally:
        arb.close()


def test_pdf_native_hints_anti_pollution_guards_and_xy_cut_plus() -> None:
    """Verify all multi-publisher anti-pollution guards for TOC, named dests, repeating
    image xrefs, and XY-Cut++ reading order discovered in the 133-PDF vault census.
    """
    from paperforge.worker.ocr_blueprint import (
        build_document_blueprint,
        parse_pdf_native_hints_raw,
        xy_cut_plus_order,
    )
    from paperforge.worker.ocr_pairing_solver import plan_cross_page_completeness_matches

    # 1. Single-root paper-title wrapper TOC (71% of medical PDFs, e.g. 23T2B8ZX)
    toc_wrapped = [
        [1, "Predictive findings on MRI in osteoarthritis", 1],
        [2, "Abstract", 1],
        [2, "Materials and methods", 2],
        [3, "Design", 2],
        [3, "Signs on MRI", 2],
        [2, "References", 6],
    ]
    hints_w = parse_pdf_native_hints_raw(toc_wrapped, {}, {}, total_pages=8)
    assert not hints_w.toc_is_flat
    # Root title + Abstract + References excluded; lvl 2 -> 1 (H1), lvl 3 -> 2 (H2)!
    assert hints_w.toc_entries == (
        (1, "Materials and methods", 2),
        (2, "Design", 2),
        (2, "Signs on MRI", 2),
    )

    # 2. Opaque-code TOC (e.g. 5QLLVFFG: s1, s2, f1, s3A) MUST be rejected completely
    toc_opaque = [[1, "s1", 1], [1, "s2", 2], [1, "f1", 3], [1, "s3A", 4]]
    hints_op = parse_pdf_native_hints_raw(toc_opaque, {}, {}, total_pages=6)
    assert hints_op.toc_entries == ()

    # 3. Named destinations across publishers + Elsevier 5-step safety + LaTeX figure.caption.N exclusion
    raw_dests = {
        "lFig1": {"page": 2},                   # Springer -> p3
        "adfm75665-fig-0002": {"page": 4},      # Wiley -> p5
        "figure.3": {"page": 6},                # LaTeX direct figure -> p7
        "figure.caption.7": {"page": 6},        # LaTeX hyperref internal float counter -> MUST NOT map as Fig 7!
        "f0010_4175": {"page": 3},              # Elsevier 5-step -> page set ONLY, NOT fig #10!
        "fig0005": {"page": 1},                 # Elsevier 4-digit 5-step -> MUST NOT map as Fig 5!
        "link_tab1": {"page": 1},               # Table 1 -> p2
        "b0005": {"page": 7}, "b0010": {"page": 7}, "b0015": {"page": 8},  # Refs -> p8
    }
    hints_d = parse_pdf_native_hints_raw([], raw_dests, {}, total_pages=10)
    assert hints_d.fig_anchor_pages == {1: 3, 2: 5, 3: 7}
    assert 5 not in hints_d.fig_anchor_pages
    assert 7 not in hints_d.fig_anchor_pages
    assert 10 not in hints_d.fig_anchor_pages
    assert 4 in hints_d.fig_dest_pages
    assert hints_d.table_anchor_pages == {1: 2}
    assert hints_d.ref_anchor_page == 8

    # 4. Repeating image xref: small logo (<4%) suppressed, large reused figure (13%, 55ALSXAS) KEPT!
    xref_placements = {
        42: [(1, (0.05, 0.02, 0.15, 0.08), 0.006), (2, (0.05, 0.02, 0.15, 0.08), 0.006)],
        176: [(5, (0.10, 0.13, 0.85, 0.30), 0.128), (33, (0.10, 0.13, 0.85, 0.30), 0.128)],
    }
    hints_x = parse_pdf_native_hints_raw([], {}, xref_placements, total_pages=35)
    assert 1 in hints_x.repeating_small_xref_boxes and 2 in hints_x.repeating_small_xref_boxes
    assert 5 not in hints_x.repeating_small_xref_boxes and 33 not in hints_x.repeating_small_xref_boxes

    # 5. End-to-end Blueprint merge: TOC aligns short heading "Design", skips long body sentence
    blocks = [
        {"block_id": "h1", "page": 2, "raw_label": "text", "role": "body_paragraph", "bbox": [80, 100, 300, 130], "page_width": 1200, "page_height": 1600, "text": "Design"},
        {"block_id": "b1", "page": 2, "raw_label": "text", "role": "body_paragraph", "bbox": [80, 150, 900, 300], "page_width": 1200, "page_height": 1600, "text": "Design of the prospective multicenter study included 240 patients enrolled between 2020 and 2024."},
        {"block_id": "logo", "page": 1, "raw_label": "image", "role": "media_asset", "bbox": [60, 32, 180, 128], "page_width": 1200, "page_height": 1600, "text": ""},
    ]
    merged_hints = parse_pdf_native_hints_raw(toc_wrapped, raw_dests, xref_placements, total_pages=35)
    bp = build_document_blueprint(blocks, pdf_hints=merged_hints)
    assert bp.toc_heading_level_by_key.get((2, "h1")) == "subsection_heading"
    assert (2, "b1") not in bp.toc_heading_level_by_key
    assert (1, "logo") in bp.non_figure_icon_keys

    # Pattern 0 PDF named destination closes cross-page figure even across non-adjacent pages
    plans = plan_cross_page_completeness_matches(
        matched_figures=[],
        unmatched_legends=[{"block_id": "l2", "page": 2, "text": "Figure 2. Histological staining of bilayer hydrogel constructs."}],
        unmatched_assets=[{"block_id": "a2", "page": 5, "bbox": [100, 100, 900, 800], "page_width": 1200, "page_height": 1600}],
        extract_figure_number=lambda s: 2 if "2" in s else None,
        pdf_fig_anchor_pages=bp.pdf_fig_anchor_pages,
    )
    assert len(plans) == 1 and plans[0][2] == "cross_page_pdf_named_dest"

    # 6. XY-Cut++: full-width title (even slightly right-shifted x_center!) + upper 2-col + mid spanning fig + lower 2-col
    page_blks = [
        {"block_id": "lower_r", "bbox": [620, 1100, 1120, 1400]},
        {"block_id": "upper_r", "bbox": [620, 260, 1120, 560]},
        {"block_id": "mid_fig", "bbox": [100, 620, 1120, 980]},
        {"block_id": "title",   "bbox": [140, 80, 1140, 180]},  # x_center=640 > 600 midpoint!
        {"block_id": "lower_l", "bbox": [80, 1100, 560, 1400]},
        {"block_id": "upper_l", "bbox": [80, 260, 560, 560]},
    ]
    ordered = xy_cut_plus_order(page_blks, page_width=1200, page_height=1600)
    assert [b["block_id"] for b in ordered] == [
        "title", "upper_l", "upper_r", "mid_fig", "lower_l", "lower_r",
    ]


def test_stage_a_strict_anti_pollution_boundaries() -> None:
    """Verify Stage A review counterexamples:
    1. Mid-body repeating small image xref (<4%) stays unexcluded (HOLD).
    2. Mid-body repeating statistical text ('n = 10', 'n = 20', 'n = 30') is NEVER chrome/noise.
    3. Cross-page completeness isolates main vs supplementary namespaces and HOLDs multi-figure pages.
    4. TOC ambiguity (duplicate same-page text) and body-style contradiction trigger HOLD.
    """
    from paperforge.worker.ocr_blueprint import build_document_blueprint, parse_pdf_native_hints_raw
    from paperforge.worker.ocr_pairing_solver import plan_cross_page_completeness_matches

    # 1. Mid-body small repeating xref (y=0.45) MUST NOT enter repeating_small_xref_boxes
    mid_body_xref = {
        99: [(2, (0.20, 0.42, 0.35, 0.52), 0.015), (4, (0.20, 0.42, 0.35, 0.52), 0.015)],
        88: [(1, (0.04, 0.02, 0.14, 0.07), 0.005), (2, (0.04, 0.02, 0.14, 0.07), 0.005)],
    }
    hints = parse_pdf_native_hints_raw([], {}, mid_body_xref, total_pages=6)
    assert 2 in hints.repeating_small_xref_boxes and len(hints.repeating_small_xref_boxes[2]) == 1  # only margin xref 88
    assert 4 not in hints.repeating_small_xref_boxes

    # 2. Mid-body repeating stats ("n = 10", "n = 20", "n = 30") MUST NOT become repeating_chrome_keys
    stat_blocks = [
        {"block_id": f"s{p}", "page": p, "raw_label": "text", "role": "body_paragraph", "bbox": [120, 680, 260, 710], "page_width": 1200, "page_height": 1600, "text": f"n = {p * 10}"}
        for p in (1, 2, 3, 4)
    ]
    bp_stat = build_document_blueprint(stat_blocks)
    assert not bp_stat.repeating_chrome_keys

    # 3a. Cross-page namespace isolation: Supplementary Fig. S1 must NOT collide with main Fig. 1
    plans_ns = plan_cross_page_completeness_matches(
        matched_figures=[{"figure_number": 1, "figure_namespace": "main", "page": 2}],
        unmatched_legends=[{"block_id": "ls1", "page": 7, "text": "Supplementary Figure S1. Additional validation cohort curves across subgroups."}],
        unmatched_assets=[{"block_id": "as1", "page": 8, "bbox": [100, 100, 900, 700], "page_width": 1200, "page_height": 1600}],
        extract_figure_number=lambda s: 1,
        extract_figure_key=lambda s: ("supplementary", 1) if "Supplementary" in s else ("main", 1),
        pdf_fig_anchor_pages={1: 8},  # main Fig 1 anchor must NOT fire Pattern 0 for supplementary!
    )
    assert len(plans_ns) == 1 and plans_ns[0][2] == "cross_page_completeness_adjacent"

    # 3b. Cross-page HOLD gate: target page with 2 widely separated assets MUST HOLD (not merge into 1 figure!)
    plans_hold = plan_cross_page_completeness_matches(
        matched_figures=[],
        unmatched_legends=[{"block_id": "l2", "page": 3, "text": "Figure 2. Representative histological microscopy of scaffold cross-sections."}],
        unmatched_assets=[
            {"block_id": "a_top", "page": 4, "bbox": [100, 80, 900, 420], "page_width": 1200, "page_height": 1600},
            {"block_id": "a_bot", "page": 4, "bbox": [100, 980, 900, 1400], "page_width": 1200, "page_height": 1600},
        ],
        extract_figure_number=lambda s: 2,
        pdf_fig_anchor_pages={2: 4},
    )
    assert plans_hold == []  # HOLD rather than force-binding 2 separate figures!

    # 4a. TOC sole lvl-1 "Introduction" MUST NOT be stripped as a paper-title wrapper
    toc_intro = [[1, "Introduction", 1], [2, "Background", 1], [2, "Objectives", 2]]
    hints_i = parse_pdf_native_hints_raw(toc_intro, {}, {}, total_pages=5)
    assert hints_i.toc_entries[0] == (1, "Introduction", 1)

    # 4b. TOC duplicate same-page text MUST HOLD (neither block accepted!)
    dup_blocks = [
        {"block_id": "d1", "page": 2, "raw_label": "text", "role": "body_paragraph", "bbox": [80, 100, 300, 130], "page_width": 1200, "page_height": 1600, "text": "Background"},
        {"block_id": "d2", "page": 2, "raw_label": "text", "role": "body_paragraph", "bbox": [80, 500, 300, 530], "page_width": 1200, "page_height": 1600, "text": "Background"},
    ]
    hints_dup = parse_pdf_native_hints_raw([[1, "Title", 1], [2, "Background", 2], [2, "Methods", 3]], {}, {}, total_pages=5)
    bp_dup = build_document_blueprint(dup_blocks, pdf_hints=hints_dup)
    assert (2, "d1") not in bp_dup.toc_heading_level_by_key and (2, "d2") not in bp_dup.toc_heading_level_by_key


def test_stage_b_derived_version_binding_and_mode_isolation(monkeypatch) -> None:
    """Verify Stage B integration guarantees:
    - expected_derived_payload() binds arbiter mode/bundle/backend without touching raw_version.
    - Old 2.0.0 vaults are flagged derived_stale=True and raw_upgradable=False (local rebuild only!).
    - off vs shadow mode produce identical structured block roles; hybrid applies mutations cleanly.
    """
    from paperforge.worker.ocr_versions import (
        classify_version_state,
        expected_derived_payload,
        expected_raw_payload,
    )

    raw_exp = expected_raw_payload(ocr_model="PaddleOCR-VL-1.5")
    old_meta = {
        "raw_version": dict(raw_exp),
        "derived_version": {
            "ocr_pipeline_version": "2.0.0",
            "canonical_block_version": "2.0.0",
            "structure_version": "2.0.0",
            "metadata_resolver_version": "2.0.0",
            "asset_extractor_version": "2.0.0",
            "renderer_version": "2.1.0",
            "doctor_version": "2.0.0",
        },
    }
    monkeypatch.setenv("PAPERFORGE_OCR_ARBITER", "hybrid")
    der_hyb = expected_derived_payload()
    assert der_hyb["arbiter_mode"] == "hybrid"
    assert der_hyb["arbiter_bundle_version"].startswith("2026.12.01-v1:")
    assert der_hyb["arbiter_backend"] in ("onnx_vision", "numpy_geom")

    ver_state = classify_version_state(old_meta, raw_exp, der_hyb)
    assert ver_state["raw_upgradable"] is False
    assert ver_state["derived_stale"] is True

    monkeypatch.setenv("PAPERFORGE_OCR_ARBITER", "off")
    der_off = expected_derived_payload()
    assert der_off["arbiter_mode"] == "off"
    assert der_off["arbiter_backend"] == "noop"
    assert der_off["arbiter_bundle_version"] == "none"

    # off vs shadow isolation check on ambiguous block
    sample_blocks = [
        {
            "block_id": "u1", "page": 1, "raw_label": "paragraph_title", "role": "unknown_structural",
            "bbox": [80, 180, 300, 210], "page_width": 1200, "page_height": 1600,
            "text": "Introduction",
        }
    ]
    b_off = [dict(sample_blocks[0])]
    b_shd = [dict(sample_blocks[0])]
    b_hyb = [dict(sample_blocks[0])]

    for mode_name, target in (("off", b_off), ("shadow", b_shd), ("hybrid", b_hyb)):
        arb = create_ocr_arbiter(mode=mode_name, allow_onnx=False)
        try:
            arb.arbitrate_ambiguous_roles(target)
        finally:
            arb.close()
    assert b_off[0]["role"] == b_shd[0]["role"] == "unknown_structural"
    assert b_hyb[0]["role"] == "section_heading"


def test_effective_vs_expected_arbiter_runtime_identity(monkeypatch: pytest.MonkeyPatch) -> None:
    from paperforge.worker.ocr_artifacts import build_version_payload
    from paperforge.worker.ocr_rebuild import _apply_post_rebuild_version_flags
    from paperforge.worker.ocr_versions import classify_version_state, expected_derived_payload

    assert NoOpArbiter().runtime_identity() == {
        "arbiter_mode": "off",
        "arbiter_bundle_version": "none",
        "arbiter_backend": "noop",
    }

    arb_geom = create_ocr_arbiter(mode="hybrid", allow_onnx=False)
    try:
        eff_geom = arb_geom.runtime_identity()
    finally:
        arb_geom.close()

    assert eff_geom["arbiter_mode"] == "hybrid"
    assert eff_geom["arbiter_backend"] == "numpy_geom"
    assert eff_geom["arbiter_bundle_version"].startswith("2026.12.01-v1:")

    monkeypatch.setenv("PAPERFORGE_OCR_ARBITER", "hybrid")
    expected_der = expected_derived_payload()

    payload = build_version_payload(
        pdf_fingerprint="sha256:pdf",
        result_json_hash="sha256:res",
        ocr_model="PP-OCRv5",
        raw_blocks_hash="sha256:raw",
        arbiter_identity=eff_geom,
    )
    assert payload["derived_version"]["arbiter_backend"] == "numpy_geom"
    assert payload["derived_version"]["arbiter_bundle_version"] == eff_geom["arbiter_bundle_version"]

    state = classify_version_state(
        meta={"raw_version": payload["raw_version"], "derived_version": payload["derived_version"]},
        expected_raw=payload["raw_version"],
        expected_derived=expected_der,
    )
    if expected_der["arbiter_backend"] == "onnx_vision":
        assert state["derived_stale"] is True
    else:
        assert state["derived_stale"] is False

    rebuilt_meta = _apply_post_rebuild_version_flags({}, arbiter_identity=eff_geom)
    assert rebuilt_meta["derived_version"]["arbiter_backend"] == "numpy_geom"
    assert rebuilt_meta["derived_stale"] is (expected_der["arbiter_backend"] != "numpy_geom")

    rebuilt_matching = _apply_post_rebuild_version_flags({}, arbiter_identity={
        "arbiter_mode": expected_der["arbiter_mode"],
        "arbiter_bundle_version": expected_der["arbiter_bundle_version"],
        "arbiter_backend": expected_der["arbiter_backend"],
    })
    assert rebuilt_matching["derived_stale"] is False













def test_seam1_mlp_and_viterbi_reference_boundary_adjudication() -> None:
    """Seam 1 MLP + 1D Viterbi rescues dropped references and vetoes false reference_item promotions."""
    blocks = [
        {"block_id": "h1", "page": 1, "raw_label": "doc_title", "role": "paper_title", "bbox": [80, 60, 900, 120], "page_width": 1200, "page_height": 1600, "text": "Electromagnetic Cartilage Repair"},
        {"block_id": "b1", "page": 2, "raw_label": "text", "role": "body_paragraph", "bbox": [80, 180, 900, 340], "page_width": 1200, "page_height": 1600, "text": "Pulsed electromagnetic fields significantly improved cartilage glycosaminoglycan synthesis across all treated defects at 4 weeks."},
        # False reference_item (actually prose discussion paragraph)
        {"block_id": "false_ref_body", "page": 3, "raw_label": "text", "role": "reference_item", "bbox": [80, 200, 900, 420], "page_width": 1200, "page_height": 1600, "text": "1) Energy conversion efficiency: Nanofiber-based devices typically rely on external mechanical forces to activate the piezoelectric effect, resulting in relatively low conversion efficiency across all tested conditions."},
        # False reference_item (actually figure caption)
        {"block_id": "false_ref_cap", "page": 3, "raw_label": "figure_title", "role": "reference_item", "bbox": [80, 450, 900, 540], "page_width": 1200, "page_height": 1600, "text": "Figure 6: Electron micrographs of crystal morphologies and intracellular organization of magnetosomes found in bacteria."},
        # References section with a demoted reference_content + unknown_structural reference
        {"block_id": "rh", "page": 4, "raw_label": "paragraph_title", "role": "reference_heading", "bbox": [80, 100, 300, 130], "page_width": 1200, "page_height": 1600, "text": "References"},
        {"block_id": "r1", "page": 4, "raw_label": "reference_content", "role": "body_paragraph", "bbox": [80, 150, 900, 210], "page_width": 1200, "page_height": 1600, "text": "1. Richardson SM, Hoyland JA, Mobasheri A. Mesenchymal stem cells in regenerative medicine. J Cell Physiol 2010;222:23-32."},
        {"block_id": "r2", "page": 4, "raw_label": "reference_content", "role": "unknown_structural", "bbox": [80, 220, 900, 280], "page_width": 1200, "page_height": 1600, "text": "2. Curie J, Curie P. Developpement par compression de l'electricite polaire dans les cristaux. Bull Soc Min France 1880;3:90-93."},
    ]
    arb = create_ocr_arbiter(mode="hybrid", allow_onnx=False)
    try:
        arb.arbitrate_ambiguous_roles(blocks)
    finally:
        arb.close()

    by_id = {b["block_id"]: b for b in blocks}
    assert by_id["false_ref_body"]["role"] == "body_paragraph"
    assert by_id["false_ref_cap"]["role"] == "figure_caption"
    assert by_id["r1"]["role"] == "reference_item"
    assert by_id["r2"]["role"] == "reference_item"
