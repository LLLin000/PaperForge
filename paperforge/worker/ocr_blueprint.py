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
    total_pages: int = 1
    ref_start_page: int | None = None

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


def build_document_blueprint(structured_blocks: list[dict[str, Any]]) -> DocumentBlueprint:
    """Compute Layer 0 global document blueprint once per paper (<2 ms, pure stdlib)."""
    if not structured_blocks:
        return DocumentBlueprint()

    by_page: dict[int, list[int]] = defaultdict(list)
    for idx, b in enumerate(structured_blocks):
        by_page[int(b.get("page") or 1)].append(idx)
    total_pages = max(by_page.keys(), default=1)
    page_dims = {pg: infer_page_dims([structured_blocks[i] for i in idxs]) for pg, idxs in by_page.items()}

    # 1. Cross-page repeating chrome (running headers, footers, rotated journal watermarks)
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
        masked = _RE_DIGITS.sub("#", " ".join(txt.lower().split()))
        if not masked:
            continue
        slot = (round(x0 * 20), round(y0 * 20), round(x1 * 20), round(y1 * 20), masked)
        slot_pages[slot].add(pg)
        slot_keys[slot].append((pg, bid))
        band = (
            "top" if y1 <= 0.11
            else "bottom" if y0 >= 0.89
            else "side" if (x1 <= 0.12 or x0 >= 0.88 or rl == "aside_text")
            else ""
        )
        if band:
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

    return DocumentBlueprint(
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
        total_pages=total_pages,
        ref_start_page=ref_start_page,
    )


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
