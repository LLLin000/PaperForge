"""W0 read-only SQLite storage census for ``indexes/paperforge.db``.

Opens the database with ``immutable=1`` (zero writes: no WAL replay, no
``-shm``/``-wal``/``-journal`` sidecars, no checkpoint, no compaction) and reports
page-level usage, per-object ``dbstat`` groups (vec shadows, FTS, core tables)
and a logical ``body_units`` indexable split.

Quiescent-DB assumption: the census assumes nobody writes to the DB while it
runs. ``immutable=1`` ignores WAL frames, so a non-empty ``-wal``/``-journal``
sibling yields a structured ``available: False`` report instead of a stale
census, and file identity (size/mtime/ctime) plus sidecar sizes are re-checked
after the scan: any change discards the results with
``reason: "changed-during-scan"``.

Only dependency: stdlib ``sqlite3``.
"""

import json
import os
import re
import sqlite3
import subprocess
from pathlib import Path
from typing import Any

VEC_TABLES = ("vec_fulltext", "vec_body", "vec_objects")
FTS_TABLES = ("paper_fts", "body_units_fts")
CORE_TABLES = ("papers", "body_units", "object_units")

# Logical (not physical) byte columns summed per indexable flag.
_TEXT_COLS = ("unit_text", "caption_text", "nearby_body_text")
_META_COLS = ("section_path_json", "page_span_json", "block_span_json", "quality_hints_json")

_DIM_RE = re.compile(r"float\[(\d+)\]", re.IGNORECASE)

_QUIESCENT_NOTE = (
    "census assumes a quiescent DB; the immutable open ignores WAL frames, "
    "so a live/uncheckpointed WAL would yield a stale census"
)


def _sidecar_bytes(db: Path, suffix: str) -> int:
    try:
        return Path(str(db) + suffix).stat().st_size
    except FileNotFoundError:
        return 0


def _identity(db: Path) -> dict[str, Any]:
    st = db.stat()
    return {
        "size": st.st_size,
        "mtime_ns": st.st_mtime_ns,
        "ctime_ns": getattr(st, "st_ctime_ns", None),
        "ino": getattr(st, "st_ino", None),
        "wal_bytes": _sidecar_bytes(db, "-wal"),
        "shm_bytes": _sidecar_bytes(db, "-shm"),
        "journal_bytes": _sidecar_bytes(db, "-journal"),
    }


def _pragma(conn: sqlite3.Connection, name: str) -> Any:
    return conn.execute(f"PRAGMA {name}").fetchone()[0]


def _classify(name: str) -> str:
    if name.startswith(VEC_TABLES):
        return "vec"
    if name.startswith(FTS_TABLES):
        return "fts"
    if name in CORE_TABLES:
        return name
    if name.startswith(("idx_", "sqlite_autoindex_")):
        return "indexes"
    if name.startswith("sqlite_"):
        return "internal"
    return "other"


def _existing_columns(conn: sqlite3.Connection, table: str) -> list[str]:
    return [row[1] for row in conn.execute(f'PRAGMA table_info("{table}")')]


def _logical_sum(conn: sqlite3.Connection, table: str, cols: list[str], where: str) -> int:
    """SUM over LENGTH(CAST(col AS BLOB)) = bytes, never chars. Operational errors raise."""
    have = set(_existing_columns(conn, table))
    exprs = [f"COALESCE(SUM(LENGTH(CAST({c} AS BLOB))), 0)" for c in cols if c in have]
    if not exprs:
        return 0
    row = conn.execute(f"SELECT {', '.join(exprs)} FROM {table} WHERE {where}").fetchone()
    return int(sum(v or 0 for v in row))


