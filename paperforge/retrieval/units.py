"""BodyUnit / ObjectUnit builders for the retrieval substrate.

Produces atomic retrieval units from a paper's structure tree, structured
blocks, and role index. Each unit is a self-contained chunk that can be
indexed by FTS and retrieved independently.
"""

from __future__ import annotations

import json
import re
from itertools import groupby
from typing import Any

# Target chunk budget calibrated for ONNX 512-token and cross-encoder 384-token windows
# (leaving room for the [Title | Year | Section] contextual retrieval header).
DEFAULT_MAX_UNIT_TOKENS = 384
DEFAULT_OVERLAP_TOKENS = 48

_RE_CJK_CHAR = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]")
_RE_SENTENCE_SPLIT = re.compile(r"(?<=[.!?。！？])\s+|(?<=[。！？])")
_RE_OBJECT_REF_CAPTION = re.compile(
    r"\b(?:Extended\s+Data\s+|Supplementary\s+)?(Figure|Fig\.?|Table)\s*(S?\d+[A-Za-z]?|[IVXLCDM]+)\b"
    r"|(图|表)\s*(S?\d+[A-Za-z]?)",
    re.IGNORECASE,
)


def estimate_tokens(text: str) -> int:
    """Language-aware token estimator that accurately budgets both English and CJK text.

    Pure ASCII estimates ``len(text) // 4`` (~4 chars/token).
    CJK/Japanese/Korean characters estimate ~1.3 tokens per character so Chinese/Japanese
    sections are never underestimated by 4-6x and silently truncated at 512-token ONNX limits.
    """
    if not text:
        return 0
    cjk_count = len(_RE_CJK_CHAR.findall(text))
    other_count = len(text) - cjk_count
    if cjk_count == 0:
        return other_count // 4
    return int(cjk_count * 1.3 + other_count / 4.0)


# ── Role helper ──

def _body_unit_role_kind(role: str) -> str | None:
    """Map a block's role to body unit kind, or None if excluded.
    Only reference-zone blocks are excluded; everything that appears
    in the rendered fulltext is fair game."""
    if role in {"reference_item", "reference_heading"}:
        return None
    return "body"


def _trailing_overlap(text: str, overlap_tokens: int = DEFAULT_OVERLAP_TOKENS) -> str:
    """Extract a concise trailing sentence/clause overlap (~overlap_tokens) for chunk continuity."""
    cleaned = (text or "").strip()
    if not cleaned or overlap_tokens <= 0:
        return ""
    if estimate_tokens(cleaned) <= overlap_tokens:
        return cleaned
    sentences = [s.strip() for s in _RE_SENTENCE_SPLIT.split(cleaned) if s.strip()]
    if len(sentences) >= 2:
        chosen: list[str] = []
        tok_acc = 0
        for sent in reversed(sentences):
            st = estimate_tokens(sent)
            if chosen and tok_acc + st > overlap_tokens:
                break
            chosen.append(sent)
            tok_acc += st
            if tok_acc >= overlap_tokens // 2:
                break
        candidate = " ".join(reversed(chosen)).strip()
        if candidate and estimate_tokens(candidate) <= overlap_tokens * 2:
            return candidate
    # Fallback: take trailing character slice aligned on whitespace if ASCII
    cjk_ratio = len(_RE_CJK_CHAR.findall(cleaned)) / max(1, len(cleaned))
    chars_per_tok = 0.77 if cjk_ratio > 0.3 else 4.0
    char_budget = max(24, int(overlap_tokens * chars_per_tok))
    tail = cleaned[-char_budget:].strip()
    if cjk_ratio <= 0.3 and " " in tail:
        tail = tail.split(" ", 1)[1].strip()
    return tail


