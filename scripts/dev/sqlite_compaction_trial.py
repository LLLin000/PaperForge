"""Developer VACUUM INTO compaction trial (temp copy only, never replaces source).

Reads a quiescent source, copies it with ``VACUUM INTO`` to an
OS-temporary directory only, compares sizes / integrity / logical rows /
real FTS + vector query parity on small read-derived representative cases,
then deletes the temp copy. Never replaces, checkpoints, truncates, or
otherwise writes the source. No in-place VACUUM, no embedding calls.

Usage:
    python -m scripts.dev.sqlite_compaction_trial <db> [--json]
"""

from __future__ import annotations

import argparse
import json
import math
import re
import sqlite3
import sys
import tempfile
from pathlib import Path
from typing import Any

VEC_TABLES = ("vec_fulltext", "vec_body", "vec_objects")
VEC_META_TABLES = ("vec_fulltext_meta", "vec_body_meta", "vec_objects_meta")
FTS_TABLES = ("paper_fts", "body_units_fts")

_QUIESCENT_NOTE = (
    "Source must be quiescent: close the app so -wal/-journal are empty. "
    "This trial never checkpoints, truncates, or writes the source."
)
_DIM_RE = re.compile(r"float\[(\d+)\]", re.IGNORECASE)
_TOKEN_RE = re.compile(r"[\w\u4e00-\u9fff]+", re.UNICODE)


def _identity(db: Path) -> dict[str, Any]:
    st = db.stat()
    base = str(db)
    wal = Path(base + "-wal")
    shm = Path(base + "-shm")
    journal = Path(base + "-journal")
    return {
        "size": st.st_size,
        "mtime_ns": st.st_mtime_ns,
        "wal_bytes": wal.stat().st_size if wal.is_file() else 0,
        "shm_bytes": shm.stat().st_size if shm.is_file() else 0,
        "journal_bytes": journal.stat().st_size if journal.is_file() else 0,
    }


def _refuse(db: Path, reason: str, **extra: Any) -> dict[str, Any]:
    out: dict[str, Any] = {"available": False, "db_path": str(db), "reason": reason}
    out.update(extra)
    return out


def _load_vec_extension(conn: sqlite3.Connection) -> tuple[bool, str | None]:
    """Best-effort sqlite_vec load; absence is reported, never fatal."""
    try:
        import sqlite_vec  # type: ignore[import-not-found]
    except ImportError:
        return False, "sqlite_vec not installed"
    try:
        conn.enable_load_extension(True)
    except AttributeError:
        return False, "enable_load_extension unsupported"
    try:
        try:
            sqlite_vec.load(conn)
        except Exception as exc:  # noqa: BLE001 - extension load is environment-dependent
            return False, f"{type(exc).__name__}: {exc}"
        return True, None
    finally:
        try:
            conn.enable_load_extension(False)
        except AttributeError:
            pass


def _tables(conn: sqlite3.Connection) -> set[str]:
    rows = conn.execute("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')").fetchall()
    return {str(r[0]) for r in rows if not str(r[0]).startswith("sqlite_")}


def _count(conn: sqlite3.Connection, table: str) -> int | None:
    try:
        return int(conn.execute(f'SELECT COUNT(*) FROM "{table}"').fetchone()[0])
    except sqlite3.Error:
        return None


def _quick_check(conn: sqlite3.Connection) -> dict[str, Any]:
    try:
        rows = conn.execute("PRAGMA quick_check").fetchall()
        ok = len(rows) == 1 and str(rows[0][0]).lower() == "ok"
        return {"ok": ok, "detail": str(rows[0][0]) if len(rows) == 1 else "; ".join(str(r[0]) for r in rows[:5])}
    except sqlite3.Error as exc:
        return {"ok": False, "detail": f"{type(exc).__name__}: {exc}"}