def _indexable_split(conn: sqlite3.Connection, table: str) -> dict[str, Any] | None:
    """Logical byte split per indexable flag. Structural absence -> None; failures raise."""
    names = {row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type IN ('table','view')")}
    if table not in names:
        return None
    if "indexable" not in _existing_columns(conn, table):
        return None
    cols = set(_existing_columns(conn, table))
    out: dict[str, Any] = {"present": True, "note": "logical bytes (SUM of value bytes); NOT physical page bytes"}
    total = 0
    for flag in (1, 0):
        n = conn.execute(f"SELECT COUNT(*) FROM {table} WHERE indexable = ?", (flag,)).fetchone()[0]
        text_b = _logical_sum(conn, table, [c for c in _TEXT_COLS if c in cols], f"indexable = {flag}")
        meta_b = _logical_sum(conn, table, [c for c in _META_COLS if c in cols], f"indexable = {flag}")
        out[f"indexable_{flag}"] = {"rows": int(n), "logical_text_bytes": text_b, "logical_metadata_bytes": meta_b}
        total += int(n)
    out["total_rows"] = total
    return out


def _section(conn: sqlite3.Connection, table: str) -> dict[str, Any] | None:
    try:
        return _indexable_split(conn, table)
    except sqlite3.Error as exc:
        return {"present": True, "error": f"{type(exc).__name__}: {exc}"}


def _dbstat_via_cli(uri: str) -> list[dict[str, Any]]:
    """Physical per-object stats via the sqlite3 CLI (often has dbstat when stdlib lacks it).

    Same read-only URI (immutable: no vault writes, no WAL replay); ``-init`` devnull
    skips rc files. Raises FileNotFoundError if the executable is absent.
    """
    proc = subprocess.run(
        [
            "sqlite3",
            "-readonly",
            "-batch",
            "-init",
            os.devnull,
            "-json",
            uri,
            "PRAGMA query_only = ON; SELECT name AS name, COUNT(*) AS pages,"
            " COALESCE(SUM(pgsize), 0) AS bytes FROM dbstat GROUP BY name;",
        ],
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"sqlite3 CLI exit {proc.returncode}: {proc.stderr.strip()[:300]}")
    return [
        {"name": r["name"], "pages": int(r["pages"]), "bytes": int(r["bytes"])} for r in json.loads(proc.stdout or "[]")
    ]


def sqlite_census(db: Path) -> dict[str, Any]:
    """Inspect ``db`` strictly read-only; return a JSON-serializable census dict.

    Never raises for missing/live/changed/unreadable DBs: those yield
    ``{"available": False, "reason": ...}`` so an aggregate report survives.
    """
    db = Path(db)
    if not db.is_file():
        return {"available": False, "db_path": str(db), "reason": "missing"}
    try:
        pre = _identity(db)
    except OSError as exc:
        return {"available": False, "db_path": str(db), "reason": "unreadable", "error": str(exc)}
    if pre["wal_bytes"] > 0 or pre["journal_bytes"] > 0:
        return {
            "available": False,
            "db_path": str(db),
            "reason": "wal-nonempty",
            "wal_bytes": pre["wal_bytes"],
            "shm_bytes": pre["shm_bytes"],
            "journal_bytes": pre["journal_bytes"],
            "note": _QUIESCENT_NOTE,
        }

    uri = db.absolute().as_uri() + "?immutable=1"
    try:
        conn = sqlite3.connect(uri, uri=True, timeout=5.0)
    except sqlite3.Error as exc:
        return {"available": False, "db_path": str(db), "reason": "unreadable", "error": f"{type(exc).__name__}: {exc}"}
    try:
        try:
            conn.execute("PRAGMA query_only = ON")
            page_size = int(_pragma(conn, "page_size"))
            page_count = int(_pragma(conn, "page_count"))
            freelist_count = int(_pragma(conn, "freelist_count"))
            try:
                journal_mode = str(_pragma(conn, "journal_mode"))
            except sqlite3.Error:
                journal_mode = "unknown"

            master: list[tuple[str, str, str | None]] = [
                (t, n, s) for t, n, s in conn.execute("SELECT type, name, sql FROM sqlite_master ORDER BY name")
            ]
            tables = sorted(n for t, n, _ in master if t == "table")
            # ponytail: linear prefix scan over sqlite_master names; namespace is tiny, no index needed
            vec_found = sorted(
                {n for n in tables if n in VEC_TABLES or n.startswith(tuple(f"{v}_" for v in VEC_TABLES))}
            )
            vec_dims: dict[str, int | None] = {}
            for want in VEC_TABLES:
                sql = next((s for t, n, s in master if n == want), None)
                if sql is None:
                    continue
                m = _DIM_RE.search(sql)
                vec_dims[want] = int(m.group(1)) if m else None
            # Honest readability probe: vec0 module is usually absent; never fatal.
            vec_error: str | None = None
            try:
                for want in VEC_TABLES:
                    if want in tables:
                        conn.execute(f"SELECT COUNT(*) FROM {want}").fetchone()
                vec_readable = True
            except sqlite3.Error as exc:
                vec_readable = False
                vec_error = f"{type(exc).__name__}: {exc}"

            fts_found = sorted(
                {n for n in tables if n in FTS_TABLES or n.startswith(tuple(f"{f}_" for f in FTS_TABLES))}
            )

            # Physical per-object stats: eponymous dbstat first, sqlite3 CLI fallback second.
            dbstat_available = False
            dbstat_backend = "unavailable"
            dbstat_error: str | None = None
            per_object: list[dict[str, Any]] = []
            try:
                rows = conn.execute(
                    "SELECT name, COUNT(*), COALESCE(SUM(pgsize), 0) FROM dbstat GROUP BY name"
                ).fetchall()
                dbstat_available = True
                dbstat_backend = "python"
                per_object = [{"name": n, "pages": int(p), "bytes": int(b)} for n, p, b in rows]
            except sqlite3.Error as exc:
                py_error = f"{type(exc).__name__}: {exc}"
                try:
                    per_object = _dbstat_via_cli(uri)
                    dbstat_available = True
                    dbstat_backend = "sqlite3-cli"
                except FileNotFoundError:
                    dbstat_error = f"python sqlite lacks dbstat ({py_error}); sqlite3 CLI absent"
                except (RuntimeError, ValueError, subprocess.SubprocessError, OSError) as exc2:
                    dbstat_error = f"python sqlite lacks dbstat ({py_error}); CLI fallback failed ({exc2})"

            groups: dict[str, dict[str, Any]] = {}
            for entry in per_object:
                g = _classify(str(entry["name"]))
                slot = groups.setdefault(g, {"pages": 0, "bytes": 0, "members": []})
                slot["pages"] += entry["pages"]
                slot["bytes"] += entry["bytes"]
                slot["members"].append(entry["name"])
            for slot in groups.values():
                slot["members"] = sorted(slot["members"])

            body_units = _section(conn, "body_units")
            object_units = _section(conn, "object_units")

            warnings: list[str] = []
            if dbstat_backend == "sqlite3-cli":
                warnings.append("dbstat via sqlite3 CLI fallback (stdlib sqlite lacks dbstat)")
            if not dbstat_available:
                warnings.append(f"dbstat unavailable ({dbstat_error}); per-object physical bytes unknown")
            if vec_error and vec_found:
                warnings.append(f"vec tables present but unreadable ({vec_error}); sizes covered by dbstat only")
            if pre["shm_bytes"] > 0:
                warnings.append("stale -shm without -wal; ignored (no frames to miss)")

            database_bytes = page_size * page_count
            freelist_bytes = page_size * freelist_count
            report = {
                "available": True,
                "db_path": str(db),
                "file_bytes": pre["size"],
                "sidecars": {
                    "wal_bytes": pre["wal_bytes"],
                    "shm_bytes": pre["shm_bytes"],
                    "journal_bytes": pre["journal_bytes"],
                },
                "wal_policy": "immutable=1 open; non-empty -wal/-journal reported unavailable",
                "quiescent_note": _QUIESCENT_NOTE,
                "journal_mode": journal_mode,
                "page_size": page_size,
                "page_count": page_count,
                "freelist_count": freelist_count,
                "database_bytes": database_bytes,
                "freelist_bytes": freelist_bytes,
                "used_bytes": database_bytes - freelist_bytes,
                "dbstat_available": dbstat_available,
                "dbstat_backend": dbstat_backend,
                "dbstat_error": dbstat_error,
                "tables": per_object,
                "groups": groups,
                "body_units": body_units,
                "object_units": object_units,
                "vec": {
                    "expected": list(VEC_TABLES),
                    "found": vec_found,
                    "declared_dims": vec_dims,
                    "readable": vec_readable,
                    "error": vec_error,
                },
                "fts": {"expected": list(FTS_TABLES), "found": fts_found},
                "warnings": warnings,
            }
        except sqlite3.Error as exc:
            return {
                "available": False,
                "db_path": str(db),
                "reason": "unreadable",
                "error": f"{type(exc).__name__}: {exc}",
            }
        finally:
            conn.close()
    except sqlite3.Error as exc:  # pragma: no cover - close-path failure
        return {"available": False, "db_path": str(db), "reason": "unreadable", "error": f"{type(exc).__name__}: {exc}"}

    try:
        post = _identity(db)
    except OSError as exc:
        return {"available": False, "db_path": str(db), "reason": "changed-during-scan", "error": str(exc)}
    if post != pre:
        return {
            "available": False,
            "db_path": str(db),
            "reason": "changed-during-scan",
            "note": _QUIESCENT_NOTE,
        }
    json.dumps(report)  # internal invariant: must stay JSON-serializable
    return report
