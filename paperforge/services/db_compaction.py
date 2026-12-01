"""Safe SQLite compaction for ``paperforge.db`` (VACUUM INTO + verified swap).

Never VACUUMs in place. The flow is:
1. Acquire ``WriterLock`` (all temp-file cleanup/creation happens strictly inside the lock).
2. Run ``PRAGMA integrity_check`` on source, checkpoint WAL, and snapshot all table
   row counts + critical user-record content digests.
3. ``VACUUM INTO`` a temporary file inside the lock.
4. Verify the compacted copy: ``PRAGMA integrity_check``, exact table-set & per-table
   row-count parity across EVERY table in ``sqlite_master`` (including ``vec_*`` and
   FTS tables), plus content-digest parity on critical user/index tables.
5. Move original DB (+ WAL/SHM) into PaperForge trash (recoverable) and atomically
   ``os.replace`` the compacted copy into place.
6. If swap fails, attempt rollback and **honestly verify** whether rollback succeeded
   (never swallowing restore exceptions or claiming ``rolled_back`` when incomplete).
"""

from __future__ import annotations

import os
import sqlite3
from pathlib import Path
from typing import Any

# Do not bother compacting for less than this (bytes) or this share of the file.
MIN_RECLAIM_BYTES = 8 * 1024 * 1024
MIN_RECLAIM_PCT = 3.0

# Tables whose content checksums (row count + aggregate payload length) are verified
# in addition to full-database table row-count parity.
_DIGEST_PROBES: tuple[tuple[str, str], ...] = (
    ("papers", "SELECT COUNT(*), COALESCE(SUM(LENGTH(zotero_key) + LENGTH(COALESCE(title, ''))), 0) FROM \"papers\""),
    ("paper_annotations", "SELECT COUNT(*), COALESCE(SUM(LENGTH(COALESCE(quote, '')) + LENGTH(COALESCE(comment, ''))), 0) FROM \"paper_annotations\""),
    ("paper_memory_cards", "SELECT COUNT(*), COALESCE(SUM(LENGTH(COALESCE(content, ''))), 0) FROM \"paper_memory_cards\""),
    ("reading_log", "SELECT COUNT(*), COALESCE(SUM(LENGTH(COALESCE(note, ''))), 0) FROM \"reading_log\""),
    ("project_log", "SELECT COUNT(*), COALESCE(SUM(LENGTH(COALESCE(note, ''))), 0) FROM \"project_log\""),
    ("body_units", "SELECT COUNT(*), COALESCE(SUM(LENGTH(COALESCE(text, ''))), 0) FROM \"body_units\""),
    ("object_units", "SELECT COUNT(*), COALESCE(SUM(LENGTH(COALESCE(caption_text, ''))), 0) FROM \"object_units\""),
)

_SKIP_INTERNAL_TABLES = frozenset({"sqlite_sequence", "sqlite_stat1", "sqlite_stat2", "sqlite_stat3", "sqlite_stat4"})


def _all_table_counts(conn: sqlite3.Connection) -> dict[str, int]:
    """Count rows across every user, FTS, and sqlite-vec table in the database."""
    rows = conn.execute(
        "SELECT name, sql FROM sqlite_master WHERE type='table' ORDER BY name"
    ).fetchall()
    out: dict[str, int] = {}
    for name, sql in rows:
        tname = str(name)
        if tname in _SKIP_INTERNAL_TABLES or tname.startswith("sqlite_"):
            continue
        # Skip virtual-table FTS/vec shadow tables only if their parent virtual table
        # is unavailable; otherwise count EVERY table including vec0 shadow tables.
        try:
            out[tname] = int(conn.execute(f'SELECT COUNT(*) FROM "{tname}"').fetchone()[0])
        except sqlite3.OperationalError:
            # e.g. vec0 virtual table when sqlite-vec extension is absent in a minimal env;
            # its shadow tables (vec_*_chunks / vec_*_rowids / vec_*_vector_chunks*) are
            # normal SQLite tables and are still counted directly above.
            if sql and "VIRTUAL TABLE" in str(sql).upper():
                continue
            raise
    return out


def _content_digests(conn: sqlite3.Connection, existing_tables: set[str]) -> dict[str, list[int]]:
    """Compute lightweight content-length digests on critical user & index tables."""
    digests: dict[str, list[int]] = {}
    for tname, query in _DIGEST_PROBES:
        if tname not in existing_tables:
            continue
        try:
            row = conn.execute(query).fetchone()
            if row is not None:
                digests[tname] = [int(row[0]), int(row[1])]
        except sqlite3.OperationalError:
            # Older schema missing an optional column — fall back to row count only.
            digests[tname] = [int(conn.execute(f'SELECT COUNT(*) FROM "{tname}"').fetchone()[0]), -1]
    return digests


