from __future__ import annotations

import json
from pathlib import Path

from tests.test_pdf_selector import _write_pdf


def _seed_conflict_vault(tmp_path: Path) -> tuple[Path, Path]:
    vault = tmp_path / "vault"
    zdir = tmp_path / "Zotero"
    pf = vault / ".paperforge"
    (pf / "indexes").mkdir(parents=True, exist_ok=True)
    (vault / "paperforge.json").write_text(
        json.dumps(
            {
                "schema_version": 2,
                "vault_config": {"system_dir": ".paperforge", "zotero_data_dir": str(zdir)},
                "zotero_data_dir": str(zdir),
            }
        ),
        encoding="utf-8",
    )

    _write_pdf(zdir / "storage" / "CUR11111" / "article.pdf", ["Page 1", "Page 2"])
    _write_pdf(zdir / "storage" / "NEW22222" / "main.pdf", ["Main 1", "Main 2", "Main 3"])

    items = [
        {
            "zotero_key": "DRIFT1",
            "title": "Fingerprint Drift Paper",
            "pdf_path": "storage:CUR11111/article.pdf",
            "has_pdf": True,
            "pdf_selection_conflict": False,
        },
        {
            "zotero_key": "MISMATCH1",
            "title": "Content Mismatch Paper",
            "pdf_path": "storage:NEW22222/main.pdf",
            "has_pdf": True,
            "pdf_selection_conflict": False,
        },
    ]
    (pf / "indexes" / "formal-library.json").write_text(
        json.dumps({"schema_version": 1, "paper_count": 2, "items": items}),
        encoding="utf-8",
    )

    d1 = pf / "ocr" / "DRIFT1"
    d1.mkdir(parents=True, exist_ok=True)
    (d1 / "meta.json").write_text(
        json.dumps(
            {
                "zotero_key": "DRIFT1",
                "ocr_status": "done",
                "source_pdf": "storage:OLD11111/article.pdf",
                "page_count": 2,
                "submission_pdf_fingerprint": "sha256:" + ("0" * 64),
            }
        ),
        encoding="utf-8",
    )

    d2 = pf / "ocr" / "MISMATCH1"
    d2.mkdir(parents=True, exist_ok=True)
    (d2 / "meta.json").write_text(
        json.dumps(
            {
                "zotero_key": "MISMATCH1",
                "ocr_status": "done",
                "source_pdf": "storage:SUPP0000/Supplemental_Online_Content.pdf",
                "page_count": 1,
            }
        ),
        encoding="utf-8",
    )
    return vault, zdir


def test_list_and_resolve_ocr_conflicts(tmp_path: Path) -> None:
    from paperforge.services.ocr_conflicts import list_ocr_conflicts, resolve_ocr_conflict
    from paperforge.worker.ocr_source import source_issue

    vault, _ = _seed_conflict_vault(tmp_path)
    report = list_ocr_conflicts(vault)
    assert report["total"] == 2
    by_key = {c["zotero_key"]: c for c in report["conflicts"]}
    assert by_key["DRIFT1"]["conflict_kind"] == "fingerprint_drift"
    assert by_key["DRIFT1"]["recommended_action"] == "accept_existing"
    assert by_key["MISMATCH1"]["conflict_kind"] == "content_mismatch"
    assert by_key["MISMATCH1"]["recommended_action"] == "re_ocr"

    res1 = resolve_ocr_conflict(vault, "DRIFT1", "accept_existing")
    assert res1["resolved"] is True
    assert source_issue(vault, "DRIFT1") == ""

    res2 = resolve_ocr_conflict(vault, "MISMATCH1", "re_ocr")
    assert res2["resolved"] is True
    assert not (vault / ".paperforge" / "ocr" / "MISMATCH1").exists()
    assert list((vault / ".paperforge" / "trash").glob("conflict_reocr_*_MISMATCH1"))

    # Verify ocr_catalog row cleared source_conflict immediately when paperforge.db exists
    import sqlite3
    from paperforge.memory.db import get_connection, get_memory_db_path
    from paperforge.memory.schema import ensure_schema

    db_path = get_memory_db_path(vault)
    conn = get_connection(db_path)
    ensure_schema(conn)
    conn.execute("INSERT OR REPLACE INTO papers (zotero_key, title, has_pdf, pdf_path, ocr_status) VALUES ('DRIFT1', 'D', 1, 'storage:CUR11111/article.pdf', 'done')")
    conn.execute("INSERT OR REPLACE INTO papers (zotero_key, title, has_pdf, pdf_path, ocr_status) VALUES ('MISMATCH1', 'M', 1, 'storage:NEW22222/main.pdf', 'done')")
    conn.execute("INSERT OR REPLACE INTO ocr_catalog (zotero_key, ocr_status, plan_facts_json, updated_at) VALUES ('DRIFT1', 'done', '{\"source_issue\":\"source_conflict\"}', '2026-01-01T00:00:00Z')")
    conn.execute("INSERT OR REPLACE INTO ocr_catalog (zotero_key, ocr_status, plan_facts_json, updated_at) VALUES ('MISMATCH1', 'done', '{\"source_issue\":\"source_conflict\"}', '2026-01-01T00:00:00Z')")
    conn.commit()
    conn.close()

    resolve_ocr_conflict(vault, "MISMATCH1", "re_ocr")
    check_conn = sqlite3.connect(db_path)
    cat_row = check_conn.execute("SELECT ocr_status, plan_facts_json FROM ocr_catalog WHERE zotero_key='MISMATCH1'").fetchone()
    paper_row = check_conn.execute("SELECT ocr_status FROM papers WHERE zotero_key='MISMATCH1'").fetchone()
    check_conn.close()
    assert paper_row[0] == "pending"
    assert "source_conflict" not in (cat_row[1] or "")