def _page_stats(conn: sqlite3.Connection) -> dict[str, Any]:
    page_size = int(conn.execute("PRAGMA page_size").fetchone()[0])
    page_count = int(conn.execute("PRAGMA page_count").fetchone()[0])
    freelist_count = int(conn.execute("PRAGMA freelist_count").fetchone()[0])
    return {
        "page_size": page_size,
        "page_count": page_count,
        "freelist_count": freelist_count,
        "database_bytes": page_size * page_count,
        "freelist_bytes": page_size * freelist_count,
    }


def _safe_token_query(term: str) -> str:
    """Quote one read-derived term for FTS MATCH; prefer repo seam when importable."""
    try:
        from paperforge.memory.fts import tokenize_for_fts  # type: ignore[import-not-found]

        q = tokenize_for_fts(term)
        return q if q else term
    except Exception:  # noqa: BLE001 - seam is optional
        toks = _TOKEN_RE.findall(term)
        if not toks:
            return term
        return " OR ".join(f'"{t}"' for t in toks[:3])


def _representative_terms(conn: sqlite3.Connection, limit: int = 3) -> list[str]:
    """Derive a few probe terms from data actually read (no invented queries)."""
    terms: list[str] = []
    tables = _tables(conn)
    if "papers" in tables:
        try:
            for (title,) in conn.execute("SELECT title FROM papers WHERE title IS NOT NULL LIMIT 5"):
                for tok in _TOKEN_RE.findall(str(title)):
                    if len(tok) >= 3 and tok.lower() not in {t.lower() for t in terms}:
                        terms.append(tok)
                    if len(terms) >= limit:
                        break
                if len(terms) >= limit:
                    break
        except sqlite3.Error:
            pass
    if len(terms) < limit and "body_units" in tables:
        try:
            for (text,) in conn.execute("SELECT unit_text FROM body_units WHERE indexable = 1 LIMIT 5"):
                for tok in _TOKEN_RE.findall(str(text or "")):
                    if len(tok) >= 4 and tok.lower() not in {t.lower() for t in terms}:
                        terms.append(tok)
                    if len(terms) >= limit:
                        break
                if len(terms) >= limit:
                    break
        except sqlite3.Error:
            pass
    return terms[:limit]


def _fts_probe(conn: sqlite3.Connection, term: str, limit: int = 5) -> dict[str, Any]:
    """One bounded real FTS5 probe: ordered IDs plus real BM25 scores.

    Statuses: ``ok`` (real MATCH hits), ``zero-hits`` (MATCH ran, no rows),
    ``unavailable`` (no FTS table or MATCH error). LIKE is never consulted:
    LIKE-only agreement must not count as FTS parity, so it is not recorded
    as a hit here at all.
    """
    if "body_units_fts" not in _tables(conn) or "body_units" not in _tables(conn):
        return {"status": "unavailable", "reason": "body_units_fts/body_units absent"}
    try:
        rows = conn.execute(
            "SELECT bu.unit_id, bu_fts.rank FROM body_units_fts bu_fts"
            " JOIN body_units bu ON bu_fts.unit_id = bu.unit_id"
            " WHERE body_units_fts MATCH ? AND bu.indexable = 1"
            " ORDER BY bu_fts.rank, bu.unit_id LIMIT ?",
            (_safe_token_query(term), limit),
        ).fetchall()
    except sqlite3.Error as exc:
        return {"status": "unavailable", "reason": f"FTS MATCH failed: {type(exc).__name__}: {exc}"}
    if not rows:
        return {"status": "zero-hits", "hits": []}
    return {"status": "ok", "hits": [{"unit_id": str(r[0]), "rank": float(r[1])} for r in rows]}


