"""Layer 0: Document-Wide Deterministic Blueprint & PDF Native Style Authority.

Computes whole-document facts ONCE per paper (<2 ms, pure stdlib, zero ML/numpy)
and shares them across every OCR V3 stage:

1. Cross-page repeating chrome (running headers, footers, rotated journal watermarks).
2. Formula context connectors ("and", "where", "with" sandwiched between equations).
3. PDF native typography graph (`span_signature` / `span_metadata`):
   - Body baseline (font size, family, bold, italic, color)
   - Caption baseline & whether caption style is distinct from body style
   - Confirmed heading style tiers (H1 / H2 / H3)
   - Per-cluster empirical role priors for Style-Cluster Posterior Pooling
4. Document-wide structural landmarks (`total_pages`, `ref_start_page`).
"""

from __future__ import annotations

import re
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from typing import Any

ROLE_CLASSES = ("body", "heading", "figure_caption", "table_caption", "reference", "other")
_CLASS_TO_IDX = {c: i for i, c in enumerate(ROLE_CLASSES)}

_ROLE_TO_COARSE_CLASS = {
    "body_paragraph": "body",
    "abstract_body": "body",
    "backmatter_body": "body",
    "tail_candidate_body": "body",
    "section_heading": "heading",
    "subsection_heading": "heading",
    "sub_subsection_heading": "heading",
    "abstract_heading": "heading",
    "reference_heading": "heading",
    "backmatter_heading": "heading",
    "backmatter_boundary_heading": "heading",
    "figure_caption": "figure_caption",
    "figure_caption_candidate": "figure_caption",
    "table_caption": "table_caption",
    "table_caption_candidate": "table_caption",
    "reference_item": "reference",
}

RE_FIG_CAP = re.compile(r"^\s*(?:supplementary\s+|extended\s+data\s+)?fig(?:ure|\.)?\s*[sS]?\d+", re.I)
RE_TBL_CAP = re.compile(r"^\s*(?:supplementary\s+)?(?:table|tbl\.?|表|附表|续表)\s*[sS]?\d+", re.I)
RE_BODY_VERB_AFTER_FIG = re.compile(
    r"^\s*(?:fig(?:ure|\.)?|table|tbl\.?)\s*[sS]?\d+(?:\s*\([a-zA-Z0-9,\s\-–]+\)|[a-zA-Z])?\s+"
    r"(?:shows?|demonstrates?|illustrates?|presents?|summarizes?|depicts?|reveals?|compares?|indicates?|displays?|lists?|is\s+shown|was\s+used|can\s+be)\b",
    re.I,
)
RE_H3_NUM = re.compile(r"^\s*\d+\.\d+\.\d+\.?\s+\S")
RE_H2_NUM = re.compile(r"^\s*(?:\d+\.\d+\.?\s+\S|[A-Z]\.\s+[A-Z])")
RE_H1_NUM = re.compile(
    r"^\s*(?:\d+\.?\s+[A-Za-z\u4e00-\u9fff]|[IVX]{1,4}\.\s+[A-Z]|"
    r"第[一二三四五六七八九十\d]+[章节篇]|[一二三四五六七八九十]+[、.])"
)
RE_TOP_LEVEL_ANCHOR = re.compile(
    r"^\s*(?:introduction|background|materials?\s+and\s+methods?|patients?\s+and\s+methods?|"
    r"methods?|experimental(?:\s+section)?|results?(?:\s+and\s+discussion)?|discussion|"
    r"conclusions?|summary|acknowledg(?:e)?ments?|references|bibliography|"
    r"author\s+contributions?|competing\s+interests?|conflict\s+of\s+interest|"
    r"data\s+availability(?:\s+statement)?|funding|ethics(?:\s+statement)?|"
    r"目录|缩略语|引言|前言|材料与方法|资料与方法|结果|讨论|结论|参考文献)\s*$",
    re.I,
)
_RE_BOLD_FONT_NAME = re.compile(r"(?:bold|black|heavy|demi|semi|medi|simhei|heiti|\.b$|-b$|bd$)", re.I)
_RE_ITALIC_FONT_NAME = re.compile(r"(?:ital|obliq|slant|\.i$|-i$)", re.I)
_RE_DIGITS = re.compile(r"\d+")
_RE_FORMULA_CONNECTOR = re.compile(
    r"^\s*(?:and|or|where|with|for|when|if|then|thus|hence|here|such\s+that|subject\s+to|in\s+which|[,;:=])\s*[,;:]?\s*$",
    re.I,
)
_RE_IN_TEXT_FIG_MENTION = re.compile(
    r"\b(?:fig(?:ure|\.|s\.)?\s*[sS]?(\d{1,2})(?:\s*[a-zA-Z])?|图\s*(\d{1,2}))\b",
    re.I,
)
_RE_IN_TEXT_TBL_MENTION = re.compile(
    r"\b(?:tables?|tbl\.?)\s*[sS]?(\d{1,2})\b|表\s*(\d{1,2})",
    re.I,
)
_RE_STAT_OR_VALUE_EXPR = re.compile(
    r"(?:\b[npzr]\s*[=<>≤≥]\s*[#\d]|[±%°]|(?:\b(?:sd|se|ci|iqr|hr|or|rr)\b))",
    re.I,
)
_RE_TOC_OPAQUE_CODE = re.compile(r"^[a-zA-Z]{1,3}\d+[a-zA-Z]?$")
_RE_TOC_NON_SECTION = re.compile(
    r"^\s*(?:abstract|summary|lay\s+summary|keywords?|key\s+words?|references|bibliography|"
    r"acknowledg(?:e)?ments?|author\s+contributions?|authors['’]?\s+contributions?|"
    r"credit\s+authorship.*|author\s+details?|author\s+information|affiliations?|"
    r"rights\s+and\s+permissions|about\s+this\s+article|competing\s+interests?|"
    r"conflict\s+of\s+interest|funding|data\s+availability|ethics(?:\s+statement)?|"
    r"supplementary.*|electronic\s+supplementary.*|appendix.*|supporting\s+information|"
    r"(?:fig(?:ure|\.)?|table|tbl\.?)\s*[sS]?\d+.*|cover|"
    r"中\s*文\s*摘\s*要|英\s*文\s*摘\s*要|摘\s*要|关\s*键\s*词|目\s*录|参\s*考\s*文\s*献|致\s*谢|附\s*录.*|缩\s*略\s*语.*|个\s*人\s*简\s*历)\s*$",
    re.I,
)
_RE_LEADING_SEC_NUM = re.compile(
    r"^\s*(?:\d+(?:\.\d+){0,3}\.?|[IVX]{1,4}\.|[A-Z]\.|第[一二三四五六七八九十\d]+[章节篇]|[一二三四五六七八九十]+[、.])\s+"
)
_RE_DEST_FIG_EXPLICIT = re.compile(
    r"^(?:(?:link_)?l?fig(?:ure)?[\._-]?|[a-z0-9]+-fig-)0*(\d{1,2})$",
    re.I,
)
_RE_DEST_TBL_EXPLICIT = re.compile(
    r"^(?:(?:link_)?l?tab(?:le)?[\._-]?|[a-z0-9]+-tbl-)0*(\d{1,2})$",
    re.I,
)
_RE_DEST_FIG_ELSEVIER = re.compile(r"^(?:f|fig)0\d{3}(?:_\d+)?$", re.I)
_RE_DEST_TBL_ELSEVIER = re.compile(r"^(?:t|tab)0\d{3}(?:_\d+)?$", re.I)
_RE_DEST_REF = re.compile(r"^(?:b0\d{3}(?:_\d+)?|CR\d+|(?:bib|ref|cite)[\._-]?\w+)$", re.I)


@dataclass(frozen=True)
class PdfNativeHints:
    """Anti-pollution-validated native structural hints read from a PDF object tree (<1.5 ms).

    Every field is sanitized against real multi-publisher quirks (single-root title
    wrappers, flat/opaque TOCs, Elsevier 5-step IDs, 0-indexed dest pages, and large
    reused figure xrefs) before entering Layer 0 `DocumentBlueprint`.
    """

    toc_entries: tuple[tuple[int, str, int], ...] = ()  # (eff_level 1..3, clean_title, 1-based page)
    toc_is_flat: bool = False
    fig_anchor_pages: dict[int, int] = field(default_factory=dict)  # explicit fig_num -> 1-based page
    table_anchor_pages: dict[int, int] = field(default_factory=dict)  # explicit tbl_num -> 1-based page
    fig_dest_pages: frozenset[int] = field(default_factory=frozenset)  # all valid fig dest pages (incl. Elsevier)
    table_dest_pages: frozenset[int] = field(default_factory=frozenset)
    ref_anchor_page: int | None = None
    repeating_small_xref_boxes: dict[int, tuple[tuple[float, float, float, float], ...]] = field(default_factory=dict)


def _norm_heading_match_text(text: str) -> str:
    s = _RE_LEADING_SEC_NUM.sub("", str(text or "").strip())
    s = re.sub(r"[^\w\u4e00-\u9fff]+", " ", s.lower()).strip()
    return s


