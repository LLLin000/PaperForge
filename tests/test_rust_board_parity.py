"""Parity tests between compiled Rust paperforge-daemon native paths and Python CLI."""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest

from paperforge.services.memory_card_service import refine_memory_facet
from paperforge.worker.asset_index import atomic_write_index
from tests.conftest import canonical_test_config

REPO_ROOT = Path(__file__).resolve().parents[1]


def _daemon_bin() -> Path:
    exe = "paperforge-daemon.exe" if sys.platform == "win32" else "paperforge-daemon"
    target = REPO_ROOT / "crates" / "paperforge-daemon" / "target"
    binaries = [target / profile / exe for profile in ("release", "debug")]
    available = [binary for binary in binaries if binary.is_file()]
    if not available:
        pytest.skip("paperforge-daemon binary not built under target/release or target/debug")
    return max(available, key=lambda binary: binary.stat().st_mtime_ns)


def _seed_parity_vault(tmp_path: Path, key: str = "PAR00001") -> Path:
    vault = tmp_path / "vault"
    vault.mkdir(parents=True, exist_ok=True)
    canonical_test_config(vault, system_dir=".paperforge")
    pf = vault / ".paperforge"
    ws = vault / "Resources" / "Literature" / "Ortho" / f"{key} - Parity Test"
    ws.mkdir(parents=True, exist_ok=True)
    (ws / f"{key}.md").write_text(f'---\nzotero_key: "{key}"\n---\n', encoding="utf-8")

    atomic_write_index(
        pf / "indexes" / "formal-library.json",
        {
            "version": 1,
            "items": [
                {
                    "zotero_key": key,
                    "title": "Parity Check Paper",
                    "domain": "Ortho",
                    "ocr_status": "done",
                    "deep_reading_status": "done",
                    "has_pdf": True,
                    "fulltext_path": f".paperforge/ocr/{key}/fulltext.md",
                    "paper_root": f"Resources/Literature/Ortho/{key} - Parity Test/",
                    "main_note_path": f"Resources/Literature/Ortho/{key} - Parity Test/{key}.md",
                }
            ],
        },
    )

    from paperforge.memory.db import get_connection, get_memory_db_path
    from paperforge.memory.schema import ensure_schema

    conn = get_connection(get_memory_db_path(vault), read_only=False)
    try:
        ensure_schema(conn)
        conn.execute(
            "INSERT INTO papers (zotero_key, title, domain, ocr_status, deep_reading_status, has_pdf, fulltext_path, main_note_path, paper_root) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                key,
                "Parity Check Paper",
                "Ortho",
                "done",
                "done",
                1,
                f".paperforge/ocr/{key}/fulltext.md",
                f"Resources/Literature/Ortho/{key} - Parity Test/{key}.md",
                f"Resources/Literature/Ortho/{key} - Parity Test/",
            ),
        )
        conn.commit()
    finally:
        conn.close()

    ocr_dir = pf / "ocr" / key
    (ocr_dir / "structure").mkdir(parents=True, exist_ok=True)
    (ocr_dir / "index").mkdir(parents=True, exist_ok=True)
    (ocr_dir / "fulltext.md").write_text(
        "<!-- page 1 -->\n# Abstract\nDiagnostic AUC reached 0.808.\n\n"
        "<!-- page 2 -->\n# Methods\nSupraspinatus cohort included 60 patients.\n",
        encoding="utf-8",
    )
    blocks = [
        {
            "block_id": 7,
            "page": 1,
            "section_path": "Abstract",
            "text": "Diagnostic AUC reached 0.808.",
        },
        {
            "block_id": 1,
            "page": 2,
            "section_path": "Methods",
            "text": "Supraspinatus cohort included 60 patients.",
        },
    ]
    (ocr_dir / "structure" / "blocks.structured.jsonl").write_text(
        "\n".join(json.dumps(b) for b in blocks) + "\n", encoding="utf-8"
    )
    (ocr_dir / "structure" / "table_inventory.json").write_text(
        json.dumps({"tables": [{"table_number": 1, "page": 2, "caption_text": "Table 1 Cohort"}]}),
        encoding="utf-8",
    )
    (ocr_dir / "index" / "structure-tree.json").write_text(
        json.dumps(
            {
                "nodes": [
                    {
                        "node_id": "n1",
                        "title": "Abstract",
                        "page_span": [1, 1],
                        "own_block_ids": ["7"],
                        "subtree_block_ids": ["7"],
                        "children": [],
                    }
                ]
            }
        ),
        encoding="utf-8",
    )
    refine_memory_facet(
        vault, key, facet="methods_params", content="ROI 特征参数验证记录。"
    )
    return vault


def test_rust_daemon_matches_python_cli_on_read_anchors_and_memory_card(tmp_path: Path) -> None:
    vault = _seed_parity_vault(tmp_path)
    bin_path = _daemon_bin()

    # Compare `read PAR00001 --anchors --json` via Python CLI vs Rust daemon stdio `cli.exec`
    py_read = subprocess.run(
        [sys.executable, "-m", "paperforge", "--vault", str(vault), "read", "PAR00001", "--anchors", "--json"],
        capture_output=True,
        check=True,
    )
    py_data = json.loads(py_read.stdout.decode("utf-8"))["data"]

    req = (
        json.dumps(
            {
                "id": 1,
                "op": "cli.exec",
                "vault": str(vault),
                "argv": ["read", "PAR00001", "--anchors", "--json"],
            }
        )
        + "\n"
        + json.dumps({"id": 2, "op": "shutdown"})
        + "\n"
    )
    rs_proc = subprocess.run(
        [str(bin_path), "--stdio"],
        input=req.encode("utf-8"),
        capture_output=True,
        check=True,
    )
    first_frame = json.loads(rs_proc.stdout.decode("utf-8").splitlines()[0])
    assert first_frame["exit_code"] == 0
    rs_data = json.loads(first_frame["stdout"])["data"]

    assert rs_data["native_rust"] is True
    assert rs_data["content"] == py_data["content"]
    assert rs_data["objects"] == py_data["objects"]
    assert rs_data["page_count"] == py_data["page_count"]

    # Compare `memory-card get PAR00001 --json` and direct CLI `paper-board`
    py_mc = subprocess.run(
        [sys.executable, "-m", "paperforge", "--vault", str(vault), "memory-card", "get", "PAR00001", "--json"],
        capture_output=True,
        check=True,
    )
    py_mc_data = json.loads(py_mc.stdout.decode("utf-8"))["data"]

    req_mc = (
        json.dumps(
            {
                "id": 3,
                "op": "cli.exec",
                "vault": str(vault),
                "argv": ["memory-card", "get", "PAR00001", "--json"],
            }
        )
        + "\n"
        + json.dumps({"id": 4, "op": "shutdown"})
        + "\n"
    )
    rs_mc_proc = subprocess.run(
        [str(bin_path), "--stdio"],
        input=req_mc.encode("utf-8"),
        capture_output=True,
        check=True,
    )
    mc_frame = json.loads(rs_mc_proc.stdout.decode("utf-8").splitlines()[0])
    rs_mc_data = json.loads(mc_frame["stdout"])["data"]
    assert rs_mc_data["facets"][0]["content"] == py_mc_data["facets"][0]["content"]
    assert rs_mc_data["facets"][0]["label"] == py_mc_data["facets"][0]["label"]

    board_proc = subprocess.run(
        [str(bin_path), "--vault", str(vault), "paper-board", "--key", "PAR00001"],
        capture_output=True,
        check=True,
    )
    board_json = json.loads(board_proc.stdout.decode("utf-8"))["data"]
    assert board_json["native_rust"] is True
    assert board_json["tier1_inventory"]["index_status"] == "indexed_text_only"
    assert "ROI 特征参数验证记录。" not in json.dumps(board_json, ensure_ascii=False)


