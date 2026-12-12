"""Storage-migration replay: first OCR vs ``_rebuild_one_paper`` across page-PNG quarantine.

The source PDF stays available for every phase; the only file moved is one
seeded legacy ``pages/page_*.png`` (quarantined into tmp isolation, strictly
validated before the move). No network: ``requests`` is stubbed to fail, so
any provider-fetch attempt is a loud error, not a silent download.

The ordinary test builds a tiny local fixture. To replay a real PDF and
its raw OCR result without modifying either, set PAPERFORGE_REPLAY_VAULT
and PAPERFORGE_REPLAY_KEY.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
from pathlib import Path

import pytest
import requests

from tests.conftest import canonical_test_config

KEY = "REPLAY01"
_PAGE_SUFFIXES = {".png", ".jpg", ".jpeg", ".webp"}
_EMBED_RE = re.compile(r"!\[\[([^\]]+)\]\]")


def _sha256(path: Path) -> str:
    return "sha256:" + hashlib.sha256(path.read_bytes()).hexdigest()


def _no_network(monkeypatch: pytest.MonkeyPatch) -> None:
    def _fail(*args, **kwargs):
        raise AssertionError("network is forbidden in the replay test")

    monkeypatch.setattr(requests, "get", _fail)
    monkeypatch.setattr(requests, "post", _fail)


def _tiny_pdf(path: Path, *, pages: int = 2, width: int = 612, height: int = 792) -> Path:
    import pymupdf

    with pymupdf.open() as doc:
        for _ in range(pages):
            page = doc.new_page(width=width, height=height)
            page.draw_rect(pymupdf.Rect(100, 100, 300, 300), color=(0, 0, 0), width=2)
        doc.save(path)
    return path


def _tiny_payload() -> list[dict]:
    def _page() -> dict:
        return {
            "prunedResult": {
                "width": 1224,
                "height": 1584,
                "parsing_res_list": [
                    {
                        "block_id": 1,
                        "block_label": "doc_title",
                        "block_content": "Replay Probe",
                        "block_bbox": [0, 0, 200, 40],
                        "block_order": 0,
                    },
                    {
                        "block_id": 2,
                        "block_label": "text",
                        # Long enough that the rendered fulltext clears the
                        # validate_ocr_meta acceptance floor (>=500 bytes);
                        # a sub-floor fixture is done_incomplete by contract.
                        "block_content": (
                            "Body text for replay. " * 30
                            + "The quick brown fox jumps over the lazy dog repeatedly "
                            + "so the rendered fulltext is a realistic multi-hundred-byte document."
                        ),
                        "block_bbox": [0, 80, 200, 160],
                        "block_order": 1,
                    },
                    {
                        "block_id": 3,
                        "block_label": "image",
                        "block_content": "",
                        "block_bbox": [200, 200, 600, 600],
                        "block_order": 2,
                    },
                    {
                        "block_id": 4,
                        "block_label": "table",
                        "block_content": "c1|c2",
                        "block_bbox": [100, 700, 900, 1000],
                        "block_order": 3,
                    },
                ],
            }
        }

    return [{"layoutParsingResults": [_page(), _page()]}]


def _expected_pages(payload: list[dict]) -> int:
    n = 0
    for entry in payload:
        if isinstance(entry, dict):
            if "layoutParsingResults" in entry:
                n += sum(1 for r in entry.get("layoutParsingResults", []) if isinstance(r, dict))
            elif "prunedResult" in entry:
                n += 1
    return n


def _assemble(tmp_path: Path, pdf_bytes: bytes, payload: list[dict]) -> tuple[Path, list[dict]]:
    vault = tmp_path / "vault"
    vault.mkdir()
    canonical_test_config(vault)
    (vault / "source.pdf").write_bytes(pdf_bytes)
    return vault, payload


def _ocr_root(vault: Path) -> Path:
    from paperforge.worker._utils import pipeline_paths

    return pipeline_paths(vault)["ocr"] / KEY


def _page_files(ocr_root: Path) -> list[Path]:
    pages = ocr_root / "pages"
    if not pages.is_dir():
        return []
    return sorted(p for p in pages.iterdir() if p.suffix.lower() in _PAGE_SUFFIXES)


def _snapshot(ocr_root: Path) -> dict:
    fulltext = ocr_root / "fulltext.md"
    inv = ocr_root / "structure" / "figure_inventory.json"
    text = fulltext.read_text(encoding="utf-8")
    return {
        "result_sha": _sha256(ocr_root / "json" / "result.json"),
        "fulltext": text,
        "embeds": sorted(_EMBED_RE.findall(text)),
        "blocks": sorted(
            (p.relative_to(ocr_root).as_posix(), _sha256(p))
            for p in (ocr_root / "images" / "blocks").glob("*")
            if p.is_file()
        )
        if (ocr_root / "images" / "blocks").is_dir()
        else [],
        "assets": sorted(
            (p.relative_to(ocr_root).as_posix(), _sha256(p))
            for p in (ocr_root / "assets").rglob("*")
            if p.is_file()
        )
        if (ocr_root / "assets").is_dir()
        else [],
        "inventory": json.loads(inv.read_text(encoding="utf-8")) if inv.is_file() else None,
    }


def _seed_validated_page_png(
    ocr_root: Path, pdf_path: Path, *, page_num: int, width: int, height: int
) -> Path:
    """Persist one legacy page PNG via the product render path and validate it."""
    import pymupdf
    from PIL import Image

    from paperforge.worker.ocr import render_pdf_page_cached

    dest = ocr_root / "pages" / f"page_{page_num:03d}.png"
    with pymupdf.open(str(pdf_path)) as doc:
        rendered = render_pdf_page_cached(doc, page_num, width, height, dest)
    assert rendered is not None and rendered.is_file(), "product render must seed the PNG"
    with Image.open(rendered) as img:
        assert img.size == (width, height), img.size
    return rendered


def _quarantine_png(png: Path, tmp_path: Path) -> Path:
    """Move the seeded PNG into tmp isolation; only that one file may move."""
    resolved = png.resolve()
    assert png.is_file() and resolved.suffix.lower() == ".png"
    assert resolved.is_relative_to(tmp_path.resolve()), "only the disposable copy may move"
    dest_dir = tmp_path / "quarantine"
    dest_dir.mkdir(exist_ok=True)
    dest = dest_dir / resolved.name
    assert not dest.exists()
    dest.write_bytes(png.read_bytes())
    png.unlink()
    assert not png.exists() and dest.is_file()
    return dest


def _rebuild(vault: Path) -> dict:
    from paperforge.worker.ocr_rebuild import _rebuild_one_paper

    outcome = _rebuild_one_paper(vault, KEY)
    assert outcome.get("status") == "ok", outcome
    return outcome


def _first_ocr(vault: Path, payload: list[dict]) -> None:
    from paperforge.worker.ocr import postprocess_ocr_result

    page_num, _, _, _, meta = postprocess_ocr_result(
        vault, KEY, payload, meta={"source_pdf": "[[source.pdf]]"}
    )
    assert page_num == _expected_pages(payload) > 0
    ocr_root = _ocr_root(vault)
    assert _page_files(ocr_root) == [], "new first OCR must leave no ordinary page files"
    result_path = ocr_root / "json" / "result.json"
    assert json.loads(result_path.read_text(encoding="utf-8")) == payload
    raw_meta = json.loads((ocr_root / "raw" / "raw_meta.json").read_text(encoding="utf-8"))
    assert raw_meta["pdf_fingerprint"] == _sha256(vault / "source.pdf")
    assert raw_meta["result_hash"] == meta["raw_version"]["result_json_hash"]
    assert meta["raw_version"]["pdf_fingerprint"] == _sha256(vault / "source.pdf")
    for rel in (
        "canonical/blocks.raw.jsonl",
        "structure/blocks.structured.jsonl",
        "structure/figure_inventory.json",
        "fulltext.md",
        "meta.json",
    ):
        assert (ocr_root / rel).is_file(), rel


def _replay_across_png_quarantine(
    tmp_path: Path, pdf_bytes: bytes, payload: list[dict], width: int, height: int
) -> None:
    vault, _ = _assemble(tmp_path, pdf_bytes, payload)
    _first_ocr(vault, payload)
    ocr_root = _ocr_root(vault)

    _seed_validated_page_png(ocr_root, vault / "source.pdf", page_num=1, width=width, height=height)
    _rebuild(vault)
    before = _snapshot(ocr_root)
    before_meta = json.loads((ocr_root / "meta.json").read_text(encoding="utf-8"))

    _quarantine_png(ocr_root / "pages" / "page_001.png", tmp_path)
    assert _page_files(ocr_root) == []
    assert (vault / "source.pdf").is_file(), "the source PDF must stay available"
    _rebuild(vault)
    after = _snapshot(ocr_root)
    after_meta = json.loads((ocr_root / "meta.json").read_text(encoding="utf-8"))

    assert after["result_sha"] == before["result_sha"]
    assert (
        after_meta["raw_version"]["result_json_hash"]
        == before_meta["raw_version"]["result_json_hash"]
    )
    assert (
        after_meta["raw_version"]["pdf_fingerprint"]
        == before_meta["raw_version"]["pdf_fingerprint"]
    )
    assert after["embeds"] == before["embeds"]
    assert after["blocks"] == before["blocks"]
    assert after["assets"] == before["assets"]
    assert after["fulltext"] == before["fulltext"]


def test_first_ocr_then_rebuild_across_page_png_quarantine(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _no_network(monkeypatch)
    pdf_path = _tiny_pdf(tmp_path / "tiny.pdf")
    _replay_across_png_quarantine(
        tmp_path, pdf_path.read_bytes(), _tiny_payload(), width=1224, height=1584
    )


def test_legacy_rebuild_validation_failure_restores_previous_version(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A forced validation failure must not report success or destroy the
    previous version: fulltext/meta are restored and the pending marker stays."""
    _no_network(monkeypatch)
    monkeypatch.setenv("PAPERFORGE_OCR_ENGINE", "legacy")
    from paperforge.worker import ocr as worker_ocr
    from paperforge.worker import ocr_rebuild

    monkeypatch.setattr(ocr_rebuild, "_source_issue", lambda vault, key: "")
    monkeypatch.setattr(ocr_rebuild, "_require_free_space", lambda path: None)

    pdf_path = _tiny_pdf(tmp_path / "tiny.pdf")
    vault, payload = _assemble(tmp_path, pdf_path.read_bytes(), _tiny_payload())
    _first_ocr(vault, payload)
    ocr_root = _ocr_root(vault)
    fulltext_before = (ocr_root / "fulltext.md").read_bytes()
    meta_before = (ocr_root / "meta.json").read_bytes()

    monkeypatch.setattr(
        worker_ocr, "validate_ocr_meta", lambda paths, meta: ("done_incomplete", "forced failure")
    )
    outcome = ocr_rebuild._rebuild_one_paper(vault, KEY)

    assert outcome["status"] == "failed"
    assert outcome["reason"] == "validation_failed"
    assert (ocr_root / "fulltext.md").read_bytes() == fulltext_before
    assert (ocr_root / "meta.json").read_bytes() == meta_before
    assert (ocr_root / "index" / "result-hash.pending").exists()


