"""Tests for the W0 read-only SQLite storage census (disposable DBs only)."""

import importlib.util
import json
import shutil
import sqlite3
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("storage_census_sqlite", ROOT / "scripts/dev/storage_census_sqlite.py")
assert SPEC and SPEC.loader
CENSUS = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(CENSUS)

TEXT_1 = "Introduction body text with unicode: 骨科 methods."
TEXT_0 = "References noise that must not count as indexable."
META_1 = '["Intro"]'


def _make_db(path: Path) -> None:
    conn = sqlite3.connect(path)
    try:
        conn.execute("CREATE TABLE papers (zotero_key TEXT PRIMARY KEY, title TEXT NOT NULL, abstract TEXT)")
        conn.execute(
            "CREATE TABLE body_units (unit_id TEXT PRIMARY KEY, paper_id TEXT NOT NULL,"
            " section_path TEXT NOT NULL DEFAULT '', section_path_json TEXT NOT NULL DEFAULT '[]',"
            " unit_text TEXT NOT NULL, token_estimate INTEGER NOT NULL DEFAULT 0,"
            " indexable INTEGER NOT NULL, veto_reason TEXT NOT NULL DEFAULT '',"
            " page_span_json TEXT NOT NULL DEFAULT '[]', block_span_json TEXT NOT NULL DEFAULT '[]',"
            " quality_hints_json TEXT NOT NULL DEFAULT '[]')"
        )
        conn.execute(
            "CREATE TABLE object_units (unit_id TEXT PRIMARY KEY, paper_id TEXT NOT NULL,"
            " caption_text TEXT NOT NULL DEFAULT '', indexable INTEGER NOT NULL DEFAULT 1,"
            " veto_reason TEXT NOT NULL DEFAULT '')"
        )
        conn.execute("INSERT INTO papers VALUES ('K1', 'T1', 'A1'), ('K2', 'T2', 'A2')")
        conn.execute(
            "INSERT INTO body_units (unit_id, paper_id, section_path_json, unit_text,"
            " token_estimate, indexable, veto_reason, page_span_json) VALUES"
            " ('u1', 'K1', ?, ?, 10, 1, '', '[1]'),"
            " ('u2', 'K1', '[]', 'Short.', 2, 1, '', '[]'),"
            " ('u3', 'K2', '[]', ?, 8, 0, 'references', '[]')",
            (META_1, TEXT_1, TEXT_0),
        )
        conn.execute("INSERT INTO object_units VALUES ('o1', 'K1', 'cap', 1, '')")
        conn.execute(
            "CREATE VIRTUAL TABLE body_units_fts USING fts5(unit_id, paper_id,"
            " section_path, unit_text, content='body_units', content_rowid='rowid')"
        )
        conn.commit()
    finally:
        conn.close()


def _sidecars(db: Path) -> list[Path]:
    return [Path(str(db) + s) for s in ("-wal", "-shm", "-journal")]


def test_shape_is_json_serializable_with_page_math(tmp_path):
    db = tmp_path / "mini.db"
    _make_db(db)
    report = CENSUS.sqlite_census(db)
    json.dumps(report)  # must not raise
    assert report["available"] is True
    assert report["database_bytes"] == report["page_size"] * report["page_count"]
    assert report["used_bytes"] == report["database_bytes"] - report["freelist_bytes"]
    assert report["file_bytes"] == report["database_bytes"]  # clean close, no WAL
    assert "quiescent" in report["quiescent_note"]


def test_body_units_indexable_split_is_logical_not_physical(tmp_path):
    db = tmp_path / "mini.db"
    _make_db(db)
    split = CENSUS.sqlite_census(db)["body_units"]
    assert split["total_rows"] == 3
    assert split["indexable_1"]["rows"] == 2
    assert split["indexable_0"]["rows"] == 1
    assert split["indexable_1"]["logical_text_bytes"] == len(TEXT_1.encode()) + len(b"Short.")
    assert split["indexable_0"]["logical_text_bytes"] == len(TEXT_0.encode())
    u1_meta = len(META_1.encode()) + len(b"[1]") + 2 * len(b"[]")  # + block/quality defaults
    assert split["indexable_1"]["logical_metadata_bytes"] == u1_meta + 4 * len(b"[]")  # + u2 defaults
    assert split["indexable_0"]["logical_metadata_bytes"] == 4 * len(b"[]")  # u3 all defaults
    assert "logical" in split["note"] and "NOT physical" in split["note"]
    assert not [k for k in split if "physical" in k]