def _vec_family_probe(src: sqlite3.Connection, dst: sqlite3.Connection, vec: str) -> dict[str, Any]:
    """Parity for one vector family: shadow-row equality + stored-vector k-NN.

    The k-NN query vector is one embedding blob already stored in the source,
    run unchanged on both sides, so no provider call is ever made. Rowids and
    distances are both compared. Schema-aware: ``vec_fulltext_meta`` has no
    ``unit_id`` column, so shadow rows are compared whole (``SELECT *``).
    """
    meta = vec + "_meta"
    out: dict[str, Any] = {"vec_table": vec, "meta_table": meta}
    if meta not in _tables(dst):
        return {**out, "status": "mismatch", "reason": f"{meta} missing after VACUUM INTO"}
    out["src_meta_rows"] = _count(src, meta)
    out["dst_meta_rows"] = _count(dst, meta)
    if out["src_meta_rows"] != out["dst_meta_rows"]:
        return {**out, "status": "mismatch", "reason": "shadow row counts differ"}
    out["src_vec_rows"] = _count(src, vec)
    out["dst_vec_rows"] = _count(dst, vec)
    if out["src_vec_rows"] is None or out["dst_vec_rows"] is None:
        return {**out, "status": "unavailable", "reason": "vec table unreadable (extension not loaded?)"}
    if out["src_vec_rows"] == 0 and out["dst_vec_rows"] == 0 and out["src_meta_rows"] == 0 and out["dst_meta_rows"] == 0:
        # Checked status, not a k-NN claim: nothing stored on either side.
        return {**out, "status": "empty_equal", "shadow_sample_equal": True}
    if out["src_vec_rows"] != out["dst_vec_rows"]:
        return {**out, "status": "mismatch", "reason": "vec table row counts differ"}
    try:
        s_rows = src.execute(f'SELECT * FROM "{meta}" ORDER BY rowid LIMIT 50').fetchall()
        d_rows = dst.execute(f'SELECT * FROM "{meta}" ORDER BY rowid LIMIT 50').fetchall()
        out["shadow_sample_equal"] = [tuple(r) for r in s_rows] == [tuple(r) for r in d_rows]
    except sqlite3.Error as exc:
        return {**out, "status": "unavailable", "reason": f"shadow sample unreadable: {exc}"}
    if not out["shadow_sample_equal"]:
        return {**out, "status": "mismatch", "reason": "shadow sample rows differ"}
    try:
        blob = src.execute(f'SELECT embedding FROM "{vec}" LIMIT 1').fetchone()
    except sqlite3.Error as exc:
        return {**out, "status": "unavailable", "reason": f"stored embedding unreadable: {exc}"}
    if blob is None or blob[0] is None:
        return {**out, "status": "unavailable", "reason": "vec table has no stored embedding to probe with"}
    probe = bytes(blob[0])
    try:
        s_hits = src.execute(
            f'SELECT rowid, distance FROM "{vec}" WHERE embedding MATCH ? AND k = 3 ORDER BY distance',
            (probe,),
        ).fetchall()
        d_hits = dst.execute(
            f'SELECT rowid, distance FROM "{vec}" WHERE embedding MATCH ? AND k = 3 ORDER BY distance',
            (probe,),
        ).fetchall()
    except sqlite3.Error as exc:
        return {**out, "status": "unavailable", "reason": f"k-NN probe failed: {type(exc).__name__}: {exc}"}
    s_pairs = [(int(r[0]), float(r[1])) for r in s_hits]
    d_pairs = [(int(r[0]), float(r[1])) for r in d_hits]
    out["knn_source"] = [{"rowid": i, "distance": d} for i, d in s_pairs]
    out["knn_compacted"] = [{"rowid": i, "distance": d} for i, d in d_pairs]
    if [i for i, _ in s_pairs] != [i for i, _ in d_pairs]:
        return {**out, "status": "mismatch", "reason": "stored-vector k-NN rowids differ"}
    if not all(math.isclose(a, b, rel_tol=1e-9, abs_tol=1e-12) for (_, a), (_, b) in zip(s_pairs, d_pairs)):
        return {**out, "status": "mismatch", "reason": "stored-vector k-NN distances differ"}
    return {**out, "status": "ok"}


