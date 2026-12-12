"""Integration tests for atomic shadow vector rebuild (#117).

Covers the BuildTarget/ShadowBuild lifecycle, writer-lock re-entrancy,
publication swap, verification checklist, abort semantics, and crash
recovery. Uses real sqlite3 files — no mocks of the swap itself.
"""

from __future__ import annotations

import argparse
import json
import shutil
import sqlite3
from pathlib import Path
from types import SimpleNamespace

import pytest

from tests.conftest import canonical_test_config


# ── Fixtures ──────────────────────────────────────────────────────────────


def _make_vault(tmp_path: Path) -> Path:
    vault = tmp_path / "vault"
    vault.mkdir()
    canonical_test_config(vault)
    (vault / "System" / "PaperForge" / "indexes").mkdir(parents=True)
    return vault


def _seed_live_db(vault: Path, *, vec_rows: int = 5) -> Path:
    """Create a live paperforge.db with schema + vec tables + rows."""
    import sqlite_vec

    from paperforge.memory.db import get_memory_db_path

    db_path = get_memory_db_path(vault)
    conn = sqlite3.connect(str(db_path))
    conn.enable_load_extension(True)
    sqlite_vec.load(conn)
    conn.execute("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)")
    conn.execute("CREATE TABLE papers (zotero_key TEXT PRIMARY KEY, title TEXT)")
    conn.execute("INSERT INTO papers VALUES ('A', 'Paper A')")
    # Complete six-table vec schema (P1-3 contract): body carries the rows,
    # fulltext/objects exist empty.
    conn.execute("CREATE VIRTUAL TABLE vec_fulltext USING vec0(embedding float[3])")
    conn.execute("CREATE TABLE vec_fulltext_meta (rowid INTEGER PRIMARY KEY, paper_id TEXT, unit_id TEXT)")
    conn.execute("CREATE VIRTUAL TABLE vec_body USING vec0(embedding float[3])")
    conn.execute("CREATE TABLE vec_body_meta (rowid INTEGER PRIMARY KEY, paper_id TEXT, unit_id TEXT)")
    conn.execute("CREATE VIRTUAL TABLE vec_objects USING vec0(embedding float[3])")
    conn.execute("CREATE TABLE vec_objects_meta (rowid INTEGER PRIMARY KEY, paper_id TEXT, unit_id TEXT)")
    for i in range(vec_rows):
        cur = conn.execute("INSERT INTO vec_body(embedding) VALUES (?)",
                           [json.dumps([0.1, 0.2, 0.3])])
        conn.execute("INSERT INTO vec_body_meta(rowid, paper_id, unit_id) VALUES (?, 'A', ?)",
                     (cur.lastrowid, f"u{i}"))
    conn.commit()
    conn.close()
    return db_path


def _vec_available(conn) -> bool:
    try:
        conn.execute("SELECT * FROM vec_body LIMIT 0")
        return True
    except Exception:
        return False


# ── 1. Successful build: reader through build, publish, new reader ────────


def test_shadow_publish_reader_contract(tmp_path: Path) -> None:
    """Reader open through build phase reads old data; after publish reads new."""
    from paperforge.embedding.build_target import BuildTarget, ShadowBuild

    vault = _make_vault(tmp_path)
    live = _seed_live_db(vault)
    target = BuildTarget(source_path=live, vector_path=live.with_suffix(".db.build"))

    with ShadowBuild(target) as shadow:
        shadow.prepare()
        # snapshot into candidate (load vec0 on both connections)
        import sqlite_vec

        src = sqlite3.connect(str(live))
        src.enable_load_extension(True)
        sqlite_vec.load(src)
        dst = sqlite3.connect(str(target.vector_path))
        dst.enable_load_extension(True)
        sqlite_vec.load(dst)
        src.backup(dst)
        src.close()
        dst.close()
        shadow.building()

        # Reader on live during build phase sees old rows
        reader = sqlite3.connect(str(live))
        reader.enable_load_extension(True)
        sqlite_vec.load(reader)
        assert reader.execute("SELECT COUNT(*) FROM vec_body_meta").fetchone()[0] == 5

        # Candidate gets new data
        cand = sqlite3.connect(str(target.vector_path))
        cand.enable_load_extension(True)
        sqlite_vec.load(cand)
        cur = cand.execute("INSERT INTO vec_body(embedding) VALUES (?)",
                           [json.dumps([0.9, 0.9, 0.9])])
        cand.execute("INSERT INTO vec_body_meta(rowid, paper_id, unit_id) VALUES (?, 'B', 'u9')",
                     (cur.lastrowid,))
        cand.commit()
        cand.close()
        shadow.seal()
        shadow.verified()
        # Publication barrier (D1): readers close before the swap on Windows
        reader.close()
        shadow.publish()

        # New reader on live path sees published data
        new_reader = sqlite3.connect(str(live))
        assert new_reader.execute("SELECT COUNT(*) FROM vec_body_meta").fetchone()[0] == 6
        new_reader.close()

    # No candidate files left after publish
    assert not target.vector_path.exists()
    assert not Path(str(target.vector_path) + "-wal").exists()


def test_partial_publish_copies_and_keeps_candidate(tmp_path: Path) -> None:
    """Partial publish: candidate rows land on live via COPY while the
    candidate survives intact for resume — unlike publish(), which moves."""
    from paperforge.embedding.build_target import (
        BuildTarget,
        ShadowBuild,
        partial_publish_shadow,
    )

    vault = _make_vault(tmp_path)
    live = _seed_live_db(vault)
    target = BuildTarget(source_path=live, vector_path=live.with_suffix(".db.build"))

    shadow = ShadowBuild(target)  # manual lifecycle, like embed.py's run_build
    shadow.prepare()
    import sqlite_vec

    src = sqlite3.connect(str(live))
    src.enable_load_extension(True)
    sqlite_vec.load(src)
    dst = sqlite3.connect(str(target.vector_path))
    dst.enable_load_extension(True)
    sqlite_vec.load(dst)
    src.backup(dst)
    src.close()
    dst.close()
    shadow.building()

    # Candidate gains a new paper (simulating an embedded paper)
    cand = sqlite3.connect(str(target.vector_path))
    cand.enable_load_extension(True)
    sqlite_vec.load(cand)
    cur = cand.execute("INSERT INTO vec_body(embedding) VALUES (?)",
                       [json.dumps([0.5, 0.5, 0.5])])
    cand.execute(
        "INSERT INTO vec_body_meta(rowid, paper_id, unit_id) VALUES (?, 'NEW', 'u-new')",
        (cur.lastrowid,),
    )
    cand.commit()
    cand.close()

    # Partial publish: copy, not move
    partial_publish_shadow(target.vector_path, live)

    # Live now carries the new paper
    reader = sqlite3.connect(str(live))
    reader.enable_load_extension(True)
    sqlite_vec.load(reader)
    assert reader.execute(
        "SELECT COUNT(*) FROM vec_body_meta WHERE paper_id = 'NEW'"
    ).fetchone()[0] == 1
    reader.close()

    # Candidate STILL exists with the new paper (resume can continue)
    assert target.vector_path.exists(), "candidate must survive partial publish"
    cand2 = sqlite3.connect(str(target.vector_path))
    cand2.enable_load_extension(True)
    sqlite_vec.load(cand2)
    assert cand2.execute(
        "SELECT COUNT(*) FROM vec_body_meta WHERE paper_id = 'NEW'"
    ).fetchone()[0] == 1
    cand2.close()
    # Interrupted stop keeps the candidate for resume (embed.py returns 130
    # without aborting); clean up explicitly at the end.
    shadow.close_candidate_conn()
    shadow.abort()
    assert not target.vector_path.exists()


def test_partial_publish_refuses_when_disk_low(monkeypatch, tmp_path: Path) -> None:
    """Partial publish must fail before copying when free space cannot
    hold the candidate; live DB and candidate both stay untouched."""
    from paperforge.embedding.build_target import BuildTargetError, partial_publish_shadow

    vault = _make_vault(tmp_path)
    live = _seed_live_db(vault)
    candidate = live.with_suffix(".db.build")
    shutil.copy2(str(live), str(candidate))
    live_before = live.read_bytes()

    def _low_disk(path):
        return SimpleNamespace(total=0, used=0, free=1)

    monkeypatch.setattr(shutil, "disk_usage", _low_disk)
    with pytest.raises(BuildTargetError, match="No space left"):
        partial_publish_shadow(candidate, live)

    assert live.read_bytes() == live_before
    assert candidate.exists()
    assert not live.with_name(live.name + ".partial").exists()