def parse_pdf_native_hints_raw(
    toc: list[Any] | None,
    named_dests: dict[str, Any] | None,
    xref_placements: dict[int, list[tuple[int, tuple[float, float, float, float], float]]] | None,
    total_pages: int,
) -> PdfNativeHints:
    """Pure-stdlib sanitizer turning raw PyMuPDF TOC / named_dests / image xrefs into safe hints."""
    max_pg = max(1, int(total_pages or 1))

    # ── 1. Publisher TOC (`doc.get_toc()`) with 6 anti-pollution guards ──
    clean_toc: list[tuple[int, str, int]] = []
    toc_is_flat = False
    raw_toc = [
        (int(item[0]), str(item[1] or "").strip(), int(item[2]))
        for item in (toc or [])
        if isinstance(item, (list, tuple)) and len(item) >= 3 and str(item[1] or "").strip()
    ]
    if len(raw_toc) >= 2:
        opaque_cnt = sum(1 for _, t, _ in raw_toc if _RE_TOC_OPAQUE_CODE.match(t))
        bad_pg_cnt = sum(1 for _, _, pg in raw_toc if pg < 1 or pg > max_pg)
        if opaque_cnt / len(raw_toc) <= 0.35 and bad_pg_cnt / len(raw_toc) <= 0.25:
            # Guard: detect single-root paper-title wrapper (56/79 real medical PDFs!),
            # but NEVER strip a sole lvl-1 entry that is itself a real top-level section (e.g. "1. Introduction").
            lvl1_entries = [t for t in raw_toc if t[0] == 1]
            lvl2_entries = [t for t in raw_toc if t[0] == 2]
            is_title_wrapper = (
                len(lvl1_entries) == 1
                and lvl1_entries[0][2] == 1
                and len(lvl2_entries) >= 2
                and not RE_TOP_LEVEL_ANCHOR.match(lvl1_entries[0][1])
                and not RE_H1_NUM.match(lvl1_entries[0][1])
            )
            root_offset = 1 if is_title_wrapper else 0
            eff_levels: set[int] = set()
            for lvl, title, pg in raw_toc:
                if pg < 1 or pg > max_pg or _RE_TOC_OPAQUE_CODE.match(title):
                    continue
                eff = lvl - root_offset
                if eff < 1:
                    continue  # paper title root wrapper
                if _RE_TOC_NON_SECTION.match(title):
                    continue
                eff_clamped = min(3, eff)
                eff_levels.add(eff_clamped)
                clean_toc.append((eff_clamped, title, pg))
            if len(clean_toc) >= 2 and eff_levels == {1}:
                toc_is_flat = True

    # ── 2. Named Destinations (`doc.resolve_names()`) with 5 anti-pollution guards ──
    fig_anchor_pages: dict[int, int] = {}
    table_anchor_pages: dict[int, int] = {}
    fig_dest_pages: set[int] = set()
    table_dest_pages: set[int] = set()
    ref_dest_pages: list[int] = []

    for name, info in (named_dests or {}).items():
        if not isinstance(info, dict) or "page" not in info:
            continue
        try:
            pg1 = int(info["page"]) + 1  # PyMuPDF resolve_names() is 0-indexed!
        except (TypeError, ValueError):
            continue
        if pg1 < 1 or pg1 > max_pg:
            continue
        key_s = str(name or "").strip()
        if not key_s:
            continue
        # Check Elsevier 4-digit 5-step IDs (f0005 / fig0005 / t0005 / tab0005) BEFORE explicit 1-based regex!
        if _RE_DEST_FIG_ELSEVIER.match(key_s):
            fig_dest_pages.add(pg1)
            continue
        if _RE_DEST_TBL_ELSEVIER.match(key_s):
            table_dest_pages.add(pg1)
            continue
        mf = _RE_DEST_FIG_EXPLICIT.match(key_s)
        if mf:
            fnum = int(mf.group(1))
            if 1 <= fnum <= 40:
                fig_anchor_pages.setdefault(fnum, pg1)
                fig_dest_pages.add(pg1)
            continue
        mt = _RE_DEST_TBL_EXPLICIT.match(key_s)
        if mt:
            tnum = int(mt.group(1))
            if 1 <= tnum <= 30:
                table_anchor_pages.setdefault(tnum, pg1)
                table_dest_pages.add(pg1)
            continue
        if _RE_DEST_REF.match(key_s) and pg1 >= max(2, max_pg // 2):
            ref_dest_pages.append(pg1)

    # Anti-pollution sanity gate: if all extracted explicit IDs are multiples of 5 (e.g. 5, 10, 15),
    # it is a 5-step publisher internal counter, not 1-based printed figure/table numbers.
    if len(fig_anchor_pages) >= 2 and all(k % 5 == 0 for k in fig_anchor_pages):
        fig_anchor_pages.clear()
    if len(table_anchor_pages) >= 2 and all(k % 5 == 0 for k in table_anchor_pages):
        table_anchor_pages.clear()

    ref_anchor_page = min(ref_dest_pages) if len(ref_dest_pages) >= 3 else None

    # ── 3. Repeating Image XRef (ONLY small margin/edge logos; NEVER mid-body small figures!) ──
    rep_boxes_by_pg: dict[int, list[tuple[float, float, float, float]]] = defaultdict(list)
    for _xr, places in (xref_placements or {}).items():
        distinct_pgs = {p for p, _, _ in places}
        if len(distinct_pgs) < 2:
            continue
        max_area = max((a for _, _, a in places), default=1.0)
        all_in_margin = all(
            (bb[3] <= 0.16 or bb[1] >= 0.84 or bb[2] <= 0.12 or bb[0] >= 0.88)
            for _, bb, _ in places
        )
        # Strict margin + area gate: repeating mid-body diagrams/icons stay untouched (HOLD),
        # and large reused scientific figures (e.g. 55ALSXAS 13.1% area) are always preserved.
        if all_in_margin and (max_area < 0.04 or (len(distinct_pgs) >= 3 and max_area < 0.06)):
            for pg1, bb, _ in places:
                if 1 <= pg1 <= max_pg:
                    rep_boxes_by_pg[pg1].append(bb)

    return PdfNativeHints(
        toc_entries=tuple(clean_toc),
        toc_is_flat=toc_is_flat,
        fig_anchor_pages=fig_anchor_pages,
        table_anchor_pages=table_anchor_pages,
        fig_dest_pages=frozenset(fig_dest_pages),
        table_dest_pages=frozenset(table_dest_pages),
        ref_anchor_page=ref_anchor_page,
        repeating_small_xref_boxes={pg: tuple(bxs) for pg, bxs in rep_boxes_by_pg.items()},
    )


def extract_pdf_native_hints_from_doc(fitz_doc: Any) -> PdfNativeHints:
    """Extract sanitized PdfNativeHints from an already-open PyMuPDF document (~2-3 ms total).

    Uses 2-step `pg.get_images(full=False)` -> `pg.get_image_rects(xref)` ONLY for xrefs
    appearing on >=2 pages (~220x faster than scanning `pg.get_image_info` across all pages).
    """
    try:
        n_pgs = len(fitz_doc)
        if n_pgs <= 0:
            return PdfNativeHints()
        toc = fitz_doc.get_toc()
        try:
            names = fitz_doc.resolve_names()
        except Exception:
            names = {}
        xref_pages: dict[int, set[int]] = defaultdict(set)
        for pno in range(n_pgs):
            for im in fitz_doc[pno].get_images(full=False):
                xr = int(im[0] or 0)
                if xr:
                    xref_pages[xr].add(pno)
        rep_xrefs = [xr for xr, pnos in xref_pages.items() if len(pnos) >= 2][:12]
        xref_placements: dict[int, list[tuple[int, tuple[float, float, float, float], float]]] = defaultdict(list)
        for xr in rep_xrefs:
            for pno in sorted(xref_pages[xr]):
                pg = fitz_doc[pno]
                pw, ph = max(1.0, float(pg.rect.width)), max(1.0, float(pg.rect.height))
                for r in pg.get_image_rects(xr):
                    x0 = max(0.0, min(1.0, float(r.x0) / pw))
                    y0 = max(0.0, min(1.0, float(r.y0) / ph))
                    x1 = max(x0, min(1.0, float(r.x1) / pw))
                    y1 = max(y0, min(1.0, float(r.y1) / ph))
                    area = (x1 - x0) * (y1 - y0)
                    xref_placements[xr].append((pno + 1, (x0, y0, x1, y1), area))
        return parse_pdf_native_hints_raw(toc, names, xref_placements, total_pages=n_pgs)
    except Exception:
        return PdfNativeHints()
_MACRO_ZONES = ("FRONTMATTER", "ABSTRACT", "BODY", "REFERENCES", "BACKMATTER")
_MACRO_TRANSITION_LOGP = {
    # (prev_zone, cur_zone): log-prob transition weight (monotone academic paper flow)
    ("FRONTMATTER", "FRONTMATTER"): 0.0,
    ("FRONTMATTER", "ABSTRACT"): -0.4,
    ("FRONTMATTER", "BODY"): -0.8,
    ("FRONTMATTER", "REFERENCES"): -6.0,
    ("FRONTMATTER", "BACKMATTER"): -6.0,
    ("ABSTRACT", "FRONTMATTER"): -3.5,
    ("ABSTRACT", "ABSTRACT"): 0.0,
    ("ABSTRACT", "BODY"): -0.3,
    ("ABSTRACT", "REFERENCES"): -5.5,
    ("ABSTRACT", "BACKMATTER"): -5.5,
    ("BODY", "FRONTMATTER"): -7.0,
    ("BODY", "ABSTRACT"): -5.5,
    ("BODY", "BODY"): 0.0,
    ("BODY", "REFERENCES"): -0.6,
    ("BODY", "BACKMATTER"): -1.2,
    ("REFERENCES", "FRONTMATTER"): -8.0,
    ("REFERENCES", "ABSTRACT"): -8.0,
    ("REFERENCES", "BODY"): -3.0,
    ("REFERENCES", "REFERENCES"): 0.0,
    ("REFERENCES", "BACKMATTER"): -0.8,
    ("BACKMATTER", "FRONTMATTER"): -8.0,
    ("BACKMATTER", "ABSTRACT"): -8.0,
    ("BACKMATTER", "BODY"): -3.5,
    ("BACKMATTER", "REFERENCES"): -2.5,
    ("BACKMATTER", "BACKMATTER"): 0.0,
}


@dataclass(frozen=True)
class PageVectorLayout:
    """Normalized PDF native vector rules/frames for a single page (pure stdlib)."""

    page: int
    h_rules: tuple[tuple[float, float, float], ...] = ()  # (x0, y, x1)
    v_rules: tuple[tuple[float, float, float], ...] = ()  # (x, y0, y1)
    box_frames: tuple[tuple[float, float, float, float], ...] = ()  # (x0, y0, x1, y1)
    three_line_table_bands: tuple[tuple[float, float, float, float], ...] = ()
    header_rule_y: float | None = None
    footer_rule_y: float | None = None

    def count_h_rules_in_box(self, box: tuple[float, float, float, float], min_rel_w: float = 0.55) -> int:
        x0, y0, x1, y1 = box
        bw = max(1e-4, x1 - x0)
        cnt = 0
        for rx0, ry, rx1 in self.h_rules:
            if y0 - 0.015 <= ry <= y1 + 0.015:
                ov = max(0.0, min(x1, rx1) - max(x0, rx0))
                if ov / bw >= min_rel_w:
                    cnt += 1
        return cnt

    def overlaps_table_band(self, box: tuple[float, float, float, float], min_iou: float = 0.25) -> bool:
        x0, y0, x1, y1 = box
        ba = max(1e-6, (x1 - x0) * (y1 - y0))
        for tx0, ty0, tx1, ty1 in self.three_line_table_bands:
            ox = max(0.0, min(x1, tx1) - max(x0, tx0))
            oy = max(0.0, min(y1, ty1) - max(y0, ty0))
            inter = ox * oy
            if inter <= 0:
                continue
            ta = max(1e-6, (tx1 - tx0) * (ty1 - ty0))
            if inter / min(ba, ta) >= min_iou:
                return True
        return False

    def has_separator_between(
        self, box_a: tuple[float, float, float, float], box_b: tuple[float, float, float, float]
    ) -> bool:
        """True if a wide horizontal/vertical PDF vector rule strictly separates box_a and box_b."""
        ax0, ay0, ax1, ay1 = box_a
        bx0, by0, bx1, by1 = box_b
        # Vertical separation (one above the other) with wide page/column horizontal rule between them
        top_y1 = min(ay1, by1)
        bot_y0 = max(ay0, by0)
        if bot_y0 > top_y1 + 0.004:
            ux0, ux1 = min(ax0, bx0), max(ax1, bx1)
            uw = max(1e-4, ux1 - ux0)
            for rx0, ry, rx1 in self.h_rules:
                if top_y1 <= ry <= bot_y0:
                    ov = max(0.0, min(ux1, rx1) - max(ux0, rx0))
                    if ov / uw >= 0.55 and (rx1 - rx0) >= 0.50:
                        return True
        # Horizontal separation (side by side) with tall vertical column divider between them
        left_x1 = min(ax1, bx1)
        right_x0 = max(ax0, bx0)
        if right_x0 > left_x1 + 0.004:
            uy0, uy1 = min(ay0, by0), max(ay1, by1)
            uh = max(1e-4, uy1 - uy0)
            for rx, ry0, ry1 in self.v_rules:
                if left_x1 <= rx <= right_x0:
                    ov = max(0.0, min(uy1, ry1) - max(uy0, ry0))
                    if ov / uh >= 0.55 and (ry1 - ry0) >= 0.35:
                        return True
        return False

    def is_above_header_rule(self, box: tuple[float, float, float, float]) -> bool:
        return self.header_rule_y is not None and box[3] <= self.header_rule_y + 0.006

    def is_below_footer_rule(self, box: tuple[float, float, float, float]) -> bool:
        return self.footer_rule_y is not None and box[1] >= self.footer_rule_y - 0.006


def build_page_vector_layout_from_drawings(
    page: int,
    drawings: list[dict[str, Any]],
    page_w: float,
    page_h: float,
) -> PageVectorLayout:
    """Distill PyMuPDF `get_cdrawings()` / `get_drawings()` into structural rules & table bands."""
    pw = max(1.0, float(page_w))
    ph = max(1.0, float(page_h))
    raw_h: list[tuple[float, float, float]] = []
    raw_v: list[tuple[float, float, float]] = []
    raw_boxes: list[tuple[float, float, float, float]] = []

    for d in drawings:
        rect = d.get("rect")
        if rect is None:
            continue
        if hasattr(rect, "x0"):
            rx0, ry0, rx1, ry1 = float(rect.x0), float(rect.y0), float(rect.x1), float(rect.y1)
        elif isinstance(rect, (list, tuple)) and len(rect) >= 4:
            rx0, ry0, rx1, ry1 = float(rect[0]), float(rect[1]), float(rect[2]), float(rect[3])
        else:
            continue
        x0 = max(0.0, min(1.0, rx0 / pw))
        y0 = max(0.0, min(1.0, ry0 / ph))
        x1 = max(x0, min(1.0, rx1 / pw))
        y1 = max(y0, min(1.0, ry1 / ph))
        w, h = x1 - x0, y1 - y0
        if w >= 0.18 and h <= 0.008:
            raw_h.append((x0, 0.5 * (y0 + y1), x1))
        elif h >= 0.15 and w <= 0.008:
            raw_v.append((0.5 * (x0 + x1), y0, y1))
        elif 0.22 <= w <= 0.96 and 0.035 <= h <= 0.85:
            if d.get("fill") is not None or d.get("color") is not None:
                raw_boxes.append((x0, y0, x1, y1))

    # Deduplicate horizontal rules by (y_bin, x0_bin, x1_bin)
    h_dedup: dict[tuple[int, int, int], tuple[float, float, float]] = {}
    for x0, y, x1 in raw_h:
        key = (round(y * 250), round(x0 * 40), round(x1 * 40))
        prev = h_dedup.get(key)
        if prev is None or (x1 - x0) > (prev[2] - prev[0]):
            h_dedup[key] = (x0, y, x1)
    h_rules = tuple(sorted(h_dedup.values(), key=lambda t: (t[1], t[0])))

    v_dedup: dict[tuple[int, int, int], tuple[float, float, float]] = {}
    for x, y0, y1 in raw_v:
        key = (round(x * 250), round(y0 * 40), round(y1 * 40))
        prev = v_dedup.get(key)
        if prev is None or (y1 - y0) > (prev[2] - prev[1]):
            v_dedup[key] = (x, y0, y1)
    v_rules = tuple(sorted(v_dedup.values(), key=lambda t: (t[0], t[1])))

    header_rule_y: float | None = None
    footer_rule_y: float | None = None
    for x0, y, x1 in h_rules:
        if (x1 - x0) >= 0.55:
            if 0.03 <= y <= 0.13:
                header_rule_y = y if header_rule_y is None else max(header_rule_y, y)
            elif 0.87 <= y <= 0.97:
                footer_rule_y = y if footer_rule_y is None else min(footer_rule_y, y)

    # Detect three-line academic table bands: >=2 wide x-aligned horizontal rules inside body area
    body_h = [r for r in h_rules if (r[2] - r[0]) >= 0.28 and 0.08 <= r[1] <= 0.92]
    bands: list[tuple[float, float, float, float]] = []
    used_idx: set[int] = set()
    for i, (x0, y0, x1) in enumerate(body_h):
        if i in used_idx:
            continue
        group_idxs = [i]
        gx0, gy0, gx1, gy1 = x0, y0, x1, y0
        for j in range(i + 1, len(body_h)):
            if j in used_idx:
                continue
            bx0, by, bx1 = body_h[j]
            if by - gy1 > 0.45:
                break
            ov_x = max(0.0, min(gx1, bx1) - max(gx0, bx0))
            min_w = max(1e-4, min(gx1 - gx0, bx1 - bx0))
            if ov_x / min_w >= 0.72:
                group_idxs.append(j)
                gx0, gx1 = min(gx0, bx0), max(gx1, bx1)
                gy1 = by
        if len(group_idxs) >= 2 and 0.04 <= (gy1 - gy0) <= 0.80:
            used_idx.update(group_idxs)
            bands.append((gx0, gy0, gx1, gy1))

    # Deduplicate box frames
    box_dedup: dict[tuple[int, int, int, int], tuple[float, float, float, float]] = {}
    for bx in raw_boxes:
        key = (round(bx[0] * 30), round(bx[1] * 30), round(bx[2] * 30), round(bx[3] * 30))
        box_dedup.setdefault(key, bx)

    return PageVectorLayout(
        page=page,
        h_rules=h_rules,
        v_rules=v_rules,
        box_frames=tuple(box_dedup.values()),
        three_line_table_bands=tuple(bands),
        header_rule_y=header_rule_y,
        footer_rule_y=footer_rule_y,
    )


def infer_page_dims(blocks: list[dict[str, Any]]) -> tuple[float, float]:
    max_x, max_y = 0.0, 0.0
    for b in blocks:
        pw = float(b.get("page_width") or 0.0)
        ph = float(b.get("page_height") or 0.0)
        if pw > 1.0 and ph > 1.0:
            return (pw, ph)
        bb = b.get("bbox") or b.get("block_bbox")
        if isinstance(bb, (list, tuple)) and len(bb) >= 4:
            max_x = max(max_x, float(bb[2]))
            max_y = max(max_y, float(bb[3]))
    return (max(1.0, max_x) if max_x > 1.0 else 1200.0, max(1.0, max_y) if max_y > 1.0 else 1600.0)


def norm_box(
    b: dict[str, Any],
    fallback_pw: float = 0.0,
    fallback_ph: float = 0.0,
) -> tuple[float, float, float, float]:
    bb = b.get("bbox") or b.get("block_bbox")
    pw = float(b.get("page_width") or fallback_pw or 0.0)
    ph = float(b.get("page_height") or fallback_ph or 0.0)
    if not (isinstance(bb, (list, tuple)) and len(bb) >= 4 and pw > 0 and ph > 0):
        return (0.0, 0.0, 0.0, 0.0)
    x0 = max(0.0, min(1.0, float(bb[0]) / pw))
    y0 = max(0.0, min(1.0, float(bb[1]) / ph))
    x1 = max(x0, min(1.0, float(bb[2]) / pw))
    y1 = max(y0, min(1.0, float(bb[3]) / ph))
    return (x0, y0, x1, y1)


def extract_pdf_style(block: dict[str, Any]) -> dict[str, Any]:
    """Extract authoritative PDF native typography from span_signature / span_metadata."""
    sig = block.get("span_signature")
    sig = sig if isinstance(sig, dict) else {}
    meta = block.get("span_metadata")

    font_size: float | None = None
    for k in ("font_size_median", "font_size"):
        v = sig.get(k)
        if v is not None:
            try:
                fv = float(v)
                if fv > 0:
                    font_size = fv
                    break
            except (TypeError, ValueError):
                pass

    family = str(sig.get("font_family_norm") or "").strip()
    is_bold = bool(sig.get("bold"))
    is_italic = bool(sig.get("italic"))
    is_colored = bool(sig.get("is_colored"))
    rel_override: float | None = None

    if isinstance(meta, dict):
        if font_size is None and meta.get("size") is not None:
            try:
                fv = float(meta["size"])
                if fv > 0:
                    font_size = fv
            except (TypeError, ValueError):
                pass
        for rk in ("relative_font_size", "font_size_ratio"):
            if meta.get(rk) is not None:
                try:
                    rel_override = float(meta[rk])
                    break
                except (TypeError, ValueError):
                    pass
        if not family:
            family = str(meta.get("font") or meta.get("font_family") or "").strip()
        is_bold = is_bold or bool(meta.get("is_bold") or meta.get("bold"))
        is_italic = is_italic or bool(meta.get("is_italic") or meta.get("italic"))
        if meta.get("color") not in (None, 0):
            is_colored = True
    elif isinstance(meta, list) and meta:
        sizes: list[float] = []
        fams: list[str] = []
        for s in meta:
            if not isinstance(s, dict):
                continue
            if s.get("size") is not None:
                try:
                    fv = float(s["size"])
                    if fv > 0:
                        sizes.append(fv)
                except (TypeError, ValueError):
                    pass
            fn = str(s.get("font") or s.get("font_family") or "").strip()
            if fn:
                fams.append(fn)
            if s.get("bold") or s.get("is_bold"):
                is_bold = True
            if s.get("italic") or s.get("is_italic"):
                is_italic = True
            if s.get("color") not in (None, 0):
                is_colored = True
        if font_size is None and sizes:
            sizes.sort()
            font_size = sizes[len(sizes) // 2]
        if not family and fams:
            family = Counter(fams).most_common(1)[0][0]

    # Strip embedded PDF subset prefix like "ABCDEF+CharisSIL-Italic"
    if "+" in family and len(family.split("+", 1)[0]) == 6:
        family = family.split("+", 1)[1]
    fam_norm = family.lower()
    if fam_norm:
        if _RE_BOLD_FONT_NAME.search(fam_norm):
            is_bold = True
        if _RE_ITALIC_FONT_NAME.search(fam_norm):
            is_italic = True

    return {
        "font_size": font_size,
        "font_size_bucket": round(font_size * 2.0) / 2.0 if font_size is not None else None,
        "font_family": fam_norm,
        "is_bold": is_bold,
        "is_italic": is_italic,
        "is_colored": is_colored,
        "rel_override": rel_override,
        "has_style": (font_size is not None and font_size > 0) or rel_override is not None,
    }


@dataclass
class DocumentBlueprint:
    """Immutable Layer 0 whole-document facts shared across all OCR V3 seams."""

    repeating_chrome_keys: frozenset[tuple[int, str]] = field(default_factory=frozenset)
    non_figure_icon_keys: frozenset[tuple[int, str]] = field(default_factory=frozenset)
    formula_connector_keys: frozenset[tuple[int, str]] = field(default_factory=frozenset)
    has_body_style: bool = False
    body_font_size: float | None = None
    body_font_family: str = ""
    body_is_bold: bool = False
    body_is_italic: bool = False
    body_is_colored: bool = False
    has_caption_style: bool = False
    caption_font_size: float | None = None
    caption_font_family: str = ""
    caption_style_distinct_from_body: bool = False
    tier_by_sig: dict[tuple[float | None, str], str] = field(default_factory=dict)
    max_heading_fs: float = 0.0
    cluster_by_key: dict[tuple[int, str], tuple[float | None, str, bool, bool, bool]] = field(default_factory=dict)
    cluster_page_spread: dict[tuple[float | None, str, bool, bool, bool], int] = field(default_factory=dict)
    cluster_role_priors: dict[tuple[float | None, str, bool, bool, bool], tuple[int, list[float]]] = field(default_factory=dict)
    fig_mention_pages: dict[int, tuple[int, ...]] = field(default_factory=dict)
    table_mention_pages: dict[int, tuple[int, ...]] = field(default_factory=dict)
    macro_zone_by_key: dict[tuple[int, str], str] = field(default_factory=dict)
    split_continuation_prev: dict[tuple[int, str], tuple[int, str]] = field(default_factory=dict)
    toc_heading_level_by_key: dict[tuple[int, str], str] = field(default_factory=dict)
    toc_is_flat: bool = False
    pdf_fig_anchor_pages: dict[int, int] = field(default_factory=dict)
    pdf_table_anchor_pages: dict[int, int] = field(default_factory=dict)
    pdf_fig_dest_pages: frozenset[int] = field(default_factory=frozenset)
    pdf_table_dest_pages: frozenset[int] = field(default_factory=frozenset)
    total_pages: int = 1
    ref_start_page: int | None = None

    def first_fig_mention_page(self, fig_num: int) -> int | None:
        pgs = self.fig_mention_pages.get(int(fig_num))
        return pgs[0] if pgs else None

    def first_table_mention_page(self, tbl_num: int) -> int | None:
        pgs = self.table_mention_pages.get(int(tbl_num))
        return pgs[0] if pgs else None

    def macro_zone_for(self, block: dict[str, Any]) -> str:
        pg = int(block.get("page") or 1)
        bid = str(block.get("block_id") or "")
        return self.macro_zone_by_key.get((pg, bid), "BODY")

    def matches_body_style(self, block: dict[str, Any]) -> bool:
        if not self.has_body_style or self.body_font_size is None:
            return False
        st = extract_pdf_style(block)
        if not st["has_style"] or st["font_size"] is None:
            return False
        if abs(st["font_size"] - self.body_font_size) > max(0.45, self.body_font_size * 0.05):
            return False
        if self.body_font_family and st["font_family"] and st["font_family"] != self.body_font_family:
            return False
        if st["is_bold"] != self.body_is_bold or st["is_italic"] != self.body_is_italic:
            return False
        return True

    def matches_caption_style(self, block: dict[str, Any]) -> bool:
        if not self.has_caption_style or self.caption_font_size is None:
            return False
        st = extract_pdf_style(block)
        if not st["has_style"] or st["font_size"] is None:
            return False
        if abs(st["font_size"] - self.caption_font_size) > max(0.45, self.caption_font_size * 0.05):
            return False
        if self.caption_font_family and st["font_family"] and st["font_family"] != self.caption_font_family:
            return False
        return True

    def is_body_prose_masquerading_as_caption(self, block: dict[str, Any]) -> bool:
        """True when a candidate legend is actually body prose by text + PDF typography."""
        txt = str(block.get("text") or "").strip()
        if not txt:
            return False
        # Case 1: Inline body mention ("Fig. 6(a) presents...", "Fig. 7 shows...")
        if RE_BODY_VERB_AFTER_FIG.match(txt):
            if not self.has_body_style or self.matches_body_style(block) or not self.matches_caption_style(block):
                return True
        # Case 2: Unnumbered prose fragment in body font when caption font is distinct
        if (
            self.caption_style_distinct_from_body
            and not RE_FIG_CAP.match(txt)
            and not RE_TBL_CAP.match(txt)
            and len(txt) >= 45
            and self.matches_body_style(block)
            and not self.matches_caption_style(block)
        ):
            return True
        return False


def build_document_blueprint(
    structured_blocks: list[dict[str, Any]],
    *,
    pdf_hints: PdfNativeHints | None = None,
) -> DocumentBlueprint:
    """Compute Layer 0 global document blueprint once per paper (<2 ms, pure stdlib)."""
    if not structured_blocks:
        return DocumentBlueprint()

    by_page: dict[int, list[int]] = defaultdict(list)
    for idx, b in enumerate(structured_blocks):
        by_page[int(b.get("page") or 1)].append(idx)
    total_pages = max(by_page.keys(), default=1)
    page_dims = {pg: infer_page_dims([structured_blocks[i] for i in idxs]) for pg, idxs in by_page.items()}

    # 1. Cross-page repeating chrome (strictly margin/edge bands ONLY; never mid-body prose or stats!)
    slot_pages: dict[tuple[Any, ...], set[int]] = defaultdict(set)
    slot_keys: dict[tuple[Any, ...], list[tuple[int, str]]] = defaultdict(list)
    edge_text_pages: dict[tuple[str, str], set[int]] = defaultdict(set)
    edge_text_keys: dict[tuple[str, str], list[tuple[int, str]]] = defaultdict(list)

    for b in structured_blocks:
        pg = int(b.get("page") or 1)
        bid = str(b.get("block_id") or "")
        txt = str(b.get("text") or "").strip()
        rl = str(b.get("raw_label") or "").lower()
        if not txt or len(txt) > 120 or rl in ("image", "figure", "chart", "table"):
            continue
        if RE_FIG_CAP.match(txt) or RE_TBL_CAP.match(txt) or RE_TOP_LEVEL_ANCHOR.match(txt):
            continue
        fpw, fph = page_dims[pg]
        x0, y0, x1, y1 = norm_box(b, fpw, fph)
        band = (
            "top" if y1 <= 0.13
            else "bottom" if y0 >= 0.87
            else "side" if (x1 <= 0.12 or x0 >= 0.88 or rl == "aside_text")
            else "chrome_rl" if rl in ("header", "footer", "number")
            else ""
        )
        # Anti-pollution gate: never classify mid-body text (e.g. repeated "n = 10", "n = 20") as chrome!
        if not band:
            continue
        masked = _RE_DIGITS.sub("#", " ".join(txt.lower().split()))
        if not masked:
            continue
        # Protect statistical expressions (e.g. "n = #", "p < #.#") even near page borders
        if _RE_STAT_OR_VALUE_EXPR.search(masked) and rl not in ("header", "footer", "number", "aside_text"):
            continue
        slot = (round(x0 * 20), round(y0 * 20), round(x1 * 20), round(y1 * 20), masked)
        slot_pages[slot].add(pg)
        slot_keys[slot].append((pg, bid))
        if band in ("top", "bottom", "side"):
            ek = (band, masked)
            edge_text_pages[ek].add(pg)
            edge_text_keys[ek].append((pg, bid))

    chrome_keys: set[tuple[int, str]] = set()
    min_repeat = 3 if total_pages >= 4 else 2
    for slot, pgs in slot_pages.items():
        if len(pgs) >= min_repeat:
            chrome_keys.update(slot_keys[slot])
    for ek, pgs in edge_text_pages.items():
        if len(pgs) >= min_repeat:
            chrome_keys.update(edge_text_keys[ek])

    # 1b. Non-figure micro-icons (ORCID/email/bullet badges) & repeating corner image badges
    icon_keys: set[tuple[int, str]] = set()
    img_badge_pages: dict[tuple[int, int, int, int], set[int]] = defaultdict(set)
    img_badge_keys: dict[tuple[int, int, int, int], list[tuple[int, str]]] = defaultdict(list)
    for b in structured_blocks:
        rl = str(b.get("raw_label") or "").lower()
        role = str(b.get("role") or "")
        if rl not in ("image", "figure", "chart") and role not in ("figure_asset", "media_asset"):
            continue
        pg = int(b.get("page") or 1)
        bid = str(b.get("block_id") or "")
        fpw, fph = page_dims[pg]
        x0, y0, x1, y1 = norm_box(b, fpw, fph)
        w, h = max(0.0, x1 - x0), max(0.0, y1 - y0)
        area = w * h
        # Micro-icons (<0.3% page area & <7.5% span, e.g. ORCID / email / bullet icons)
        if area > 0.0 and area < 0.003 and max(w, h) < 0.075:
            icon_keys.add((pg, bid))
            continue
        # Small corner publisher/journal logos repeating in the same top/bottom edge slot
        if area > 0.0 and area < 0.035 and (y1 <= 0.14 or y0 >= 0.86):
            bslot = (round(x0 * 20), round(y0 * 20), round(x1 * 20), round(y1 * 20))
            img_badge_pages[bslot].add(pg)
            img_badge_keys[bslot].append((pg, bid))
    for bslot, pgs in img_badge_pages.items():
        if len(pgs) >= 2:
            icon_keys.update(img_badge_keys[bslot])

    # 2. Formula context connectors ("and", "where", "with" sandwiched beside display_formula)
    formula_conn: set[tuple[int, str]] = set()
    formula_rls = {"display_formula", "formula", "formula_number"}
    for pg, idxs in by_page.items():
        fpw, fph = page_dims[pg]
        for pos, idx in enumerate(idxs):
            b = structured_blocks[idx]
            rl = str(b.get("raw_label") or "").lower()
            txt = str(b.get("text") or "").strip()
            if str(b.get("role") or "") != "unknown_structural" or rl != "text" or not txt or len(txt) > 30:
                continue
            if not _RE_FORMULA_CONNECTOR.match(txt):
                continue
            _, y0, _, y1 = norm_box(b, fpw, fph)
            near_formula = False
            if pos > 0:
                pb = structured_blocks[idxs[pos - 1]]
                _, _, _, py1 = norm_box(pb, fpw, fph)
                if (str(pb.get("raw_label") or "").lower() in formula_rls or pb.get("role") == "display_formula") and -0.02 <= (y0 - py1) <= 0.06:
                    near_formula = True
            if not near_formula and pos + 1 < len(idxs):
                nb = structured_blocks[idxs[pos + 1]]
                _, ny0, _, _ = norm_box(nb, fpw, fph)
                if (str(nb.get("raw_label") or "").lower() in formula_rls or nb.get("role") == "display_formula") and -0.02 <= (ny0 - y1) <= 0.06:
                    near_formula = True
            if near_formula:
                formula_conn.add((pg, str(b.get("block_id") or "")))

    # 3. Document Typography Graph (body baseline, caption baseline, heading tiers, style clusters)
    body_sizes: list[float] = []
    body_fams: Counter[str] = Counter()
    body_bold_cnt = body_italic_cnt = body_color_cnt = body_total = 0
    cap_sizes: list[float] = []
    cap_fams: Counter[str] = Counter()
    ref_start_page: int | None = None
    styles_cache = [extract_pdf_style(b) for b in structured_blocks]

    for b, st in zip(structured_blocks, styles_cache):
        role = str(b.get("role") or "")
        txt = str(b.get("text") or "").strip()
        pg = int(b.get("page") or 1)
        if role == "reference_heading" or (role == "reference_item" and pg >= max(2, total_pages // 2)):
            if ref_start_page is None or pg < ref_start_page:
                ref_start_page = pg
        if not st["has_style"]:
            continue
        if role == "body_paragraph" and len(txt) >= 60:
            body_total += 1
            if st["font_size"] is not None:
                body_sizes.append(st["font_size"])
            if st["font_family"]:
                body_fams[st["font_family"]] += 1
            body_bold_cnt += int(st["is_bold"])
            body_italic_cnt += int(st["is_italic"])
            body_color_cnt += int(st["is_colored"])
        elif (
            role in ("figure_caption", "table_caption")
            and (RE_FIG_CAP.match(txt) or RE_TBL_CAP.match(txt))
            and not RE_BODY_VERB_AFTER_FIG.match(txt)
            and len(txt) >= 25
        ):
            if st["font_size"] is not None:
                cap_sizes.append(st["font_size"])
            if st["font_family"]:
                cap_fams[st["font_family"]] += 1

    body_sizes.sort()
    body_fs = body_sizes[len(body_sizes) // 2] if body_sizes else None
    body_fam = body_fams.most_common(1)[0][0] if body_fams else ""
    body_is_bold = body_total > 0 and (body_bold_cnt / body_total) >= 0.6
    body_is_italic = body_total > 0 and (body_italic_cnt / body_total) >= 0.6
    body_is_colored = body_total > 0 and (body_color_cnt / body_total) >= 0.6

    cap_sizes.sort()
    cap_fs = cap_sizes[len(cap_sizes) // 2] if cap_sizes else None
    cap_fam = cap_fams.most_common(1)[0][0] if cap_fams else ""
    cap_distinct = bool(
        body_fs is not None
        and cap_fs is not None
        and (abs(cap_fs - body_fs) >= 0.45 or (cap_fam and body_fam and cap_fam != body_fam))
    )

    heading_style_votes: dict[tuple[float | None, str], Counter[str]] = defaultdict(Counter)
    max_heading_fs = body_fs or 0.0
    cluster_by_key: dict[tuple[int, str], tuple[float | None, str, bool, bool, bool]] = {}
    cluster_pages: dict[tuple[float | None, str, bool, bool, bool], set[int]] = defaultdict(set)
    cluster_class_counts: dict[tuple[float | None, str, bool, bool, bool], list[int]] = defaultdict(
        lambda: [0] * len(ROLE_CLASSES)
    )

    for b, st in zip(structured_blocks, styles_cache):
        pg = int(b.get("page") or 1)
        bid = str(b.get("block_id") or "")
        role = str(b.get("role") or "")
        if not st["has_style"]:
            continue
        cid = (
            st["font_size_bucket"],
            st["font_family"],
            st["is_bold"] and not body_is_bold,
            st["is_italic"] and not body_is_italic,
            st["is_colored"] and not body_is_colored,
        )
        cluster_by_key[(pg, bid)] = cid
        cluster_pages[cid].add(pg)
        if role in ("section_heading", "subsection_heading", "sub_subsection_heading"):
            heading_style_votes[(st["font_size_bucket"], st["font_family"])][role] += 1
            if st["font_size_bucket"] is not None:
                max_heading_fs = max(max_heading_fs, st["font_size_bucket"])
        if role != "unknown_structural" and (pg, bid) not in chrome_keys:
            coarse = _ROLE_TO_COARSE_CLASS.get(role, "other")
            cluster_class_counts[cid][_CLASS_TO_IDX[coarse]] += 1

    tier_by_sig = {sig: votes.most_common(1)[0][0] for sig, votes in heading_style_votes.items()}
    cluster_page_spread = {cid: len(pgs) for cid, pgs in cluster_pages.items()}
    cluster_role_priors: dict[tuple[float | None, str, bool, bool, bool], tuple[int, list[float]]] = {}
    for cid, cnts in cluster_class_counts.items():
        tot = sum(cnts)
        if tot > 0:
            denom = float(tot + len(ROLE_CLASSES))
            cluster_role_priors[cid] = (tot, [(c + 1.0) / denom for c in cnts])

    # 4. In-text citation anchors (which pages mention Fig. N / Table N in running prose)
    fig_mentions_raw: dict[int, set[int]] = defaultdict(set)
    tbl_mentions_raw: dict[int, set[int]] = defaultdict(set)
    for b in structured_blocks:
        role = str(b.get("role") or "")
        rl = str(b.get("raw_label") or "").lower()
        if role in ("figure_caption", "table_caption", "reference_item", "noise", "page_header", "page_footer"):
            continue
        if rl in ("image", "figure", "chart", "table", "header", "footer", "number", "reference", "reference_content"):
            continue
        txt = str(b.get("text") or "").strip()
        if len(txt) < 25:
            continue
        pg = int(b.get("page") or 1)
        if ref_start_page is not None and pg > ref_start_page and role not in ("body_paragraph", "backmatter_body"):
            continue
        # Skip formal caption beginnings even if still unpromoted
        is_cap_start = bool(
            (RE_FIG_CAP.match(txt) or RE_TBL_CAP.match(txt)) and not RE_BODY_VERB_AFTER_FIG.match(txt)
        )
        scan_txt = txt[24:] if is_cap_start else txt
        for m in _RE_IN_TEXT_FIG_MENTION.finditer(scan_txt):
            num_s = m.group(1) or m.group(2)
            if num_s and num_s.isdigit():
                n = int(num_s)
                if 1 <= n <= 40:
                    fig_mentions_raw[n].add(pg)
        for m in _RE_IN_TEXT_TBL_MENTION.finditer(scan_txt):
            num_s = m.group(1) or m.group(2)
            if num_s and num_s.isdigit():
                n = int(num_s)
                if 1 <= n <= 30:
                    tbl_mentions_raw[n].add(pg)

    fig_mention_pages = {n: tuple(sorted(pgs)) for n, pgs in fig_mentions_raw.items()}
    table_mention_pages = {n: tuple(sorted(pgs)) for n, pgs in tbl_mentions_raw.items()}

    # 5. Merge sanitized PDF Native Hints (TOC, named destinations, repeating small image xrefs)
    toc_heading_level_by_key: dict[tuple[int, str], str] = {}
    toc_is_flat = False
    pdf_fig_anchor_pages: dict[int, int] = {}
    pdf_table_anchor_pages: dict[int, int] = {}
    pdf_fig_dest_pages: frozenset[int] = frozenset()
    pdf_table_dest_pages: frozenset[int] = frozenset()

    if pdf_hints is not None:
        toc_is_flat = bool(pdf_hints.toc_is_flat)
        pdf_fig_anchor_pages = dict(pdf_hints.fig_anchor_pages)
        pdf_table_anchor_pages = dict(pdf_hints.table_anchor_pages)
        pdf_fig_dest_pages = pdf_hints.fig_dest_pages
        pdf_table_dest_pages = pdf_hints.table_dest_pages
        if ref_start_page is None and pdf_hints.ref_anchor_page is not None:
            ref_start_page = pdf_hints.ref_anchor_page

        # (5a) Repeating small margin image xref -> exact integer logo/badge suppression
        # Requires margin position + small area + NO adjacent formal Fig caption on that page (else HOLD!)
        if pdf_hints.repeating_small_xref_boxes:
            fig_cap_boxes_by_pg: dict[int, list[tuple[float, float, float, float]]] = defaultdict(list)
            for b in structured_blocks:
                txt_c = str(b.get("text") or "").strip()
                if txt_c and RE_FIG_CAP.match(txt_c) and not RE_BODY_VERB_AFTER_FIG.match(txt_c):
                    cpg = int(b.get("page") or 1)
                    fig_cap_boxes_by_pg[cpg].append(norm_box(b, *page_dims[cpg]))
            for b in structured_blocks:
                rl = str(b.get("raw_label") or "").lower()
                role = str(b.get("role") or "")
                if rl not in ("image", "figure", "chart") and role not in ("figure_asset", "media_asset"):
                    continue
                pg = int(b.get("page") or 1)
                rep_boxes = pdf_hints.repeating_small_xref_boxes.get(pg)
                if not rep_boxes:
                    continue
                fpw, fph = page_dims[pg]
                bx0, by0, bx1, by1 = norm_box(b, fpw, fph)
                b_area = max(0.0, (bx1 - bx0) * (by1 - by0))
                in_margin = by1 <= 0.16 or by0 >= 0.84 or bx1 <= 0.12 or bx0 >= 0.88
                if b_area >= 0.06 or not in_margin:
                    continue  # hard safety cap: never suppress a mid-body or large figure
                # HOLD if a formal Fig. N caption sits right next to this asset
                near_fig_cap = any(
                    max(0.0, max(bx0, cx0) - min(bx1, cx1)) <= 0.08
                    and max(0.0, max(by0, cy0) - min(by1, cy1)) <= 0.08
                    for cx0, cy0, cx1, cy1 in fig_cap_boxes_by_pg.get(pg, ())
                )
                if near_fig_cap:
                    continue
                for rx0, ry0, rx1, ry1 in rep_boxes:
                    ox = max(0.0, min(bx1, rx1) - max(bx0, rx0))
                    oy = max(0.0, min(by1, ry1) - max(by0, ry0))
                    inter = ox * oy
                    if inter <= 0:
                        continue
                    r_area = max(1e-6, (rx1 - rx0) * (ry1 - ry0))
                    union = max(1e-6, b_area + r_area - inter)
                    if (inter / union) >= 0.45 or (inter / max(1e-6, b_area)) >= 0.75:
                        icon_keys.add((pg, str(b.get("block_id") or "")))
                        break

        # (5b) Publisher TOC -> unique-candidate alignment with explicit HOLD on ambiguity!
        if pdf_hints.toc_entries:
            from difflib import SequenceMatcher

            _LVL_TO_ROLE = {
                1: "section_heading",
                2: "subsection_heading",
                3: "sub_subsection_heading",
            }
            for eff_lvl, toc_title, toc_pg in pdf_hints.toc_entries:
                norm_toc = _norm_heading_match_text(toc_title)
                if len(norm_toc) < 2:
                    continue
                chosen_key: tuple[int, str] | None = None
                for offset_idx, cand_pg in enumerate((toc_pg, toc_pg + 1, toc_pg - 1)):
                    if cand_pg not in by_page:
                        continue
                    min_sim = 0.90 if offset_idx == 0 else 1.0  # off-page fallback requires EXACT match!
                    hits: list[tuple[float, tuple[int, str]]] = []
                    for idx in by_page[cand_pg]:
                        b = structured_blocks[idx]
                        bid = str(b.get("block_id") or "")
                        if (cand_pg, bid) in chrome_keys or (cand_pg, bid) in toc_heading_level_by_key:
                            continue
                        rl = str(b.get("raw_label") or "").lower()
                        if rl in ("image", "figure", "chart", "table", "header", "footer", "number", "reference", "reference_content"):
                            continue
                        txt = str(b.get("text") or "").strip()
                        if not txt or len(txt) > 140 or (len(txt) > 65 and txt.endswith(".")):
                            continue
                        if RE_FIG_CAP.match(txt) or RE_TBL_CAP.match(txt):
                            continue
                        norm_blk = _norm_heading_match_text(txt)
                        if not norm_blk:
                            continue
                        if norm_blk == norm_toc:
                            sim = 1.0
                        elif min_sim < 1.0 and len(norm_toc) >= 6 and abs(len(norm_blk) - len(norm_toc)) <= max(4, int(len(norm_toc) * 0.2)):
                            sim = SequenceMatcher(None, norm_toc, norm_blk).ratio()
                        else:
                            sim = 0.0
                        if sim >= min_sim:
                            hits.append((sim, (cand_pg, bid)))
                    if len(hits) == 1:
                        chosen_key = hits[0][1]
                        break
                    if len(hits) >= 2:
                        # Ambiguity gate: if two blocks tie or closely compete on the same page -> HOLD!
                        hits.sort(key=lambda t: t[0], reverse=True)
                        if hits[0][0] >= 0.98 and hits[0][0] - hits[1][0] >= 0.05:
                            chosen_key = hits[0][1]
                        break  # do NOT fall through to +/-1 page when same page is ambiguous
                if chosen_key is not None:
                    toc_heading_level_by_key[chosen_key] = _LVL_TO_ROLE.get(eff_lvl, "subsection_heading")

    # 6. Full-document 1D Viterbi macro zone decoding (FRONTMATTER -> ABSTRACT -> BODY -> REFERENCES -> BACKMATTER)
    macro_zone_by_key = decode_macro_zones(
        structured_blocks,
        chrome_keys=chrome_keys,
        total_pages=total_pages,
        ref_start_page=ref_start_page,
    )

    bp = DocumentBlueprint(
        repeating_chrome_keys=frozenset(chrome_keys),
        non_figure_icon_keys=frozenset(icon_keys),
        formula_connector_keys=frozenset(formula_conn),
        has_body_style=body_fs is not None and body_fs > 0,
        body_font_size=body_fs,
        body_font_family=body_fam,
        body_is_bold=body_is_bold,
        body_is_italic=body_is_italic,
        body_is_colored=body_is_colored,
        has_caption_style=cap_fs is not None and cap_fs > 0,
        caption_font_size=cap_fs,
        caption_font_family=cap_fam,
        caption_style_distinct_from_body=cap_distinct,
        tier_by_sig=tier_by_sig,
        max_heading_fs=max_heading_fs,
        cluster_by_key=cluster_by_key,
        cluster_page_spread=cluster_page_spread,
        cluster_role_priors=cluster_role_priors,
        fig_mention_pages=fig_mention_pages,
        table_mention_pages=table_mention_pages,
        macro_zone_by_key=macro_zone_by_key,
        toc_heading_level_by_key=toc_heading_level_by_key,
        toc_is_flat=toc_is_flat,
        pdf_fig_anchor_pages=pdf_fig_anchor_pages,
        pdf_table_anchor_pages=pdf_table_anchor_pages,
        pdf_fig_dest_pages=pdf_fig_dest_pages,
        pdf_table_dest_pages=pdf_table_dest_pages,
        total_pages=total_pages,
        ref_start_page=ref_start_page,
    )
    bp.split_continuation_prev = detect_split_paragraph_continuations(structured_blocks, bp)
    return bp


def decode_macro_zones(
    structured_blocks: list[dict[str, Any]],
    *,
    chrome_keys: set[tuple[int, str]] | frozenset[tuple[int, str]] = frozenset(),
    total_pages: int = 1,
    ref_start_page: int | None = None,
) -> dict[tuple[int, str], str]:
    """1D Viterbi decoder over the 5 monotone academic paper macro zones (<0.5 ms)."""
    n_blocks = len(structured_blocks)
    if n_blocks == 0:
        return {}
    n_states = len(_MACRO_ZONES)
    dp = [[-1e9] * n_states for _ in range(n_blocks)]
    back = [[0] * n_states for _ in range(n_blocks)]
    max_pg = max(1, total_pages)

    def _emission(b: dict[str, Any], idx: int) -> list[float]:
        pg = int(b.get("page") or 1)
        bid = str(b.get("block_id") or "")
        role = str(b.get("role") or "")
        rc = str(b.get("role_candidate") or role)
        rl = str(b.get("raw_label") or "").lower()
        txt = str(b.get("text") or "").strip()
        pg_ratio = pg / max_pg
        e = [0.0, 0.0, 0.0, 0.0, 0.0]  # FRONTMATTER, ABSTRACT, BODY, REFERENCES, BACKMATTER
        if (pg, bid) in chrome_keys or role in ("noise", "page_header", "page_footer"):
            return e  # neutral observation so running chrome never triggers zone switches
        if rl in ("doc_title",) or role in ("paper_title", "authors", "affiliation", "frontmatter_noise"):
            e[0] += 3.5
        if rl == "abstract" or role in ("abstract_heading", "abstract_body") or rc in ("abstract_heading", "abstract_body"):
            e[1] += 4.0 if pg <= 2 else 0.5
        if re.match(r"^\s*(?:abstract|summary|lay\s+summary|摘要|摘\s*要)\b", txt, re.I) and len(txt) <= 40 and pg <= 2:
            e[1] += 3.5
        if re.match(r"^\s*(?:1\.?\s+)?(?:introduction|background|引言|前言)\s*$", txt, re.I):
            e[2] += 4.5
        if role in ("section_heading", "subsection_heading", "sub_subsection_heading", "body_paragraph"):
            e[2] += 1.2
        if role in ("reference_heading", "reference_item") or rl in ("reference", "reference_content"):
            e[3] += 4.5
        if re.match(r"^\s*(?:references|bibliography|参考文献)\s*$", txt, re.I):
            e[3] += 5.0
        if role in ("backmatter_heading", "backmatter_body", "backmatter_boundary_heading", "author_bio", "author_bio_asset"):
            e[4] += 3.5
        if re.match(r"^\s*(?:appendix|supplementary|supporting\s+information|acknowledg|author\s+contributions|conflict|competing\s+interests|funding|data\s+availability)\b", txt, re.I) and len(txt) <= 80:
            e[4] += 2.5 if pg_ratio >= 0.55 else 0.5
        # Soft positional priors
        if pg == 1 and idx < min(12, n_blocks):
            e[0] += 0.8
            e[3] -= 3.0
            e[4] -= 2.5
        elif pg >= 3:
            e[0] -= 3.0
            e[1] -= 2.0
        if ref_start_page is not None:
            if pg < ref_start_page:
                e[3] -= 2.0
            elif pg > ref_start_page:
                e[2] -= 0.4
        return e

    em0 = _emission(structured_blocks[0], 0)
    init_bias = [0.6, 0.0, -0.3, -4.0, -4.0]
    for s in range(n_states):
        dp[0][s] = em0[s] + init_bias[s]

    for t in range(1, n_blocks):
        em = _emission(structured_blocks[t], t)
        prev_dp = dp[t - 1]
        for s in range(n_states):
            zs = _MACRO_ZONES[s]
            best_v = -1e18
            best_p = 0
            for p in range(n_states):
                v = prev_dp[p] + _MACRO_TRANSITION_LOGP[(_MACRO_ZONES[p], zs)]
                if v > best_v:
                    best_v = v
                    best_p = p
            dp[t][s] = best_v + em[s]
            back[t][s] = best_p

    best_last = max(range(n_states), key=lambda s: dp[n_blocks - 1][s])
    states = [0] * n_blocks
    states[n_blocks - 1] = best_last
    for t in range(n_blocks - 2, -1, -1):
        states[t] = back[t + 1][states[t + 1]]

    out: dict[tuple[int, str], str] = {}
    for b, st_i in zip(structured_blocks, states):
        pg = int(b.get("page") or 1)
        bid = str(b.get("block_id") or "")
        out[(pg, bid)] = _MACRO_ZONES[st_i]
    return out


def detect_split_paragraph_continuations(
    structured_blocks: list[dict[str, Any]],
    blueprint: DocumentBlueprint,
) -> dict[tuple[int, str], tuple[int, str]]:
    """Detect body paragraphs split across page/column breaks or floating figures/tables.

    Returns mapping `(cont_page, cont_block_id) -> (prev_page, prev_block_id)`.
    Requires:
      - Both blocks are body prose (`body_paragraph`) and match body typography (if available);
      - Previous block does NOT end with sentence-ending punctuation (`.?!。？！:`);
      - Continuation block starts with a lowercase letter, hyphenated continuation, or CJK char
        without list/heading prefix;
      - Only floating objects/chrome (figures, tables, captions, headers, footers) sit between them,
        within at most 1 page jump.
    """
    cont_map: dict[tuple[int, str], tuple[int, str]] = {}
    last_body: tuple[int, str, dict[str, Any]] | None = None
    _FLOAT_OR_CHROME = frozenset({
        "noise", "page_header", "page_footer", "figure_asset", "media_asset",
        "figure_caption", "figure_caption_candidate", "figure_inner_text",
        "table_html", "table_asset", "table_caption", "table_caption_candidate",
        "table_note", "footnote", "display_formula", "formula_number",
    })
    for b in structured_blocks:
        pg = int(b.get("page") or 1)
        bid = str(b.get("block_id") or "")
        role = str(b.get("role") or "")
        rc = str(b.get("role_candidate") or role)
        if (pg, bid) in blueprint.repeating_chrome_keys or role in _FLOAT_OR_CHROME or rc in _FLOAT_OR_CHROME:
            continue
        if role not in ("body_paragraph", "abstract_body") and rc not in ("body_paragraph", "abstract_body"):
            last_body = None
            continue
        txt = str(b.get("text") or "").strip()
        if len(txt) < 20:
            last_body = None
            continue
        if last_body is not None:
            prev_pg, prev_bid, prev_b = last_body
            prev_txt = str(prev_b.get("text") or "").strip()
            if (
                0 <= (pg - prev_pg) <= 1
                and prev_txt
                and prev_txt[-1] not in ".?!。？！:;\"”’)"
                and (txt[0].islower() or prev_txt.endswith("-") or (ord(txt[0]) >= 0x4E00 and not RE_H1_NUM.match(txt)))
                and not RE_FIG_CAP.match(txt)
                and not RE_TBL_CAP.match(txt)
                and (not blueprint.has_body_style or (blueprint.matches_body_style(prev_b) and blueprint.matches_body_style(b)))
            ):
                cont_map[(pg, bid)] = (prev_pg, prev_bid)
        last_body = (pg, bid, b)
    return cont_map


def infer_authoritative_heading_level(
    text: str,
    style: dict[str, Any],
    blueprint: DocumentBlueprint,
    seed_role: str = "",
) -> str:
    """Resolve H1/H2/H3 by explicit numbering > standard anchors > PDF native style > seed."""
    if RE_H3_NUM.match(text):
        return "sub_subsection_heading"
    if RE_H2_NUM.match(text):
        return "subsection_heading"
    if RE_H1_NUM.match(text):
        return "section_heading"
    if RE_TOP_LEVEL_ANCHOR.match(text):
        return "section_heading"

    if style["has_style"] and blueprint.has_body_style and blueprint.body_font_size:
        fs_ratio = (
            style["rel_override"]
            if style["rel_override"] is not None
            else (style["font_size"] / blueprint.body_font_size if style["font_size"] is not None else 1.0)
        )
        matched_tier = blueprint.tier_by_sig.get((style["font_size_bucket"], style["font_family"]))
        if matched_tier in ("section_heading", "subsection_heading", "sub_subsection_heading"):
            if matched_tier == "sub_subsection_heading" and fs_ratio >= 1.22:
                return "section_heading"
            return matched_tier
        if fs_ratio >= 1.18:
            return "section_heading"
        bold_over = style["is_bold"] and not blueprint.body_is_bold
        fam_diff = bool(style["font_family"]) and style["font_family"] != blueprint.body_font_family
        if fs_ratio >= 1.05 or bold_over or fam_diff:
            return "subsection_heading"
        return "sub_subsection_heading"

    if seed_role in ("section_heading", "subsection_heading", "sub_subsection_heading"):
        return seed_role
    return "subsection_heading"


def xy_cut_plus_order(
    blocks: list[dict[str, Any]],
    page_width: float,
    page_height: float = 0.0,
) -> list[dict[str, Any]]:
    """XY-Cut++ hierarchical-mask reading order for multi-column/spanning/sidebar pages (<0.5 ms).

    Four-phase pure-geometry algorithm:
      1. Pre-mask cross-layout spanning elements (wide titles, spanning abstracts/figures/tables)
         so they never bridge across and hide column gutters.
      2. Split non-spanning blocks into horizontal bands separated by spanning elements.
      3. Recursively apply density-adaptive XY-Cut within each band (prioritizing clean vertical
         column gutters so multi-column & sidebar text stays strictly left-to-right column-major).
      4. Re-insert spanning elements in exact vertical order between bands; blocks without valid
         bboxes keep their original relative positions safely at the front.
    """
    if len(blocks) <= 1:
        return list(blocks)

    no_bbox: list[dict[str, Any]] = []
    indexed: list[tuple[int, float, float, float, float, dict[str, Any]]] = []
    max_x, max_y = float(page_width or 0.0), float(page_height or 0.0)
    for orig_i, b in enumerate(blocks):
        bb = b.get("bbox") or b.get("block_bbox")
        if isinstance(bb, (list, tuple)) and len(bb) >= 4 and float(bb[2]) > float(bb[0]) and float(bb[3]) > float(bb[1]):
            x0, y0, x1, y1 = float(bb[0]), float(bb[1]), float(bb[2]), float(bb[3])
            max_x = max(max_x, x1)
            max_y = max(max_y, y1)
            indexed.append((orig_i, x0, y0, x1, y1, b))
        else:
            no_bbox.append(b)
    if len(indexed) <= 1:
        return no_bbox + [t[5] for t in indexed]

    pw = max(1.0, max_x)
    ph = max(1.0, max_y)
    min_x_gap = max(4.0, pw * 0.012)
    min_y_gap = max(3.0, ph * 0.008)

    def _find_cuts(
        items: list[tuple[int, float, float, float, float, dict[str, Any]]],
        axis: str,
        min_gap: float,
    ) -> list[list[tuple[int, float, float, float, float, dict[str, Any]]]]:
        if len(items) <= 1:
            return [items]
        lo_i, hi_i = (1, 3) if axis == "x" else (2, 4)
        s_items = sorted(items, key=lambda t: (t[lo_i], t[hi_i], t[0]))
        groups: list[list[tuple[int, float, float, float, float, dict[str, Any]]]] = [[s_items[0]]]
        cur_max = s_items[0][hi_i]
        for it in s_items[1:]:
            if it[lo_i] - cur_max >= min_gap:
                groups.append([it])
                cur_max = it[hi_i]
            else:
                groups[-1].append(it)
                if it[hi_i] > cur_max:
                    cur_max = it[hi_i]
        return groups

    def _recursive_xy(
        items: list[tuple[int, float, float, float, float, dict[str, Any]]],
        depth: int = 0,
    ) -> list[dict[str, Any]]:
        if len(items) <= 1:
            return [t[5] for t in items]
        if depth > 14:
            return [t[5] for t in sorted(items, key=lambda t: (t[2], t[1], t[0]))]

        # Prioritize vertical column splitting when clean column gutters exist
        v_groups = _find_cuts(items, "x", min_x_gap)
        if len(v_groups) >= 2:
            out: list[dict[str, Any]] = []
            for vg in v_groups:
                out.extend(_recursive_xy(vg, depth + 1))
            return out

        h_groups = _find_cuts(items, "y", min_y_gap)
        if len(h_groups) >= 2:
            out = []
            for hg in h_groups:
                out.extend(_recursive_xy(hg, depth + 1))
            return out

        return [t[5] for t in sorted(items, key=lambda t: (t[2], t[1], t[0]))]

    # Phase 1: Pre-mask full-width spanning elements ONLY when narrower column blocks exist
    narrow_cnt = sum(1 for _, x0, _, x1, _, _ in indexed if (x1 - x0) < pw * 0.52)
    spanning: list[tuple[int, float, float, float, float, dict[str, Any]]] = []
    regular: list[tuple[int, float, float, float, float, dict[str, Any]]] = []
    if narrow_cnt >= 2:
        for it in indexed:
            _, x0, _, x1, _, _ = it
            w = x1 - x0
            crosses_mid = x0 < pw * 0.44 and x1 > pw * 0.56
            if w >= pw * 0.58 and crosses_mid:
                spanning.append(it)
            else:
                regular.append(it)
    else:
        regular = indexed

    if not spanning:
        return no_bbox + _recursive_xy(regular)

    # Phase 2 & 4: Partition regular blocks into vertical bands around spanning anchors
    spanning.sort(key=lambda t: (t[2], t[1], t[0]))
    bands: list[list[tuple[int, float, float, float, float, dict[str, Any]]]] = [[] for _ in range(len(spanning) + 1)]
    for it in regular:
        y_mid = 0.5 * (it[2] + it[4])
        placed = len(spanning)
        for s_idx, sp in enumerate(spanning):
            sp_mid = 0.5 * (sp[2] + sp[4])
            if y_mid < sp_mid:
                placed = s_idx
                break
        bands[placed].append(it)

    ordered: list[dict[str, Any]] = list(no_bbox)
    for b_idx, band_items in enumerate(bands):
        if band_items:
            ordered.extend(_recursive_xy(band_items))
        if b_idx < len(spanning):
            ordered.append(spanning[b_idx][5])
    return ordered
