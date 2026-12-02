"""DS-1B: Top-K on-demand L3/L2 PDF grounding resolver from existing OCR artifacts.

Pure stdlib only — zero new database tables, zero PDF re-parsing, zero
document re-encoding. Runs only on the final top-K hits returned by R6.
"""

from __future__ import annotations

import json
import re
import unicodedata
from pathlib import Path
from typing import Any

_RE_OBJ_LOC = re.compile(r"(?:^|:)(?:figure|table):p(\d+):(\d+)$", re.I)
_RE_LATEX_WRAP = re.compile(r"\$([^$]+)\$")
_RE_TOKEN = re.compile(r"[a-z0-9]{2,}|\d+")
_NOISE_ROLES = frozenset({"noise", "header", "footer", "page_number"})


def _fold_text(text: str) -> str:
    cleaned = _RE_LATEX_WRAP.sub(r"\1", str(text or ""))
    norm = unicodedata.normalize("NFKC", cleaned).lower()
    norm = norm.replace("μ", "u").replace("µ", "u")
    return "".join(ch for ch in norm if ch.isalnum())


def _text_tokens(text: str) -> set[str]:
    cleaned = _RE_LATEX_WRAP.sub(r"\1", str(text or ""))
    norm = unicodedata.normalize("NFKC", cleaned).lower().replace("μ", "u").replace("µ", "u")
    tokens = set(_RE_TOKEN.findall(norm))
    cjk = "".join(ch for ch in norm if "\u4e00" <= ch <= "\u9fff")
    for idx in range(max(0, len(cjk) - 1)):
        tokens.add(cjk[idx : idx + 2])
    if len(cjk) == 1:
        tokens.add(cjk)
    return tokens


def _normalize_bbox(
    bbox: Any,
    page_width: float | None,
    page_height: float | None,
) -> list[float] | None:
    if not isinstance(bbox, (list, tuple)) or len(bbox) < 4:
        return None
    try:
        x0, y0, x1, y1 = float(bbox[0]), float(bbox[1]), float(bbox[2]), float(bbox[3])
    except (TypeError, ValueError):
        return None
    if page_width and page_height and page_width > 0.0 and page_height > 0.0:
        x0 /= float(page_width)
        x1 /= float(page_width)
        y0 /= float(page_height)
        y1 /= float(page_height)
    elif max(abs(x0), abs(y0), abs(x1), abs(y1)) > 1.05:
        return None
    if x1 < x0:
        x0, x1 = x1, x0
    if y1 < y0:
        y0, y1 = y1, y0
    x0 = max(0.0, min(1.0, x0))
    y0 = max(0.0, min(1.0, y0))
    x1 = max(0.0, min(1.0, x1))
    y1 = max(0.0, min(1.0, y1))
    if x1 <= x0 or y1 <= y0:
        return None
    return [round(x0, 4), round(y0, 4), round(x1, 4), round(y1, 4)]


def _parse_object_page_block(unit_id: str, raw_label: str) -> tuple[int | None, str | None]:
    for candidate in (unit_id or "", raw_label or ""):
        m = _RE_OBJ_LOC.search(candidate.strip())
        if m:
            try:
                page = int(m.group(1))
                if page >= 1:
                    return page, m.group(2)
            except ValueError:
                continue
    return None, None


def _coerce_positive_page(val: Any) -> int | None:
    try:
        p = int(val)
        return p if p >= 1 else None
    except (TypeError, ValueError):
        return None


_GROUNDING_CACHE_CAP = 256
_BLOCKS_SLIM_CACHE: dict[
    tuple[str, int, int],
    tuple[dict[int, list[dict[str, Any]]], dict[tuple[int, str], dict[str, Any]], dict[int, tuple[float, float]]],
] = {}
_INV_JSON_CACHE: dict[tuple[str, int, int], dict[str, Any] | None] = {}


