"""Git-index-style (size, mtime_ns, ctime_ns) -> SHA-256 fingerprint cache.

Avoids re-reading large PDFs and OCR artifacts on read-only probe/lineage checks
while guarding against sub-second filesystem timestamp ambiguity ("racy-git"
2-second window) and keeping all cache state strictly outside vault directories.
"""

from __future__ import annotations

import atexit
import contextlib
import hashlib
import os
import sqlite3
import sys
import threading
import time
from collections import OrderedDict
from collections.abc import Callable, Iterator, Sequence
from pathlib import Path

#: Never trust cached mtime/size for files modified within the last 2 seconds.
RACY_WINDOW_NS = 2_000_000_000
_MEMORY_MAX_ENTRIES = 8192
_COMPOSITE_PREFIX = "concat::"
_NONE_SENTINEL = "__NONE__"

_LOCK = threading.Lock()
_MEM_CACHE: OrderedDict[str, tuple[int, int, int, str]] = OrderedDict()
_THREAD_STATE = threading.local()
_POOLED_CONNS: list[sqlite3.Connection] = []


def resolve_user_cache_dir() -> Path:
    """Return user-local cache directory outside any vault."""
    override = os.environ.get("PAPERFORGE_CACHE_DIR", "").strip()
    if override:
        return Path(override)
    if sys.platform == "win32":
        local_app = os.environ.get("LOCALAPPDATA", "").strip()
        if local_app:
            return Path(local_app) / "PaperForge" / "cache"
        return Path.home() / "AppData" / "Local" / "PaperForge" / "cache"
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Caches" / "PaperForge"
    xdg_cache = os.environ.get("XDG_CACHE_HOME", "").strip()
    base = Path(xdg_cache) if xdg_cache else (Path.home() / ".cache")
    return base / "paperforge"


def _stat_cache_db_path() -> Path:
    return resolve_user_cache_dir() / "stat_cache_v1.sqlite3"


def _mem_get(key: str, sig: tuple[int, int, int]) -> str | None:
    with _LOCK:
        entry = _MEM_CACHE.get(key)
        if entry is None:
            return None
        if entry[:3] != sig:
            _MEM_CACHE.pop(key, None)
            return None
        _MEM_CACHE.move_to_end(key)
        return entry[3]


def _mem_put(key: str, sig: tuple[int, int, int], digest: str) -> None:
    with _LOCK:
        _MEM_CACHE[key] = (sig[0], sig[1], sig[2], digest)
        _MEM_CACHE.move_to_end(key)
        while len(_MEM_CACHE) > _MEMORY_MAX_ENTRIES:
            _MEM_CACHE.popitem(last=False)


