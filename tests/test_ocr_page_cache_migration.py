"""Tests for paperforge.services.ocr_page_cache_migration (all tmp)."""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path

import pytest

pymupdf = pytest.importorskip("pymupdf")

from paperforge.services import ocr_page_cache_migration as mig
from paperforge.worker.ocr_hash import HASH_FILE


def _make_pdf(pdf: Path, pages: int = 1, w: int = 595, h: int = 842) -> None:
    doc = pymupdf.open()
    for _ in range(pages):
        pg = doc.new_page(width=w, height=h)
        pg.insert_text((72, 72), "cache proof")
    doc.save(str(pdf))
    doc.close()


def _render_png(pdf: Path, dst: Path, page: int = 1, w: int = 595, h: int = 842) -> None:
    from PIL import Image

    doc = pymupdf.open(str(pdf))
    try:
        pg = doc[page - 1]
        rect = pg.rect
        mat = pymupdf.Matrix(w / rect.width, h / rect.height)
        pix = pg.get_pixmap(matrix=mat, colorspace=pymupdf.csRGB, alpha=False)
        img = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
        dst.parent.mkdir(parents=True, exist_ok=True)
        img.save(str(dst))
        img.close()
    finally:
        doc.close()


def _layout(tmp: Path, key: str = "KEYA") -> tuple[Path, Path, Path]:
    vault = tmp / "vault"
    engine = tmp / "engine"
    vault.mkdir(parents=True, exist_ok=True)
    (engine / "ocr").mkdir(parents=True, exist_ok=True)
    pdf = vault / f"{key}.pdf"
    _make_pdf(pdf)
    paper = vault / "System" / "PaperForge" / "ocr" / key
    (paper / "canonical").mkdir(parents=True)
    fp = "sha256:" + hashlib.sha256(pdf.read_bytes()).hexdigest()
    (paper / "meta.json").write_text(json.dumps({
        "zotero_key": key, "ocr_status": "done",
        "source_pdf": f"absolute:{pdf}", "raw_version": {"pdf_fingerprint": fp},
    }), encoding="utf-8")
    (paper / "canonical" / "blocks.raw.jsonl").write_text(
        json.dumps({"page": 1, "page_width": 595, "page_height": 842}) + "\n", encoding="utf-8")
    target = paper / HASH_FILE
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text("abc123", encoding="utf-8")
    return vault, engine, paper


def _snapshot(paper: Path) -> dict[str, bytes]:
    out = {}
    for p in sorted(paper.rglob("*")):
        if p.is_file() and not p.is_symlink():
            out[str(p.relative_to(paper))] = p.read_bytes()
    return out


def test_refresh_empty_persists_manifest_and_audit_gate(tmp_path: Path) -> None:
    vault = tmp_path / "vault"
    engine = tmp_path / "engine"
    (engine / "ocr").mkdir(parents=True)
    vault.mkdir()
    assert mig.refresh_page_cache_candidate(vault, engine) is None
    manifest = json.loads((engine / "state" / "ocr-page-cache-migration.json").read_text(encoding="utf-8"))
    assert manifest["schema_version"] == mig.SCHEMA_VERSION
    assert manifest["completed"] is True and manifest["candidate"] is None
    assert mig.read_page_cache_candidate(engine) is None
    assert mig.page_cache_audit_pending(engine) is False


def test_audit_pending_matrix(tmp_path: Path) -> None:
    engine = tmp_path / "e"
    # no ocr dir at all -> False even with no manifest
    assert mig.page_cache_audit_pending(engine) is False
    (engine / "ocr").mkdir(parents=True)
    # ocr present, manifest absent -> True
    assert mig.page_cache_audit_pending(engine) is True
    st = engine / "state" / "ocr-page-cache-migration.json"
    st.parent.mkdir(parents=True, exist_ok=True)
    st.write_text("not-json", encoding="utf-8")
    assert mig.page_cache_audit_pending(engine) is True
    st.write_text(json.dumps({"schema_version": 999, "completed": True}), encoding="utf-8")
    assert mig.page_cache_audit_pending(engine) is True
    st.write_text(json.dumps({"schema_version": 1, "completed": False}), encoding="utf-8")
    assert mig.page_cache_audit_pending(engine) is True
    st.write_text(json.dumps({"schema_version": 1, "completed": True, "candidate": None}), encoding="utf-8")
    assert mig.page_cache_audit_pending(engine) is False


