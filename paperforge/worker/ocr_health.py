from __future__ import annotations

import re
from pathlib import Path
from typing import Any


def _normalize_gap_text(text: str) -> str:
    return re.sub(r"\s+", " ", text or "").strip().lower()


def audit_rendered_text_coverage(*, rendered_markdown: str, pdf_segments: list[str]) -> dict:
    normalized_markdown = _normalize_gap_text(rendered_markdown)
    missing = [
        segment for segment in pdf_segments if segment and _normalize_gap_text(segment) not in normalized_markdown
    ]
    return {
        "rendered_text_gap_count": len(missing),
        "rendered_text_gap_examples": missing[:3],
    }


def audit_dropped_body_blocks(*, rendered_markdown: str, structured_blocks: list[dict]) -> dict:
    """Detect substantive body prose blocks dropped from ``rendered_markdown``.

    Catches silent Page-1 / 2-column body deletions (e.g. PF-P1-17 where a ~110-word
    intro block was misclassified as ``frontmatter_support`` and omitted from fulltext.md).
    """
    if not rendered_markdown or not rendered_markdown.strip() or not structured_blocks:
        return {"rendered_text_gap_count": 0, "rendered_text_gap_examples": []}

    from paperforge.worker.ocr_document import is_substantive_body_prose_block

    norm_md = re.sub(r"[^a-z0-9\u4e00-\u9fff]+", " ", rendered_markdown.lower()).strip()
    missing: list[str] = []
    for block in structured_blocks:
        if not isinstance(block, dict):
            continue
        role = str(block.get("role") or "").strip().lower()
        if role not in {"body_paragraph", "frontmatter_support", "frontmatter_noise", "unknown_structural"}:
            continue
        if not is_substantive_body_prose_block(block):
            continue
        raw_txt = str(block.get("text") or block.get("block_content") or "").strip()
        if not raw_txt:
            continue
        norm_txt = re.sub(r"[^a-z0-9\u4e00-\u9fff]+", " ", raw_txt.lower()).strip()
        words = norm_txt.split()
        if len(words) < 12:
            continue
        # Check two distinct 8-word windows (start + middle) so minor inline citation/hyphen
        # formatting differences don't cause false positives while truly dropped paragraphs are caught.
        win_start = " ".join(words[:8])
        mid = max(0, len(words) // 2 - 4)
        win_mid = " ".join(words[mid : mid + 8])
        if win_start not in norm_md and win_mid not in norm_md:
            bid = str(block.get("block_id") or "?")
            pg = block.get("page", "?")
            missing.append(f"p{pg}/{bid}: {raw_txt[:120]}")
    return {
        "rendered_text_gap_count": len(missing),
        "rendered_text_gap_examples": missing[:5],
    }


def _build_page_text_coverage(structured_blocks: list[dict]) -> dict[int, dict[str, Any]]:
    from paperforge.worker.ocr_blocks import _summarize_page_text_coverage

    page_texts: dict[int, dict[str, list[str]]] = {}
    for block in structured_blocks:
        page = int(block.get("page", 0) or 0)
        if page <= 0:
            continue
        if "pdf_text" not in block:
            continue
        pdf_text = str(block.get("pdf_text") or "").strip()
        entry = page_texts.setdefault(page, {"ocr": [], "pdf": []})
        entry["ocr"].append(str(block.get("text") or "").strip())
        entry["pdf"].append(pdf_text)

    coverage: dict[int, dict[str, Any]] = {}
    for page, parts in page_texts.items():
        coverage[page] = _summarize_page_text_coverage(
            ocr_text=" ".join(t for t in parts["ocr"] if t),
            pdf_text=" ".join(t for t in parts["pdf"] if t),
        )
    return coverage


def _build_text_completeness_summary(structured_blocks: list[dict]) -> dict[str, int]:
    from paperforge.worker.ocr_blocks import _classify_region_text_completeness

    summary: dict[str, int] = {}
    for block in structured_blocks:
        pdf_region_text = str(block.get("pdf_region_text") or "").strip()
        if not pdf_region_text:
            continue
        result = _classify_region_text_completeness(
            ocr_text=str(block.get("text") or ""),
            pdf_region_text=pdf_region_text,
        )
        status = str(result.get("text_completeness_status") or "pdf_unavailable")
        summary[status] = summary.get(status, 0) + 1
    return summary


def _doc_attr(doc_structure: Any, name: str, default=None):
    if doc_structure is None:
        return default
    if isinstance(doc_structure, dict):
        return doc_structure.get(name, default)
    return getattr(doc_structure, name, default)


def _decision_status(value: Any) -> str:
    if isinstance(value, dict):
        status = value.get("status")
        if isinstance(status, str) and status:
            return status
    if isinstance(value, str) and value:
        return value
    return "OBSERVATION_ONLY"


def _build_anchor_summary(doc_structure: Any) -> dict[str, str]:
    if isinstance(doc_structure, dict) and "anchor_summary" in doc_structure:
        return dict(doc_structure.get("anchor_summary") or {})
    return {
        "body_family_anchor": _decision_status(_doc_attr(doc_structure, "body_family_anchor", {})),
        "reference_family_anchor": _decision_status(_doc_attr(doc_structure, "reference_family_anchor", {})),
    }


def _build_zone_summary(doc_structure: Any) -> dict[str, str]:
    if isinstance(doc_structure, dict) and "zone_summary" in doc_structure:
        return dict(doc_structure.get("zone_summary") or {})
    region_bus = _doc_attr(doc_structure, "region_bus", {}) or {}
    return {zone_name: _decision_status(zone) for zone_name, zone in region_bus.items()}


def _build_held_counts(doc_structure: Any, *, held_figure_count: int, held_table_count: int) -> dict[str, int]:
    if isinstance(doc_structure, dict) and "held_counts" in doc_structure:
        held = dict(doc_structure.get("held_counts") or {})
        held.setdefault("matches", held_figure_count + held_table_count)
        return held
    return {
        "families": 0,
        "matches": held_figure_count + held_table_count,
    }


def _health_profile(page_count: int) -> str:
    return "short_form" if int(page_count or 0) <= 2 else "standard"



def _figure_completeness(figure_inventory: dict) -> dict:
    """Normalize figure completeness from legacy or vnext shape."""
    c = (
        figure_inventory.get("figure_legend_completeness")
        or figure_inventory.get("completeness")
        or {}
    )
    return {
        "total": int(c.get("total", c.get("total_numbered_legends", 0)) or 0),
        "accounted_for": int(c.get("accounted_for", 0) or 0),
        "gap_count": int(c.get("gap_count", 0) or 0),
    }


def _compute_figure_status(figure_inventory: dict) -> tuple[str, list[str]]:
    c = _figure_completeness(figure_inventory)
    total = c["total"]
    accounted = c["accounted_for"]
    gaps = c["gap_count"]

    if total == 0:
        matched_cnt = len(figure_inventory.get("matched_figures") or [])
        if matched_cnt > 0:
            return "green", [f"figure_accounting_ok:{matched_cnt}/{matched_cnt}"]
        return "green", ["no_numbered_figures"]

    ratio = accounted / total
    if gaps == 0 and ratio >= 0.9:
        return "green", [f"figure_accounting_ok:{accounted}/{total}"]
    if ratio >= 0.6:
        return "yellow", [f"partial_figure_accounting:{accounted}/{total}"]
    return "red", [f"poor_figure_accounting:{accounted}/{total}"]


def _compute_structure_status(
    structural_blockers: int, role_gate_status: str | None = None
) -> tuple[str, list[str]]:
    if role_gate_status == "degraded":
        return "red", ["structural_role_gate_degraded"]
    if structural_blockers >= 2:
        return "red", [f"structural_blockers:{structural_blockers}"]
    if structural_blockers == 1:
        return "yellow", [f"structural_blocker:{structural_blockers}"]
    return "green", ["all_structural_gates_passed"]


def _compute_table_status(
    *,
    formal_table_count: int,
    table_asset_count: int,
    ambiguous_count: int,
    low_confidence_count: int,
) -> tuple[str, list[str]]:
    if formal_table_count == 0:
        return "green", ["no_formal_tables"]
    if table_asset_count == 0:
        return "red", ["no_table_assets"]
    ratio = table_asset_count / formal_table_count
    if ratio >= 0.9 and ambiguous_count == 0 and low_confidence_count == 0:
        return "green", [f"table_assets_ok:{table_asset_count}/{formal_table_count}"]
    reasons = [f"partial_table_assets:{table_asset_count}/{formal_table_count}"]
    if ambiguous_count:
        reasons.append(f"ambiguous:{ambiguous_count}")
    if low_confidence_count:
        reasons.append(f"low_confidence:{low_confidence_count}")
    if ratio >= 0.6:
        return "yellow", reasons
    return "red", reasons

def build_ocr_health(
    *,
    page_count: int,
    raw_blocks_count: int,
    structured_blocks: list[dict],
    figure_inventory: dict,
    table_inventory: dict,
    doc_structure: Any = None,
    reader_payload: dict | None = None,
    rendered_markdown: str | None = None,
) -> dict[str, Any]:
    heading_roles = {"section_heading", "subsection_heading", "sub_subsection_heading"}
    section_heading_count = sum(1 for b in structured_blocks if b.get("role") in heading_roles)
    abstract_found = any(
        b.get("role") in ("abstract_heading", "abstract_body") or b.get("raw_label") == "abstract"
        for b in structured_blocks
    )
    reference_zone = (doc_structure or {}).get("reference_zone", {}) if isinstance(doc_structure, dict) else {}
    reference_zone_status = str(reference_zone.get("status") or "")
    reference_item_count = sum(1 for b in structured_blocks if b.get("role") == "reference_item")
    references_found = reference_zone_status == "ACCEPT" or reference_item_count > 0
    abstract_span = (
        (doc_structure or {}).get("abstract_span", {})
        if isinstance(doc_structure, dict)
        else getattr(doc_structure, "abstract_span", None) or {}
    )
    abstract_span_status = str(abstract_span.get("status") or "")
    abstract_span_mode = str(abstract_span.get("selection_mode") or abstract_span.get("stop_reason") or "")
    abstract_island_count = int(abstract_span.get("island_count") or 1)
    figure_caption_count = sum(1 for b in structured_blocks if b.get("role") == "figure_caption")
    table_caption_count = sum(1 for b in structured_blocks if b.get("role") == "table_caption")

    figure_asset_count = len(figure_inventory.get("matched_figures", []))
    grouped_figure_match_count = sum(
        1 for mf in figure_inventory.get("matched_figures", []) if len(mf.get("matched_assets", [])) > 1
    )
    single_asset_figure_match_count = sum(
        1 for mf in figure_inventory.get("matched_figures", []) if len(mf.get("matched_assets", [])) == 1
    )
    held_figure_count = len(figure_inventory.get("held_figures", []))
    unmatched_legends = len(figure_inventory.get("unmatched_legends", []))
    unmatched_figure_assets = len(figure_inventory.get("unmatched_assets", []))
    tables = table_inventory.get("tables", [])
    held_table_count = len(table_inventory.get("held_tables", []))
    table_asset_count = sum(1 for t in tables if t.get("has_asset"))
    empty_tables = sum(1 for t in tables if not t.get("has_asset"))
    formal_table_count = len([t for t in tables if not t.get("is_continuation")])
    entries_with_asset = sum(1 for t in tables if t.get("has_asset"))
    table_segment_count = entries_with_asset + len(table_inventory.get("unmatched_assets", []))
    ambiguous_table_match_count = sum(1 for t in tables if t.get("match_status") == "ambiguous")
    low_confidence_table_match_count = sum(1 for t in tables if t.get("match_status") == "matched_low_confidence")

    low_confidence_insert_candidate_count = sum(
        1
        for b in structured_blocks
        if b.get("role") == "structured_insert_candidate" and float(b.get("insert_score", {}).get("score", 0.0)) < 0.7
    )
    candidate_forced_count = sum(
        1
        for b in structured_blocks
        if b.get("role") == "structured_insert" and float(b.get("insert_score", {}).get("score", 1.0)) < 0.7
    )

    media_without_caption = unmatched_figure_assets
    caption_without_media = unmatched_legends + len(table_inventory.get("unmatched_captions", []))

    frontmatter_quality = 1.0 if abstract_found and references_found else 0.5

    # Figure legend completeness: every numbered formal legend must have an outcome
    completeness = figure_inventory.get("figure_legend_completeness", {})
    formal_legend_total = int(completeness.get("total", 0))
    formal_legend_accounted = int(completeness.get("accounted_for", 0))
    formal_legend_gaps = int(completeness.get("gap_count", 0))

    # Health profile determines which structural gates apply
    profile = _health_profile(page_count)
    waived_gates: list[str] = []
    structural_blockers = 0

    if profile == "short_form":
        waived_gates.extend(["abstract_found", "section_heading_count"])
    else:
        if not abstract_found:
            structural_blockers += 1
        if not references_found:
            structural_blockers += 1
        if section_heading_count < 2:
            structural_blockers += 1

    # Count soft issues for the report (informational only)
    soft_issues = 0
    if caption_without_media > 0:
        soft_issues += 1
    if media_without_caption > 0:
        soft_issues += 1
    if empty_tables > 0:
        soft_issues += 1
    if formal_legend_gaps > 0:
        soft_issues += 1

    if structural_blockers == 0:
        overall = "green"
    elif structural_blockers == 1:
        overall = "yellow"
    else:
        overall = "red"

    # needs_rebuild: only when structural core is broken.
    # Short-form papers are never red for missing structure alone.
    needs_rebuild = structural_blockers >= 2 or (not abstract_found and not references_found and profile != "short_form")

    # Compute structural health signals
    from paperforge.worker.ocr_document import _compute_span_coverage, _detect_body_spine, _run_layout_audit

    span = _compute_span_coverage(structured_blocks)
    spine = _detect_body_spine(structured_blocks, doc=doc_structure)
    layout = _run_layout_audit(
        structured_blocks,
        body_spine=spine,
        page_layouts=_doc_attr(doc_structure, "page_layouts", None),
    )

    tail_score = {}
    tail_score = _doc_attr(doc_structure, "tail_boundary_score", {}) or {}

    # Collect decision log summaries
    from paperforge.worker.ocr_decisions import collect_decisions, summarize_decisions

    decision_summary = summarize_decisions(collect_decisions(structured_blocks))

    ambiguous_figure_match_count = len(figure_inventory.get("ambiguous_figures", []))
    unresolved_cluster_count = len(figure_inventory.get("unresolved_clusters", []))
    low_score_matched_figures = sum(
        1
        for mf in figure_inventory.get("matched_figures", [])
        if float(mf.get("caption_score", {}).get("score", 1.0)) < 0.4
    )
    low_score_matched_tables = sum(
        1 for t in tables if t.get("has_asset") and float(t.get("match_score", {}).get("score", 1.0)) < 0.4
    )
    low_tail_boundary_confidence = tail_score.get("score", 1.0) < 0.4
    hard_rule_decision_count = (
        int(decision_summary.get("structured_insert_decision_count", 0))
        + int(decision_summary.get("tail_promotion_count", 0))
        + int(decision_summary.get("candidate_resolution_count", 0))
        + candidate_forced_count
    )

    anchor_summary = _build_anchor_summary(doc_structure)
    zone_summary = _build_zone_summary(doc_structure)
    held_counts = _build_held_counts(
        doc_structure,
        held_figure_count=held_figure_count,
        held_table_count=held_table_count,
    )
    page_text_coverage = _build_page_text_coverage(structured_blocks)
    text_completeness_summary = _build_text_completeness_summary(structured_blocks)
    pdf_segments = [
        str(block.get("pdf_region_text") or "").strip()
        for block in structured_blocks
        if str(block.get("pdf_region_text") or "").strip()
    ]
    rendered_gap = audit_rendered_text_coverage(
        rendered_markdown=rendered_markdown or "",
        pdf_segments=pdf_segments,
    )
    if rendered_markdown:
        dropped_body_gap = audit_dropped_body_blocks(
            rendered_markdown=rendered_markdown,
            structured_blocks=structured_blocks,
        )
        if dropped_body_gap["rendered_text_gap_count"] > 0:
            merged_examples = list(
                dict.fromkeys(
                    [
                        *rendered_gap["rendered_text_gap_examples"],
                        *dropped_body_gap["rendered_text_gap_examples"],
                    ]
                )
            )[:5]
            rendered_gap = {
                "rendered_text_gap_count": (
                    int(rendered_gap["rendered_text_gap_count"])
                    + int(dropped_body_gap["rendered_text_gap_count"])
                ),
                "rendered_text_gap_examples": merged_examples,
            }

    report = {
        "page_count": page_count,
        "blocks_count": raw_blocks_count,
        "section_heading_count": section_heading_count,
        "abstract_found": abstract_found,
        "abstract_span_status": abstract_span_status,
        "abstract_span_mode": abstract_span_mode,
        "abstract_island_count": abstract_island_count,
        "references_found": references_found,
        "figure_caption_count": figure_caption_count,
        "figure_asset_count": figure_asset_count,
        "grouped_figure_match_count": grouped_figure_match_count,
        "single_asset_figure_match_count": single_asset_figure_match_count,
        "held_figure_count": held_figure_count,
        "table_caption_count": table_caption_count,
        "table_asset_count": table_asset_count,
        "held_table_count": held_table_count,
        "formal_table_count": formal_table_count,
        "table_segment_count": table_segment_count,
        "ambiguous_table_match_count": ambiguous_table_match_count,
        "low_confidence_table_match_count": low_confidence_table_match_count,
        "low_confidence_insert_candidate_count": low_confidence_insert_candidate_count,
        "candidate_forced_count": candidate_forced_count,
        "media_without_caption_count": media_without_caption,
        "caption_without_media_count": caption_without_media,
        "empty_table_count": empty_tables,
        "frontmatter_quality": frontmatter_quality,
        "overall": overall,
        "needs_rebuild": needs_rebuild,
        "structural_blockers": structural_blockers,
        "soft_issues": soft_issues,
        "health_profile": profile,
        "waived_gates": waived_gates,
        "span_coverage": span,
        "span_coverage_quality": span.get("coverage_quality", "weak"),
        "degraded_mode_active": span.get("degraded_mode_active", True),
        "body_spine_quality": spine.get("_meta", {}).get("quality", "weak"),
        "body_anchor_pages": spine.get("_meta", {}).get("anchor_pages", []),
        "body_spine_sample_count": spine.get("_meta", {}).get("sample_count", 0),
        "layout_audit_status": layout.get("status", "unknown"),
        "layout_anomaly_pages": layout.get("anomaly_pages", []),
        "layout_anomaly_count": layout.get("anomaly_count", 0),
        "tail_boundary_confidence": tail_score.get("score", 0.0),
        "low_score_but_matched_count": low_score_matched_figures + low_score_matched_tables,
        "ambiguous_match_count": ambiguous_figure_match_count + ambiguous_table_match_count,
        "ambiguous_figure_match_count": ambiguous_figure_match_count,
        "unresolved_cluster_count": unresolved_cluster_count,
        "held_match_count": held_figure_count + held_table_count,
        "low_tail_boundary_confidence": low_tail_boundary_confidence,
        "hard_rule_decision_count": hard_rule_decision_count,
        "anchor_summary": anchor_summary,
        "zone_summary": zone_summary,
        "held_counts": held_counts,
        "page_text_coverage": page_text_coverage,
        "text_completeness_summary": text_completeness_summary,
        "rendered_text_gap_count": rendered_gap["rendered_text_gap_count"],
        "rendered_text_gap_examples": rendered_gap["rendered_text_gap_examples"],
        "figure_legend_completeness_total": formal_legend_total,
        "figure_legend_completeness_accounted": formal_legend_accounted,
        "figure_legend_completeness_gap_count": formal_legend_gaps,
        "figure_legend_completeness_ratio": (
            formal_legend_accounted / formal_legend_total if formal_legend_total > 0 else 1.0
        ),
    }

    # v2 additive fields — backward compatible
    issue_breakdown_v2 = {
        "caption_without_media": caption_without_media,
        "media_without_caption": media_without_caption,
        "empty_tables": empty_tables,
        "abstract_found": abstract_found,
        "references_found": references_found if isinstance(references_found, bool) else bool(references_found),
        "heading_total": section_heading_count,
        "formal_legend_gaps": formal_legend_gaps,
    }
    report["heading_total_v2"] = section_heading_count
    report["matched_figure_count_v2"] = len(figure_inventory.get("matched_figures", []))
    report["issue_breakdown_v2"] = issue_breakdown_v2

    if reader_payload is not None:
        rc = reader_payload.get("reader_coverage", {})
        report["figure_reader_coverage_total"] = rc.get("total", 0)
        report["figure_reader_coverage_accounted"] = rc.get("accounted", 0)
        report["figure_reader_coverage_gap_count"] = rc.get("gap_count", 0)
        report["figure_reader_coverage_ratio"] = rc.get("ratio", 1.0)
        reader_figures = reader_payload.get("reader_figures", [])
        reader_count = sum(
            1
            for figure in reader_figures
            if figure.get("reader_status") != "DEPRECATED" and figure.get("visual_groups")
        )
        report["figure_reader_count"] = reader_count

    report.update(decision_summary)

    role_gate_summary = _doc_attr(doc_structure, "role_gate_summary", None) or {}
    if role_gate_summary:
        report["role_gate_summary"] = role_gate_summary

    hard_degraded_reasons = []
    warning_reasons = []
    if span.get("coverage_quality", "weak") == "weak":
        warning_reasons.append(f"weak span coverage ({span.get('coverage_ratio', 0):.0%})")
    if spine.get("_meta", {}).get("quality", "weak") == "weak":
        warning_reasons.append("weak body spine")
    if layout.get("error_count", 0) > 0:
        warning_reasons.append(f"layout audit errors ({layout.get('error_count', 0)} errors)")

    if role_gate_summary.get("status") == "degraded":
        warning_reasons.append("OCR structural role gate degraded")

    def _score_distribution(scores: list[float]) -> dict:
        return {
            "high": sum(1 for s in scores if s >= 0.75),
            "medium": sum(1 for s in scores if 0.4 <= s < 0.75),
            "low": sum(1 for s in scores if s < 0.4),
        }

    fig_scores = []
    for mf in figure_inventory.get("matched_figures", []):
        cs = mf.get("caption_score", {})
        if "score" in cs:
            fig_scores.append(cs["score"])
    for rl in figure_inventory.get("rejected_legends", []):
        cs = rl.get("caption_score", {})
        if "score" in cs:
            fig_scores.append(cs["score"])

    table_scores = []
    for t in tables:
        ms = t.get("match_score", {})
        if "score" in ms:
            table_scores.append(ms["score"])

    report["figure_match_confidence_distribution"] = _score_distribution(fig_scores)
    report["table_match_confidence_distribution"] = _score_distribution(table_scores)

    layout_confidences = []
    page_layouts = _doc_attr(doc_structure, "page_layouts", None)
    if page_layouts:
        layout_confidences = [float(p.confidence) for p in page_layouts.values()]
    report["layout_confidence_distribution"] = _score_distribution(layout_confidences)

    low_confidence_figures = [s for s in fig_scores if s < 0.4]
    if low_confidence_figures:
        warning_reasons.append(f"low figure caption confidence ({len(low_confidence_figures)} figures)")
    low_confidence_tables = [s for s in table_scores if s < 0.4]
    if low_confidence_tables:
        warning_reasons.append(f"low table match confidence ({len(low_confidence_tables)} tables)")
    if formal_legend_gaps > 0:
        warning_reasons.append(
            f"figure legend completeness gap ({formal_legend_gaps} numbered legends unaccounted for)"
        )
    if reader_payload is not None and reader_payload.get("reader_coverage", {}).get("gap_count", 0) > 0:
        warning_reasons.append("reader_figure_coverage_gap")
    if rendered_gap["rendered_text_gap_count"] > 0:
        hard_degraded_reasons.append(
            f"rendered text gaps ({rendered_gap['rendered_text_gap_count']} segments missing from fulltext)"
        )
        if report.get("overall") == "green":
            report["overall"] = "yellow" if rendered_gap["rendered_text_gap_count"] == 1 else "red"

    report["hard_degraded_reasons"] = hard_degraded_reasons
    report["warning_reasons"] = warning_reasons
    report["degraded_reasons"] = hard_degraded_reasons
    if profile == "short_form":
        report["degraded_reason"] = "short_paper_format"

    # PR-3: status split — additive, preserves overall
    fig_status, fig_reasons = _compute_figure_status(figure_inventory)
    struct_status, struct_reasons = _compute_structure_status(
        structural_blockers, role_gate_summary.get("status")
    )
    tbl_status, tbl_reasons = _compute_table_status(
        formal_table_count=formal_table_count,
        table_asset_count=table_asset_count,
        ambiguous_count=ambiguous_table_match_count,
        low_confidence_count=low_confidence_table_match_count,
    )

    report["structure_status"] = struct_status
    report["figure_status"] = fig_status
    report["table_status"] = tbl_status
    report["dimension_statuses"] = {
        "structure": struct_status,
        "figure": fig_status,
        "table": tbl_status,
    }
    report["status_reasons"] = [
        {"scope": "structure", "reason": r} for r in struct_reasons
    ] + [
        {"scope": "figure", "reason": r} for r in fig_reasons
    ] + [
        {"scope": "table", "reason": r} for r in tbl_reasons
    ]

    return report


def build_span_coverage_health(blocks: list[dict]) -> dict:
    """Compute span metadata coverage health from structured blocks."""
    from paperforge.worker.ocr_document import _compute_span_coverage

    return _compute_span_coverage(blocks)


def build_spine_health(body_spine: dict) -> dict:
    quality = body_spine.get("_meta", {}).get("quality", "weak")
    return {
        "body_spine_quality": quality,
        "body_anchor_pages": body_spine.get("_meta", {}).get("anchor_pages", []),
        "body_spine_sample_count": body_spine.get("_meta", {}).get("sample_count", 0),
    }


def build_layout_audit_health(layout_audit: dict) -> dict:
    return {
        "layout_audit_status": layout_audit.get("status", "unknown"),
        "layout_anomaly_pages": layout_audit.get("anomaly_pages", []),
        "layout_anomaly_count": layout_audit.get("anomaly_count", 0),
    }


def build_ocr_raw_integrity_health(raw_blocks: list[dict]) -> dict:
    """Compute health stats for OCR raw text integrity.

    Counts recovered, unrecovered, and no-text-layer blocks from the
    _ocr_raw_status flags set by backfill_missing_text_from_pdf.
    """
    empty_candidates = 0
    backfilled = 0
    unrecovered = 0
    no_layer = 0
    mismatch = 0
    for block in raw_blocks:
        status = block.get("_ocr_raw_status", "")
        if status == "missing_text_recovered":
            empty_candidates += 1
            backfilled += 1
        elif status == "missing_text_unrecovered":
            empty_candidates += 1
            unrecovered += 1
            if block.get("_ocr_raw_error_type") == "no_pdf_text_layer":
                no_layer += 1
            else:
                mismatch += 1

    return {
        "empty_text_candidate_count": empty_candidates,
        "pdf_text_backfilled_count": backfilled,
        "unrecovered_empty_text_count": unrecovered,
        "no_pdf_text_layer_count": no_layer,
        "pdf_text_mismatch_count": mismatch,
    }


def write_ocr_health(health_root: Path, report: dict[str, Any]) -> None:
    from paperforge.core.io import write_json

    health_root.mkdir(parents=True, exist_ok=True)
    write_json(health_root / "ocr_health.json", report)


def collect_ocr_health_summary(vault: Path) -> list[dict[str, Any]]:
    """Scan OCR directories for health/ocr_health.json files and return summaries."""
    import json

    from paperforge.worker._utils import pipeline_paths

    paths = pipeline_paths(vault)
    ocr_root = paths.get("ocr")
    if not ocr_root or not ocr_root.exists():
        return []
    summaries: list[dict[str, Any]] = []
    for dir_path in sorted(ocr_root.iterdir()):
        if not dir_path.is_dir():
            continue
        health_path = dir_path / "health" / "ocr_health.json"
        if health_path.exists():
            try:
                health = json.loads(health_path.read_text(encoding="utf-8"))
                summaries.append({
                    "key": dir_path.name,
                    "overall": health.get("overall", "unknown"),
                    "page_count": health.get("page_count", 0),
                    "blocks_count": health.get("blocks_count", 0),
                    "figure_count": health.get("figure_caption_count", 0),
                    "table_count": health.get("table_caption_count", 0),
                })
            except Exception:
                continue
    return summaries