def _init_schema(conn: sqlite3.Connection) -> None:
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA synchronous=NORMAL;")
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS file_stat_hashes (
            cache_key TEXT PRIMARY KEY,
            size_bytes INTEGER NOT NULL,
            mtime_ns INTEGER NOT NULL,
            ctime_ns INTEGER NOT NULL,
            sha256 TEXT NOT NULL
        );
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS file_stat_verdicts (
            cache_key TEXT PRIMARY KEY,
            size_bytes INTEGER NOT NULL,
            mtime_ns INTEGER NOT NULL,
            ctime_ns INTEGER NOT NULL,
            verdict TEXT NOT NULL
        );
        """
    )


def _get_thread_conns() -> dict[str, sqlite3.Connection]:
    conns = getattr(_THREAD_STATE, "conns", None)
    if conns is None:
        conns = {}
        _THREAD_STATE.conns = conns
    return conns


def _db_connect() -> sqlite3.Connection:
    db_path = _stat_cache_db_path().resolve()
    key = str(db_path)
    conns = _get_thread_conns()
    conn = conns.get(key)
    if conn is not None:
        try:
            conn.execute("SELECT 1")
            return conn
        except sqlite3.Error:
            conns.pop(key, None)
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path), timeout=2.0)
    _init_schema(conn)
    conns[key] = conn
    with _LOCK:
        _POOLED_CONNS.append(conn)
    return conn


def reset_stat_cache_connections() -> None:
    """Close all pooled SQLite connections (safe for Windows temp-dir cleanup)."""
    conns = getattr(_THREAD_STATE, "conns", None)
    if conns is not None:
        conns.clear()
    with _LOCK:
        for conn in _POOLED_CONNS:
            try:
                conn.close()
            except sqlite3.Error:
                pass
        _POOLED_CONNS.clear()


atexit.register(reset_stat_cache_connections)


@contextlib.contextmanager
def bypass_stat_cache() -> Iterator[None]:
    """Force fresh stat/hash/verdict computation without reading or writing cache."""
    depth = getattr(_THREAD_STATE, "bypass_depth", 0)
    _THREAD_STATE.bypass_depth = depth + 1
    try:
        yield
    finally:
        _THREAD_STATE.bypass_depth = depth


def _is_stat_cache_bypassed() -> bool:
    return getattr(_THREAD_STATE, "bypass_depth", 0) > 0 or (
        os.environ.get("PAPERFORGE_BYPASS_STAT_CACHE", "").strip() == "1"
    )


def _mix_stat_identity(stats: Sequence[os.stat_result]) -> int:
    """Compute a 62-bit fingerprint over size, mtime_ns, ctime_ns, and inode."""
    h = hashlib.sha256()
    for st in stats:
        part = (
            f"{int(st.st_size)}:{int(st.st_mtime_ns)}:"
            f"{int(getattr(st, 'st_ctime_ns', 0))}:{int(getattr(st, 'st_ino', 0))}|"
        )
        h.update(part.encode("ascii"))
    return int.from_bytes(h.digest()[:8], "big") & ((1 << 62) - 1)


@contextlib.contextmanager
def batch_stat_cache() -> Iterator[None]:
    """Preload stat-cache tables and defer SQLite commits on this thread."""
    depth = getattr(_THREAD_STATE, "batch_depth", 0)
    _THREAD_STATE.batch_depth = depth + 1
    if depth == 0:
        _THREAD_STATE.batch_resolved = {}
        _THREAD_STATE.batch_stats = {}
        _THREAD_STATE.batch_db_key = None
        _THREAD_STATE.batch_hashes = None
        _THREAD_STATE.batch_verdicts = None
        if not _is_stat_cache_bypassed():
            try:
                db_path = _stat_cache_db_path()
                if db_path.is_file():
                    resolved_db = str(db_path.resolve())
                    _THREAD_STATE.batch_db_key = resolved_db
                    conn = _db_connect()
                    _THREAD_STATE.batch_hashes = {
                        str(r[0]): (int(r[1]), int(r[2]), int(r[3]), str(r[4]))
                        for r in conn.execute(
                            "SELECT cache_key, size_bytes, mtime_ns, ctime_ns, sha256 FROM file_stat_hashes"
                        )
                    }
                    _THREAD_STATE.batch_verdicts = {
                        str(r[0]): (int(r[1]), int(r[2]), int(r[3]), str(r[4]))
                        for r in conn.execute(
                            "SELECT cache_key, size_bytes, mtime_ns, ctime_ns, verdict FROM file_stat_verdicts"
                        )
                    }
            except (sqlite3.Error, OSError):
                _THREAD_STATE.batch_hashes = None
                _THREAD_STATE.batch_verdicts = None
    try:
        yield
    finally:
        _THREAD_STATE.batch_depth = depth
        if depth == 0:
            dirty = getattr(_THREAD_STATE, "dirty_keys", None)
            if dirty:
                conns = _get_thread_conns()
                for k in list(dirty):
                    conn = conns.get(k)
                    if conn is not None:
                        try:
                            conn.commit()
                        except sqlite3.Error:
                            pass
                dirty.clear()
            _THREAD_STATE.batch_resolved = None
            _THREAD_STATE.batch_stats = None
            _THREAD_STATE.batch_db_key = None
            _THREAD_STATE.batch_hashes = None
            _THREAD_STATE.batch_verdicts = None


def _maybe_commit(conn: sqlite3.Connection, db_key: str) -> None:
    if getattr(_THREAD_STATE, "batch_depth", 0) > 0:
        dirty = getattr(_THREAD_STATE, "dirty_keys", None)
        if dirty is None:
            dirty = set()
            _THREAD_STATE.dirty_keys = dirty
        dirty.add(db_key)
    else:
        conn.commit()


def _db_get(key: str, sig: tuple[int, int, int], *, table: str = "file_stat_hashes", val_col: str = "sha256") -> str | None:
    if getattr(_THREAD_STATE, "batch_depth", 0) > 0:
        preloaded = (
            getattr(_THREAD_STATE, "batch_verdicts", None)
            if table == "file_stat_verdicts"
            else getattr(_THREAD_STATE, "batch_hashes", None)
        )
        if preloaded is not None:
            row = preloaded.get(key)
            if row is not None and row[:3] == sig:
                return row[3]
            return None
    try:
        db_path = _stat_cache_db_path()
        if not db_path.is_file():
            return None
        conn = _db_connect()
        row = conn.execute(
            f"SELECT size_bytes, mtime_ns, ctime_ns, {val_col} "
            f"FROM {table} WHERE cache_key = ?",
            (key,),
        ).fetchone()
        if row and (int(row[0]), int(row[1]), int(row[2])) == sig:
            return str(row[3])
    except (sqlite3.Error, OSError):
        return None
    return None


def _db_put(key: str, sig: tuple[int, int, int], val: str, *, table: str = "file_stat_hashes", val_col: str = "sha256") -> None:
    if getattr(_THREAD_STATE, "batch_depth", 0) > 0:
        preloaded = (
            getattr(_THREAD_STATE, "batch_verdicts", None)
            if table == "file_stat_verdicts"
            else getattr(_THREAD_STATE, "batch_hashes", None)
        )
        if preloaded is not None:
            preloaded[key] = (sig[0], sig[1], sig[2], val)
    try:
        db_key = getattr(_THREAD_STATE, "batch_db_key", None) if getattr(_THREAD_STATE, "batch_depth", 0) > 0 else None
        if not db_key:
            db_key = str(_stat_cache_db_path().resolve())
            if getattr(_THREAD_STATE, "batch_depth", 0) > 0:
                _THREAD_STATE.batch_db_key = db_key
        conn = _db_connect()
        conn.execute(
            f"""
            INSERT OR REPLACE INTO {table}
                (cache_key, size_bytes, mtime_ns, ctime_ns, {val_col})
            VALUES (?, ?, ?, ?, ?)
            """,
            (key, sig[0], sig[1], sig[2], val),
        )
        _maybe_commit(conn, db_key)
    except (sqlite3.Error, OSError):
        pass


def _batch_resolve_and_stat(raw: Path | str) -> tuple[Path, os.stat_result | None]:
    """Resolve and stat *raw*, memoized per batch when not bypassed."""
    in_batch = getattr(_THREAD_STATE, "batch_depth", 0) > 0 and not _is_stat_cache_bypassed()
    if in_batch:
        raw_key = str(raw)
        res_map: dict[str, Path] | None = getattr(_THREAD_STATE, "batch_resolved", None)
        st_map: dict[str, os.stat_result | None] | None = getattr(_THREAD_STATE, "batch_stats", None)
        resolved = res_map.get(raw_key) if res_map is not None else None
        if resolved is None:
            resolved = Path(raw).resolve()
            if res_map is not None:
                res_map[raw_key] = resolved
        r_key = str(resolved)
        if st_map is not None and r_key in st_map:
            return resolved, st_map[r_key]
        try:
            st: os.stat_result | None = resolved.stat()
        except OSError:
            st = None
        if st_map is not None:
            st_map[r_key] = st
        return resolved, st
    resolved = Path(raw).resolve()
    try:
        st = resolved.stat()
    except OSError:
        st = None
    return resolved, st


def _stream_sha256_hex(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def cached_sha256_hex(path: Path) -> str:
    """Return SHA-256 hex digest for *path*, backed by a racy-git-safe stat cache."""
    if _is_stat_cache_bypassed():
        return _stream_sha256_hex(Path(path).resolve())
    resolved, st = _batch_resolve_and_stat(path)
    if st is None:
        return _stream_sha256_hex(resolved)
    now_ns = time.time_ns()
    is_racy = abs(now_ns - st.st_mtime_ns) < RACY_WINDOW_NS
    sig = (int(st.st_size), int(st.st_mtime_ns), _mix_stat_identity((st,)))
    key = str(resolved)

    if not is_racy:
        cached = _mem_get(key, sig)
        if cached is not None:
            return cached
        cached = _db_get(key, sig)
        if cached is not None:
            _mem_put(key, sig, cached)
            return cached

    digest = _stream_sha256_hex(resolved)
    if not is_racy:
        _mem_put(key, sig, digest)
        _db_put(key, sig, digest)
    return digest


def cached_concat_sha256_hex(paths: Sequence[Path]) -> str | None:
    """Return SHA-256 over the exact concatenation of *paths*, or ``None`` if any is missing."""
    import stat as _stat_mod

    resolved_paths: list[Path] = []
    stats: list[os.stat_result] = []
    for raw in paths:
        resolved, st = _batch_resolve_and_stat(raw)
        if st is None or not _stat_mod.S_ISREG(st.st_mode):
            return None
        resolved_paths.append(resolved)
        stats.append(st)

    now_ns = time.time_ns()
    bypass = _is_stat_cache_bypassed()
    all_non_racy = (not bypass) and all(abs(now_ns - st.st_mtime_ns) >= RACY_WINDOW_NS for st in stats)

    # Pack all constituent stat stamps into a deterministic single key + aggregate sig.
    composite_key = _COMPOSITE_PREFIX + "|".join(str(p) for p in resolved_paths)
    agg_sig = _aggregate_stat_sig(stats)

    if all_non_racy:
        cached = _mem_get(composite_key, agg_sig)
        if cached is not None:
            return cached
        cached = _db_get(composite_key, agg_sig)
        if cached is not None:
            _mem_put(composite_key, agg_sig, cached)
            return cached

    digest = hashlib.sha256()
    for p in resolved_paths:
        with p.open("rb") as handle:
            for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                digest.update(chunk)
    hex_digest = digest.hexdigest()

    if all_non_racy:
        _mem_put(composite_key, agg_sig, hex_digest)
        _db_put(composite_key, agg_sig, hex_digest)
    return hex_digest


def _aggregate_stat_sig(stats: Sequence[os.stat_result]) -> tuple[int, int, int]:
    total_size = sum(int(st.st_size) for st in stats)
    max_mtime = max((int(st.st_mtime_ns) for st in stats), default=0)
    return (total_size, max_mtime, _mix_stat_identity(stats))


def cached_stat_verdict(
    paths: Sequence[Path],
    namespace: str,
    compute: Callable[[], str | None],
) -> str | None:
    """Return a stat-cached string/None verdict for *paths*, guarded by RACY_WINDOW_NS."""
    if _is_stat_cache_bypassed():
        return compute()
    import stat as _stat_mod

    resolved_paths: list[Path] = []
    stats: list[os.stat_result] = []
    for raw in paths:
        resolved, st = _batch_resolve_and_stat(raw)
        if st is None or not _stat_mod.S_ISREG(st.st_mode):
            return compute()
        resolved_paths.append(resolved)
        stats.append(st)

    now_ns = time.time_ns()
    all_non_racy = all(abs(now_ns - st.st_mtime_ns) >= RACY_WINDOW_NS for st in stats)
    cache_key = f"verdict::{namespace}::" + "|".join(str(p) for p in resolved_paths)
    agg_sig = _aggregate_stat_sig(stats)

    if all_non_racy:
        cached = _mem_get(cache_key, agg_sig)
        if cached is not None:
            return None if cached == _NONE_SENTINEL else cached
        cached = _db_get(cache_key, agg_sig, table="file_stat_verdicts", val_col="verdict")
        if cached is not None:
            _mem_put(cache_key, agg_sig, cached)
            return None if cached == _NONE_SENTINEL else cached

    verdict = compute()
    if all_non_racy:
        encoded = _NONE_SENTINEL if verdict is None else str(verdict)
        _mem_put(cache_key, agg_sig, encoded)
        _db_put(cache_key, agg_sig, encoded, table="file_stat_verdicts", val_col="verdict")
    return verdict


def clear_memory_cache() -> None:
    """Clear in-process stat cache entries (intended for tests)."""
    with _LOCK:
        _MEM_CACHE.clear()
