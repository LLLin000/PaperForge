#!/usr/bin/env python3
"""CI Scale, Safety & Performance Budget Gate (Defense 2) for PaperForge VaultHealthEngine.

Stdlib-only Python 3.11+. Synthesizes a realistic 1,000-paper dirty vault in an
isolated temp directory, runs strict latency, scoping, cache-freshness, restore
SHA-256 fidelity, concurrency-lock, and RSS-soak gates against the compiled
`paperforge-daemon` binary, cleans up in `finally`, and exits 0 iff ALL pass.

Usage:
    python -I scripts/dev/ci_scale_perf_gate.py [--bin <daemon_path>] [--json-out <path>]
"""

from __future__ import annotations

import argparse
import ctypes
import hashlib
import json
import os
import pathlib
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import traceback
from contextlib import contextmanager
from typing import Iterator

DEFAULT_BIN = pathlib.Path.home() / ".paperforge" / "bin" / (
    "paperforge-daemon.exe" if os.name == "nt" else "paperforge-daemon"
)

# Hard CI latency, safety, and memory budgets
BUDGET_FAST_SCAN_MS = 800.0
BUDGET_DEEP_SCAN_MS = 6000.0
BUDGET_SCOPED_APPLY_MS = 600.0
BUDGET_ROUNDTRIP_MS = 15000.0
BUDGET_SOAK_RSS_GROWTH_MB = 20.0
SOAK_CYCLES = 10

PAPER_COUNT = 1000
TRAP_INDICES = (17, 199, 412, 703, 998)


def _unlink_reparse_and_rmtree(path: pathlib.Path) -> None:
    if not path.exists():
        return
    if os.name == "nt":
        for root, dirs, _files in os.walk(path, topdown=True):
            for d in list(dirs):
                full = pathlib.Path(root) / d
                try:
                    st = os.lstat(full)
                    if getattr(st, "st_file_attributes", 0) & 0x0400:
                        subprocess.run(
                            ["cmd", "/c", "rmdir", str(full)],
                            capture_output=True,
                            timeout=5,
                        )
                        dirs.remove(d)
                except OSError:
                    pass
    shutil.rmtree(path, ignore_errors=True)


def _sha256_file(path: pathlib.Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        while chunk := fh.read(65536):
            h.update(chunk)
    return h.hexdigest()


def _zkey(idx: int) -> str:
    return f"P{idx:07d}"


def _read_rss_mb(pid: int) -> float:
    """Best-effort cross-platform RSS measurement in MiB (stdlib-only)."""
    try:
        if os.name == "nt":
            class _PROCESS_MEMORY_COUNTERS(ctypes.Structure):
                _fields_ = [
                    ("cb", ctypes.c_uint32),
                    ("PageFaultCount", ctypes.c_uint32),
                    ("PeakWorkingSetSize", ctypes.c_size_t),
                    ("WorkingSetSize", ctypes.c_size_t),
                    ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
                    ("QuotaPagedPoolUsage", ctypes.c_size_t),
                    ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
                    ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                    ("PagefileUsage", ctypes.c_size_t),
                    ("PeakPagefileUsage", ctypes.c_size_t),
                ]

            k32 = ctypes.windll.kernel32
            psapi = ctypes.windll.psapi
            PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
            PROCESS_VM_READ = 0x0010
            k32.OpenProcess.restype = ctypes.c_void_p
            handle = k32.OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, False, pid
            )
            if not handle:
                return -1.0
            try:
                pmc = _PROCESS_MEMORY_COUNTERS()
                pmc.cb = ctypes.sizeof(pmc)
                if psapi.GetProcessMemoryInfo(
                    ctypes.c_void_p(handle), ctypes.byref(pmc), pmc.cb
                ):
                    return pmc.WorkingSetSize / (1024.0 * 1024.0)
                return -1.0
            finally:
                k32.CloseHandle(ctypes.c_void_p(handle))

        status_path = pathlib.Path(f"/proc/{pid}/status")
        if status_path.is_file():
            for line in status_path.read_text(encoding="utf-8", errors="ignore").splitlines():
                if line.startswith("VmRSS:"):
                    parts = line.split()
                    if len(parts) >= 2:
                        return int(parts[1]) / 1024.0

        cp = subprocess.run(
            ["ps", "-o", "rss=", "-p", str(pid)],
            capture_output=True,
            text=True,
            timeout=5,
        )
        if cp.returncode == 0 and cp.stdout.strip():
            return int(cp.stdout.strip()) / 1024.0
    except Exception:
        pass
    return -1.0