def _read_json_safe(path: Path) -> dict[str, Any] | None:
    if not path.is_file():
        return None
    try:
        st = path.stat()
        ck = (str(path), int(st.st_mtime_ns), int(st.st_size))
    except OSError:
        return None
    if ck in _INV_JSON_CACHE:
        return _INV_JSON_CACHE[ck]
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        parsed = data if isinstance(data, dict) else None
    except Exception:
        parsed = None
    if len(_INV_JSON_CACHE) >= _GROUNDING_CACHE_CAP:
        _INV_JSON_CACHE.clear()
    _INV_JSON_CACHE[ck] = parsed
    return parsed


class _PaperOcrArtifacts:
    def __init__(self, struct_dir: Path) -> None:
        self.struct_dir = struct_dir
        self._blocks_loaded = False
        self.blocks_by_page: dict[int, list[dict[str, Any]]] = {}
        self.block_by_key: dict[tuple[int, str], dict[str, Any]] = {}
        self.page_dims: dict[int, tuple[float, float]] = {}
        self._fig_loaded = False
        self._fig_inv: dict[str, Any] | None = None
        self._tbl_loaded = False
        self._tbl_inv: dict[str, Any] | None = None

    def ensure_blocks(self) -> None:
        if self._blocks_loaded:
            return
        self._blocks_loaded = True
        blocks_path = self.struct_dir / "blocks.structured.jsonl"
        if not blocks_path.is_file():
            return
        try:
            st = blocks_path.stat()
            ck = (str(blocks_path), int(st.st_mtime_ns), int(st.st_size))
        except OSError:
            return
        if ck in _BLOCKS_SLIM_CACHE:
            self.blocks_by_page, self.block_by_key, self.page_dims = _BLOCKS_SLIM_CACHE[ck]
            return
        blocks_by_page: dict[int, list[dict[str, Any]]] = {}
        block_by_key: dict[tuple[int, str], dict[str, Any]] = {}
        page_dims: dict[int, tuple[float, float]] = {}
        try:
            with blocks_path.open("r", encoding="utf-8") as fh:
                for line in fh:
                    raw = line.strip()
                    if not raw:
                        continue
                    try:
                        blk = json.loads(raw)
                    except ValueError:
                        continue
                    if not isinstance(blk, dict):
                        continue
                    page = _coerce_positive_page(blk.get("page"))
                    if page is None:
                        continue
                    bid = blk.get("block_id")
                    bid_str = str(bid).strip() if bid is not None else ""
                    pw = blk.get("page_width")
                    ph = blk.get("page_height")
                    if page not in page_dims and pw and ph:
                        try:
                            pw_f, ph_f = float(pw), float(ph)
                            if pw_f > 0.0 and ph_f > 0.0:
                                page_dims[page] = (pw_f, ph_f)
                        except (TypeError, ValueError):
                            pass
                    slim = {
                        "page": page,
                        "block_id": bid,
                        "role": blk.get("role"),
                        "bbox": blk.get("bbox"),
                        "text": blk.get("text"),
                    }
                    blocks_by_page.setdefault(page, []).append(slim)
                    if bid_str:
                        block_by_key[(page, bid_str)] = slim
        except OSError:
            return
        if len(_BLOCKS_SLIM_CACHE) >= _GROUNDING_CACHE_CAP:
            _BLOCKS_SLIM_CACHE.clear()
        _BLOCKS_SLIM_CACHE[ck] = (blocks_by_page, block_by_key, page_dims)
        self.blocks_by_page = blocks_by_page
        self.block_by_key = block_by_key
        self.page_dims = page_dims

    def get_page_dims(self, page: int) -> tuple[float | None, float | None]:
        self.ensure_blocks()
        dims = self.page_dims.get(page)
        if dims is not None:
            return dims
        return None, None

    def get_figure_inventory(self) -> dict[str, Any] | None:
        if not self._fig_loaded:
            self._fig_loaded = True
            self._fig_inv = _read_json_safe(self.struct_dir / "figure_inventory.json")
        return self._fig_inv

    def get_table_inventory(self) -> dict[str, Any] | None:
        if not self._tbl_loaded:
            self._tbl_loaded = True
            self._tbl_inv = _read_json_safe(self.struct_dir / "table_inventory.json")
        return self._tbl_inv