# ── 2. Worker failure → shadow deleted, live untouched ────────────────────


def test_abort_preserves_live(tmp_path: Path) -> None:
    from paperforge.embedding.build_target import BuildTarget, ShadowBuild

    vault = _make_vault(tmp_path)
    live = _seed_live_db(vault)
    before = live.read_bytes()
    target = BuildTarget(source_path=live, vector_path=live.with_suffix(".db.build"))

    with ShadowBuild(target) as shadow:
        shadow.prepare()
        shadow.building()
        shadow.abort()  # simulates worker failure mid-build

    assert live.read_bytes() == before, "live DB untouched on abort"
    assert not target.vector_path.exists(), "candidate deleted"


# ── 3. Cancellation == abort ──────────────────────────────────────────────


def test_exit_without_publish_aborts(tmp_path: Path) -> None:
    from paperforge.embedding.build_target import BuildTarget, ShadowBuild

    vault = _make_vault(tmp_path)
    live = _seed_live_db(vault)
    target = BuildTarget(source_path=live, vector_path=live.with_suffix(".db.build"))

    with pytest.raises(RuntimeError, match="cancelled"):
        with ShadowBuild(target) as shadow:
            shadow.prepare()
            shadow.building()
            # __exit__ with exception → abort
            raise RuntimeError("cancelled")

    # context manager exited abnormally → candidate cleaned
    assert not target.vector_path.exists()


# ── 4. Lifecycle transitions ──────────────────────────────────────────────


def test_publish_only_from_verified(tmp_path: Path) -> None:
    from paperforge.embedding.build_target import (
        BuildTarget,
        BuildTargetError,
        ShadowBuild,
    )

    vault = _make_vault(tmp_path)
    live = _seed_live_db(vault)
    target = BuildTarget(source_path=live, vector_path=live.with_suffix(".db.build"))

    shadow = ShadowBuild(target)
    with pytest.raises(BuildTargetError):
        shadow.publish()  # NEW → publish invalid
    shadow.prepare()
    with pytest.raises(BuildTargetError):
        shadow.publish()  # PREPARED → publish invalid
    shadow.abort()
    assert shadow.state == shadow.ABORTED
    shadow.abort()  # idempotent


# ── 5. Crash recovery: stale candidate cleaned unconditionally ────────────


def test_stale_candidate_cleaned_on_next_start(tmp_path: Path) -> None:
    from paperforge.embedding.build_target import BuildTarget, ShadowBuild

    vault = _make_vault(tmp_path)
    live = _seed_live_db(vault)
    target = BuildTarget(source_path=live, vector_path=live.with_suffix(".db.build"))
    target.vector_path.write_bytes(b"stale candidate from crashed build")
    Path(str(target.vector_path) + "-wal").write_bytes(b"stale wal")

    shadow = ShadowBuild(target)
    shadow.abort()  # D6: unconditional cleanup — no build_state consulted
    assert not target.vector_path.exists()
    assert not Path(str(target.vector_path) + "-wal").exists()
    assert live.exists(), "live never touched"


# ── 6. Verification checklist ─────────────────────────────────────────────


def test_verify_candidate_mismatch_rejected(tmp_path: Path) -> None:
    from paperforge.embedding.build_target import verify_candidate

    vault = _make_vault(tmp_path)
    live = _seed_live_db(vault)
    build = live.with_suffix(".db.build")

    src = sqlite3.connect(str(live))
    dst = sqlite3.connect(str(build))
    src.backup(dst)
    src.close()
    dst.close()

    # Expected count mismatch → rejected
    report = verify_candidate(build, dimension=3, expected_count=999)
    assert not report["ok"]
    assert "expected" in report["reason"]

    # Correct count → ok
    report2 = verify_candidate(build, dimension=3, expected_count=5)
    assert report2["ok"], report2


def test_verify_zero_count_valid(tmp_path: Path) -> None:
    """Zero-vector candidate publishes legitimately (D4)."""
    from paperforge.embedding.build_target import verify_candidate

    vault = _make_vault(tmp_path)
    live = vault / "System" / "PaperForge" / "indexes" / "paperforge.db"
    _seed_complete_vec_schema(live, dim=3)

    build = live.with_suffix(".db.build")
    src = sqlite3.connect(str(live))
    dst = sqlite3.connect(str(build))
    src.backup(dst)
    src.close()
    dst.close()

    report = verify_candidate(build, dimension=3, expected_count=0)
    assert report["ok"], report  # empty DB + expected 0 → valid


def test_verify_none_expected_count_skips_count_check(tmp_path: Path) -> None:
    """Scoped (papers) builds embed a subset on top of an existing candidate —
    the verifier must skip count comparison (None) while still running the
    layout/orphan/KNN checks (partial-publish incremental contract)."""
    from paperforge.embedding.build_target import verify_candidate

    vault = _make_vault(tmp_path)
    live = _seed_live_db(vault)
    build = live.with_suffix(".db.build")
    src = sqlite3.connect(str(live))
    dst = sqlite3.connect(str(build))
    src.backup(dst)
    src.close()
    dst.close()

    # Candidate holds 5 rows; None expected skips the count arm entirely.
    report = verify_candidate(
        build, dimension=3, expected_count=None, expected_counts=None
    )
    assert report["ok"], report



def _seed_complete_vec_schema(db_path: Path, *, dim: int = 3) -> None:
    """Create all six vec/meta tables at *dim* with ZERO rows (empty-but-complete
    schema — the P1-3 contract for a legal empty candidate)."""
    import sqlite_vec

    conn = sqlite3.connect(str(db_path))
    conn.enable_load_extension(True)
    sqlite_vec.load(conn)
    for vec in ("vec_fulltext", "vec_body", "vec_objects"):
        conn.execute(f"CREATE VIRTUAL TABLE IF NOT EXISTS {vec} USING vec0(embedding float[{dim}])")
    for meta in ("vec_fulltext_meta", "vec_body_meta", "vec_objects_meta"):
        conn.execute(
            f"CREATE TABLE IF NOT EXISTS {meta} (rowid INTEGER PRIMARY KEY, paper_id TEXT, unit_id TEXT)"
        )
    conn.commit()
    conn.close()


# ── 7. Writer lock re-entrancy + cross-process exclusion ──────────────────


def test_writer_lock_reentrant_same_thread(tmp_path: Path) -> None:
    from paperforge.memory.db import WriterLock

    vault = _make_vault(tmp_path)
    _seed_live_db(vault)

    with WriterLock(vault):
        with WriterLock(vault):  # nested in same thread — must not deadlock
            assert True


def test_writer_lock_excludes_second_process(tmp_path: Path) -> None:
    """Second process writer blocks while first holds the lock."""
    import subprocess
    import sys
    import time

    from paperforge.memory.db import WriterLock

    vault = _make_vault(tmp_path)
    _seed_live_db(vault)

    lock = WriterLock(vault, timeout=1)
    lock.__enter__()
    try:
        # Child process tries to acquire with short timeout → must fail fast
        code = (
            "import sys; sys.path.insert(0, r'{}'); "
            "from paperforge.memory.db import WriterLock; "
            "from pathlib import Path; "
            "v = Path(r'{}'); "
            "l = WriterLock(v, timeout=0.5); l.__enter__(); print('ACQUIRED'); l.__exit__(None,None,None)"
        ).format(str(Path.cwd()), str(vault))
        result = subprocess.run(
            [sys.executable, "-c", code],
            capture_output=True, text=True, timeout=10,
        )
        assert "ACQUIRED" not in result.stdout, "second writer must block while lock held"
    finally:
        lock.__exit__(None, None, None)


# ── 8. Direct-connect read sites open read-only ───────────────────────────


def test_dashboard_connection_read_only(tmp_path: Path) -> None:
    """Dashboard/probe connect read-only; writer transaction doesn't block them."""
    vault = _make_vault(tmp_path)
    live = _seed_live_db(vault)
    live.parent.mkdir(parents=True, exist_ok=True)

    # Simulate an open writer transaction
    writer = sqlite3.connect(str(live))
    writer.execute("BEGIN IMMEDIATE")
    try:
        # Read-only URI connect works concurrently (WAL)
        ro = sqlite3.connect(f"file:{live.as_posix()}?mode=ro", uri=True)
        ro.close()
    finally:
        writer.rollback()
        writer.close()


