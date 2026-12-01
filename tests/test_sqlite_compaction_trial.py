"""Bounded regression tests for the read-only compaction trial (disposable DBs only)."""

import importlib.util
import json
import sqlite3
import struct
import tempfile
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("sqlite_compaction_trial", ROOT / "scripts/dev/sqlite_compaction_trial.py")
assert SPEC and SPEC.loader
TRIAL = sqlite_compaction_trial = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(TRIAL)


def _has_vec() -> bool:
    try:
        import sqlite_vec  # noqa: F401

        conn = sqlite3.connect(":memory:")
        try:
            conn.enable_load_extension(True)
            sqlite_vec.load(conn)
            return True
        except Exception:  # noqa: BLE001
            return False
        finally:
            try:
                conn.enable_load_extension(False)
            except AttributeError:
                pass
            conn.close()
    except ImportError:
        return False


def _make_db(path: Path, *, with_vec: bool = False, with_objects: bool = False, empty_fulltext: bool = False) -> None:
    conn = sqlite3.connect(path)
    try:
        conn.execute("CREATE TABLE papers(zotero_key TEXT PRIMARY KEY, title TEXT)")
        conn.execute("CREATE TABLE body_units(unit_id TEXT PRIMARY KEY, paper_id TEXT, unit_text TEXT, indexable INTEGER)")
        conn.execute("CREATE VIRTUAL TABLE body_units_fts USING fts5(unit_id, paper_id, unit_text)")
        conn.execute("CREATE TABLE annotations(id INTEGER PRIMARY KEY, paper_id TEXT, note TEXT)")
        conn.execute("INSERT INTO papers VALUES('P1', 'Alpine compaction trial')")
        conn.execute("INSERT INTO body_units VALUES('U1', 'P1', 'Alpine compaction trial text', 1)")
        conn.execute("INSERT INTO body_units VALUES('U2', 'P1', 'References noise', 0)")
        conn.execute("INSERT INTO body_units_fts(rowid, unit_id, paper_id, unit_text) VALUES(1, 'U1', 'P1', 'Alpine compaction trial text')")
        conn.execute("INSERT INTO annotations(paper_id, note) VALUES('P1', 'marginal note')")
        if with_vec:
            import sqlite_vec

            conn.enable_load_extension(True)
            try:
                sqlite_vec.load(conn)
            finally:
                conn.enable_load_extension(False)
            conn.execute("CREATE VIRTUAL TABLE vec_body USING vec0(embedding float[3])")
            conn.execute(
                "CREATE TABLE vec_body_meta (rowid INTEGER PRIMARY KEY, paper_id TEXT NOT NULL,"
                " chunk_index INTEGER, unit_id TEXT NOT NULL DEFAULT '', text TEXT)"
            )
            conn.execute("CREATE VIRTUAL TABLE vec_fulltext USING vec0(embedding float[3])")
            conn.execute(
                "CREATE TABLE vec_fulltext_meta (rowid INTEGER PRIMARY KEY, paper_id TEXT NOT NULL,"
                " chunk_index INTEGER, text TEXT, source TEXT)"
            )
            e1 = struct.pack("<3f", 1.0, 0.0, 0.0)
            e2 = struct.pack("<3f", 0.0, 1.0, 0.0)
            conn.execute("INSERT INTO vec_body(rowid, embedding) VALUES(1, ?)", (e1,))
            conn.execute("INSERT INTO vec_body(rowid, embedding) VALUES(2, ?)", (e2,))
            conn.execute("INSERT INTO vec_body_meta VALUES(1, 'P1', 0, 'U1', 'Alpine compaction trial text')")
            conn.execute("INSERT INTO vec_body_meta VALUES(2, 'P1', 1, 'U2', 'References noise')")
            if not empty_fulltext:
                conn.execute("INSERT INTO vec_fulltext(rowid, embedding) VALUES(1, ?)", (e1,))
                conn.execute("INSERT INTO vec_fulltext_meta VALUES(1, 'P1', 0, 'Alpine compaction methods', 'title')")
            if with_objects:
                conn.execute("CREATE VIRTUAL TABLE vec_objects USING vec0(embedding float[3])")
                conn.execute(
                    "CREATE TABLE vec_objects_meta (rowid INTEGER PRIMARY KEY, paper_id TEXT NOT NULL,"
                    " chunk_index INTEGER, unit_id TEXT NOT NULL DEFAULT '', text TEXT)"
                )
                conn.execute("INSERT INTO vec_objects(rowid, embedding) VALUES(1, ?)", (e1,))
                conn.execute("INSERT INTO vec_objects(rowid, embedding) VALUES(2, ?)", (e2,))
                conn.execute("INSERT INTO vec_objects_meta VALUES(1, 'P1', 0, 'U1', 'Alpine object one')")
                conn.execute("INSERT INTO vec_objects_meta VALUES(2, 'P1', 1, 'U2', 'Alpine object two')")
        conn.commit()
    finally:
        conn.close()


def _sidecars(db: Path) -> list[Path]:
    return [Path(str(db) + s) for s in ("-wal", "-shm", "-journal")]


def _leftover_trials() -> list[Path]:
    return [p for p in Path(tempfile.gettempdir()).glob("compaction-trial-*")]


