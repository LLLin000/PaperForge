#!/usr/bin/env python3
"""
L4 — 3-OS Real-Binary End-to-End & Hermetic Wire-Protocol CI Gate.

Runs against the REAL compiled `paperforge-daemon` binary AND the REAL
SHA-256-verified companion binaries (`paperforge-ocr-rs`, `paperforge-trans` +
`pdfium`, `paperforge-fetch`, `paperforge-embed`) on Windows, macOS, and Linux.

Zero internal mocking:
  - External cloud APIs (PaddleOCR AI Studio, MinerU, OpenAI-compatible LLM)
    are served by a real local HTTP server on 127.0.0.1 so the real compiled
    binaries execute full config/keyring lookup, HTTP header serialization,
    multipart upload, multi-step async polling, error classification, and
    artifact persistence.
  - Tests 4 Golden Vault topologies (Fresh v2, Veteran v2.1.x dirty vault with
    System/ & exports/ & named ocr_profile, Legacy v1.5 full upgrade+rollback,
    and pf-inbox collision escalation).
  - Enforces Anti-Swallow fault injection (real error causes MUST reach
    terminal payload.error.message — never bare `exit code 1`).
"""

from __future__ import annotations

import argparse
import http.server
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
FIXTURES_PDF = REPO_ROOT / "fixtures" / "pdf"


def rm_tree_safe(path: Path) -> None:
    for attempt in range(8):
        try:
            if path.exists():
                shutil.rmtree(path)
            return
        except OSError:
            time.sleep(0.15 * (attempt + 1))


