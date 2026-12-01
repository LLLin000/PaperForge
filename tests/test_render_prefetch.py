from __future__ import annotations

from pathlib import Path

import pymupdf

from paperforge.worker import ocr_objects as oo


def _pdf(path: Path, pages: int = 6) -> Path:
    doc = pymupdf.open()
    for i in range(pages):
        page = doc.new_page(width=300, height=420)
        page.insert_text((40, 80 + i * 10), f"page {i + 1} sample text", fontsize=14)
        page.draw_rect(pymupdf.Rect(30, 120, 200, 200 + i * 8), color=(1, 0, 0), fill=(0.9, 0.9, 1))
    doc.save(str(path))
    doc.close()
    return path


def test_prefetch_matches_lazy_render_pixel_for_pixel(tmp_path: Path) -> None:
    pdf = _pdf(tmp_path / "a.pdf")
    reqs = [(p, 600, 840) for p in range(1, 5)]
    doc = pymupdf.open(str(pdf))
    par = oo.PageRenderContext(doc, max_entries=4)
    try:
        assert par.prefetch(reqs, workers=2) == 4
        lazy = oo.PageRenderContext(pymupdf.open(str(pdf)), max_entries=4)
        for key in reqs:
            a = par.get_page_image(*key)
            b = lazy.get_page_image(*key)
            assert a is not None and b is not None
            assert a.size == b.size and a.tobytes() == b.tobytes()
    finally:
        par.close()


def test_prefetch_respects_window_and_budget(tmp_path: Path) -> None:
    pdf = _pdf(tmp_path / "b.pdf")
    doc = pymupdf.open(str(pdf))
    ctx = oo.PageRenderContext(doc, max_entries=2)
    try:
        assert ctx.prefetch([(p, 600, 840) for p in range(1, 6)], workers=2) == 2
        assert ctx.cache_bytes <= ctx.max_bytes
    finally:
        ctx.close()


def test_prefetch_off_and_oversize_are_noops(tmp_path: Path) -> None:
    pdf = _pdf(tmp_path / "c.pdf")
    doc = pymupdf.open(str(pdf))
    ctx = oo.PageRenderContext(doc, max_entries=4)
    assert ctx.prefetch([(1, 600, 840), (2, 600, 840)], workers=1) == 0
    tiny = oo.PageRenderContext(doc, max_entries=4, max_bytes=1000)
    assert tiny.prefetch([(1, 600, 840), (2, 600, 840)], workers=2) == 0
    ctx.close()
    tiny.close()