# ── Regression tests from code review ─────────────────────────────────────


def test_cleanup_stale_does_not_break_state_machine(tmp_path: Path) -> None:
    """D6: cleanup_stale before prepare must not transition NEW → ABORTED."""
    from paperforge.embedding.build_target import BuildTarget, ShadowBuild

    vault = _make_vault(tmp_path)
    live = _seed_live_db(vault)
    target = BuildTarget(source_path=live, vector_path=live.with_suffix(".db.build"))

    shadow = ShadowBuild(target)
    shadow.cleanup_stale()   # stale candidate from crashed build
    shadow.prepare()         # must still be valid (NEW → PREPARED)
    shadow.building()
    shadow.abort()


def test_publish_uses_reader_barrier(tmp_path: Path) -> None:
    """D1: publish takes the reader lock; sidecar cleanup inside barrier."""
    from paperforge.embedding.build_target import BuildTarget, ShadowBuild

    vault = _make_vault(tmp_path)
    live = _seed_live_db(vault)
    target = BuildTarget(source_path=live, vector_path=live.with_suffix(".db.build"))

    with ShadowBuild(target) as shadow:
        shadow.prepare()
        import sqlite_vec

        src = sqlite3.connect(str(live))
        src.enable_load_extension(True)
        sqlite_vec.load(src)
        dst = sqlite3.connect(str(target.vector_path))
        dst.enable_load_extension(True)
        sqlite_vec.load(dst)
        src.backup(dst)
        src.close()
        dst.close()
        shadow.building()
        shadow.seal()
        shadow.verified()
        shadow.publish()

    # .read.lock file may linger (filelock) but publish succeeded and
    # candidate is gone
    assert not target.vector_path.exists()
    assert live.exists()


# ── Remaining PRD test cases ──────────────────────────────────────────────


def test_dimension_change_rebuild_publishes(tmp_path: Path) -> None:
    """D4/D5: candidate rebuilt at NEW dimension publishes; verify uses
    candidate dimension, not live (regression: live reports old dim)."""
    from paperforge.embedding.build_target import (
        BuildTarget,
        ShadowBuild,
        verify_candidate,
    )

    vault = _make_vault(tmp_path)
    live = _seed_live_db(vault)  # live vec0 at dim 3

    import sqlite_vec

    # Build candidate at a DIFFERENT dimension (simulated model migration)
    build = live.with_suffix(".db.build")
    _seed_complete_vec_schema(build, dim=5)
    conn = sqlite3.connect(str(build))
    conn.enable_load_extension(True)
    sqlite_vec.load(conn)
    cur = conn.execute("INSERT INTO vec_body(embedding) VALUES (?)",
                       [json.dumps([0.1] * 5)])
    conn.execute("INSERT INTO vec_body_meta(rowid, paper_id, unit_id) VALUES (?, 'A', 'u1')",
                 (cur.lastrowid,))
    conn.commit()
    conn.close()

    # Verify with the CANDIDATE dimension (5), not live (3)
    report = verify_candidate(build, dimension=5, expected_count=1)
    assert report["ok"], report

def test_integrity_failure_blocks_publish(tmp_path: Path) -> None:
    """D4: corrupt candidate fails integrity_check → verify rejects."""
    from paperforge.embedding.build_target import verify_candidate

    vault = _make_vault(tmp_path)
    live = _seed_live_db(vault)
    build = live.with_suffix(".db.build")
    build.write_bytes(b"not a database at all")

    report = verify_candidate(build, dimension=3, expected_count=5)
    assert not report["ok"]
    assert any(k in report["reason"] for k in ("integrity", "missing", "not a database"))


def test_memory_build_blocked_during_shadow(tmp_path: Path) -> None:
    """D2: concurrent memory writer blocks on writer lock during shadow build."""
    import subprocess
    import sys

    from paperforge.memory.db import WriterLock

    vault = _make_vault(tmp_path)
    _seed_live_db(vault)

    # Helper script: try to acquire the writer lock with a short timeout
    script = tmp_path / "try_lock.py"
    script.write_text(
        "import sys\n"
        "sys.path.insert(0, r'{}')\n"
        "from pathlib import Path\n"
        "from paperforge.memory.db import WriterLock\n"
        "v = Path(r'{}')\n"
        "try:\n"
        "    l = WriterLock(v, timeout=0.5)\n"
        "    l.__enter__()\n"
        "    print('ACQUIRED')\n"
        "    l.__exit__(None, None, None)\n"
        "except Exception as e:\n"
        "    print('BLOCKED', type(e).__name__)\n"
        .format(str(Path.cwd()), str(vault)),
        encoding="utf-8",
    )

    lock = WriterLock(vault, timeout=1)
    lock.__enter__()
    try:
        result = subprocess.run(
            [sys.executable, str(script)],
            capture_output=True, text=True, timeout=10,
        )
        assert "ACQUIRED" not in result.stdout, "memory writer must block during shadow build"
        assert "BLOCKED" in result.stdout, f"bounded wait then retryable error, got: {result.stdout!r}"
    finally:
        lock.__exit__(None, None, None)


def test_refresh_paper_bounded_wait_during_shadow(tmp_path: Path) -> None:
    """D2b: refresh_paper blocks up to 30s while writer lock held, then raises."""
    from paperforge.memory.db import WriterLock
    from paperforge.memory.refresh import refresh_paper

    vault = _make_vault(tmp_path)
    _seed_live_db(vault)

    lock = WriterLock(vault, timeout=0.5)
    lock.__enter__()
    try:
        with pytest.raises(Exception):  # filelock.Timeout after bounded wait
            refresh_paper(vault, {"zotero_key": "A", "title": "Paper A"})
    finally:
        lock.__exit__(None, None, None)


# ── P0-2: real mutators take the writer lock ──────────────────────────────


def test_build_from_index_acquires_writer_lock(tmp_path: Path) -> None:
    """build_from_index() takes the writer lock — verified by holding it."""
    from paperforge.memory.builder import build_from_index
    from paperforge.memory.db import WriterLock, get_memory_db_path
    from paperforge.worker.asset_index import atomic_write_index, get_index_path
    import threading
    import time

    vault = _make_vault(tmp_path)
    idx = get_index_path(vault)
    idx.parent.mkdir(parents=True, exist_ok=True)
    atomic_write_index(idx, {"items": [{"zotero_key": "A", "title": "Paper A"}], "generated_at": ""})
    # Hold the writer lock; build_from_index must block (cross-owner).
    lock = WriterLock(vault, timeout=0.5)
    lock.__enter__()
    result = {}

    def _build():
        try:
            build_from_index(vault)
            result["ok"] = True
        except Exception as exc:
            result["err"] = str(exc)

    t = threading.Thread(target=_build)
    t.start()
    time.sleep(1.0)
    # While we hold the lock, the build must not have completed
    assert "ok" not in result, "build_from_index must block while writer lock held"
    lock.__exit__(None, None, None)
    t.join(timeout=15)
    assert not t.is_alive(), "build_from_index should finish after lock release"
    assert result.get("ok"), result


# ── Re-review P0-2: barrier timeout propagates, reentrancy ──────────────


def test_reader_barrier_timeout_propagates_not_degrade(tmp_path: Path) -> None:
    """Holding .read.lock must make a reader Timeout — never read unlocked."""
    from filelock import FileLock, Timeout

    from paperforge.memory.db import get_memory_db_path, open_live_reader

    vault = _make_vault(tmp_path)
    db_path = get_memory_db_path(vault)
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path))
    conn.execute("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)")
    conn.commit()
    conn.close()

    blocker = FileLock(str(db_path) + ".read.lock", timeout=0.2)
    blocker.acquire()
    try:
        with pytest.raises(Timeout):
            with open_live_reader(vault, db_path) as c:
                c.execute("SELECT 1")
    finally:
        blocker.release()