class PaperOcrGroundingCache:
    """Per-query in-memory cache of OCR structural artifacts keyed by paper_key."""

    def __init__(self) -> None:
        self._papers: dict[tuple[str, str], _PaperOcrArtifacts] = {}

    def get(self, ocr_root: Path, paper_key: str) -> _PaperOcrArtifacts:
        key = (str(ocr_root), paper_key)
        if key not in self._papers:
            self._papers[key] = _PaperOcrArtifacts(ocr_root / paper_key / "structure")
        return self._papers[key]


def _caption_overlap(a: str, b: str) -> float:
    fa, fb = _fold_text(a), _fold_text(b)
    if fa and fb and (fa[:64] in fb or fb[:64] in fa):
        return 1.0
    ta, tb = _text_tokens(a), _text_tokens(b)
    if not ta or not tb:
        return 0.0
    return len(ta & tb) / max(1, min(len(ta), len(tb)))


def _dedup_rects(rects: list[list[float]]) -> list[list[float]]:
    out: list[list[float]] = []
    seen: set[tuple[float, float, float, float]] = set()
    for r in rects:
        key = (r[0], r[1], r[2], r[3])
        if key not in seen:
            seen.add(key)
            out.append(r)
    return out


def _resolve_object_grounding(
    ocr_root: Path | None,
    hit: dict[str, Any],
    cache: PaperOcrGroundingCache,
) -> dict[str, Any]:
    paper_key = str(hit.get("paper_id") or hit.get("zotero_key") or "").strip()
    unit_id = str(hit.get("unit_id") or "")
    raw_label = str(hit.get("object_label") or "")
    caption_text = str(hit.get("caption_text") or hit.get("text") or "")
    obj_kind = str(hit.get("object_kind") or "").strip().lower()
    if obj_kind not in ("figure", "table"):
        obj_kind = "table" if ("table" in unit_id.lower() or raw_label.lower().startswith("tab")) else "figure"

    page_hint, blk_hint = _parse_object_page_block(unit_id, raw_label)
    if page_hint is None:
        ps = hit.get("page_span")
        if isinstance(ps, (list, tuple)) and ps:
            page_hint = _coerce_positive_page(ps[0])

    resolved_page = page_hint
    rects: list[list[float]] = []
    block_ids: list[str] = []
    resolved_asset_status: str | None = None
    confidence = 0.0

    if ocr_root is not None and paper_key:
        art = cache.get(ocr_root, paper_key)
        art.ensure_blocks()

        if obj_kind == "figure":
            inv = art.get_figure_inventory()
            if inv:
                buckets: list[tuple[list[dict[str, Any]], str]] = [
                    (inv.get("matched_figures") or [], "matched"),
                    (inv.get("ambiguous_figures") or [], "hold"),
                    (inv.get("held_figures") or [], "hold"),
                    (inv.get("unmatched_legends") or [], "hold"),
                    (inv.get("unmatched_assets") or [], "hold"),
                    (inv.get("unresolved_clusters") or [], "hold"),
                ]
                best_entry: dict[str, Any] | None = None
                best_status: str | None = None
                best_score = 0.0
                for entries, status_lbl in buckets:
                    if not isinstance(entries, list):
                        continue
                    for entry in entries:
                        if not isinstance(entry, dict):
                            continue
                        epage = _coerce_positive_page(entry.get("page"))
                        leg_id = str(entry.get("legend_block_id") or "").strip()
                        asset_ids = [str(x).strip() for x in (entry.get("asset_block_ids") or []) if x is not None]
                        if (
                            page_hint is not None
                            and epage == page_hint
                            and blk_hint is not None
                            and (leg_id == blk_hint or blk_hint in asset_ids)
                        ):
                            best_entry = entry
                            best_status = status_lbl
                            best_score = 2.0
                            break
                        ecap = str(entry.get("text") or entry.get("caption_text") or "")
                        ov = _caption_overlap(caption_text, ecap)
                        if page_hint is not None and epage == page_hint and ov >= 0.45:
                            ov += 0.3
                        if ov >= 0.55 and ov > best_score:
                            best_entry = entry
                            best_status = status_lbl
                            best_score = ov
                    if best_score >= 2.0:
                        break

                if best_entry is not None:
                    resolved_asset_status = best_status
                    epage = _coerce_positive_page(best_entry.get("page")) or page_hint
                    if epage is not None:
                        resolved_page = epage
                        pw, ph = art.get_page_dims(epage)
                        for asset in best_entry.get("matched_assets") or []:
                            if not isinstance(asset, dict):
                                continue
                            apage = _coerce_positive_page(asset.get("page")) or epage
                            apw, aph = art.get_page_dims(apage)
                            nr = _normalize_bbox(asset.get("bbox"), apw, aph)
                            if nr is not None and apage == epage:
                                rects.append(nr)
                            abid = str(asset.get("block_id") or "").strip()
                            if abid:
                                block_ids.append(f"p{apage}:{abid}")
                        leg_id = str(best_entry.get("legend_block_id") or "").strip()
                        if leg_id:
                            block_ids.append(f"p{epage}:{leg_id}")
                            cap_blk = art.block_by_key.get((epage, leg_id))
                            if cap_blk is not None:
                                nr = _normalize_bbox(cap_blk.get("bbox"), pw, ph)
                                if nr is not None:
                                    rects.append(nr)
                        if not rects:
                            nr = _normalize_bbox(best_entry.get("bbox"), pw, ph)
                            if nr is not None:
                                rects.append(nr)
                        confidence = float(best_entry.get("confidence") or 0.9)

        else:  # table
            inv = art.get_table_inventory()
            if inv:
                buckets = [
                    ((inv.get("tables") or []) + (inv.get("matched_tables") or []), "matched"),
                    (inv.get("held_tables") or [], "hold"),
                    (inv.get("unmatched_captions") or [], "hold"),
                    (inv.get("unmatched_assets") or [], "hold"),
                ]
                best_entry = None
                best_status = None
                best_score = 0.0
                for entries, status_lbl in buckets:
                    if not isinstance(entries, list):
                        continue
                    for entry in entries:
                        if not isinstance(entry, dict):
                            continue
                        epage = _coerce_positive_page(entry.get("page"))
                        cap_id = str(entry.get("caption_block_id") or "").strip()
                        asset_id = str(entry.get("asset_block_id") or "").strip()
                        if (
                            page_hint is not None
                            and epage == page_hint
                            and blk_hint is not None
                            and blk_hint in (cap_id, asset_id)
                        ):
                            best_entry = entry
                            best_status = status_lbl
                            best_score = 2.0
                            break
                        ecap = str(entry.get("caption_text") or entry.get("text") or "")
                        ov = _caption_overlap(caption_text, ecap)
                        if page_hint is not None and epage == page_hint and ov >= 0.45:
                            ov += 0.3
                        if ov >= 0.55 and ov > best_score:
                            best_entry = entry
                            best_status = status_lbl
                            best_score = ov
                    if best_score >= 2.0:
                        break

                if best_entry is not None:
                    resolved_asset_status = best_status
                    epage = _coerce_positive_page(best_entry.get("page")) or page_hint
                    if epage is not None:
                        resolved_page = epage
                        pw, ph = art.get_page_dims(epage)
                        nr = _normalize_bbox(best_entry.get("asset_bbox") or best_entry.get("bbox"), pw, ph)
                        if nr is not None:
                            rects.append(nr)
                        abid = str(best_entry.get("asset_block_id") or "").strip()
                        if abid:
                            block_ids.append(f"p{epage}:{abid}")
                        cap_id = str(best_entry.get("caption_block_id") or "").strip()
                        if cap_id:
                            block_ids.append(f"p{epage}:{cap_id}")
                            cap_blk = art.block_by_key.get((epage, cap_id))
                            if cap_blk is not None:
                                cnr = _normalize_bbox(cap_blk.get("bbox"), pw, ph)
                                if cnr is not None:
                                    rects.append(cnr)
                        confidence = 0.92

        # Direct block fallback when inventory was absent or had no rect
        if not rects and resolved_page is not None and blk_hint is not None:
            blk = art.block_by_key.get((resolved_page, blk_hint))
            if blk is not None:
                pw, ph = art.get_page_dims(resolved_page)
                nr = _normalize_bbox(blk.get("bbox"), pw, ph)
                if nr is not None:
                    rects.append(nr)
                    block_ids.append(f"p{resolved_page}:{blk_hint}")
                    confidence = max(confidence, 0.85)

    rects = _dedup_rects(rects)
    block_ids = list(dict.fromkeys(block_ids))
    if not block_ids and resolved_page is not None and blk_hint is not None:
        block_ids = [f"p{resolved_page}:{blk_hint}"]

    updates: dict[str, Any] = {}
    if resolved_asset_status is not None:
        updates["_resolved_asset_status"] = resolved_asset_status
    if resolved_page is not None:
        existing_ps = hit.get("page_span")
        if not isinstance(existing_ps, list) or not existing_ps:
            updates["page_span"] = [resolved_page, resolved_page]
    if block_ids and not hit.get("source_block_ids"):
        updates["source_block_ids"] = block_ids
    if rects and resolved_page is not None:
        updates["pdf_anchor"] = {
            "status": "resolved",
            "page": resolved_page,
            "rects": rects,
            "grounding_tier": "exact",
            "anchor_id": block_ids[0] if block_ids else f"p{resolved_page}:{obj_kind}",
            "confidence": round(confidence or 0.9, 3),
        }
    return updates


