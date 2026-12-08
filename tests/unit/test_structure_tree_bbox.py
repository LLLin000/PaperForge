from __future__ import annotations

import pytest

from paperforge.retrieval.structure_tree import build_structure_tree

pytestmark = pytest.mark.unit


def test_build_structure_tree_stamps_normalized_bbox_on_headings_and_opening() -> None:
    structured_blocks = [
        {
            "paper_id": "2ZBAK9VY",
            "page": 1,
            "block_id": "2",
            "role": "abstract",
            "bbox": [100.0, 200.0, 900.0, 400.0],
            "page_width": 1000.0,
            "page_height": 2000.0,
        },
        {
            "paper_id": "2ZBAK9VY",
            "page": 2,
            "block_id": "3",
            "role": "section_heading",
            "bbox": [100.0, 150.0, 400.0, 200.0],
            "page_width": 1000.0,
            "page_height": 2000.0,
        },
        {
            "paper_id": "2ZBAK9VY",
            "page": 2,
            "block_id": "9",
            "role": "section_heading",
            "bbox": [520.0, 1100.0, 880.0, 1160.0],
            "page_width": 1000.0,
            "page_height": 2000.0,
        },
    ]
    emitted_events = [
        {"page": 1, "block_id": "2", "emitted_order": 0, "emitted_as": "body", "role": "abstract"},
        {"page": 2, "block_id": "3", "emitted_order": 1, "emitted_as": "heading", "role": "section_heading"},
        {"page": 2, "block_id": "9", "emitted_order": 2, "emitted_as": "heading", "role": "section_heading"},
    ]
    heading_events = [
        {"page": 2, "block_id": "3", "emitted_order": 1, "title": "Introduction", "markdown_level": 2},
        {"page": 2, "block_id": "9", "emitted_order": 2, "title": "Methods", "markdown_level": 2},
    ]

    tree = build_structure_tree(heading_events, emitted_events, structured_blocks)
    nodes = tree["nodes"]
    assert [n["title"] for n in nodes] == ["Opening", "Introduction", "Methods"]
    assert nodes[0]["bbox_norm"] == [0.1, 0.1, 0.9, 0.2]
    assert nodes[1]["bbox_norm"] == [0.1, 0.075, 0.4, 0.1]
    assert nodes[2]["bbox_norm"] == [0.52, 0.55, 0.88, 0.58]