def test_trial_roundtrip_parity_and_sizes(tmp_path):
    db = tmp_path / "mini.db"
    _make_db(db)
    before = db.stat()
    report = TRIAL.run_trial(db)
    assert report["available"] is True
    assert report["parity"]["row_counts_equal"] is True
    assert report["parity"]["fts_ok"] is True  # real MATCH ids+scores, not LIKE/vacuous
    assert report["source"]["counts"]["annotations"] == 1
    assert report["vectors"]["status"] == "unavailable"  # no vec tables: honest, never passing
    assert report["parity"]["vectors_ok"] is False
    assert report["sizes"]["compacted_file_bytes"] > 0
    json.dumps(report)
    after = db.stat()
    assert (after.st_size, after.st_mtime_ns) == (before.st_size, before.st_mtime_ns)
    assert not any(p.exists() for p in _sidecars(db))
    assert _leftover_trials() == []


@pytest.mark.skipif(not _has_vec(), reason="sqlite_vec absent")
def test_vec_families_parity_with_distances(tmp_path):
    db = tmp_path / "vec.db"
    _make_db(db, with_vec=True)
    report = TRIAL.run_trial(db)
    assert report["available"] is True
    fams = report["vectors"]["families"]
    assert set(fams) == {"vec_body", "vec_fulltext"}
    for vec, fam in fams.items():
        assert fam["status"] == "ok", fam
        assert fam["knn_source"] == fam["knn_compacted"]
        assert all("distance" in h for h in fam["knn_source"])
    assert report["vectors"]["status"] == "ok"
    assert report["parity"]["vectors_ok"] is True
    json.dumps(report)


@pytest.mark.skipif(not _has_vec(), reason="sqlite_vec absent")
def test_empty_fulltext_with_active_body_objects_passes(tmp_path):
    db = tmp_path / "mixed.db"
    _make_db(db, with_vec=True, with_objects=True, empty_fulltext=True)
    report = TRIAL.run_trial(db)
    assert report["available"] is True
    fams = report["vectors"]["families"]
    assert set(fams) == {"vec_body", "vec_fulltext", "vec_objects"}
    assert fams["vec_fulltext"]["status"] == "empty_equal"
    assert fams["vec_fulltext"]["src_vec_rows"] == 0
    assert fams["vec_fulltext"]["dst_vec_rows"] == 0
    assert "knn_source" not in fams["vec_fulltext"]  # no k-NN claim on empty
    assert fams["vec_body"]["status"] == "ok"
    assert fams["vec_objects"]["status"] == "ok"
    assert report["vectors"]["status"] == "ok"  # real k-NN passed somewhere
    assert report["parity"]["vectors_ok"] is True
    json.dumps(report)


def test_json_exit_code_matches_parity_gates(tmp_path):
    import subprocess
    import sys

    good = tmp_path / "good.db"
    _make_db(good, with_vec=True, with_objects=True, empty_fulltext=True)
    bad = tmp_path / "bad.db"
    _make_db(bad)  # no vec tables: vectors_ok False
    for path, want in ((good, 0), (bad, 1)):
        if want == 0 and not _has_vec():
            continue
        proc = subprocess.run(
            [sys.executable, "-m", "scripts.dev.sqlite_compaction_trial", "--json", str(path)],
            capture_output=True, text=True, timeout=120,
        )
        payload = json.loads(proc.stdout)
        assert payload["available"] is True
        assert proc.returncode == want, payload["parity"]


def test_nonempty_wal_refuses_without_touching_source(tmp_path):
    db = tmp_path / "mini.db"
    _make_db(db)
    (Path(str(db) + "-wal")).write_bytes(b"\0" * 16)
    before = db.stat()
    report = TRIAL.run_trial(db)
    assert report == {
        "available": False,
        "db_path": str(db),
        "reason": "wal-nonempty",
        "sidecars": {"wal_bytes": 16, "shm_bytes": 0, "journal_bytes": 0},
        "note": TRIAL._QUIESCENT_NOTE,
    }
    assert db.stat().st_mtime_ns == before.st_mtime_ns


def test_missing_db_refuses(tmp_path):
    report = TRIAL.run_trial(tmp_path / "nope.db")
    assert report["reason"] == "missing"
    json.dumps(report)


def test_fts_probe_unavailable_when_table_absent(tmp_path):
    db = tmp_path / "bare.db"
    conn = sqlite3.connect(db)
    try:
        conn.execute("CREATE TABLE papers(zotero_key TEXT PRIMARY KEY, title TEXT)")
        conn.commit()
    finally:
        conn.close()
    conn = sqlite3.connect(f"{db.as_uri()}?mode=ro&immutable=1", uri=True)
    try:
        probe = TRIAL._fts_probe(conn, "Alpine")
        assert probe["status"] == "unavailable"
        assert "hits" not in probe or probe.get("hits") in (None, [])
    finally:
        conn.close()


def test_vec_probe_never_calls_provider(tmp_path, monkeypatch):
    db = tmp_path / "mini.db"
    _make_db(db)
    monkeypatch.setattr(
        "paperforge.embedding.search.resolve_embedding_provider",
        lambda *a, **k: (_ for _ in ()).throw(AssertionError("must not call provider")),
    )
    report = TRIAL.run_trial(db)
    assert report["available"] is True
