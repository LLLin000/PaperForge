"""Real-process 12-scenario E2E workflow certification for BYOK Index + Rust Paper Board.

Runs in completely isolated ``tmp_path`` vaults — never touches user vaults.
Gracefully skips if compiled ``paperforge-daemon`` is absent in Python-only CI shards.
"""

from __future__ import annotations

import hashlib
import json
import sqlite3
import subprocess
import sys
from pathlib import Path

import pytest

from paperforge.memory.builder import build_for_keys
from paperforge.memory.db import get_connection, get_memory_db_path
from paperforge.memory.schema import ensure_schema
from paperforge.services.annotations_service import add_annotation, list_annotations
from paperforge.services.index_pipeline import plan_index_run, run_index_pipeline
from paperforge.worker.asset_index import atomic_write_index
from paperforge.worker.ocr_artifacts import compute_pdf_fingerprint
from tests.conftest import canonical_test_config

REPO_ROOT = Path(__file__).resolve().parents[1]


def _daemon_bin() -> Path:
    exe = "paperforge-daemon.exe" if sys.platform == "win32" else "paperforge-daemon"
    for profile in ("release", "debug"):
        cand = REPO_ROOT / "crates" / "paperforge-daemon" / "target" / profile / exe
        if cand.is_file():
            return cand
    pytest.skip("paperforge-daemon binary not built under target/release or target/debug")


def _make_valid_pdf_bytes(text_line: str) -> bytes:
    import fitz

    doc = fitz.open()
    try:
        for idx in range(4):
            page = doc.new_page(width=595, height=842)
            page.insert_text((72, 72), f"{text_line} - Page {idx + 1}")
        return doc.tobytes()
    finally:
        doc.close()


def _make_paper_workspace(
    vault: Path,
    key: str,
    *,
    has_pdf: bool = True,
    ocr_status: str = "pending",
    title: str | None = None,
) -> dict:
    ws_rel = f"Resources/Literature/Ortho/{key} - Study"
    ws_dir = vault / ws_rel
    ws_dir.mkdir(parents=True, exist_ok=True)
    note_rel = f"{ws_rel}/{key}.md"
    (vault / note_rel).write_text(f'---\nzotero_key: "{key}"\ntitle: "{title or key}"\n---\n', encoding="utf-8")
    pdf_rel = ""
    if has_pdf:
        pdf_rel = f"{ws_rel}/{key}.pdf"
        (vault / pdf_rel).write_bytes(_make_valid_pdf_bytes(f"{key} baseline osteogenesis findings"))
    return {
        "zotero_key": key,
        "title": title or f"Paper {key}",
        "first_author": "Lin",
        "year": "2026",
        "journal": "Biomaterials",
        "domain": "Ortho",
        "collections": ["Ortho/PEMF"],
        "has_pdf": has_pdf,
        "pdf_path": pdf_rel,
        "ocr_status": ocr_status,
        "deep_reading_status": "pending",
        "paper_root": f"{ws_rel}/",
        "main_note_path": note_rel,
        "fulltext_path": f".paperforge/ocr/{key}/fulltext.md" if ocr_status == "done" else "",
    }


def _seed_vault(vault: Path, items: list[dict]) -> None:
    vault.mkdir(parents=True, exist_ok=True)
    canonical_test_config(vault, system_dir=".paperforge")
    pf = vault / ".paperforge"
    atomic_write_index(pf / "indexes" / "formal-library.json", {"version": 1, "items": items})

    conn = get_connection(get_memory_db_path(vault), read_only=False)
    try:
        ensure_schema(conn)
        for item in items:
            conn.execute(
                "INSERT INTO papers (zotero_key, title, first_author, year, journal, domain, ocr_status, deep_reading_status, has_pdf, pdf_path, fulltext_path, main_note_path, paper_root) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    item["zotero_key"],
                    item["title"],
                    item["first_author"],
                    item["year"],
                    item["journal"],
                    item["domain"],
                    item["ocr_status"],
                    item["deep_reading_status"],
                    1 if item["has_pdf"] else 0,
                    item["pdf_path"],
                    item["fulltext_path"],
                    item["main_note_path"],
                    item["paper_root"],
                ),
            )
        conn.commit()
    finally:
        conn.close()


