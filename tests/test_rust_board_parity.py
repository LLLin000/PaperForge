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
