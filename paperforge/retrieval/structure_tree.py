from __future__ import annotations

from pathlib import Path
from typing import Any

from paperforge.core.io import write_json


def _normalize_bbox_rect(raw: Any, pw: Any, ph: Any) -> list[float] | None:
    if not isinstance(raw, (list, tuple)) or len(raw) < 4:
        return None
    try:
        x0, y0, x1, y1 = float(raw[0]), float(raw[1]), float(raw[2]), float(raw[3])
    except (TypeError, ValueError):
        return None
    if not (x1 > x0 and y1 > y0):
        return None
    if max(abs(x0), abs(y0), abs(x1), abs(y1)) <= 1.001:
        nx0, ny0, nx1, ny1 = x0, y0, x1, y1
    else:
        try:
            w, h = float(pw), float(ph)
        except (TypeError, ValueError):
            return None
        if not (w > 0 and h > 0):
            return None
        nx0, ny0, nx1, ny1 = x0 / w, y0 / h, x1 / w, y1 / h
    nx0 = max(0.0, min(1.0, nx0))
    ny0 = max(0.0, min(1.0, ny0))
    nx1 = max(0.0, min(1.0, nx1))
    ny1 = max(0.0, min(1.0, ny1))
    if not (nx1 > nx0 and ny1 > ny0):
        return None
    return [round(nx0, 4), round(ny0, 4), round(nx1, 4), round(ny1, 4)]


def _strip_block_id_prefix(raw_id: str) -> str:
    if raw_id.startswith("p") and ":" in raw_id:
        return raw_id.split(":", 1)[1]
    if raw_id.startswith("p") and "_b" in raw_id:
        return raw_id.split("_b", 1)[1]
    return raw_id


def _build_bbox_index(structured_blocks: list[dict[str, Any]]) -> dict[tuple[int, str], list[float]]:
    index: dict[tuple[int, str], list[float]] = {}
    for blk in structured_blocks:
        page_val = blk.get("page")
        bid_val = blk.get("block_id")
        if page_val is None or bid_val is None:
            continue
        try:
            page = int(page_val)
        except (TypeError, ValueError):
            continue
        pw = blk.get("page_width") or blk.get("image_width")
        ph = blk.get("page_height") or blk.get("image_height")
        rect = _normalize_bbox_rect(blk.get("bbox_norm"), 1.0, 1.0) or _normalize_bbox_rect(
            blk.get("bbox"), pw, ph
        )
        if rect is None:
            continue
        bid_str = str(bid_val).strip()
        if not bid_str:
            continue
        index.setdefault((page, bid_str), rect)
        bare = _strip_block_id_prefix(bid_str)
        if bare and bare != bid_str:
            index.setdefault((page, bare), rect)
    return index


