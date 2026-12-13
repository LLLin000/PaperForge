from __future__ import annotations


def _seed_pdf_and_index(vault, system_dir: str, key: str) -> None:
    """Write a 1-page source.pdf + canonical index entry so source_issue
    verifies (regenerating blocks with the PDF attached, as in real vaults)."""
    import json as _json
    from pathlib import Path as _P

    import pymupdf

    pdf = vault / "source.pdf"
    with pymupdf.open() as doc:
        for _ in range(2):
            page = doc.new_page(width=612, height=792)
            page.draw_rect(pymupdf.Rect(100, 100, 300, 300), color=(0, 0, 0), width=2)
        doc.save(str(pdf))
    # .paperforge layout: pf dir is vault/.paperforge itself; System layout:
    # pf dir is vault/System/PaperForge.
    _pf = _P(vault) / system_dir if system_dir == ".paperforge" else _P(vault) / system_dir / "PaperForge"
    index_path = _pf / "indexes" / "formal-library.json"
    index_path.parent.mkdir(parents=True, exist_ok=True)
    index_path.write_text(
        _json.dumps({"items": [{"zotero_key": key, "pdf_path": str(pdf)}]}), encoding="utf-8"
    )


def _two_page_entry(body: str, title: str) -> dict:
    """One layoutParsingResults entry with two identical pages (page 1 is
    frontmatter-classified by the arbiter; body renders from page 2)."""
    page = {
        "prunedResult": {
            "width": 1224,
            "height": 1584,
            "parsing_res_list": [
                {"block_id": 1, "block_label": "doc_title", "block_content": title, "block_bbox": [0, 0, 200, 40], "block_order": 0},
                {"block_id": 2, "block_label": "text", "block_content": body, "block_bbox": [0, 80, 200, 160], "block_order": 1},
                {"block_id": 3, "block_label": "image", "block_content": "", "block_bbox": [200, 200, 600, 600], "block_order": 2},
                {"block_id": 4, "block_label": "table", "block_content": "c1|c2", "block_bbox": [100, 700, 900, 1000], "block_order": 3},
            ],
        }
    }
    return {"layoutParsingResults": [page, page]}


def test_classify_legacy_ocr_paper_detects_missing_version_state() -> None:
    from paperforge.worker.ocr_versions import classify_legacy_ocr_state

    result = classify_legacy_ocr_state({
        "zotero_key": "LEGACY001",
        "ocr_status": "done",
    })

    assert result["is_legacy"] is True
    assert "raw_version" not in result["missing_keys"]
    assert "derived_version" not in result["missing_keys"]
    # No version state at all
    assert result["can_backfill"] is True


def test_modern_paper_is_not_classified_legacy() -> None:
    from paperforge.worker.ocr_versions import classify_legacy_ocr_state

    result = classify_legacy_ocr_state({
        "zotero_key": "MODERN001",
        "ocr_status": "done",
        "raw_version": {"ocr_provider": "PaddleOCR"},
        "derived_version": {"renderer_version": "2.0.0"},
    })

    assert result["is_legacy"] is False


def test_detect_version_mismatch_still_classified_modern() -> None:
    """A paper with version state but mismatched values is NOT legacy --
    it's a modern paper needing upgrade/stale update, not backfill."""
    from paperforge.worker.ocr_versions import classify_legacy_ocr_state

    result = classify_legacy_ocr_state({
        "zotero_key": "MISMATCH001",
        "ocr_status": "done",
        "raw_version": {"ocr_provider": "OldProvider", "ocr_model": "old"},
        "derived_version": {"renderer_version": "1.0.0"},
    })

    assert result["is_legacy"] is False
    assert result["has_version_state"] is True


def test_backfill_from_result_rebuilds_derived_artifacts(tmp_path) -> None:
    from paperforge.worker.ocr_versions import classify_legacy_ocr_state

    # A legacy paper dir with result.json but no version state
    vault = tmp_path / "vault"
    vault.mkdir()
    (vault / "paperforge.json").write_text(
        '{"schema_version": 2, "vault_config": {"system_dir": "System", "resources_dir": "Resources"}}',
        encoding="utf-8",
    )
    ocr_dir = vault / "System" / "PaperForge" / "ocr" / "LEGACY001"
    ocr_dir.mkdir(parents=True)
    # Has result.json (old OCR) but no version state
    (ocr_dir / "json").mkdir(parents=True)
    (ocr_dir / "json" / "result.json").write_text(
        '{"pages": [{"page": {"text": "legacy text"}}]}',
        encoding="utf-8",
    )

    state = classify_legacy_ocr_state({"zotero_key": "LEGACY001", "ocr_status": "done"}, ocr_dir=ocr_dir)
    assert state["is_legacy"] is True
    assert state["has_result_json"] is True