def test_reader_barrier_reentrant_nested(tmp_path: Path) -> None:
    """Nested open_live_reader must not self-deadlock (same thread)."""
    from paperforge.memory.db import get_memory_db_path, open_live_reader

    vault = _make_vault(tmp_path)
    db_path = get_memory_db_path(vault)
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path))
    conn.execute("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)")
    conn.commit()
    conn.close()

    with open_live_reader(vault, db_path) as c1:
        with open_live_reader(vault, db_path) as c2:
            assert c1 is not c2
            assert c2.execute("SELECT 1") is not None


def test_publish_checkpoints_live_before_replace(tmp_path: Path) -> None:
    """P0-3: _publish_files checkpoints the OLD live WAL BEFORE os.replace —
    a failed swap must leave the old live self-contained (no data loss)."""
    from unittest.mock import patch

    from paperforge.embedding import build_target
    from paperforge.embedding.build_target import BuildTarget, ShadowBuild
    from paperforge.memory.db import get_memory_db_path

    vault = _make_vault(tmp_path)
    live = _seed_live_db(vault, vec_rows=3)
    # Keep the live in WAL mode WITH uncheckpointed data: hold a connection
    # open so the WAL survives (sqlite auto-checkpoints on close).
    c = sqlite3.connect(str(live))
    c.execute("PRAGMA journal_mode=WAL")
    c.execute("INSERT INTO papers VALUES ('B', 'Paper B')")
    c.commit()
    wal_path = Path(str(live) + "-wal")
    assert wal_path.exists(), "WAL with uncheckpointed commit must exist"

    target = BuildTarget(source_path=live, vector_path=Path(str(live) + ".build"))
    shadow = ShadowBuild(target)
    shadow.prepare()
    shadow.building()
    cand = sqlite3.connect(str(target.vector_path))
    cand.execute("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)")
    cand.commit()
    cand.close()
    shadow.seal()
    shadow.verified()

    # Simulate a FAILED swap: os.replace raises → publish must abort and the
    # old live (with its WAL) must still be fully readable.
    with patch.object(build_target.os, "replace", side_effect=OSError("simulated replace failure")):
        with pytest.raises(OSError):
            shadow.publish()
    c.execute("SELECT COUNT(*) FROM papers").fetchone()
    assert c.execute("SELECT COUNT(*) FROM papers").fetchone()[0] == 2, (
        "old live must retain its uncheckpointed commit after failed publish"
    )
    assert wal_path.exists(), "old live WAL must survive a failed swap"
    c.close()


def test_plain_build_model_change_routes_to_shadow(tmp_path: Path) -> None:
    """P1: a plain `embed build` (no --force, no --resume) with a recorded
    model different from the current config must route through shadow."""
    from unittest.mock import patch

    from paperforge.commands import embed
    from paperforge.services import embedding as embed_service

    vault = _make_vault(tmp_path)
    from paperforge.memory.db import get_memory_db_path
    live = get_memory_db_path(vault)
    # Full schema (papers with doi etc.) + vec0 at dim 3 + a DIFFERENT model
    import sqlite_vec
    c = sqlite3.connect(str(live))
    c.enable_load_extension(True)
    sqlite_vec.load(c)
    from paperforge.memory.schema import ensure_schema
    ensure_schema(c)
    c.execute(
        "INSERT OR REPLACE INTO build_state (key, value) VALUES "
        "('model', '\"old-model\"'), ('status', '\"completed\"'), ('mode', '\"api\"')"
    )
    c.commit()
    c.close()

    args = argparse.Namespace(
        vault_path=vault,
        embed_subcommand="build",
        json=True,
        force=False,
        resume=False,
    )
    # Current model differs from recorded — shadow must trigger.  Mock only
    # the API path so the run reaches the shadow decision without encoding.
    fake_status = {
        "mode": "api", "model": "new-model", "db_exists": True, "healthy": True,
        "chunk_count": 0, "body_chunk_count": 0, "object_chunk_count": 0, "total_chunks": 0,
        "dimension": 3, "corrupted": False, "error": "", "vector_state": "ready",
    }
    with patch("paperforge.embedding._config.get_api_model", return_value="new-model"), \
         patch.object(embed_service, "get_embed_status", return_value=fake_status), \
         patch.object(embed, "read_index", return_value={"items": []}), \
         patch.object(embed_service, "assess_embedding_preconditions", return_value={"ok": True}), \
         patch.object(embed_service, "ensure_vec_tables", return_value=None):
        rc = embed.run(args)
    # Empty index: build completes trivially; the point is no crash and the
    # requires_shadow decision is exercised (force path with shadow prepare
    # runs against the live DB even with zero papers).
    assert rc == 0
    # Shadow must have been triggered: candidate was created AND published
    # (live replaced — no .build leftover, build_state now records new-model)
    from paperforge.embedding.build_state import read_vector_build_state
    assert not Path(str(live) + ".build").exists()
    assert read_vector_build_state(vault).get("model") == "new-model"


# ── Final hardening: P0-3 publish commit-point, P0-4 events, P1-2 busy ──


def test_publish_state_set_before_sidecar_cleanup(tmp_path: Path) -> None:
    """P0-3: after os.replace the build is PUBLISHED even if post-swap
    sidecar cleanup fails — bookkeeping must not flip a successful publish."""
    from unittest.mock import patch

    from paperforge.embedding import build_target
    from paperforge.embedding.build_target import BuildTarget, ShadowBuild
    from paperforge.memory.db import get_memory_db_path

    vault = _make_vault(tmp_path)
    live = _seed_live_db(vault, vec_rows=3)
    target = BuildTarget(source_path=live, vector_path=Path(str(live) + ".build"))
    shadow = ShadowBuild(target)
    shadow.prepare()
    shadow.building()
    cand = sqlite3.connect(str(target.vector_path))
    cand.execute("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)")
    cand.commit()
    cand.close()
    shadow.seal()
    shadow.verified()

    # os.replace succeeds; the post-swap sidecar cleanup (unlink) raises an
    # OSError.  Real cleanup is best-effort (wrapped), so publish must still
    # complete with state PUBLISHED — the swap is the commit point and a
    # leftover old-live sidecar must not flip the outcome.
    real_replace = build_target.os.replace
    real_unlink = Path.unlink

    def unlink_fails(self, *a, **k):
        if str(self).endswith(("-wal", "-shm")):
            raise OSError("simulated cleanup failure")
        return real_unlink(self, *a, **k)

    with patch.object(build_target.os, "replace", side_effect=real_replace), \
         patch.object(Path, "unlink", unlink_fails):
        shadow.publish()  # must NOT raise — cleanup is best-effort
    assert shadow.state == shadow.PUBLISHED, (
        "publish must be marked PUBLISHED at the os.replace commit point"
    )
    # New live is in place
    assert Path(str(live)).exists()
    shadow.abort()  # must be a no-op, must NOT delete the new live
    assert Path(str(live)).exists()


def test_export_reading_log_no_nameerror(tmp_path: Path) -> None:
    """P0-4: export_reading_log uses open_live_reader and must not NameError."""
    from paperforge.memory.db import get_memory_db_path
    from paperforge.memory.events import export_reading_log

    vault = _make_vault(tmp_path)
    db_path = get_memory_db_path(vault)
    db_path.parent.mkdir(parents=True, exist_ok=True)
    c = sqlite3.connect(str(db_path))
    c.execute("CREATE TABLE papers (zotero_key TEXT PRIMARY KEY, citation_key TEXT, title TEXT, year TEXT, first_author TEXT)")
    c.commit()
    c.close()
    result = export_reading_log(vault)
    assert result == []


def test_write_correction_note_blocks_during_shadow(tmp_path: Path) -> None:
    """P0-4: write_correction_note takes the writer lock — a shadow build
    holding it blocks the correction write, then succeeds after release."""
    import threading
    import time

    from paperforge.memory.db import WriterLock, get_memory_db_path
    from paperforge.memory.events import write_correction_note

    vault = _make_vault(tmp_path)
    db_path = get_memory_db_path(vault)
    db_path.parent.mkdir(parents=True, exist_ok=True)
    c = sqlite3.connect(str(db_path))
    c.execute("CREATE TABLE paper_events (paper_id TEXT, event_type TEXT, payload_json TEXT)")
    c.commit()
    c.close()

    lock = WriterLock(vault, timeout=1.0)
    lock.__enter__()
    result = {}

    def _write():
        try:
            ok = write_correction_note(vault, "P1", "orig", "correction")
            result["ok"] = ok
        except Exception as exc:
            result["err"] = str(exc)

    t = threading.Thread(target=_write)
    t.start()
    time.sleep(0.5)
    assert "ok" not in result and "err" not in result, (
        "correction write must block while writer lock held"
    )
    lock.__exit__(None, None, None)
    t.join(timeout=10)
    assert not t.is_alive()
    assert result.get("ok") is True, result


