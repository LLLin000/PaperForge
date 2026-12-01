"""Focused tests for scripts/dev/ocr_page_cache_preview.py (read-only)."""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path

import pytest

pymupdf = pytest.importorskip("pymupdf")

_THIS_FILE = Path(__file__).resolve()
_REPO_ROOT = _THIS_FILE.parents[1]
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from paperforge.worker.ocr_hash import HASH_FILE, PENDING_MARKER

from scripts.dev.ocr_page_cache_preview import preview_paper, preview_vault


def _make_pdf(path: Path, pages: int = 2) -> None:
    doc = pymupdf.open()
    for _ in range(pages):
        page = doc.new_page(width=595, height=842)
        page.insert_text((72, 72), "hello cache preview")
    doc.save(str(path))
    doc.close()


def _make_paper(vault: Path, key: str, *, status: str = "done",
                fingerprint: str | None = None, dims: bool = True,
                extra_files: dict[str, bytes] | None = None,
                pending: bool = False, redo: bool = False,
                published: bool = True) -> Path:
    pdf = vault / f"{key}.pdf"
    _make_pdf(pdf)
    fp = "sha256:" + hashlib.sha256(pdf.read_bytes()).hexdigest()
    paper = vault / "System" / "PaperForge" / "ocr" / key
    (paper / "canonical").mkdir(parents=True)
    meta = {
        "zotero_key": key,
        "ocr_status": status,
        "source_pdf": f"absolute:{pdf}",
        "raw_version": {"pdf_fingerprint": fp if fingerprint is None else fingerprint},
    }
    if redo:
        meta["ocr_redo"] = True
    (paper / "meta.json").write_text(json.dumps(meta), encoding="utf-8")
    if dims:
        rows = [
            {"page": 1, "page_width": 595, "page_height": 842},
            {"page": 2, "page_width": 595, "page_height": 842},
        ]
        (paper / "canonical" / "blocks.raw.jsonl").write_text(
            "\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8")
    pages = paper / "pages"
    pages.mkdir(exist_ok=True)
    for name, blob in (extra_files if extra_files is not None
                       else {"page_001.jpg": b"\xff\xd8\xff" + b"0" * 100}).items():
        (pages / name).write_bytes(blob)
    if published:
        target = paper / HASH_FILE
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("abc123", encoding="utf-8")
    if pending:
        marker = paper / PENDING_MARKER
        marker.parent.mkdir(parents=True, exist_ok=True)
        marker.write_text("publishing", encoding="utf-8")
    return paper


def test_valid_fixture_proves_render_in_memory(tmp_path: Path) -> None:
    paper = _make_paper(tmp_path, "KEYVALID")
    report = preview_paper(tmp_path, paper)
    assert report["status"] == "ok"
    assert "safe" not in json.dumps(report).lower()
    (pg1,) = [p for p in report["pages"] if p["page"] == 1]
    assert pg1["status"] == "preserved"
    assert pg1["preserved_bytes"] == 103
    assert pg1["candidate_bytes"] == 103  # existing bytes, render-proven
    assert pg1["reason"] == "render_proven_preview_only"
    assert report["scanned_bytes"] == 103
    assert report["candidate_bytes"] == 103
    assert report["unscanned_bytes"] == 0
    # page 2 has dims but no cache file: not iterated.
    assert [p["page"] for p in report["pages"]] == [1]


def test_two_variants_same_page_counted_together(tmp_path: Path) -> None:
    paper = _make_paper(tmp_path, "KEYVAR", extra_files={
        "page_001.jpg": b"J" * 100, "page_001.png": b"P" * 200,
        "page_001.webp": b"W" * 50,
    })
    report = preview_paper(tmp_path, paper)
    (pg1,) = report["pages"]
    assert sorted(pg1["files"]) == ["page_001.jpg", "page_001.png"]
    assert pg1["preserved_bytes"] == 300
    assert pg1["candidate_bytes"] == 300
    assert pg1["unrecognized"] == [{"name": "page_001.webp", "bytes": 50}]
    assert report["scanned_bytes"] == 300
    assert report["unscanned_bytes"] == 50


def test_missing_pdf_keeps_page_bytes(tmp_path: Path) -> None:
    paper = _make_paper(tmp_path, "KEYNOPDF")
    meta = json.loads((paper / "meta.json").read_text(encoding="utf-8"))
    meta["source_pdf"] = "absolute:/nonexistent/missing.pdf"
    (paper / "meta.json").write_text(json.dumps(meta), encoding="utf-8")
    report = preview_paper(tmp_path, paper)
    assert report["reason"] == "pdf_missing_or_unreadable"
    (pg1,) = report["pages"]
    assert pg1["preserved_bytes"] == 103
    assert pg1["candidate_bytes"] is None
    assert report["scanned_bytes"] == 103
    assert report["candidate_bytes"] == 0


