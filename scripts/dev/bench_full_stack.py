#!/usr/bin/env python3
"""Reproducible, zero-mock full-stack PaperForge daemon benchmark.

Synthesizes a realistic 1,000-paper dirty vault (canonical SQLite schema, FTS5,
org tree/memberships, paper annotations/memory cards, nested duplicate dirs,
coexisting legacy notes, protected trap papers, bloated >10 MB DB) in an isolated
temp directory, exercises real `--stdio` daemon RPC/CLI routes, measures cold
and warm P50/P95 latencies plus post-mutation cache invalidation checks, emits
JSON, and prints an honest Markdown comparison table.

Usage:
    python -I scripts/dev/bench_full_stack.py --bin <daemon_path> --out <out.json>
    python -I scripts/dev/bench_full_stack.py --compare <before.json> <after.json>
"""

from __future__ import annotations

import argparse
import ctypes
import datetime as dt
import hashlib
import json
import math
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
from typing import Any

DEFAULT_BIN = pathlib.Path.home() / ".paperforge" / "bin" / (
    "paperforge-daemon.exe" if os.name == "nt" else "paperforge-daemon"
)

DEFAULT_PAPER_COUNT = 1000
TRAP_INDICES = (17, 199, 412, 703, 998)
TARGET_KEY = "P0000042"
DOMAINS = ("Stroke", "Cardiology", "Oncology", "Neuro", "Chest")
JOURNALS = ("Radiology", "Nature", "NEJM", "Lancet", "MedIA")

FULL_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS papers (
    zotero_key           TEXT PRIMARY KEY,
    citation_key         TEXT NOT NULL DEFAULT '',
    title                TEXT NOT NULL,
    year                 TEXT,
    doi                  TEXT,
    pmid                 TEXT,
    journal              TEXT,
    first_author         TEXT,
    authors_json         TEXT,
    abstract             TEXT,
    domain               TEXT,
    collection_path      TEXT,
    collections_json     TEXT,
    has_pdf              INTEGER NOT NULL DEFAULT 0,
    do_ocr               INTEGER,
    analyze              INTEGER,
    ocr_status           TEXT,
    deep_reading_status  TEXT,
    ocr_job_id           TEXT,
    impact_factor        REAL,
    impact_factor_source TEXT DEFAULT '',
    journal_partition    TEXT DEFAULT '',
    lifecycle            TEXT,
    maturity_level       INTEGER,
    maturity_name        TEXT,
    next_step            TEXT,
    pdf_path             TEXT,
    note_path            TEXT,
    main_note_path       TEXT,
    paper_root           TEXT,
    fulltext_path        TEXT,
    ocr_md_path          TEXT,
    ocr_json_path        TEXT,
    ai_path              TEXT,
    deep_reading_md_path TEXT,
    updated_at           TEXT
);

CREATE TABLE IF NOT EXISTS paper_assets (
    paper_id       TEXT NOT NULL,
    asset_type     TEXT NOT NULL,
    path           TEXT NOT NULL,
    exists_on_disk INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (paper_id, asset_type),
    FOREIGN KEY (paper_id) REFERENCES papers(zotero_key)
);

CREATE TABLE IF NOT EXISTS paper_aliases (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    paper_id   TEXT NOT NULL,
    alias      TEXT NOT NULL,
    alias_norm TEXT NOT NULL,
    alias_type TEXT NOT NULL,
    FOREIGN KEY (paper_id) REFERENCES papers(zotero_key)
);

CREATE VIRTUAL TABLE IF NOT EXISTS paper_fts USING fts5(
    zotero_key,
    citation_key,
    title,
    first_author,
    authors_json,
    abstract,
    journal,
    domain,
    collection_path,
    collections_json,
    content='papers',
    content_rowid='rowid'
);

CREATE TABLE IF NOT EXISTS paper_events (
    event_id     INTEGER PRIMARY KEY AUTOINCREMENT,
    paper_id     TEXT NOT NULL,
    event_type   TEXT NOT NULL,
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    payload_json TEXT,
    FOREIGN KEY (paper_id) REFERENCES papers(zotero_key)
);

CREATE TABLE IF NOT EXISTS reading_log (
    id          TEXT PRIMARY KEY,
    paper_id    TEXT NOT NULL,
    project     TEXT DEFAULT '',
    section     TEXT NOT NULL,
    excerpt     TEXT NOT NULL,
    context     TEXT DEFAULT '',
    usage       TEXT NOT NULL,
    note        TEXT DEFAULT '',
    tags_json   TEXT DEFAULT '[]',
    created_at  TEXT NOT NULL,
    agent       TEXT DEFAULT '',
    verified    INTEGER DEFAULT 0,
    FOREIGN KEY (paper_id) REFERENCES papers(zotero_key)
);

