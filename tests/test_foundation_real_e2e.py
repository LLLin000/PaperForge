"""Hybrid Integration & Real-Process Daemon E2E Certification for Index + Rust Paper Board.

Runs in completely isolated ``tmp_path`` vaults — never touches user vaults.
Uses real PDF files, SQLite + ``sqlite-vec`` virtual vector tables, OS ``FileLock``
subprocesses, and compiled ``paperforge-daemon`` (``--stdio`` and ``--mcp``), while
isolating remote OCR/Embedding HTTP calls via deterministic runners.

When ``PAPERFORGE_REQUIRE_DAEMON_E2E=1`` is set, missing ``paperforge-daemon`` fails
loudly via ``pytest.fail`` instead of skipping.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import struct
import subprocess
import sys
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from paperforge.memory.builder import build_for_keys
from paperforge.memory.db import ensure_vec_extension, get_connection, get_memory_db_path
from paperforge.memory.schema import ensure_schema
from paperforge.services.annotations_service import add_annotation, list_annotations
from paperforge.services.index_pipeline import plan_index_run, run_index_pipeline
from paperforge.services.memory_card_service import get_base_table_snapshot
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
    msg = "paperforge-daemon binary not built under target/release or target/debug"
    if os.environ.get("PAPERFORGE_REQUIRE_DAEMON_E2E") == "1":
        pytest.fail(msg)
    pytest.skip(msg)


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
    (vault / note_rel).write_text(
        f'---\nzotero_key: "{key}"\ntitle: "{title or key}"\n---\n',
        encoding="utf-8",
    )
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
    from paperforge.worker.ocr_hash import publish_ocr_result_hash

    ocr_dir = vault / ".paperforge" / "ocr" / key
    (ocr_dir / "canonical").mkdir(parents=True, exist_ok=True)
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
        {"block_id": 1, "page": 1, "role": "body", "bbox": [10, 10, 100, 40], "section_path": ["1. Introduction"], "text": f"{key} baseline osteogenesis findings."},
        {"block_id": 2, "page": 3, "role": "body", "bbox": [10, 50, 100, 80], "section_path": ["2. Methods"], "text": "75 Hz PEMF stimulation protocol."},
    ]
    blocks_jsonl = "\n".join(json.dumps(b) for b in blocks) + "\n"
    (ocr_dir / "canonical" / "blocks.raw.jsonl").write_bytes(blocks_jsonl.encode("utf-8"))
    raw_blocks_hash = "sha256:" + hashlib.sha256(blocks_jsonl.encode("utf-8")).hexdigest()
    (ocr_dir / "structure" / "blocks.structured.jsonl").write_text(blocks_jsonl, encoding="utf-8")
    (ocr_dir / "structure" / "figure_inventory.json").write_text(
        json.dumps({"matched_figures": [{"figure_id": "figure_001", "page": 3, "caption_text": "Fig 1. TEM"}]}),
        encoding="utf-8",
    )
    (ocr_dir / "structure" / "table_inventory.json").write_text(
        json.dumps({"matched_tables": [{"table_id": "table_001", "page": 4, "caption_text": "Table 1. Primers"}]}),
        encoding="utf-8",
    )
    (ocr_dir / "index" / "role-index.json").write_text(
        json.dumps({"figure_captions": [], "table_captions": []}), encoding="utf-8"
    )
    (ocr_dir / "index" / "structure-tree.json").write_text(
        json.dumps(
            {
                "paper_id": key,
                "nodes": [
                    {
                        "node_id": "n1",
                        "title": "1. Introduction",
                        "level": 1,
                        "page_span": [1, 2],
                        "own_block_ids": ["p1:1"],
                        "subtree_block_ids": ["p1:1"],
                        "children": [
                            {
                                "node_id": "n2",
                                "title": "2.1 Stimulation",
                                "level": 2,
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
        json.dumps(
            {
                "zotero_key": key,
                "ocr_status": "done",
                "page_count": page_count,
                "derived_stale": False,
                "raw_version": {"pdf_fingerprint": fp, "raw_blocks_hash": raw_blocks_hash},
            }
        ),
        encoding="utf-8",
    )
    publish_ocr_result_hash(ocr_dir)


def _seed_real_vectors(vault: Path, keys: list[str], *, start_rowid: int = 1) -> int:
    """Populate genuine ``sqlite-vec`` ``vec_body`` + ``vec_objects`` rows for indexable units."""
    conn = get_connection(get_memory_db_path(vault), read_only=False)
    try:
        ensure_vec_extension(conn)
        ensure_schema(conn)
        row = conn.execute("SELECT sql FROM sqlite_master WHERE name='vec_body' AND type='table'").fetchone()
        m = re.search(r"float\[(\d+)\]", str(row[0])) if row and row[0] else None
        dim = int(m.group(1)) if m else 1536
        if not row:
            conn.execute(f"CREATE VIRTUAL TABLE vec_body USING vec0(embedding float[{dim}])")
        obj_row = conn.execute("SELECT sql FROM sqlite_master WHERE name='vec_objects' AND type='table'").fetchone()
        if not obj_row:
            conn.execute(f"CREATE VIRTUAL TABLE vec_objects USING vec0(embedding float[{dim}])")

        max_body = conn.execute("SELECT COALESCE(MAX(rowid), 0) FROM vec_body_meta").fetchone()[0]
        body_rid = max(start_rowid, int(max_body) + 1)
        max_obj = conn.execute("SELECT COALESCE(MAX(rowid), 0) FROM vec_objects_meta").fetchone()[0]
        obj_rid = max(start_rowid, int(max_obj) + 1)

        vec_blob = struct.pack(f"<{dim}f", *([0.1] * dim))
        for k in keys:
            unit_rows = conn.execute(
                "SELECT unit_id, unit_text FROM body_units WHERE paper_id = ? AND indexable = 1 ORDER BY rowid ASC",
                (k,),
            ).fetchall()
            for uid, utext in unit_rows:
                conn.execute("INSERT OR REPLACE INTO vec_body (rowid, embedding) VALUES (?, ?)", (body_rid, vec_blob))
                conn.execute(
                    "INSERT OR REPLACE INTO vec_body_meta (rowid, paper_id, chunk_index, unit_id, text) VALUES (?, ?, 0, ?, ?)",
                    (body_rid, k, uid, utext),
                )
                body_rid += 1

            obj_rows = conn.execute(
                "SELECT unit_id, caption_text FROM object_units WHERE paper_id = ? AND indexable = 1 ORDER BY rowid ASC",
                (k,),
            ).fetchall()
            for uid, otext in obj_rows:
                conn.execute("INSERT OR REPLACE INTO vec_objects (rowid, embedding) VALUES (?, ?)", (obj_rid, vec_blob))
                conn.execute(
                    "INSERT OR REPLACE INTO vec_objects_meta (rowid, paper_id, chunk_index, unit_id, text) VALUES (?, ?, 0, ?, ?)",
                    (obj_rid, k, uid, otext or ""),
                )
                obj_rid += 1
        conn.commit()
        return max(body_rid, obj_rid)
    finally:
        conn.close()


def _mark_ocr_done_in_db(vault: Path, keys: list[str]) -> None:
    conn = get_connection(get_memory_db_path(vault), read_only=False)
    try:
        for k in keys:
            conn.execute(
                "UPDATE papers SET ocr_status = 'done', fulltext_path = ? WHERE zotero_key = ?",
                (f".paperforge/ocr/{k}/fulltext.md", k),
            )
        conn.commit()
    finally:
        conn.close()


def _ocr_sim(vault: Path, target_keys: list[str]) -> dict:
    for k in target_keys:
        _materialize_ocr(vault, k)
    _mark_ocr_done_in_db(vault, target_keys)
    return {"succeeded": list(target_keys), "failed": []}


def _embed_sim(vault: Path, target_keys: list[str]) -> dict:
    _seed_real_vectors(vault, target_keys)
    return {"ok": True, "succeeded": list(target_keys), "failed": []}


def _stdio_raw(bin_path: Path, vault: Path, argv: list[str]) -> tuple[dict, dict | None]:
    env = os.environ.copy()
    env["PAPERFORGE_PYTHON_EXE"] = sys.executable
    env["PYTHONPATH"] = str(REPO_ROOT)
    proc = subprocess.Popen(
        [str(bin_path), "--stdio"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        env=env,
    )
    frame = None
    try:
        assert proc.stdin is not None and proc.stdout is not None
        proc.stdin.write(json.dumps({"id": 1, "op": "cli.exec", "vault": str(vault), "argv": argv}) + "\n")
        proc.stdin.flush()
        while True:
            ln = proc.stdout.readline()
            assert ln, f"stdio exited before frame id=1; stderr={proc.stderr.read() if proc.stderr else ''}"
            parsed_ln = json.loads(ln)
            if parsed_ln.get("id") == 1:
                frame = parsed_ln
                break
        proc.stdin.write(json.dumps({"id": 2, "op": "shutdown"}) + "\n")
        proc.stdin.flush()
    finally:
        if proc.stdin:
            proc.stdin.close()
        proc.wait(timeout=15)
    assert frame is not None
    parsed = None
    try:
        parsed = json.loads(frame.get("stdout") or "")
    except json.JSONDecodeError:
        parsed = None
    return frame, parsed


def _stdio_exec(bin_path: Path, vault: Path, argv: list[str]) -> dict:
    frame, parsed = _stdio_raw(bin_path, vault, argv)
    assert frame["exit_code"] == 0, frame
    assert parsed is not None, frame
    return parsed


def _knn_paper_ids(vault: Path, *, k: int = 10) -> list[str]:
    conn = get_connection(get_memory_db_path(vault), read_only=True)
    try:
        ensure_vec_extension(conn)
        q_blob = struct.pack("<1536f", *([0.1] * 1536))
        rows = conn.execute(
            "SELECT DISTINCT m.paper_id FROM vec_body v JOIN vec_body_meta m ON m.rowid = v.rowid WHERE v.embedding MATCH ? AND k = ?",
            (q_blob, k),
        ).fetchall()
        return [str(r[0]) for r in rows]
    finally:
        conn.close()


def test_e2e_zero_api_status_and_non_destructive_pdf_annotation(tmp_path: Path) -> None:
    """Zero-API CLI ``status`` works offline and PDF annotations keep source PDF immutable."""
    vault = tmp_path / "vault"
    _seed_vault(vault, [_make_paper_workspace(vault, "K_ZERO", has_pdf=True, ocr_status="pending")])

    cli_status = subprocess.run(
        [sys.executable, "-m", "paperforge", "--vault", str(vault), "status", "--json"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=True,
    )
    assert json.loads(cli_status.stdout)["ok"] is True

    pdf_path = vault / "Resources" / "Literature" / "Ortho" / "K_ZERO - Study" / "K_ZERO.pdf"
    pdf_before = hashlib.sha256(pdf_path.read_bytes()).hexdigest()
    saved_ann = add_annotation(
        vault,
        "K_ZERO",
        page=1,
        rects=[[0.1, 0.2, 0.5, 0.25]],
        intent="question",
        exact_text="baseline osteogenesis findings",
        comment="Check sample size?",
    )
    assert saved_ann["ann_id"]
    listed = list_annotations(vault, "K_ZERO")
    assert len(listed) == 1
    assert hashlib.sha256(pdf_path.read_bytes()).hexdigest() == pdf_before


def test_e2e_hybrid_incremental_index_real_sqlite_vec_and_knn(tmp_path: Path, monkeypatch) -> None:
    """Verify OCR-only -> upgrade to real sqlite-vec vectors -> KNN query -> idempotency -> batch isolation."""
    bin_path = _daemon_bin()
    vault = tmp_path / "vault"
    batch_keys = [f"B{idx:02d}" for idx in range(1, 6)]
    items = [
        _make_paper_workspace(vault, "K_FIRST", has_pdf=True, ocr_status="pending"),
        *[_make_paper_workspace(vault, k, has_pdf=True, ocr_status="pending") for k in batch_keys],
    ]
    _seed_vault(vault, items)

    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: False)

    r_ocr_only = run_index_pipeline(vault, keys=["K_FIRST"], ocr_runner=_ocr_sim)
    assert r_ocr_only["ok"] is True
    assert r_ocr_only["stages"]["embedding"]["status"] == "skipped_unconfigured"
    assert r_ocr_only["final_status_by_key"]["K_FIRST"] == "indexed_text_only"

    pb = _stdio_exec(bin_path, vault, ["paper-board", "K_FIRST", "--json"])["data"]
    assert pb["tier1_inventory"]["index_status"] == "indexed_text_only"
    assert [n["page_span"] for n in pb["tier1_inventory"]["structure_tree"]["nodes"]] == [[1, 2], [3, 4]]

    # Enable embedding -> upgrades K_FIRST without re-running OCR and writes REAL sqlite-vec rows
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: True)
    r_upgrade = run_index_pipeline(
        vault,
        keys=["K_FIRST"],
        ocr_runner=lambda _v, _k: pytest.fail("OCR must not re-run on fresh K_FIRST"),
        embed_runner=_embed_sim,
    )
    assert r_upgrade["ok"] is True
    assert r_upgrade["stages"]["ocr"]["status"] == "skipped_fresh"
    assert r_upgrade["final_status_by_key"]["K_FIRST"] == "indexed"
    assert r_upgrade["outcomes_by_key"]["K_FIRST"] == "succeeded"
    assert "K_FIRST" in _knn_paper_ids(vault)

    # Idempotent re-run performs zero OCR/embed work
    r_idem = run_index_pipeline(
        vault,
        keys=["K_FIRST"],
        ocr_runner=lambda _v, _k: pytest.fail("Idempotent re-run must skip OCR"),
        embed_runner=lambda _v, _k: pytest.fail("Idempotent re-run must skip Embed"),
    )
    assert r_idem["ok"] is True
    assert r_idem["plan"]["already_indexed_keys"] == ["K_FIRST"]
    assert r_idem["outcomes_by_key"]["K_FIRST"] == "already_current"

    # Batch incremental leaves K_FIRST vectors intact and populates batch real vectors
    r_batch = run_index_pipeline(vault, keys=batch_keys, ocr_runner=_ocr_sim, embed_runner=_embed_sim)
    assert r_batch["ok"] is True
    assert all(r_batch["final_status_by_key"][k] == "indexed" for k in batch_keys)
    knn_ids = set(_knn_paper_ids(vault, k=20))
    assert {"K_FIRST", *batch_keys} <= knn_ids


def test_e2e_embed_failure_strict_partial_and_real_cancellation_settlement(tmp_path: Path, monkeypatch) -> None:
    """Strictly assert embed failure produces partial/indexed_text_only and mid-run cancel settles 7-state outcomes."""
    vault = tmp_path / "vault"
    items = [
        _make_paper_workspace(vault, "K_GOOD", has_pdf=True, ocr_status="done"),
        _make_paper_workspace(vault, "B01", has_pdf=True, ocr_status="done"),
        _make_paper_workspace(vault, "C01", has_pdf=True, ocr_status="pending"),
        _make_paper_workspace(vault, "C02", has_pdf=True, ocr_status="pending"),
    ]
    _seed_vault(vault, items)
    _materialize_ocr(vault, "K_GOOD")
    _materialize_ocr(vault, "B01")
    build_for_keys(vault, keys=None)
    _seed_real_vectors(vault, ["K_GOOD"])

    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: True)

    embed_called = False

    def _failing_embed(_v: Path, target_keys: list[str]) -> dict:
        nonlocal embed_called
        embed_called = True
        return {"ok": False, "succeeded": [], "failed": list(target_keys), "error": "simulated 429"}

    r_emb_fail = run_index_pipeline(vault, keys=["B01"], embed_runner=_failing_embed)
    assert embed_called is True
    assert r_emb_fail["ok"] is False
    assert r_emb_fail["outcomes_by_key"]["B01"] == "partial"
    assert r_emb_fail["final_status_by_key"]["B01"] == "indexed_text_only"
    assert "B01" not in r_emb_fail["successful_keys"]
    assert "K_GOOD" in _knn_paper_ids(vault)

    # Real cancellation hook flipping to stopped right after OCR completes
    stop_flag = {"stopped": False}
    hooks = SimpleNamespace(
        phase=None,
        progress=None,
        is_stopped=lambda: stop_flag["stopped"],
    )

    def _ocr_then_cancel(v: Path, target_keys: list[str]) -> dict:
        res = _ocr_sim(v, target_keys)
        stop_flag["stopped"] = True
        return res

    r_cancel = run_index_pipeline(
        vault,
        keys=["C01", "C02"],
        hooks=hooks,
        ocr_runner=_ocr_then_cancel,
        embed_runner=lambda _v, _k: pytest.fail("Embed stage must not execute after cancellation"),
    )
    assert r_cancel["ok"] is False
    assert r_cancel["error_code"] == "action.cancelled"
    for ck in ("C01", "C02"):
        assert ck not in r_cancel["successful_keys"]
        assert r_cancel["outcomes_by_key"][ck] in {"cancelled", "partial", "not_started"}


def test_e2e_pdf_replacement_invalidates_full_index_and_rust_surfaces(tmp_path: Path, monkeypatch) -> None:
    """Replacing PDF on a fully indexed paper invalidates OCR skip, board usability, and Rust read."""
    bin_path = _daemon_bin()
    vault = tmp_path / "vault"
    _seed_vault(vault, [_make_paper_workspace(vault, "K_REP", has_pdf=True, ocr_status="done")])
    _materialize_ocr(vault, "K_REP")
    build_for_keys(vault, keys=None)
    _seed_real_vectors(vault, ["K_REP"])

    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: True)
    assert plan_index_run(vault, keys=["K_REP"])["already_indexed_keys"] == ["K_REP"]

    # A failed publication can leave all old-looking files and vectors present.
    from paperforge.config import paperforge_paths
    from paperforge.worker.ocr_hash import clear_result_hash_pending, create_result_hash_pending

    paper_dir = paperforge_paths(vault)["ocr"] / "K_REP"
    create_result_hash_pending(paper_dir)
    pending_board = _stdio_exec(bin_path, vault, ["paper-board", "K_REP", "--json"])["data"]
    pending_base = _stdio_exec(bin_path, vault, ["memory-card", "base-snapshot", "--json"])["data"]
    assert pending_board["tier1_inventory"]["index_status"] == "needs_repair"
    assert pending_base["rows"]["K_REP"]["index_status"] == "needs_repair"
    assert get_base_table_snapshot(vault)["rows"]["K_REP"]["index_status"] == "needs_repair"
    clear_result_hash_pending(paper_dir)

    # Mutate PDF content on disk
    pdf_path = vault / "Resources" / "Literature" / "Ortho" / "K_REP - Study" / "K_REP.pdf"
    pdf_path.write_bytes(_make_valid_pdf_bytes("K_REP completely replaced version 2"))

    plan_after = plan_index_run(vault, keys=["K_REP"])
    assert plan_after["already_indexed_keys"] == []
    assert plan_after["needs_ocr_keys"] == ["K_REP"]
    assert plan_after["pdf_replaced_keys"] == ["K_REP"]

    pb_after = _stdio_exec(bin_path, vault, ["paper-board", "K_REP", "--json"])["data"]
    tier1 = pb_after["tier1_inventory"]
    assert tier1["index_status"] == "needs_repair"
    assert tier1["ocr_asset_state"] == "pdf_replaced"
    assert tier1["structure_valid"] is False

    frame_ft, parsed_ft = _stdio_raw(bin_path, vault, ["read", "K_REP", "--source", "fulltext", "--json"])
    refused = (frame_ft.get("exit_code", 0) != 0) or (parsed_ft is not None and parsed_ft.get("ok") is False)
    assert refused, f"Rust/Python read --source fulltext must refuse replaced-PDF stale OCR: {frame_ft} {parsed_ft}"

    auto_read = _stdio_exec(bin_path, vault, ["read", "K_REP", "--json"])["data"]
    assert auto_read["source"] == "native_pdf"
    assert "K_REP completely replaced version 2" in auto_read["content"]
    assert "baseline osteogenesis findings" not in auto_read["content"]


def test_e2e_rust_python_parity_and_base_snapshot_projection(tmp_path: Path) -> None:
    """Rust ``memory-card base-snapshot`` and Python ``get_base_table_snapshot`` match 1:1 across mixed states."""
    bin_path = _daemon_bin()
    vault = tmp_path / "vault"
    items = [
        _make_paper_workspace(vault, "K_IDX", has_pdf=True, ocr_status="done"),
        _make_paper_workspace(vault, "K_TXT", has_pdf=True, ocr_status="done"),
        _make_paper_workspace(vault, "K_REP", has_pdf=True, ocr_status="failed"),
        _make_paper_workspace(vault, "K_NOPDF", has_pdf=False, ocr_status="pending"),
    ]
    _seed_vault(vault, items)
    _materialize_ocr(vault, "K_IDX")
    _materialize_ocr(vault, "K_TXT")
    build_for_keys(vault, keys=None)
    _seed_real_vectors(vault, ["K_IDX"])

    rust_rows = _stdio_exec(bin_path, vault, ["memory-card", "base-snapshot", "--json"])["data"]["rows"]
    py_rows = get_base_table_snapshot(vault)["rows"]

    expected = {
        "K_IDX": "indexed",
        "K_TXT": "indexed_text_only",
        "K_REP": "needs_repair",
        "K_NOPDF": "no_pdf",
    }
    for key, exp_status in expected.items():
        assert rust_rows[key]["index_status"] == exp_status
        assert py_rows[key]["index_status"] == exp_status
        assert rust_rows[key]["semantic_ready"] is py_rows[key]["semantic_ready"]


def test_e2e_mcp_plan_bound_auth_and_real_managed_job(tmp_path: Path) -> None:
    """Interactive ``--mcp`` session enforces index auth gates and executes a real managed job."""
    bin_path = _daemon_bin()
    vault = tmp_path / "vault"
    _seed_vault(
        vault,
        [
            _make_paper_workspace(vault, "K_MCP", has_pdf=True, ocr_status="done"),
            _make_paper_workspace(vault, "K_NEEDS", has_pdf=True, ocr_status="pending"),
        ],
    )
    _materialize_ocr(vault, "K_MCP")
    build_for_keys(vault, keys=None)
    _seed_real_vectors(vault, ["K_MCP"])
    add_annotation(
        vault,
        "K_MCP",
        page=1,
        rects=[[0.1, 0.2, 0.4, 0.24]],
        intent="question",
        exact_text="baseline",
        comment="MCP check",
    )

    env = os.environ.copy()
    env["PAPERFORGE_PYTHON_EXE"] = sys.executable
    env["PYTHONPATH"] = str(REPO_ROOT)

    proc = subprocess.Popen(
        [str(bin_path), "--mcp", "--vault", str(vault)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        env=env,
    )
    req_id = 1

    def rpc(method: str, params: dict) -> dict:
        nonlocal req_id
        rid = req_id
        req_id += 1
        assert proc.stdin is not None and proc.stdout is not None
        proc.stdin.write(json.dumps({"jsonrpc": "2.0", "id": rid, "method": method, "params": params}) + "\n")
        proc.stdin.flush()
        line = proc.stdout.readline()
        assert line, f"MCP daemon exited prematurely; stderr={proc.stderr.read() if proc.stderr else ''}"
        return json.loads(line)

    try:
        rpc(
            "initialize",
            {"protocolVersion": "2024-11-05", "capabilities": {}, "clientInfo": {"name": "e2e", "version": "1.0"}},
        )
        tools_resp = rpc("tools/list", {})
        assert len(tools_resp["result"]["tools"]) == 16

        board_resp = rpc("tools/call", {"name": "paperforge_paper_board", "arguments": {"paper_key": "K_MCP"}})
        board_data = json.loads(board_resp["result"]["content"][0]["text"])["data"]
        assert board_data["tier1_inventory"]["index_status"] == "indexed"
        assert board_data["tier2_user_signals"]["question_count"] == 1

        pull_resp = rpc("tools/call", {"name": "paperforge_pull", "arguments": {"paper_key": "K_MCP", "kind": "objects"}})
        assert len(json.loads(pull_resp["result"]["content"][0]["text"])["data"]["items"]) == 2

        # Unauthorized whole-library call rejected
        bad_all = rpc("tools/call", {"name": "paperforge_job", "arguments": {"action": "index"}})["result"]
        assert bad_all.get("isError") is True
        assert "ACTION_SCOPE_INVALID" in bad_all["content"][0]["text"]

        # Unconfirmed / missing plan_token rejected
        bad_confirm = rpc(
            "tools/call",
            {"name": "paperforge_job", "arguments": {"action": "index", "paper_keys": ["K_MCP"], "confirm": True}},
        )["result"]
        assert bad_confirm.get("isError") is True
        assert "ACTION_CONFIRMATION_REQUIRED" in bad_confirm["content"][0]["text"]

        # Dry-run disclosure for pending paper
        dry_needs = rpc(
            "tools/call",
            {"name": "paperforge_job", "arguments": {"action": "index", "paper_keys": ["K_NEEDS"], "dry_run": True}},
        )["result"]
        try:
            dry_needs_payload = json.loads(dry_needs["content"][0]["text"])
        except json.JSONDecodeError as exc:
            raise AssertionError(f"dry-run for K_NEEDS returned non-JSON: {dry_needs!r}") from exc
        assert "K_NEEDS" in json.dumps(dry_needs_payload)

        # Two-step dry-run -> extract plan_token -> real managed job on already-indexed K_MCP (0 API calls)
        dry_ok = rpc(
            "tools/call",
            {"name": "paperforge_job", "arguments": {"action": "index", "paper_keys": ["K_MCP"], "dry_run": True}},
        )["result"]
        dry_payload = json.loads(dry_ok["content"][0]["text"])
        plan_token = (
            dry_payload.get("data", {}).get("plan_token")
            or dry_payload.get("data", {}).get("plan", {}).get("plan_token")
            or dry_payload.get("plan", {}).get("plan_token")
            or ""
        )
        assert plan_token.startswith("pfplan:"), dry_payload

        submit_resp = rpc(
            "tools/call",
            {
                "name": "paperforge_job",
                "arguments": {
                    "action": "index",
                    "paper_keys": ["K_MCP"],
                    "confirm": True,
                    "plan_token": plan_token,
                },
            },
        )["result"]
        assert submit_resp.get("isError") is not True, submit_resp
        submit_data = json.loads(submit_resp["content"][0]["text"])["data"]
        job_id = (submit_data.get("job") or {}).get("job_id") or submit_data.get("job_id")
        assert job_id, submit_data
        assert submit_data["accepted"] is True

        deadline = time.monotonic() + 20.0
        final_job = None
        while time.monotonic() < deadline:
            st_resp = rpc("tools/call", {"name": "paperforge_job", "arguments": {"action": "status"}})["result"]
            jobs_payload = json.loads(st_resp["content"][0]["text"])["data"]["daemon_jobs"]
            if isinstance(jobs_payload, dict):
                job_list = [
                    *(jobs_payload.get("jobs") or []),
                    *(jobs_payload.get("active") or []),
                    *(jobs_payload.get("recent") or []),
                ]
            else:
                job_list = jobs_payload
            matched = [j for j in job_list if j.get("job_id") == job_id]
            if matched and matched[0].get("status") in {"completed", "succeeded", "failed", "cancelled"}:
                final_job = matched[0]
                break
            time.sleep(0.15)
        assert final_job is not None, "Timed out waiting for MCP managed index job"
        assert final_job["status"] in {"completed", "succeeded"}, final_job
    finally:
        if proc.stdin:
            proc.stdin.close()
        proc.wait(timeout=10)


def test_e2e_cross_process_lock_kill_recovery(tmp_path: Path, monkeypatch) -> None:
    """Real OS FileLock rejects concurrent index runs and recovers immediately after ``kill()``."""
    vault = tmp_path / "vault"
    _seed_vault(vault, [_make_paper_workspace(vault, "K_LOCK", has_pdf=True, ocr_status="done")])
    _materialize_ocr(vault, "K_LOCK")
    build_for_keys(vault, keys=None)
    _seed_real_vectors(vault, ["K_LOCK"])
    monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
    monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: True)

    lock_path = get_memory_db_path(vault).parent / "paperforge.index.lock"
    holder_script = (
        "import sys, time; "
        "from filelock import FileLock; "
        "lk = FileLock(sys.argv[1]); "
        "lk.acquire(); "
        "print('LOCKED', flush=True); "
        "time.sleep(30)"
    )
    proc = subprocess.Popen(
        [sys.executable, "-c", holder_script, str(lock_path)],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        assert proc.stdout is not None and proc.stdout.readline().strip() == "LOCKED"
        busy_res = run_index_pipeline(vault, keys=["K_LOCK"])
        assert busy_res["ok"] is False
        assert busy_res["error_code"] == "action.busy"
    finally:
        proc.kill()
        proc.wait(timeout=5)

    # Immediately after kill(), next index run acquires the lock cleanly without manual cleanup
    ok_res = run_index_pipeline(vault, keys=["K_LOCK"])
    assert ok_res["ok"] is True
    assert ok_res["outcomes_by_key"]["K_LOCK"] == "already_current"


def _configure_http_embedding_vault(
    vault: Path,
    base_url: str,
    *,
    model: str = "mock-embed-v1",
    dimensions: int = 1536,
) -> None:
    """Configure canonical vault config (paperforge.json) to use local HTTP requests provider."""
    from paperforge.config import set_config

    set_config(vault, "vector_db_provider_type", "requests")
    set_config(vault, "vector_db_api_base", base_url)
    set_config(vault, "vector_db_api_model", model)
    set_config(vault, "vector_db_dimensions", str(dimensions))


def _extract_mcp_jobs(st_resp: dict) -> list[dict]:
    jobs_payload = json.loads(st_resp["content"][0]["text"])["data"]["daemon_jobs"]
    if isinstance(jobs_payload, dict):
        return [
            *(jobs_payload.get("jobs") or []),
            *(jobs_payload.get("active") or []),
            *(jobs_payload.get("recent") or []),
        ]
    return list(jobs_payload or [])


def _start_local_embedding_server(dim: int = 1536):
    import contextlib
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    state = {
        "requests": [],
        "gate_enabled": False,
        "entered": threading.Event(),
        "release": threading.Event(),
    }

    class _Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:  # noqa: N802
            if not self.path.rstrip("/").endswith("/embeddings"):
                self.send_response(404)
                self.end_headers()
                return
            length = int(self.headers.get("Content-Length") or "0")
            raw = self.rfile.read(length) if length > 0 else b"{}"
            req_body = json.loads(raw.decode("utf-8"))
            state["requests"].append({"path": self.path, "body": req_body})
            if state["gate_enabled"]:
                state["entered"].set()
                state["release"].wait(timeout=15.0)
            inputs = req_body.get("input") or []
            data = [{"embedding": [0.1] * dim, "index": i} for i in range(len(inputs))]
            payload = json.dumps({"data": data, "model": req_body.get("model") or "mock-embed-v1"}).encode("utf-8")
            try:
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
            except OSError:
                pass

        def log_message(self, format: str, *args) -> None:  # noqa: A002
            return

    @contextlib.contextmanager
    def _ctx():
        server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            port = server.server_address[1]
            yield f"http://127.0.0.1:{port}/v1", state
        finally:
            state["release"].set()
            server.shutdown()
            server.server_close()
            thread.join(timeout=5)

    return _ctx()


def test_e2e_mcp_real_http_embedding_job_and_post_dryrun_token_invalidation(tmp_path: Path) -> None:
    """Real ``--mcp`` daemon drives a non-empty local HTTP embedding job and invalidates stale tokens."""
    bin_path = _daemon_bin()
    vault = tmp_path / "vault"
    _seed_vault(vault, [_make_paper_workspace(vault, "K_HTTP", has_pdf=True, ocr_status="done")])
    _materialize_ocr(vault, "K_HTTP")
    build_for_keys(vault, keys=None)

    with _start_local_embedding_server() as (base_url, srv_state):
        _configure_http_embedding_vault(vault, base_url)
        env = os.environ.copy()
        for pk in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
            env.pop(pk, None)
        env["NO_PROXY"] = "127.0.0.1,localhost"
        env["no_proxy"] = "127.0.0.1,localhost"
        env["PAPERFORGE_PYTHON_EXE"] = sys.executable
        env["PYTHONPATH"] = str(REPO_ROOT)
        env["PAPERFORGE_CREDENTIAL_EMBEDDING__DEFAULT"] = "mock-key"

        proc = subprocess.Popen(
            [str(bin_path), "--mcp", "--vault", str(vault)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            env=env,
        )
        req_id = 1

        def rpc(method: str, params: dict) -> dict:
            nonlocal req_id
            rid = req_id
            req_id += 1
            assert proc.stdin is not None and proc.stdout is not None
            proc.stdin.write(json.dumps({"jsonrpc": "2.0", "id": rid, "method": method, "params": params}) + "\n")
            proc.stdin.flush()
            line = proc.stdout.readline()
            assert line, f"MCP daemon exited; stderr={proc.stderr.read() if proc.stderr else ''}"
            return json.loads(line)

        try:
            rpc(
                "initialize",
                {"protocolVersion": "2024-11-05", "capabilities": {}, "clientInfo": {"name": "e2e-http", "version": "1.0"}},
            )
            dry1 = rpc(
                "tools/call",
                {"name": "paperforge_job", "arguments": {"action": "index", "paper_keys": ["K_HTTP"], "dry_run": True}},
            )["result"]
            dry1_data = json.loads(dry1["content"][0]["text"])["data"]
            old_token = dry1_data["plan_token"]
            assert old_token.startswith("pfplan:")
            assert dry1_data["needs_embed_keys"] == ["K_HTTP"]

            # Mutate embedding endpoint AFTER dry_run -> mutated dry_run MUST produce a distinct token, and old plan_token MUST be rejected before any HTTP call
            _configure_http_embedding_vault(vault, base_url + "/mutated")
            dry_mut = rpc(
                "tools/call",
                {"name": "paperforge_job", "arguments": {"action": "index", "paper_keys": ["K_HTTP"], "dry_run": True}},
            )["result"]
            mutated_token = json.loads(dry_mut["content"][0]["text"])["data"]["plan_token"]
            assert mutated_token != old_token

            bad_submit = rpc(
                "tools/call",
                {
                    "name": "paperforge_job",
                    "arguments": {
                        "action": "index",
                        "paper_keys": ["K_HTTP"],
                        "confirm": True,
                        "plan_token": old_token,
                    },
                },
            )["result"]
            if bad_submit.get("isError") is True:
                err_txt = bad_submit["content"][0]["text"]
                assert "ACTION_CONFIRMATION_REQUIRED" in err_txt or "plan_token" in err_txt
            else:
                bad_data = json.loads(bad_submit["content"][0]["text"])["data"]
                bad_jid = (bad_data.get("job") or {}).get("job_id") or bad_data.get("job_id")
                deadline = time.monotonic() + 25.0
                term = None
                while time.monotonic() < deadline:
                    st = rpc("tools/call", {"name": "paperforge_job", "arguments": {"action": "status"}})["result"]
                    found = [j for j in _extract_mcp_jobs(st) if j.get("job_id") == bad_jid]
                    if found and found[0].get("status") in {"failed", "completed", "succeeded", "cancelled"}:
                        term = found[0]
                        break
                    time.sleep(0.15)
                assert term is not None and term["status"] == "failed", term
            assert srv_state["requests"] == []

            # Restore valid mock endpoint -> fresh dry_run matches original deterministic token -> submit real managed MCP job
            _configure_http_embedding_vault(vault, base_url)
            dry2 = rpc(
                "tools/call",
                {"name": "paperforge_job", "arguments": {"action": "index", "paper_keys": ["K_HTTP"], "dry_run": True}},
            )["result"]
            fresh_token = json.loads(dry2["content"][0]["text"])["data"]["plan_token"]
            assert fresh_token == old_token
            assert fresh_token != mutated_token

            ok_submit = rpc(
                "tools/call",
                {
                    "name": "paperforge_job",
                    "arguments": {
                        "action": "index",
                        "paper_keys": ["K_HTTP"],
                        "confirm": True,
                        "plan_token": fresh_token,
                    },
                },
            )["result"]
            assert ok_submit.get("isError") is not True, ok_submit
            ok_data = json.loads(ok_submit["content"][0]["text"])["data"]
            job_id = (ok_data.get("job") or {}).get("job_id") or ok_data.get("job_id")
            assert job_id

            deadline = time.monotonic() + 60.0
            final_job = None
            while time.monotonic() < deadline:
                st = rpc("tools/call", {"name": "paperforge_job", "arguments": {"action": "status"}})["result"]
                found = [j for j in _extract_mcp_jobs(st) if j.get("job_id") == job_id]
                if found and found[0].get("status") in {"completed", "succeeded", "failed", "cancelled"}:
                    final_job = found[0]
                    break
                time.sleep(0.5)
            assert final_job is not None, "Timed out waiting for local-HTTP MCP index job"
            assert final_job["status"] in {"completed", "succeeded"}, final_job
            assert len(srv_state["requests"]) >= 1
            assert "K_HTTP" in _knn_paper_ids(vault)

            board_resp = rpc("tools/call", {"name": "paperforge_paper_board", "arguments": {"paper_key": "K_HTTP"}})["result"]
            board_data = json.loads(board_resp["content"][0]["text"])["data"]
            assert board_data["tier1_inventory"]["index_status"] == "indexed"
        finally:
            if proc.stdin:
                proc.stdin.close()
            proc.wait(timeout=10)


def test_e2e_mcp_real_midrun_cancel_and_clean_recovery(tmp_path: Path) -> None:
    """Real mid-run ``paperforge_job(action='cancel')`` leaves DB intact and recovers cleanly."""
    bin_path = _daemon_bin()
    vault = tmp_path / "vault"
    _seed_vault(vault, [_make_paper_workspace(vault, "K_CAN", has_pdf=True, ocr_status="done")])
    _materialize_ocr(vault, "K_CAN")
    build_for_keys(vault, keys=None)

    with _start_local_embedding_server() as (base_url, srv_state):
        srv_state["gate_enabled"] = True
        _configure_http_embedding_vault(vault, base_url)
        env = os.environ.copy()
        for pk in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
            env.pop(pk, None)
        env["NO_PROXY"] = "127.0.0.1,localhost"
        env["no_proxy"] = "127.0.0.1,localhost"
        env["PAPERFORGE_PYTHON_EXE"] = sys.executable
        env["PYTHONPATH"] = str(REPO_ROOT)
        env["PAPERFORGE_CREDENTIAL_EMBEDDING__DEFAULT"] = "mock-key"

        proc = subprocess.Popen(
            [str(bin_path), "--mcp", "--vault", str(vault)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            env=env,
        )
        req_id = 1

        def rpc(method: str, params: dict) -> dict:
            nonlocal req_id
            rid = req_id
            req_id += 1
            assert proc.stdin is not None and proc.stdout is not None
            proc.stdin.write(json.dumps({"jsonrpc": "2.0", "id": rid, "method": method, "params": params}) + "\n")
            proc.stdin.flush()
            line = proc.stdout.readline()
            assert line, f"MCP daemon exited; stderr={proc.stderr.read() if proc.stderr else ''}"
            return json.loads(line)

        try:
            rpc(
                "initialize",
                {"protocolVersion": "2024-11-05", "capabilities": {}, "clientInfo": {"name": "e2e-cancel", "version": "1.0"}},
            )
            dry1 = rpc(
                "tools/call",
                {"name": "paperforge_job", "arguments": {"action": "index", "paper_keys": ["K_CAN"], "dry_run": True}},
            )["result"]
            tok1 = json.loads(dry1["content"][0]["text"])["data"]["plan_token"]

            sub1 = rpc(
                "tools/call",
                {
                    "name": "paperforge_job",
                    "arguments": {"action": "index", "paper_keys": ["K_CAN"], "confirm": True, "plan_token": tok1},
                },
            )["result"]
            assert sub1.get("isError") is not True, sub1
            sub1_data = json.loads(sub1["content"][0]["text"])["data"]
            job1_id = (sub1_data.get("job") or {}).get("job_id") or sub1_data.get("job_id")
            assert job1_id

            assert srv_state["entered"].wait(timeout=15.0), "Worker did not hit /v1/embeddings within 15s"
            cancel_resp = rpc(
                "tools/call",
                {"name": "paperforge_job", "arguments": {"action": "cancel", "job_id": job1_id}},
            )["result"]
            assert cancel_resp.get("isError") is not True, cancel_resp

            # Keep HTTP request blocked until daemon cancel settles (grace + hard terminate),
            # proving cancel interrupts an in-flight provider stall without writing partial vectors.
            deadline = time.monotonic() + 25.0
            term1 = None
            while time.monotonic() < deadline:
                st = rpc("tools/call", {"name": "paperforge_job", "arguments": {"action": "status"}})["result"]
                found = [j for j in _extract_mcp_jobs(st) if j.get("job_id") == job1_id]
                if found and found[0].get("status") in {"cancelled", "failed", "completed", "succeeded"}:
                    term1 = found[0]
                    break
                time.sleep(0.3)
            srv_state["release"].set()
            assert term1 is not None
            assert term1["status"] in {"cancelled", "failed"}, term1

            # Paper stays intact at indexed_text_only with readable memory DB
            board_mid = rpc("tools/call", {"name": "paperforge_paper_board", "arguments": {"paper_key": "K_CAN"}})["result"]
            mid_data = json.loads(board_mid["content"][0]["text"])["data"]
            assert mid_data["tier1_inventory"]["index_status"] == "indexed_text_only"

            # Release gate -> subsequent clean re-run completes to indexed
            srv_state["gate_enabled"] = False
            dry2 = rpc(
                "tools/call",
                {"name": "paperforge_job", "arguments": {"action": "index", "paper_keys": ["K_CAN"], "dry_run": True}},
            )["result"]
            tok2 = json.loads(dry2["content"][0]["text"])["data"]["plan_token"]
            sub2 = rpc(
                "tools/call",
                {
                    "name": "paperforge_job",
                    "arguments": {"action": "index", "paper_keys": ["K_CAN"], "confirm": True, "plan_token": tok2},
                },
            )["result"]
            assert sub2.get("isError") is not True, sub2
            sub2_data = json.loads(sub2["content"][0]["text"])["data"]
            job2_id = (sub2_data.get("job") or {}).get("job_id") or sub2_data.get("job_id")

            deadline2 = time.monotonic() + 30.0
            term2 = None
            while time.monotonic() < deadline2:
                st = rpc("tools/call", {"name": "paperforge_job", "arguments": {"action": "status"}})["result"]
                found = [j for j in _extract_mcp_jobs(st) if j.get("job_id") == job2_id]
                if found and found[0].get("status") in {"completed", "succeeded", "failed", "cancelled"}:
                    term2 = found[0]
                    break
                time.sleep(0.15)
            assert term2 is not None and term2["status"] in {"completed", "succeeded"}, term2

            board_end = rpc("tools/call", {"name": "paperforge_paper_board", "arguments": {"paper_key": "K_CAN"}})["result"]
            end_data = json.loads(board_end["content"][0]["text"])["data"]
            assert end_data["tier1_inventory"]["index_status"] == "indexed"
        finally:
            srv_state["release"].set()
            if proc.stdin:
                proc.stdin.close()
            proc.wait(timeout=10)


def test_rc2_real_raw_ocr_free_local_derived_rebuild_end_to_end(tmp_path: Path, monkeypatch) -> None:
    """RC #2: Real Raw OCR fixtures (canonical blocks.raw.jsonl & PaddleOCR result.json) rebuild 0-cost to indexed."""
    import shutil
    from paperforge.worker.ocr_artifacts import compute_json_hash

    bin_path = _daemon_bin()
    vault = tmp_path / "vault"
    tstone_item = _make_paper_workspace(vault, "TSTONE001", has_pdf=True, ocr_status="done")
    paddle_item = _make_paper_workspace(vault, "PADDLE_RAW1", has_pdf=True, ocr_status="done")
    real8_item = _make_paper_workspace(vault, "8LZUYXMH", has_pdf=True, ocr_status="done")
    _seed_vault(vault, [tstone_item, paddle_item, real8_item])

    # Case A: Real fixture tests/sandbox/ocr-complete/TSTONE001 (canonical/blocks.raw.jsonl + figures/tables), strip derived outputs
    ocr_a = vault / ".paperforge" / "ocr" / "TSTONE001"
    shutil.copytree(REPO_ROOT / "tests" / "sandbox" / "ocr-complete" / "TSTONE001", ocr_a, dirs_exist_ok=True)
    for rel in (
        "structure/blocks.structured.jsonl",
        "index/structure-tree.json",
        "index/result-hash.txt",
        "fulltext.md",
        "structure/figure_inventory.json",
        "structure/table_inventory.json",
    ):
        (ocr_a / rel).unlink(missing_ok=True)
    pdf_a = vault / tstone_item["pdf_path"]
    import pymupdf

    _doc_a = pymupdf.open()
    for _p in range(3):
        _pg = _doc_a.new_page()
        _pg.insert_text((72, 72), f"TSTONE001 page {_p + 1}")
    _doc_a.save(str(pdf_a))
    _doc_a.close()

    raw_a = ocr_a / "canonical" / "blocks.raw.jsonl"
    meta_a = json.loads((ocr_a / "meta.json").read_text(encoding="utf-8"))
    meta_a.pop("raw_version", None)
    meta_a["source_pdf"] = str(pdf_a)
    fp_a = compute_pdf_fingerprint(pdf_a)
    meta_a["raw_version"] = {
        "pdf_fingerprint": fp_a,
        "raw_blocks_hash": "sha256:" + hashlib.sha256(raw_a.read_bytes()).hexdigest(),
    }
    raw_meta_a_path = ocr_a / "raw" / "raw_meta.json"
    if raw_meta_a_path.is_file():
        raw_meta_a = json.loads(raw_meta_a_path.read_text(encoding="utf-8"))
        raw_meta_a["pdf_fingerprint"] = fp_a
        raw_meta_a_path.write_text(json.dumps(raw_meta_a, ensure_ascii=False, indent=2), encoding="utf-8")
    res_a = ocr_a / "json" / "result.json"
    if res_a.is_file():
        meta_a["raw_version"]["result_json_hash"] = compute_json_hash(json.loads(res_a.read_text(encoding="utf-8")))
    (ocr_a / "meta.json").write_text(json.dumps(meta_a, ensure_ascii=False, indent=2), encoding="utf-8")

    # Case B: Real PaddleOCR schema from tests/sandbox/ocr-real/8LZUYXMH (ONLY json/result.json, NO canonical/blocks.raw.jsonl)
    # 8LZUYXMH verbatim exercises real PaddleOCR backfill_from_result; PADDLE_RAW1 uses the same real PaddleOCR envelope
    # with prose sections so body_units + object_units both materialize and reach full 'indexed' + 'verified'.
    real8_json = json.loads((REPO_ROOT / "tests" / "sandbox" / "ocr-real" / "8LZUYXMH" / "json" / "result.json").read_text(encoding="utf-8"))
    ocr_8 = vault / ".paperforge" / "ocr" / "8LZUYXMH"
    (ocr_8 / "json").mkdir(parents=True, exist_ok=True)
    (ocr_8 / "json" / "result.json").write_text(json.dumps(real8_json, ensure_ascii=False), encoding="utf-8")
    pdf_8 = vault / real8_item["pdf_path"]
    meta_8 = json.loads((REPO_ROOT / "tests" / "sandbox" / "ocr-real" / "8LZUYXMH" / "meta.json").read_text(encoding="utf-8"))
    from paperforge.pdf_resolver import pdf_page_count

    meta_8["source_pdf"] = str(pdf_8)
    meta_8["page_count"] = pdf_page_count(pdf_8)
    meta_8["raw_version"] = {
        "pdf_fingerprint": compute_pdf_fingerprint(pdf_8),
        "result_json_hash": compute_json_hash(real8_json),
    }
    (ocr_8 / "meta.json").write_text(json.dumps(meta_8, ensure_ascii=False, indent=2), encoding="utf-8")

    paddle_json = json.loads(json.dumps(real8_json))
    paddle_json[0]["layoutParsingResults"][0]["prunedResult"]["parsing_res_list"].extend(
        [
            {
                "block_id": 90,
                "block_label": "paragraph_title",
                "block_content": "1. Methods",
                "block_bbox": [80, 420, 400, 450],
                "block_order": 90,
            },
            {
                "block_id": 91,
                "block_label": "text",
                "block_content": "Pulsed electromagnetic field therapy significantly enhanced osteogenic differentiation across 64 cases.",
                "block_bbox": [80, 460, 900, 560],
                "block_order": 91,
            },
        ]
    )
    ocr_b = vault / ".paperforge" / "ocr" / "PADDLE_RAW1"
    (ocr_b / "json").mkdir(parents=True, exist_ok=True)
    (ocr_b / "json" / "result.json").write_text(json.dumps(paddle_json, ensure_ascii=False), encoding="utf-8")
    pdf_b = vault / paddle_item["pdf_path"]
    meta_b = json.loads(json.dumps(meta_8))
    meta_b["zotero_key"] = "PADDLE_RAW1"
    meta_b["source_pdf"] = str(pdf_b)
    meta_b["raw_version"] = {
        "pdf_fingerprint": compute_pdf_fingerprint(pdf_b),
        "result_json_hash": compute_json_hash(paddle_json),
    }
    (ocr_b / "meta.json").write_text(json.dumps(meta_b, ensure_ascii=False, indent=2), encoding="utf-8")

    def _forbid_ocr(*_args, **_kwargs):
        raise AssertionError("OCR runner must NOT be invoked for real raw OCR local recovery")

    with _start_local_embedding_server() as (base_url, srv_state):
        _configure_http_embedding_vault(vault, base_url)
        monkeypatch.setattr("paperforge.services.index_pipeline._is_ocr_configured", lambda: True)
        monkeypatch.setattr("paperforge.services.index_pipeline._is_embedding_configured", lambda _v: True)
        monkeypatch.setenv("PAPERFORGE_CREDENTIAL_EMBEDDING__DEFAULT", "mock-key")
        for pk in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
            monkeypatch.delenv(pk, raising=False)
        monkeypatch.setenv("NO_PROXY", "127.0.0.1,localhost")
        monkeypatch.setenv("no_proxy", "127.0.0.1,localhost")

        plan_all = plan_index_run(vault)
        assert plan_all["needs_ocr_keys"] == []
        assert sorted(plan_all["needs_derived_rebuild_keys"]) == ["8LZUYXMH", "PADDLE_RAW1", "TSTONE001"]
        assert "0 OCR 费用" in plan_all["upload_disclosure"]

        # Verbatim 8LZUYXMH: verify derived_rebuild -> backfill_from_result regenerates blocks/tree/tables/hash with 0 OCR calls
        from paperforge.worker.ocr_rebuild import run_derived_rebuild_for_keys

        rb_8 = run_derived_rebuild_for_keys(vault, ["8LZUYXMH"])
        assert rb_8["success_keys"] == ["8LZUYXMH"]
        assert (ocr_8 / "canonical" / "blocks.raw.jsonl").is_file()
        assert (ocr_8 / "structure" / "blocks.structured.jsonl").is_file()
        assert (ocr_8 / "index" / "structure-tree.json").is_file()
        assert (ocr_8 / "structure" / "table_inventory.json").is_file()
        assert (ocr_8 / "index" / "result-hash.txt").is_file()

        # Full end-to-end 0-OCR index pipeline on TSTONE001 + PADDLE_RAW1 (canonical raw & result.json-only backfill paths)
        plan = plan_index_run(vault, keys=["TSTONE001", "PADDLE_RAW1"])
        assert plan["needs_ocr_keys"] == []
        assert sorted(plan["needs_derived_rebuild_keys"]) == ["PADDLE_RAW1", "TSTONE001"]

        res = run_index_pipeline(
            vault,
            keys=["TSTONE001", "PADDLE_RAW1"],
            expected_plan_token=plan["plan_token"],
            ocr_runner=_forbid_ocr,
        )
        assert res["ok"] is True, res
        assert res["stages"]["ocr"]["status"] == "skipped_fresh"
        assert res["stages"]["derived_rebuild"]["status"] == "completed"
        assert sorted(res["successful_keys"]) == ["PADDLE_RAW1", "TSTONE001"]
        assert len(srv_state["requests"]) >= 1

    # Verify regenerated derived files, manifest hashes, real sqlite-vec rows, and Rust paper-board/base-snapshot parity
    conn = get_connection(get_memory_db_path(vault), read_only=True)
    try:
        for k in ("TSTONE001", "PADDLE_RAW1"):
            od = vault / ".paperforge" / "ocr" / k
            assert (od / "canonical" / "blocks.raw.jsonl").is_file()
            assert (od / "structure" / "blocks.structured.jsonl").is_file()
            assert (od / "index" / "structure-tree.json").is_file()
            assert (od / "fulltext.md").is_file()
            pub_hash = (od / "index" / "result-hash.txt").read_text(encoding="utf-8").strip()
            assert pub_hash
            b_cnt = conn.execute("SELECT COUNT(*) FROM body_units WHERE paper_id = ? AND indexable = 1", (k,)).fetchone()[0]
            assert b_cnt > 0, k
            man_raw = conn.execute("SELECT value FROM meta WHERE key = ?", (f"manifest:{k}",)).fetchone()
            assert man_raw is not None
            man = json.loads(man_raw[0])
            assert man["ocr_result_hash"] == pub_hash, k
            lin = conn.execute("SELECT derived_from FROM lineage WHERE paper_id = ? AND layer = 'vector'", (k,)).fetchone()
            assert lin is not None and lin[0] == man["retrieval_identity"], k
    finally:
        conn.close()

    assert (vault / ".paperforge" / "ocr" / "TSTONE001" / "structure" / "figure_inventory.json").is_file()
    assert (vault / ".paperforge" / "ocr" / "TSTONE001" / "structure" / "table_inventory.json").is_file()

    for k in ("TSTONE001", "PADDLE_RAW1"):
        _, pb = _stdio_raw(bin_path, vault, ["paper-board", "--key", k, "--json"])
        assert pb is not None
        inv = pb["data"]["tier1_inventory"]
        assert inv["index_status"] == "indexed"
        assert inv["semantic_verified"] is True
        assert inv["semantic_compatibility_mode"] == "verified"

    _, snap = _stdio_raw(bin_path, vault, ["memory-card", "base-snapshot", "--json"])
    assert snap is not None
    for k in ("TSTONE001", "PADDLE_RAW1"):
        row = snap["data"]["rows"][k]
        assert row["index_status"] == "indexed"
        assert row["semantic_verified"] is True
        assert row["semantic_compatibility_mode"] == "verified"