def _split_if_oversized(
    text: str,
    max_tokens: int = DEFAULT_MAX_UNIT_TOKENS,
    *,
    overlap_tokens: int = DEFAULT_OVERLAP_TOKENS,
) -> list[str]:
    """Split text by paragraph if CJK-safe token estimate exceeds max_tokens.
    Recursively splits oversized paragraphs and preserves short cross-boundary overlap."""
    if estimate_tokens(text) <= max_tokens:
        return [text]

    # Try paragraph boundaries first
    paragraphs = [p for p in text.split("\n\n") if p.strip()]
    raw_parts: list[str] = []
    current: list[str] = []
    current_tokens = 0
    for para in paragraphs:
        para_tokens = estimate_tokens(para)
        if current_tokens + para_tokens > max_tokens and current:
            raw_parts.append("\n\n".join(current))
            current = [para]
            current_tokens = para_tokens
        else:
            current.append(para)
            current_tokens += para_tokens
    if current:
        raw_parts.append("\n\n".join(current))

    # Recursively split any part that's still oversized
    split_parts: list[str] = []
    for part in raw_parts:
        if estimate_tokens(part) > max_tokens:
            split_parts.extend(_halve_text(part, max_tokens))
        else:
            split_parts.append(part)
    if not split_parts:
        return [text]
    if len(split_parts) == 1 or overlap_tokens <= 0:
        return split_parts

    # Add concise trailing overlap from the preceding part to maintain cross-boundary context
    overlapped: list[str] = [split_parts[0]]
    eff_overlap = min(overlap_tokens, max(16, max_tokens // 6))
    for i in range(1, len(split_parts)):
        ov = _trailing_overlap(split_parts[i - 1], overlap_tokens=eff_overlap)
        part = split_parts[i]
        if ov and not part.startswith(ov) and estimate_tokens(ov) + estimate_tokens(part) <= max_tokens + eff_overlap:
            overlapped.append(f"{ov}\n\n{part}")
        else:
            overlapped.append(part)
    return overlapped


def _halve_text(text: str, max_tokens: int) -> list[str]:
    """Recursively split oversized text by sentence/punctuation/word boundary (EN + CJK)."""
    if estimate_tokens(text) <= max_tokens or len(text) <= 2:
        return [text]
    mid = len(text) // 2
    break_at = -1
    for sep in (". ", "。", "！", "？", "! ", "? ", "; ", "；", "\n", " "):
        idx = text.rfind(sep, 0, mid + 1)
        if idx >= mid // 2:
            break_at = idx + len(sep)
            break
    if break_at <= 0:
        break_at = mid
    left = text[:break_at].strip()
    right = text[break_at:].strip()
    if not left or not right or left == text or right == text:
        return [text]
    return _halve_text(left, max_tokens) + _halve_text(right, max_tokens)


def _pack_blocks_into_parts(
    blocks: list[dict[str, Any]],
    *,
    max_tokens: int = DEFAULT_MAX_UNIT_TOKENS,
    overlap_tokens: int = DEFAULT_OVERLAP_TOKENS,
) -> list[tuple[str, list[str], list[int]]]:
    """Pack section blocks into CJK-safe chunks while preserving exact ``block_span`` and ``page_span``.

    Returns list of ``(part_text, block_ids, pages)``.
    """
    entries: list[tuple[str, int | None, str]] = []
    for b in blocks:
        txt = str(b.get("text") or "").strip()
        if not txt:
            continue
        bid = b.get("block_id")
        page = b.get("page")
        page_int = int(page) if isinstance(page, int) and page > 0 else None
        bkey = f"p{page}:{bid}" if (bid is not None and page is not None) else (str(bid) if bid is not None else "")
        entries.append((bkey, page_int, txt))
    if not entries:
        return []

    raw_chunks: list[tuple[str, list[str], list[int]]] = []
    cur_texts: list[str] = []
    cur_bids: list[str] = []
    cur_pages: list[int] = []
    cur_toks = 0

    def _flush() -> None:
        nonlocal cur_texts, cur_bids, cur_pages, cur_toks
        if cur_texts:
            raw_chunks.append(("\n\n".join(cur_texts), list(cur_bids), list(cur_pages)))
            cur_texts, cur_bids, cur_pages, cur_toks = [], [], [], 0

    for bkey, page_int, txt in entries:
        btoks = estimate_tokens(txt)
        if btoks > max_tokens:
            _flush()
            subparts = _halve_text(txt, max_tokens)
            for sp in subparts:
                raw_chunks.append(
                    (
                        sp,
                        [bkey] if bkey else [],
                        [page_int] if page_int is not None else [],
                    )
                )
            continue
        if cur_texts and cur_toks + btoks > max_tokens:
            _flush()
        cur_texts.append(txt)
        if bkey:
            cur_bids.append(bkey)
        if page_int is not None:
            cur_pages.append(page_int)
        cur_toks += btoks
    _flush()

    if len(raw_chunks) <= 1 or overlap_tokens <= 0:
        return raw_chunks

    eff_overlap = min(overlap_tokens, max(16, max_tokens // 6))
    result: list[tuple[str, list[str], list[int]]] = [raw_chunks[0]]
    for i in range(1, len(raw_chunks)):
        prev_text = raw_chunks[i - 1][0]
        cur_text, bids, pages = raw_chunks[i]
        ov = _trailing_overlap(prev_text, overlap_tokens=eff_overlap)
        if ov and not cur_text.startswith(ov) and estimate_tokens(ov) + estimate_tokens(cur_text) <= max_tokens + eff_overlap:
            result.append((f"{ov}\n\n{cur_text}", bids, pages))
        else:
            result.append((cur_text, bids, pages))
    return result


def build_unit_id(
    paper_id: str,
    kind: str,
    node_id: str,
    start_page: int,
    start_block: str,
    end_page: int,
    end_block: str,
) -> str:
    """Stable, deterministic unit identifier."""
    return f"{paper_id}:{kind}:{node_id}:{start_page}-{start_block}:{end_page}-{end_block}"


def build_unit_id_v2(
    paper_id: str,
    kind: str,
    node_id: str,
    part_suffix: str = "",
) -> str:
    """Simplified unit identifier without block span."""
    return f"{paper_id}:{kind}:{node_id}{part_suffix}"



def _unit_kind_suffix(kind: str) -> str:
    """Return suffix for unit_id to avoid collision between body and backmatter_body."""
    return "" if kind == "body" else f":{kind}"

def build_body_units(
    *,
    tree: dict[str, Any],
    structured_blocks: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Build body-text retrieval units recursively from the structure tree.

    Walks each node in the tree, collects own_block_ids that match body
    roles, groups by unit_kind (body / backmatter_body), splits oversized
    units, and produces schema v4 compatible output.
    """
    units: list[dict[str, Any]] = []
    paper_id = tree.get("paper_id", "")
    if not paper_id or not tree.get("nodes"):
        return units

    block_map: dict[str, dict[str, Any]] = {}
    for b in structured_blocks:
        bid = b.get("block_id")
        page = b.get("page")
        if bid is not None and page is not None:
            key = f"p{page}:{bid}"
            # page-qualified key to avoid collisions when same block_id
            # appears on multiple pages (common in real OCR data)
            existing = block_map.get(key)
            if existing is None or (b.get("text") and not existing.get("text")):
                block_map[key] = b
    def walk(node: dict[str, Any], inherited_path: list[str]) -> None:
        this_path = inherited_path + [node["title"]]

        # Collect own blocks that match body/backmatter roles
        own_body_blocks: list[dict[str, Any]] = []
        for bid in node.get("own_block_ids", []):
            b = block_map.get(bid) or block_map.get(str(bid))
            if b is None:
                continue
            kind = _body_unit_role_kind(b.get("role", ""))
            if kind is not None:
                own_body_blocks.append(b)

        if own_body_blocks:
            # Group by unit_kind
            groups: list[tuple[str, list[dict[str, Any]]]] = []
            sorted_blocks = sorted(
                own_body_blocks,
                key=lambda b: _body_unit_role_kind(b.get("role", "")),
            )
            for kind, grp in groupby(
                sorted_blocks,
                key=lambda b: _body_unit_role_kind(b.get("role", "")),
            ):
                if kind:
                    groups.append((kind, list(grp)))

            for unit_kind, blocks in groups:
                packed = _pack_blocks_into_parts(
                    blocks,
                    max_tokens=DEFAULT_MAX_UNIT_TOKENS,
                    overlap_tokens=DEFAULT_OVERLAP_TOKENS,
                )
                if not packed:
                    continue

                n_parts = len(packed)
                node_page_span = node.get("page_span", [])

                for p_idx, (part_text, part_bids, part_pages) in enumerate(packed):
                    part_ordinal = p_idx + 1 if n_parts > 1 else 0
                    suffix = f":part_{part_ordinal:03d}" if part_ordinal else ""
                    kind_sfx = _unit_kind_suffix(unit_kind)
                    uid = build_unit_id_v2(
                        paper_id, "body", node["node_id"], f"{kind_sfx}{suffix}",
                    )
                    eff_page_span = (
                        [min(part_pages), max(part_pages)]
                        if part_pages
                        else node_page_span
                    )
                    unit = {
                        "unit_id": uid,
                        "paper_id": paper_id,
                        "node_id": node.get("node_id", ""),
                        "section_path": "/".join(this_path),
                        "section_path_json": json.dumps(this_path),
                        "section_level": node.get("level", 0),
                        "section_title": node.get("title", ""),
                        "page_span": eff_page_span,
                        "block_span": part_bids,
                        "unit_text": part_text,
                        "token_estimate": estimate_tokens(part_text),
                        "unit_kind": unit_kind,
                        "part_ordinal": part_ordinal,
                        "indexable": True,
                        "veto_reason": "",
                        "quality_hints": [],
                    }
                    units.append(unit)

        for child in node.get("children", []):
            walk(child, this_path)

    for root in tree.get("nodes", []):
        walk(root, [])

    return units



def _object_kind(entry: dict) -> str:
    """Determine object kind from entry fields."""
    if "figure_id" in entry or entry.get("role") == "figure_caption":
        return "figure"
    return "table"

def build_object_units(
    *,
    tree: dict[str, Any],
    structured_blocks: list[dict[str, Any]],
    role_index: dict[str, Any],
) -> list[dict[str, Any]]:
    """Build object retrieval units from the role index scoped by section.

    Each object unit captures a figure/table/object with its caption and
    nearby body text, scoped to the most specific section that owns it.
    """
    import re

    units: list[dict[str, Any]] = []
    paper_id = tree.get("paper_id", "")

    # Build block_map for text resolution
    block_map: dict[str, dict[str, Any]] = {}
    for b in structured_blocks:
        bid = b.get("block_id")
        page = b.get("page")
        if bid is not None and page is not None:
            key = f"p{page}:{bid}"
            existing = block_map.get(key)
            if existing is None or (b.get("text") and not existing.get("text")):
                block_map[key] = b

    # Collect all objects from role_index (figures, tables, etc.)
    objects = (
        role_index.get("figure_captions") or role_index.get("captions", [])
    ) + (
        role_index.get("table_captions") or role_index.get("tables", [])
    )

    def find_owning_node(node: dict[str, Any], object_block_id: str) -> dict[str, Any] | None:
        """Find the most specific section that owns an object block."""
        # Check children first (most specific)
        for child in node.get("children", []):
            result = find_owning_node(child, object_block_id)
            if result:
                return result
        # If object is in this node's subtree but not in any child's subtree
        str_bid = str(object_block_id)
        if str_bid in node.get("subtree_block_ids", []):
            return node
        return None

    for obj in objects:
        obj_type = _object_kind(obj)
        page = obj.get("page")
        block_id = obj.get("block_id")
        obj_id = (
            obj.get("figure_id")
            or obj.get("table_id")
            or f"{obj_type}:p{page}:{block_id}"
        )
        caption = str(obj.get("text", "") or "")
        owning_node: dict[str, Any] | None = None

        # Try to find a caption block or asset block in this object
        caption_bid = obj.get("caption_block_id") or obj.get("block_id")
        if caption_bid:
            page = obj.get("page")
            caption_key = f"p{page}:{caption_bid}"
            for root in tree.get("nodes", []):
                owning_node = find_owning_node(root, caption_key)
                if owning_node:
                    break

        if not owning_node:
            # Fallback: iterate all roots to find the first that contains object block_ids
            page = obj.get("page")
            consumed_ids: list[str] = []
            for x in obj.get("consumed_block_ids", []):
                raw = str(x) if not isinstance(x, dict) else str(x.get("block_id", ""))
                if raw:
                    consumed_ids.append(f"p{page}:{raw}")
            for cid in consumed_ids:
                for root in tree.get("nodes", []):
                    owning_node = find_owning_node(root, cid)
                    if owning_node:
                        break
                if owning_node:
                    break

        if not owning_node:
            # No owning node found — don't fallback to first root. node_id stays "".
            node_id = ""
            section_path_parts = []
        else:
            node_id = owning_node.get("node_id", "")
            # Build section path
            section_path_parts: list[str] = []

            def _build_path(n: dict[str, Any], target: dict[str, Any]) -> list[str]:
                if n is target:
                    return [n.get("title", "")]
                for child in n.get("children", []):
                    result = _build_path(child, target)
                    if result:
                        return [n.get("title", "")] + result
                return []

            for root in tree.get("nodes", []):
                section_path_parts = _build_path(root, owning_node)
                if section_path_parts:
                    break

        # Collect real block_span for this object (caption + consumed/associated blocks)
        obj_block_span: list[str] = []
        if caption_bid and page is not None:
            obj_block_span.append(f"p{page}:{caption_bid}")
        elif block_id is not None and page is not None:
            obj_block_span.append(f"p{page}:{block_id}")
        for extra_field in ("consumed_block_ids", "associated_text_block_ids"):
            for x in obj.get(extra_field, []) or []:
                raw = str(x) if not isinstance(x, dict) else str(x.get("block_id", ""))
                if not raw:
                    continue
                bkey = raw if ":" in raw else (f"p{page}:{raw}" if page is not None else raw)
                if bkey not in obj_block_span:
                    obj_block_span.append(bkey)

        # Extract nearby_body_text: prefer body sentences explicitly referencing this
        # figure/table (e.g., "Figure 2 shows..."), else fall back to adjacent same-page
        # body prose inside the owning section.
        nearby_body_text = _extract_nearby_body_text(
            obj_id=obj_id,
            caption=caption,
            page=page if isinstance(page, int) else None,
            owning_node=owning_node,
            block_map=block_map,
            structured_blocks=structured_blocks,
        )

        obj_page_span = (
            [page, page]
            if isinstance(page, int) and page > 0
            else (
                [
                    owning_node.get("page_span", [0, 0])[0],
                    owning_node.get("page_span", [0, 0])[1],
                ]
                if owning_node
                else [0, 0]
            )
        )

        uid = f"{paper_id}:obj:{obj_id}"
        unit = {
            "unit_id": uid,
            "paper_id": paper_id,
            "node_id": node_id,
            "section_path": "/".join(section_path_parts),
            "section_path_json": json.dumps(section_path_parts),
            "object_kind": obj_type,
            "object_label": obj_id,
            "caption_text": caption,
            "nearby_body_text": nearby_body_text,
            "page_span": obj_page_span,
            "block_span": obj_block_span,
            "token_estimate": estimate_tokens(caption),
            "indexable": bool(caption.strip()),
            "veto_reason": "" if caption.strip() else "empty_caption",
            "quality_hints": [],
        }
        units.append(unit)


    return units


def _extract_nearby_body_text(
    *,
    obj_id: str,
    caption: str,
    page: int | None,
    owning_node: dict[str, Any] | None,
    block_map: dict[str, dict[str, Any]],
    structured_blocks: list[dict[str, Any]],
    max_chars: int = 400,
) -> str:
    """Find concise body sentences referencing or adjacent to a figure/table."""
    # Determine figure/table reference pattern from caption or obj_id (e.g., "Figure 2" / "Table 1")
    ref_pat: re.Pattern[str] | None = None
    m = _RE_OBJECT_REF_CAPTION.search(caption or "") or _RE_OBJECT_REF_CAPTION.search(obj_id or "")
    if m:
        en_kind, en_num, zh_kind, zh_num = m.groups()
        if en_kind and en_num:
            if en_kind.lower().startswith("fig"):
                ref_pat = re.compile(rf"\b(?:Figure|Fig\.?)\s*{re.escape(en_num)}\b", re.IGNORECASE)
            else:
                ref_pat = re.compile(rf"\bTable\s*{re.escape(en_num)}\b", re.IGNORECASE)
        elif zh_kind and zh_num:
            ref_pat = re.compile(rf"{re.escape(zh_kind)}\s*{re.escape(zh_num)}")

    # Candidate body blocks: prefer owning section blocks, then nearby pages
    candidate_blocks: list[dict[str, Any]] = []
    seen_ids: set[int] = set()
    if owning_node:
        for bid in owning_node.get("own_block_ids", []) or []:
            b = block_map.get(bid) or block_map.get(str(bid))
            if b is not None and id(b) not in seen_ids and _body_unit_role_kind(b.get("role", "")) is not None:
                if b.get("role") not in {"figure_caption", "table_caption"}:
                    seen_ids.add(id(b))
                    candidate_blocks.append(b)
    for b in structured_blocks:
        if id(b) in seen_ids:
            continue
        if _body_unit_role_kind(b.get("role", "")) is None:
            continue
        if b.get("role") in {"figure_caption", "table_caption"}:
            continue
        bp = b.get("page")
        if page is not None and isinstance(bp, int) and abs(bp - page) <= 1:
            seen_ids.add(id(b))
            candidate_blocks.append(b)

    # Pass 1: sentences explicitly mentioning this figure/table
    if ref_pat is not None:
        matched_sents: list[str] = []
        total_len = 0
        for b in candidate_blocks:
            txt = str(b.get("text") or "").strip()
            if not txt or not ref_pat.search(txt):
                continue
            for sent in _RE_SENTENCE_SPLIT.split(txt):
                sent = sent.strip()
                if sent and ref_pat.search(sent):
                    if total_len + len(sent) > max_chars and matched_sents:
                        break
                    matched_sents.append(sent)
                    total_len += len(sent) + 1
                    if len(matched_sents) >= 2:
                        break
            if len(matched_sents) >= 2:
                break
        if matched_sents:
            out = " ".join(matched_sents).strip()
            return out[:max_chars].rstrip()

    # Pass 2: concise fallback from first body block in the owning section / same page
    for b in candidate_blocks:
        txt = str(b.get("text") or "").strip()
        if len(txt) >= 20:
            if len(txt) <= max_chars:
                return txt
            return txt[: max_chars - 3].rstrip() + "..."
    return ""