def _vec_parity_probe(src: sqlite3.Connection, dst: sqlite3.Connection) -> dict[str, Any]:
    """Vector parity over all present families; unavailable/mismatch never pass.

    Aggregate ``ok`` requires every family ``ok`` or ``empty_equal`` plus at
    least one real k-NN ``ok``: all-empty exercises no k-NN and does not pass.
    """
    present = [t for t in VEC_TABLES if t in _tables(src)]
    if not present:
        return {"status": "unavailable", "reason": "no vec table present", "families": {}}
    families = {vec: _vec_family_probe(src, dst, vec) for vec in present}
    states = {f["status"] for f in families.values()}
    if "mismatch" in states:
        status, reason = "mismatch", "at least one family mismatches"
    elif "unavailable" in states:
        status, reason = "unavailable", "at least one family could not be checked"
    elif states == {"empty_equal"}:
        status, reason = "unavailable", "all present families empty; no real k-NN exercised"
    else:
        status, reason = "ok", ""
    out: dict[str, Any] = {"status": status, "families": families}
    if reason:
        out["reason"] = reason
    return out


def _snapshot(conn: sqlite3.Connection) -> dict[str, Any]:
    # Every user table, not just the core three, so indexed/user state such as
    # annotations, reading history, and memory rows is covered by construction.
    tables = sorted(_tables(conn))
    counts = {t: _count(conn, t) for t in tables}
    vec_dims: dict[str, int | None] = {}
    for want in VEC_TABLES:
        if want in tables:
            try:
                sql = conn.execute("SELECT sql FROM sqlite_master WHERE name = ?", (want,)).fetchone()[0]
                m = _DIM_RE.search(str(sql or ""))
                vec_dims[want] = int(m.group(1)) if m else None
            except sqlite3.Error:
                vec_dims[want] = None
    return {
        "counts": counts,
        "vec_dims": vec_dims,
        "quick_check": _quick_check(conn),
        "pages": _page_stats(conn),
    }


