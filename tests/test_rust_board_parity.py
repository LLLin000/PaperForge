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
    for profile in ("release", "debug"):
        cand = REPO_ROOT / "crates" / "paperforge-daemon" / "target" / profile / exe
        if cand.is_file():
            return cand
    pytest.skip("paperforge-daemon binary not built under target/release or target/debug")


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
    assert len(tools) == 14
    by_name = {t["name"]: t for t in tools}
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