def test_mismatch_counts_but_never_candidates(tmp_path: Path) -> None:
    paper = _make_paper(tmp_path, "KEYCHANGED", fingerprint="sha256:" + "0" * 64)
    report = preview_paper(tmp_path, paper)
    assert report["reason"] == "pdf_fingerprint_mismatch"
    assert report["scanned_bytes"] == 103
    assert report["candidate_bytes"] == 0
    assert all(p["candidate_bytes"] is None for p in report["pages"])


def test_canonical_pending_marker_guards_with_bytes(tmp_path: Path) -> None:
    assert PENDING_MARKER == "index/result-hash.pending"
    paper = _make_paper(tmp_path, "KEYPEND", pending=True)
    report = preview_paper(tmp_path, paper)
    assert report["reason"] == "publish_pending_recent"
    assert report["scanned_bytes"] == 103
    assert report["candidate_bytes"] == 0


def test_unpublished_and_nonterminal_and_redo_guarded(tmp_path: Path) -> None:
    paper = _make_paper(tmp_path, "KEYUNPUB", published=False)
    assert preview_paper(tmp_path, paper)["reason"] == "unpublished"
    paper = _make_paper(tmp_path, "KEYQUE", status="queued")
    assert preview_paper(tmp_path, paper)["reason"].startswith("status_not_terminal")
    paper = _make_paper(tmp_path, "KEYREDO", redo=True)
    assert preview_paper(tmp_path, paper)["reason"] == "redo_requested"
    for key in ("KEYUNPUB", "KEYQUE", "KEYREDO"):
        rep = preview_paper(tmp_path, tmp_path / "System" / "PaperForge" / "ocr" / key)
        assert rep["scanned_bytes"] == 103
        assert rep["candidate_bytes"] == 0


def test_no_meta_still_lists_pages(tmp_path: Path) -> None:
    paper = _make_paper(tmp_path, "KEYNOMETa")
    (paper / "meta.json").unlink()
    report = preview_paper(tmp_path, paper)
    assert report["reason"] == "meta_unreadable"
    assert report["scanned_bytes"] == 103


def test_render_failure_marks_unrenderable_preserved(tmp_path, monkeypatch) -> None:
    import scripts.dev.ocr_page_cache_preview as preview_mod

    monkeypatch.setattr(preview_mod, "_prove_renderable", lambda *a: False)
    paper = _make_paper(tmp_path, "KEYFAIL")
    report = preview_paper(tmp_path, paper)
    (pg1,) = report["pages"]
    assert pg1["reason"] == "unrenderable"
    assert pg1["preserved_bytes"] == 103
    assert pg1["candidate_bytes"] is None
    assert report["candidate_bytes"] == 0
    assert report["scanned_bytes"] == 103


def test_bitmap_cap_blocks_giant_dims_without_render(tmp_path, monkeypatch) -> None:
    import scripts.dev.ocr_page_cache_preview as preview_mod

    calls: list = []
    monkeypatch.setattr(preview_mod, "_prove_renderable",
                        lambda *a: calls.append(a) or True)
    paper = _make_paper(tmp_path, "KEYCAP")
    rows = [{"page": 1, "page_width": 100000, "page_height": 100000}]
    (paper / "canonical" / "blocks.raw.jsonl").write_text(
        "\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8")
    report = preview_paper(tmp_path, paper)
    assert report["pages"][0]["reason"] == "render_cap_exceeded"
    assert report["pages"][0]["candidate_bytes"] is None
    assert report["candidate_bytes"] == 0
    assert calls == []  # capped before any pixel allocation


def test_vault_totals_reconcile_and_limit(tmp_path: Path) -> None:
    _make_paper(tmp_path, "KEYAAA")
    _make_paper(tmp_path, "KEYBBB", extra_files={"page_001.webp": b"W" * 7})
    report = preview_vault(tmp_path)
    assert report["scanned_bytes"] == 103
    assert report["unscanned_bytes"] == 7
    assert report["candidate_bytes"] == 103
    assert sum(p["scanned_bytes"] for p in report["papers"]) == report["scanned_bytes"]
    assert sum(p["unscanned_bytes"] for p in report["papers"]) == report["unscanned_bytes"]
    limited = preview_vault(tmp_path, limit=1)
    assert len(limited["papers"]) == 1
    assert limited["unscanned"] == ["KEYBBB"]


def test_no_writes_to_vault(tmp_path: Path) -> None:
    _make_paper(tmp_path, "KEYRO")
    before = {p for p in (tmp_path / "System").rglob("*")}
    preview_vault(tmp_path)
    after = {p for p in (tmp_path / "System").rglob("*")}
    assert before == after