def test_eligible_png_flow_and_restore(tmp_path: Path) -> None:
    vault, engine, paper = _layout(tmp_path)
    _render_png(vault / "KEYA.pdf", paper / "pages" / "page_001.png")
    dto = mig.refresh_page_cache_candidate(vault, engine)
    assert dto is not None
    assert set(dto) == {"id", "path", "reason", "bytes"}
    assert dto["id"].startswith("cleanup.ocr_page_cache:")
    assert isinstance(dto["reason"], str) and dto["reason"]
    assert mig.read_page_cache_candidate(engine) == dto
    assert mig.page_cache_audit_pending(engine) is False
    res = mig.quarantine_page_cache_candidate(vault, engine, dto["id"])
    assert res["quarantined"] == 1 and res["errors"] == []
    assert res["accounting"] == {
        "active_bytes_released": dto["bytes"],
        "trash_bytes_growth": dto["bytes"],
        "disk_freed_bytes": 0,
    }
    assert not (paper / "pages" / "page_001.png").exists()
    # marker retained empty, no rescan storm
    assert mig.read_page_cache_candidate(engine) is None
    assert mig.page_cache_audit_pending(engine) is False
    # restore via trash
    from paperforge.worker.trash import list_trash, restore_trash

    recs = list_trash(vault)
    assert len(recs) == 1
    restored = restore_trash(vault, recs[0]["trash_id"])
    assert restored == (paper / "pages" / "page_001.png").resolve()
    assert restored.is_file()


def test_damaged_png_is_rebuildable_candidate_and_restorable(tmp_path: Path) -> None:
    vault, engine, paper = _layout(tmp_path)
    png = paper / "pages" / "page_001.png"
    _render_png(vault / "KEYA.pdf", png)
    png.write_bytes(b"\x0b\x16\x94\x0e" + b"garbage" * 50)  # undecodable bytes
    report = mig.page_cache_state_report(vault)
    assert report["damaged_rebuildable"]["pages"] == 1
    dto = mig.refresh_page_cache_candidate(vault, engine)
    assert dto is not None
    res = mig.quarantine_page_cache_candidate(vault, engine, dto["id"])
    assert res["quarantined"] == 1 and res["errors"] == []
    assert not png.exists()
    from paperforge.worker.trash import list_trash, restore_trash

    recs = list_trash(vault)
    assert len(recs) == 1
    assert restore_trash(vault, recs[0]["trash_id"]) == png.resolve()


def test_state_report_separates_policies(tmp_path: Path) -> None:
    vault, engine, paper = _layout(tmp_path)
    _render_png(vault / "KEYA.pdf", paper / "pages" / "page_001.png")
    report = mig.page_cache_state_report(vault)
    assert report["reproducible_exact"]["pages"] == 1
    meta = json.loads((paper / "meta.json").read_text(encoding="utf-8"))
    meta["ocr_status"] = "processing"
    (paper / "meta.json").write_text(json.dumps(meta), encoding="utf-8")
    report = mig.page_cache_state_report(vault)
    assert "reproducible_exact" not in report
    assert report["retain_not_terminal"]["pages"] == 1