def test_backfill_from_result_rebuilds_all_derived_artifacts(tmp_path) -> None:
    from paperforge.worker.ocr_rebuild import backfill_from_result

    vault = tmp_path / "vault"
    vault.mkdir()
    (vault / "paperforge.json").write_text(
        '{"schema_version": 2, "vault_config": {"system_dir": "System", "resources_dir": "Resources"}}',
        encoding="utf-8",
    )
    ocr_dir = vault / "System" / "PaperForge" / "ocr" / "BFL002"
    ocr_dir.mkdir(parents=True)
    _seed_pdf_and_index(vault, "System", "BFL002")
    (ocr_dir / "meta.json").write_text(
        '{"zotero_key":"BFL002","ocr_status":"done","ocr_model":"PaddleOCR","source_pdf":"[[source.pdf]]"}',
        encoding="utf-8",
    )
    (ocr_dir / "json").mkdir(parents=True)
    import json as _json

    _body = "Legacy backfill body text. " * 40
    (ocr_dir / "json" / "result.json").write_text(
        _json.dumps({"pages": [_two_page_entry(_body, "Legacy Backfill Probe")]}),
        encoding="utf-8",
    )

    result = backfill_from_result(vault, "BFL002")

    assert result["backfill_status"] == "done"
    assert result["paper_key"] == "BFL002"
    # Verify derived artifacts exist
    assert (ocr_dir / "index" / "role-index.json").exists()
    assert (ocr_dir / "health" / "ocr_health.json").exists()
    assert (ocr_dir / "render" / "fulltext.md").exists()
    # Verify backfill metadata
    meta = __import__("json").loads((ocr_dir / "meta.json").read_text(encoding="utf-8"))
    assert meta.get("is_backfilled") is True
    assert "backfilled_at" in meta


def test_backfill_from_result_skips_if_no_result_json(tmp_path) -> None:
    from paperforge.worker.ocr_rebuild import backfill_from_result

    vault = tmp_path / "vault"
    vault.mkdir()
    (vault / "paperforge.json").write_text(
        '{"schema_version": 2, "vault_config": {"system_dir": "System", "resources_dir": "Resources"}}',
        encoding="utf-8",
    )
    ocr_dir = vault / "System" / "PaperForge" / "ocr" / "NODATA"
    ocr_dir.mkdir(parents=True)
    (ocr_dir / "meta.json").write_text(
        '{"zotero_key":"NODATA","ocr_status":"done"}',
        encoding="utf-8",
    )

    result = backfill_from_result(vault, "NODATA")

    assert result["backfill_status"] == "skipped_no_result"


def test_backfill_from_result_handles_list_format(tmp_path) -> None:
    """Handle the case where result.json is already a list (current format)."""
    from paperforge.worker.ocr_rebuild import backfill_from_result

    vault = tmp_path / "vault"
    vault.mkdir()
    (vault / "paperforge.json").write_text(
        '{"schema_version": 2, "vault_config": {"system_dir": "System", "resources_dir": "Resources"}}',
        encoding="utf-8",
    )
    ocr_dir = vault / "System" / "PaperForge" / "ocr" / "LIST001"
    ocr_dir.mkdir(parents=True)
    _seed_pdf_and_index(vault, "System", "LIST001")
    (ocr_dir / "meta.json").write_text(
        '{"zotero_key":"LIST001","ocr_status":"done","ocr_model":"PaddleOCR","source_pdf":"[[source.pdf]]"}',
        encoding="utf-8",
    )
    (ocr_dir / "json").mkdir(parents=True)
    import json as _json

    _body = "Legacy list-format body text. " * 40
    (ocr_dir / "json" / "result.json").write_text(
        _json.dumps([_two_page_entry(_body, "Legacy List Probe")]),
        encoding="utf-8",
    )

    result = backfill_from_result(vault, "LIST001")

    assert result["backfill_status"] == "done"


def test_backfill_and_rebuild_preserve_tier0_result_json_bytes(tmp_path) -> None:
    """PF-MIG-012: Tier-0 json/result.json bytes & SHA-256 must stay immutable on backfill/rebuild."""
    import hashlib

    from paperforge.worker.ocr_rebuild import backfill_from_result, run_derived_rebuild_for_keys

    vault = tmp_path / "vault"
    vault.mkdir()
    (vault / "paperforge.json").write_text(
        '{"schema_version": 2, "vault_config": {"system_dir": ".paperforge", "resources_dir": "Resources"}}',
        encoding="utf-8",
    )
    ocr_dir = vault / ".paperforge" / "ocr" / "TIER0K1"
    ocr_dir.mkdir(parents=True)
    _seed_pdf_and_index(vault, ".paperforge", "TIER0K1")
    (ocr_dir / "meta.json").write_text(
        '{"zotero_key":"TIER0K1","ocr_status":"done","ocr_model":"PaddleOCR","source_pdf":"[[source.pdf]]"}',
        encoding="utf-8",
    )
    (ocr_dir / "json").mkdir(parents=True)
    import json as _json

    raw_bytes = (
        _json.dumps(
            {"pages": [_two_page_entry("Immutable raw Tier-0. " * 40, "Tier0 Probe")]},
            indent=2,
        ).encode("utf-8")
        + b"\n\n"
    )
    result_path = ocr_dir / "json" / "result.json"
    result_path.write_bytes(raw_bytes)
    before_sha = hashlib.sha256(result_path.read_bytes()).hexdigest()

    res = backfill_from_result(vault, "TIER0K1")
    assert res["backfill_status"] == "done"
    assert hashlib.sha256(result_path.read_bytes()).hexdigest() == before_sha

    reb = run_derived_rebuild_for_keys(vault, ["TIER0K1"])
    assert reb["rebuild_count"] == 1
    assert hashlib.sha256(result_path.read_bytes()).hexdigest() == before_sha