CREATE TABLE IF NOT EXISTS project_log (
    id                  TEXT PRIMARY KEY,
    project             TEXT NOT NULL,
    date                TEXT NOT NULL,
    type                TEXT NOT NULL,
    title               TEXT NOT NULL,
    decisions_json      TEXT DEFAULT '[]',
    detours_json        TEXT DEFAULT '[]',
    reusable_json       TEXT DEFAULT '[]',
    todos_json          TEXT DEFAULT '[]',
    related_papers_json TEXT DEFAULT '[]',
    tags_json           TEXT DEFAULT '[]',
    created_at          TEXT NOT NULL,
    agent               TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS body_units (
    unit_id            TEXT PRIMARY KEY,
    paper_id           TEXT NOT NULL,
    section_path       TEXT NOT NULL,
    section_path_json  TEXT NOT NULL DEFAULT '[]',
    section_level      INTEGER NOT NULL DEFAULT 0,
    section_title      TEXT NOT NULL DEFAULT '',
    node_id            TEXT NOT NULL DEFAULT '',
    unit_text          TEXT NOT NULL,
    unit_kind          TEXT NOT NULL DEFAULT 'body',
    part_ordinal       INTEGER NOT NULL DEFAULT 0,
    page_span_json     TEXT NOT NULL,
    block_span_json    TEXT NOT NULL,
    token_estimate     INTEGER NOT NULL,
    indexable          INTEGER NOT NULL,
    veto_reason        TEXT NOT NULL,
    FOREIGN KEY (paper_id) REFERENCES papers(zotero_key)
);

CREATE VIRTUAL TABLE IF NOT EXISTS body_units_fts USING fts5(
    unit_id,
    paper_id,
    section_path,
    unit_text
);

CREATE TABLE IF NOT EXISTS object_units (
    object_id   TEXT PRIMARY KEY,
    paper_id    TEXT NOT NULL,
    object_type TEXT NOT NULL,
    label       TEXT NOT NULL DEFAULT '',
    caption     TEXT NOT NULL DEFAULT '',
    page        INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS paper_annotations (
    ann_id         TEXT PRIMARY KEY,
    paper_id       TEXT NOT NULL,
    page           INTEGER NOT NULL,
    kind           TEXT NOT NULL DEFAULT 'highlight',
    color          TEXT NOT NULL DEFAULT 'yellow',
    intent         TEXT NOT NULL DEFAULT 'general',
    author         TEXT NOT NULL DEFAULT 'user',
    lens           TEXT NOT NULL DEFAULT '',
    grounding_tier TEXT NOT NULL DEFAULT 'manual',
    exact_text     TEXT NOT NULL DEFAULT '',
    comment        TEXT NOT NULL DEFAULT '',
    section_path   TEXT NOT NULL DEFAULT '',
    block_id       TEXT NOT NULL DEFAULT '',
    figure_id      TEXT NOT NULL DEFAULT '',
    rects_json     TEXT NOT NULL DEFAULT '[]',
    crop_asset_rel TEXT NOT NULL DEFAULT '',
    embed_wikilink TEXT NOT NULL DEFAULT '',
    tags_json      TEXT NOT NULL DEFAULT '[]',
    style_json     TEXT NOT NULL DEFAULT '{}',
    pdf_sha256     TEXT NOT NULL DEFAULT '',
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL,
    FOREIGN KEY (paper_id) REFERENCES papers(zotero_key)
);

CREATE TABLE IF NOT EXISTS paper_memory_cards (
    zotero_key TEXT NOT NULL,
    facet      TEXT NOT NULL,
    content    TEXT NOT NULL DEFAULT '',
    revision   INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (zotero_key, facet),
    FOREIGN KEY (zotero_key) REFERENCES papers(zotero_key)
);

CREATE TABLE IF NOT EXISTS paper_memory_history (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    zotero_key TEXT NOT NULL,
    facet      TEXT NOT NULL,
    content    TEXT NOT NULL DEFAULT '',
    revision   INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workspace_registry (
    zotero_key        TEXT PRIMARY KEY,
    domain            TEXT NOT NULL DEFAULT '',
    workspace_relpath TEXT NOT NULL,
    main_note_relpath TEXT NOT NULL DEFAULT '',
    dir_mtime_ns      INTEGER NOT NULL DEFAULT 0,
    identity_source   TEXT NOT NULL DEFAULT '',
    status            TEXT NOT NULL DEFAULT 'active',
    verified_at       TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ocr_catalog (
    zotero_key            TEXT PRIMARY KEY,
    ocr_status            TEXT NOT NULL DEFAULT '',
    tier0_truth_intact    INTEGER NOT NULL DEFAULT 0,
    result_json_sha256    TEXT NOT NULL DEFAULT '',
    has_blocks_raw        INTEGER NOT NULL DEFAULT 0,
    has_blocks_structured INTEGER NOT NULL DEFAULT 0,
    has_fulltext          INTEGER NOT NULL DEFAULT 0,
    pipeline_version      TEXT NOT NULL DEFAULT '',
    salvage_action        TEXT NOT NULL DEFAULT '',
    derived_defects_json  TEXT NOT NULL DEFAULT '[]',
    ocr_engine_version    TEXT NOT NULL DEFAULT '',
    stage_versions_json   TEXT NOT NULL DEFAULT '{}',
    signal_flags          INTEGER NOT NULL DEFAULT 0,
    upgrade_error_class   TEXT NOT NULL DEFAULT '',
    upgrade_error_code    TEXT NOT NULL DEFAULT '',
    upgrade_error_msg     TEXT NOT NULL DEFAULT '',
    upgrade_failed_sig    TEXT NOT NULL DEFAULT '',
    plan_facts_json       TEXT NOT NULL DEFAULT '',
    upgrade_retry_count   INTEGER NOT NULL DEFAULT 0,
    updated_at            TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS vault_kv (
    key        TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS engine_jobs (
    job_id       TEXT PRIMARY KEY,
    job_type     TEXT NOT NULL,
    target_key   TEXT NOT NULL DEFAULT '',
    status       TEXT NOT NULL DEFAULT 'pending',
    payload_json TEXT NOT NULL DEFAULT '{}',
    attempts     INTEGER NOT NULL DEFAULT 0,
    last_error   TEXT NOT NULL DEFAULT '',
    updated_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS org_folders (
    id         TEXT PRIMARY KEY,
    parent_id  TEXT,
    name       TEXT NOT NULL,
    color      TEXT DEFAULT '',
    sort_order INTEGER DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS org_memberships (
    folder_id  TEXT NOT NULL,
    paper_key  TEXT NOT NULL,
    added_at   TEXT NOT NULL,
    PRIMARY KEY (folder_id, paper_key),
    FOREIGN KEY (folder_id) REFERENCES org_folders(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS org_engine_state (
    slot           TEXT PRIMARY KEY,
    state          TEXT NOT NULL,
    managed_marker TEXT NOT NULL,
    zotero_key     TEXT DEFAULT '',
    zotero_name    TEXT NOT NULL,
    base_rel_path  TEXT NOT NULL,
    collision_from TEXT DEFAULT '',
    user_override  INTEGER DEFAULT 0,
    updated_at     TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_papers_doi ON papers(doi);
CREATE INDEX IF NOT EXISTS idx_papers_citation_key ON papers(citation_key);
CREATE INDEX IF NOT EXISTS idx_papers_domain ON papers(domain);
CREATE INDEX IF NOT EXISTS idx_papers_year ON papers(year);
CREATE INDEX IF NOT EXISTS idx_papers_ocr_status ON papers(ocr_status);
"""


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


def _percentile(samples: list[float], pct: float) -> float:
    if not samples:
        return 0.0
    s = sorted(samples)
    rank = (len(s) - 1) * (pct / 100.0)
    lo = int(math.floor(rank))
    hi = int(math.ceil(rank))
    if lo == hi:
        return s[lo]
    frac = rank - lo
    return s[lo] * (1.0 - frac) + s[hi] * frac


def _stats(samples: list[float]) -> dict[str, float]:
    if not samples:
        return {"p50_ms": 0.0, "p95_ms": 0.0, "mean_ms": 0.0, "min_ms": 0.0, "max_ms": 0.0}
    return {
        "p50_ms": round(_percentile(samples, 50.0), 3),
        "p95_ms": round(_percentile(samples, 95.0), 3),
        "mean_ms": round(sum(samples) / len(samples), 3),
        "min_ms": round(min(samples), 3),
        "max_ms": round(max(samples), 3),
    }


def _sha256_file(path: pathlib.Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        while chunk := fh.read(65536):
            h.update(chunk)
    return h.hexdigest()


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
        self, req: dict[str, Any], timeout: float = 120.0
    ) -> tuple[dict[str, Any], Any, float]:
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
                    parsed: Any = None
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


def _build_dirty_vault(root: pathlib.Path, paper_count: int) -> dict[str, Any]:
    """Synthesize a realistic dirty vault with full canonical SQLite schema."""
    vault = root / f"vault_{paper_count}"
    eng = vault / ".paperforge"
    idx_dir = eng / "indexes"
    lit = vault / "Resources" / "Literature"
    dom = lit / "Ortho"
    nest = lit / "Literature"
    custom_dir = nest / "my-review-draft"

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
    cfg_path = vault / "paperforge.json"
    cfg_path.write_text(json.dumps(cfg, ensure_ascii=False), encoding="utf-8")

    trap_set = set(TRAP_INDICES)
    library_items: list[dict[str, str]] = []
    paper_rows: list[tuple[Any, ...]] = []
    ws_rows: list[tuple[Any, ...]] = []
    ocr_rows: list[tuple[Any, ...]] = []
    org_membership_rows: list[tuple[str, str, str]] = []

    for i in range(paper_count):
        k = _zkey(i)
        domain = DOMAINS[i % len(DOMAINS)]
        journal = JOURNALS[i % len(JOURNALS)]
        year = str(2018 + (i % 8))
        title = f"Deep {domain} Analysis Study {i} in {journal}"
        first_author = f"Author{i % 40}"
        abstract = (
            f"We evaluated {domain} imaging markers using {journal} cohort {i} "
            f"with quantitative Radiology validation and AUC modeling."
        )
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
        (ws / f"{k}.md").write_text(canon_text, encoding="utf-8")

        leg_path = ws / f"{k} - {title}.md"
        nest_md = nws / f"{k}.md"
        if i in trap_set:
            trap_text = canon_text + f"\nUnique human insight for trap {i}!\n"
            leg_path.write_text(trap_text, encoding="utf-8")
            nest_md.write_text(trap_text, encoding="utf-8")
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
                (nws / ".paper-meta.json.abcd1234.tmp").write_text(
                    '{"tmp":true}', encoding="utf-8"
                )

        rel_root = f"Resources/Literature/Ortho/{k} - {title}"
        rel_canon = f"{rel_root}/{k}.md"
        library_items.append({"zotero_key": k, "title": title, "domain": domain})
        paper_rows.append(
            (
                k,
                f"author{i % 40}_{year}_{i}",
                title,
                year,
                f"10.1000/pf.{i:05d}",
                str(30000000 + i),
                journal,
                first_author,
                json.dumps([first_author, f"CoAuthor{i % 20}"]),
                abstract,
                domain,
                f"Ortho/{domain}",
                json.dumps(["Ortho", f"Ortho/{domain}"]),
                1 if i % 3 != 0 else 0,
                1 if i % 2 == 0 else 0,
                1 if i % 4 == 0 else 0,
                "done" if i % 2 == 0 else "pending",
                "done" if i % 4 == 0 else "none",
                "",
                float(2 + (i % 35)),
                "jcr",
                "Q1" if i % 2 == 0 else "Q2",
                "ocr_ready" if i % 2 == 0 else "ingested",
                2 if i % 2 == 0 else 1,
                "indexed",
                "read",
                f"storage:{k}/paper.pdf" if i % 3 != 0 else "",
                rel_canon,
                rel_canon,
                rel_root,
                "",
                "",
                "",
                "",
                "",
                "2026-01-01T00:00:00Z",
            )
        )
        ws_rows.append(
            (k, domain, rel_root, rel_canon, 0, "bench", "active", "2026-01-01T00:00:00Z")
        )
        ocr_rows.append(
            (
                k,
                "done" if i % 2 == 0 else "pending",
                1,
                "0" * 64,
                1 if i % 2 == 0 else 0,
                1 if i % 2 == 0 else 0,
                1 if i % 2 == 0 else 0,
                "2.1.14",
                "",
                "[]",
                "1.0.0",
                "{}",
                0,
                "",
                "",
                "",
                "",
                "",
                0,
                "2026-01-01T00:00:00Z",
            )
        )
        if i < 300:
            fid = f"folder_{i % 12:02d}"
            org_membership_rows.append((fid, k, "2026-01-01T00:00:00Z"))

    (custom_dir / "draft.md").write_text(
        "# Review draft\n\nDo not touch this chapter draft.\n", encoding="utf-8"
    )
    (nest / "notes.md").write_text(
        "Standalone research notes inside nested directory.\n", encoding="utf-8"
    )
    journal_path = eng / ".migration-journal.json"
    journal_path.write_text(json.dumps({"step": "done", "legacy": True}), encoding="utf-8")

    (idx_dir / "formal-library.json").write_text(
        json.dumps({"items": library_items}, ensure_ascii=False), encoding="utf-8"
    )

    db_path = idx_dir / "paperforge.db"
    conn = sqlite3.connect(db_path)
    try:
        conn.executescript(FULL_SCHEMA_SQL)
        conn.execute("INSERT OR REPLACE INTO meta VALUES ('schema_version', '2')")
        conn.executemany(
            "INSERT INTO papers VALUES (" + ",".join(["?"] * 36) + ")",
            paper_rows,
        )
        conn.execute(
            "INSERT INTO paper_fts(rowid, zotero_key, citation_key, title, first_author, "
            "authors_json, abstract, journal, domain, collection_path, collections_json) "
            "SELECT rowid, zotero_key, citation_key, title, first_author, "
            "authors_json, abstract, journal, domain, collection_path, collections_json "
            "FROM papers"
        )
        conn.executemany("INSERT INTO workspace_registry VALUES (?,?,?,?,?,?,?,?)", ws_rows)
        conn.executemany(
            "INSERT INTO ocr_catalog VALUES (" + ",".join(["?"] * 20) + ")",
            ocr_rows,
        )

        # 2-level org folder tree (12 folders) + 300 memberships
        folder_rows = []
        for f in range(4):
            folder_rows.append(
                (f"folder_{f:02d}", None, f"Topic {f}", "#4a7ebb", f, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z")
            )
        for f in range(4, 12):
            parent = f"folder_{f % 4:02d}"
            folder_rows.append(
                (f"folder_{f:02d}", parent, f"Subtopic {f}", "#689f38", f, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z")
            )
        conn.executemany("INSERT INTO org_folders VALUES (?,?,?,?,?,?,?)", folder_rows)
        conn.executemany("INSERT INTO org_memberships VALUES (?,?,?)", org_membership_rows)

        # Rich target paper data for paper-board benchmark
        target_key = TARGET_KEY if paper_count > 42 else _zkey(0)
        ann_rows = [
            (
                f"ann_{j:03d}",
                target_key,
                (j % 12) + 1,
                "highlight",
                "yellow",
                "evidence",
                "user" if j % 2 == 0 else "agent",
                "",
                "manual",
                f"Benchmark finding snippet {j} for radiology stroke analysis.",
                f"Comment {j}",
                "Results",
                f"blk_{j}",
                "",
                "[[0.1,0.2,0.4,0.24]]",
                "",
                "",
                "[]",
                "{}",
                "0" * 64,
                "2026-01-01T00:00:00Z",
                "2026-01-01T00:00:00Z",
            )
            for j in range(50)
        ]
        conn.executemany(
            "INSERT INTO paper_annotations VALUES (" + ",".join(["?"] * 22) + ")",
            ann_rows,
        )
        facets = ("summary", "methods", "results", "limitations", "takeaways")
        conn.executemany(
            "INSERT INTO paper_memory_cards VALUES (?,?,?,?,?)",
            [
                (target_key, facet, f"Detailed {facet} for {target_key}.", 1, "2026-01-01T00:00:00Z")
                for facet in facets
            ],
        )
        conn.execute(
            "INSERT INTO paper_assets VALUES (?, 'pdf', ?, 0)",
            (target_key, f"storage:{target_key}/paper.pdf"),
        )
        conn.execute(
            "INSERT INTO paper_aliases VALUES (NULL, ?, ?, ?, 'doi')",
            (target_key, "10.1000/pf.00042", "10.1000/pf.00042"),
        )

        # Bloated >10 MB free-page padding matching ci_scale_perf_gate.py
        conn.execute("CREATE TABLE pad (x BLOB)")
        pad_blob = b"P" * 100_000
        conn.executemany("INSERT INTO pad VALUES (?)", [(pad_blob,) for _ in range(130)])
        conn.execute("DELETE FROM pad")
        conn.commit()
    finally:
        conn.close()

    db_size_bytes = db_path.stat().st_size
    return {
        "vault": vault,
        "cfg_path": cfg_path,
        "db_path": db_path,
        "db_size_bytes": db_size_bytes,
        "lit_dir": lit,
        "dom_dir": dom,
        "journal_path": journal_path,
        "target_key": target_key,
    }


def _extract_ok(resp: dict[str, Any], parsed: Any) -> bool:
    if not resp.get("ok"):
        return False
    if isinstance(parsed, dict) and parsed.get("ok") is False:
        return False
    return True


def _run_case(
    daemon: DaemonClient,
    name: str,
    req: dict[str, Any],
    warm_iters: int,
    timeout: float = 60.0,
    measure_cold: bool = True,
) -> dict[str, Any]:
    cold_ms: float | None = None
    ok = True
    sample_err = ""
    if measure_cold:
        resp, parsed, cold_ms = daemon.call(req, timeout=timeout)
        if not _extract_ok(resp, parsed):
            ok = False
            sample_err = str(resp.get("stderr") or parsed)[:160]

    warm_samples: list[float] = []
    for _ in range(warm_iters):
        resp, parsed, ms = daemon.call(req, timeout=timeout)
        warm_samples.append(ms)
        if not _extract_ok(resp, parsed) and ok:
            ok = False
            sample_err = str(resp.get("stderr") or parsed)[:160]

    st = _stats(warm_samples)
    return {
        "name": name,
        "ok": ok,
        "warm_iters": warm_iters,
        "cold_ms": round(cold_ms, 3) if cold_ms is not None else None,
        "warm_p50_ms": st["p50_ms"],
        "warm_p95_ms": st["p95_ms"],
        "warm_mean_ms": st["mean_ms"],
        "warm_min_ms": st["min_ms"],
        "warm_max_ms": st["max_ms"],
        "invalidation_ok": None,
        "detail": sample_err,
    }


def _bump_file_mtime(path: pathlib.Path, content: str) -> None:
    """Write content and ensure filesystem mtime advances for reliable invalidation checks."""
    prev_ns = path.stat().st_mtime_ns if path.exists() else 0
    path.write_text(content, encoding="utf-8")
    now_ns = path.stat().st_mtime_ns
    if now_ns <= prev_ns:
        bumped_ns = prev_ns + 2_000_000_000
        os.utime(path, ns=(bumped_ns, bumped_ns))


def _check_invalidations(
    daemon: DaemonClient, fixture: dict[str, Any]
) -> dict[str, dict[str, Any]]:
    vault: pathlib.Path = fixture["vault"]
    cfg_path: pathlib.Path = fixture["cfg_path"]
    db_path: pathlib.Path = fixture["db_path"]
    journal_path: pathlib.Path = fixture["journal_path"]
    target_key: str = fixture["target_key"]
    results: dict[str, dict[str, Any]] = {}

    # 1. config.list invalidation after modifying paperforge.json
    orig_cfg_text = cfg_path.read_text(encoding="utf-8")
    cfg_data = json.loads(orig_cfg_text)
    cfg_data["domain_mode"] = "unified"
    _bump_file_mtime(cfg_path, json.dumps(cfg_data, ensure_ascii=False))
    rc, pc, _ = daemon.call({"vault": str(vault), "argv": ["config", "list", "--json"]})
    fields = ((pc or {}).get("data") or {}).get("fields") or [] if isinstance(pc, dict) else []
    dm_val = None
    for f in fields:
        if isinstance(f, dict) and f.get("key") == "domain_mode":
            dm_val = f.get("value")
    cfg_ok = _extract_ok(rc, pc) and dm_val == "unified"
    results["config.list"] = {
        "ok": cfg_ok,
        "detail": f"domain_mode={dm_val!r} ok={_extract_ok(rc, pc)} err={'' if cfg_ok else str(pc)[:140]}",
    }
    _bump_file_mtime(cfg_path, orig_cfg_text)

    # 2. base-snapshot invalidation after SQLite title update
    mutated_title = "INVALIDATION_PROBE_TITLE_99"
    conn = sqlite3.connect(db_path)
    try:
        conn.execute(
            "UPDATE papers SET title = ?, updated_at = '2026-01-02T00:00:00Z' WHERE zotero_key = ?",
            (mutated_title, target_key),
        )
        conn.commit()
    finally:
        conn.close()
    rb, pb, _ = daemon.call(
        {"vault": str(vault), "argv": ["memory-card", "base-snapshot", "--json"]},
        timeout=60.0,
    )
    rows = ((pb or {}).get("data") or {}).get("rows") or {} if isinstance(pb, dict) else {}
    got_title = (rows.get(target_key) or {}).get("title")
    results["base-snapshot"] = {
        "ok": _extract_ok(rb, pb) and got_title == mutated_title,
        "detail": f"got={got_title!r}",
    }

    # 3. search FTS5 invalidation after inserting a unique paper + FTS row
    probe_token = "ZebraBenchToken42"
    conn = sqlite3.connect(db_path)
    try:
        conn.execute(
            "INSERT INTO papers VALUES (" + ",".join(["?"] * 36) + ")",
            (
                "P9999999",
                "probe_2026",
                f"Unique {probe_token} Verification Study",
                "2026",
                "10.1000/pf.probe",
                "99999999",
                "Radiology",
                "ProbeAuthor",
                '["ProbeAuthor"]',
                f"Abstract containing {probe_token}.",
                "Stroke",
                "Ortho/Stroke",
                '["Ortho"]',
                1, 0, 0, "done", "none", "", 10.0, "jcr", "Q1",
                "ocr_ready", 2, "indexed", "read", "", "", "", "", "", "", "", "", "",
                "2026-01-02T00:00:00Z",
            ),
        )
        conn.execute(
            "INSERT INTO paper_fts(rowid, zotero_key, citation_key, title, first_author, "
            "authors_json, abstract, journal, domain, collection_path, collections_json) "
            "SELECT rowid, zotero_key, citation_key, title, first_author, "
            "authors_json, abstract, journal, domain, collection_path, collections_json "
            "FROM papers WHERE zotero_key = 'P9999999'"
        )
        conn.commit()
    finally:
        conn.close()
    rs, ps, _ = daemon.call(
        {"vault": str(vault), "argv": ["search", probe_token, "--json"]}, timeout=30.0
    )
    matches = ((ps or {}).get("data") or {}).get("matches") or [] if isinstance(ps, dict) else []
    found_probe = any(isinstance(m, dict) and m.get("zotero_key") == "P9999999" for m in matches)
    results["search"] = {
        "ok": _extract_ok(rs, ps) and found_probe,
        "detail": f"found_probe={found_probe} matches={len(matches)}",
    }

    # 4. org.tree invalidation after org.folder.create
    probe_folder = "Bench Invalidation Folder"
    rc_org, pc_org, _ = daemon.call(
        {"op": "org.folder.create", "vault": str(vault), "name": probe_folder},
        timeout=30.0,
    )
    rt_org, pt_org, _ = daemon.call({"op": "org.tree", "vault": str(vault)}, timeout=30.0)
    folders = ((pt_org or {}).get("data") or {}).get("folders") or [] if isinstance(pt_org, dict) else []
    found_folder = any(isinstance(f, dict) and f.get("name") == probe_folder for f in folders)
    org_ok = _extract_ok(rc_org, pc_org) and _extract_ok(rt_org, pt_org) and found_folder
    results["org.tree"] = {
        "ok": org_ok,
        "detail": (
            f"found_folder={found_folder} folders={len(folders)}"
            + ("" if org_ok else f" create_ok={_extract_ok(rc_org, pc_org)} create_err={str(rc_org.get('stderr') or pc_org)[:140]}")
        ),
    }

    # 5. health.scan(fast) & health.scan(deep) invalidation after removing .migration-journal.json
    if journal_path.exists():
        journal_path.unlink()
    for mode in ("fast", "deep"):
        rh, ph, _ = daemon.call(
            {"op": "health.scan", "vault": str(vault), "mode": mode}, timeout=60.0
        )
        findings = ((ph or {}).get("data") or {}).get("findings") or [] if isinstance(ph, dict) else []
        still_has_mig = any(
            isinstance(f, dict) and f.get("check_id") == "layout.interrupted_migration"
            for f in findings
        )
        results[f"health.scan({mode})"] = {
            "ok": _extract_ok(rh, ph) and not still_has_mig,
            "detail": f"interrupted_migration_present={still_has_mig}",
        }

    return results


def _fmt_ms(v: float | None) -> str:
    if v is None:
        return "-"
    if v < 1.0:
        return f"{v:.3f} ms"
    if v < 10.0:
        return f"{v:.2f} ms"
    return f"{v:.1f} ms"


def _fmt_speedup(before: float | None, after: float | None) -> str:
    if before is None or after is None or after <= 0.0:
        return "-"
    ratio = before / after
    if ratio >= 100.0:
        return f"{ratio:.0f}x"
    if ratio >= 10.0:
        return f"{ratio:.1f}x"
    return f"{ratio:.2f}x"


def _print_single_table(report: dict[str, Any]) -> None:
    print(f"\n### Full-Stack Daemon Benchmark ({report['paper_count']} papers, db={report['db_size_mb']:.1f} MB)")
    print(f"- Binary: `{pathlib.Path(report['binary']).name}` (sha256 `{report['binary_sha256'][:12]}`)")
    print(f"- RSS: `{report['rss_start_mb']:.1f} -> {report['rss_end_mb']:.1f} MB`")
    print()
    print("| Metric | Cold | Warm P50 | Warm P95 | Iters | Invalidation | OK |")
    print("| --- | ---: | ---: | ---: | ---: | --- | --- |")
    for m in report["metrics"]:
        inv = "-" if m["invalidation_ok"] is None else ("PASS" if m["invalidation_ok"] else "FAIL")
        ok = "PASS" if m["ok"] else "FAIL"
        print(
            f"| `{m['name']}` | {_fmt_ms(m['cold_ms'])} | {_fmt_ms(m['warm_p50_ms'])} "
            f"| {_fmt_ms(m['warm_p95_ms'])} | {m['warm_iters']}x | {inv} | {ok} |"
        )


def _print_compare_table(before_path: pathlib.Path, after_path: pathlib.Path) -> int:
    before = json.loads(before_path.read_text(encoding="utf-8"))
    after = json.loads(after_path.read_text(encoding="utf-8"))
    bmap = {m["name"]: m for m in before.get("metrics", [])}
    amap = {m["name"]: m for m in after.get("metrics", [])}
    names = list(bmap.keys()) + [n for n in amap.keys() if n not in bmap]

    print(
        f"\n### Before vs. After Full-Stack Daemon Benchmark "
        f"({after.get('paper_count', before.get('paper_count'))} papers)"
    )
    print()
    print(
        "| Metric | Cold (Before -> After) | Cold Speedup | Warm P50 (Before -> After) "
        "| P50 Speedup | Warm P95 (Before -> After) | P95 Speedup | Invalidation |"
    )
    print("| --- | --- | ---: | --- | ---: | --- | ---: | --- |")
    for name in names:
        bm = bmap.get(name, {})
        am = amap.get(name, {})
        inv = am.get("invalidation_ok")
        inv_s = "-" if inv is None else ("PASS" if inv else "FAIL")
        print(
            f"| `{name}` "
            f"| {_fmt_ms(bm.get('cold_ms'))} -> {_fmt_ms(am.get('cold_ms'))} "
            f"| {_fmt_speedup(bm.get('cold_ms'), am.get('cold_ms'))} "
            f"| {_fmt_ms(bm.get('warm_p50_ms'))} -> {_fmt_ms(am.get('warm_p50_ms'))} "
            f"| {_fmt_speedup(bm.get('warm_p50_ms'), am.get('warm_p50_ms'))} "
            f"| {_fmt_ms(bm.get('warm_p95_ms'))} -> {_fmt_ms(am.get('warm_p95_ms'))} "
            f"| {_fmt_speedup(bm.get('warm_p95_ms'), am.get('warm_p95_ms'))} "
            f"| {inv_s} |"
        )
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Reproducible zero-mock full-stack PaperForge daemon benchmark"
    )
    parser.add_argument(
        "--bin",
        default=str(DEFAULT_BIN),
        help="Path to paperforge-daemon binary",
    )
    parser.add_argument(
        "--out",
        default="",
        help="Optional path to write JSON benchmark output",
    )
    parser.add_argument(
        "--papers",
        type=int,
        default=DEFAULT_PAPER_COUNT,
        help="Number of synthetic papers in dirty vault (default: 1000)",
    )
    parser.add_argument(
        "--compare",
        nargs=2,
        metavar=("BEFORE_JSON", "AFTER_JSON"),
        help="Compare two previously emitted benchmark JSON files and print Markdown table",
    )
    args = parser.parse_args(argv)

    if args.compare:
        before_p, after_p = pathlib.Path(args.compare[0]), pathlib.Path(args.compare[1])
        if not before_p.is_file() or not after_p.is_file():
            print("ERROR: compare JSON file not found", file=sys.stderr)
            return 2
        return _print_compare_table(before_p, after_p)

    bin_path = pathlib.Path(args.bin)
    if not bin_path.is_file():
        print(f"ERROR: daemon binary not found: {bin_path}", file=sys.stderr)
        return 2

    tmp_root = pathlib.Path(tempfile.mkdtemp(prefix="pf-full-bench-"))
    daemon: DaemonClient | None = None
    t_total0 = time.perf_counter()
    metrics: list[dict[str, Any]] = []
    rss_start = -1.0
    rss_end = -1.0
    db_size_mb = 0.0

    try:
        fixture = _build_dirty_vault(tmp_root, args.papers)
        vault: pathlib.Path = fixture["vault"]
        target_key: str = fixture["target_key"]
        db_size_mb = float(fixture["db_size_bytes"]) / (1024.0 * 1024.0)

        daemon = DaemonClient(bin_path, tmp_root)
        rp, _, _ = daemon.call({"op": "ping"}, timeout=15.0)
        if not rp.get("ok"):
            raise RuntimeError(f"Daemon ping failed: {rp}")
        rss_start = _read_rss_mb(daemon.proc.pid)

        # Cold + warm read benchmark suite (clean dirty vault before mutations)
        specs: list[tuple[str, dict[str, Any], int, bool, float]] = [
            ("config.paths", {"vault": str(vault), "argv": ["config", "paths", "--json"]}, 200, True, 30.0),
            ("config.list", {"vault": str(vault), "argv": ["config", "list", "--json"]}, 200, True, 30.0),
            ("base-snapshot", {"vault": str(vault), "argv": ["memory-card", "base-snapshot", "--json"]}, 100, True, 60.0),
            ("search", {"vault": str(vault), "argv": ["search", "Radiology Stroke", "--json"]}, 100, True, 30.0),
            ("paper.board", {"vault": str(vault), "argv": ["paper-board", target_key, "--json"]}, 100, True, 30.0),
            ("org.tree", {"op": "org.tree", "vault": str(vault)}, 100, True, 30.0),
            ("storage.snapshot(refresh=true)", {"op": "storage.snapshot", "vault": str(vault), "refresh": True}, 1, True, 60.0),
            ("storage.snapshot", {"op": "storage.snapshot", "vault": str(vault), "refresh": False}, 50, False, 30.0),
            ("health.scan(fast)", {"op": "health.scan", "vault": str(vault), "mode": "fast"}, 50, True, 30.0),
            ("health.scan(deep)", {"op": "health.scan", "vault": str(vault), "mode": "deep"}, 50, True, 60.0),
            ("paper-lookup", {"vault": str(vault), "argv": ["paper-lookup", target_key, "--json"]}, 200, False, 30.0),
            ("paper-status", {"vault": str(vault), "argv": ["paper-status", target_key, "--json"]}, 200, False, 30.0),
            ("daemon.health", {"op": "daemon.health", "vault": str(vault)}, 200, False, 30.0),
        ]

        # Seed storage.snapshot cold metric into storage.snapshot's cold_ms cleanly
        snap_cold_ms: float | None = None
        for name, req, iters, measure_cold, timeout in specs:
            if name == "storage.snapshot(refresh=true)":
                r = _run_case(daemon, name, req, warm_iters=0, timeout=timeout, measure_cold=True)
                snap_cold_ms = r["cold_ms"]
                metrics.append(r)
                continue
            r = _run_case(daemon, name, req, warm_iters=iters, timeout=timeout, measure_cold=measure_cold)
            if name == "storage.snapshot" and snap_cold_ms is not None:
                r["cold_ms"] = snap_cold_ms
            metrics.append(r)

        # Post-mutation invalidation verification
        inv_map = _check_invalidations(daemon, fixture)
        for m in metrics:
            if m["name"] in inv_map:
                inv = inv_map[m["name"]]
                m["invalidation_ok"] = bool(inv["ok"])
                if not inv["ok"]:
                    m["detail"] = (m["detail"] + " | inv:" + str(inv["detail"])).strip(" |")

        rss_end = _read_rss_mb(daemon.proc.pid)
    except Exception as exc:
        print(f"ERROR: benchmark failed: {exc}\n{traceback.format_exc()}", file=sys.stderr)
        return 1
    finally:
        if daemon is not None:
            daemon.close()
        _unlink_reparse_and_rmtree(tmp_root)

    total_ms = (time.perf_counter() - t_total0) * 1000.0
    all_ok = all(m["ok"] and (m["invalidation_ok"] is not False) for m in metrics)
    report: dict[str, Any] = {
        "schema_version": 1,
        "generated_at": dt.datetime.now(dt.timezone.utc).isoformat(),
        "binary": str(bin_path),
        "binary_sha256": _sha256_file(bin_path),
        "paper_count": args.papers,
        "db_size_mb": round(db_size_mb, 2),
        "rss_start_mb": round(rss_start, 2),
        "rss_end_mb": round(rss_end, 2),
        "total_elapsed_ms": round(total_ms, 2),
        "all_ok": all_ok,
        "metrics": metrics,
    }

    _print_single_table(report)
    print(f"\nTotal benchmark wall time: {total_ms / 1000.0:.2f}s | all_ok={all_ok}")

    if args.out:
        out_path = pathlib.Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
        print(f"Wrote JSON report: {out_path}")

    return 0 if all_ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