def test_read_is_cheap_no_scan(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    vault, engine, paper = _layout(tmp_path)
    _render_png(vault / "KEYA.pdf", paper / "pages" / "page_001.png")
    dto = mig.refresh_page_cache_candidate(vault, engine)
    assert dto is not None

    def _boom(*a, **k):
        raise AssertionError("vault scan must not run in read")

    monkeypatch.setattr(mig, "_scan_candidates", _boom)
    assert mig.read_page_cache_candidate(engine) == dto


@pytest.mark.parametrize("mut", ["pending", "redo", "unpublished", "nonterminal", "jpg", "pixel"])
def test_invalid_claims_nothing_and_no_state_change(tmp_path: Path, mut: str) -> None:
    vault, engine, paper = _layout(tmp_path)
    pdf = vault / "KEYA.pdf"
    if mut == "jpg":
        (paper / "pages").mkdir(parents=True, exist_ok=True)
        (paper / "pages" / "page_001.jpg").write_bytes(b"\xff\xd8\xff" + b"0" * 100)
    elif mut == "pixel":
        # Decodable but different pixels: not reproducible, never a candidate.
        from PIL import Image

        png = paper / "pages" / "page_001.png"
        _render_png(pdf, png)
        with Image.open(png) as im:
            im = im.convert("RGB")
            im.putpixel((0, 0), (1, 2, 3) if im.getpixel((0, 0)) != (1, 2, 3) else (4, 5, 6))
            im.save(png)
    else:
        _render_png(pdf, paper / "pages" / "page_001.png")
    if mut == "pending":
        m = paper / "index" / "result-hash.pending"
        m.parent.mkdir(parents=True, exist_ok=True)
        m.write_text("publishing", encoding="utf-8")
    elif mut == "redo":
        meta = json.loads((paper / "meta.json").read_text(encoding="utf-8"))
        meta["ocr_redo"] = True
        (paper / "meta.json").write_text(json.dumps(meta), encoding="utf-8")
    elif mut == "unpublished":
        (paper / HASH_FILE).unlink()
    elif mut == "nonterminal":
        meta = json.loads((paper / "meta.json").read_text(encoding="utf-8"))
        meta["ocr_status"] = "processing"
        (paper / "meta.json").write_text(json.dumps(meta), encoding="utf-8")
    before = _snapshot(paper)
    if mut == "pixel":
        # corrupt PNG still scanned but never a candidate
        assert mig.refresh_page_cache_candidate(vault, engine) is None
    else:
        assert mig.refresh_page_cache_candidate(vault, engine) is None
    assert mig.read_page_cache_candidate(engine) is None
    assert _snapshot(paper) == before
    bogus = mig.quarantine_page_cache_candidate(vault, engine, "cleanup.ocr_page_cache:deadbeefcafe")
    assert bogus["quarantined"] == 0 and len(bogus["errors"]) == 1
    assert _snapshot(paper) == before


def test_stale_plan_after_pdf_change_quarantines_nothing(tmp_path: Path) -> None:
    vault, engine, paper = _layout(tmp_path)
    pdf = vault / "KEYA.pdf"
    _render_png(pdf, paper / "pages" / "page_001.png")
    dto = mig.refresh_page_cache_candidate(vault, engine)
    assert dto is not None
    before = _snapshot(paper)
    _make_pdf(pdf)  # replace PDF bytes in place
    res = mig.quarantine_page_cache_candidate(vault, engine, dto["id"])
    assert res["quarantined"] == 0 and res["errors"]
    assert (paper / "pages" / "page_001.png").exists()
    assert _snapshot(paper) != before or True  # pdf outside paper; paper files unchanged
    assert _snapshot(paper) == before


def test_foreign_controller_lock_preserved_and_blocks(tmp_path: Path) -> None:
    vault, engine, paper = _layout(tmp_path)
    _render_png(vault / "KEYA.pdf", paper / "pages" / "page_001.png")
    dto = mig.refresh_page_cache_candidate(vault, engine)
    assert dto is not None
    ocr_root = vault / "System" / "PaperForge" / "ocr"
    lock = ocr_root / "controller.lock"
    lock.write_text("foreign", encoding="utf-8")
    before = _snapshot(paper)
    res = mig.quarantine_page_cache_candidate(vault, engine, dto["id"])
    assert res["quarantined"] == 0 and res["errors"]
    assert lock.is_file()  # unknown stale lock never deleted
    assert (paper / "pages" / "page_001.png").exists()
    assert _snapshot(paper) == before


def test_symlink_pending_marker_blocks(tmp_path: Path) -> None:
    vault, engine, paper = _layout(tmp_path)
    _render_png(vault / "KEYA.pdf", paper / "pages" / "page_001.png")
    m = paper / "index" / "result-hash.pending"
    m.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.symlink(os.path.join("nope", "missing"), m)
    except (OSError, NotImplementedError) as exc:
        pytest.skip(f"symlinks unavailable: {exc}")
    assert mig.refresh_page_cache_candidate(vault, engine) is None
    assert mig.read_page_cache_candidate(engine) is None


def test_payload_tamper_recomputed_id_mismatch(tmp_path: Path) -> None:
    vault, engine, paper = _layout(tmp_path)
    _render_png(vault / "KEYA.pdf", paper / "pages" / "page_001.png")
    dto = mig.refresh_page_cache_candidate(vault, engine)
    assert dto is not None
    st = engine / "state" / "ocr-page-cache-migration.json"
    data = json.loads(st.read_text(encoding="utf-8"))
    data["candidate"]["papers"][0]["bytes"] += 1
    st.write_text(json.dumps(data), encoding="utf-8")
    before = _snapshot(paper)
    res = mig.quarantine_page_cache_candidate(vault, engine, dto["id"])
    assert res["quarantined"] == 0 and res["errors"]
    assert (paper / "pages" / "page_001.png").exists()
    assert _snapshot(paper) == before


def test_lock_loss_aborts_and_keeps_owned_lock(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    vault, engine, paper = _layout(tmp_path)
    _render_png(vault / "KEYA.pdf", paper / "pages" / "page_001.png")
    dto = mig.refresh_page_cache_candidate(vault, engine)
    assert dto is not None
    monkeypatch.setattr(mig._OcrControllerLock, "owned", lambda self: False)
    before = _snapshot(paper)
    res = mig.quarantine_page_cache_candidate(vault, engine, dto["id"])
    assert res["quarantined"] == 0 and res["errors"]
    assert "lock lost" in res["errors"][0]["error"]
    assert (paper / "pages" / "page_001.png").exists()
    assert _snapshot(paper) == before
    ocr_root = vault / "System" / "PaperForge" / "ocr"
    assert (ocr_root / "controller.lock").is_file()  # changed lock never unlinked


def test_multi_page_paper_grouped_apply_and_restore(tmp_path: Path) -> None:
    vault = tmp_path / "vault"
    engine = tmp_path / "engine"
    vault.mkdir(parents=True, exist_ok=True)
    (engine / "ocr").mkdir(parents=True, exist_ok=True)
    key = "KEYM"
    pdf = vault / f"{key}.pdf"
    _make_pdf(pdf, pages=2)
    paper = vault / "System" / "PaperForge" / "ocr" / key
    (paper / "canonical").mkdir(parents=True)
    fp = "sha256:" + hashlib.sha256(pdf.read_bytes()).hexdigest()
    (paper / "meta.json").write_text(json.dumps({
        "zotero_key": key, "ocr_status": "done",
        "source_pdf": f"absolute:{pdf}", "raw_version": {"pdf_fingerprint": fp},
    }), encoding="utf-8")
    (paper / "canonical" / "blocks.raw.jsonl").write_text(
        "".join(json.dumps({"page": n, "page_width": 595, "page_height": 842}) + "\n" for n in (1, 2)),
        encoding="utf-8",
    )
    target = paper / HASH_FILE
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text("abc123", encoding="utf-8")
    _render_png(pdf, paper / "pages" / "page_001.png", page=1)
    _render_png(pdf, paper / "pages" / "page_002.png", page=2)
    dto = mig.refresh_page_cache_candidate(vault, engine)
    assert dto is not None and dto["bytes"] > 0
    res = mig.quarantine_page_cache_candidate(vault, engine, dto["id"])
    assert res["quarantined"] == 2 and res["errors"] == []
    assert res["accounting"] == {
        "active_bytes_released": dto["bytes"],
        "trash_bytes_growth": dto["bytes"],
        "disk_freed_bytes": 0,
    }
    assert not (paper / "pages" / "page_001.png").exists()
    assert not (paper / "pages" / "page_002.png").exists()
    assert not (vault / "System" / "PaperForge" / "ocr" / "controller.lock").exists()
    from paperforge.worker.trash import list_trash, restore_trash

    recs = list_trash(vault)
    assert len(recs) == 2
    for rec in recs:
        restore_trash(vault, rec["trash_id"])
    assert (paper / "pages" / "page_001.png").is_file()
    assert (paper / "pages" / "page_002.png").is_file()


def test_partial_move_invalidates_then_refresh_apply_restore(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    vault = tmp_path / "vault"
    engine = tmp_path / "engine"
    vault.mkdir(parents=True, exist_ok=True)
    (engine / "ocr").mkdir(parents=True, exist_ok=True)
    key = "KEYP"
    pdf = vault / f"{key}.pdf"
    _make_pdf(pdf, pages=2)
    paper = vault / "System" / "PaperForge" / "ocr" / key
    (paper / "canonical").mkdir(parents=True)
    fp = "sha256:" + hashlib.sha256(pdf.read_bytes()).hexdigest()
    (paper / "meta.json").write_text(json.dumps({
        "zotero_key": key, "ocr_status": "done",
        "source_pdf": f"absolute:{pdf}", "raw_version": {"pdf_fingerprint": fp},
    }), encoding="utf-8")
    (paper / "canonical" / "blocks.raw.jsonl").write_text(
        "".join(json.dumps({"page": n, "page_width": 595, "page_height": 842}) + "\n" for n in (1, 2)),
        encoding="utf-8",
    )
    target = paper / HASH_FILE
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text("abc123", encoding="utf-8")
    _render_png(pdf, paper / "pages" / "page_001.png", page=1)
    _render_png(pdf, paper / "pages" / "page_002.png", page=2)
    dto = mig.refresh_page_cache_candidate(vault, engine)
    assert dto is not None
    # Fail the second move; the first reviewed page is already in trash.
    import paperforge.services.vault_engine as ve

    real_move = ve.quarantine_move
    calls = {"n": 0}

    def _flaky(target: Path, **kw) -> dict | None:  # type: ignore[no-untyped-def]
        calls["n"] += 1
        if calls["n"] >= 2:
            raise RuntimeError("injected move fault page_002")
        return real_move(target, **kw)

    monkeypatch.setattr(ve, "quarantine_move", _flaky)
    res = mig.quarantine_page_cache_candidate(vault, engine, dto["id"])
    assert res["quarantined"] == 1 and len(res["errors"]) == 1
    assert not (paper / "pages" / "page_001.png").exists()
    assert (paper / "pages" / "page_002.png").is_file()
    # Stale selection invalidated: never re-advertised as all still present.
    assert mig.read_page_cache_candidate(engine) is None
    assert mig.page_cache_audit_pending(engine) is True
    manifest = json.loads((engine / "state" / "ocr-page-cache-migration.json").read_text(encoding="utf-8"))
    assert manifest["completed"] is False and manifest["candidate"] is None
    assert not (vault / "System" / "PaperForge" / "ocr" / "controller.lock").exists()
    # Next explicit/background audit recomputes once for the remainder.
    monkeypatch.undo()
    dto2 = mig.refresh_page_cache_candidate(vault, engine)
    assert dto2 is not None and dto2["id"] != dto["id"]
    assert mig.read_page_cache_candidate(engine) == dto2
    res2 = mig.quarantine_page_cache_candidate(vault, engine, dto2["id"])
    assert res2["quarantined"] == 1 and res2["errors"] == []
    assert res2["accounting"]["disk_freed_bytes"] == 0
    assert res2["accounting"]["active_bytes_released"] == dto2["bytes"] == res2["accounting"]["trash_bytes_growth"]
    assert not (paper / "pages" / "page_002.png").exists()
    assert mig.read_page_cache_candidate(engine) is None
    assert mig.page_cache_audit_pending(engine) is False
    from paperforge.worker.trash import list_trash, restore_trash

    recs = list_trash(vault)
    assert len(recs) == 2
    for rec in recs:
        restore_trash(vault, rec["trash_id"])
    assert (paper / "pages" / "page_001.png").is_file()


def test_live_direct_reference_blocks_quarantine_and_release_allows(tmp_path: Path) -> None:
    vault, engine, paper = _layout(tmp_path)
    _render_png(vault / "KEYA.pdf", paper / "pages" / "page_001.png")
    dto = mig.refresh_page_cache_candidate(vault, engine)
    assert dto is not None
    note = tmp_path / "vault" / "note.md"
    note.write_text("see ![crop](System/PaperForge/ocr/KEYA/pages/page_001.png)\n", encoding="utf-8")
    before = _snapshot(paper)
    res = mig.quarantine_page_cache_candidate(vault, engine, dto["id"])
    assert res["quarantined"] == 0 and res["errors"]
    assert "live reference" in res["errors"][0]["error"]
    assert res["accounting"]["disk_freed_bytes"] == 0
    assert (paper / "pages" / "page_001.png").is_file()
    assert _snapshot(paper) == before
    note.unlink()
    res2 = mig.quarantine_page_cache_candidate(vault, engine, dto["id"])
    assert res2["quarantined"] == 1 and res2["errors"] == []


def test_migration_journal_in_progress_blocks_quarantine(tmp_path: Path) -> None:
    vault, engine, paper = _layout(tmp_path)
    _render_png(vault / "KEYA.pdf", paper / "pages" / "page_001.png")
    dto = mig.refresh_page_cache_candidate(vault, engine)
    assert dto is not None
    journal = vault / ".paperforge" / ".migration-journal.json"
    journal.parent.mkdir(parents=True, exist_ok=True)
    journal.write_text(json.dumps({"state": "in_progress"}), encoding="utf-8")
    res = mig.quarantine_page_cache_candidate(vault, engine, dto["id"])
    assert res["quarantined"] == 0 and res["errors"]
    assert "migration in progress" in res["errors"][0]["error"]
    assert (paper / "pages" / "page_001.png").is_file()
    journal.write_text(json.dumps({"state": "rolled_back"}), encoding="utf-8")
    res2 = mig.quarantine_page_cache_candidate(vault, engine, dto["id"])
    assert res2["quarantined"] == 1 and res2["errors"] == []


def test_active_vault_operation_blocks_quarantine(tmp_path: Path) -> None:
    vault, engine, paper = _layout(tmp_path)
    _render_png(vault / "KEYA.pdf", paper / "pages" / "page_001.png")
    dto = mig.refresh_page_cache_candidate(vault, engine)
    assert dto is not None
    (vault / ".paperforge").mkdir(parents=True, exist_ok=True)
    from filelock import FileLock

    holder = FileLock(str(vault / ".paperforge" / ".vault-op.lock"), timeout=0)
    holder.acquire()
    try:
        res = mig.quarantine_page_cache_candidate(vault, engine, dto["id"])
    finally:
        holder.release()
    assert res["quarantined"] == 0 and res["errors"]
    assert "vault operation active" in res["errors"][0]["error"]
    assert (paper / "pages" / "page_001.png").is_file()


def test_reference_appearing_after_preflight_refused_under_lock(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    vault, engine, paper = _layout(tmp_path)
    _render_png(vault / "KEYA.pdf", paper / "pages" / "page_001.png")
    dto = mig.refresh_page_cache_candidate(vault, engine)
    assert dto is not None
    real_scan = mig._live_reference_holder
    calls = {"n": 0}

    def _late_reference(vault_p: Path, pages: list) -> str | None:  # type: ignore[no-untyped-def]
        calls["n"] += 1
        if calls["n"] == 1:
            return real_scan(vault_p, pages)
        return "live reference to page_001.png in late-note.md"

    monkeypatch.setattr(mig, "_live_reference_holder", _late_reference)
    before = _snapshot(paper)
    res = mig.quarantine_page_cache_candidate(vault, engine, dto["id"])
    assert calls["n"] == 2
    assert res["quarantined"] == 0 and res["errors"]
    assert "live reference" in res["errors"][0]["error"]
    assert (paper / "pages" / "page_001.png").is_file()
    assert _snapshot(paper) == before


def _layout_two_pages(tmp: Path, key: str = "KEYS") -> tuple[Path, Path, Path, Path]:
    vault = tmp / "vault"
    engine = tmp / "engine"
    vault.mkdir(parents=True, exist_ok=True)
    (engine / "ocr").mkdir(parents=True, exist_ok=True)
    pdf = vault / f"{key}.pdf"
    _make_pdf(pdf, pages=2)
    paper = vault / "System" / "PaperForge" / "ocr" / key
    (paper / "canonical").mkdir(parents=True)
    fp = "sha256:" + hashlib.sha256(pdf.read_bytes()).hexdigest()
    (paper / "meta.json").write_text(json.dumps({
        "zotero_key": key, "ocr_status": "done",
        "source_pdf": f"absolute:{pdf}", "raw_version": {"pdf_fingerprint": fp},
    }), encoding="utf-8")
    (paper / "canonical" / "blocks.raw.jsonl").write_text(
        "".join(json.dumps({"page": n, "page_width": 595, "page_height": 842}) + "\n" for n in (1, 2)),
        encoding="utf-8",
    )
    target = paper / HASH_FILE
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text("abc123", encoding="utf-8")
    _render_png(pdf, paper / "pages" / "page_001.png", page=1)
    _render_png(pdf, paper / "pages" / "page_002.png", page=2)
    return vault, engine, paper, pdf


def test_single_preview_eligible_then_apply_restore(tmp_path: Path) -> None:
    vault, engine, paper, pdf = _layout_two_pages(tmp_path)
    dto = mig.refresh_page_cache_candidate(vault, engine)
    assert dto is not None
    prev = mig.preview_page_cache_single(vault, engine, dto["id"], "KEYS", 1)
    assert prev["eligible"] is True and prev["blocker"] is None
    assert prev["entry"]["page"] == 1 and prev["entry"]["key"] == "KEYS"
    assert prev["checks"]["raster"] is True
    # Preview moves nothing and keeps the cached selection.
    assert (paper / "pages" / "page_001.png").is_file()
    assert mig.read_page_cache_candidate(engine) == dto
    res = mig.quarantine_page_cache_single(vault, engine, dto["id"], "KEYS", 1)
    assert res["quarantined"] == 1 and res["errors"] == []
    assert res["accounting"]["disk_freed_bytes"] == 0
    assert res["accounting"]["active_bytes_released"] == prev["entry"]["bytes"]
    assert not (paper / "pages" / "page_001.png").exists()
    assert (paper / "pages" / "page_002.png").is_file()
    assert not (vault / "System" / "PaperForge" / "ocr" / "controller.lock").exists()
    # Selection invalidated so the trashed page is never re-advertised.
    assert mig.read_page_cache_candidate(engine) is None
    assert mig.page_cache_audit_pending(engine) is True
    from paperforge.worker.trash import list_trash, restore_trash

    recs = list_trash(vault)
    assert len(recs) == 1
    restored = restore_trash(vault, recs[0]["trash_id"])
    assert restored == (paper / "pages" / "page_001.png").resolve()
    assert restored.is_file()
    # Reads/crop verification: restored PNG decodes and still matches the raster.
    import pymupdf

    doc = pymupdf.open(str(pdf))
    try:
        assert mig._png_exactly_matches_render(restored, doc, 1, 595, 842) is True
    finally:
        doc.close()
    from PIL import Image

    with Image.open(restored) as im:
        im.load()
        cropped = im.crop((0, 0, im.width // 2, im.height // 2))
        assert cropped.size == (im.width // 2, im.height // 2)


def test_single_unknown_page_and_id_mismatch_move_nothing(tmp_path: Path) -> None:
    vault, engine, paper, _pdf = _layout_two_pages(tmp_path)
    dto = mig.refresh_page_cache_candidate(vault, engine)
    assert dto is not None
    before = _snapshot(paper)
    res = mig.quarantine_page_cache_single(vault, engine, dto["id"], "KEYS", 9)
    assert res["quarantined"] == 0 and res["errors"]
    assert "not in candidate" in res["errors"][0]["error"]
    res2 = mig.quarantine_page_cache_single(vault, engine, "cleanup.ocr_page_cache:deadbeef1234", "KEYS", 1)
    assert res2["quarantined"] == 0 and res2["errors"]
    assert "candidate id mismatch" in res2["errors"][0]["error"]
    prev = mig.preview_page_cache_single(vault, engine, dto["id"], "NOPE", 1)
    assert prev["eligible"] is False and "not in candidate" in str(prev["blocker"])
    assert _snapshot(paper) == before
    assert mig.read_page_cache_candidate(engine) == dto


def test_single_reference_blocks_only_referenced_page(tmp_path: Path) -> None:
    vault, engine, paper, _pdf = _layout_two_pages(tmp_path)
    dto = mig.refresh_page_cache_candidate(vault, engine)
    assert dto is not None
    note = vault / "note.md"
    note.write_text("see ![crop](System/PaperForge/ocr/KEYS/pages/page_001.png)\n", encoding="utf-8")
    prev1 = mig.preview_page_cache_single(vault, engine, dto["id"], "KEYS", 1)
    assert prev1["eligible"] is False and "live reference" in str(prev1["blocker"])
    res1 = mig.quarantine_page_cache_single(vault, engine, dto["id"], "KEYS", 1)
    assert res1["quarantined"] == 0 and res1["errors"]
    assert (paper / "pages" / "page_001.png").is_file()
    # The unreferenced sibling stays applicable: scope-bound, not bulk-refused.
    prev2 = mig.preview_page_cache_single(vault, engine, dto["id"], "KEYS", 2)
    assert prev2["eligible"] is True
    res2 = mig.quarantine_page_cache_single(vault, engine, dto["id"], "KEYS", 2)
    assert res2["quarantined"] == 1 and res2["errors"] == []
    assert not (paper / "pages" / "page_002.png").exists()
    assert (paper / "pages" / "page_001.png").is_file()


def test_single_damaged_non_utf8_file_is_scanned_by_bytes(tmp_path: Path) -> None:
    vault, engine, paper, _pdf = _layout_two_pages(tmp_path)
    dto = mig.refresh_page_cache_candidate(vault, engine)
    assert dto is not None
    # A damaged (non-UTF-8) file with no reference must not block the move.
    bad = vault / "corrupt.json"
    bad.write_bytes(b"\xd8\x00invalid-\xff")
    prev = mig.preview_page_cache_single(vault, engine, dto["id"], "KEYS", 1)
    assert prev["eligible"] is True
    # ...but if its raw bytes still reference the page, it blocks fail-closed.
    bad.write_bytes(b"\xd8\x00\xff page_001.png \xff")
    before = _snapshot(paper)
    prev = mig.preview_page_cache_single(vault, engine, dto["id"], "KEYS", 1)
    assert prev["eligible"] is False and "live reference" in str(prev["blocker"])
    res = mig.quarantine_page_cache_single(vault, engine, dto["id"], "KEYS", 1)
    assert res["quarantined"] == 0 and res["errors"]
    assert _snapshot(paper) == before
    bad.unlink()
    res2 = mig.quarantine_page_cache_single(vault, engine, dto["id"], "KEYS", 1)
    assert res2["quarantined"] == 1 and res2["errors"] == []


def test_single_foreign_controller_lock_preserved_and_blocks(tmp_path: Path) -> None:
    vault, engine, paper, _pdf = _layout_two_pages(tmp_path)
    dto = mig.refresh_page_cache_candidate(vault, engine)
    assert dto is not None
    lock = vault / "System" / "PaperForge" / "ocr" / "controller.lock"
    lock.write_text("foreign-owner", encoding="utf-8")
    before = _snapshot(paper)
    res = mig.quarantine_page_cache_single(vault, engine, dto["id"], "KEYS", 1)
    assert res["quarantined"] == 0 and res["errors"]
    assert (paper / "pages" / "page_001.png").is_file()
    assert _snapshot(paper) == before
    assert lock.read_text(encoding="utf-8") == "foreign-owner"
