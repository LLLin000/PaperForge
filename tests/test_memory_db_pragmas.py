from __future__ import annotations

import sqlite3

from paperforge.memory.db import get_connection


def _pragma(conn, name):
    return conn.execute(f"PRAGMA {name};").fetchone()[0]


def test_fresh_writable_db_pragmas(tmp_path):
    db_path = tmp_path / "paperforge.db"
    conn = get_connection(db_path, read_only=False)
    try:
        assert _pragma(conn, "journal_mode") == "wal"
        assert _pragma(conn, "synchronous") == 1  # NORMAL
        assert _pragma(conn, "busy_timeout") == 5000
        assert _pragma(conn, "temp_store") == 2  # MEMORY
        assert _pragma(conn, "cache_size") == -32000
    finally:
        conn.close()


def test_readonly_db_pragmas(tmp_path):
    db_path = tmp_path / "paperforge.db"
    conn = get_connection(db_path, read_only=False)
    conn.execute("CREATE TABLE t (id INTEGER PRIMARY KEY)")
    conn.commit()
    conn.close()

    conn = get_connection(db_path, read_only=True)
    try:
        assert _pragma(conn, "busy_timeout") == 5000
        assert _pragma(conn, "temp_store") == 2  # MEMORY
        assert _pragma(conn, "cache_size") == -32000
    finally:
        conn.close()


def test_existing_delete_mode_db_not_flipped_to_wal(tmp_path):
    db_path = tmp_path / "paperforge.db"
    raw = sqlite3.connect(str(db_path))
    try:
        assert raw.execute("PRAGMA journal_mode=DELETE;").fetchone()[0] == "delete"
        raw.execute("CREATE TABLE t (id INTEGER PRIMARY KEY)")
        raw.commit()
    finally:
        raw.close()

    conn = get_connection(db_path, read_only=False)
    try:
        assert _pragma(conn, "journal_mode") == "delete"
    finally:
        conn.close()