def test_strictly_read_only_no_sidecars_or_mtime_change(tmp_path):
    db = tmp_path / "mini.db"
    _make_db(db)
    before = (db.stat().st_mtime_ns, db.stat().st_size)
    CENSUS.sqlite_census(db)
    assert (db.stat().st_mtime_ns, db.stat().st_size) == before
    assert not any(p.exists() for p in _sidecars(db))


def test_nonempty_wal_returns_unavailable_not_stale(tmp_path):
    db = tmp_path / "mini.db"
    _make_db(db)
    wal = Path(str(db) + "-wal")
    wal.write_bytes(b"\x00" * 32)  # fake uncheckpointed frames
    try:
        report = CENSUS.sqlite_census(db)
    finally:
        wal.unlink()
    assert report["available"] is False
    assert report["reason"] == "wal-nonempty"
    assert report["wal_bytes"] == 32
    assert "quiescent" in report["note"]
    json.dumps(report)
    wal.write_bytes(b"")  # empty sidecar: nothing to miss
    try:
        assert CENSUS.sqlite_census(db)["available"] is True
    finally:
        wal.unlink()
    assert not any(p.exists() for p in _sidecars(db))


def test_changed_during_scan_discards_results(tmp_path, monkeypatch):
    db = tmp_path / "mini.db"
    _make_db(db)
    real_identity = CENSUS._identity
    calls = {"n": 0}

    def fake_identity(db_):
        ident = real_identity(db_)
        calls["n"] += 1
        if calls["n"] > 1:
            ident = dict(ident, size=ident["size"] + 1)
        return ident

    monkeypatch.setattr(CENSUS, "_identity", fake_identity)
    report = CENSUS.sqlite_census(db)
    assert report["available"] is False
    assert report["reason"] == "changed-during-scan"


def test_missing_db_yields_unavailable_report(tmp_path):
    report = CENSUS.sqlite_census(tmp_path / "nope.db")
    assert report == {"available": False, "db_path": str(tmp_path / "nope.db"), "reason": "missing"}
    json.dumps(report)


def test_vec_absent_is_reported_honestly_not_crashed(tmp_path):
    db = tmp_path / "mini.db"
    _make_db(db)
    vec = CENSUS.sqlite_census(db)["vec"]
    assert vec["expected"] == ["vec_fulltext", "vec_body", "vec_objects"]
    assert vec["found"] == []
    assert vec["readable"] is True  # nothing to probe
    assert vec["error"] is None


def test_dbstat_backend_is_conditional_and_consistent(tmp_path):
    db = tmp_path / "mini.db"
    _make_db(db)
    report = CENSUS.sqlite_census(db)
    assert report["dbstat_backend"] in ("python", "sqlite3-cli", "unavailable")
    if report["dbstat_available"]:
        assert report["tables"]
        assert sum(g["pages"] for g in report["groups"].values()) <= report["page_count"]
        fts_members = report["groups"].get("fts", {}).get("members", [])
        assert any(m.startswith("body_units_fts") for m in fts_members)
    else:
        assert report["tables"] == []
        assert report["groups"] == {}
        assert report["dbstat_error"]
        assert any("dbstat" in w for w in report["warnings"])


@pytest.mark.skipif(shutil.which("sqlite3") is None, reason="sqlite3 CLI absent")
def test_cli_fallback_yields_physical_measurements_without_sidecars(tmp_path):
    db = tmp_path / "mini.db"
    _make_db(db)
    before = (db.stat().st_mtime_ns, db.stat().st_size)
    report = CENSUS.sqlite_census(db)
    assert report["dbstat_backend"] in ("python", "sqlite3-cli")
    if report["dbstat_backend"] == "sqlite3-cli":
        assert report["dbstat_available"] is True
        assert report["tables"]
        assert any("CLI fallback" in w for w in report["warnings"])
    assert (db.stat().st_mtime_ns, db.stat().st_size) == before
    assert not any(p.exists() for p in _sidecars(db))