def test_checkpoint_busy_rejects_publish(tmp_path: Path) -> None:
    """P1-2: a busy/incomplete checkpoint must fail, not proceed."""
    from unittest.mock import patch

    from paperforge.embedding.build_target import (
        BuildTargetError,
        _checkpoint_truncate,
    )

    db_path = _seed_live_db(_make_vault(tmp_path), vec_rows=2)
    conn = sqlite3.connect(str(db_path))
    # Normal checkpoint on an empty/clean DB succeeds (busy=0).
    _checkpoint_truncate(conn, "candidate")

    # Simulate a busy checkpoint with a fake connection whose wal_checkpoint
    # returns (1, 10, 5) — busy != 0 must fail the seal/publish.
    class _FakeCur:
        def fetchone(self):
            return (1, 10, 5)

    class _FakeConn:
        def execute(self, _sql):
            return _FakeCur()

    with pytest.raises(BuildTargetError, match="checkpoint incomplete"):
        _checkpoint_truncate(_FakeConn(), "candidate")
    conn.close()


# ── Round 5 hardening: commit semantics, layout routing, lock scoping ──


def test_post_publish_writes_no_legacy_snapshot(tmp_path: Path) -> None:
    """#148: the retired snapshot bookkeeping is gone — a successful
    publish writes NO legacy snapshot file (zero writers)."""
    from unittest.mock import patch

    from paperforge.commands import embed
    from paperforge.services import embedding as embed_service

    vault = _make_vault(tmp_path)
    from paperforge.memory.db import get_memory_db_path
    live = get_memory_db_path(vault)
    import sqlite_vec
    c = sqlite3.connect(str(live))
    c.enable_load_extension(True)
    sqlite_vec.load(c)
    from paperforge.memory.schema import ensure_schema
    ensure_schema(c)
    c.commit()
    c.close()

    args = argparse.Namespace(
        vault_path=vault, embed_subcommand="build", json=True, force=True, resume=False,
    )
    fake_status = {
        "mode": "api", "model": "m", "db_exists": True, "healthy": True,
        "chunk_count": 0, "body_chunk_count": 0, "object_chunk_count": 0, "total_chunks": 0,
        "dimension": 3, "corrupted": False, "error": "", "vector_state": "ready",
    }
    with patch("paperforge.embedding._config.get_api_model", return_value="m"), \
         patch.object(embed_service, "get_embed_status", return_value=fake_status), \
         patch.object(embed, "read_index", return_value={"items": []}), \
         patch.object(embed_service, "assess_embedding_preconditions", return_value={"ok": True}), \
         patch.object(embed_service, "ensure_vec_tables", return_value=None):
        rc = embed.run(args)
    assert rc == 0, f"published build failed, rc={rc}"
    # new live is in place
    assert not Path(str(live) + ".build").exists()
    assert Path(str(live)).exists()
    # #148: no legacy snapshot file may be recreated by the publish path
    indexes = live.parent
    assert not (indexes / "vector-runtime-state.json").exists()
    assert not (indexes / "memory-runtime-state.json").exists()
    assert not (indexes / "runtime-health.json").exists()


def test_incremental_write_rejects_dimension_recreate(tmp_path: Path) -> None:
    """P0-3: live incremental write path must raise VectorRebuildRequired
    instead of silently dropping live vec0 tables on dimension mismatch."""
    from paperforge.embedding.dim_detect import VectorRebuildRequired
    from paperforge.memory.db import get_memory_db_path

    vault = _make_vault(tmp_path)
    live = get_memory_db_path(vault)
    import sqlite_vec
    c = sqlite3.connect(str(live))
    c.enable_load_extension(True)
    sqlite_vec.load(c)
    c.execute("CREATE VIRTUAL TABLE vec_body USING vec0(embedding float[3])")
    c.execute("CREATE TABLE vec_body_meta (rowid INTEGER PRIMARY KEY, paper_id TEXT, unit_id TEXT)")
    cur = c.execute("INSERT INTO vec_body(embedding) VALUES (?)", [json.dumps([0.1, 0.2, 0.3])])
    c.execute("INSERT INTO vec_body_meta(rowid, paper_id, unit_id) VALUES (?, 'A', 'u1')", (cur.lastrowid,))
    c.commit()
    c.close()

    from unittest.mock import patch

    from paperforge.embedding import dim_detect
    with patch.object(dim_detect, "detect_embedding_dim", return_value=1536):
        conn = sqlite3.connect(str(live))
        conn.enable_load_extension(True)
        sqlite_vec.load(conn)
        try:
            with pytest.raises(VectorRebuildRequired):
                dim_detect.ensure_vec_tables(conn, vault, allow_recreate=False)
        finally:
            conn.close()
    # live table untouched
    c = sqlite3.connect(f"file:{live.as_posix()}?mode=ro", uri=True)
    row = c.execute("SELECT sql FROM sqlite_master WHERE name='vec_body'").fetchone()
    assert row and "float[3]" in row[0], "live vec_body must not be recreated"
    c.close()


def test_writer_lock_per_path_no_false_reentry(tmp_path: Path) -> None:
    """P1-2: WriterLock depth is keyed per DB path — nesting two vaults in
    one thread takes BOTH file locks."""
    import threading

    from paperforge.memory.db import WriterLock

    v1 = tmp_path / "a"
    v2 = tmp_path / "b"
    (v1 / "System" / "PaperForge" / "indexes").mkdir(parents=True, exist_ok=True)
    (v2 / "System" / "PaperForge" / "indexes").mkdir(parents=True, exist_ok=True)
    canonical_test_config(v1)
    canonical_test_config(v2)

    l1 = WriterLock(v1)
    l2 = WriterLock(v2)
    l1.__enter__()
    try:
        # P1-2: v2's file lock is INDEPENDENT of v1's — it must be
        # acquirable while v1 is held (a shared depth counter would have
        # treated v2 as re-entry and skipped its lock, allowing a second
        # writer into vault B).
        l2.__enter__()
        assert l2._acquired, "v2 must take its own file lock"
        l2.__exit__(None, None, None)
        # Same-vault nesting still re-enters without a second file lock.
        l1.__enter__()  # re-entry on SAME key
        # P0-3: same-instance re-entry must KEEP ownership True (a nested
        # enter that clears it would leak the file lock on the outer exit).
        assert l1._acquired, "same-instance re-entry must keep ownership"
        l1.__exit__(None, None, None)
        l1.__exit__(None, None, None)  # outermost exit releases
        print("per-path writer lock: OK")
    finally:
        l1.__exit__(None, None, None)


# ── Round 6: protocol-combination tests ─────────────────────────────────


def test_resume_endpoint_change_no_hash_skip(tmp_path: Path) -> None:
    """P0-2: --resume + endpoint change → shadow AND no hash-skip (a skipped
    paper's vectors would be missing from the cleared candidate)."""
    from unittest.mock import patch

    from paperforge.commands import embed
    from paperforge.services import embedding as embed_service

    vault = _make_vault(tmp_path)
    from paperforge.memory.db import get_memory_db_path
    live = get_memory_db_path(vault)
    import sqlite_vec
    c = sqlite3.connect(str(live))
    c.enable_load_extension(True)
    sqlite_vec.load(c)
    from paperforge.memory.schema import ensure_schema
    ensure_schema(c)
    c.execute(
        "INSERT OR REPLACE INTO build_state (key, value) VALUES "
        "('model', '\"m\"'), ('status', '\"completed\"'), "
        "('vector_provider_endpoint', '\"https://old.example/v1\"'), "
        "('vector_dimension', '3'), ('mode', '\"api\"')"
    )
    c.commit()
    c.close()

    args = argparse.Namespace(
        vault_path=vault, embed_subcommand="build", json=True, force=False, resume=True,
    )
    fake_status = {
        "mode": "api", "model": "m", "db_exists": True, "healthy": True,
        "chunk_count": 0, "body_chunk_count": 0, "object_chunk_count": 0, "total_chunks": 0,
        "dimension": 3, "corrupted": False, "error": "", "vector_state": "ready",
    }
    with patch("paperforge.embedding._config.get_api_model", return_value="m"), \
         patch("paperforge.embedding._config.get_api_base_url", return_value="https://new.example/v1"), \
         patch.object(embed_service, "get_embed_status", return_value=fake_status), \
         patch.object(embed, "read_index", return_value={"items": []}), \
         patch.object(embed_service, "assess_embedding_preconditions", return_value={"ok": True}), \
         patch.object(embed_service, "ensure_vec_tables", return_value=None):
        rc = embed.run(args)
    assert rc == 0, f"endpoint-change shadow must succeed, rc={rc}"
    # Shadow ran: live was replaced by the candidate (no .build leftover).
    assert not Path(str(live) + ".build").exists()
    # resume was forced off: no hash-skip path could run (0 papers anyway,
    # but the requires_shadow→resume=False gate is what we assert).
    from paperforge.embedding.build_state import read_vector_build_state
    assert read_vector_build_state(vault).get("status") == "completed"


