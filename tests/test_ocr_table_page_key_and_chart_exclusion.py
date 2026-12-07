from __future__ import annotations

from paperforge.worker.ocr_tables import build_table_inventory_vnext


def test_table_matching_handles_same_page_local_ids_and_ignores_charts() -> None:
    """Regression for D3QUAEJW: repeated page-local block_ids across pages and same-page chart blocks."""
    blocks = [
        {
            "page": 4,
            "block_id": 2,
            "raw_label": "figure_title",
            "role": "table_caption",
            "text": "Table 1. MIC and MBC of the derived peptides against the tested strain",
            "bbox": [108, 166, 599, 188],
        },
        {
            "page": 4,
            "block_id": 3,
            "raw_label": "table",
            "role": "table_html",
            "text": "<table><tr><td>GHa</td><td>100</td></tr></table>",
            "bbox": [108, 198, 1081, 393],
        },
        {
            "page": 5,
            "block_id": 2,
            "raw_label": "figure_title",
            "role": "table_caption",
            "text": "Table 2. The stability of the derived peptides (MIC, uM)",
            "bbox": [104, 165, 485, 188],
        },
        {
            "page": 5,
            "block_id": 3,
            "raw_label": "table",
            "role": "table_html",
            "text": "<table><tr><td>Temperature</td><td>Cations</td></tr></table>",
            "bbox": [102, 196, 1080, 377],
        },
        {
            "page": 5,
            "block_id": 6,
            "raw_label": "chart",
            "role": "figure_asset",
            "text": "",
            "bbox": [112, 449, 348, 639],
        },
        {
            "page": 5,
            "block_id": 7,
            "raw_label": "chart",
            "role": "figure_asset",
            "text": "",
            "bbox": [344, 452, 569, 640],
        },
    ]

    inv = build_table_inventory_vnext(blocks)
    assert inv["official_table_count"] == 2
    assert len(inv["tables"]) == 2
    assert all(t["has_asset"] for t in inv["tables"])
    assert sorted(t["table_number"] for t in inv["tables"]) == [1, 2]
    assert inv["unmatched_captions"] == []


def test_unmatched_table_caption_sharing_block_id_with_another_page_is_preserved() -> None:
    """An unmatched caption on page 5 must not be dropped because page 4 matched block_id=2."""
    blocks = [
        {
            "page": 4,
            "block_id": 2,
            "raw_label": "figure_title",
            "role": "table_caption",
            "text": "Table 1. Matched table",
            "bbox": [100, 160, 600, 185],
        },
        {
            "page": 4,
            "block_id": 3,
            "raw_label": "table",
            "role": "table_html",
            "text": "<table><tr><td>A</td></tr></table>",
            "bbox": [100, 195, 900, 360],
        },
        {
            "page": 5,
            "block_id": 2,
            "raw_label": "figure_title",
            "role": "table_caption",
            "text": "Table 2. Missing asset table",
            "bbox": [100, 160, 600, 185],
        },
    ]

    inv = build_table_inventory_vnext(blocks)
    assert inv["official_table_count"] == 1
    assert len(inv["unmatched_captions"]) == 1
    assert inv["unmatched_captions"][0]["page"] == 5