def build_structure_tree(
    heading_events: list[dict[str, Any]],
    emitted_block_events: list[dict[str, Any]],
    structured_blocks: list[dict[str, Any]],
) -> dict[str, Any]:
    """Build nested structure tree from heading events and emitted block events.

    Uses PaperIndex stack algorithm for nesting, then assigns own_block_ids
    and subtree_block_ids via interval computation based on emitted_order.
    """
    if not heading_events:
        paper_id = structured_blocks[0].get("paper_id", "") if structured_blocks else ""
        # 2026-08-16 (owner R5): a section-less document (letter, editorial,
        # supplement) is a LEGAL document structure, but an empty tree is
        # not a legal materialization — it would fail the "tree must exist"
        # invariant while the document clearly has indexable content.
        # Emit a synthetic root carrying the unowned blocks; a genuinely
        # empty document (no blocks at all) still yields an empty tree and
        # stays incomplete. This keeps the state contract strict with NO
        # tree_empty exception.
        # Ids MUST be page-qualified ("p{page}:{block_id}") exactly like the
        # heading-tree path: unit builders look blocks up by that key, and bare
        # ints silently yield zero body units. block_id 0 is a valid id; ids that
        # already carry a "p<page>:" prefix are kept verbatim.
        def _qualified(b: dict[str, Any]) -> str | None:
            bid, page = b.get("block_id"), b.get("page")
            if bid is None or bid == "":
                return None
            if isinstance(bid, str) and bid.startswith("p") and ":" in bid and bid[1 : bid.index(":")].isdigit():
                return bid
            return f"p{page}:{bid}" if page is not None else None

        block_ids = [q for q in (_qualified(b) for b in structured_blocks) if q is not None]
        if block_ids:
            return {
                "paper_id": paper_id,
                "nodes": [
                    {
                        "node_id": "root",
                        "title": "",
                        "section_title": "",
                        "section_level": 0,
                        "level": 0,
                        "kind": "section",
                        "children": [],
                        "synthetic": True,
                        "own_block_ids": block_ids,
                        "subtree_block_ids": block_ids,
                    }
                ],
            }
        return {"paper_id": paper_id, "nodes": []}

    heading_events = sorted(heading_events, key=lambda h: h["emitted_order"])
    bbox_index = _build_bbox_index(structured_blocks)

    # ── stack algorithm ──
    root_nodes: list[dict[str, Any]] = []
    stack: list[dict[str, Any]] = []
    seen_node_ids: set[str] = set()
    
    for h in heading_events:
        # ponytail: page-qualified base_id resolves most collisions (same block_id
        # on different pages, e.g. running headers). emitted_order is extreme fallback.
        base_id = f"sec:p{h['page']}:{h['block_id']}"
        node_id = base_id
        while node_id in seen_node_ids:
            node_id = f"{base_id}:order{h['emitted_order']}"
        seen_node_ids.add(node_id)
        
        node = {
            "node_id": node_id,
            "kind": "section",
            "title": h["title"],
            "level": h["markdown_level"],
            "block_id": h["block_id"],
            "page": h["page"],
            "page_span": [h["page"], h["page"]],
            "own_block_ids": [],
            "subtree_block_ids": [],
            "children": [],
            "objects": [],
        }
        bid_str = str(h["block_id"]).strip()
        bbox_norm = bbox_index.get((int(h["page"]), bid_str)) or bbox_index.get(
            (int(h["page"]), _strip_block_id_prefix(bid_str))
        )
        if bbox_norm is not None:
            node["bbox_norm"] = bbox_norm
        while stack and stack[-1]["level"] >= h["markdown_level"]:
            stack.pop()
        if stack:
            stack[-1]["children"].append(node)
        else:
            root_nodes.append(node)
        stack.append(node)

    # ── build bounds map ──
    bounds_map: dict[str | int, dict[str, int | float]] = {}
    for i, h in enumerate(heading_events):
        next_sibling: int | float | None = None
        for h2 in heading_events[i + 1 :]:
            if h2["markdown_level"] <= h["markdown_level"]:
                next_sibling = h2["emitted_order"]
                break
        bounds_map[f"p{h['page']}:{h['block_id']}"] = {
            "start": h["emitted_order"],
            "end": next_sibling or float("inf"),
        }

    # ── interval assignment (recursive) ──
    def _assign_intervals(node: dict[str, Any]) -> None:
        bounds = bounds_map.get(f"p{node['page']}:{node['block_id']}")
        if bounds is None:
            return

        start = bounds["start"]
        end = bounds["end"]
        node["subtree_block_ids"] = [
            f"p{e['page']}:{str(e['block_id'])}" for e in emitted_block_events if start <= e["emitted_order"] < end
        ]

        # Extend page_span from emitted blocks
        for e in emitted_block_events:
            if start <= e["emitted_order"] < end:
                page = e.get("page")
                if page is not None:
                    if page < node["page_span"][0]:
                        node["page_span"][0] = page
                    if page > node["page_span"][1]:
                        node["page_span"][1] = page

        for child in node.get("children", []):
            _assign_intervals(child)

        # own = subtree - all children subtrees - heading block
        child_ids: set[str] = set()
        for child in node.get("children", []):
            child_ids.update(child.get("subtree_block_ids", []))
        child_ids.add(f"p{node['page']}:{str(node['block_id'])}")

        node["own_block_ids"] = [bid for bid in node["subtree_block_ids"] if bid not in child_ids]

    for n in root_nodes:
        _assign_intervals(n)

    # Preserve emitted body/content blocks that precede the first heading
    # (common in Nature/Science/Lancet/letter formats or when heading #1 is
    # missed). Previously these blocks fell outside [heading_0.start, inf) and
    # were silently omitted from StructureTree and body_units.
    _NON_BODY_PREAMBLE_ROLES = frozenset(
        {
            "paper_title",
            "authors",
            "affiliation",
            "frontmatter_noise",
            "frontmatter_support",
            "noise",
            "reference_item",
            "reference_heading",
        }
    )
    first_heading_order = heading_events[0]["emitted_order"]
    pre_body_events = [
        e
        for e in emitted_block_events
        if e["emitted_order"] < first_heading_order
        and e.get("emitted_as") != "heading"
        and e.get("role", "") not in _NON_BODY_PREAMBLE_ROLES
    ]
    if pre_body_events:
        pre_ids = [f"p{e['page']}:{str(e['block_id'])}" for e in pre_body_events]
        pre_pages = [int(e["page"]) for e in pre_body_events if e.get("page") is not None]
        first_page = min(pre_pages) if pre_pages else 1
        last_page = max(pre_pages) if pre_pages else first_page
        opening_node = {
            "node_id": "sec:opening",
            "kind": "section",
            "title": "Opening",
            "level": 2,
            "block_id": pre_body_events[0]["block_id"],
            "page": first_page,
            "page_span": [first_page, last_page],
            "synthetic": True,
            "own_block_ids": pre_ids,
            "subtree_block_ids": list(pre_ids),
            "children": [],
            "objects": [],
        }
        open_bid = str(pre_body_events[0]["block_id"]).strip()
        open_bbox = bbox_index.get((first_page, open_bid)) or bbox_index.get(
            (first_page, _strip_block_id_prefix(open_bid))
        )
        if open_bbox is not None:
            opening_node["bbox_norm"] = open_bbox
        root_nodes.insert(0, opening_node)

    paper_id = structured_blocks[0].get("paper_id", "") if structured_blocks else ""
    return {"paper_id": paper_id, "nodes": root_nodes}


def write_structure_tree(index_root: Path, tree: dict[str, Any]) -> None:
    """Write structure tree to index/structure-tree.json."""
    index_root.mkdir(parents=True, exist_ok=True)
    write_json(index_root / "structure-tree.json", tree)


def summarize_role_index(role_index: dict[str, Any]) -> dict[str, Any]:
    """Summarize role index by counting entries per role."""
    role_counts: dict[str, int] = {}
    for key, entries in role_index.items():
        if isinstance(entries, list):
            role_counts[key] = len(entries)
    return {"role_counts": role_counts}