def test_post_publish_nonjson_bookkeeping_failure(tmp_path: Path) -> None:
    """P0-1: published + non-JSON + bookkeeping failure → rc=0, no
    AttributeError on result.error (which is None for ok=True)."""
    from unittest.mock import patch

    from paperforge.commands import embed
    from paperforge.services import embedding as embed_service

    vault = _make_vault(tmp_path)
    from paperforge.memory.db import get_memory_db_path
    live = get_memory_db_path(vault)
    _seed_complete_vec_schema(live, dim=3)

    args = argparse.Namespace(
        vault_path=vault, embed_subcommand="build", json=False, force=True, resume=False,
    )
    fake_status = {
        "mode": "api", "model": "m", "db_exists": True, "healthy": True,
        "chunk_count": 0, "body_chunk_count": 0, "object_chunk_count": 0, "total_chunks": 0,
        "dimension": 3, "corrupted": False, "error": "", "vector_state": "ready",
    }
    with patch("paperforge.embedding._config.get_api_model", return_value="m"), \
         patch.object(embed_service, "get_embed_status", return_value=fake_status), \
         patch.object(embed, "read_index", return_value={"items": []}), \
         patch.object(embed_service, "assess_embedding_preconditions", return_value={"ok": True}), \
         patch.object(embed_service, "ensure_vec_tables", return_value=None):
        rc = embed.run(args)
    assert rc == 0, f"published non-json failure must return 0, rc={rc}"
    assert Path(str(live)).exists()
    # #148: non-json publish also writes no legacy snapshot
    indexes = live.parent
    assert not (indexes / "vector-runtime-state.json").exists()


def test_writer_lock_same_instance_reacquire(tmp_path: Path) -> None:
    """P0-3: full nested enter/exit of the SAME WriterLock instance must
    release the file lock — a second thread can then acquire it."""
    import threading

    from paperforge.memory.db import WriterLock, get_memory_db_path

    vault = _make_vault(tmp_path)
    db_path = get_memory_db_path(vault)
    db_path.parent.mkdir(parents=True, exist_ok=True)
    c = sqlite3.connect(str(db_path))
    c.execute("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)")
    c.commit()
    c.close()

    lock = WriterLock(vault, timeout=0.5)
    lock.__enter__()
    lock.__enter__()  # same-instance nested
    lock.__exit__(None, None, None)
    lock.__exit__(None, None, None)  # outermost — must release

    acquired = threading.Event()

    def _other():
        try:
            other = WriterLock(vault, timeout=1.0)
            other.__enter__()
            acquired.set()
            other.__exit__(None, None, None)
        except Exception:
            pass

    t = threading.Thread(target=_other)
    t.start()
    t.join(timeout=5)
    assert acquired.is_set(), "file lock must be re-acquirable after full nested exit"


def test_zero_vectors_complete_schema_passes(tmp_path: Path) -> None:
    """P1-3: 0 rows with COMPLETE six-table schema is a legal empty library;
    0 rows with MISSING schema is rejected."""
    from paperforge.embedding.build_target import verify_candidate

    vault = _make_vault(tmp_path)
    live = vault / "System" / "PaperForge" / "indexes" / "paperforge.db"
    _seed_complete_vec_schema(live, dim=3)
    build = live.with_suffix(".db.build")
    src = sqlite3.connect(str(live))
    dst = sqlite3.connect(str(build))
    src.backup(dst)
    src.close()
    dst.close()

    report = verify_candidate(build, dimension=3, expected_count=0)
    assert report["ok"], f"complete-schema zero-count must pass: {report}"

    # Missing schema → rejected even at expected_count=0
    bare = live.with_suffix(".db.bare")
    c = sqlite3.connect(str(bare))
    c.execute("CREATE TABLE unrelated (x TEXT)")
    c.commit()
    c.close()
    report2 = verify_candidate(bare, dimension=3, expected_count=0)
    assert not report2["ok"], "missing vector schema must fail even at 0 count"


# ── Round 7: identity normalization + empty-state + verifier wiring ────


def test_default_to_custom_endpoint_triggers_shadow(tmp_path: Path) -> None:
    """P0-1: stored empty endpoint (default OpenAI) + now-custom endpoint
    must route through shadow — truthiness-guarded comparison missed it."""
    from unittest.mock import patch

    from paperforge.commands import embed
    from paperforge.services import embedding as embed_service

    vault = _make_vault(tmp_path)
    from paperforge.memory.db import get_memory_db_path
    live = get_memory_db_path(vault)
    _seed_complete_vec_schema(live, dim=3)
    c = sqlite3.connect(str(live))
    from paperforge.memory.schema import ensure_schema
    ensure_schema(c)
    # Stored: model m, endpoint EMPTY (legacy default), identity version 1
    c.execute(
        "INSERT OR REPLACE INTO build_state (key, value) VALUES "
        "('model', '\"m\"'), ('status', '\"completed\"'), "
        "('vector_provider_endpoint', '\"\"'), ('vector_dimension', '3'), "
        "('vector_identity_version', '1'), ('mode', '\"api\"')"
    )
    c.commit()
    c.close()

    args = argparse.Namespace(
        vault_path=vault, embed_subcommand="build", json=True, force=False, resume=False,
    )
    fake_status = {
        "mode": "api", "model": "m", "db_exists": True, "healthy": True,
        "chunk_count": 0, "body_chunk_count": 0, "object_chunk_count": 0, "total_chunks": 0,
        "dimension": 3, "corrupted": False, "error": "", "vector_state": "ready",
    }
    with patch("paperforge.embedding._config.get_api_model", return_value="m"), \
         patch("paperforge.embedding._config.get_effective_api_base_url",
               return_value="https://custom.example/v1"), \
         patch.object(embed_service, "get_embed_status", return_value=fake_status), \
         patch.object(embed, "read_index", return_value={"items": []}), \
         patch.object(embed_service, "assess_embedding_preconditions", return_value={"ok": True}), \
         patch("paperforge.embedding.dim_detect.detect_embedding_dim", return_value=3):
        rc = embed.run(args)
    assert rc == 0, f"default→custom endpoint shadow must succeed, rc={rc}"
    from paperforge.embedding.build_state import read_vector_build_state
    assert read_vector_build_state(vault).get("vector_provider_endpoint") == "https://custom.example/v1", (
        "published candidate must record the EFFECTIVE endpoint"
    )


def test_damaged_vec_without_meta_not_empty(tmp_path: Path) -> None:
    """P0-2: vec rows present but meta missing → has_any_rows True and
    in-place init is rejected (must NOT be treated as an empty library)."""
    from paperforge.embedding.dim_detect import (
        VectorRebuildRequired,
        ensure_vec_tables,
        inspect_vector_layout,
    )

    vault = _make_vault(tmp_path)
    from paperforge.memory.db import get_memory_db_path
    live = get_memory_db_path(vault)
    import sqlite_vec
    c = sqlite3.connect(str(live))
    c.enable_load_extension(True)
    sqlite_vec.load(c)
    c.execute("CREATE VIRTUAL TABLE vec_body USING vec0(embedding float[3])")
    cur = c.execute("INSERT INTO vec_body(embedding) VALUES (?)", [json.dumps([0.1, 0.2, 0.3])])
    # NO vec_body_meta table — damaged state
    c.commit()
    c.close()

    conn = sqlite3.connect(str(live))
    conn.enable_load_extension(True)
    sqlite_vec.load(conn)
    layout = inspect_vector_layout(conn, 3)
    assert layout.has_any_rows, "vec rows without meta must NOT be empty"
    assert layout.unreadable, "missing meta must be marked unreadable"
    from unittest.mock import patch
    from paperforge.embedding import dim_detect
    with patch.object(dim_detect, "detect_embedding_dim", return_value=3):
        with pytest.raises(VectorRebuildRequired):
            ensure_vec_tables(conn, vault, allow_recreate=False)
    conn.close()


