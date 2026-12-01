from __future__ import annotations

from paperforge.retrieval.structure_tree import build_structure_tree
from paperforge.retrieval.units import build_body_units


def _blocks():
    return [
        {"paper_id": "LETTER01", "page": 1, "block_id": 0, "role": "paper_title", "text": "Letter to the Editor"},
        {"paper_id": "LETTER01", "page": 1, "block_id": 1, "role": "body_paragraph", "text": "First body paragraph."},
        {"paper_id": "LETTER01", "page": 1, "block_id": 2, "role": "body_paragraph", "text": "Second body paragraph."},
        {"paper_id": "LETTER01", "page": 2, "block_id": 1, "role": "body_paragraph", "text": "Same id on another page."},
    ]


def test_sectionless_document_tree_ids_are_page_qualified_and_include_block_zero() -> None:
    tree = build_structure_tree([], [], _blocks())
    root = tree["nodes"][0]
    assert root["synthetic"] is True
    assert root["own_block_ids"] == ["p1:0", "p1:1", "p1:2", "p2:1"]
    assert root["subtree_block_ids"] == root["own_block_ids"]


def test_sectionless_document_yields_body_units() -> None:
    blocks = _blocks()
    tree = build_structure_tree([], [], blocks)
    units = build_body_units(tree=tree, structured_blocks=blocks)
    text = " ".join(str(u.get("unit_text", "")) for u in units)
    assert units, "section-less (letter/editorial) papers must still produce body units"
    assert "First body paragraph." in text and "Same id on another page." in text


def test_empty_document_still_yields_empty_tree() -> None:
    assert build_structure_tree([], [], [])["nodes"] == []