def test_legacy_rebuild_preserves_user_edited_fulltext(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A drifted (user-edited) root fulltext survives a successful legacy
    rebuild; the machine version must not overwrite it."""
    _no_network(monkeypatch)
    from paperforge.worker import ocr_rebuild

    monkeypatch.setattr(ocr_rebuild, "_source_issue", lambda vault, key: "")
    monkeypatch.setattr(ocr_rebuild, "_require_free_space", lambda path: None)

    pdf_path = _tiny_pdf(tmp_path / "tiny.pdf")
    vault, payload = _assemble(tmp_path, pdf_path.read_bytes(), _tiny_payload())
    _first_ocr(vault, payload)
    # Force the legacy engine only for the rebuild under test (the first OCR
    # above ran the default engine, which records zotero_key/machine hash).
    monkeypatch.setenv("PAPERFORGE_OCR_ENGINE", "legacy")
    ocr_root = _ocr_root(vault)

    fulltext = ocr_root / "fulltext.md"
    user_marker = "\n\n[user-edit-legacy-marker]\n"
    fulltext.write_text(fulltext.read_text(encoding="utf-8") + user_marker, encoding="utf-8")

    _rebuild(vault)
    assert user_marker in fulltext.read_text(encoding="utf-8")


def test_real_pair_rebuild_across_page_png_quarantine(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from paperforge.config import paperforge_paths
    from paperforge.pdf_resolver import resolve_source_pdf
    from paperforge.providers.paddleocr import iter_paddleocr_page_results

    vault_name = os.environ.get("PAPERFORGE_REPLAY_VAULT")
    key = os.environ.get("PAPERFORGE_REPLAY_KEY")
    if not vault_name or not key:
        pytest.skip("set PAPERFORGE_REPLAY_VAULT and PAPERFORGE_REPLAY_KEY to replay a local paper")
    _no_network(monkeypatch)
    vault = Path(vault_name)
    paper = paperforge_paths(vault)["ocr"] / key
    raw = paper / "json" / "result.json"
    meta_path = paper / "meta.json"
    if not raw.is_file() or not meta_path.is_file():
        pytest.skip("the selected paper has no local OCR pair")
    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    pdf = resolve_source_pdf(vault, meta.get("source_pdf"))
    if pdf is None:
        pytest.skip("the selected paper has no accessible source PDF")
    payload = json.loads(raw.read_text(encoding="utf-8"))
    dims = next(iter_paddleocr_page_results(payload))["prunedResult"]
    _replay_across_png_quarantine(
        tmp_path, pdf.read_bytes(), payload, width=int(dims["width"]), height=int(dims["height"])
    )