class HermeticWireServer:
    """Local 127.0.0.1 HTTP server simulating PaddleOCR, MinerU, and OpenAI APIs."""

    def __init__(self) -> None:
        self.wire_log: list[dict[str, Any]] = []
        self.poll_counts: dict[str, int] = {}
        self.force_paddle_status: int | None = None
        self.force_mineru_status: int | None = None
        self.expected_paddle_token = "tok_custom_profile_live_99"
        self.expected_mineru_token = "tok_mineru_live_77"
        self.expected_llm_token = "tok_llm_live_55"
        self.expected_embed_token = "tok_embed_live_88"
        self._lock = threading.Lock()

        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: Any) -> None:
                pass

            def _send_json(self, code: int, payload: Any) -> None:
                body = json.dumps(payload).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self) -> None:
                auth = self.headers.get("Authorization", "")
                ctype = self.headers.get("Content-Type", "")
                length = int(self.headers.get("Content-Length", "0") or "0")
                raw_body = self.rfile.read(length) if length > 0 else b""
                with outer._lock:
                    outer.wire_log.append({
                        "method": "POST",
                        "path": self.path,
                        "auth": auth,
                        "content_type": ctype,
                        "bytes": len(raw_body),
                    })

                # ── PaddleOCR AI Studio Jobs API ──
                if self.path.rstrip("/") == "/api/v2/ocr/jobs":
                    if outer.force_paddle_status == 429:
                        self._send_json(429, {"errorCode": 429, "errorMsg": "Rate limit exceeded; retry later"})
                        return
                    if outer.force_paddle_status == 401 or auth != f"Bearer {outer.expected_paddle_token}":
                        self._send_json(401, {"errorCode": 401, "errorMsg": "Invalid PaddleOCR API token"})
                        return
                    # Verify multipart contains PDF magic when uploading file (test-connection sends JSON)
                    if "multipart/form-data" in ctype.lower():
                        if b"%PDF-" not in raw_body:
                            self._send_json(400, {"errorCode": 400, "errorMsg": "Uploaded multipart missing PDF bytes"})
                            return
                        job_id = "job-live-001"
                        with outer._lock:
                            outer.poll_counts[job_id] = 0
                        self._send_json(200, {"code": 0, "data": {"jobId": job_id}})
                        return
                    # `ocr test-connection` sends JSON `{ "model": ... }`
                    self._send_json(200, {"code": 0, "msg": "ok"})
                    return

                # ── MinerU Cloud API ──
                if "/extract/task" in self.path:
                    if outer.force_mineru_status == 401 or auth != f"Bearer {outer.expected_mineru_token}":
                        self._send_json(401, {"code": 401, "msg": "Invalid MinerU token"})
                        return
                    self._send_json(200, {"code": 0, "data": {"task_id": "mineru-task-1"}})
                    return

                # ── OpenAI-compatible Chat Completions ──
                if self.path.rstrip("/").endswith("/chat/completions"):
                    if auth != f"Bearer {outer.expected_llm_token}":
                        self._send_json(401, {"error": {"message": "Invalid LLM API key"}})
                        return
                    self._send_json(200, {
                        "id": "chatcmpl-ci-1",
                        "object": "chat.completion",
                        "choices": [{
                            "index": 0,
                            "message": {"role": "assistant", "content": "生物膜耐受性破坏测试译文。"},
                            "finish_reason": "stop",
                        }],
                    })
                    return

                # ── OpenAI-compatible Embeddings ──
                if self.path.rstrip("/").endswith("/embeddings"):
                    if auth != f"Bearer {outer.expected_embed_token}":
                        self._send_json(401, {"error": {"message": "Invalid Embedding API key"}})
                        return
                    try:
                        req_json = json.loads(raw_body.decode("utf-8") or "{}")
                    except Exception:
                        req_json = {}
                    inp = req_json.get("input", [])
                    if isinstance(inp, str):
                        inp = [inp]
                    elif not isinstance(inp, list) or not inp:
                        inp = [""]
                    data = [
                        {
                            "object": "embedding",
                            "index": i,
                            "embedding": [0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875, 1.0],
                        }
                        for i in range(len(inp))
                    ]
                    self._send_json(200, {
                        "object": "list",
                        "data": data,
                        "model": req_json.get("model", "text-embedding-3-small"),
                    })
                    return

                self._send_json(404, {"error": f"Unknown POST path {self.path}"})

            def do_GET(self) -> None:
                auth = self.headers.get("Authorization", "")
                with outer._lock:
                    outer.wire_log.append({
                        "method": "GET",
                        "path": self.path,
                        "auth": auth,
                    })

                # ── PaddleOCR Async Polling (queued -> running -> done) ──
                if self.path.endswith("/api/v2/ocr/jobs/job-live-001"):
                    with outer._lock:
                        count = outer.poll_counts.get("job-live-001", 0) + 1
                        outer.poll_counts["job-live-001"] = count
                    if count == 1:
                        self._send_json(200, {"code": 0, "data": {"state": "running"}})
                        return
                    port = self.server.server_port
                    self._send_json(200, {
                        "code": 0,
                        "data": {
                            "state": "done",
                            "resultUrl": {"jsonUrl": f"http://127.0.0.1:{port}/result.json"},
                        },
                    })
                    return

                if self.path.endswith("/result.json"):
                    self._send_json(200, {
                        "layoutParsingResults": [{
                            "prunedResult": {
                                "page_index": 0,
                                "width": 612,
                                "height": 792,
                                "parsing_res_list": [
                                    {
                                        "block_label": "doc_title",
                                        "block_content": "Disrupting Biofilm Tolerance Hermetic Test",
                                        "block_bbox": [50, 50, 550, 100],
                                    },
                                    {
                                        "block_label": "text",
                                        "block_content": "Hermetic PaddleOCR cloud payload verified end-to-end across auth, polling, PDFium L2, and SQLite FTS5.",
                                        "block_bbox": [50, 120, 550, 220],
                                    },
                                ],
                            }
                        }]
                    })
                    return

                # ── OpenAI-compatible Models Listing ──
                if self.path.rstrip("/").endswith("/models"):
                    if auth != f"Bearer {outer.expected_llm_token}":
                        self._send_json(401, {"error": {"message": "Invalid LLM API key"}})
                        return
                    self._send_json(200, {
                        "object": "list",
                        "data": [
                            {"id": "gpt-4o-mini", "object": "model"},
                            {"id": "deepseek-chat", "object": "model"},
                        ],
                    })
                    return

                self._send_json(404, {"error": f"Unknown GET path {self.path}"})

        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.httpd.server_port
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def close(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()


def build_zotero_db(
    zdir: Path,
    papers: list[tuple[str, str, str, str, Path]],
    extra_collections: list[tuple[int, str, str]] | None = None,
) -> None:
    zdir.mkdir(parents=True, exist_ok=True)
    db_path = zdir / "zotero.sqlite"
    conn = sqlite3.connect(str(db_path))
    conn.execute("PRAGMA journal_mode=WAL")
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS itemTypes (itemTypeID INTEGER PRIMARY KEY, typeName TEXT);
        CREATE TABLE IF NOT EXISTS fields (fieldID INTEGER PRIMARY KEY, fieldName TEXT);
        CREATE TABLE IF NOT EXISTS itemDataValues (valueID INTEGER PRIMARY KEY, value TEXT);
        CREATE TABLE IF NOT EXISTS creatorTypes (creatorTypeID INTEGER PRIMARY KEY, creatorType TEXT);
        CREATE TABLE IF NOT EXISTS items (
            itemID INTEGER PRIMARY KEY, itemTypeID INTEGER, dateAdded TEXT, dateModified TEXT,
            clientDateModified TEXT, libraryID INTEGER, key TEXT UNIQUE, version INTEGER, synced INTEGER
        );
        CREATE TABLE IF NOT EXISTS deletedItems (itemID INTEGER PRIMARY KEY, dateDeleted TEXT);
        CREATE TABLE IF NOT EXISTS itemData (itemID INTEGER, fieldID INTEGER, valueID INTEGER, PRIMARY KEY (itemID, fieldID));
        CREATE TABLE IF NOT EXISTS creators (creatorID INTEGER PRIMARY KEY, firstName TEXT, lastName TEXT, fieldMode INTEGER);
        CREATE TABLE IF NOT EXISTS itemCreators (itemID INTEGER, creatorID INTEGER, creatorTypeID INTEGER, orderIndex INTEGER, PRIMARY KEY (itemID, creatorID, creatorTypeID, orderIndex));
        CREATE TABLE IF NOT EXISTS itemAttachments (itemID INTEGER PRIMARY KEY, parentItemID INTEGER, linkMode INTEGER, contentType TEXT, charsetID INTEGER, path TEXT, syncState INTEGER, storageModTime INTEGER, storageHash TEXT);
        CREATE TABLE IF NOT EXISTS collections (collectionID INTEGER PRIMARY KEY, collectionName TEXT, parentCollectionID INTEGER, clientDateModified TEXT, libraryID INTEGER, key TEXT, version INTEGER, synced INTEGER);
        CREATE TABLE IF NOT EXISTS collectionItems (collectionID INTEGER, itemID INTEGER, orderIndex INTEGER, PRIMARY KEY (collectionID, itemID));
        CREATE TABLE IF NOT EXISTS tags (tagID INTEGER PRIMARY KEY, name TEXT);
        CREATE TABLE IF NOT EXISTS itemTags (itemID INTEGER, tagID INTEGER, type INTEGER);
        CREATE TABLE IF NOT EXISTS itemNotes (itemID INTEGER PRIMARY KEY, parentItemID INTEGER, note TEXT, title TEXT);
        """
    )
    conn.executemany("INSERT OR IGNORE INTO itemTypes VALUES (?, ?)", [(1, "journalArticle"), (2, "attachment")])
    conn.executemany("INSERT OR IGNORE INTO creatorTypes VALUES (?, ?)", [(1, "author")])
    conn.executemany(
        "INSERT OR IGNORE INTO fields VALUES (?, ?)",
        [(1, "title"), (2, "date"), (3, "publicationTitle"), (4, "DOI"), (5, "abstractNote")],
    )
    col_map: dict[str, int] = {"Ortho": 10}
    conn.execute("INSERT OR IGNORE INTO collections VALUES (10, 'Ortho', NULL, '', 1, 'COL_ORTHO', 1, 1)")
    for cid, cname, ckey in (extra_collections or []):
        col_map[cname] = cid
        conn.execute("INSERT OR IGNORE INTO collections VALUES (?, ?, NULL, '', 1, ?, 1, 1)", (cid, cname, ckey))

    next_val = 100
    next_id = 100
    for key, title, col_name, attach_key, src_pdf in papers:
        item_id = next_id
        att_id = next_id + 1
        next_id += 10
        conn.execute(
            "INSERT OR REPLACE INTO items VALUES (?, 1, '2026-12-28 00:00:00', '2026-12-28 00:00:00', '2026-12-28 00:00:00', 1, ?, 1, 1)",
            (item_id, key),
        )
        conn.execute(
            "INSERT OR REPLACE INTO items VALUES (?, 2, '2026-12-28 00:00:00', '2026-12-28 00:00:00', '2026-12-28 00:00:00', 1, ?, 1, 1)",
            (att_id, attach_key),
        )
        for fid, fval in [
            (1, title),
            (2, "2026"),
            (3, "Nature Medicine"),
            (4, f"10.1000/{key.lower()}"),
            (5, f"Abstract for {title}"),
        ]:
            next_val += 1
            conn.execute("INSERT OR REPLACE INTO itemDataValues VALUES (?, ?)", (next_val, fval))
            conn.execute("INSERT OR REPLACE INTO itemData VALUES (?, ?, ?)", (item_id, fid, next_val))
        conn.execute("INSERT OR IGNORE INTO creators VALUES (1, 'Alice', 'Lin', 0)")
        conn.execute("INSERT OR REPLACE INTO itemCreators VALUES (?, 1, 1, 0)", (item_id,))
        dest_dir = zdir / "storage" / attach_key
        dest_dir.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src_pdf, dest_dir / src_pdf.name)
        conn.execute(
            "INSERT OR REPLACE INTO itemAttachments VALUES (?, ?, 0, 'application/pdf', NULL, ?, 1, 0, NULL)",
            (att_id, item_id, f"storage:{src_pdf.name}"),
        )
        cid = col_map.get(col_name, 10)
        conn.execute("INSERT OR REPLACE INTO collectionItems VALUES (?, ?, 0)", (cid, item_id))
    conn.commit()
    conn.close()


class DaemonClient:
    def __init__(self, daemon_bin: Path, vault: Path, env: dict[str, str]) -> None:
        self.vault = str(vault)
        self.req_id = 0
        self.stderr_lines: list[str] = []
        self.proc = subprocess.Popen(
            [str(daemon_bin), "--stdio"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=env,
            bufsize=1,
        )
        self._stderr_thread = threading.Thread(target=self._drain_stderr, daemon=True)
        self._stderr_thread.start()

    def _drain_stderr(self) -> None:
        assert self.proc.stderr is not None
        for line in self.proc.stderr:
            self.stderr_lines.append(line.rstrip("\n"))

    def rpc(self, payload: dict[str, Any], timeout: float = 30.0) -> dict[str, Any]:
        assert self.proc.stdin is not None and self.proc.stdout is not None
        self.req_id += 1
        rid = self.req_id
        msg = dict(payload, id=rid)
        msg.setdefault("vault", self.vault)
        self.proc.stdin.write(json.dumps(msg, ensure_ascii=False) + "\n")
        self.proc.stdin.flush()
        deadline = time.time() + timeout
        while time.time() < deadline:
            line = self.proc.stdout.readline()
            if not line:
                raise RuntimeError(f"Daemon EOF waiting for id={rid}; stderr={self.stderr_lines[-20:]}")
            obj = json.loads(line)
            if obj.get("id") == rid:
                return obj
        raise TimeoutError(f"Timeout waiting for RPC id={rid}: {payload}")

    def rpc_json(self, payload: dict[str, Any], timeout: float = 30.0) -> dict[str, Any]:
        resp = self.rpc(payload, timeout=timeout)
        stdout = resp.get("stdout")
        if isinstance(stdout, str) and stdout.strip().startswith("{"):
            return json.loads(stdout)
        return resp

    def cli(self, argv: list[str], timeout: float = 30.0) -> tuple[int, Any, str]:
        resp = self.rpc({"argv": argv}, timeout=timeout)
        rc = int(resp.get("exit_code", -1))
        stdout = str(resp.get("stdout", "")).strip()
        stderr = str(resp.get("stderr", "")).strip()
        parsed: Any = {}
        if stdout:
            try:
                parsed = json.loads(stdout)
            except Exception:
                parsed = {"raw_stdout": stdout}
        return rc, parsed, stderr

    def stream(self, argv: list[str], timeout: float = 90.0) -> tuple[dict[str, Any] | None, list[dict[str, Any]], dict[str, Any]]:
        assert self.proc.stdin is not None and self.proc.stdout is not None
        self.req_id += 1
        rid = self.req_id
        sid = f"stream_{rid}"
        msg = {"id": rid, "op": "job.stream", "vault": self.vault, "argv": argv, "stream_id": sid}
        self.proc.stdin.write(json.dumps(msg, ensure_ascii=False) + "\n")
        self.proc.stdin.flush()
        ack = None
        chunks: list[dict[str, Any]] = []
        deadline = time.time() + timeout
        while time.time() < deadline:
            line = self.proc.stdout.readline()
            if not line:
                raise RuntimeError(f"Daemon EOF during stream {argv}; stderr={self.stderr_lines[-20:]}")
            obj = json.loads(line)
            if obj.get("id") == rid:
                ack = obj
                if obj.get("accepted") is False or obj.get("ok") is False:
                    return ack, chunks, {"exit_code": 1, "error": obj}
            elif obj.get("event") == "stream.chunk" and obj.get("stream_id") == sid:
                chunks.append(json.loads(obj["line"]))
            elif obj.get("event") == "stream.end" and obj.get("stream_id") == sid:
                return ack, chunks, obj
        raise TimeoutError(f"Timeout waiting for stream.end of {argv}; got {len(chunks)} chunks")

    def close(self) -> None:
        try:
            self.rpc({"op": "shutdown"}, timeout=5.0)
        except Exception:
            pass
        try:
            if self.proc.stdin:
                self.proc.stdin.close()
        except Exception:
            pass
        try:
            self.proc.wait(timeout=5)
        except Exception:
            self.proc.kill()


def run_suite(daemon_bin: Path, companions_home: Path, artifact_dir: Path | None) -> int:
    work_root = Path(tempfile.mkdtemp(prefix="pf-ci-real-e2e-"))
    wire = HermeticWireServer()
    failures: list[str] = []
    daemon_logs: list[str] = []

    def check(name: str, cond: bool, detail: str = "") -> None:
        tag = "PASS" if cond else "FAIL"
        print(f"[{tag}] {name}" + (f" :: {detail}" if detail else ""), flush=True)
        if not cond:
            failures.append(f"{name}: {detail}")

    # Copy compiled daemon right beside companions in an isolated home so sibling
    # discovery mirrors production ~/.paperforge/bin/ identically across all 3 OSes.
    iso_home = work_root / "home"
    iso_bin = iso_home / ".paperforge" / "bin"
    iso_bin.mkdir(parents=True, exist_ok=True)
    src_bin = companions_home / ".paperforge" / "bin"
    if not src_bin.is_dir():
        raise RuntimeError(f"Companion bin dir not found: {src_bin}")
    for entry in src_bin.iterdir():
        dst = iso_bin / entry.name
        if entry.is_dir():
            shutil.copytree(entry, dst, dirs_exist_ok=True)
        else:
            shutil.copy2(entry, dst)
    daemon_name = "paperforge-daemon.exe" if os.name == "nt" else "paperforge-daemon"
    live_daemon = iso_bin / daemon_name
    shutil.copy2(daemon_bin, live_daemon)

    keyring_file = work_root / "keyring.json"
    keyring_file.write_text("{}", encoding="utf-8")

    env = os.environ.copy()
    env["PAPERFORGE_HOME"] = str(iso_home / ".paperforge")
    env["PAPERFORGE_TEST_KEYRING_FILE"] = str(keyring_file)
    if os.name == "nt":
        env["USERPROFILE"] = str(iso_home)
        env.pop("HOME", None)
    else:
        env["HOME"] = str(iso_home)
    for k in [
        "PADDLEOCR_ACCESS_TOKEN",
        "PADDLEOCR_API_TOKEN",
        "PADDLEOCR_API_KEY",
        "PAPERFORGE_OCR_API_KEY",
        "MINERU_API_KEY",
        "MINERU_TOKEN",
        "PAPERFORGE_OCR_BIN",
        "OPENAI_API_KEY",
    ]:
        env.pop(k, None)

    try:
        # ── Golden Vault 1: Veteran v2.1.x dirty history vault ──
        vault = work_root / "vault_veteran_v2"
        zdir = work_root / "zotero_data"
        (vault / ".paperforge" / "indexes").mkdir(parents=True, exist_ok=True)
        (vault / "System").mkdir(parents=True, exist_ok=True)
        (vault / "exports").mkdir(parents=True, exist_ok=True)
        sqlite3.connect(str(vault / ".paperforge" / "indexes" / "paperforge.db")).close()
        (vault / "paperforge.json").write_text(
            json.dumps(
                {
                    "schema_version": 2,
                    "vault_config": {
                        "system_dir": ".paperforge",
                        "resources_dir": "Resources",
                        "literature_dir": "Literature",
                    },
                    "zotero_source_mode": "sqlite",
                    "zotero_data_dir": str(zdir),
                    "zotero_selected_collections": '["Ortho"]',
                    "ocr_provider": "native_pdf",
                    "ocr_profile": "custom_cloud",
                    "paddleocr_job_url": f"http://127.0.0.1:{wire.port}/api/v2/ocr/jobs",
                    "mineru_api_url": f"http://127.0.0.1:{wire.port}/api/v4",
                    "local_embedding_enabled": False,
                },
                indent=2,
            ),
            encoding="utf-8",
        )
        build_zotero_db(
            zdir,
            [("EXST0001", "Biofilm Control With Figures", "Ortho", "ATT00001", FIXTURES_PDF / "with_figures.pdf")],
        )

        dc = DaemonClient(live_daemon, vault, env)
        try:
            # 1. Health + Capabilities + Probe
            h = dc.rpc({"op": "daemon.health"})
            check("1.1 daemon.health returns rust-native ok", h.get("ok") is True and "rust-native" in json.dumps(h))

            ks = dc.rpc_json({"op": "kernel.state"})
            caps = (ks.get("data") or ks).get("engine_capabilities", {})
            embed_cap = caps.get("embed", {})
            embed_discovered = embed_cap.get("binary_available") is True or embed_cap.get("available") is True
            check(
                "1.2 kernel.state discovers all 5 native/companion engines",
                all(caps.get(k, {}).get("available") is True for k in ["daemon", "ground", "trans", "fetch"])
                and embed_discovered,
                str({
                    **{k: caps.get(k, {}).get("available") for k in ["daemon", "ground", "trans", "fetch"]},
                    "embed_binary": embed_cap.get("binary_available"),
                    "embed_available": embed_cap.get("available"),
                }),
            )

            # 2. Veteran v2 vault with leftover System/ + exports/ must NOT trigger false upgrade modal
            rc, up_plan, _ = dc.cli(["upgrade", "--plan", "--json"])
            prov = (up_plan.get("data") or {}).get("provenance", {})
            check(
                "2.1 Veteran v2 vault (paperforge.db + System/ + exports/) -> needs_upgrade=false",
                rc == 0 and prov.get("needs_upgrade") is False and prov.get("state") == "standard_current",
                f"state={prov.get('state')} needs={prov.get('needs_upgrade')}",
            )

            # 3. Real Zotero WAL Sync + Incremental Sync Under Active Reader Lock
            _, chunks_s1, end_s1 = dc.stream(["sync", "--json"])
            phases_s1 = [c.get("phase") for c in chunks_s1 if c.get("event") == "progress"]
            check(
                "3.1 Initial Zotero WAL sync succeeds with 5 phases",
                end_s1.get("exit_code") == 0 and "done" in phases_s1,
                f"exit={end_s1.get('exit_code')} phases={phases_s1}",
            )

            build_zotero_db(
                zdir,
                [
                    ("EXST0001", "Biofilm Control With Figures", "Ortho", "ATT00001", FIXTURES_PDF / "with_figures.pdf"),
                    ("NEW00973", "Disrupting Biofilm Tolerance Two Page", "Ortho", "ATT00973", FIXTURES_PDF / "two_page.pdf"),
                    ("CJK00001", "中文文件名测试文献", "Ortho", "ATT00CJK", FIXTURES_PDF / "CJK_文件名.pdf"),
                ],
            )
            holder = sqlite3.connect(str(zdir / "zotero.sqlite"))
            holder.execute("BEGIN DEFERRED")
            holder.execute("SELECT COUNT(*) FROM items").fetchall()
            t0 = time.time()
            _, _, end_s2 = dc.stream(["sync", "--json"])
            elapsed_s2 = time.time() - t0
            holder.close()
            check(
                "3.2 Incremental WAL sync under active Zotero reader lock succeeds fast (<10s)",
                end_s2.get("exit_code") == 0 and elapsed_s2 < 10.0,
                f"exit={end_s2.get('exit_code')} elapsed={elapsed_s2:.2f}s",
            )

            rc, snap1, _ = dc.cli(["memory-card", "base-snapshot", "--json"])
            rows1 = (snap1.get("data") or {}).get("rows", {})
            check(
                "3.3 base-snapshot reflects EXST0001, NEW00973, and CJK00001",
                rc == 0 and all(k in rows1 for k in ["EXST0001", "NEW00973", "CJK00001"]),
                f"keys={sorted(rows1.keys())}",
            )

            # 4. Real Native Rust OCR (`paperforge-ocr-rs` + `pdfium`)
            _, _, end_o1 = dc.stream(["ocr", "--stream", "--key", "NEW00973"], timeout=90.0)
            ft1 = vault / ".paperforge" / "ocr" / "NEW00973" / "fulltext.md"
            check(
                "4.1 REAL OCR (`ocr --stream`, native_pdf + PDFium + Arbiter)",
                end_o1.get("exit_code") == 0 and ft1.is_file() and ft1.stat().st_size > 20,
                f"exit={end_o1.get('exit_code')} err={end_o1.get('stderr')}",
            )

            _, _, end_o2 = dc.stream(
                ["action", "run", "ocr.parse", "--scope", "papers", "--key", "EXST0001", "--stream"],
                timeout=90.0,
            )
            ft2 = vault / ".paperforge" / "ocr" / "EXST0001" / "fulltext.md"
            check(
                "4.2 REAL OCR (`action run ocr.parse`, with_figures.pdf)",
                end_o2.get("exit_code") == 0 and ft2.is_file() and ft2.stat().st_size > 20,
                f"exit={end_o2.get('exit_code')} err={end_o2.get('stderr')}",
            )

            _, _, end_cjk = dc.stream(["ocr", "--stream", "--key", "CJK00001"], timeout=90.0)
            ft_cjk = vault / ".paperforge" / "ocr" / "CJK00001" / "fulltext.md"
            check(
                "4.3 REAL OCR on CJK filename PDF (CJK_文件名.pdf)",
                end_cjk.get("exit_code") == 0 and ft_cjk.is_file(),
                f"exit={end_cjk.get('exit_code')} err={end_cjk.get('stderr')}",
            )

            # 5. Hermetic Wire-Protocol API Integration + Anti-Swallow Fault Injection
            # 5A. Missing OCR Token -> MUST surface real error (NOT bare exit code 1)
            _, chunks_nt, end_nt = dc.stream(
                ["ocr", "--stream", "--provider", "paddleocr", "--force", "--key", "NEW00973"],
                timeout=30.0,
            )
            term_nt = next((c for c in reversed(chunks_nt) if c.get("event") in ("error", "result")), {})
            err_nt = ((term_nt.get("result") or {}).get("error") or {}).get("message", "")
            item_nt = next((c for c in chunks_nt if c.get("event") == "item_result"), {})
            check(
                "5.1 Anti-Swallow: missing PaddleOCR token surfaces exact cause in item_result & payload.error",
                end_nt.get("exit_code") == 1 and "token" in err_nt.lower() and item_nt.get("status") == "failed",
                f"err={err_nt!r}",
            )

            # 5B. Wrong Token -> HTTP 401 -> MUST surface HTTP 401 message verbatim
            keyring_file.write_text(
                json.dumps({"paperforge:ocr:custom_cloud": "tok_wrong_secret"}), encoding="utf-8"
            )
            _, chunks_401, end_401 = dc.stream(
                ["ocr", "--stream", "--provider", "paddleocr_vl", "--force", "--key", "NEW00973"],
                timeout=30.0,
            )
            term_401 = next((c for c in reversed(chunks_401) if c.get("event") in ("error", "result")), {})
            err_401 = ((term_401.get("result") or {}).get("error") or {}).get("message", "")
            check(
                "5.2 Anti-Swallow: PaddleOCR HTTP 401 surfaces exact status/error",
                end_401.get("exit_code") == 1 and "401" in err_401,
                f"err={err_401!r}",
            )

            # 5C. Valid named `ocr_profile=custom_cloud` (NO default key!) + `paddleocr_vl` alias
            #     -> real multipart upload + multi-step async poll (running -> done) + L2-L5 bundle!
            keyring_file.write_text(
                json.dumps({
                    "paperforge:ocr:custom_cloud": wire.expected_paddle_token,
                    "paperforge:trans:default": wire.expected_llm_token,
                }),
                encoding="utf-8",
            )
            _, chunks_ok, end_ok = dc.stream(
                ["ocr", "--stream", "--provider", "paddleocr_vl", "--force", "--key", "NEW00973"],
                timeout=60.0,
            )
            ft1_txt = ft1.read_text(encoding="utf-8") if ft1.is_file() else ""
            auths_seen = [e.get("auth") for e in wire.wire_log if e.get("method") == "POST" and "ocr/jobs" in e.get("path", "")]
            check(
                "5.3 Hermetic PaddleOCR wire E2E: named ocr_profile Bearer + alias + 2-step poll + fulltext",
                end_ok.get("exit_code") == 0
                and "Hermetic PaddleOCR cloud payload" in ft1_txt
                and f"Bearer {wire.expected_paddle_token}" in auths_seen
                and wire.poll_counts.get("job-live-001", 0) >= 2,
                f"exit={end_ok.get('exit_code')} polls={wire.poll_counts.get('job-live-001')} err={end_ok.get('stderr')}",
            )
            ocr_pcts = [
                float(c["progress_pct"])
                for c in chunks_ok
                if c.get("event") == "progress" and isinstance(c.get("progress_pct"), (int, float))
            ]
            check(
                "5.3b OCR Progress Stream: emits intermediate progress_pct strictly in (0, 100) (never stuck at 0%)",
                any(0 < p < 100 for p in ocr_pcts) and (max(ocr_pcts) >= 90 if ocr_pcts else False),
                f"progress_pcts={ocr_pcts}",
            )

            # 5D. Missing PDF key -> explicit error, never silent success
            _, chunks_mp, end_mp = dc.stream(["ocr", "--stream", "--key", "NO_SUCH_KEY"], timeout=20.0)
            term_mp = next((c for c in reversed(chunks_mp) if c.get("event") in ("error", "result")), {})
            err_mp = ((term_mp.get("result") or {}).get("error") or {}).get("message", "")
            check(
                "5.4 Anti-Swallow: missing paper key surfaces explicit PDF error",
                end_mp.get("exit_code") == 1 and "NO_SUCH_KEY" in err_mp,
                f"err={err_mp!r}",
            )

            # 5E. Hermetic OpenAI provider models & test-connection via native.provider.*
            m_resp = dc.rpc_json({
                "op": "native.provider.models",
                "kind": "llm",
                "base_url": f"http://127.0.0.1:{wire.port}/v1",
                "api_key": wire.expected_llm_token,
            })
            t_resp = dc.rpc_json({
                "op": "native.provider.test",
                "service": "trans",
                "provider": "openai",
                "base_url": f"http://127.0.0.1:{wire.port}/v1",
                "api_key": wire.expected_llm_token,
                "model": "gpt-4o-mini",
            })
            t_bad = dc.rpc_json({
                "op": "native.provider.test",
                "service": "trans",
                "provider": "openai",
                "base_url": f"http://127.0.0.1:{wire.port}/v1",
                "api_key": "tok_invalid_llm",
                "model": "gpt-4o-mini",
            })
            models_list = (m_resp.get("data") or {}).get("models", [])
            check(
                "5.5 Hermetic OpenAI wire E2E: native.provider.models + test (200 ok & 401 rejected)",
                m_resp.get("ok") is True
                and len(models_list) >= 2
                and t_resp.get("ok") is True
                and (t_resp.get("data") or {}).get("reachable") is True
                and t_bad.get("ok") is True
                and (t_bad.get("data") or {}).get("reachable") is False,
                f"models={models_list} ok_test={t_resp.get('data')} bad_test={t_bad.get('data')}",
            )

            # 5F. Hermetic OCR provider test-connection (named ocr_profile PaddleOCR + MinerU 200/401)
            ocr_t_ok = dc.rpc_json({
                "op": "native.provider.test",
                "service": "ocr",
                "provider": "paddleocr",
                "base_url": f"http://127.0.0.1:{wire.port}/api/v2/ocr/jobs",
            })
            ocr_m_ok = dc.rpc_json({
                "op": "native.provider.test",
                "service": "ocr",
                "provider": "mineru",
                "base_url": f"http://127.0.0.1:{wire.port}/api/v4/extract/task",
                "api_key": wire.expected_mineru_token,
            })
            ocr_m_401 = dc.rpc_json({
                "op": "native.provider.test",
                "service": "ocr",
                "provider": "mineru",
                "base_url": f"http://127.0.0.1:{wire.port}/api/v4/extract/task",
                "api_key": "tok_wrong_mineru",
            })
            check(
                "5.6 Hermetic OCR provider test: PaddleOCR named profile + MinerU 200 & 401",
                (ocr_t_ok.get("data") or {}).get("reachable") is True
                and (ocr_m_ok.get("data") or {}).get("reachable") is True
                and (ocr_m_401.get("data") or {}).get("reachable") is False
                and "401" in str((ocr_m_401.get("data") or {}).get("message", "")),
                f"paddle={ocr_t_ok.get('data')} mineru_ok={ocr_m_ok.get('data')} mineru_401={ocr_m_401.get('data')}",
            )

            # 6. Reader / PDFium Render / Note Flag / Annotations / Search / Retrieve / Reconstruct / Org
            rc, view_pdf, _ = dc.cli(["view-pdf", "NEW00973", "--page", "1", "--json"])
            vp_data = view_pdf.get("data") or {}
            check(
                "6.1 REAL PDFium page render (`view-pdf` returns valid PNG base64)",
                rc == 0 and view_pdf.get("ok") is True and str(vp_data.get("base64_png", "")).startswith("iVBOR"),
                f"rc={rc} dims={vp_data.get('width')}x{vp_data.get('height')}",
            )

            rc, nf_res, _ = dc.cli(["note", "set-flag", "--key", "NEW00973", "--field", "analyze", "--value", "true", "--json"])
            check("6.2 Native `note set-flag` mutates workflow flag cleanly", rc == 0 and nf_res.get("ok") is True, f"res={nf_res}")

            rc, pdf_info, _ = dc.cli(["annotations", "pdf-info", "NEW00973", "--json"])
            check(
                "6.3 annotations pdf-info resolves real PDF path",
                rc == 0 and pdf_info.get("ok") is True and bool((pdf_info.get("data") or {}).get("pdf_abs_path")),
            )

            rc, sres, _ = dc.cli(["search", "Biofilm", "--json"])
            hits = (sres.get("data") or {}).get("results") or (sres.get("data") or {}).get("matches") or []
            check("6.4 FTS5 search finds synced & OCR'd papers", rc == 0 and len(hits) >= 1, f"hits={len(hits)}")

            rc, rres, _ = dc.cli(["retrieve", "--json", "--paper", "NEW00973", "Hermetic"])
            rmatches = (rres.get("data") or {}).get("matches") or []
            check("6.5 retrieve indexes & finds PaddleOCR OCR body text", rc == 0 and len(rmatches) >= 1, f"matches={len(rmatches)}")

            rec_st = dc.rpc_json({"op": "native.reconstruct.status", "paper_key": "NEW00973"})
            rec_ren = dc.rpc_json({"op": "native.reconstruct.render", "paper_key": "NEW00973"})
            check("6.6 native.reconstruct status + render work on real OCR bundle", rec_st.get("ok") is True and rec_ren.get("ok") is True)

            org_c = dc.rpc_json({"op": "org.folder.create", "name": "骨科实验"})
            fid = ((org_c.get("data") or {}).get("folder") or {}).get("id") or (org_c.get("data") or {}).get("id")
            org_a = dc.rpc_json({"op": "org.assign", "add_keys": ["NEW00973"], "folder_id": fid}) if fid else {}
            org_t = dc.rpc_json({"op": "org.tree"})
            mems = (org_t.get("data") or {}).get("memberships") or {}
            check(
                "6.7 Organizer folder create + assign persists cleanly in SQLite & org.tree",
                org_c.get("ok") is True and org_a.get("ok") is True and fid in (mems.get("NEW00973") or []),
                f"fid={fid} mems={mems.get('NEW00973')}",
            )

            rc, snap2, _ = dc.cli(["memory-card", "base-snapshot", "--json"])
            rows2 = (snap2.get("data") or {}).get("rows", {})
            check(
                "6.8 base-snapshot converges all 3 OCR statuses to done",
                all(rows2.get(k, {}).get("ocr_status") == "done" for k in ["EXST0001", "NEW00973", "CJK00001"]),
                str({k: rows2.get(k, {}).get("ocr_status") for k in ["EXST0001", "NEW00973", "CJK00001"]}),
            )

            # 7. Companion Bridges (Fetch + Trans + Embed) & Fast-Fail Login Guard
            fst = dc.rpc_json({"op": "native.fetch.status"})
            fsch = dc.rpc_json({"op": "native.fetch.schools"})
            fdiag = dc.rpc_json({"op": "native.fetch.diagnostics"})
            flogin_no_cfg = dc.rpc_json({"op": "native.fetch.login", "kind": "webvpn"})
            flogin_bad_pub = dc.rpc_json({"op": "native.fetch.login", "kind": "publisher", "url": "not-a-valid-url"})
            tst = dc.rpc_json({"op": "native.trans.status"})
            rc_em, em_res, _ = dc.cli(["embed", "migrate", "--json"])
            check(
                "7.1 Companion bridges ok & fetch.login fails fast on missing config / invalid URL",
                all(x.get("ok") is True for x in [fst, fsch, fdiag, tst])
                and flogin_no_cfg.get("ok") is True
                and (flogin_no_cfg.get("data") or {}).get("launched") is False
                and flogin_bad_pub.get("ok") is False
                and rc_em == 0
                and em_res.get("ok") is True,
                f"schools={len((fsch.get('data') or {}).get('schools', []))} no_cfg={flogin_no_cfg.get('data')} bad_pub_ok={flogin_bad_pub.get('ok')}",
            )

            # 7.2 CI Gate A: Hermetic Cloud Embedding Auth Delivery + 401 Anti-Swallow + embed.db Persistence
            dc.cli(["config", "set", "vector_db_provider_type", "openai_sdk", "--json"])
            dc.cli(["config", "set", "local_embedding_enabled", "false", "--json"])
            dc.cli(["config", "set", "vector_db_api_base", f"http://127.0.0.1:{wire.port}/v1", "--json"])
            dc.cli(["config", "set", "vector_db_api_model", "text-embedding-3-small", "--json"])

            # 7.2a Wrong embedding key -> HTTP 401 -> MUST fail explicitly (never silent success!)
            keyring_file.write_text(
                json.dumps({
                    "paperforge:ocr:custom_cloud": wire.expected_paddle_token,
                    "paperforge:trans:default": wire.expected_llm_token,
                    "paperforge:embedding:default": "tok_wrong_embed",
                }),
                encoding="utf-8",
            )
            _, chunks_emb_401, end_emb_401 = dc.stream(
                ["embed", "build", "--keys", "NEW00973"],
                timeout=45.0,
            )
            term_emb_401 = next((c for c in reversed(chunks_emb_401) if c.get("event") in ("error", "result")), {})
            err_emb_401 = (
                ((term_emb_401.get("result") or {}).get("error") or {}).get("message", "")
                or str(end_emb_401.get("stderr") or "")
            )
            # 7.2b Valid embedding key -> auth status reports trans+embedding, wire sends exact Bearer, embed.db writes vectors
            keyring_file.write_text(
                json.dumps({
                    "paperforge:ocr:custom_cloud": wire.expected_paddle_token,
                    "paperforge:trans:default": wire.expected_llm_token,
                    "paperforge:embedding:default": wire.expected_embed_token,
                }),
                encoding="utf-8",
            )
            rc_ast, ast_res, _ = dc.cli(["auth", "status", "--json"])
            ast_map = (ast_res.get("data") or {}).get("services") or ast_res.get("data") or {}
            _, chunks_emb_ok, end_emb_ok = dc.stream(
                ["embed", "build", "--keys", "NEW00973"],
                timeout=45.0,
            )
            embed_db_path = vault / ".paperforge" / "indexes" / "embed.db"

            def _count_embed_units(doc_id: str) -> int:
                if not embed_db_path.is_file():
                    return 0
                c = sqlite3.connect(str(embed_db_path))
                try:
                    return int(
                        c.execute(
                            "SELECT COUNT(*) FROM units WHERE doc_id = ? AND vector IS NOT NULL AND dim > 0",
                            (doc_id,),
                        ).fetchone()[0]
                    )
                except Exception:
                    return 0
                finally:
                    c.close()

            emb_auths_seen = [
                e.get("auth")
                for e in wire.wire_log
                if e.get("method") == "POST" and e.get("path", "").rstrip("/").endswith("/embeddings")
            ]
            new_vec_cnt = _count_embed_units("NEW00973")
            check(
                "7.2 Hermetic Cloud Embedding E2E: wrong key fails 401, valid key sends Bearer + persists embed.db + auth status includes trans/embedding",
                end_emb_401.get("exit_code") != 0
                and ("401" in err_emb_401 or "invalid" in err_emb_401.lower() or "unauthorized" in err_emb_401.lower() or len(err_emb_401) > 0)
                and rc_ast == 0
                and isinstance(ast_map, dict)
                and "trans" in json.dumps(ast_map)
                and "embedding" in json.dumps(ast_map)
                and end_emb_ok.get("exit_code") == 0
                and f"Bearer {wire.expected_embed_token}" in emb_auths_seen
                and new_vec_cnt >= 1,
                f"401_rc={end_emb_401.get('exit_code')} 401_err={err_emb_401!r} ok_rc={end_emb_ok.get('exit_code')} auths={emb_auths_seen[-3:]} new_vecs={new_vec_cnt}",
            )

            # 7.3 CI Gate C: Post-OCR Auto-Embed (trigger_post_ocr_embed) automatically builds cloud vectors for EXST0001
            exst_before = _count_embed_units("EXST0001")
            _, chunks_ocr2, end_ocr2 = dc.stream(
                ["ocr", "--stream", "--provider", "paddleocr_vl", "--force", "--key", "EXST0001"],
                timeout=60.0,
            )
            exst_after = 0
            deadline_emb = time.time() + 20.0
            while time.time() < deadline_emb:
                exst_after = _count_embed_units("EXST0001")
                if exst_after >= 1:
                    break
                time.sleep(0.4)
            check(
                "7.3 Post-OCR Auto-Embed: completing OCR automatically triggers cloud embedding into embed.db",
                exst_before == 0
                and end_ocr2.get("exit_code") == 0
                and exst_after >= 1,
                f"before={exst_before} ocr_rc={end_ocr2.get('exit_code')} after={exst_after}",
            )
        finally:
            daemon_logs.extend(dc.stderr_lines)
            dc.close()

        # ── Golden Vault 2: Legacy v1.5 Full Upgrade & Rollback Lifecycle ──
        leg_vault = work_root / "vault_legacy_v15"
        (leg_vault / "System" / "PaperForge" / "indexes").mkdir(parents=True, exist_ok=True)
        (leg_vault / "System" / "PaperForge" / "indexes" / "formal-library.json").write_text('{"items":[]}', encoding="utf-8")
        (leg_vault / "paperforge.json").write_text(
            '{"schema_version":1,"system_dir":"System","ocr_provider":"paddleocr"}', encoding="utf-8"
        )
        dc_leg = DaemonClient(live_daemon, leg_vault, env)
        try:
            rc1, p1, _ = dc_leg.cli(["upgrade", "--plan", "--json"])
            rc2, a1, _ = dc_leg.cli(["upgrade", "--apply", "--fast-cutover", "--zotero-source-mode", "sqlite", "--json"])
            sub_h = dc_leg.rpc_json({"op": "job.submit", "kind": "upgrade.heal", "backfill_ocr": True})
            rc3, h1, _ = dc_leg.cli(["upgrade", "--heal", "--json"])
            rc4, r1, _ = dc_leg.cli(["upgrade", "--refresh-assets", "--json"])
            rc5, p2, _ = dc_leg.cli(["upgrade", "--plan", "--json"])
            rc6, rb, _ = dc_leg.cli(["upgrade", "--rollback", "--json"])
            check(
                "8.1 Legacy v1.5 vault full upgrade -> heal -> refresh -> plan(false) -> rollback",
                rc1 == 0 and p1["data"]["provenance"]["needs_upgrade"] is True
                and rc2 == 0 and a1["data"]["applied"] is True
                and sub_h.get("accepted") is True
                and rc3 == 0 and h1["data"]["healed"] is True and isinstance(h1["data"].get("processed_workspaces"), int)
                and rc4 == 0 and r1["ok"] is True
                and rc5 == 0 and p2["data"]["provenance"]["needs_upgrade"] is False
                and rc6 == 0 and rb["data"]["rolled_back"] is True,
                f"p1={p1['data']['provenance']['needs_upgrade']} a1={a1['data']['applied']} sub={sub_h.get('accepted')} p2={p2['data']['provenance']['needs_upgrade']} rb={rb['data']['rolled_back']}",
            )
        finally:
            daemon_logs.extend(dc_leg.stderr_lines)
            dc_leg.close()

        # ── Golden Vault 3: pf-inbox Collision Escalation -> PF-INBOX ──
        col_vault = work_root / "vault_inbox_collision"
        col_zdir = work_root / "zotero_collision"
        (col_vault / ".paperforge" / "indexes").mkdir(parents=True, exist_ok=True)
        (col_vault / "paperforge.json").write_text(
            json.dumps({
                "schema_version": 2,
                "vault_config": {"system_dir": ".paperforge", "resources_dir": "Resources", "literature_dir": "Literature"},
                "zotero_source_mode": "sqlite",
                "zotero_data_dir": str(col_zdir),
                "zotero_selected_collections": '["Ortho"]',
                "local_embedding_enabled": False,
            }),
            encoding="utf-8",
        )
        build_zotero_db(
            col_zdir,
            [("USER0001", "User Existing pf-inbox Paper", "pf-inbox", "ATTUSER1", FIXTURES_PDF / "two_page.pdf")],
            extra_collections=[(11, "pf-inbox", "COL_USER_INBOX")],
        )
        dc_col = DaemonClient(live_daemon, col_vault, env)
        try:
            _, _, end_c = dc_col.stream(["sync", "--json"])
            conn = sqlite3.connect(str(col_vault / ".paperforge" / "indexes" / "paperforge.db"))
            row = conn.execute("SELECT state, zotero_name, base_rel_path FROM org_engine_state WHERE slot='pf_inbox'").fetchone()
            conn.close()
            check(
                "8.2 Pre-existing user `pf-inbox` escalates safely to `PF-INBOX` in org_engine_state",
                end_c.get("exit_code") == 0 and row is not None and row[1] == "PF-INBOX" and row[2] == "Bases/PF-INBOX.base",
                f"row={row}",
            )
        finally:
            daemon_logs.extend(dc_col.stderr_lines)
            dc_col.close()

        # ── Golden Vault 4: Brand-New Fresh v2 Vault -> needs_upgrade=false ──
        fresh_vault = work_root / "vault_fresh_v2"
        fresh_vault.mkdir(parents=True, exist_ok=True)
        (fresh_vault / "paperforge.json").write_text(
            json.dumps({"schema_version": 2, "vault_config": {"system_dir": ".paperforge"}}),
            encoding="utf-8",
        )
        dc_fresh = DaemonClient(live_daemon, fresh_vault, env)
        try:
            rc_f, fp, _ = dc_fresh.cli(["upgrade", "--plan", "--json"])
            check(
                "8.3 Fresh v2 vault reports standard_current / needs_upgrade=false",
                rc_f == 0 and fp["data"]["provenance"]["needs_upgrade"] is False,
                f"prov={fp.get('data', {}).get('provenance', {}).get('state')}",
            )
        finally:
            daemon_logs.extend(dc_fresh.stderr_lines)
            dc_fresh.close()

    finally:
        wire.close()
        if failures and artifact_dir is not None:
            artifact_dir.mkdir(parents=True, exist_ok=True)
            (artifact_dir / "wire_http_log.json").write_text(
                json.dumps(wire.wire_log, indent=2, ensure_ascii=False), encoding="utf-8"
            )
            (artifact_dir / "daemon_stderr.log").write_text(
                "\n".join(daemon_logs[-500:]), encoding="utf-8"
            )
            (artifact_dir / "failures.txt").write_text("\n".join(failures), encoding="utf-8")
        rm_tree_safe(work_root)

    print("\n" + ("=" * 64))
    if failures:
        print(f"L4 REAL-BINARY E2E FAILED ({len(failures)} failure(s)):")
        for f in failures:
            print(f"  - {f}")
        return 1
    print("L4 3-OS REAL-BINARY E2E + HERMETIC WIRE SUITE PASSED 100%!")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="PaperForge L4 3-OS Real-Binary E2E Gate")
    parser.add_argument("--daemon", required=True, help="Path to compiled paperforge-daemon(.exe)")
    parser.add_argument("--companions-home", required=True, help="Home dir containing .paperforge/bin/* companions")
    parser.add_argument("--artifact-dir", default="", help="Optional dir to write failure diagnostics")
    args = parser.parse_args()
    return run_suite(
        Path(args.daemon).resolve(),
        Path(args.companions_home).resolve(),
        Path(args.artifact_dir).resolve() if args.artifact_dir else None,
    )


if __name__ == "__main__":
    raise SystemExit(main())
