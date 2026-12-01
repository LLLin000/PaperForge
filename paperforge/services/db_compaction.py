"""Safe SQLite compaction for ``paperforge.db`` (VACUUM INTO + verified swap).

Never VACUUMs in place. The flow is: writer lock -> integrity check ->
``VACUUM INTO`` a temp file -> verify the copy (integrity + per-table row-count
parity, including the sqlite-vec families) -> move the original into the trash
(recoverable) -> rename the compacted copy into place. Any failure rolls the
original back. ``apply=False`` only reports what compaction could reclaim.
"""

from __future__ import annotations

import os
import sqlite3
from pathlib import Path
from typing import Any

_PARITY_TABLES = (
    "papers", "paper_assets", "paper_aliases", "body_units", "object_units", "lineage",
    "paper_events", "reading_log", "project_log", "paper_annotations", "paper_memory_cards",
    "vec_body_meta", "vec_objects_meta", "vec_fulltext_meta",
)
# Do not bother compacting for less than this (bytes) or this share of the file.
MIN_RECLAIM_BYTES = 8 * 1024 * 1024
MIN_RECLAIM_PCT = 3.0


def _counts(conn: sqlite3.Connection) -> dict[str, int]:
    have = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    out: dict[str, int] = {}
    for t in _PARITY_TABLES:
        if t in have:
            out[t] = int(conn.execute(f'SELECT COUNT(*) FROM "{t}"').fetchone()[0])
    return out


def _quick_check(conn: sqlite3.Connection) -> bool:
    row = conn.execute("PRAGMA quick_check").fetchone()
    return bool(row) and str(row[0]).lower() == "ok"


def compact_database(vault: Path, *, apply: bool = False, force: bool = False) -> dict[str, Any]:
    from paperforge.memory.db import WriterLock, get_connection, get_memory_db_path
    from paperforge.services.storage_report import _db_stats
    from paperforge.worker.trash import DangerousPathError, trash_remove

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
    for stale in (tmp, Path(str(tmp) + "-wal"), Path(str(tmp) + "-shm")):
        if stale.exists():
            stale.unlink()
    with WriterLock(vault, timeout=30):
        src = get_connection(db, read_only=False)
        try:
            if not _quick_check(src):
                result["reason"] = "source_integrity_failed"
                return result
            src.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            before_counts = _counts(src)
            src.execute(f"VACUUM INTO '{tmp.as_posix()}'")
        finally:
            src.close()
        dst = get_connection(tmp, read_only=True)
        try:
            ok = _quick_check(dst)
            after_counts = _counts(dst)
        finally:
            dst.close()
        if not ok or after_counts != before_counts:
            tmp.unlink(missing_ok=True)
            result["reason"] = "verification_failed"
            result["before_counts"], result["after_counts"] = before_counts, after_counts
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
            # Roll back: the original must be live again.
            from paperforge.worker.trash import restore_trash

            for _part, rec in moved:
                try:
                    restore_trash(vault, str(rec["trash_id"]))
                except Exception:  # noqa: BLE001
                    pass
            tmp.unlink(missing_ok=True)
            result["reason"] = f"swap_failed_rolled_back: {exc}"
            return result
    result.update(applied=True, reason="ok", after=_db_stats(db), counts=after_counts,
                  original_in_trash=[rec["trash_id"] for _p, rec in moved])
    return result
