"""Whole-page disk materialization lifecycle: pages/ stays empty for normal
PDF first-OCR (in-memory PageRenderContext), legacy images/blocks crops are
preserved, provider-URL fallback persists for offline rebuild, and a
same-count PDF replacement is refused before associating raw bytes."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from tests.conftest import canonical_test_config


def _text_page(width: int = 600, height: int = 800) -> dict:
    return {
        "prunedResult": {
            "width": width,
            "height": height,
            "parsing_res_list": [
                {
                    "block_id": 1,
                    "block_label": "doc_title",
                    "block_content": "Example",
                    "block_bbox": [0, 0, 100, 20],
                    "block_order": 0,
                },
                {
                    "block_id": 10,
                    "block_label": "paragraph_title",
                    "block_content": "1. Methods",
                    "block_bbox": [0, 22, 100, 38],
                    "block_order": 1,
                },
                {
                    "block_id": 2,
                    "block_label": "text",
                    "block_content": "Body paragraph text meeting the minimum fulltext length requirement for OCR postprocess verification. " * 7,
                    "block_bbox": [0, 40, 100, 80],
                    "block_order": 2,
                },
            ],
        }
    }


def _media_page(width: int = 600, height: int = 800) -> dict:
    page = _text_page(width, height)
    page["prunedResult"]["parsing_res_list"].append(
        {
            "block_id": 3,
            "block_label": "image",
            "block_content": "",
            "block_bbox": [100, 100, 300, 300],
            "block_order": 2,
        }
    )
    return page


def _results(*pages: dict) -> list[dict]:
    return [{"layoutParsingResults": list(pages)}]


def _make_pdf(path: Path, width: int = 600, height: int = 800, text: str = "Body") -> Path:
    import pymupdf

    with pymupdf.open() as document:
        page = document.new_page(width=width, height=height)
        page.insert_text((20, 60), text)
        document.save(path)
    return path


def _page_files(ocr_dir: Path) -> list[Path]:
    pages_dir = ocr_dir / "pages"
    if not pages_dir.is_dir():
        return []
    return [p for p in pages_dir.iterdir() if p.suffix in {".png", ".jpg", ".jpeg", ".webp"}]


def test_valid_pdf_no_pages_writes_nothing_to_pages(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from paperforge.worker.ocr import postprocess_ocr_result

    monkeypatch.setenv("PAPERFORGE_OCR_ENGINE", "legacy")

    vault = tmp_path / "vault"
    vault.mkdir()
    canonical_test_config(vault)
    _make_pdf(vault / "source.pdf")
    key = "NOPAGES"
    page_num, _, _, _, _ = postprocess_ocr_result(
        vault, key, [], meta={"source_pdf": "[[source.pdf]]"}
    )
    assert page_num == 0
    ocr_dir = vault / "System" / "PaperForge" / "ocr" / key
    assert (ocr_dir / "json" / "result.json").exists()
    assert _page_files(ocr_dir) == []


def test_normal_pdf_text_only_never_touches_pages(tmp_path: Path) -> None:
    from paperforge.worker.ocr import postprocess_ocr_result

    vault = tmp_path / "vault"
    vault.mkdir()
    canonical_test_config(vault)
    _make_pdf(vault / "source.pdf")
    key = "TEXTONLY"
    page_num, _, _, _, _ = postprocess_ocr_result(
        vault, key, _results(_text_page()), meta={"source_pdf": "[[source.pdf]]"}
    )
    assert page_num == 1
    ocr_dir = vault / "System" / "PaperForge" / "ocr" / key
    assert (ocr_dir / "fulltext.md").exists()
    assert _page_files(ocr_dir) == []


def test_media_crop_preserved_without_whole_page_files(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from paperforge.worker.ocr import postprocess_ocr_result

    monkeypatch.setenv("PAPERFORGE_OCR_ENGINE", "legacy")

    vault = tmp_path / "vault"
    vault.mkdir()
    canonical_test_config(vault)
    _make_pdf(vault / "source.pdf")
    key = "MEDIACROP"
    postprocess_ocr_result(
        vault, key, _results(_media_page()), meta={"source_pdf": "[[source.pdf]]"}
    )
    ocr_dir = vault / "System" / "PaperForge" / "ocr" / key
    crops = list((ocr_dir / "images" / "blocks").glob("page_001_figure_*.jpg"))
    assert crops, "legacy images/blocks figure crop must survive the pages/ removal"
    assert _page_files(ocr_dir) == []


def test_missing_pdf_provider_fallback_persists_for_offline_rebuild(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from PIL import Image

    import paperforge.worker.ocr as ocr_mod
    from paperforge.worker.ocr import postprocess_ocr_result

    monkeypatch.setenv("PAPERFORGE_OCR_ENGINE", "legacy")

    vault = tmp_path / "vault"
    vault.mkdir()
    canonical_test_config(vault)
    key = "FALLBACK"

    def _fake_fetch(url: str, destination: Path):
        assert url, "provider URL must be consulted when the PDF is missing"
        destination.parent.mkdir(parents=True, exist_ok=True)
        Image.new("RGB", (600, 800), color="white").save(destination)
        return destination

    monkeypatch.setattr(ocr_mod, "ensure_page_image_cached", _fake_fetch)
    page = _media_page()
    page["inputImage"] = "http://example.invalid/p1.jpg"
    submitted_fp = "sha256:" + "a" * 64
    postprocess_ocr_result(
        vault, key, _results(page),
        meta={"source_pdf": "[[gone.pdf]]", "submission_pdf_fingerprint": submitted_fp},
    )
    ocr_dir = vault / "System" / "PaperForge" / "ocr" / key
    persisted = ocr_dir / "pages" / "page_001.jpg"
    assert persisted.is_file(), "fallback page file must persist so rebuild works offline"
    assert list((ocr_dir / "images" / "blocks").glob("page_001_figure_*.jpg"))
    raw_meta = json.loads((ocr_dir / "raw" / "raw_meta.json").read_text(encoding="utf-8"))
    assert raw_meta["pdf_fingerprint"] == submitted_fp


@pytest.mark.parametrize("preserve_raw", [False, True])
def test_same_count_replacement_refuses_stale_raw_result(tmp_path: Path, preserve_raw: bool) -> None:
    from paperforge.worker.ocr import postprocess_ocr_result
    from paperforge.worker.ocr_errors import OCRPostprocessError

    vault = tmp_path / "vault"
    vault.mkdir()
    canonical_test_config(vault)
    _make_pdf(vault / "source.pdf")
    key = "REPLACED"
    ocr_dir = vault / "System" / "PaperForge" / "ocr" / key
    (ocr_dir / "json").mkdir(parents=True)
    sentinel = ocr_dir / "json" / "result.json"
    sentinel.write_text('"SENTINEL"', encoding="utf-8")
    # Legacy sentinels: the guard runs before any legacy crop/page write,
    # so a refusal must leave these bytes untouched.
    legacy_crop = ocr_dir / "images" / "blocks" / "page_001_figure_100_100_300_300.jpg"
    legacy_crop.parent.mkdir(parents=True)
    legacy_crop.write_bytes(b"SENTINEL-CROP")
    legacy_page = ocr_dir / "pages" / "page_001.png"
    legacy_page.parent.mkdir(parents=True)
    legacy_page.write_bytes(b"SENTINEL-PAGE")
    with pytest.raises(OCRPostprocessError):
        stale_fp = "sha256:" + "0" * 64
        postprocess_ocr_result(
            vault,
            key,
            _results(_media_page()),
            meta={"source_pdf": "[[source.pdf]]", "submission_pdf_fingerprint": stale_fp,
                  "raw_version": {"pdf_fingerprint": stale_fp}},
            preserve_raw_result=preserve_raw,
        )
    assert sentinel.read_text(encoding="utf-8") == '"SENTINEL"'
    assert legacy_crop.read_bytes() == b"SENTINEL-CROP"
    assert legacy_page.read_bytes() == b"SENTINEL-PAGE"
    assert not (ocr_dir / "raw" / "raw_meta.json").exists()
    assert not (ocr_dir / "index" / "result-hash.pending").exists()
    assert (ocr_dir / "meta.json").exists() is False


def test_page_render_context_cache_is_bounded(tmp_path: Path) -> None:
    import pymupdf

    from paperforge.worker.ocr_objects import PageRenderContext

    pdf = tmp_path / "bound.pdf"
    with pymupdf.open() as document:
        for _ in range(3):
            document.new_page(width=100, height=100)
        document.save(pdf)
    doc = pymupdf.open(str(pdf))
    try:
        ctx = PageRenderContext(doc, max_entries=2)
        for page_num in (1, 2, 3):
            assert ctx.get_page_image(page_num, 100, 100) is not None
        assert len(ctx._images) <= 2
        # Evicted pages transparently re-render.
        assert ctx.get_page_image(1, 100, 100) is not None
    finally:
        doc.close()


def test_object_seam_provider_fallback_crops_without_pdf(tmp_path: Path) -> None:
    from PIL import Image

    from paperforge.worker.ocr_objects import _crop_asset_from_pdf

    pages_dir = tmp_path / "pages"

    def _provider(page_num: int) -> Path | None:
        assert page_num == 1
        dest = pages_dir / f"page_{page_num:03d}.jpg"
        dest.parent.mkdir(parents=True, exist_ok=True)
        Image.new("RGB", (600, 800), color="white").save(dest)
        return dest

    dst = tmp_path / "assets" / "fig.jpg"
    result = _crop_asset_from_pdf(
        tmp_path / "gone.pdf",
        1,
        [10, 10, 100, 100],
        dst,
        page_width=600,
        page_height=800,
        page_cache_dir=pages_dir,
        use_disk_page_cache=False,
        page_image_provider=_provider,
        return_result=True,
    )
    assert bool(result) is True
    assert dst.is_file()
    # Fallback page file persists for offline rebuild.
    assert (pages_dir / "page_001.jpg").is_file()


def test_object_seam_provider_fallback_skipped_when_rotated(tmp_path: Path) -> None:
    from paperforge.worker.ocr_objects import _crop_asset_from_pdf

    calls: list[int] = []

    def _provider(page_num: int) -> Path | None:
        calls.append(page_num)
        return tmp_path / "should-not-exist.jpg"

    dst = tmp_path / "assets" / "fig.jpg"
    result = _crop_asset_from_pdf(
        tmp_path / "gone.pdf",
        1,
        [10, 10, 100, 100],
        dst,
        page_width=600,
        page_height=800,
        page_cache_dir=tmp_path / "pages",
        rotation_deg=90,
        use_disk_page_cache=False,
        page_image_provider=_provider,
        return_result=True,
    )
    assert bool(result) is False
    assert result.reason == "pdf_not_found"
    assert calls == []
    assert not dst.exists()


def test_legacy_existing_output_needs_no_page_source(tmp_path: Path) -> None:
    from paperforge.worker.ocr import render_page_blocks

    vault = tmp_path / "vault"
    images_dir = vault / "System" / "PaperForge" / "ocr" / "KEY" / "images"
    page_cache_dir = vault / "System" / "PaperForge" / "ocr" / "KEY" / "pages"
    asset = images_dir / "blocks" / "page_001_figure_10_10_100_100.jpg"
    asset.parent.mkdir(parents=True)
    asset.write_bytes(b"SENTINEL")
    result = {
        "prunedResult": {
            "width": 600,
            "height": 800,
            "parsing_res_list": [
                {
                    "block_id": 1,
                    "block_label": "image",
                    "block_content": "",
                    "block_bbox": [10, 10, 100, 100],
                    "block_order": 0,
                },
            ],
        },
        "inputImage": "",
    }
    rendered = render_page_blocks(vault, 1, result, images_dir, page_cache_dir, pdf_doc=None)
    rel = str(asset.relative_to(vault)).replace("\\", "/")
    assert any(rel in line for line in rendered)
    assert asset.read_bytes() == b"SENTINEL"
    assert not page_cache_dir.exists()


def test_debug_opt_in_writes_full_page(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from paperforge.worker.ocr import postprocess_ocr_result

    monkeypatch.setenv("PAPERFORGE_OCR_ENGINE", "legacy")

    canonical_test_config(tmp_path)
    _make_pdf(tmp_path / "source.pdf")
    monkeypatch.setenv("PAPERFORGE_KEEP_PAGE_IMAGES", "1")
    postprocess_ocr_result(
        tmp_path, "DEBUG001", _results(_text_page()), meta={"source_pdf": "[[source.pdf]]"},
    )
    paper = tmp_path / "System" / "PaperForge" / "ocr" / "DEBUG001"
    assert [p.name for p in _page_files(paper)] == ["page_001.png"]


def test_local_raw_backfill_never_downloads_provider_page(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from paperforge.worker import ocr

    canonical_test_config(tmp_path)
    paper = tmp_path / "System" / "PaperForge" / "ocr" / "OFFLINE1"
    raw = paper / "json" / "result.json"
    raw.parent.mkdir(parents=True)
    page = _media_page()
    page["inputImage"] = "https://example.invalid/uncached.jpg"
    results = _results(page)
    raw.write_text(json.dumps(results), encoding="utf-8")
    original = raw.read_bytes()
    requests_seen = []

    def no_network(url, **_):
        requests_seen.append(url)
        raise AssertionError("local backfill must not call the provider")

    monkeypatch.setattr(ocr.requests, "get", no_network)
    ocr.postprocess_ocr_result(tmp_path, "OFFLINE1", results, meta={}, preserve_raw_result=True)
    assert not requests_seen
    assert raw.read_bytes() == original
    assert not (paper / "pages").exists()

def test_page_render_context_is_byte_bounded_not_count_bounded(tmp_path: Path) -> None:
    import pymupdf

    from paperforge.worker.ocr_objects import PageRenderContext

    pdf = tmp_path / "bytes.pdf"
    with pymupdf.open() as document:
        for _ in range(3):
            document.new_page(width=100, height=100)
        document.save(pdf)
    doc = pymupdf.open(str(pdf))
    try:
        # 100x100 RGB is 30_000 bytes; the budget holds one page even though
        # the entry cap (10) would allow all three.
        ctx = PageRenderContext(doc, max_entries=10, max_bytes=45_000)
        assert ctx.get_page_image(1, 100, 100) is not None
        assert ctx.get_page_image(2, 100, 100) is not None
        assert len(ctx._images) == 1
        assert ctx.cache_bytes <= 45_000
        assert ctx.cache_bytes == sum(
            img.width * img.height * 3 for img in ctx._images.values()
        )
        # Evicted pages transparently re-render without breaking the budget.
        assert ctx.get_page_image(1, 100, 100) is not None
        assert ctx.cache_bytes <= 45_000
    finally:
        doc.close()


def test_page_render_context_refuses_oversized_whole_page(tmp_path: Path) -> None:
    import pymupdf

    from paperforge.worker.ocr_objects import PageRenderContext

    pdf = tmp_path / "huge.pdf"
    with pymupdf.open() as document:
        document.new_page(width=100, height=100)
        document.save(pdf)
    doc = pymupdf.open(str(pdf))
    try:
        ctx = PageRenderContext(doc)
        # 10000x10000 RGB (300 MB) exceeds the default budget: refused BEFORE
        # MuPDF allocates, and nothing is cached.
        assert ctx.get_page_image(1, 10000, 10000) is None
        assert ctx.cache_bytes == 0
        assert len(ctx._images) == 0
        # The context still serves normal pages afterwards.
        assert ctx.get_page_image(1, 100, 100) is not None
    finally:
        doc.close()


def test_oversized_page_falls_back_to_existing_clip_path(tmp_path: Path) -> None:
    import pymupdf

    from paperforge.worker.ocr_objects import PageRenderContext, _crop_asset_from_pdf

    pdf = tmp_path / "clip.pdf"
    with pymupdf.open() as document:
        page = document.new_page(width=300, height=400)
        page.draw_rect(pymupdf.Rect(25, 25, 75, 75), color=(1, 0, 0), fill=(1, 0, 0))
        document.save(pdf)
    doc = pymupdf.open(str(pdf))
    try:
        # A 1-byte budget refuses every whole page, forcing the clip path.
        ctx = PageRenderContext(doc, max_bytes=1)
        dst = tmp_path / "assets" / "figure.jpg"
        result = _crop_asset_from_pdf(
            pdf,
            1,
            [25, 25, 75, 75],
            dst,
            page_width=600,
            page_height=800,
            page_cache_dir=None,
            pdf_doc=doc,
            page_render_context=ctx,
            use_disk_page_cache=False,
            return_result=True,
        )
        assert bool(result) is True
        assert dst.exists()
        assert ctx.cache_bytes == 0
    finally:
        doc.close()