def test_rust_deleted_paper_no_resurrection_and_mcp_14_tools_with_index(tmp_path: Path) -> None:
    from paperforge.memory.db import get_connection, get_memory_db_path
    from paperforge.services.index_pipeline import derive_paper_index_status

    vault = _seed_parity_vault(tmp_path, key="PAR_DEL")
    bin_path = _daemon_bin()

    # 1. Verify status parity when ocr_status is `processing`
    conn = get_connection(get_memory_db_path(vault), read_only=False)
    try:
        conn.execute("UPDATE papers SET ocr_status = 'processing' WHERE zotero_key = 'PAR_DEL'")
        conn.commit()
    finally:
        conn.close()

    snap_proc = subprocess.run(
        [str(bin_path), "--stdio"],
        input=json.dumps({"id": 10, "op": "cli.exec", "vault": str(vault), "argv": ["memory-card", "base-snapshot", "--json"]})
        + "\n"
        + json.dumps({"id": 11, "op": "shutdown"})
        + "\n",
        text=True,
        encoding="utf-8",
        capture_output=True,
        check=True,
    )
    snap_frame = json.loads(snap_proc.stdout.splitlines()[0])
    rs_row = json.loads(snap_frame["stdout"])["data"]["rows"]["PAR_DEL"]
    py_expected = derive_paper_index_status(
        has_pdf=True,
        has_ocr=False,
        body_units_count=int(rs_row["body_units_count"]),
        valid_vector_count=int(rs_row["valid_vector_count"]),
        ocr_status="processing",
    )
    assert rs_row["index_status"] == py_expected == "indexing"

    # 2. Delete from SQLite `papers` while stale formal-library.json still contains PAR_DEL
    conn = get_connection(get_memory_db_path(vault), read_only=False)
    try:
        conn.execute("DELETE FROM paper_memory_cards WHERE zotero_key = 'PAR_DEL'")
        conn.execute("DELETE FROM papers WHERE zotero_key = 'PAR_DEL'")
        conn.commit()
    finally:
        conn.close()

    del_proc = subprocess.run(
        [str(bin_path), "--vault", str(vault), "paper-board", "--key", "PAR_DEL"],
        capture_output=True,
        text=True,
        encoding="utf-8",
    )
    assert del_proc.returncode != 0

    # 3. Verify --mcp tools/list exposes all 14 tools, MCP annotations hints, and paperforge_job action='index'
    mcp_reqs = "\n".join(
        [
            json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2024-11-05", "capabilities": {}, "clientInfo": {"name": "audit", "version": "1.0"}}}),
            json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}),
        ]
    ) + "\n"
    mcp_proc = subprocess.run(
        [str(bin_path), "--mcp", "--vault", str(vault)],
        input=mcp_reqs,
        text=True,
        encoding="utf-8",
        capture_output=True,
        check=True,
    )
    lines = [json.loads(line) for line in mcp_proc.stdout.splitlines() if line.strip()]
    tools_resp = next(m for m in lines if m.get("id") == 2)
    tools = tools_resp["result"]["tools"]
    assert len(tools) == 16
    by_name = {t["name"]: t for t in tools}
    assert "paperforge_related" in by_name
    assert "paperforge_deep_read" in by_name
    assert by_name["paperforge_paper_board"]["annotations"]["readOnlyHint"] is True
    assert by_name["paperforge_job"]["annotations"]["readOnlyHint"] is False
    assert "index" in by_name["paperforge_job"]["inputSchema"]["properties"]["action"]["enum"]
    assert "confirm" in by_name["paperforge_job"]["inputSchema"]["properties"]
    assert "plan_token" in by_name["paperforge_job"]["inputSchema"]["properties"]
    assert "allow_all_library" in by_name["paperforge_job"]["inputSchema"]["properties"]