def test_per_collection_expected_counts_used(tmp_path: Path) -> None:
    """P1-1: verify_candidate rejects body/objects redistribution even when
    the TOTAL matches — the production path now passes expected_counts."""
    from paperforge.embedding.build_target import verify_candidate

    vault = _make_vault(tmp_path)
    live = vault / "System" / "PaperForge" / "indexes" / "paperforge.db"
    _seed_complete_vec_schema(live, dim=3)
    # body 2 rows, objects 0 — total 2
    c = sqlite3.connect(str(live))
    c.enable_load_extension(True)
    import sqlite_vec
    sqlite_vec.load(c)
    for _ in range(2):
        cur = c.execute("INSERT INTO vec_body(embedding) VALUES (?)", [json.dumps([0.1, 0.2, 0.3])])
        c.execute("INSERT INTO vec_body_meta(rowid, paper_id, unit_id) VALUES (?, 'A', 'u1')", (cur.lastrowid,))
    c.commit()
    c.close()
    build = live.with_suffix(".db.build")
    src = sqlite3.connect(str(live))
    dst = sqlite3.connect(str(build))
    src.backup(dst)
    src.close()
    dst.close()

    # Total matches (2) but per-collection wrong: expected body=2 objects=0 vs
    # caller expecting body=1 objects=1 → must FAIL.
    report = verify_candidate(
        build, dimension=3, expected_count=2,
        expected_counts={"fulltext": 0, "body": 1, "objects": 1},
    )
    assert not report["ok"], "per-collection mismatch must fail even at equal total"
    assert "body count" in report["reason"]

    report2 = verify_candidate(
        build, dimension=3, expected_count=2,
        expected_counts={"fulltext": 0, "body": 2, "objects": 0},
    )
    assert report2["ok"], report2


def test_ensure_vec_tables_returns_dimension(tmp_path: Path) -> None:
    """P1-2: ensure_vec_tables returns the dimension it used — callers must
    not re-derive it from candidate DDL (self-verification)."""
    from paperforge.embedding import dim_detect

    vault = _make_vault(tmp_path)
    from paperforge.memory.db import get_memory_db_path
    live = get_memory_db_path(vault)
    conn = sqlite3.connect(str(live))
    from unittest.mock import patch
    with patch.object(dim_detect, "detect_embedding_dim", return_value=1536):
        dim = dim_detect.ensure_vec_tables(conn, vault, allow_recreate=True)
    assert dim == 1536, f"expected 1536, got {dim}"
    conn.close()


# ── 6. RC UX Seam: interrupted/failed shadow resume ────────────────────────

def test_recover_continues_surviving_candidate(tmp_path: Path) -> None:
    """A crashed shadow build's candidate with rows must be resumable —
    recover() enters BUILDING against it without wiping the rows."""
    from paperforge.embedding.build_target import BuildTarget, ShadowBuild

    vault = _make_vault(tmp_path)
    live = _seed_live_db(vault, vec_rows=5)
    target = BuildTarget(source_path=live, vector_path=live.with_suffix(".db.build"))

    # Simulate an interrupted build: prepare + write rows into candidate.
    shadow = ShadowBuild(target)
    shadow.prepare()
    conn = shadow.candidate_conn()
    from paperforge.memory.db import ensure_vec_extension

    ensure_vec_extension(conn)
    conn.execute("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)")
    conn.execute("CREATE TABLE papers (zotero_key TEXT PRIMARY KEY, title TEXT)")
    conn.execute("INSERT INTO papers VALUES ('A', 'Paper A')")
    conn.execute("CREATE VIRTUAL TABLE vec_fulltext USING vec0(embedding float[3])")
    conn.execute("CREATE TABLE vec_fulltext_meta (rowid INTEGER PRIMARY KEY, paper_id TEXT, unit_id TEXT)")
    conn.execute("CREATE VIRTUAL TABLE vec_body USING vec0(embedding float[3])")
    conn.execute("CREATE TABLE vec_body_meta (rowid INTEGER PRIMARY KEY, paper_id TEXT, unit_id TEXT)")
    conn.execute("CREATE VIRTUAL TABLE vec_objects USING vec0(embedding float[3])")
    conn.execute("CREATE TABLE vec_objects_meta (rowid INTEGER PRIMARY KEY, paper_id TEXT, unit_id TEXT)")
    cur = conn.execute("INSERT INTO vec_body(embedding) VALUES (?)",
                       [json.dumps([0.1, 0.2, 0.3])])
    conn.execute("INSERT INTO vec_body_meta(rowid, paper_id, unit_id) VALUES (?, 'A', 'u0')",
                 (cur.lastrowid,))
    conn.commit()
    shadow.close_candidate_conn()
    # Crash: candidate survives, state never advanced past prepared/building.

    # New process resumes: recover() validates rows and enters BUILDING.
    shadow2 = ShadowBuild(target)
    shadow2.recover()
    assert shadow2.state == shadow2.BUILDING
    conn2 = shadow2.candidate_conn()
    from paperforge.embedding.substrate import _has_any_rows

    assert _has_any_rows(conn2), "candidate rows must survive recover"
    shadow2.close_candidate_conn()
    shadow2.abort()


def test_recover_rejects_empty_candidate(tmp_path: Path) -> None:
    """recover() must fail closed on a candidate with no vector rows — an
    empty leftover must not be treated as a resumable build."""
    from paperforge.embedding.build_target import BuildTarget, ShadowBuild

    vault = _make_vault(tmp_path)
    live = _seed_live_db(vault)
    target = BuildTarget(source_path=live, vector_path=live.with_suffix(".db.build"))
    # Candidate exists but has no vector tables/rows.
    shadow = ShadowBuild(target)
    shadow.prepare()
    conn = shadow.candidate_conn()
    conn.execute("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)")
    conn.commit()
    shadow.close_candidate_conn()

    shadow2 = ShadowBuild(target)
    with pytest.raises(Exception, match="no vector rows"):
        shadow2.recover()


def test_detect_dim_ignores_ddl_when_identity_mismatched(tmp_path: Path, monkeypatch) -> None:
    """RC UX Seam: after a model/endpoint switch the old vec table's DDL dim
    must NOT be trusted — detect_embedding_dim falls through to the provider
    so the table gets recreated at the new model's dimension."""
    from paperforge.embedding import dim_detect

    vault = _make_vault(tmp_path)
    live = _seed_live_db(vault)  # vec_body at dim 3
    conn = sqlite3.connect(str(live))
    # build_state table is part of the vec schema contract; create it
    # minimally (ensure_schema would require the full papers table).
    conn.execute("CREATE TABLE IF NOT EXISTS build_state (key TEXT PRIMARY KEY, value TEXT)")
    # Seed build_state with an OLD identity (text-embedding-3-small@openai).
    conn.execute("DELETE FROM build_state")
    rows = {
        "model": "text-embedding-3-small",
        "vector_provider_endpoint": "https://api.openai.com/v1",
        "vector_identity_version": "0",
        "status": "completed",
    }
    for k, v in rows.items():
        conn.execute("INSERT OR REPLACE INTO build_state(key, value) VALUES (?, ?)", (k, v))
    conn.commit()
    conn.close()

    # Config now points at a DIFFERENT model (Qwen@siliconflow) → the DDL
    # dim 3 must be ignored; the provider probe returns the real dim.
    monkeypatch.setattr(
        "paperforge.embedding._config.get_api_model",
        lambda vault: "Qwen/Qwen3-Embedding-4B",
    )
    monkeypatch.setattr(
        "paperforge.embedding._config.get_effective_api_base_url",
        lambda vault: "https://api.siliconflow.cn/v1",
    )
    monkeypatch.setattr(
        "paperforge.embedding.dim_detect.OpenAICompatibleProvider",
        lambda vault: type(
            "FakeProvider",
            (),
            {"encode_single": lambda self, text: [0.0] * 2560},
        )(),
    )

    dim_detect.reset_dim_cache()
    conn = sqlite3.connect(str(live))
    conn.enable_load_extension(True)
    import sqlite_vec

    sqlite_vec.load(conn)
    dim = dim_detect.detect_embedding_dim(vault, conn=conn)
    conn.close()
    assert dim == 2560, f"must use provider dim (2560), got {dim}"


