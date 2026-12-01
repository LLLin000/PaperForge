from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any

_SUBPANEL_MICRO_LABEL_PATTERN = re.compile(
    r"^\s*(?:Fig(?:ure)?\.?)\s*(\d+)\s*\.?\s*[a-z]\s*$",
    flags=re.IGNORECASE,
)

_SPLIT_CAPTION_PANEL_CONTINUATION_PATTERN = re.compile(
    r"^\s*(?:[A-Z]\s*(?:and|&|[-–—,])\s*[A-Z]\s*[,.:]|"
    r"\([a-zA-Z](?:\s*[-–—,]\s*[a-zA-Z])?\)\s+[A-Z])",
)


@dataclass
class FigureCorpus:
    """Immutable facts extracted from structured blocks.

    This dataclass stores raw, unfiltered data plus computed layout profiles.
    No derived hypotheses or candidate logic lives here.
    """

    blocks: list[dict]
    page_width: float
    raw_legends: list[dict] = field(default_factory=list)
    raw_assets: list[dict] = field(default_factory=list)
    locator_candidates: list[dict] = field(default_factory=list)
    page_layouts: dict[int, Any] = field(default_factory=dict)

    @classmethod
    def from_blocks(cls, blocks: list[dict], page_width: float = 1200) -> FigureCorpus:
        from paperforge.worker.ocr_document import _build_page_layout_profiles

        from . import ocr_figures

        raw_legends = [
            b for b in blocks if ocr_figures._match_role(b) in {"figure_caption", "figure_caption_candidate"}
        ]
        raw_assets = [
            b for b in blocks if ocr_figures._match_role(b) in {"figure_asset", "media_asset"}
        ]
        locator_candidates = [
            b for b in raw_legends if ocr_figures._is_previous_page_legend_locator(b)
        ]
        return cls(
            blocks=list(blocks),
            page_width=page_width,
            raw_legends=raw_legends,
            raw_assets=raw_assets,
            locator_candidates=locator_candidates,
            page_layouts=_build_page_layout_profiles(blocks),
        )


