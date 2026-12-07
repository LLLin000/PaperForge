from __future__ import annotations

from unittest.mock import patch

from paperforge.worker.ocr_objects import extract_and_write_objects


def test_extract_and_write_objects_reuses_existing_assets_without_opening_pdf(tmp_path):
    paper_root = tmp_path / "P1"
    asset_root = paper_root / "assets"
    render_root = paper_root / "render"
    (asset_root / "figures").mkdir(parents=True)
    (asset_root / "tables").mkdir(parents=True)

    fig_bytes = b"\xff\xd8\xff\xe0EXISTING_FIG_JPG"
    (asset_root / "figures" / "fig_1.jpg").write_bytes(fig_bytes)

    fig_inv = {
        "matched_figures": [
            {
                "figure_id": "fig_1",
                "page": 2,
                "cluster_bbox": [100, 100, 500, 400],
                "text": "Figure 1. Sample plot.",
                "display_label": "Figure 1",
                "matched_assets": [{"bbox": [100, 100, 500, 400]}],
            }
        ],
        "unmatched_assets": [],
    }
    tbl_inv = {"tables": []}
    dummy_pdf = tmp_path / "missing_or_unopened.pdf"
    dummy_pdf.write_bytes(b"%PDF-1.4\n")

    with patch("pymupdf.open", side_effect=AssertionError("pymupdf.open must not be called")):
        extract_and_write_objects(
            pdf_path=dummy_pdf,
            figure_inventory=fig_inv,
            table_inventory=tbl_inv,
            asset_root=asset_root,
            render_root=render_root,
            page_dimensions_by_page={2: (1000, 1400)},
            structured_blocks=[],
            use_disk_page_cache=False,
            reuse_existing_assets=True,
        )

    assert (asset_root / "figures" / "fig_1.jpg").read_bytes() == fig_bytes
    assert (render_root / "figures" / "fig_1.md").is_file()
    assert (render_root / "materialization.provenance.json").is_file()