def run_trial(db: Path | str) -> dict[str, Any]:
    """Run the trial; the source is never replaced, checkpointed, or truncated.

    All source handles are read-only (``mode=ro&immutable=1``); the copy
    handle additionally omits ``query_only`` because SQLite rejects
    ``VACUUM INTO`` under ``query_only``. ``VACUUM INTO`` writes only the
    temp target; pre/post/final size+mtime identity proves no source change.
    """
    db = Path(db)
    if not db.is_file():
        return _refuse(db, "missing")
    try:
        pre = _identity(db)
    except OSError as exc:
        return _refuse(db, "unreadable", error=str(exc))
    if pre["wal_bytes"] > 0 or pre["journal_bytes"] > 0:
        return _refuse(
            db,
            "wal-nonempty",
            sidecars={k: pre[k] for k in ("wal_bytes", "shm_bytes", "journal_bytes")},
            note=_QUIESCENT_NOTE,
        )

    ro_uri = db.absolute().as_uri() + "?mode=ro&immutable=1"
    try:
        src = sqlite3.connect(ro_uri, uri=True, timeout=5.0)
    except sqlite3.Error as exc:
        return _refuse(db, "unreadable", error=f"{type(exc).__name__}: {exc}")
    try:
        try:
            src.execute("PRAGMA query_only = ON")
            _load_vec_extension(src)
            src_snapshot = _snapshot(src)
            terms = _representative_terms(src)
            src_fts = {t: _fts_probe(src, t) for t in terms}
        except sqlite3.Error as exc:
            return _refuse(db, "unreadable", error=f"{type(exc).__name__}: {exc}")

        with tempfile.TemporaryDirectory(prefix="compaction-trial-") as tmpdir:
            tmp_path = Path(tmpdir) / "compacted.db"
            # Copy handle: read-only URI, no query_only (VACUUM INTO is
            # rejected under query_only). It writes only the temp target.
            try:
                cp = sqlite3.connect(ro_uri, uri=True, timeout=30.0)
                try:
                    _load_vec_extension(cp)
                    # Target path cannot bind as a parameter; quote a real temp path.
                    cp.execute(f"VACUUM INTO '{tmp_path.as_posix().replace(chr(39), chr(39) * 2)}'")
                finally:
                    cp.close()
            except sqlite3.Error as exc:
                return _refuse(db, "vacuum-into-failed", error=f"{type(exc).__name__}: {exc}")

            try:
                post = _identity(db)
            except OSError as exc:
                return _refuse(db, "changed-during-scan", error=str(exc))
            if post != pre:
                return _refuse(db, "changed-during-scan", note=_QUIESCENT_NOTE)

            dst = sqlite3.connect(tmp_path, timeout=5.0)
            try:
                dst.execute("PRAGMA query_only = ON")
                _load_vec_extension(dst)
                dst_snapshot = _snapshot(dst)
                dst_fts = {t: _fts_probe(dst, t) for t in terms}
                vec_parity = _vec_parity_probe(src, dst)
            finally:
                dst.close()

            try:
                final = _identity(db)
            except OSError as exc:
                return _refuse(db, "changed-during-scan", error=str(exc))
            if final != pre:
                return _refuse(db, "changed-during-scan", note=_QUIESCENT_NOTE)

            fts_equal = bool(terms) and src_fts == dst_fts
            fts_all_real = bool(terms) and all(p.get("status") == "ok" for p in src_fts.values())
            counts_equal = src_snapshot["counts"] == dst_snapshot["counts"] and (
                src_snapshot["vec_dims"] == dst_snapshot["vec_dims"]
            )
            vec_ok = vec_parity.get("status") == "ok"
            quick_ok = bool(src_snapshot["quick_check"]["ok"]) and bool(dst_snapshot["quick_check"]["ok"])
            sizes = {
                "source_file_bytes": pre["size"],
                "compacted_file_bytes": tmp_path.stat().st_size,
                "saved_bytes": pre["size"] - tmp_path.stat().st_size,
                "source_freelist_bytes": src_snapshot["pages"]["freelist_bytes"],
            }
            report: dict[str, Any] = {
                "available": True,
                "db_path": str(db),
                "note": "Temporary copy only; source was never replaced, checkpointed, or truncated.",
                "quiescent_note": _QUIESCENT_NOTE,
                "terms": terms,
                "sizes": sizes,
                "source": src_snapshot,
                "compacted": dst_snapshot,
                "fts": {"source": src_fts, "compacted": dst_fts, "equal": fts_equal, "all_real_hits": fts_all_real},
                "vectors": vec_parity,
                "parity": {
                    "row_counts_equal": counts_equal,
                    "fts_ok": fts_equal and fts_all_real,
                    "vectors_ok": vec_ok,
                    "quick_check_ok": quick_ok,
                },
                "warnings": [],
            }
            if not terms:
                report["warnings"].append("no representative terms derivable; FTS parity vacuous (not passing)")
            elif not fts_all_real:
                report["warnings"].append("FTS parity needs real MATCH hits on every term; zero-hit/unavailable does not pass")
            if vec_parity.get("status") != "ok":
                report["warnings"].append(f"vector parity not passing: {vec_parity.get('status')}: {vec_parity.get('reason', '')}")
            json.dumps(report)
            return report
    finally:
        try:
            src.close()
        except Exception:  # noqa: BLE001 - close-path only
            pass


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Read-only VACUUM INTO compaction trial (temp copy only).")
    ap.add_argument("db", help="source SQLite DB path (never modified)")
    ap.add_argument("--json", action="store_true", help="print only the JSON report")
    args = ap.parse_args(argv)
    report = run_trial(args.db)
    if args.json:
        print(json.dumps(report, indent=2, ensure_ascii=False))
        if not report.get("available"):
            return 2
        return 0 if all(report["parity"].values()) else 1
    if not report.get("available"):
        print(f"REFUSED ({report.get('reason')}): {report.get('note', report.get('error', ''))}")
        print(json.dumps(report, indent=2, ensure_ascii=False))
        return 2
    s = report["sizes"]
    print(f"source={s['source_file_bytes']} compacted={s['compacted_file_bytes']} saved={s['saved_bytes']}")
    print(f"row_counts_equal={report['parity']['row_counts_equal']} fts_ok={report['parity']['fts_ok']}"
          f" vectors={report['vectors'].get('status')}")
    print(f"quick_check src={report['source']['quick_check']} dst={report['compacted']['quick_check']}")
    for w in report["warnings"]:
        print(f"warning: {w}")
    print(json.dumps(report, indent=2, ensure_ascii=False))
    ok = all(report["parity"].values())
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