@dataclass
class FigureCandidateIndex:
    """Derived hypotheses and candidates built from a FigureCorpus.

    These are derived interpretations — lists of formal legends, deduped legends
    (currently same as formal_legends — dedup over groups may be added later),
    rejected legends that didn't meet criteria for formal status, candidate
    groups built from assets, and per-page maps for sidecar/competition detection.
    """

    formal_legends: list[dict]
    held_legends: list[dict]
    rejected_legends: list[dict]
    deduped_legends: list[dict]
    candidate_groups: list[dict]
    competing_caption_pages: set[int]
    sidecar_candidates: dict[int, list[dict]]
    bundle_source_legend_ids: set[str]
    locator_candidates: list[dict]
    composite_parent_candidates: list[dict] = field(default_factory=list)

    @classmethod
    def from_corpus(cls, corpus: FigureCorpus, *, arbiter: Any = None) -> FigureCandidateIndex:
        from . import ocr_figures

        bp = None
        if arbiter is not None and getattr(arbiter, "mode", "off") == "hybrid":
            get_bp = getattr(arbiter, "get_blueprint", None)
            if callable(get_bp):
                bp = get_bp()

        # Layer 0 micro-icon & repeating journal badge filter (ORCID/email/bullet icons)
        if bp is not None and bp.non_figure_icon_keys:
            kept_assets = []
            for a in corpus.raw_assets:
                akey = (int(a.get("page", a.get("page_num", 0)) or 0), str(a.get("block_id", "")))
                if akey in bp.non_figure_icon_keys:
                    a["_non_body_media"] = True
                    continue
                kept_assets.append(a)
            corpus.raw_assets = kept_assets

        formal_legends = [
            b
            for b in corpus.raw_legends
            if ocr_figures._is_formal_legend(
                str(b.get("text", "")), b, corpus.page_width
            )
            and not (bp is not None and bp.is_body_prose_masquerading_as_caption(b))
        ]

        # 1. Sub-panel micro-label filter (e.g. "Fig5.a", "Fig5.b", "Fig6. a"):
        # when the same page already carries a full formal legend (>=25 chars) for
        # figure N, bare micro-labels belong to figure_inner_text, not formal_legends.
        full_fig_nums_by_page: dict[int, set[int]] = {}
        for leg in formal_legends:
            txt = str(leg.get("text", "")).strip()
            pg = int(leg.get("page", leg.get("page_num", 0)) or 0)
            if len(txt) >= 25 and not _SUBPANEL_MICRO_LABEL_PATTERN.match(txt):
                fnum = ocr_figures._extract_figure_number(txt)
                if fnum is not None:
                    full_fig_nums_by_page.setdefault(pg, set()).add(fnum)

        filtered_formal: list[dict] = []
        for leg in formal_legends:
            txt = str(leg.get("text", "")).strip()
            pg = int(leg.get("page", leg.get("page_num", 0)) or 0)
            m_micro = _SUBPANEL_MICRO_LABEL_PATTERN.match(txt)
            if m_micro and int(m_micro.group(1)) in full_fig_nums_by_page.get(pg, set()):
                leg["_subpanel_micro_label"] = True
                continue
            filtered_formal.append(leg)

        # 2. Split caption continuation merge (AJR/Radiology pattern):
        # e.g. #5 "Fig. 3—MRI-gross..." immediately followed by #6 "A and B, Coronal..."
        merged_continuations: set[int] = set()
        for idx, leg in enumerate(filtered_formal):
            txt = str(leg.get("text", "")).strip()
            if ocr_figures._extract_figure_number(txt) is not None:
                continue
            if not _SPLIT_CAPTION_PANEL_CONTINUATION_PATTERN.match(txt):
                continue
            pg = int(leg.get("page", leg.get("page_num", 0)) or 0)
            bb = leg.get("bbox") or leg.get("block_bbox") or []
            if len(bb) < 4:
                continue
            # Look for an immediately preceding numbered legend in the same column
            best_parent: dict | None = None
            best_gap = 65.0
            for cand in filtered_formal:
                if cand is leg:
                    continue
                if int(cand.get("page", cand.get("page_num", 0)) or 0) != pg:
                    continue
                if ocr_figures._extract_figure_number(str(cand.get("text", ""))) is None:
                    continue
                cbb = cand.get("bbox") or cand.get("block_bbox") or []
                if len(cbb) < 4:
                    continue
                v_gap = float(bb[1]) - float(cbb[3])
                if not (-8.0 <= v_gap <= best_gap):
                    continue
                h_ov = max(0.0, min(float(bb[2]), float(cbb[2])) - max(float(bb[0]), float(cbb[0])))
                min_w = max(1.0, min(float(bb[2] - bb[0]), float(cbb[2] - cbb[0])))
                if h_ov / min_w >= 0.45:
                    best_gap = v_gap
                    best_parent = cand
            if best_parent is not None:
                best_parent["text"] = f"{str(best_parent.get('text', '')).rstrip()}\n{txt}"
                best_parent.setdefault("_merged_caption_continuation_ids", []).append(leg.get("block_id"))
                leg["_split_caption_continuation_of"] = best_parent.get("block_id")
                merged_continuations.add(idx)

        formal_legends = [leg for idx, leg in enumerate(filtered_formal) if idx not in merged_continuations]

        for leg in formal_legends:
            text = str(leg.get("text", ""))
            if ocr_figures._is_figure_continuation_caption(text):
                leg["_figure_continuation"] = True
                leg["_continuation_base_number"] = ocr_figures._extract_base_figure_number(text)
        rejected_legends = [b for b in corpus.raw_legends if b not in formal_legends]
        candidate_groups = ocr_figures._build_candidate_figure_groups_from_assets(
            corpus.raw_assets,
            corpus.blocks,
            formal_legends,
            page_width=corpus.page_width,
            arbiter=arbiter,
        )
        competing_caption_pages = {
            int(leg.get("page"))
            for leg in formal_legends
            if leg.get("page") is not None
            and ocr_figures._extract_figure_number(str(leg.get("text", "")))
            is not None
        }
        # Populate sidecar_candidates: pages with >=2 aligned narrow captions.
        sidecar_candidates: dict[int, list[dict]] = {}
        _legends_by_page: dict[int, list[dict]] = {}
        for leg in formal_legends:
            _legends_by_page.setdefault(int(leg.get("page", 0) or 0), []).append(leg)
        for sp, spl in _legends_by_page.items():
            narrow_set = ocr_figures._same_page_narrow_caption_column(spl, corpus.page_width)
            if len(narrow_set) >= 2:
                sidecar_candidates[sp] = narrow_set

        # Single-caption 37-like sidecar rescue: pages with one narrow caption
        # that has a same-row right-side image (left-caption/right-image pattern).
        # Primary same-page matching misses these — the sidecar pass can rescue them.
        for sp, spl in _legends_by_page.items():
            if sp in sidecar_candidates:
                continue
            for leg in spl:
                if ocr_figures._is_single_narrow_sidecar_caption(
                    leg, corpus.raw_assets, page_width=corpus.page_width
                ):
                    sidecar_candidates[sp] = [leg]
                    break

        # Populate bundle_source_legend_ids: legends on pages with >=3 numbered legends
        # and zero assets on that page.
        bundle_source_legend_ids = ocr_figures._identify_bundle_source_legend_ids(
            formal_legends, corpus.raw_assets
        )

        # Populate composite_parent_candidates: same-page atomic groups with
        # horizontal alignment + vertical adjacency (2x2 grid, columnar stacks).
        composite_parent_candidates = ocr_figures._build_composite_parent_figure_groups_visual_only(
            candidate_groups,
            corpus.raw_assets,
            corpus.blocks,
            corpus.page_width,
        )
        return cls(
            formal_legends=formal_legends,
            held_legends=[],
            rejected_legends=rejected_legends,
            deduped_legends=formal_legends,
            candidate_groups=candidate_groups,
            competing_caption_pages=competing_caption_pages,
            sidecar_candidates=sidecar_candidates,
            bundle_source_legend_ids=bundle_source_legend_ids,
            locator_candidates=corpus.locator_candidates,
            composite_parent_candidates=composite_parent_candidates,
        )
