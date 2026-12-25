from __future__ import annotations

from collections.abc import Iterable
from datetime import datetime, timezone
from pathlib import Path

from paperforge.memory.db import get_connection, get_memory_db_path
from paperforge.memory.paper_state import upsert_paper_state
from paperforge.memory.schema import ensure_schema


def refresh_paper(vault: Path, entry: dict) -> bool:
    """Upsert a single paper into memory DB. Entry is from _build_entry() output.

    Delegates to ``upsert_paper_state()`` which uses ``INSERT … ON CONFLICT DO UPDATE``,
    preserving rowids and letting the built-in FTS triggers fire automatically.

    Takes the cross-process writer lock with a bounded wait (D2b): during an
    active shadow rebuild (maintenance mode) this blocks up to 30s, then
    raises a retryable error rather than silently dropping the write.
    """
    if not entry.get("zotero_key") or not get_memory_db_path(vault).exists():
        return False
    return bool(refresh_papers(vault, (entry,)))


def refresh_papers(
    vault: Path,
    entries: Iterable[dict],
    *,
    prune_missing: bool = False,
    generated_at_index: str = "",
) -> int:
    """Publish metadata and FTS in one transaction without rebuilding OCR or vectors.

    If the live SQLite DB is corrupt (``sqlite3.DatabaseError``), quarantines it
    and rebuilds cleanly via ``build_db`` instead of raising an unhandled crash.
    """
    import sqlite3

    from paperforge.memory.builder import compute_hash, materialize_paper_entry
    from paperforge.memory.db import WriterLock
    from paperforge.memory.org_store import restore_org_from_snapshot_if_empty

    entries_list = [e for e in entries if isinstance(e, dict) and e.get("zotero_key")]
    canonical_hash = compute_hash(entries_list) if prune_missing else ""
    generated_at = datetime.now(timezone.utc).isoformat()
    db_path = get_memory_db_path(vault)
    db_path.parent.mkdir(parents=True, exist_ok=True)

    try:
        with WriterLock(vault, timeout=30):
            conn = get_connection(db_path, read_only=False)
            try:
                ensure_schema(conn)
                restore_org_from_snapshot_if_empty(conn, vault)

                updated = 0
                active_keys: set[str] = set()
                for entry in entries_list:
                    key = str(entry.get("zotero_key") or "").strip()
                    if not key:
                        continue
                    active_keys.add(key)
                    materialized = materialize_paper_entry(entry)
                    upsert_paper_state(conn, vault=vault, entry=materialized, generated_at=generated_at)
                    updated += 1
                if prune_missing and active_keys:
                    existing_keys = {
                        str(r[0]) for r in conn.execute("SELECT zotero_key FROM papers").fetchall()
                    }
                    stale_keys = existing_keys - active_keys
                    for stale in stale_keys:
                        conn.execute("DELETE FROM paper_aliases WHERE paper_id=?", (stale,))
                        conn.execute("DELETE FROM paper_assets WHERE paper_id=?", (stale,))
                        conn.execute("DELETE FROM papers WHERE zotero_key=?", (stale,))
                if prune_missing:
                    conn.execute(
                        "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)",
                        ("canonical_index_hash", canonical_hash),
                    )
                    if generated_at_index:
                        conn.execute(
                            "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)",
                            ("canonical_index_generated_at", generated_at_index),
                        )
                    conn.execute(
                        "INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)",
                        ("last_full_build_at", generated_at),
                    )
                conn.commit()
                return updated
            except Exception:
                conn.rollback()
                raise
            finally:
                conn.close()
    except sqlite3.DatabaseError:
        from paperforge.memory.builder import build_from_index

        build_from_index(vault)
        return len(entries_list)