def _resolve_body_grounding(
    ocr_root: Path | None,
    hit: dict[str, Any],
    query: str,
    cache: PaperOcrGroundingCache,
) -> dict[str, Any]:
    raw_anchor = hit.get("pdf_anchor")
    if isinstance(raw_anchor, dict) and raw_anchor.get("rects") and _coerce_positive_page(raw_anchor.get("page")):
        return {}
    if ocr_root is None:
        return {}
    paper_key = str(hit.get("paper_id") or hit.get("zotero_key") or "").strip()
    if not paper_key:
        return {}

    art = cache.get(ocr_root, paper_key)
    art.ensure_blocks()
    if not art.blocks_by_page:
        return {}

    unit_text = str(hit.get("text") or hit.get("chunk_text") or "")
    unit_fold = _fold_text(unit_text)
    unit_tokens = _text_tokens(unit_text)
    if not unit_tokens and len(unit_fold) < 12:
        return {}
    query_tokens = _text_tokens(query)

    ps = hit.get("page_span")
    pages: list[int] = []
    if isinstance(ps, (list, tuple)) and len(ps) >= 2:
        p0 = _coerce_positive_page(ps[0])
        p1 = _coerce_positive_page(ps[1]) or p0
        if p0 is not None and p1 is not None:
            lo, hi = min(p0, p1), max(p0, p1)
            pages = [p for p in range(lo, hi + 1) if p in art.blocks_by_page]
    if not pages:
        pages = sorted(art.blocks_by_page.keys())

    candidates: list[dict[str, Any]] = []
    for p in pages:
        page_blks = art.blocks_by_page.get(p, [])
        non_noise = [b for b in page_blks if str(b.get("role") or "").strip().lower() not in _NOISE_ROLES]
        candidates.extend(non_noise if non_noise else page_blks)

    verified: list[tuple[float, float, bool, int, int, str, list[float], str]] = []
    for blk in candidates:
        btxt = str(blk.get("text") or "").strip()
        if not btxt:
            continue
        page = _coerce_positive_page(blk.get("page"))
        if page is None:
            continue
        pw, ph = art.get_page_dims(page)
        nr = _normalize_bbox(blk.get("bbox"), pw, ph)
        if nr is None:
            continue

        bfold = _fold_text(btxt)
        btok = _text_tokens(btxt)
        is_verbatim = bool(len(bfold) >= 24 and (bfold[:80] in unit_fold or unit_fold[:80] in bfold))
        if is_verbatim:
            unit_align = 1.0
        elif len(btok) >= 2 and unit_tokens:
            unit_align = len(btok & unit_tokens) / len(btok)
        else:
            unit_align = 0.0

        if unit_align < 0.45:
            continue
        q_ov = (len(btok & query_tokens) / len(query_tokens)) if query_tokens else 0.0
        bid = str(blk.get("block_id") or "").strip()
        anchor_id = f"p{page}:{bid}" if bid else f"p{page}:body"
        verified.append((q_ov, unit_align, is_verbatim, len(btok), page, anchor_id, nr, bfold))

    if not verified:
        return {}

    verified.sort(key=lambda item: (item[0], item[1], int(item[2]), item[3]), reverse=True)
    best_q, best_u, best_verbatim, _, best_page, best_aid, best_rect, best_bfold = verified[0]

    has_verbatim_competitor = any(
        aid != best_aid
        and v_flag
        and (bf == best_bfold or abs(q_ov - best_q) <= 0.10)
        for q_ov, _u, v_flag, _lt, _p, aid, _nr, bf in verified[1:]
    )
    has_close_competitor = any(
        aid != best_aid
        and abs(u_ov - best_u) <= 0.08
        and abs(q_ov - best_q) <= 0.10
        for q_ov, u_ov, _v, _lt, _p, aid, _nr, _bf in verified[1:]
    )
    is_exact = bool(
        (best_verbatim and not has_verbatim_competitor and not has_close_competitor)
        or (best_u >= 0.85 and not has_close_competitor)
    )

    rects = [best_rect]
    block_ids = [best_aid]
    for q_ov, u_ov, v_flag, _lt, page, aid, nr, _bf in verified[1:]:
        if page != best_page or aid == best_aid:
            continue
        if not (best_q > 0.0 and q_ov >= 0.5 * best_q):
            continue
        if is_exact and not (v_flag or u_ov >= 0.85):
            continue
        rects.append(nr)
        block_ids.append(aid)
        break

    rects = _dedup_rects(rects)
    block_ids = list(dict.fromkeys(block_ids))
    conf = round(min(1.0, 0.5 * best_u + 0.5 * max(best_q, best_u)), 3)
    return {
        "source_block_ids": block_ids,
        "pdf_anchor": {
            "status": "resolved" if is_exact else "candidate",
            "page": best_page,
            "rects": rects,
            "grounding_tier": "exact" if is_exact else "candidate",
            "anchor_id": block_ids[0],
            "confidence": conf,
        },
    }


def resolve_hit_grounding(
    ocr_root: Path | None,
    hit: dict[str, Any],
    *,
    query: str = "",
    cache: PaperOcrGroundingCache | None = None,
) -> dict[str, Any]:
    """Resolve top-K hit coordinates on demand from existing OCR structure artifacts."""
    active_cache = cache or PaperOcrGroundingCache()
    src = str(hit.get("source") or hit.get("source_kind") or "body").strip().lower()
    if src == "object" or str(hit.get("object_kind") or "").strip().lower() in ("figure", "table"):
        return _resolve_object_grounding(ocr_root, hit, active_cache)
    return _resolve_body_grounding(ocr_root, hit, query, active_cache)
