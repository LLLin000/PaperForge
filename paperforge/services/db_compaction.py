"""Safe SQLite compaction for ``paperforge.db`` (VACUUM INTO + verified swap).

Never VACUUMs in place. The flow is:
1. Acquire ``WriterLock`` (all temp-file cleanup/creation happens strictly inside the lock).
2. Run ``PRAGMA integrity_check`` on source, checkpoint WAL, and snapshot:
   - exact row counts across EVERY non-internal table in ``sqlite_master`` (incl. ``vec_*`` / FTS);
   - streaming cryptographic SHA-256 content hashes over all rows of critical user and
     index tables (O(1) RAM via chunked ``fetchmany``).
3. ``VACUUM INTO`` a temporary file inside the lock.
4. Verify the compacted copy: ``PRAGMA integrity_check``, exact table-set & row-count
   parity, AND exact streaming SHA-256 content-hash parity.
5. Move original DB (+ WAL/SHM) into PaperForge trash (recoverable) and atomically
   ``os.replace`` the compacted copy into place.
6. If swap fails, attempt rollback, re-verify the restored database via
   ``PRAGMA integrity_check``, and honestly report ``swap_failed_rolled_back`` ONLY
   when every file restored cleanly AND the restored DB passes integrity verification.
"""

from __future__ import annotations

import hashlib
import os
import sqlite3
from pathlib import Path
from typing import Any

# Do not bother compacting for less than this (bytes) or this share of the file.
MIN_RECLAIM_BYTES = 8 * 1024 * 1024
MIN_RECLAIM_PCT = 3.0

# Critical user-record and index tables verified by streaming cryptographic SHA-256
# across every column of every row (not just row count or string length).
_CONTENT_HASH_TABLES: tuple[str, ...] = (
    "papers",
    "paper_annotations",
    "paper_memory_cards",
    "reading_log",
    "project_log",
    "body_units",
    "object_units",
    "vec_body_meta",
    "vec_objects_meta",
    "vec_fulltext_meta",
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
        try:
            out[tname] = int(conn.execute(f'SELECT COUNT(*) FROM "{tname}"').fetchone()[0])
        except sqlite3.OperationalError:
            # vec0 virtual table when sqlite-vec extension is absent in a minimal env;
            # its shadow tables (vec_*_chunks / vec_*_rowids / vec_*_vector_chunks*) are
            # normal SQLite tables and are still counted directly above.
            if sql and "VIRTUAL TABLE" in str(sql).upper():
                continue
            raise
    return out


def _table_content_sha256(conn: sqlite3.Connection, table: str) -> str:
    """Compute a streaming SHA-256 over deterministic sorted rows of ``table``."""
    info = conn.execute(f'PRAGMA table_info("{table}")').fetchall()
    cols = [str(r[1]) for r in info]
    if not cols:
        return "sha256:empty"
    pk_cols = [str(r[1]) for r in sorted((r for r in info if int(r[5] or 0) > 0), key=lambda r: int(r[5]))]
    order_cols = pk_cols if pk_cols else cols
    col_sql = ", ".join(f'"{c}"' for c in cols)
    order_sql = ", ".join(f'"{c}"' for c in order_cols)

    h = hashlib.sha256()
    h.update(f"table:{table}|cols:{','.join(cols)}\n".encode("utf-8"))
    cur = conn.execute(f'SELECT {col_sql} FROM "{table}" ORDER BY {order_sql}')
    while True:
        batch = cur.fetchmany(500)
        if not batch:
            break
        for row in batch:
            h.update(b"R:")
            for val in row:
                if val is None:
                    h.update(b"N;")
                elif isinstance(val, bytes):
                    h.update(f"B{len(val)}:".encode("ascii"))
                    h.update(val)
                    h.update(b";")
                else:
                    s = str(val).encode("utf-8")
                    h.update(f"T{len(s)}:".encode("ascii"))
                    h.update(s)
                    h.update(b";")
            h.update(b"\n")
    return "sha256:" + h.hexdigest()


def _content_hashes(conn: sqlite3.Connection, existing_tables: set[str]) -> dict[str, str]:
    """Compute streaming SHA-256 content hashes for critical user & index tables."""
    hashes: dict[str, str] = {}
    for tname in _CONTENT_HASH_TABLES:
        if tname in existing_tables:
            hashes[tname] = _table_content_sha256(conn, tname)
    return hashes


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
    from paperforge.memory.db import (
        WriterLock,
        get_connection,
        get_memory_db_path,
        reader_barrier,
        restore_journal_mode_if_safe,
    )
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
                before_hashes = _content_hashes(src, set(before_counts))
                safe_tmp = tmp.as_posix().replace("'", "''")
                src.execute(f"VACUUM INTO '{safe_tmp}'")
            finally:
                src.close()

            dst = get_connection(tmp, read_only=True)
            try:
                ok = _integrity_check(dst)
                after_counts = _all_table_counts(dst)
                after_hashes = _content_hashes(dst, set(after_counts))
            finally:
                dst.close()

            if not ok or after_counts != before_counts or after_hashes != before_hashes:
                _unlink_temp_files(tmp)
                result["reason"] = "verification_failed"
                result["integrity_ok"] = ok
                result["before_counts"], result["after_counts"] = before_counts, after_counts
                result["before_hashes"], result["after_hashes"] = before_hashes, after_hashes
                return result

            engine = db.parent.parent
            moved: list[tuple[Path, dict[str, Any]]] = []
            try:
                with reader_barrier(db, timeout=15.0):
                    for part in (db, Path(str(db) + "-wal"), Path(str(db) + "-shm")):
                        if part.exists():
                            rec = trash_remove(part, vault=vault, allowed_root=engine, operation="db_compaction")
                            if rec:
                                moved.append((part, rec))
                    os.replace(tmp, db)
                    try:
                        restore_journal_mode_if_safe(db)
                    except Exception:  # noqa: BLE001 — best-effort WAL restore post-swap
                        pass
            except (OSError, DangerousPathError) as exc:
                # Honest rollback: restore every moved part, re-verify the restored DB
                # via PRAGMA integrity_check, and never claim rolled_back unless verified.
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
                restored_integrity_ok = False
                if db_live and not rollback_errors:
                    try:
                        check_conn = get_connection(db, read_only=True)
                        try:
                            restored_integrity_ok = _integrity_check(check_conn)
                        finally:
                            check_conn.close()
                    except Exception as ic_exc:  # noqa: BLE001
                        rollback_errors.append(
                            {"trash_id": "", "path": str(db), "error": f"post-rollback integrity check failed: {ic_exc}"}
                        )
                result["rollback_integrity_ok"] = restored_integrity_ok
                if db_live and not rollback_errors and restored_integrity_ok:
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
        content_hashes=after_hashes,
        original_in_trash=[rec["trash_id"] for _p, rec in moved],
    )
    return result
