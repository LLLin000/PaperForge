"""One figure/table association sequence for every producer.

First parse, derived rebuild and the read-only evidence builder used to run
slightly different sequences: first parse skipped `write_back_figure_roles`,
`resolve_media_asset_conflicts`, `attach_ownership_conflicts` and the explicit
table role writeback, while rebuild ran all of them. That is how the same page
could end up with different ownership depending on which path wrote it last
(`2BYRLKQS` p4: the table kept a figure asset in first parse).

This module owns the order. Callers keep their own persistence (files, reader
payload, hashes); they must not re-order these calls.
"""

from __future__ import annotations

from dataclasses import dataclass


@dataclass
class ObjectStageResult:
    figures: dict
    tables: dict
    reader_payload: dict


def run_association_stage(
    structured: list[dict],
    *,
    page_pdf_lines_by_page: dict[int, list[dict]] | None = None,
    arbiter: object | None = None,
) -> ObjectStageResult:
    """Match figures/tables and resolve their conflicts. Mutates roles, not files."""
    from paperforge.worker.ocr_bio import (
        _resolve_ref_start_page,
        post_ref_bio_cleanup,
        prune_figure_inventory_after_bio,
        residual_author_bio_pass,
    )
    from paperforge.worker.ocr_figure_reader import synthesize_reader_figures
    from paperforge.worker.ocr_figures import (
        attach_ownership_conflicts,
        build_figure_inventory,
        resolve_media_asset_conflicts,
        write_back_figure_roles,
    )
    from paperforge.worker.ocr_tables import build_table_inventory

    if arbiter is not None and getattr(arbiter, "mode", "off") != "off":
        get_bp = getattr(arbiter, "get_blueprint", None)
        prep_fn = getattr(arbiter, "prepare_document", None)
        if callable(prep_fn) and (not callable(get_bp) or get_bp() is None):
            prep_fn(structured)

    if arbiter is None:
        figures = build_figure_inventory(
            structured,
            page_pdf_lines_by_page=page_pdf_lines_by_page,
        )
    else:
        try:
            figures = build_figure_inventory(
                structured,
                page_pdf_lines_by_page=page_pdf_lines_by_page,
                arbiter=arbiter,
            )
        except TypeError as exc:
            if "arbiter" not in str(exc):
                raise
            figures = build_figure_inventory(
                structured,
                page_pdf_lines_by_page=page_pdf_lines_by_page,
            )
    # Early role promotion: the post-match stage must see figure_asset roles, and
    # the bio passes must see the promoted captions.
    write_back_figure_roles(figures, structured)

    residual_author_bio_pass(figures, structured, include_ambiguous=False, include_weak_matched=False)
    ref_start_page = _resolve_ref_start_page(structured)
    if ref_start_page is not None:
        post_ref_bio_cleanup(figures, structured, ref_start_page=ref_start_page)
        prune_figure_inventory_after_bio(figures)

    if arbiter is None:
        tables = build_table_inventory(structured)
    else:
        try:
            tables = build_table_inventory(structured, arbiter=arbiter)
        except TypeError as exc:
            if "arbiter" not in str(exc):
                raise
            tables = build_table_inventory(structured)
    # Reader synthesis consumes the inventory after conflict arbitration.
    resolve_media_asset_conflicts(figures, tables, structured=structured)

    # Phase 2 visual asset semantic filter: prune decorative badges & author portraits
    # from unmatched_assets AFTER table inventory + conflict resolution so no table
    # candidate can be hidden from build_table_inventory.
    if (
        arbiter is not None
        and getattr(arbiter, "mode", "off") == "hybrid"
        and figures.get("unmatched_assets")
    ):
        score_assets_fn = getattr(arbiter, "score_assets_real_figure_batch", None)
        if callable(score_assets_fn):
            total_pages = max((int(b.get("page", 0) or 0) for b in structured), default=1)
            by_pg_blocks: dict[int, list[dict]] = {}
            for b in structured:
                by_pg_blocks.setdefault(int(b.get("page", 0) or 0), []).append(b)
            cand_by_pg: dict[int, list[dict]] = {}
            for ua in figures["unmatched_assets"]:
                upg = int(ua.get("page", ua.get("page_num", 0)) or 0)
                if upg == 1 or (ref_start_page is not None and upg >= ref_start_page):
                    cand_by_pg.setdefault(upg, []).append(ua)
            pruned_keys: set[tuple[int, str]] = set()
            for upg, ulist in cand_by_pg.items():
                probs = score_assets_fn(upg, ulist, by_pg_blocks.get(upg, []), total_pages)
                if not probs:
                    continue
                for ua, p_real in zip(ulist, probs):
                    bb = ua.get("bbox") or [0, 0, 0, 0]
                    pw = float(ua.get("page_width") or 1200.0)
                    ph = float(ua.get("page_height") or 1600.0)
                    area = ((bb[2] - bb[0]) * (bb[3] - bb[1])) / max(1.0, pw * ph) if len(bb) >= 4 else 1.0
                    if p_real < 0.20 and area < 0.06:
                        pruned_keys.add((upg, str(ua.get("block_id", ""))))
                        ua["_non_body_media"] = True
                        if ref_start_page is not None and upg >= ref_start_page:
                            ua["role"] = "author_bio_asset"
                            ua["_object_owner_family"] = "author_bio"
                            ua["render_default"] = False
                            ua["index_default"] = False
                        arbiter.record_shadow_event({
                            "seam": "seam4_asset_semantic",
                            "page": upg,
                            "block_id": ua.get("block_id"),
                            "action": "prune_non_figure_asset",
                            "p_real_figure": round(p_real, 4),
                            "area": round(area, 4),
                            "applied": True,
                        })
            if pruned_keys:
                figures["unmatched_assets"] = [
                    ua for ua in figures["unmatched_assets"]
                    if (int(ua.get("page", ua.get("page_num", 0)) or 0), str(ua.get("block_id", ""))) not in pruned_keys
                ]

    attach_ownership_conflicts(figures, tables)
    reader_payload = synthesize_reader_figures(figures, structured_blocks=structured)
    return ObjectStageResult(figures=figures, tables=tables, reader_payload=reader_payload)


def commit_object_roles(
    structured: list[dict],
    figures: dict,
    tables: dict,
    *,
    arbiter: object | None = None,
) -> None:
    """Apply the resolved ownership to block roles. `apply_object_writebacks` is
    the single consumer of object claims; the table role writeback is the table
    counterpart and must run after it."""
    from paperforge.worker.ocr_object_writeback import apply_object_writebacks
    from paperforge.worker.ocr_tables import write_back_table_roles

    if arbiter is not None and getattr(arbiter, "mode", "off") != "off":
        get_bp = getattr(arbiter, "get_blueprint", None)
        prep_fn = getattr(arbiter, "prepare_document", None)
        if callable(prep_fn) and (not callable(get_bp) or get_bp() is None):
            prep_fn(structured)

    if arbiter is None:
        apply_object_writebacks(
            structured_blocks=structured,
            figure_inventory=figures,
            table_inventory=tables,
        )
    else:
        try:
            apply_object_writebacks(
                structured_blocks=structured,
                figure_inventory=figures,
                table_inventory=tables,
                arbiter=arbiter,
            )
        except TypeError as exc:
            if "arbiter" not in str(exc):
                raise
            apply_object_writebacks(
                structured_blocks=structured,
                figure_inventory=figures,
                table_inventory=tables,
            )
    write_back_table_roles(tables, structured)