def test_p0_02_p0_03_p1_01_rust_python_4_consumer_validity_and_real_vectors(tmp_path: Path, monkeypatch) -> None:
    import struct
    from paperforge.memory.builder import build_for_keys
    from paperforge.memory.db import ensure_vec_extension, get_connection, get_memory_db_path
    from paperforge.memory.schema import ensure_schema
    from paperforge.services.index_pipeline import plan_index_run
    from paperforge.services.memory_card_service import get_base_table_snapshot
    from paperforge.worker.ocr_artifacts import compute_pdf_fingerprint

    vault = tmp_path / "vault"
    vault.mkdir(parents=True, exist_ok=True)
    canonical_test_config(vault, system_dir=".paperforge")
    pf = vault / ".paperforge"

    keys = ["P_META", "P_REAL", "P_STALE", "P_PDFR"]
    items = []
    for k in keys:
        ws = vault / "Resources" / "Literature" / "Ortho" / f"{k} - Parity"
        ws.mkdir(parents=True, exist_ok=True)
        (ws / f"{k}.md").write_text(f'---\nzotero_key: "{k}"\n---\n', encoding="utf-8")
        pdf = ws / f"{k}.pdf"
        pdf.write_bytes(f"%PDF-1.4 initial content for {k}".encode("utf-8"))
        items.append(
            {
                "zotero_key": k,
                "title": f"Title {k}",
                "domain": "Ortho",
                "ocr_status": "done",
                "deep_reading_status": "pending",
                "has_pdf": True,
                "pdf_path": f"Resources/Literature/Ortho/{k} - Parity/{k}.pdf",
                "fulltext_path": f".paperforge/ocr/{k}/fulltext.md",
                "paper_root": f"Resources/Literature/Ortho/{k} - Parity/",
                "main_note_path": f"Resources/Literature/Ortho/{k} - Parity/{k}.md",
            }
        )
    atomic_write_index(pf / "indexes" / "formal-library.json", {"version": 1, "items": items})

    conn = get_connection(get_memory_db_path(vault), read_only=False)
    try:
        ensure_schema(conn)
        for it in items:
            conn.execute(
                "INSERT INTO papers (zotero_key, title, domain, ocr_status, deep_reading_status, has_pdf, pdf_path, fulltext_path, main_note_path, paper_root) "
                "VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)",
                (
                    it["zotero_key"],
                    it["title"],
                    it["domain"],
                    it["ocr_status"],
                    it["deep_reading_status"],
                    it["pdf_path"],
                    it["fulltext_path"],
                    it["main_note_path"],
                    it["paper_root"],
                ),
            )
        conn.commit()
    finally:
        conn.close()

    for k in keys:
        odir = pf / "ocr" / k
        (odir / "structure").mkdir(parents=True, exist_ok=True)
        (odir / "index").mkdir(parents=True, exist_ok=True)
        (odir / "fulltext.md").write_text(f"<!-- page 1 -->\n# Intro\n{k} clean body text.\n", encoding="utf-8")
        (odir / "structure" / "blocks.structured.jsonl").write_text(
            json.dumps({"page": 1, "block_id": 1, "role": "body", "bbox": [10, 10, 100, 40], "section_path": ["Intro"], "text": f"{k} clean body text."}) + "\n",
            encoding="utf-8",
        )
        (odir / "index" / "structure-tree.json").write_text(
            json.dumps({"paper_id": k, "nodes": [{"node_id": "n1", "title": "Intro", "level": 1, "page_span": [1, 1], "own_block_ids": ["p1:1"], "children": []}]}),
            encoding="utf-8",
        )
        (odir / "index" / "role-index.json").write_text(json.dumps({}), encoding="utf-8")
        pdf = vault / "Resources" / "Literature" / "Ortho" / f"{k} - Parity" / f"{k}.pdf"
        fp = compute_pdf_fingerprint(pdf)
        (odir / "meta.json").write_text(
            json.dumps({"ocr_status": "done", "page_count": 1, "derived_stale": (k == "P_STALE"), "raw_version": {"pdf_fingerprint": fp}}),
            encoding="utf-8",
        )

    build_for_keys(vault, keys=None)
    # Seed P_META with fake metadata-only row; seed P_REAL with real sqlite-vec vector row!
    conn = get_connection(get_memory_db_path(vault), read_only=False)
    try:
        ensure_vec_extension(conn)
        conn.execute("CREATE VIRTUAL TABLE IF NOT EXISTS vec_body USING vec0(embedding float[1536])")
        u_meta = conn.execute("SELECT unit_id FROM body_units WHERE paper_id='P_META' AND indexable=1").fetchone()[0]
        u_real = conn.execute("SELECT unit_id FROM body_units WHERE paper_id='P_REAL' AND indexable=1").fetchone()[0]
        conn.execute("INSERT INTO vec_body_meta (rowid, paper_id, chunk_index, unit_id, text) VALUES (10, 'P_META', 0, ?, 'fake')", (u_meta,))
        conn.execute("INSERT INTO vec_body (rowid, embedding) VALUES (20, ?)", (struct.pack("<1536f", *([0.1] * 1536)),))
        conn.execute("INSERT INTO vec_body_meta (rowid, paper_id, chunk_index, unit_id, text) VALUES (20, 'P_REAL', 0, ?, 'real')", (u_real,))
        conn.commit()
    finally:
        conn.close()

    # Now replace P_PDFR's source PDF bytes AFTER OCR/memory build!
    (vault / "Resources" / "Literature" / "Ortho" / "P_PDFR - Parity" / "P_PDFR.pdf").write_bytes(b"%PDF-1.4 replaced payload")

    bin_path = _daemon_bin()
    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: True)

    py_plan = {p["key"]: p for p in plan_index_run(vault)["papers"]}
    py_snap = get_base_table_snapshot(vault)["rows"]
    rs_snap_proc = subprocess.run(
        [str(bin_path), "--stdio"],
        input=json.dumps({"id": 1, "op": "cli.exec", "vault": str(vault), "argv": ["memory-card", "base-snapshot", "--json"]})
        + "\n"
        + json.dumps({"id": 2, "op": "shutdown"})
        + "\n",
        text=True,
        encoding="utf-8",
        capture_output=True,
        check=True,
    )
    rs_snap = json.loads(json.loads(rs_snap_proc.stdout.splitlines()[0])["stdout"])["data"]["rows"]

    # Check P_META & P_REAL & P_STALE across all consumers
    assert py_plan["P_META"]["current_status"] == py_snap["P_META"]["index_status"] == rs_snap["P_META"]["index_status"] == "indexed_text_only"
    assert py_plan["P_REAL"]["current_status"] == py_snap["P_REAL"]["index_status"] == rs_snap["P_REAL"]["index_status"] == "indexed"
    assert py_plan["P_STALE"]["current_status"] == py_snap["P_STALE"]["index_status"] == rs_snap["P_STALE"]["index_status"] == "needs_repair"

    # Single-paper Rust paper-board catches PDF replacement + derived_stale + refuses structure_tree
    board_proc = subprocess.run(
        [str(bin_path), "--stdio"],
        input=json.dumps({"id": 1, "op": "cli.exec", "vault": str(vault), "argv": ["paper-board", "P_PDFR", "--json"]})
        + "\n"
        + json.dumps({"id": 2, "op": "shutdown"})
        + "\n",
        text=True,
        encoding="utf-8",
        capture_output=True,
        check=True,
    )
    board_frames = {
        f["id"]: f
        for f in (json.loads(line) for line in board_proc.stdout.splitlines() if line.strip())
        if "id" in f
    }
    board_pdfr = json.loads(board_frames[1]["stdout"])["data"]
    assert board_pdfr["tier1_inventory"]["index_status"] == "needs_repair"
    assert board_pdfr["tier1_inventory"]["ocr_asset_state"] == "pdf_replaced"
    assert board_pdfr["tier1_inventory"]["structure_valid"] is False
    assert board_pdfr["tier1_inventory"]["structure_tree"] is None

    # P0-03: Rust native read MUST NOT serve replaced/stale OCR blocks!
    import os

    env = os.environ.copy()
    env["PAPERFORGE_PYTHON_EXE"] = sys.executable
    env["PYTHONPATH"] = str(REPO_ROOT)
    read_proc = subprocess.Popen(
        [str(bin_path), "--stdio"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        env=env,
    )
    frame_pdfr = None
    try:
        assert read_proc.stdin is not None and read_proc.stdout is not None
        read_proc.stdin.write(json.dumps({"id": 3, "op": "cli.exec", "vault": str(vault), "argv": ["read", "P_PDFR", "--anchors", "--json"]}) + "\n")
        read_proc.stdin.flush()
        while True:
            ln = read_proc.stdout.readline()
            assert ln, f"stdio exited before returning id=3: stderr={read_proc.stderr.read() if read_proc.stderr else ''}"
            parsed_ln = json.loads(ln)
            if parsed_ln.get("id") == 3:
                frame_pdfr = parsed_ln
                break
        read_proc.stdin.write(json.dumps({"id": 4, "op": "shutdown"}) + "\n")
        read_proc.stdin.flush()
    finally:
        if read_proc.stdin:
            read_proc.stdin.close()
        read_proc.wait(timeout=10)
    assert frame_pdfr is not None
    # Must either fail cleanly on synthetic non-PDF bytes or NOT claim native_rust ocr_fulltext!
    if frame_pdfr["exit_code"] == 0:
        data_pdfr = json.loads(frame_pdfr["stdout"]).get("data") or {}
        assert data_pdfr.get("source") != "ocr_fulltext"


def test_p1_04_rust_python_read_exact_parity_tables_headings_and_page_bounds(tmp_path: Path) -> None:
    vault = _seed_parity_vault(tmp_path, key="PAR00002")
    bin_path = _daemon_bin()
    ocr_dir = vault / ".paperforge" / "ocr" / "PAR00002"
    (ocr_dir / "fulltext.md").write_text(
        "<!-- page 1 -->\n# Introduction\nWe discuss various Methods in passing here.\n\n"
        "<!-- page 2 -->\n# Methods\n| Metric | Value |\n| --- | --- |\n| AUC | 0.85 |\n",
        encoding="utf-8",
    )
    blocks = [
        {"page": 1, "block_id": 1, "role": "heading", "section_path": "Introduction", "text": "Introduction"},
        {"page": 1, "block_id": 2, "role": "body", "section_path": "Introduction", "text": "We discuss various Methods in passing here."},
        {"page": 2, "block_id": 3, "role": "heading", "section_path": "Methods", "text": "Methods"},
        {"page": 2, "block_id": 4, "role": "table", "section_path": "Methods", "text": "| Metric | Value |\n| --- | --- |\n| AUC | 0.85 |"},
    ]
    (ocr_dir / "structure" / "blocks.structured.jsonl").write_text("\n".join(json.dumps(b) for b in blocks) + "\n", encoding="utf-8")

    # 1. Markdown fulltext read (without anchors) preserves pipe table & newlines identically
    py_md = json.loads(subprocess.run([sys.executable, "-m", "paperforge", "--vault", str(vault), "read", "PAR00002", "--json"], capture_output=True, text=True, encoding="utf-8", check=True).stdout)["data"]
    rs_req = json.dumps({"id": 1, "op": "cli.exec", "vault": str(vault), "argv": ["read", "PAR00002", "--json"]}) + "\n" + json.dumps({"id": 2, "op": "cli.exec", "vault": str(vault), "argv": ["read", "PAR00002", "--section", "Methods", "--anchors", "--json"]}) + "\n" + json.dumps({"id": 3, "op": "cli.exec", "vault": str(vault), "argv": ["read", "PAR00002", "--pages", "99", "--json"]}) + "\n" + json.dumps({"id": 4, "op": "shutdown"}) + "\n"
    rs_proc = subprocess.run([str(bin_path), "--stdio"], input=rs_req, text=True, encoding="utf-8", capture_output=True, check=True)
    frames = {json.loads(ln)["id"]: json.loads(ln) for ln in rs_proc.stdout.splitlines() if ln.strip()}

    rs_md = json.loads(frames[1]["stdout"])["data"]
    assert rs_md["content"] == py_md["content"]
    assert "| AUC | 0.85 |" in rs_md["content"]

    # 2. Strict section filter MUST NOT pull Page 1 Introduction prose mentioning "Methods"
    py_sec = json.loads(subprocess.run([sys.executable, "-m", "paperforge", "--vault", str(vault), "read", "PAR00002", "--section", "Methods", "--anchors", "--json"], capture_output=True, text=True, encoding="utf-8", check=True).stdout)["data"]
    rs_sec = json.loads(frames[2]["stdout"])["data"]
    assert rs_sec["content"] == py_sec["content"]
    assert "passing here" not in rs_sec["content"]
    assert "| AUC | 0.85 |" in rs_sec["content"]

    # 3. Out-of-range --pages 99 returns error in BOTH Python & Rust (never silently clamps to Page 1)
    py_oob = subprocess.run([sys.executable, "-m", "paperforge", "--vault", str(vault), "read", "PAR00002", "--pages", "99", "--json"], capture_output=True, text=True, encoding="utf-8")
    assert py_oob.returncode != 0
    assert frames[3]["exit_code"] != 0


def test_p0_r1_p1_r1_pdf_replacement_invalidates_all_rust_and_python_consumers(
    tmp_path: Path, monkeypatch
) -> None:
    import hashlib
    import os
    import struct
    import pymupdf as fitz

    from paperforge.embedding.search import hybrid_search
    from paperforge.memory.builder import build_for_keys
    from paperforge.memory.db import ensure_vec_extension, get_connection, get_memory_db_path
    from paperforge.services.local_read import read_paper_local
    from paperforge.services.memory_card_service import get_base_table_snapshot
    from paperforge.services.pdf_grounding import ground_target_in_pdf
    from paperforge.worker.ocr_artifacts import compute_pdf_fingerprint

    def _pdf_bytes(text: str) -> bytes:
        doc = fitz.open()
        try:
            page = doc.new_page(width=595, height=842)
            page.insert_text((72, 72), text)
            return doc.tobytes()
        finally:
            doc.close()

    vault = _seed_parity_vault(tmp_path, key="PAR_INV")
    bin_path = _daemon_bin()
    ws = vault / "Resources" / "Literature" / "Ortho" / "PAR_INV - Parity Test"
    pdf_path = ws / "PAR_INV.pdf"
    pdf_path.write_bytes(_pdf_bytes("UniqueStaleToken7788 initial cohort results."))

    ocr_dir = vault / ".paperforge" / "ocr" / "PAR_INV"
    (ocr_dir / "render").mkdir(parents=True, exist_ok=True)
    ft = "<!-- page 1 -->\n# Abstract\nUniqueStaleToken7788 initial cohort results.\n"
    (ocr_dir / "fulltext.md").write_text(ft, encoding="utf-8")
    (ocr_dir / "render" / "fulltext.md").write_text(ft, encoding="utf-8")
    (ocr_dir / "structure" / "blocks.structured.jsonl").write_text(
        json.dumps(
            {
                "block_id": 1,
                "page": 1,
                "role": "body",
                "bbox": [60, 50, 420, 110],
                "page_width": 595,
                "page_height": 842,
                "section_path": "Abstract",
                "text": "UniqueStaleToken7788 initial cohort results.",
            }
        )
        + "\n",
        encoding="utf-8",
    )
    (ocr_dir / "structure" / "table_inventory.json").write_text(
        json.dumps(
            {
                "matched_tables": [
                    {
                        "table_id": "table_001",
                        "page": 1,
                        "caption_text": "Table 1 UniqueStaleToken7788 table",
                        "markdown": "| Metric | Val |\n|---|---|\n| UniqueStaleToken7788 | 0.91 |",
                    }
                ]
            }
        ),
        encoding="utf-8",
    )
    (ocr_dir / "meta.json").write_text(
        json.dumps(
            {
                "ocr_status": "done",
                "page_count": 1,
                "derived_stale": False,
                "raw_version": {"pdf_fingerprint": compute_pdf_fingerprint(pdf_path)},
            }
        ),
        encoding="utf-8",
    )
    from paperforge.worker.asset_index import read_index

    idx_doc = read_index(vault)
    for it in idx_doc.get("items", []):
        if it.get("zotero_key") == "PAR_INV":
            it["pdf_path"] = pdf_path.relative_to(vault).as_posix()
    atomic_write_index(vault / ".paperforge" / "indexes" / "formal-library.json", idx_doc)
    build_for_keys(vault, keys=None)

    conn = get_connection(get_memory_db_path(vault), read_only=False)
    try:
        ensure_vec_extension(conn)
        conn.execute("CREATE VIRTUAL TABLE IF NOT EXISTS vec_body USING vec0(embedding float[1536])")
        conn.execute("CREATE VIRTUAL TABLE IF NOT EXISTS vec_objects USING vec0(embedding float[1536])")
        blob = struct.pack("<1536f", *([0.1] * 1536))
        for i, (uid, utxt) in enumerate(
            conn.execute("SELECT unit_id, unit_text FROM body_units WHERE paper_id = 'PAR_INV' AND indexable = 1").fetchall(),
            start=1,
        ):
            conn.execute("INSERT INTO vec_body (rowid, embedding) VALUES (?, ?)", (i, blob))
            conn.execute(
                "INSERT INTO vec_body_meta (rowid, paper_id, chunk_index, unit_id, text) VALUES (?, 'PAR_INV', ?, ?, ?)",
                (i, i - 1, uid, utxt),
            )
        for j, (uid, summary) in enumerate(
            conn.execute("SELECT unit_id, caption_text FROM object_units WHERE paper_id = 'PAR_INV' AND indexable = 1").fetchall(),
            start=10,
        ):
            conn.execute("INSERT INTO vec_objects (rowid, embedding) VALUES (?, ?)", (j, blob))
            conn.execute(
                "INSERT INTO vec_objects_meta (rowid, paper_id, chunk_index, unit_id, text) VALUES (?, 'PAR_INV', ?, ?, ?)",
                (j, j - 10, uid, summary),
            )
        conn.commit()
    finally:
        conn.close()

    # Overwrite PDF AFTER full indexing -> stale OCR + body/object/vector assets must ALL be invalidated
    pdf_path.write_bytes(_pdf_bytes("FreshReplacedPdfContent9911 completely new article."))

    env = os.environ.copy()
    env["PAPERFORGE_PYTHON_EXE"] = sys.executable
    env["PYTHONPATH"] = str(REPO_ROOT)

    def _run_stdio(argv: list[str]) -> tuple[dict, dict]:
        proc = subprocess.run(
            [str(bin_path), "--stdio"],
            input=json.dumps({"id": 1, "op": "cli.exec", "vault": str(vault), "argv": argv})
            + "\n"
            + json.dumps({"id": 2, "op": "shutdown"})
            + "\n",
            text=True,
            encoding="utf-8",
            capture_output=True,
            env=env,
            check=True,
        )
        frame = json.loads(proc.stdout.splitlines()[0])
        return frame, json.loads(frame["stdout"])["data"]

    # 1. Rust paper-board, pull --kind structure, pull --kind objects
    _, board = _run_stdio(["paper-board", "PAR_INV", "--json"])
    assert board["tier1_inventory"]["index_status"] == "needs_repair"
    assert board["tier1_inventory"]["ocr_asset_state"] == "pdf_replaced"
    assert board["tier1_inventory"]["structure_valid"] is False
    assert board["tier1_inventory"]["structure_tree"] is None

    _, pull_struct = _run_stdio(["pull", "PAR_INV", "--kind", "structure", "--json"])
    assert pull_struct["ocr_asset_state"] == "pdf_replaced"
    assert pull_struct["structure_valid"] is False
    assert pull_struct["items"] == []

    _, pull_obj = _run_stdio(["pull", "PAR_INV", "--kind", "objects", "--json"])
    assert pull_obj["ocr_asset_state"] == "pdf_replaced"
    assert pull_obj["structure_valid"] is False
    assert pull_obj["items"] == []

    # 2. Rust native BM25 + LIKE-triggering CJK query via --mcp paperforge_retrieve(deep=True)
    mcp_reqs = "\n".join(
        [
            json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2024-11-05", "capabilities": {}, "clientInfo": {"name": "parity-ret", "version": "1.0"}}}),
            json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "paperforge_retrieve", "arguments": {"query": "UniqueStaleToken7788", "deep": True}}}),
            json.dumps({"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "paperforge_retrieve", "arguments": {"query": "ROI 特征", "deep": True}}}),
        ]
    ) + "\n"
    mcp_ret_proc = subprocess.run(
        [str(bin_path), "--mcp", "--vault", str(vault)],
        input=mcp_reqs,
        text=True,
        encoding="utf-8",
        capture_output=True,
        env=env,
        check=True,
    )
    mcp_frames = {json.loads(ln)["id"]: json.loads(ln) for ln in mcp_ret_proc.stdout.splitlines() if ln.strip()}
    rs_bm25 = json.loads(mcp_frames[2]["result"]["content"][0]["text"])["data"]
    rs_like = json.loads(mcp_frames[3]["result"]["content"][0]["text"])["data"]
    assert not any(r.get("paper_id") == "PAR_INV" for r in rs_bm25.get("matches", []))
    assert not any(r.get("paper_id") == "PAR_INV" for r in rs_like.get("matches", []))

    # 3. Rust + Python base-snapshot
    _, rs_snap = _run_stdio(["memory-card", "base-snapshot", "--json"])
    py_snap = get_base_table_snapshot(vault)
    assert rs_snap["rows"]["PAR_INV"]["index_status"] == "needs_repair"
    assert py_snap["rows"]["PAR_INV"]["index_status"] == "needs_repair"

    # 4. Python hybrid_search + commands/retrieve
    monkeypatch.setattr("paperforge.embedding.search._vec_search", lambda *_a, **_kw: [])
    assert hybrid_search(vault, "UniqueStaleToken7788") == []
    assert hybrid_search(vault, "UniqueStaleToken7788", paper_id="PAR_INV") == []

    py_ret_scoped = json.loads(
        subprocess.run(
            [sys.executable, "-m", "paperforge", "--vault", str(vault), "retrieve", "UniqueStaleToken7788", "--paper", "PAR_INV", "--deep", "--json"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=True,
        ).stdout
    )["data"]
    assert py_ret_scoped.get("fulltext_unavailable") is True
    assert py_ret_scoped.get("matches", []) == []

    py_ret_unscoped = json.loads(
        subprocess.run(
            [sys.executable, "-m", "paperforge", "--vault", str(vault), "retrieve", "UniqueStaleToken7788", "--deep", "--json"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=True,
        ).stdout
    )["data"]
    assert not any(c.get("paper_id") == "PAR_INV" for c in py_ret_unscoped.get("matches", []))

    # 5. Python commands/read (plain + --anchors), local_read, pdf_grounding
    py_read_plain = json.loads(
        subprocess.run(
            [sys.executable, "-m", "paperforge", "--vault", str(vault), "read", "PAR_INV", "--json"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=True,
        ).stdout
    )["data"]
    assert "UniqueStaleToken7788" not in json.dumps(py_read_plain)

    py_read_anc = json.loads(
        subprocess.run(
            [sys.executable, "-m", "paperforge", "--vault", str(vault), "read", "PAR_INV", "--anchors", "--json"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=True,
        ).stdout
    )["data"]
    assert py_read_anc.get("source") != "ocr_fulltext"
    assert "UniqueStaleToken7788" not in json.dumps(py_read_anc)

    lr = read_paper_local(vault, "PAR_INV", "UniqueStaleToken7788")
    assert lr["status"] != "matched"

    with pytest.raises(ValueError):
        ground_target_in_pdf(vault, "PAR_INV", pdf_path, quote="UniqueStaleToken7788")


def test_p0_r3_p1_r1_partial_and_object_vector_4_consumer_parity(
    tmp_path: Path, monkeypatch
) -> None:
    import struct
    from paperforge.memory.builder import build_for_keys
    from paperforge.memory.db import ensure_vec_extension, get_connection, get_memory_db_path
    from paperforge.services.index_pipeline import plan_index_run
    from paperforge.services.memory_card_service import get_base_table_snapshot
    from paperforge.worker.ocr_artifacts import compute_pdf_fingerprint

    vault = _seed_parity_vault(tmp_path, key="PAR_VEC")
    bin_path = _daemon_bin()
    ws = vault / "Resources" / "Literature" / "Ortho" / "PAR_VEC - Parity Test"
    pdf_path = ws / "PAR_VEC.pdf"
    pdf_path.write_bytes(b"%PDF-1.4\n%PAR_VEC\n")
    ocr_dir = vault / ".paperforge" / "ocr" / "PAR_VEC"
    (ocr_dir / "fulltext.md").write_text(
        "<!-- page 1 -->\n# 1. Introduction\nBaseline osteogenesis findings across patient cohort.\n\n"
        "# 2. Methods\nRandomized pulsed electromagnetic field stimulation protocol.\n",
        encoding="utf-8",
    )
    (ocr_dir / "index" / "structure-tree.json").write_text(
        json.dumps(
            {
                "paper_id": "PAR_VEC",
                "nodes": [
                    {"node_id": "n1", "title": "1. Introduction", "level": 1, "page_span": [1, 1], "own_block_ids": ["p1:1"], "subtree_block_ids": ["p1:1"], "children": []},
                    {"node_id": "n2", "title": "2. Methods", "level": 1, "page_span": [1, 1], "own_block_ids": ["p1:2"], "subtree_block_ids": ["p1:2", "p1:3"], "children": []},
                ],
            }
        ),
        encoding="utf-8",
    )
    (ocr_dir / "index" / "role-index.json").write_text(
        json.dumps(
            {
                "table_captions": [
                    {"table_id": "table_001", "page": 1, "block_id": 3, "text": "Table 1. Cohort summary metrics for parity validation."}
                ]
            }
        ),
        encoding="utf-8",
    )
    (ocr_dir / "structure" / "blocks.structured.jsonl").write_text(
        json.dumps({"block_id": 1, "page": 1, "role": "body", "section_path": "1. Introduction", "text": "Baseline osteogenesis findings across patient cohort."})
        + "\n"
        + json.dumps({"block_id": 2, "page": 1, "role": "body", "section_path": "2. Methods", "text": "Randomized pulsed electromagnetic field stimulation protocol."})
        + "\n"
        + json.dumps({"block_id": 3, "page": 1, "role": "table_caption", "section_path": "2. Methods", "text": "Table 1. Cohort summary metrics for parity validation."})
        + "\n",
        encoding="utf-8",
    )
    (ocr_dir / "structure" / "table_inventory.json").write_text(
        json.dumps({"matched_tables": [{"table_id": "table_001", "page": 1, "caption_text": "Table 1", "markdown": "| A | B |\n|---|---|\n| 1 | 2 |"}]}),
        encoding="utf-8",
    )
    (ocr_dir / "meta.json").write_text(
        json.dumps({"ocr_status": "done", "page_count": 1, "derived_stale": False, "raw_version": {"pdf_fingerprint": compute_pdf_fingerprint(pdf_path)}}),
        encoding="utf-8",
    )
    conn = get_connection(get_memory_db_path(vault), read_only=False)
    try:
        conn.execute("UPDATE papers SET pdf_path = ? WHERE zotero_key = 'PAR_VEC'", (pdf_path.as_posix(),))
        conn.commit()
    finally:
        conn.close()
    build_for_keys(vault, keys=None)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: True)

    def _four_statuses() -> tuple[str, str, str, str]:
        py_plan = plan_index_run(vault, keys=["PAR_VEC"])["papers"][0]["current_status"]
        py_base = get_base_table_snapshot(vault)["rows"]["PAR_VEC"]["index_status"]
        rs_snap = json.loads(
            subprocess.run(
                [str(bin_path), "--stdio"],
                input=json.dumps({"id": 1, "op": "cli.exec", "vault": str(vault), "argv": ["memory-card", "base-snapshot", "--json"]})
                + "\n"
                + json.dumps({"id": 2, "op": "shutdown"})
                + "\n",
                text=True,
                encoding="utf-8",
                capture_output=True,
                check=True,
            ).stdout.splitlines()[0]
        )
        rs_base = json.loads(rs_snap["stdout"])["data"]["rows"]["PAR_VEC"]["index_status"]
        rs_board = json.loads(
            subprocess.run(
                [str(bin_path), "--vault", str(vault), "paper-board", "--key", "PAR_VEC"],
                text=True,
                encoding="utf-8",
                capture_output=True,
                check=True,
            ).stdout
        )["data"]["tier1_inventory"]["index_status"]
        return py_plan, py_base, rs_base, rs_board

    conn = get_connection(get_memory_db_path(vault), read_only=False)
    try:
        ensure_vec_extension(conn)
        conn.execute("CREATE VIRTUAL TABLE IF NOT EXISTS vec_body USING vec0(embedding float[1536])")
        conn.execute("CREATE VIRTUAL TABLE IF NOT EXISTS vec_objects USING vec0(embedding float[1536])")
        body_units = conn.execute("SELECT unit_id, unit_text FROM body_units WHERE paper_id = 'PAR_VEC' AND indexable = 1").fetchall()
        obj_units = conn.execute("SELECT unit_id, caption_text FROM object_units WHERE paper_id = 'PAR_VEC' AND indexable = 1").fetchall()
        assert len(body_units) >= 2 and len(obj_units) >= 1
        blob = struct.pack("<1536f", *([0.1] * 1536))
        # Partial body vectors (1 of 2) -> all 4 consumers must report indexed_text_only
        conn.execute("INSERT INTO vec_body (rowid, embedding) VALUES (1, ?)", (blob,))
        conn.execute("INSERT INTO vec_body_meta (rowid, paper_id, chunk_index, unit_id, text) VALUES (1, 'PAR_VEC', 0, ?, ?)", (body_units[0][0], body_units[0][1]))
        conn.commit()
    finally:
        conn.close()
    assert _four_statuses() == ("indexed_text_only", "indexed_text_only", "indexed_text_only", "indexed_text_only")

    # Full body vectors (2 of 2) but missing object vectors (0 of 1) -> STILL indexed_text_only across all 4
    conn = get_connection(get_memory_db_path(vault), read_only=False)
    try:
        ensure_vec_extension(conn)
        blob = struct.pack("<1536f", *([0.1] * 1536))
        for idx, (uid, utxt) in enumerate(body_units[1:], start=2):
            conn.execute("INSERT INTO vec_body (rowid, embedding) VALUES (?, ?)", (idx, blob))
            conn.execute("INSERT INTO vec_body_meta (rowid, paper_id, chunk_index, unit_id, text) VALUES (?, 'PAR_VEC', ?, ?, ?)", (idx, idx - 1, uid, utxt))
        conn.commit()
    finally:
        conn.close()
    assert _four_statuses() == ("indexed_text_only", "indexed_text_only", "indexed_text_only", "indexed_text_only")

    # Complete object vectors too -> all 4 converge on indexed
    conn = get_connection(get_memory_db_path(vault), read_only=False)
    try:
        ensure_vec_extension(conn)
        blob = struct.pack("<1536f", *([0.1] * 1536))
        for idx, (uid, summary) in enumerate(obj_units, start=10):
            conn.execute("INSERT INTO vec_objects (rowid, embedding) VALUES (?, ?)", (idx, blob))
            conn.execute("INSERT INTO vec_objects_meta (rowid, paper_id, chunk_index, unit_id, text) VALUES (?, 'PAR_VEC', ?, ?, ?)", (idx, idx - 10, uid, summary))
        conn.commit()
    finally:
        conn.close()
    assert _four_statuses() == ("indexed", "indexed", "indexed", "indexed")


def test_p0_r4_r5_and_p1_r5_rust_python_parity(tmp_path: Path, monkeypatch) -> None:
    import hashlib
    import os
    import struct
    from paperforge.commands.read import _collect_anchored_content, _read_full_or_pages
    from paperforge.embedding.search import hybrid_search
    from paperforge.memory.builder import build_for_keys
    from paperforge.memory.db import ensure_vec_extension, get_connection, get_memory_db_path
    from paperforge.services.index_pipeline import (
        inspect_ocr_asset_facts,
        is_paper_ocr_invalidated,
        plan_index_run,
    )
    from paperforge.services.local_read import read_paper_local
    from paperforge.services.memory_card_service import get_base_table_snapshot
    from paperforge.services.pdf_grounding import ground_target_in_pdf
    from paperforge.worker.ocr_artifacts import compute_pdf_fingerprint

    vault = _seed_parity_vault(tmp_path, key="PAR_R3")
    bin_path = _daemon_bin()
    ws = vault / "Resources" / "Literature" / "Ortho" / "PAR_R3 - Parity Test"
    pdf_path = ws / "PAR_R3.pdf"

    import fitz

    doc = fitz.open()
    p1 = doc.new_page()
    p1.insert_text((72, 72), "Current PDF Page 1 without stale tokens.")
    doc.save(str(pdf_path))
    doc.close()

    ocr_dir = vault / ".paperforge" / "ocr" / "PAR_R3"
    (ocr_dir / "fulltext.md").write_text(
        "<!-- page 1 -->\n# Abstract\nUniqueMissingToken9911 and ROI 特征 in fulltext.\n",
        encoding="utf-8",
    )
    (ocr_dir / "index" / "structure-tree.json").write_text(
        json.dumps(
            {
                "paper_id": "PAR_R3",
                "nodes": [
                    {
                        "node_id": "n1",
                        "title": "Abstract",
                        "level": 1,
                        "page_span": [1, 1],
                        "own_block_ids": ["p1:1"],
                        "subtree_block_ids": ["p1:1"],
                        "children": [],
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    (ocr_dir / "index" / "role-index.json").write_text(json.dumps({}), encoding="utf-8")
    blocks_payload = (
        json.dumps(
            {
                "block_id": 1,
                "page": 1,
                "role": "body",
                "section_path": "Abstract",
                "text": "UniqueMissingToken9911 and ROI 特征 in fulltext.",
                "bbox": [70, 70, 500, 120],
            },
            ensure_ascii=False,
        )
        + "\n"
    )
    blocks_path = ocr_dir / "structure" / "blocks.structured.jsonl"
    blocks_path.write_text(blocks_payload, encoding="utf-8")
    (ocr_dir / "canonical").mkdir(parents=True, exist_ok=True)
    (ocr_dir / "canonical" / "blocks.raw.jsonl").write_text(blocks_payload, encoding="utf-8")
    raw_blocks_hash = "sha256:" + hashlib.sha256(blocks_payload.encode("utf-8")).hexdigest()
    tree_path = ocr_dir / "index" / "structure-tree.json"
    tree_payload = tree_path.read_text(encoding="utf-8")
    (ocr_dir / "structure" / "table_inventory.json").write_text(
        json.dumps(
            {
                "matched_tables": [
                    {
                        "table_id": "table_001",
                        "page": 1,
                        "caption_text": "Table 1 UniqueMissingToken9911",
                        "markdown": "| Metric | Value |\n|---|---|\n| AUC | 0.91 |",
                    }
                ]
            }
        ),
        encoding="utf-8",
    )
    (ocr_dir / "meta.json").write_text(
        json.dumps(
            {
                "zotero_key": "PAR_R3",
                "ocr_status": "done",
                "page_count": 1,
                "derived_stale": False,
                "raw_version": {
                    "pdf_fingerprint": compute_pdf_fingerprint(pdf_path),
                    "raw_blocks_hash": raw_blocks_hash,
                    "result_json_hash": "sha256:raw_different_namespace",
                },
            }
        ),
        encoding="utf-8",
    )
    from paperforge.worker.ocr_hash import publish_ocr_result_hash

    publish_ocr_result_hash(ocr_dir)

    conn = get_connection(get_memory_db_path(vault), read_only=False)
    try:
        conn.execute("UPDATE papers SET pdf_path = ? WHERE zotero_key = 'PAR_R3'", (pdf_path.as_posix(),))
        conn.commit()
    finally:
        conn.close()
    build_for_keys(vault, keys=None)
    conn = get_connection(get_memory_db_path(vault), read_only=False)
    try:
        ensure_vec_extension(conn)
        conn.execute("CREATE VIRTUAL TABLE IF NOT EXISTS vec_body USING vec0(embedding float[1536])")
        conn.execute("CREATE VIRTUAL TABLE IF NOT EXISTS vec_objects USING vec0(embedding float[1536])")
        b_rows = conn.execute("SELECT unit_id, unit_text FROM body_units WHERE paper_id = 'PAR_R3' AND indexable = 1").fetchall()
        o_rows = conn.execute("SELECT unit_id, caption_text FROM object_units WHERE paper_id = 'PAR_R3' AND indexable = 1").fetchall()
        blob = struct.pack("<1536f", *([0.1] * 1536))
        for idx, (uid, utxt) in enumerate(b_rows, start=1):
            conn.execute("INSERT INTO vec_body (rowid, embedding) VALUES (?, ?)", (idx, blob))
            conn.execute("INSERT INTO vec_body_meta (rowid, paper_id, chunk_index, unit_id, text) VALUES (?, 'PAR_R3', ?, ?, ?)", (idx, idx - 1, uid, utxt))
        for idx, (uid, cap) in enumerate(o_rows, start=10):
            conn.execute("INSERT INTO vec_objects (rowid, embedding) VALUES (?, ?)", (idx, blob))
            conn.execute("INSERT INTO vec_objects_meta (rowid, paper_id, chunk_index, unit_id, text) VALUES (?, 'PAR_R3', ?, ?, ?)", (idx, idx - 10, uid, cap))
        conn.execute("DELETE FROM lineage WHERE paper_id = 'PAR_R3'")
        conn.execute("DELETE FROM meta WHERE key = 'manifest:PAR_R3'")
        conn.commit()
    finally:
        conn.close()

    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: True)
    env = dict(os.environ)
    env["PAPERFORGE_RUST_E2E_FORCE"] = "1"
    env["PAPERFORGE_PYTHON_EXE"] = sys.executable
    env["OPENAI_API_KEY"] = ""
    env["PAPERFORGE_EMBEDDING_API_KEY"] = ""
    env["PAPERFORGE_EMBEDDING_BASE_URL"] = "http://127.0.0.1:1/v1"

    def _stdio(argv: list[str]) -> dict:
        out = subprocess.run(
            [str(bin_path), "--stdio"],
            input=json.dumps({"id": 1, "op": "cli.exec", "vault": str(vault), "argv": argv})
            + "\n"
            + json.dumps({"id": 2, "op": "shutdown"})
            + "\n",
            text=True,
            encoding="utf-8",
            capture_output=True,
            env=env,
            check=True,
        )
        return json.loads(json.loads(out.stdout.splitlines()[0])["stdout"])["data"]

    # P1-R5: Legacy unverified vectors (compatible, missing lineage & manifest) across Rust & Python
    # Also verifies production hash contract: different raw_version.result_json_hash + matching index/result-hash.txt
    py_plan = plan_index_run(vault, keys=["PAR_R3"])["papers"][0]
    py_snap = get_base_table_snapshot(vault)["rows"]["PAR_R3"]
    rs_snap = _stdio(["memory-card", "base-snapshot", "--json"])["rows"]["PAR_R3"]
    rs_board = _stdio(["paper-board", "--key", "PAR_R3", "--json"])["tier1_inventory"]
    for src in (py_plan, py_snap, rs_snap, rs_board):
        assert src["lineage_state"] == "unverified"
        assert src["semantic_ready"] is True
        assert src["semantic_verified"] is False
        assert src["semantic_compatibility_mode"] == "legacy_unverified"
    assert rs_board["body_units_count"] > 0
    assert rs_board["index_status"] == "indexed"

    # Re-materialize retrieval manifest for P0-R5 (#159 §6 reader_gate requires current retrieval manifest)
    build_for_keys(vault, keys=["PAR_R3"])

    def _call_mcp_retrieve() -> tuple[list[dict], list[dict]]:
        mcp_reqs = "\n".join(
            [
                json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2024-11-05", "capabilities": {}, "clientInfo": {"name": "r3", "version": "1.0"}}}),
                json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "paperforge_retrieve", "arguments": {"query": "UniqueMissingToken9911", "deep": True}}}),
                json.dumps({"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "paperforge_retrieve", "arguments": {"query": "ROI 特征", "deep": True}}}),
            ]
        ) + "\n"
        mcp_proc = subprocess.run(
            [str(bin_path), "--mcp", "--vault", str(vault)],
            input=mcp_reqs,
            text=True,
            encoding="utf-8",
            capture_output=True,
            env=env,
            check=True,
        )
        frames = {json.loads(ln)["id"]: json.loads(ln) for ln in mcp_proc.stdout.splitlines() if ln.strip()}
        d2 = json.loads(frames[2]["result"]["content"][0]["text"])["data"]
        d3 = json.loads(frames[3]["result"]["content"][0]["text"])["data"]
        return list(d2.get("matches", [])), list(d3.get("matches", []))

    # Pre-deletion positive control: Rust paperforge_retrieve returns PAR_R3 before deleting structural files
    pre_m2, pre_m3 = _call_mcp_retrieve()
    assert any(c.get("paper_id") == "PAR_R3" for c in pre_m2)
    assert any(c.get("paper_id") == "PAR_R3" for c in pre_m3)

    # P0-R5: Deleting blocks.structured.jsonl (and separately structure-tree.json) invalidates ALL consumers
    def _assert_all_consumers_invalidated(expected_state: str) -> None:
        assert is_paper_ocr_invalidated(vault, "PAR_R3") == (True, expected_state)
        monkeypatch.setattr("paperforge.embedding.search._vec_search", lambda *_a, **_kw: [])
        assert hybrid_search(vault, "UniqueMissingToken9911") == []

        py_ret = json.loads(
            subprocess.run(
                [sys.executable, "-m", "paperforge", "--vault", str(vault), "retrieve", "UniqueMissingToken9911", "--paper", "PAR_R3", "--deep", "--json"],
                capture_output=True,
                text=True,
                encoding="utf-8",
                check=True,
            ).stdout
        )["data"]
        assert py_ret.get("fulltext_unavailable") is True

        full_res, full_err = _read_full_or_pages(vault, "PAR_R3", pages_spec="", source="fulltext")
        assert full_res is None and full_err is not None
        anc_text, _, anc_mode, _ = _collect_anchored_content(vault, "PAR_R3", pdf_path, target_pages=[1], section="")
        assert anc_mode != "ocr_structured"
        assert "UniqueMissingToken9911" not in anc_text
        assert read_paper_local(vault, "PAR_R3", "UniqueMissingToken9911")["status"] != "matched"
        with pytest.raises(ValueError):
            ground_target_in_pdf(vault, "PAR_R3", pdf_path, quote="UniqueMissingToken9911")

        board = _stdio(["paper-board", "--key", "PAR_R3", "--json"])["tier1_inventory"]
        pull_obj = _stdio(["pull", "--key", "PAR_R3", "--kind", "objects", "--json"])
        snap_row = _stdio(["memory-card", "base-snapshot", "--json"])["rows"]["PAR_R3"]
        assert board["ocr_asset_state"] == expected_state
        assert board["structure_valid"] is False
        assert board["objects"] == []
        assert pull_obj["structure_valid"] is False
        assert pull_obj["items"] == []
        assert snap_row["ocr_asset_state"] == expected_state
        assert snap_row["index_status"] != "indexed"

        post_m2, post_m3 = _call_mcp_retrieve()
        assert not any(c.get("paper_id") == "PAR_R3" for c in post_m2)
        assert not any(c.get("paper_id") == "PAR_R3" for c in post_m3)

    blocks_path.unlink()
    _assert_all_consumers_invalidated("missing")
    blocks_path.write_text(blocks_payload, encoding="utf-8")

    tree_path.unlink()
    _assert_all_consumers_invalidated("missing")

    # P0-R4 Rust parity: Replaced PDF + corrupt blocks / missing structure -> BOTH Rust & Python report pdf_replaced
    pdf_path.write_bytes(b"%PDF-1.4\n%REPLACED_PAR_R3\n")
    blocks_path.write_text("{CORRUPT BLOCKS\n", encoding="utf-8")
    tree_path.write_text(tree_payload, encoding="utf-8")
    assert inspect_ocr_asset_facts(vault / ".paperforge" / "ocr", "PAR_R3", pdf_path=pdf_path)["state"] == "pdf_replaced"
    assert _stdio(["paper-board", "--key", "PAR_R3", "--json"])["tier1_inventory"]["ocr_asset_state"] == "pdf_replaced"
    assert _stdio(["memory-card", "base-snapshot", "--json"])["rows"]["PAR_R3"]["ocr_asset_state"] == "pdf_replaced"
    assert get_base_table_snapshot(vault)["rows"]["PAR_R3"]["ocr_asset_state"] == "pdf_replaced"


def test_rc1_persistent_stat_cache_and_nonblocking_base_snapshot(tmp_path: Path) -> None:
    import os
    import time
    from paperforge.memory.db import get_connection, get_memory_db_path
    from paperforge.worker.ocr_artifacts import compute_pdf_fingerprint

    cache_dir = tmp_path / "isolated_cache"
    vault = _seed_parity_vault(tmp_path, key="RC1_KEY")
    bin_path = _daemon_bin()
    ws = vault / "Resources" / "Literature" / "Ortho" / "RC1_KEY - Parity Test"
    pdf_path = ws / "RC1_KEY.pdf"
    pdf_path.write_bytes(b"%PDF-1.4\n%RC1_ORIGINAL_CONTENT\n")
    # Age mtime past the 2s racy-git guard so the persistent stat_cache records & reuses the fingerprint
    old_ns = time.time_ns() - 10_000_000_000
    os.utime(pdf_path, ns=(old_ns, old_ns))
    orig_fp = compute_pdf_fingerprint(pdf_path)

    ocr_dir = vault / ".paperforge" / "ocr" / "RC1_KEY"
    (ocr_dir / "meta.json").write_text(
        json.dumps({"ocr_status": "done", "page_count": 1, "raw_version": {"pdf_fingerprint": orig_fp}}),
        encoding="utf-8",
    )
    conn = get_connection(get_memory_db_path(vault), read_only=False)
    try:
        conn.execute("UPDATE papers SET pdf_path = ? WHERE zotero_key = 'RC1_KEY'", (f"[[{pdf_path.relative_to(vault).as_posix()}]]",))
        conn.commit()
    finally:
        conn.close()

    env = dict(os.environ)
    env["PAPERFORGE_RUST_E2E_FORCE"] = "1"
    env["PAPERFORGE_PYTHON_EXE"] = sys.executable
    env["OPENAI_API_KEY"] = ""
    env["PAPERFORGE_EMBEDDING_API_KEY"] = ""
    env["PAPERFORGE_EMBEDDING_BASE_URL"] = "http://127.0.0.1:1/v1"
    env["PAPERFORGE_CACHE_DIR"] = str(cache_dir)

    def _fresh_daemon_base_snapshot() -> dict:
        out = subprocess.run(
            [str(bin_path), "--stdio"],
            input=json.dumps({"id": 1, "op": "cli.exec", "vault": str(vault), "argv": ["memory-card", "base-snapshot", "--json"]})
            + "\n"
            + json.dumps({"id": 2, "op": "shutdown"})
            + "\n",
            text=True,
            encoding="utf-8",
            capture_output=True,
            env=env,
            check=True,
        )
        return json.loads(json.loads(out.stdout.splitlines()[0])["stdout"])["data"]

    # 1. First daemon cold start hashes inline (within budget) and persists to stat_cache_v1.sqlite3
    d1 = _fresh_daemon_base_snapshot()
    assert (cache_dir / "stat_cache_v1.sqlite3").is_file()
    assert d1["pdf_verification"]["verified_count"] == 1
    assert d1["pdf_verification"]["pending_count"] == 0
    assert d1["rows"]["RC1_KEY"]["pdf_verification_mode"] == "verified_content"
    assert d1["rows"]["RC1_KEY"]["ocr_asset_state"] == "fresh"

    # 2. Brand-new daemon process reuses stat_cache_v1.sqlite3 with 0 PDF bytes hashed
    d2 = _fresh_daemon_base_snapshot()
    assert d2["pdf_verification"]["cached_count"] == 1
    assert d2["pdf_verification"]["verified_count"] == 0
    assert d2["pdf_verification"]["status"] == "complete"
    assert d2["rows"]["RC1_KEY"]["pdf_verification_mode"] == "cached_stat"
    assert d2["rows"]["RC1_KEY"]["ocr_asset_state"] == "fresh"

    # 3. Replacing PDF bytes updates stat signature -> cache invalidates -> immediately detects pdf_replaced
    pdf_path.write_bytes(b"%PDF-1.4\n%RC1_REPLACED_DIFFERENT_PDF_CONTENT\n")
    d3 = _fresh_daemon_base_snapshot()
    assert d3["rows"]["RC1_KEY"]["pdf_verification_mode"] == "verified_content"
    assert d3["rows"]["RC1_KEY"]["ocr_asset_state"] == "pdf_replaced"
    assert d3["rows"]["RC1_KEY"]["index_status"] == "needs_repair"


def test_base_snapshot_reports_recorded_but_absent_pdf_as_no_pdf(tmp_path: Path) -> None:
    """PDF flag + recorded locator + no file on disk + no OCR => no_pdf in BOTH Rust and Python."""
    import os

    from paperforge.memory.db import get_connection, get_memory_db_path
    from paperforge.services.memory_card_service import get_base_table_snapshot

    vault = _seed_parity_vault(tmp_path, key="PDFGONE")
    bin_path = _daemon_bin()
    ws = vault / "Resources" / "Literature" / "Ortho" / "PDFGONE - Parity Test"
    (ws / "PDFGONE.pdf").unlink(missing_ok=True)
    ocr_dir = vault / ".paperforge" / "ocr" / "PDFGONE"
    import shutil

    shutil.rmtree(ocr_dir, ignore_errors=True)
    conn = get_connection(get_memory_db_path(vault), read_only=False)
    try:
        conn.execute(
            "UPDATE papers SET has_pdf = 1, ocr_status = 'pending', pdf_path = ? WHERE zotero_key = 'PDFGONE'",
            ("[[System/Zotero/storage/GONE0001/missing.pdf]]",),
        )
        conn.execute("DELETE FROM body_units WHERE paper_id = 'PDFGONE'")
        conn.commit()
    finally:
        conn.close()

    out = subprocess.run(
        [str(bin_path), "--stdio"],
        input=json.dumps({"id": 1, "op": "cli.exec", "vault": str(vault), "argv": ["memory-card", "base-snapshot", "--json"]})
        + "\n"
        + json.dumps({"id": 2, "op": "shutdown"})
        + "\n",
        text=True,
        encoding="utf-8",
        capture_output=True,
        env={**os.environ, "PAPERFORGE_RUST_E2E_FORCE": "1"},
        check=True,
    )
    rust_row = json.loads(json.loads(out.stdout.splitlines()[0])["stdout"])["data"]["rows"]["PDFGONE"]
    py_row = get_base_table_snapshot(vault)["rows"]["PDFGONE"]
    for row in (rust_row, py_row):
        assert row["has_pdf"] is True
        assert row["pdf_file_missing"] is True
        assert row["index_status"] == "no_pdf"
    board = subprocess.run(
        [str(bin_path), "--vault", str(vault), "paper-board", "--key", "PDFGONE"],
        text=True,
        encoding="utf-8",
        capture_output=True,
        check=True,
    )
    inventory = json.loads(board.stdout)["data"]["tier1_inventory"]
    assert inventory["index_status"] == rust_row["index_status"]