@contextmanager
def _exclusive_advisory_lock(lock_path: pathlib.Path) -> Iterator[None]:
    """Acquire an exclusive non-blocking advisory lock matching Rust platform::acquire_advisory_lock."""
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    if not lock_path.exists():
        lock_path.write_text("held-by-ci-scale-perf-gate", encoding="utf-8")

    if os.name == "nt":
        class _OVERLAPPED(ctypes.Structure):
            _fields_ = [
                ("Internal", ctypes.c_void_p),
                ("InternalHigh", ctypes.c_void_p),
                ("Offset", ctypes.c_uint32),
                ("OffsetHigh", ctypes.c_uint32),
                ("hEvent", ctypes.c_void_p),
            ]

        k32 = ctypes.windll.kernel32
        k32.CreateFileW.restype = ctypes.c_void_p
        ov = _OVERLAPPED()
        handle = k32.CreateFileW(
            str(lock_path),
            0xC0000000,  # GENERIC_READ | GENERIC_WRITE
            0x3,         # FILE_SHARE_READ | FILE_SHARE_WRITE
            None,
            3,           # OPEN_EXISTING
            0x80,        # FILE_ATTRIBUTE_NORMAL
            None,
        )
        if not handle or handle in (-1, 0xFFFFFFFFFFFFFFFF):
            raise RuntimeError(f"Failed to open lock file {lock_path}")
        locked = bool(
            k32.LockFileEx(
                ctypes.c_void_p(handle),
                0x3,  # LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY
                0,
                1,
                0,
                ctypes.byref(ov),
            )
        )
        if not locked:
            k32.CloseHandle(ctypes.c_void_p(handle))
            raise RuntimeError(f"Failed to acquire LockFileEx on {lock_path}")
        try:
            yield
        finally:
            k32.UnlockFileEx(ctypes.c_void_p(handle), 0, 1, 0, ctypes.byref(ov))
            k32.CloseHandle(ctypes.c_void_p(handle))
    else:
        import fcntl

        fh = lock_path.open("r+b")
        try:
            fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            try:
                yield
            finally:
                fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
        finally:
            fh.close()


