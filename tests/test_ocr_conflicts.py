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


def test_list_ocr_conflicts_uses_catalog_fast_path_and_heals_stale_rows(tmp_path: Path, monkeypatch) -> None:
    import sqlite3
    from paperforge.memory.db import get_connection, get_memory_db_path
    from paperforge.memory.schema import ensure_schema
    from paperforge.services import ocr_conflicts

    vault, _ = _seed_conflict_vault(tmp_path)
    # Seed a third paper that has no conflict in formal-library.json / meta.json
    env_path = vault / ".paperforge" / "indexes" / "formal-library.json"
    env_data = json.loads(env_path.read_text(encoding="utf-8"))
    env_data["items"].append(
        {
            "zotero_key": "CLEAN999",
            "title": "Clean Paper",
            "pdf_path": "storage:CUR11111/article.pdf",
            "has_pdf": True,
            "pdf_selection_conflict": False,
        }
    )
    env_path.write_text(json.dumps(env_data), encoding="utf-8")

    # Resolve DRIFT1 on disk so live source_issue is "" while ocr_catalog still says source_conflict
    ocr_conflicts.resolve_ocr_conflict(vault, "DRIFT1", "accept_existing")
    # Also resolve MISMATCH1 via re_ocr (deletes meta.json) before DB has stale row
    ocr_conflicts.resolve_ocr_conflict(vault, "MISMATCH1", "re_ocr")

    db_path = get_memory_db_path(vault)
    conn = get_connection(db_path)
    ensure_schema(conn)
    for k, st in (("DRIFT1", "done"), ("MISMATCH1", "done"), ("CLEAN999", "done")):
        conn.execute(
            "INSERT OR REPLACE INTO papers (zotero_key, title, has_pdf, pdf_path, ocr_status) VALUES (?, ?, 1, 'storage:CUR11111/article.pdf', ?)",
            (k, k, st),
        )
    conn.execute(
        "INSERT OR REPLACE INTO ocr_catalog (zotero_key, ocr_status, plan_facts_json, updated_at) VALUES ('DRIFT1', 'done', '{\"source_issue\":\"source_conflict\"}', '2026-01-01T00:00:00Z')"
    )
    conn.execute(
        "INSERT OR REPLACE INTO ocr_catalog (zotero_key, ocr_status, plan_facts_json, updated_at) VALUES ('MISMATCH1', 'done', '{\"source_issue\":\"source_conflict\"}', '2026-01-01T00:00:00Z')"
    )
    conn.execute(
        "INSERT OR REPLACE INTO ocr_catalog (zotero_key, ocr_status, plan_facts_json, updated_at) VALUES ('CLEAN999', 'done', '{\"source_issue\":\"\"}', '2026-01-01T00:00:00Z')"
    )
    conn.commit()
    conn.close()

    inspected_batches: list[list[str]] = []
    real_source_issues = ocr_conflicts.source_issues

    def _spy_source_issues(v: Path, target_keys: list[str] | None = None):
        inspected_batches.append(list(target_keys or []))
        return real_source_issues(v, target_keys)

    monkeypatch.setattr(ocr_conflicts, "source_issues", _spy_source_issues)

    report = ocr_conflicts.list_ocr_conflicts(vault)
    assert report["total"] == 0
    assert report["conflicts"] == []
    assert sorted(report["stale_reconciled"]) == ["DRIFT1", "MISMATCH1"]
    # CLEAN999 must NOT be scanned when ocr_catalog is populated
    assert inspected_batches == [["DRIFT1", "MISMATCH1"]]

    check_conn = sqlite3.connect(db_path)
    drift_cat = check_conn.execute("SELECT plan_facts_json FROM ocr_catalog WHERE zotero_key='DRIFT1'").fetchone()[0]
    mismatch_cat = check_conn.execute("SELECT plan_facts_json FROM ocr_catalog WHERE zotero_key='MISMATCH1'").fetchone()[0]
    drift_paper = check_conn.execute("SELECT ocr_status FROM papers WHERE zotero_key='DRIFT1'").fetchone()[0]
    mismatch_paper = check_conn.execute("SELECT ocr_status FROM papers WHERE zotero_key='MISMATCH1'").fetchone()[0]
    check_conn.close()
    assert "source_conflict" not in (drift_cat or "")
    assert "source_conflict" not in (mismatch_cat or "")
    assert drift_paper == "done"
    assert mismatch_paper == "pending"

    # Second call sees 0 catalog conflicts and skips source_issues entirely
    inspected_batches.clear()
    report2 = ocr_conflicts.list_ocr_conflicts(vault)
    assert report2 == {"total": 0, "conflicts": [], "stale_reconciled": []}
    assert inspected_batches == []
