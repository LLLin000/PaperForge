"""Boundary regression for worker.ocr_source + stable main-PDF selection."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import pymupdf
import pytest

from paperforge.adapters.bbt import identify_main_pdf, main_pdf_is_ambiguous
from paperforge.config import bootstrap_config, paperforge_paths
from paperforge.pdf_resolver import cached_pdf_fingerprint, pdf_page_count
from paperforge.worker.ocr_source import locked_main_pdf, source_issue, source_issues


def _pdf(path: Path, pages: int = 2) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    doc = pymupdf.open()
    for _ in range(pages):
        doc.new_page()
    doc.save(str(path))
    doc.close()
    return path


def _vault(tmp_path: Path) -> Path:
    vault = tmp_path / "vault"
    vault.mkdir()
    bootstrap_config(vault)
    paths = paperforge_paths(vault)
    paths["ocr"].mkdir(parents=True, exist_ok=True)
    paths["index"].parent.mkdir(parents=True, exist_ok=True)
    return vault


def _write_index(vault: Path, items: list[dict]) -> Path:
    idx = paperforge_paths(vault)["index"]
    idx.write_text(json.dumps({"items": items}), encoding="utf-8")
    return idx


def _meta(vault: Path, key: str, pdf: Path | None = None, pages: int | None = None,
          fps: list[str] | None = None, blocks: bytes | None = None) -> None:
    paper_dir = paperforge_paths(vault)["ocr"] / key
    (paper_dir / "canonical").mkdir(parents=True, exist_ok=True)
    if blocks is not None:
        (paper_dir / "canonical" / "blocks.raw.jsonl").write_bytes(blocks)
    meta: dict = {"zotero_key": key, "ocr_status": "done", "page_count": pages or 0}
    if pdf is not None:
        meta["source_pdf"] = str(pdf)
    if fps is not None:
        meta["raw_version"] = {"pdf_fingerprint": fps[0]} if fps else {}
    (paper_dir / "meta.json").write_text(json.dumps(meta), encoding="utf-8")


def _blocks(page: int) -> bytes:
    return (json.dumps({"page": page, "text": "x"}) + "\n").encode()


# ── source_issue classification ────────────────────────────────────────────


def test_unknown_key_is_source_unknown(tmp_path: Path) -> None:
    vault = _vault(tmp_path)
    _write_index(vault, [])
    assert source_issue(vault, "NOPE0001") == "source_unknown"


def test_no_pdf_entry(tmp_path: Path) -> None:
    vault = _vault(tmp_path)
    _write_index(vault, [{"zotero_key": "KEY00001", "has_pdf": False, "pdf_path": ""}])
    assert source_issue(vault, "KEY00001") == "no_pdf"


def test_has_pdf_without_locator_is_source_unknown(tmp_path: Path) -> None:
    vault = _vault(tmp_path)
    _write_index(vault, [{"zotero_key": "KEY00002", "has_pdf": True, "pdf_path": ""}])
    assert source_issue(vault, "KEY00002") == "source_unknown"


def test_locator_missing_file_is_pdf_missing(tmp_path: Path) -> None:
    vault = _vault(tmp_path)
    _write_index(vault, [{"zotero_key": "KEY00003", "has_pdf": True,
                          "pdf_path": "storage:KEY00003/gone.pdf"}])
    assert source_issue(vault, "KEY00003") == "pdf_missing"


def test_clean_pdf_with_matching_fingerprint(tmp_path: Path) -> None:
    vault = _vault(tmp_path)
    pdf = _pdf(tmp_path / "zotero" / "storage" / "KEY00004" / "paper.pdf", pages=3)
    fp = cached_pdf_fingerprint(pdf)
    _write_index(vault, [{"zotero_key": "KEY00004", "has_pdf": True, "pdf_path": str(pdf)}])
    _meta(vault, "KEY00004", pdf=pdf, pages=3, fps=[fp], blocks=_blocks(3))
    assert source_issue(vault, "KEY00004") == ""


def test_fingerprint_mismatch_is_conflict(tmp_path: Path) -> None:
    vault = _vault(tmp_path)
    pdf = _pdf(tmp_path / "paper.pdf", pages=2)
    bogus = "sha256:" + hashlib.sha256(b"other").hexdigest()
    _write_index(vault, [{"zotero_key": "KEY00005", "has_pdf": True, "pdf_path": str(pdf)}])
    _meta(vault, "KEY00005", pdf=pdf, pages=2, fps=[bogus], blocks=_blocks(2))
    assert source_issue(vault, "KEY00005") == "source_conflict"


def test_ocr_old_locator_never_proves_current_pdf(tmp_path: Path) -> None:
    """meta.source_pdf points at a good file, canonical entry is gone → not ''. """
    vault = _vault(tmp_path)
    pdf = _pdf(tmp_path / "paper.pdf", pages=2)
    _write_index(vault, [])
    _meta(vault, "KEY00006", pdf=pdf, pages=2, fps=[cached_pdf_fingerprint(pdf)])
    assert source_issue(vault, "KEY00006") == "source_unknown"


def test_page_count_mismatch_is_conflict(tmp_path: Path) -> None:
    vault = _vault(tmp_path)
    pdf = _pdf(tmp_path / "paper.pdf", pages=2)
    _write_index(vault, [{"zotero_key": "KEY00007", "has_pdf": True, "pdf_path": str(pdf)}])
    _meta(vault, "KEY00007", pdf=pdf, pages=2, blocks=_blocks(21))
    assert source_issue(vault, "KEY00007") == "source_conflict"


def test_raw_blocks_hash_mismatch_is_conflict(tmp_path: Path) -> None:
    vault = _vault(tmp_path)
    pdf = _pdf(tmp_path / "paper.pdf", pages=2)
    _write_index(vault, [{"zotero_key": "KEY00008", "has_pdf": True, "pdf_path": str(pdf)}])
    _meta(vault, "KEY00008", pdf=pdf, pages=2, blocks=_blocks(1))
    paper_dir = paperforge_paths(vault)["ocr"] / "KEY00008"
    meta = json.loads((paper_dir / "meta.json").read_text(encoding="utf-8"))
    meta["raw_version"] = {
        "pdf_fingerprint": cached_pdf_fingerprint(pdf),
        "raw_blocks_hash": "sha256:" + hashlib.sha256(b"different").hexdigest(),
    }
    (paper_dir / "meta.json").write_text(json.dumps(meta), encoding="utf-8")
    assert source_issue(vault, "KEY00008") == "source_conflict"


def test_completed_page_mismatch_despite_matching_fingerprint(tmp_path: Path) -> None:
    """8LZUYXMH shape: fingerprint overwritten to current PDF, but the
    completed page_count (5) no longer matches the PDF (18)."""
    vault = _vault(tmp_path)
    pdf = _pdf(tmp_path / "paper.pdf", pages=4)
    _write_index(vault, [{"zotero_key": "KEY00013", "has_pdf": True, "pdf_path": str(pdf)}])
    _meta(vault, "KEY00013", pdf=pdf, pages=1, fps=[cached_pdf_fingerprint(pdf)], blocks=_blocks(1))
    assert source_issue(vault, "KEY00013") == "source_conflict"


def test_selection_conflict_entry(tmp_path: Path) -> None:
    vault = _vault(tmp_path)
    pdf = _pdf(tmp_path / "paper.pdf", pages=2)
    _write_index(vault, [{"zotero_key": "KEY00009", "has_pdf": True,
                          "pdf_path": str(pdf), "pdf_selection_conflict": True}])
    assert source_issue(vault, "KEY00009") == "source_conflict"


def test_legacy_no_fingerprint_not_forged(tmp_path: Path) -> None:
    """Legacy meta without fingerprint: page evidence only → '' when consistent."""
    vault = _vault(tmp_path)
    pdf = _pdf(tmp_path / "paper.pdf", pages=2)
    _write_index(vault, [{"zotero_key": "KEY00010", "has_pdf": True, "pdf_path": str(pdf)}])
    _meta(vault, "KEY00010", pdf=pdf, pages=2, blocks=_blocks(2))
    assert source_issue(vault, "KEY00010") == ""


def test_lock_overrides_selection_conflict(tmp_path: Path) -> None:
    vault = _vault(tmp_path)
    pdf = _pdf(tmp_path / "paper.pdf", pages=2)
    cfg = json.loads((vault / "paperforge.json").read_text(encoding="utf-8"))
    cfg["ocr_main_pdfs"] = {"KEY00011": str(pdf)}
    (vault / "paperforge.json").write_text(json.dumps(cfg), encoding="utf-8")
    _write_index(vault, [{"zotero_key": "KEY00011", "has_pdf": True,
                          "pdf_path": "storage:KEY00011/gone.pdf",
                          "pdf_selection_conflict": True}])
    assert locked_main_pdf(vault, "KEY00011") == str(pdf)
    assert source_issue(vault, "KEY00011") == ""


def test_config_lock_write_read_select_roundtrip(tmp_path: Path) -> None:
    """config.set_main_pdf_lock -> re-read -> identify_main_pdf picks the same attachment."""
    from paperforge.config import get_main_pdf_lock, set_main_pdf_lock, unset_main_pdf_lock

    vault = _vault(tmp_path)
    atts = [
        {"contentType": "application/pdf", "title": "PDF", "path": "storage:ATTA/a.pdf"},
        {"contentType": "application/pdf", "title": "Other", "path": "storage:ATTB/b.pdf"},
    ]
    result = set_main_pdf_lock(vault, "KEY00014", "storage:ATTB/b.pdf")
    assert result.changed is True
    assert get_main_pdf_lock(vault, "KEY00014") == "storage:ATTB/b.pdf"
    main, _supp = identify_main_pdf(atts, locked=get_main_pdf_lock(vault, "KEY00014"))
    assert main["path"] == "storage:ATTB/b.pdf"
    # idempotent re-set, then unset
    assert set_main_pdf_lock(vault, "KEY00014", "storage:ATTB/b.pdf").changed is False
    assert unset_main_pdf_lock(vault, "KEY00014").changed is True
    assert get_main_pdf_lock(vault, "KEY00014") == ""


def test_config_lock_cli_roundtrip(tmp_path: Path) -> None:
    from types import SimpleNamespace

    from paperforge.commands.config import run as config_run
    from paperforge.config import get_main_pdf_locks

    vault = _vault(tmp_path)
    assert config_run(SimpleNamespace(vault_path=vault, config_verb="main-pdf-set",
                                      key="KEY00015", locator="storage:ATTX/x.pdf", json=True)) == 0
    assert get_main_pdf_locks(vault) == {"KEY00015": "storage:ATTX/x.pdf"}
    assert config_run(SimpleNamespace(vault_path=vault, config_verb="main-pdf-get",
                                      key="KEY00015", json=True)) == 0
    assert config_run(SimpleNamespace(vault_path=vault, config_verb="main-pdf-list", json=True)) == 0
    assert config_run(SimpleNamespace(vault_path=vault, config_verb="main-pdf-unset",
                                      key="KEY00015", json=True)) == 0
    assert get_main_pdf_locks(vault) == {}


def test_unsynced_lock_conflicts_until_entry_follows(tmp_path: Path) -> None:
    """Entry (what the uploader sends) still points at A while lock says B → conflict."""
    from paperforge.config import set_main_pdf_lock

    vault = _vault(tmp_path)
    pdf_a = _pdf(tmp_path / "a.pdf", pages=2)
    pdf_b = _pdf(tmp_path / "b.pdf", pages=2)
    _write_index(vault, [{"zotero_key": "KEY00016", "has_pdf": True, "pdf_path": str(pdf_a)}])
    set_main_pdf_lock(vault, "KEY00016", str(pdf_b))
    assert source_issue(vault, "KEY00016") == "source_conflict"
    # Simulate the re-sync: entry locator now follows the lock.
    _write_index(vault, [{"zotero_key": "KEY00016", "has_pdf": True, "pdf_path": str(pdf_b)}])
    assert source_issue(vault, "KEY00016") == ""


def test_batch_loads_once_and_dedupes(tmp_path: Path) -> None:
    vault = _vault(tmp_path)
    _write_index(vault, [
        {"zotero_key": "K1", "has_pdf": False, "pdf_path": ""},
        {"zotero_key": "K2", "has_pdf": True, "pdf_path": "storage:K2/gone.pdf"},
    ])
    out = source_issues(vault, ["K1", "K2", "K1", "K3"])
    assert out == {"K1": "no_pdf", "K2": "pdf_missing", "K3": "source_unknown"}


def test_unreadable_pdf_is_source_unknown(tmp_path: Path) -> None:
    vault = _vault(tmp_path)
    bad = tmp_path / "bad.pdf"
    bad.write_bytes(b"%PDF-1.4 not really")
    _write_index(vault, [{"zotero_key": "KEY00012", "has_pdf": True, "pdf_path": str(bad)}])
    assert source_issue(vault, "KEY00012") == "source_unknown"
    assert pdf_page_count(bad) == 0


# ── stable main-PDF selection ──────────────────────────────────────────────


def test_selection_is_order_independent() -> None:
    atts = [
        {"contentType": "application/pdf", "title": "Supplement", "path": "storage:B/supp.pdf"},
        {"contentType": "application/pdf", "title": "Appendix", "path": "storage:A/main.pdf"},
    ]
    main1, _ = identify_main_pdf(atts)
    main2, _ = identify_main_pdf(list(reversed(atts)))
    assert main1["path"] == main2["path"] == "storage:A/main.pdf"
    assert main_pdf_is_ambiguous(atts) is True


def test_lock_wins_over_heuristic() -> None:
    atts = [
        {"contentType": "application/pdf", "title": "PDF", "path": "storage:A/a.pdf"},
        {"contentType": "application/pdf", "title": "Other", "path": "storage:B/b.pdf", "key": "ATTB"},
    ]
    main, supp = identify_main_pdf(atts, locked="ATTB")
    assert main["path"] == "storage:B/b.pdf" and len(supp) == 1
    assert main_pdf_is_ambiguous(atts, locked="ATTB") is False


def test_strong_signals_not_ambiguous() -> None:
    titled = [
        {"contentType": "application/pdf", "title": "PDF", "path": "storage:A/a.pdf"},
        {"contentType": "application/pdf", "title": "Supp", "path": "storage:B/b.pdf"},
    ]
    assert main_pdf_is_ambiguous(titled) is False
    sized = [
        {"contentType": "application/pdf", "title": "X", "path": "storage:A/a.pdf", "size": 10},
        {"contentType": "application/pdf", "title": "Y", "path": "storage:B/b.pdf", "size": 99},
    ]
    assert main_pdf_is_ambiguous(sized) is False
    assert identify_main_pdf(sized)[0]["path"] == "storage:B/b.pdf"