def _integrity_check(conn: sqlite3.Connection) -> bool:
    """Full SQLite B-tree + index integrity check."""
    rows = conn.execute("PRAGMA integrity_check").fetchall()
    return len(rows) == 1 and str(rows[0][0]).lower() == "ok"


def _unlink_temp_files(tmp: Path) -> None:
    for stale in (tmp, Path(str(tmp) + "-wal"), Path(str(tmp) + "-shm")):
        try:
            stale.unlink(missing_ok=True)
        except OSError:
            pass


def compact_database(vault: Path, *, apply: bool = False, force: bool = False) -> dict[str, Any]:
    from paperforge.memory.db import WriterLock, get_connection, get_memory_db_path
    from paperforge.services.storage_report import _db_stats
    from paperforge.worker.trash import DangerousPathError, restore_trash, trash_remove

    vault = Path(vault)
    db = get_memory_db_path(vault)
    stats = _db_stats(db)
    result: dict[str, Any] = {"applied": False, "before": stats, "reason": None}
    if not db.exists():
        result["reason"] = "database_missing"
        return result
    reclaim = int(stats.get("reclaimable_bytes", 0))
    pct = float(stats.get("reclaimable_pct", 0.0))
    worthwhile = reclaim >= MIN_RECLAIM_BYTES and pct >= MIN_RECLAIM_PCT
    result["worthwhile"] = worthwhile
    if not apply:
        result["reason"] = "dry_run"
        return result
    if not worthwhile and not force:
        result["reason"] = "below_threshold"
        return result

    tmp = db.with_name(db.name + ".compact-tmp")
    with WriterLock(vault, timeout=30):
        # All temp-file cleanup and creation happen strictly inside WriterLock.
        _unlink_temp_files(tmp)
        try:
            src = get_connection(db, read_only=False)
            try:
                if not _integrity_check(src):
                    result["reason"] = "source_integrity_failed"
                    return result
                src.execute("PRAGMA wal_checkpoint(TRUNCATE)")
                before_counts = _all_table_counts(src)
                before_digests = _content_digests(src, set(before_counts))
                src.execute(f"VACUUM INTO '{tmp.as_posix()}'")
            finally:
                src.close()

            dst = get_connection(tmp, read_only=True)
            try:
                ok = _integrity_check(dst)
                after_counts = _all_table_counts(dst)
                after_digests = _content_digests(dst, set(after_counts))
            finally:
                dst.close()

            if not ok or after_counts != before_counts or after_digests != before_digests:
                _unlink_temp_files(tmp)
                result["reason"] = "verification_failed"
                result["integrity_ok"] = ok
                result["before_counts"], result["after_counts"] = before_counts, after_counts
                result["before_digests"], result["after_digests"] = before_digests, after_digests
                return result

            engine = db.parent.parent
            moved: list[tuple[Path, dict[str, Any]]] = []
            try:
                for part in (db, Path(str(db) + "-wal"), Path(str(db) + "-shm")):
                    if part.exists():
                        rec = trash_remove(part, vault=vault, allowed_root=engine, operation="db_compaction")
                        if rec:
                            moved.append((part, rec))
                os.replace(tmp, db)
            except (OSError, DangerousPathError) as exc:
                # Honest rollback: attempt to restore every moved part, record any
                # restore failures, and verify live DB presence before claiming rolled back.
                restored_ids: list[str] = []
                rollback_errors: list[dict[str, str]] = []
                for orig_part, rec in reversed(moved):
                    tid = str(rec.get("trash_id") or "")
                    try:
                        restore_trash(vault, tid)
                        restored_ids.append(tid)
                    except Exception as rb_exc:  # noqa: BLE001 — never swallow rollback failure
                        rollback_errors.append(
                            {"trash_id": tid, "path": str(orig_part), "error": str(rb_exc)}
                        )
                _unlink_temp_files(tmp)
                db_live = db.exists()
                if db_live and not rollback_errors:
                    result["rollback_ok"] = True
                    result["restored_trash_ids"] = restored_ids
                    result["reason"] = f"swap_failed_rolled_back: {exc}"
                else:
                    result["rollback_ok"] = False
                    result["rollback_errors"] = rollback_errors
                    result["restored_trash_ids"] = restored_ids
                    result["unrestored_trash_ids"] = [
                        str(r.get("trash_id") or "")
                        for _p, r in moved
                        if str(r.get("trash_id") or "") not in restored_ids
                    ]
                    result["reason"] = f"swap_failed_rollback_incomplete: {exc}"
                return result
        finally:
            if tmp.exists():
                _unlink_temp_files(tmp)

    result.update(
        applied=True,
        reason="ok",
        after=_db_stats(db),
        counts=after_counts,
        digests=after_digests,
        original_in_trash=[rec["trash_id"] for _p, rec in moved],
    )
    return result