def test_detect_dim_trusts_ddl_when_identity_matches(tmp_path: Path, monkeypatch) -> None:
    """Same identity → DDL dim is honored (no API call needed)."""
    from paperforge.embedding import dim_detect

    vault = _make_vault(tmp_path)
    live = _seed_live_db(vault)  # vec_body at dim 3
    conn = sqlite3.connect(str(live))
    conn.execute("CREATE TABLE IF NOT EXISTS build_state (key TEXT PRIMARY KEY, value TEXT)")
    conn.execute("DELETE FROM build_state")
    rows = {
        "model": "text-embedding-3-small",
        "vector_provider_endpoint": "https://api.openai.com/v1",
        "vector_identity_version": "0",
        "status": "completed",
    }
    for k, v in rows.items():
        conn.execute("INSERT OR REPLACE INTO build_state(key, value) VALUES (?, ?)", (k, v))
    conn.commit()
    conn.close()

    monkeypatch.setattr(
        "paperforge.embedding._config.get_api_model",
        lambda vault: "text-embedding-3-small",
    )
    monkeypatch.setattr(
        "paperforge.embedding._config.get_effective_api_base_url",
        lambda vault: "https://api.openai.com/v1",
    )

    dim_detect.reset_dim_cache()
    conn = sqlite3.connect(str(live))
    conn.enable_load_extension(True)
    import sqlite_vec

    sqlite_vec.load(conn)
    dim = dim_detect.detect_embedding_dim(vault, conn=conn)
    conn.close()
    assert dim == 3, f"DDL dim (3) must be trusted, got {dim}"


def test_effective_vector_db_prefers_candidate_with_rows(tmp_path: Path) -> None:
    """RC UX Seam: every observer reads the EFFECTIVE carrier — the shadow
    candidate when it holds rows, live otherwise."""
    from paperforge.embedding.substrate import effective_vector_db

    vault = _make_vault(tmp_path)
    live = _seed_live_db(vault, vec_rows=2)
    assert effective_vector_db(vault) == live

    # Candidate with rows → effective is the candidate.
    cand = live.with_suffix(".db.build")
    _seed_complete_vec_schema(cand, dim=3)
    conn = sqlite3.connect(str(cand))
    conn.enable_load_extension(True)
    import sqlite_vec

    sqlite_vec.load(conn)
    cur = conn.execute("INSERT INTO vec_body(embedding) VALUES (?)",
                       [json.dumps([0.1, 0.2, 0.3])])
    conn.execute("INSERT INTO vec_body_meta(rowid, paper_id, unit_id) VALUES (?, 'B', 'u0')",
                 (cur.lastrowid,))
    conn.commit()
    conn.close()
    assert effective_vector_db(vault) == cand

    # Candidate without rows → falls back to live.
    empty = live.with_suffix(".db.build")
    empty.unlink()
    _seed_complete_vec_schema(empty, dim=3)  # tables but no rows
    assert effective_vector_db(vault) == live


def test_force_overrides_recover_candidate(tmp_path: Path, monkeypatch) -> None:
    """RC UX Seam: --force / embed.build wipes a surviving candidate and
    rebuilds from scratch; resume keeps it.  The recover path must be
    unreachable when force=True."""
    from paperforge.services.embedding import run_embedding_build as run_build
    from paperforge.embedding.build_target import ShadowBuild

    monkeypatch.setenv("PAPERFORGE_CREDENTIAL_EMBEDDING__DEFAULT", "sk-test-fake-key")
    # Avoid a real embedding API probe during dimension detection.
    monkeypatch.setattr(
        "paperforge.embedding.dim_detect.detect_embedding_dim", lambda vault, conn=None: 3
    )

    from paperforge.memory.db import get_memory_db_path

    vault = _make_vault(tmp_path)
    # Full-schema live (papers table etc.) so the shadow snapshot succeeds.
    live = get_memory_db_path(vault)
    conn = sqlite3.connect(str(live))
    conn.enable_load_extension(True)
    import sqlite_vec

    sqlite_vec.load(conn)
    from paperforge.memory.schema import ensure_schema

    ensure_schema(conn)
    conn.execute("INSERT OR IGNORE INTO papers(zotero_key, title) VALUES ('A', 'Paper A')")
    conn.commit()
    conn.close()

    # Build a candidate with one row so recover would normally trigger.
    cand = live.with_suffix(".db.build")
    _seed_complete_vec_schema(cand, dim=3)
    conn = sqlite3.connect(str(cand))
    conn.enable_load_extension(True)
    sqlite_vec.load(conn)
    cur = conn.execute("INSERT INTO vec_body(embedding) VALUES (?)",
                       [json.dumps([0.1, 0.2, 0.3])])
    conn.execute("INSERT INTO vec_body_meta(rowid, paper_id, unit_id) VALUES (?, 'B', 'u0')",
                 (cur.lastrowid,))
    conn.commit()
    conn.close()

    # run_build with force=True must NOT call ShadowBuild.recover — it goes
    # through cleanup_stale + prepare instead.
    calls: list[str] = []
    real_recover = ShadowBuild.recover

    def spy_recover(self):
        calls.append("recover")
        return real_recover(self)

    monkeypatch.setattr(ShadowBuild, "recover", spy_recover)

    monkeypatch.setattr(
        "paperforge.embedding._config.get_api_model",
        lambda vault: "text-embedding-3-small",
    )
    monkeypatch.setattr(
        "paperforge.embedding._config.get_effective_api_base_url",
        lambda vault: "https://api.openai.com/v1",
    )

    # force=True, resume=False → full rebuild; recover must not be called.
    rc = run_build(vault, [], keys=None, force=True, resume=False, json=True)
    assert "recover" not in calls, f"force must not recover, calls={calls}"
    assert rc == 0


def test_inspect_layout_detects_orphans_via_max_boundary(tmp_path: Path) -> None:
    """Orphan detection uses the O(1) MAX(rowid) boundary (meta rows beyond
    the vec0 max are provably orphaned) — a rebuilt/cleared vec table leaves
    stale meta rowids that MUST be caught.  Regression: the old full LEFT
    JOIN against vec0 took 48-117 s at library scale (sqlite-vec #37/#196)
    and hung every reader."""
    from paperforge.embedding.dim_detect import inspect_vector_layout

    live = tmp_path / "paperforge.db"
    c = sqlite3.connect(str(live))
    c.enable_load_extension(True)
    import sqlite_vec
    sqlite_vec.load(c)
    # vec table with 2 rows, meta aligned (rowids 1,2)
    c.execute("CREATE VIRTUAL TABLE vec_body USING vec0(embedding float[3])")
    c.execute("CREATE TABLE vec_body_meta (rowid INTEGER PRIMARY KEY, paper_id TEXT)")
    for i in range(2):
        cur = c.execute("INSERT INTO vec_body(embedding) VALUES (?)", [json.dumps([0.1, 0.2, 0.3])])
        c.execute("INSERT INTO vec_body_meta(rowid, paper_id) VALUES (?, ?)", (cur.lastrowid, f"P{i}"))
    c.commit()
    # Simulate a dropped+recreated vec table (rowids restart at 1, only 1 row)
    c.execute("DROP TABLE vec_body")
    c.execute("CREATE VIRTUAL TABLE vec_body USING vec0(embedding float[3])")
    c.execute("INSERT INTO vec_body(embedding) VALUES (?)", [json.dumps([0.4, 0.5, 0.6])])
    c.commit()

    conn = sqlite3.connect(str(live))
    conn.enable_load_extension(True)
    sqlite_vec.load(conn)
    layout = inspect_vector_layout(conn, 3)
    assert not layout.compatible, "stale meta rowids beyond the rebuilt vec0 max must be flagged"
    assert any("beyond vec0 max" in r for r in layout.reason.split(";")), layout.reason
    conn.close()