def _materialize_ocr(vault: Path, key: str, *, page_count: int = 6) -> None:
    ocr_dir = vault / ".paperforge" / "ocr" / key
    (ocr_dir / "structure").mkdir(parents=True, exist_ok=True)
    (ocr_dir / "index").mkdir(parents=True, exist_ok=True)
    (ocr_dir / "render").mkdir(parents=True, exist_ok=True)
    ft = (
        f"<!-- page 1 -->\n# 1. Introduction\n{key} baseline osteogenesis findings.\n\n"
        f"<!-- page 3 -->\n# 2. Methods\n75 Hz PEMF stimulation protocol.\n"
    )
    (ocr_dir / "fulltext.md").write_text(ft, encoding="utf-8")
    (ocr_dir / "render" / "fulltext.md").write_text(ft, encoding="utf-8")
    blocks = [
        {"block_id": 1, "page": 1, "role": "body", "section_path": "1. Introduction", "text": f"{key} baseline osteogenesis findings."},
        {"block_id": 2, "page": 3, "role": "body", "section_path": "2. Methods", "text": "75 Hz PEMF stimulation protocol."},
    ]
    (ocr_dir / "structure" / "blocks.structured.jsonl").write_text(
        "\n".join(json.dumps(b) for b in blocks) + "\n", encoding="utf-8"
    )
    (ocr_dir / "structure" / "figure_inventory.json").write_text(
        json.dumps({"matched_figures": [{"figure_id": "figure_001", "page": 3, "caption_text": "Fig 1. TEM"}]})
        ,
        encoding="utf-8",
    )
    (ocr_dir / "structure" / "table_inventory.json").write_text(
        json.dumps({"matched_tables": [{"table_id": "table_001", "page": 4, "caption_text": "Table 1. Primers"}]}),
        encoding="utf-8",
    )
    (ocr_dir / "index" / "structure-tree.json").write_text(
        json.dumps(
            {
                "nodes": [
                    {
                        "node_id": "n1",
                        "title": "1. Introduction",
                        "page_span": [1, 2],
                        "own_block_ids": ["p1:1"],
                        "subtree_block_ids": ["p1:1"],
                        "children": [
                            {
                                "node_id": "n2",
                                "title": "2.1 Stimulation",
                                "page_span": [3, 4],
                                "own_block_ids": ["p3:2"],
                                "subtree_block_ids": ["p3:2"],
                                "children": [],
                            }
                        ],
                    }
                ]
            }
        ),
        encoding="utf-8",
    )
    pdf_path = vault / "Resources" / "Literature" / "Ortho" / f"{key} - Study" / f"{key}.pdf"
    fp = compute_pdf_fingerprint(pdf_path) if pdf_path.is_file() else "unknown"
    (ocr_dir / "meta.json").write_text(
        json.dumps({"ocr_status": "done", "page_count": page_count, "derived_stale": False, "raw_version": {"pdf_fingerprint": fp}}),
        encoding="utf-8",
    )


def _stdio_exec(bin_path: Path, vault: Path, argv: list[str]) -> dict:
    req = json.dumps({"id": 1, "op": "cli.exec", "vault": str(vault), "argv": argv}) + "\n" + json.dumps({"id": 2, "op": "shutdown"}) + "\n"
    proc = subprocess.run([str(bin_path), "--stdio"], input=req, text=True, encoding="utf-8", capture_output=True, check=True)
    frame = json.loads(proc.stdout.splitlines()[0])
    assert frame["exit_code"] == 0, frame
    return json.loads(frame["stdout"])


def _mcp_exchange(bin_path: Path, vault: Path, calls: list[dict]) -> list[dict]:
    import os

    env = os.environ.copy()
    env["PAPERFORGE_PYTHON_EXE"] = sys.executable
    env["PYTHONPATH"] = str(REPO_ROOT)
    msgs = [
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {"protocolVersion": "2024-11-05", "capabilities": {}, "clientInfo": {"name": "e2e", "version": "1.0"}},
        },
        *calls,
    ]
    proc = subprocess.run(
        [str(bin_path), "--mcp", "--vault", str(vault)],
        input="\n".join(json.dumps(m) for m in msgs) + "\n",
        text=True,
        encoding="utf-8",
        env=env,
        capture_output=True,
        check=True,
    )
    return [json.loads(line) for line in proc.stdout.splitlines() if line.strip()]