class DaemonClient:
    def __init__(self, bin_path: pathlib.Path, tmp_dir: pathlib.Path):
        env = os.environ.copy()
        daemon_tmp = tmp_dir / "daemon_tmp"
        daemon_tmp.mkdir(parents=True, exist_ok=True)
        env["TMP"] = str(daemon_tmp)
        env["TEMP"] = str(daemon_tmp)
        env["TMPDIR"] = str(daemon_tmp)
        self.proc = subprocess.Popen(
            [str(bin_path), "--stdio"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=env,
        )
        self._lock = threading.Lock()
        self._rid = 0

    def call(
        self, req: dict, timeout: float = 120.0
    ) -> tuple[dict, dict | str | None, float]:
        assert self.proc.stdin is not None and self.proc.stdout is not None
        with self._lock:
            self._rid += 1
            rid = self._rid
            payload = dict(req)
            payload["id"] = rid
            t0 = time.perf_counter()
            self.proc.stdin.write(json.dumps(payload, ensure_ascii=False) + "\n")
            self.proc.stdin.flush()
            deadline = time.time() + timeout
            while time.time() < deadline:
                line = self.proc.stdout.readline()
                if not line:
                    return (
                        {"ok": False, "stderr": "EOF"},
                        None,
                        (time.perf_counter() - t0) * 1000.0,
                    )
                line = line.strip()
                if not line:
                    continue
                try:
                    resp = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if resp.get("id") == rid:
                    ms = (time.perf_counter() - t0) * 1000.0
                    stdout_raw = (resp.get("stdout") or "").strip()
                    parsed: dict | str | None = None
                    if stdout_raw:
                        try:
                            parsed = json.loads(stdout_raw)
                        except json.JSONDecodeError:
                            parsed = stdout_raw
                    return resp, parsed, ms
            return (
                {"ok": False, "stderr": "TIMEOUT"},
                None,
                (time.perf_counter() - t0) * 1000.0,
            )

    def close(self) -> None:
        try:
            self.call({"op": "shutdown"}, timeout=5.0)
        except Exception:
            pass
        try:
            if self.proc.stdin is not None:
                self.proc.stdin.close()
            self.proc.wait(timeout=5.0)
        except Exception:
            self.proc.kill()


def _build_dirty_vault(root: pathlib.Path) -> dict[str, object]:
    """Synthesize a 1,000-paper realistic dirty vault and record SHA-256 ground truth."""
    vault = root / "vault_1000"
    eng = vault / ".paperforge"
    idx_dir = eng / "indexes"
    lit = vault / "Resources" / "Literature"
    dom = lit / "Ortho"
    nest = lit / "Literature"
    custom_dir = nest / "我的综述草稿"

    idx_dir.mkdir(parents=True, exist_ok=True)
    dom.mkdir(parents=True, exist_ok=True)
    custom_dir.mkdir(parents=True, exist_ok=True)

    cfg = {
        "schema_version": 2,
        "vault_config": {
            "system_dir": ".paperforge",
            "resources_dir": "Resources",
            "literature_dir": "Resources/Literature",
        },
        "domain_mode": "per_collection",
        "vector_db_provider_type": "openai_sdk",
    }
    (vault / "paperforge.json").write_text(
        json.dumps(cfg, ensure_ascii=False), encoding="utf-8"
    )

    trap_set = set(TRAP_INDICES)
    protected_hashes: dict[str, str] = {}
    safe_restore_hashes: dict[str, str] = {}
    safe_legacy_paths: list[pathlib.Path] = []
    safe_nested_dirs: list[pathlib.Path] = []
    trap_legacy_paths: list[pathlib.Path] = []
    trap_nested_paths: list[pathlib.Path] = []
    library_items: list[dict[str, str]] = []
    db_rows: list[tuple[str, str, str, str, str, str, str, str]] = []

    for i in range(PAPER_COUNT):
        k = _zkey(i)
        title = f"Paper Title {i}"
        ws = dom / f"{k} - {title}"
        nws = nest / f"{k} - {title}"
        ws.mkdir(exist_ok=True)
        nws.mkdir(exist_ok=True)

        canon_text = (
            f"---\nzotero_key: {k}\n---\n"
            f"# {title}\n"
            f"- Collection: Ortho\n\n"
            f"Shared body content for paper {i}.\n"
        )
        canon_path = ws / f"{k}.md"
        canon_path.write_text(canon_text, encoding="utf-8")
        protected_hashes[str(canon_path)] = _sha256_file(canon_path)

        leg_path = ws / f"{k} - {title}.md"
        nest_md = nws / f"{k}.md"

        if i in trap_set:
            trap_text = canon_text + f"\nUnique human insight for trap {i}!\n"
            leg_path.write_text(trap_text, encoding="utf-8")
            nest_md.write_text(trap_text, encoding="utf-8")
            protected_hashes[str(leg_path)] = _sha256_file(leg_path)
            protected_hashes[str(nest_md)] = _sha256_file(nest_md)
            trap_legacy_paths.append(leg_path)
            trap_nested_paths.append(nest_md)
        else:
            if i % 3 == 0:
                leg_text = (
                    f"---\nzotero_key: {k}\n---\n"
                    f"# {title.lower()}.\n"
                    f"- Collection: Ortho, Ortho/Sub\n\n"
                    f"Shared body content for paper {i}.\n"
                )
            else:
                leg_text = canon_text
            leg_path.write_text(leg_text, encoding="utf-8")
            nest_md.write_text(canon_text, encoding="utf-8")
            if i % 5 == 0:
                tmp_meta = nws / ".paper-meta.json.abcd1234.tmp"
                tmp_meta.write_text('{"tmp":true}', encoding="utf-8")
                safe_restore_hashes[str(tmp_meta)] = _sha256_file(tmp_meta)
            safe_restore_hashes[str(leg_path)] = _sha256_file(leg_path)
            safe_restore_hashes[str(nest_md)] = _sha256_file(nest_md)
            safe_legacy_paths.append(leg_path)
            safe_nested_dirs.append(nws)

        rel_canon = f"Resources/Literature/Ortho/{k} - {title}/{k}.md"
        library_items.append({"zotero_key": k, "title": title, "domain": "Ortho"})
        db_rows.append(
            (
                k,
                title,
                "pending",
                rel_canon,
                rel_canon,
                f"Resources/Literature/Ortho/{k} - {title}",
                "",
                "2026-01-01T00:00:00Z",
            )
        )

    # Custom user folder and standalone note inside Literature/Literature
    draft_path = custom_dir / "draft.md"
    draft_path.write_text("# 我的综述草稿\n\nDo not touch this chapter draft.\n", encoding="utf-8")
    notes_path = nest / "notes.md"
    notes_path.write_text("Standalone research notes inside nested directory.\n", encoding="utf-8")
    protected_hashes[str(draft_path)] = _sha256_file(draft_path)
    protected_hashes[str(notes_path)] = _sha256_file(notes_path)

    # Leftover migration journal for single-item scoping check
    journal_path = eng / ".migration-journal.json"
    journal_path.write_text(json.dumps({"step": "done", "legacy": True}), encoding="utf-8")

    # Formal library index
    (idx_dir / "formal-library.json").write_text(
        json.dumps({"items": library_items}, ensure_ascii=False), encoding="utf-8"
    )

    # >10 MB bloated SQLite DB with papers table + deleted padding rows
    db_path = idx_dir / "paperforge.db"
    conn = sqlite3.connect(db_path)
    try:
        conn.execute(
            "CREATE TABLE papers ("
            "zotero_key TEXT PRIMARY KEY, "
            "title TEXT, "
            "ocr_status TEXT, "
            "main_note_path TEXT, "
            "note_path TEXT, "
            "paper_root TEXT, "
            "fulltext_path TEXT, "
            "updated_at TEXT"
            ")"
        )
        conn.executemany(
            "INSERT INTO papers VALUES (?, ?, ?, ?, ?, ?, ?, ?)", db_rows
        )
        conn.execute("CREATE TABLE pad (x BLOB)")
        pad_blob = b"P" * 100_000
        conn.executemany("INSERT INTO pad VALUES (?)", [(pad_blob,) for _ in range(130)])
        conn.execute("DELETE FROM pad")
        conn.commit()
    finally:
        conn.close()

    db_size_bytes = db_path.stat().st_size
    if db_size_bytes <= 10 * 1024 * 1024:
        raise RuntimeError(f"Expected bloated DB > 10 MB, got {db_size_bytes} bytes")

    return {
        "vault": vault,
        "db_path": db_path,
        "db_size_bytes": db_size_bytes,
        "journal_path": journal_path,
        "draft_path": draft_path,
        "notes_path": notes_path,
        "protected_hashes": protected_hashes,
        "safe_restore_hashes": safe_restore_hashes,
        "safe_legacy_paths": safe_legacy_paths,
        "safe_nested_dirs": safe_nested_dirs,
        "trap_legacy_paths": trap_legacy_paths,
        "trap_nested_paths": trap_nested_paths,
    }


def _find_finding(findings: list[dict], check_id: str, tier: int | None = None) -> dict | None:
    for f in findings:
        if f.get("check_id") == check_id and (tier is None or f.get("tier") == tier):
            return f
    return None


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="CI Scale & Perf Budget Gate for PaperForge VaultHealthEngine"
    )
    parser.add_argument(
        "--bin",
        default=str(DEFAULT_BIN),
        help="Path to paperforge-daemon binary (defaults to ~/.paperforge/bin/paperforge-daemon[.exe])",
    )
    parser.add_argument(
        "--json-out",
        default="",
        help="Optional path to write JSON metrics & gate results",
    )
    args = parser.parse_args(argv)

    bin_path = pathlib.Path(args.bin)
    if not bin_path.is_file():
        print(f"ERROR: daemon binary not found: {bin_path}", file=sys.stderr)
        return 2

    checks: list[dict[str, object]] = []

    def record(name: str, ok: bool, value_ms: float | None, budget: str, detail: str) -> None:
        checks.append(
            {
                "name": name,
                "status": "PASS" if ok else "FAIL",
                "elapsed_ms": round(value_ms, 2) if value_ms is not None else None,
                "budget": budget,
                "detail": detail,
            }
        )

    tmp_root = pathlib.Path(tempfile.mkdtemp(prefix="pf-ci-scale-perf-"))
    daemon: DaemonClient | None = None
    total_t0 = time.perf_counter()

    try:
        fixture = _build_dirty_vault(tmp_root)
        vault: pathlib.Path = fixture["vault"]  # type: ignore[assignment]
        journal_path: pathlib.Path = fixture["journal_path"]  # type: ignore[assignment]
        protected_hashes: dict[str, str] = fixture["protected_hashes"]  # type: ignore[assignment]
        safe_restore_hashes: dict[str, str] = fixture["safe_restore_hashes"]  # type: ignore[assignment]
        safe_legacy_paths: list[pathlib.Path] = fixture["safe_legacy_paths"]  # type: ignore[assignment]
        safe_nested_dirs: list[pathlib.Path] = fixture["safe_nested_dirs"]  # type: ignore[assignment]
        db_size_mb = float(fixture["db_size_bytes"]) / (1024.0 * 1024.0)  # type: ignore[arg-type]

        daemon = DaemonClient(bin_path, tmp_root)

        # Warm ping so binary startup cost does not skew fast-scan timing
        rp, _, _ = daemon.call({"op": "ping"}, timeout=15.0)
        if not rp.get("ok"):
            raise RuntimeError(f"Daemon ping failed: {rp}")

        # 1. Fast scan latency budget (< 800ms)
        rf, pf, fast_wall_ms = daemon.call(
            {"op": "health.scan", "vault": str(vault), "mode": "fast"}, timeout=30.0
        )
        fast_data = pf.get("data") if isinstance(pf, dict) and isinstance(pf.get("data"), dict) else {}
        fast_inner_ms = float(fast_data.get("elapsed_ms", 999999.0))
        fast_err = (pf.get("error") or {}).get("code", "") if isinstance(pf, dict) and isinstance(pf.get("error"), dict) else ""
        record(
            "health.scan(fast)",
            bool(rf.get("ok")) and bool(fast_data) and fast_wall_ms < BUDGET_FAST_SCAN_MS and fast_inner_ms < BUDGET_FAST_SCAN_MS,
            fast_wall_ms,
            f"< {BUDGET_FAST_SCAN_MS:.0f}ms",
            (
                f"error={fast_err or rf.get('stderr')}"
                if not fast_data
                else f"wall={fast_wall_ms:.1f}ms inner={fast_inner_ms:.1f}ms db={db_size_mb:.1f}MB"
            ),
        )

        # 2. Deep scan latency budget (< 6000ms) + exact classification
        rd, pd, deep_wall_ms = daemon.call(
            {"op": "health.scan", "vault": str(vault), "mode": "deep"}, timeout=60.0
        )
        deep_data = pd.get("data") if isinstance(pd, dict) and isinstance(pd.get("data"), dict) else {}
        deep_inner_ms = float(deep_data.get("elapsed_ms", 999999.0))
        findings = deep_data.get("findings", []) if isinstance(deep_data.get("findings"), list) else []
        nest_t2 = _find_finding(findings, "workspace.nested_same_name_dir", tier=2)
        nest_t3 = _find_finding(findings, "workspace.nested_same_name_dir", tier=3)
        leg_t2 = _find_finding(findings, "workspace.coexisting_legacy_note", tier=2)
        leg_t3 = _find_finding(findings, "workspace.coexisting_legacy_note", tier=3)
        mig_t1 = _find_finding(findings, "layout.interrupted_migration", tier=1)
        exact_counts = (
            nest_t2 is not None and nest_t2.get("affected_count") == 995
            and nest_t3 is not None and nest_t3.get("affected_count") == 7  # 5 traps + 我的综述草稿 + notes.md
            and leg_t2 is not None and leg_t2.get("affected_count") == 995
            and leg_t3 is not None and leg_t3.get("affected_count") == 5
            and mig_t1 is not None
        )
        record(
            "health.scan(deep)",
            bool(rd.get("ok")) and deep_wall_ms < BUDGET_DEEP_SCAN_MS and exact_counts,
            deep_wall_ms,
            f"< {BUDGET_DEEP_SCAN_MS:.0f}ms",
            (
                f"wall={deep_wall_ms:.1f}ms inner={deep_inner_ms:.1f}ms "
                f"nest=({nest_t2.get('affected_count') if nest_t2 else -1}/{nest_t3.get('affected_count') if nest_t3 else -1}) "
                f"leg=({leg_t2.get('affected_count') if leg_t2 else -1}/{leg_t3.get('affected_count') if leg_t3 else -1}) "
                f"mig_t1={mig_t1 is not None}"
            ),
        )

        # 3. Single-item scoped apply (< 600ms) + category isolation
        rs, ps, scoped_ms = daemon.call(
            {
                "op": "health.apply",
                "vault": str(vault),
                "check_ids": ["layout.interrupted_migration"],
                "confirm_tier2": True,
            },
            timeout=30.0,
        )
        scoped_ok_flag = bool(rs.get("ok")) and isinstance(ps, dict) and bool(ps.get("ok"))
        journal_archived = not journal_path.exists()
        legacy_untouched = all(p.is_file() for p in safe_legacy_paths)
        nested_untouched = all(d.is_dir() for d in safe_nested_dirs)
        scoped_err = (
            (ps.get("error") or {}).get("code", "")
            if isinstance(ps, dict) and isinstance(ps.get("error"), dict)
            else ""
        )
        record(
            "health.apply(scoped)",
            scoped_ok_flag and scoped_ms < BUDGET_SCOPED_APPLY_MS and journal_archived and legacy_untouched and nested_untouched,
            scoped_ms,
            f"< {BUDGET_SCOPED_APPLY_MS:.0f}ms",
            (
                f"ok={scoped_ok_flag} err={scoped_err or rs.get('stderr')} "
                f"journal_gone={journal_archived} safe_legacy_untouched={legacy_untouched} safe_nested_untouched={nested_untouched}"
            ),
        )

        # 4. Concurrency lock check: holding health.apply.lock returns HEALTH_APPLY_BUSY
        lock_path = vault / ".paperforge" / "health.apply.lock"
        lock_t0 = time.perf_counter()
        with _exclusive_advisory_lock(lock_path):
            rl, pl, _ = daemon.call(
                {"op": "health.apply", "vault": str(vault), "dry_run": False},
                timeout=15.0,
            )
            err_code = (
                ((pl or {}).get("error") or {}).get("code", "")
                if isinstance(pl, dict)
                else ""
            )
            busy_ok = (
                (not rl.get("ok") or (isinstance(pl, dict) and pl.get("ok") is False))
                and err_code == "HEALTH_APPLY_BUSY"
            )
        lock_ms = (time.perf_counter() - lock_t0) * 1000.0
        record(
            "health.apply(lock_busy)",
            busy_ok,
            lock_ms,
            "HEALTH_APPLY_BUSY",
            f"code={err_code!r}",
        )

        # 5. Full apply -> immediate storage.snapshot(refresh=false) cache freshness
        #    -> safety verification -> full trash_restore byte-for-byte SHA-256 (< 15000ms)
        daemon.call({"op": "storage.snapshot", "vault": str(vault), "refresh": True}, timeout=60.0)
        rt_t0 = time.perf_counter()
        ra, pa, apply_ms = daemon.call(
            {"op": "health.apply", "vault": str(vault), "confirm_tier2": True},
            timeout=120.0,
        )
        apply_data = pa.get("data") if isinstance(pa, dict) and isinstance(pa.get("data"), dict) else {}
        batch_ids = [b for b in apply_data.get("trash_batch_ids", []) if isinstance(b, str) and b]

        # Immediate cache freshness check with refresh=False
        rsnap, psnap, snap_ms = daemon.call(
            {"op": "storage.snapshot", "vault": str(vault), "refresh": False},
            timeout=30.0,
        )
        trash_obj = (psnap or {}).get("trash", {}) if isinstance(psnap, dict) else {}
        groups = trash_obj.get("groups") or trash_obj.get("batches") or []
        seen_ids = {
            g.get("group_id") or g.get("id")
            for g in groups
            if isinstance(g, dict)
        }
        cache_fresh = bool(batch_ids) and all(bid in seen_ids for bid in batch_ids)

        # Verify false positives (0 safe items left behind) and false negatives (0 protected items altered)
        false_positives = sum(1 for p in safe_legacy_paths if p.exists()) + sum(
            1 for d in safe_nested_dirs if d.exists()
        )
        false_negatives = 0
        for p_str, exp_sha in protected_hashes.items():
            fp = pathlib.Path(p_str)
            if not fp.is_file() or _sha256_file(fp) != exp_sha:
                false_negatives += 1

        # Restore every Trash batch produced by full apply
        restore_starts_ok = True
        for bid in batch_ids:
            rr, pr, _ = daemon.call(
                {
                    "op": "storage.op.start",
                    "vault": str(vault),
                    "action": "trash_restore",
                    "group_id": bid,
                },
                timeout=60.0,
            )
            if not (rr.get("ok") and (pr is None or (isinstance(pr, dict) and pr.get("ok", True)))):
                restore_starts_ok = False
                break
            # Wait for this background restore op to finish (`active == False`) before starting next batch
            deadline = time.time() + 15.0
            while time.time() < deadline:
                _, pst, _ = daemon.call(
                    {"op": "storage.op.status", "vault": str(vault)}, timeout=10.0
                )
                if isinstance(pst, dict) and pst.get("active") is False:
                    break
                time.sleep(0.05)

        # Wait briefly if the last batch is still flushing to disk
        deadline = time.time() + 15.0
        while time.time() < deadline:
            if all(pathlib.Path(p_str).is_file() for p_str in safe_restore_hashes):
                break
            time.sleep(0.1)

        missing_restored = 0
        sha_mismatched = 0
        for p_str, exp_sha in safe_restore_hashes.items():
            fp = pathlib.Path(p_str)
            if not fp.is_file():
                missing_restored += 1
            elif _sha256_file(fp) != exp_sha:
                sha_mismatched += 1

        roundtrip_ms = (time.perf_counter() - rt_t0) * 1000.0

        record(
            "safety.traps_and_user_files",
            false_negatives == 0 and false_positives == 0,
            None,
            "fn=0 fp=0",
            f"false_neg={false_negatives} false_pos={false_positives} protected_checked={len(protected_hashes)}",
        )
        record(
            "cache_freshness(refresh=false)",
            bool(rsnap.get("ok")) and cache_fresh,
            snap_ms,
            "cache_fresh=True",
            f"batches={batch_ids} cache_fresh={cache_fresh}",
        )
        record(
            "apply_plus_restore_roundtrip",
            bool(ra.get("ok"))
            and restore_starts_ok
            and roundtrip_ms < BUDGET_ROUNDTRIP_MS
            and missing_restored == 0
            and sha_mismatched == 0,
            roundtrip_ms,
            f"< {BUDGET_ROUNDTRIP_MS:.0f}ms",
            (
                f"apply={apply_ms:.0f}ms total={roundtrip_ms:.0f}ms batches={len(batch_ids)} "
                f"checked={len(safe_restore_hashes)} missing={missing_restored} sha_mismatch={sha_mismatched}"
            ),
        )

        # 6. 10-cycle scan soak RSS growth (< 20 MB)
        soak_t0 = time.perf_counter()
        # Warmup pair
        daemon.call({"op": "health.scan", "vault": str(vault), "mode": "fast"}, timeout=30.0)
        daemon.call({"op": "health.scan", "vault": str(vault), "mode": "deep"}, timeout=60.0)
        rss_start = _read_rss_mb(daemon.proc.pid)
        cycle_ms: list[float] = []
        for _ in range(SOAK_CYCLES):
            _, _, msf = daemon.call({"op": "health.scan", "vault": str(vault), "mode": "fast"}, timeout=30.0)
            _, _, msd = daemon.call({"op": "health.scan", "vault": str(vault), "mode": "deep"}, timeout=60.0)
            cycle_ms.append(msf + msd)
        rss_end = _read_rss_mb(daemon.proc.pid)
        soak_total_ms = (time.perf_counter() - soak_t0) * 1000.0
        if rss_start > 0 and rss_end > 0:
            rss_delta = rss_end - rss_start
            rss_ok = rss_delta < BUDGET_SOAK_RSS_GROWTH_MB
            rss_detail = (
                f"rss={rss_start:.1f}->{rss_end:.1f}MB (delta={rss_delta:+.1f}MB) "
                f"avg_pair={sum(cycle_ms)/len(cycle_ms):.0f}ms"
            )
        else:
            rss_delta = 0.0
            rss_ok = True
            rss_detail = f"rss_unavailable avg_pair={sum(cycle_ms)/len(cycle_ms):.0f}ms"

        record(
            f"soak_{SOAK_CYCLES}_cycles_rss",
            rss_ok,
            soak_total_ms,
            f"< +{BUDGET_SOAK_RSS_GROWTH_MB:.0f}MB",
            rss_detail,
        )

    except Exception as exc:
        record(
            "unexpected_exception",
            False,
            None,
            "no error",
            f"{exc} | {traceback.format_exc()[-240:].replace(chr(10), ' ')}",
        )
    finally:
        if daemon is not None:
            daemon.close()
        _unlink_reparse_and_rmtree(tmp_root)

    total_ms = (time.perf_counter() - total_t0) * 1000.0
    passed = sum(1 for c in checks if c["status"] == "PASS")
    failed = sum(1 for c in checks if c["status"] == "FAIL")

    print("\n=== CI Scale & Perf Budget Gate (1,000-paper dirty vault) ===")
    print(f"{'Check':<32} {'Status':<6} {'Elapsed':>9}  {'Budget':<18}  Detail")
    print("-" * 112)
    for c in checks:
        el = f"{c['elapsed_ms']:.0f}ms" if c["elapsed_ms"] is not None else "-"
        print(f"{c['name']:<32} {c['status']:<6} {el:>9}  {c['budget']:<18}  {c['detail']}")
    print("-" * 112)
    print(f"Summary: {passed}/{len(checks)} PASSED, {failed} FAILED (total={total_ms/1000.0:.2f}s)")

    if args.json_out:
        out_path = pathlib.Path(args.json_out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(
            json.dumps(
                {
                    "ok": failed == 0,
                    "paper_count": PAPER_COUNT,
                    "total_ms": round(total_ms, 2),
                    "passed": passed,
                    "failed": failed,
                    "checks": checks,
                },
                indent=2,
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )

    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