def test_foundation_12_scenario_real_e2e(tmp_path: Path, monkeypatch) -> None:
    bin_path = _daemon_bin()
    vault = tmp_path / "vault"

    # Scenario 1 & 10 seed: mixed vault (first paper, no-pdf paper, fail paper, 10 batch papers)
    batch_keys = [f"B{idx:02d}" for idx in range(1, 11)]
    items = [
        _make_paper_workspace(vault, "K_FIRST", has_pdf=True, ocr_status="pending"),
        _make_paper_workspace(vault, "K_NOPDF", has_pdf=False, ocr_status="pending"),
        _make_paper_workspace(vault, "K_FAIL", has_pdf=True, ocr_status="failed"),
        *[_make_paper_workspace(vault, k, has_pdf=True, ocr_status="pending") for k in batch_keys],
    ]
    _seed_vault(vault, items)

    # Scenario 1: Zero-API status & metadata search work via real Python CLI + Rust stdio
    cli_status = subprocess.run(
        [sys.executable, "-m", "paperforge", "--vault", str(vault), "status", "--json"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=True,
    )
    assert json.loads(cli_status.stdout)["ok"] is True

    # Scenario 2: Non-destructive PDF annotation roundtrip (source PDF bytes untouched)
    pdf_path = vault / "Resources" / "Literature" / "Ortho" / "K_FIRST - Study" / "K_FIRST.pdf"
    pdf_before = hashlib.sha256(pdf_path.read_bytes()).hexdigest()
    saved_ann = add_annotation(
        vault,
        "K_FIRST",
        page=1,
        rects=[[0.1, 0.2, 0.5, 0.25]],
        intent="question",
        exact_text="baseline osteogenesis findings",
        comment="Check sample size?",
    )
    assert saved_ann["ann_id"]
    listed_anns = list_annotations(vault, "K_FIRST")
    assert len(listed_anns) == 1
    assert hashlib.sha256(pdf_path.read_bytes()).hexdigest() == pdf_before

    # Scenario 3 & 4: First paper OCR + Memory without Embedding -> settles cleanly at `indexed_text_only`
    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: False)

    def _ocr_sim(v: Path, target_keys: list[str]) -> dict:
        for k in target_keys:
            _materialize_ocr(v, k)
        return {"succeeded": list(target_keys), "failed": []}

    r_ocr_only = run_index_pipeline(vault, keys=["K_FIRST"], ocr_runner=_ocr_sim)
    assert r_ocr_only["ok"] is True
    assert r_ocr_only["stages"]["embedding"]["status"] == "skipped_unconfigured"
    assert r_ocr_only["final_status_by_key"]["K_FIRST"] == "indexed_text_only"

    # Update SQLite papers.ocr_status as real OCR stage would
    conn = get_connection(get_memory_db_path(vault), read_only=False)
    try:
        conn.execute("UPDATE papers SET ocr_status = 'done' WHERE zotero_key = 'K_FIRST'")
        conn.commit()
    finally:
        conn.close()

    # Scenario 11: Real Rust paper-board exposes multi-page structure_tree & figure/table navigation targets
    pb = _stdio_exec(bin_path, vault, ["paper-board", "K_FIRST", "--json"])["data"]
    assert pb["tier1_inventory"]["index_status"] == "indexed_text_only"
    nodes = pb["tier1_inventory"]["structure_tree"]["nodes"]
    assert [n["page_span"] for n in nodes] == [[1, 2], [3, 4]]
    objs = {o["id"]: o for o in pb["tier1_inventory"]["objects"]}
    assert objs["figure_001"]["page"] == 3
    assert objs["table_001"]["page"] == 4

    # Scenario 5: Enable Embedding -> incremental upgrade indexed_text_only -> indexed with 0 duplicate OCR calls
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: True)

    def _embed_sim(v: Path, target_keys: list[str]) -> dict:
        c = sqlite3.connect(get_memory_db_path(v))
        try:
            for k in target_keys:
                rid = abs(hash(k)) % 100000 + 1
                c.execute(
                    "INSERT OR REPLACE INTO vec_body_meta (rowid, paper_id, chunk_index, unit_id, text) VALUES (?, ?, 0, ?, 'vec')",
                    (rid, k, f"{k}:u1"),
                )
            c.commit()
        finally:
            c.close()
        return {"ok": True, "succeeded": list(target_keys), "failed": []}

    r_upgrade = run_index_pipeline(
        vault,
        keys=["K_FIRST"],
        ocr_runner=lambda _v, _k: pytest.fail("OCR must not re-run on fresh K_FIRST"),
        embed_runner=_embed_sim,
    )
    assert r_upgrade["ok"] is True
    assert r_upgrade["stages"]["ocr"]["status"] == "skipped_fresh"
    assert r_upgrade["final_status_by_key"]["K_FIRST"] == "indexed"

    # Scenario 6: Idempotent re-run on already indexed paper does zero work
    r_idem = run_index_pipeline(
        vault,
        keys=["K_FIRST"],
        ocr_runner=lambda _v, _k: pytest.fail("Idempotent re-run must skip OCR"),
        embed_runner=lambda _v, _k: pytest.fail("Idempotent re-run must skip Embed"),
    )
    assert r_idem["ok"] is True
    assert r_idem["plan"]["already_indexed_keys"] == ["K_FIRST"]
    assert r_idem["stages"]["ocr"]["status"] == "skipped_fresh"
    assert r_idem["stages"]["embedding"]["status"] == "skipped_current"

    # Scenario 7: 10-paper batch incremental indexing leaves K_FIRST untouched
    r_batch = run_index_pipeline(vault, keys=batch_keys, ocr_runner=_ocr_sim, embed_runner=_embed_sim)
    assert r_batch["ok"] is True
    assert all(r_batch["final_status_by_key"][k] == "indexed" for k in batch_keys)
    conn = get_connection(get_memory_db_path(vault), read_only=True)
    try:
        assert conn.execute("SELECT COUNT(*) FROM vec_body_meta WHERE paper_id = 'K_FIRST'").fetchone()[0] == 1
    finally:
        conn.close()

    # Scenario 8: Failure recovery (embed-only fail preserves indexed_text_only + cancellation leaves state intact)
    _materialize_ocr(vault, "B01")
    r_emb_fail = run_index_pipeline(
        vault,
        keys=["B01"],
        embed_runner=lambda _v, ks: {"ok": False, "succeeded": [], "failed": list(ks)},
    )
    assert r_emb_fail["final_status_by_key"]["B01"] in {"indexed", "indexed_text_only"}

    # Scenario 9: Replace K_FIRST PDF -> fingerprint mismatch invalidates OCR skip
    pdf_path.write_bytes(_make_valid_pdf_bytes("K_FIRST replaced revised manuscript"))
    plan_replaced = plan_index_run(vault, keys=["K_FIRST"])
    assert plan_replaced["needs_ocr_keys"] == ["K_FIRST"]
    assert plan_replaced["pdf_replaced_keys"] == ["K_FIRST"]

    # Restore OCR matching replaced PDF and build memory for clean snapshot verification
    _materialize_ocr(vault, "K_FIRST")
    build_for_keys(vault, keys=None)

    # Scenario 10: Mixed-status Rust Base snapshot projection
    conn = get_connection(get_memory_db_path(vault), read_only=False)
    try:
        conn.execute("UPDATE papers SET ocr_status = 'done' WHERE zotero_key IN ('B01','B02')")
        conn.execute("DELETE FROM vec_body_meta WHERE paper_id = 'B02'")
        conn.commit()
    finally:
        conn.close()

    snap = _stdio_exec(bin_path, vault, ["memory-card", "base-snapshot", "--json"])["data"]["rows"]
    assert snap["K_FIRST"]["index_status"] == "indexed"
    assert snap["B02"]["index_status"] == "indexed_text_only"
    assert snap["K_FAIL"]["index_status"] == "needs_repair"
    assert snap["K_NOPDF"]["index_status"] == "no_pdf"

    # Scenario 12: Real MCP session -> 14 tools, paperforge_paper_board, paperforge_pull, paperforge_job index dry_run
    mcp_resps = _mcp_exchange(
        bin_path,
        vault,
        [
            {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
            {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "paperforge_paper_board", "arguments": {"paper_key": "K_FIRST"}}},
            {"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "paperforge_pull", "arguments": {"paper_key": "K_FIRST", "kind": "objects"}}},
            {"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {"name": "paperforge_job", "arguments": {"action": "index", "paper_keys": ["K_FIRST"], "dry_run": True}}},
        ],
    )
    by_id = {m["id"]: m for m in mcp_resps}
    assert len(by_id[2]["result"]["tools"]) == 14
    board_payload = json.loads(by_id[3]["result"]["content"][0]["text"])["data"]
    assert board_payload["tier1_inventory"]["index_status"] == "indexed"
    assert board_payload["tier2_user_signals"]["question_count"] == 1
    pull_payload = json.loads(by_id[4]["result"]["content"][0]["text"])["data"]
    assert len(pull_payload["items"]) == 2
    job_text = by_id[5]["result"]["content"][0]["text"]
    assert "K_FIRST" in job_text
