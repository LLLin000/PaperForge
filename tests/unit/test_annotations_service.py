"""Unit tests for Commit 2B: non-destructive sidecar PDF annotations, OCR binding, and DB persistence."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path

from paperforge.cli import main as cli_main
from paperforge.memory.builder import build_for_keys
from paperforge.memory.db import get_connection, get_memory_db_path
from paperforge.memory.permanent import read_all_reading_notes
from paperforge.services.annotations_service import (
    add_annotation,
    delete_annotation,
    get_paper_pdf_context,
    list_annotations,
    promote_to_reading_log,
    update_annotation,
)
from tests.conftest import canonical_test_config


def _setup_annotated_paper_vault(tmp_path: Path, *, key: str = "ANNKEY01"):
    import pymupdf

    vault = tmp_path / "vault"
    vault.mkdir()
    canonical_test_config(vault, system_dir=".paperforge")

    pf = vault / ".paperforge"
    ws = vault / "Resources" / "Literature" / "Ortho" / f"{key} - Sample ACL Study"
    ws.mkdir(parents=True)
    (ws / f"{key}.md").write_text("---\ntitle: Sample ACL Study\n---\n", encoding="utf-8")

    zot_storage = pf / "Zotero" / "storage" / "AT01"
    zot_storage.mkdir(parents=True)
    pdf_path = zot_storage / "study.pdf"
    with pymupdf.open() as doc:
        p1 = doc.new_page(width=600, height=800)
        p1.insert_text((72, 120), "ACL graft tunnel widening was lower in group A.")
        p1.draw_rect(pymupdf.Rect(60, 300, 500, 600), color=(0, 0, 1), fill=(0.9, 0.9, 1.0))
        doc.save(pdf_path)

    idx_path = pf / "indexes" / "formal-library.json"
    idx_path.parent.mkdir(parents=True, exist_ok=True)
    idx_path.write_text(
        json.dumps(
            {
                "version": 1,
                "items": [
                    {
                        "zotero_key": key,
                        "citation_key": "lin2026acl",
                        "domain": "Ortho",
                        "title": "Sample ACL Study",
                        "authors": ["Lin"],
                        "first_author": "Lin",
                        "year": "2026",
                        "journal": "AJSM",
                        "has_pdf": True,
                        "pdf_path": "storage:AT01/study.pdf",
                        "paper_root": f"Resources/Literature/Ortho/{key} - Sample ACL Study/",
                        "main_note_path": f"Resources/Literature/Ortho/{key} - Sample ACL Study/{key}.md",
                        "note_path": f"Resources/Literature/Ortho/{key} - Sample ACL Study/{key}.md",
                    }
                ],
            }
        ),
        encoding="utf-8",
    )

    # Seed V3 OCR artifacts for spatial binding
    ocr_dir = pf / "ocr" / key
    (ocr_dir / "structure").mkdir(parents=True)
    (ocr_dir / "index").mkdir(parents=True)
    blocks = [
        {
            "block_id": "blk_p1_001",
            "page": 1,
            "page_width": 600,
            "page_height": 800,
            "bbox": [60, 80, 540, 180],
            "role": "body_paragraph",
            "text": "ACL graft tunnel widening was lower in group A.",
        },
        {
            "block_id": "blk_p1_fig1",
            "page": 1,
            "page_width": 600,
            "page_height": 800,
            "bbox": [60, 300, 500, 600],
            "role": "figure_image",
            "text": "",
        },
    ]
    (ocr_dir / "structure" / "blocks.structured.jsonl").write_text(
        "\n".join(json.dumps(b) for b in blocks) + "\n",
        encoding="utf-8",
    )
    (ocr_dir / "index" / "structure-tree.json").write_text(
        json.dumps(
            {
                "paper_id": key,
                "nodes": [
                    {
                        "node_id": "sec:results",
                        "title": "Results",
                        "level": 1,
                        "own_block_ids": [],
                        "subtree_block_ids": ["blk_p1_001", "blk_p1_fig1"],
                        "children": [
                            {
                                "node_id": "sec:subgroup",
                                "title": "Tunnel Widening",
                                "level": 2,
                                "own_block_ids": ["blk_p1_001", "blk_p1_fig1"],
                                "subtree_block_ids": ["blk_p1_001", "blk_p1_fig1"],
                                "children": [],
                            }
                        ],
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    (ocr_dir / "structure" / "figure_inventory.json").write_text(
        json.dumps(
            {
                "matched_figures": [
                    {
                        "figure_id": "figure_001",
                        "page": 1,
                        "cluster_bbox": [60, 300, 500, 600],
                        "associated_text_block_ids": ["blk_p1_fig1"],
                    }
                ]
            }
        ),
        encoding="utf-8",
    )
    return vault, ws, pdf_path


def test_annotations_lifecycle_area_crop_ocr_binding_and_pdf_immutability(
    tmp_path: Path,
) -> None:
    vault, ws, pdf_path = _setup_annotated_paper_vault(tmp_path)
    original_sha = hashlib.sha256(pdf_path.read_bytes()).hexdigest()

    ctx = get_paper_pdf_context(vault, "ANNKEY01")
    assert ctx["page_count"] == 1
    assert ctx["pdf_sha256"] == original_sha

    # 1. Text highlight -> binds V3 block_id + section_path
    h = add_annotation(
        vault,
        "ANNKEY01",
        page=1,
        rects=[[0.15, 0.12, 0.70, 0.18]],
        kind="highlight",
        color="yellow",
        intent="evidence",
        exact_text="ACL graft tunnel widening was lower in group A.",
        comment="Primary outcome evidence",
    )
    assert h["block_id"] == "blk_p1_001"
    assert h["section_path"] == "Results > Tunnel Widening"
    assert h["provenance_status"] == "verified"

    # 2. Area crop -> saves JPG asset inside <workspace>/assets/ + binds figure_id
    a = add_annotation(
        vault,
        "ANNKEY01",
        page=1,
        rects=[[0.12, 0.40, 0.80, 0.72]],
        kind="area",
        color="blue",
        intent="question",
        comment="Check error bar definition",
    )
    assert a["figure_id"] == "figure_001"
    assert a["crop_asset_rel"].endswith(".jpg")
    assert (vault / a["crop_asset_rel"]).exists()
    assert a["embed_wikilink"].startswith("![[ANNKEY01_ann_")

    # Source PDF bytes MUST remain byte-identical!
    assert hashlib.sha256(pdf_path.read_bytes()).hexdigest() == original_sha

    # 3. Update & Delete
    upd = update_annotation(vault, "ANNKEY01", h["ann_id"], intent="quote", comment="Updated")
    assert upd["intent"] == "quote"
    assert upd["comment"] == "Updated"
    assert len(list_annotations(vault, "ANNKEY01")) == 2

    # 4. Promote to reading-log.jsonl
    promoted = promote_to_reading_log(vault, "ANNKEY01", h["ann_id"], usage="primary_outcome", project="ACLReview")
    assert promoted["promoted"] is True
    notes = read_all_reading_notes(vault)
    assert len(notes) == 1
    assert notes[0]["paper_id"] == "ANNKEY01"
    assert notes[0]["project"] == "ACLReview"

    # 5. DB rebuild ingests annotations from workspace annotations.jsonl
    build_res = build_for_keys(vault)
    assert build_res["papers_indexed"] == 1
    conn = get_connection(get_memory_db_path(vault), read_only=True)
    try:
        rows = conn.execute("SELECT ann_id, intent, figure_id FROM paper_annotations ORDER BY page").fetchall()
        assert len(rows) == 2
        assert any(r["figure_id"] == "figure_001" for r in rows)
    finally:
        conn.close()

    # 6. Deleting an annotation removes it from list and live DB
    delete_annotation(vault, "ANNKEY01", a["ann_id"])
    remaining = list_annotations(vault, "ANNKEY01")
    assert len(remaining) == 1
    assert remaining[0]["ann_id"] == h["ann_id"]

    # 7. Mutating PDF flags provenance_status == "changed"
    pdf_path.write_bytes(pdf_path.read_bytes() + b"\n%modified")
    changed = list_annotations(vault, "ANNKEY01")
    assert changed[0]["provenance_status"] == "changed"


def test_annotations_cli_json_roundtrip(tmp_path: Path, capsys) -> None:
    vault, _, _ = _setup_annotated_paper_vault(tmp_path, key="CLIANN01")

    rc = cli_main(
        [
            "--vault",
            str(vault),
            "annotations",
            "add",
            "CLIANN01",
            "--page",
            "1",
            "--rects-json",
            "[[0.15, 0.12, 0.7, 0.18]]",
            "--intent",
            "method",
            "--exact-text",
            "Sample text",
            "--json",
        ]
    )
    assert rc == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["ok"] is True
    ann_id = payload["data"]["ann_id"]

    rc2 = cli_main(["--vault", str(vault), "annotations", "list", "CLIANN01", "--json"])
    assert rc2 == 0
    listed = json.loads(capsys.readouterr().out)
    assert listed["ok"] is True
    assert listed["data"]["annotations"][0]["ann_id"] == ann_id

    ft_path = vault / ".paperforge" / "ocr" / "CLIANN01" / ("full" + "text.md")
    ft_path.parent.mkdir(parents=True, exist_ok=True)
    ft_path.write_text("# Internal OCR Preview\nLine 2\n", encoding="utf-8")
    rc3 = cli_main(["--vault", str(vault), "annotations", "fulltext-preview", "CLIANN01", "--json"])
    assert rc3 == 0
    prev = json.loads(capsys.readouterr().out)
    assert prev["ok"] is True
    assert "Internal OCR Preview" in prev["data"]["content"]
    assert prev["data"]["total_lines"] == 2


def test_markup_kinds_style_json_and_sqlite_persistence(tmp_path: Path, capsys) -> None:
    vault, _, _ = _setup_annotated_paper_vault(tmp_path, key="MKANN01")

    u = add_annotation(
        vault,
        "MKANN01",
        page=1,
        rects=[[0.1, 0.2, 0.6, 0.24]],
        kind="underline",
        color="pink",
        exact_text="Key result under test",
    )
    assert u["kind"] == "underline"
    assert u["color"] == "pink"

    arr = add_annotation(
        vault,
        "MKANN01",
        page=1,
        rects=[[0.2, 0.3, 0.5, 0.45]],
        kind="shape",
        color="red",
        style={"shape_type": "arrow", "stroke_color": "#d64545", "stroke_width": 2.5},
    )
    assert arr["style"]["shape_type"] == "arrow"

    ink = add_annotation(
        vault,
        "MKANN01",
        page=1,
        rects=[[0.15, 0.5, 0.45, 0.62]],
        kind="ink",
        color="ink",
        style={"points": [[0.15, 0.5], [0.3, 0.55], [0.45, 0.62]], "stroke_width": 2.0},
    )
    assert ink["kind"] == "ink"
    assert len(ink["style"]["points"]) == 3

    tb = add_annotation(
        vault,
        "MKANN01",
        page=1,
        rects=[[0.5, 0.7, 0.85, 0.78]],
        kind="textbox",
        color="transparent",
        comment="Check sample size",
        style={"font_size": 14, "stroke_color": "#5b45c9"},
    )
    assert tb["kind"] == "textbox"
    assert tb["style"]["font_size"] == 14

    upd = update_annotation(
        vault,
        "MKANN01",
        tb["ann_id"],
        rects=[[0.52, 0.72, 0.88, 0.8]],
        style={"font_size": 16},
    )
    assert upd["rects"] == [[0.52, 0.72, 0.88, 0.8]]
    assert upd["style"]["font_size"] == 16
    assert upd["style"]["stroke_color"] == "#5b45c9"

    build_for_keys(vault)
    conn = get_connection(get_memory_db_path(vault), read_only=True)
    try:
        rows = conn.execute(
            "SELECT ann_id, kind, style_json FROM paper_annotations WHERE paper_id = ?",
            ("MKANN01",),
        ).fetchall()
        by_id = {r["ann_id"]: json.loads(r["style_json"]) for r in rows}
        assert by_id[arr["ann_id"]]["shape_type"] == "arrow"
        assert by_id[tb["ann_id"]]["font_size"] == 16
    finally:
        conn.close()

    rc = cli_main(
        [
            "--vault",
            str(vault),
            "annotations",
            "add",
            "MKANN01",
            "--page",
            "1",
            "--rects-json",
            "[[0.12, 0.14, 0.42, 0.24]]",
            "--kind",
            "shape",
            "--color",
            "blue",
            "--style-json",
            '{"shape_type": "rect", "stroke_width": 3}',
            "--json",
        ]
    )
    assert rc == 0
    cli_payload = json.loads(capsys.readouterr().out)
    assert cli_payload["ok"] is True
    assert cli_payload["data"]["style"]["shape_type"] == "rect"


def test_corrupt_partial_and_invalid_utf8_lines_preserve_valid_annotations(tmp_path: Path, caplog) -> None:
    import logging

    vault, ws, _pdf = _setup_annotated_paper_vault(tmp_path, key="CORRUPT01")
    jsonl = ws / "annotations.jsonl"
    first = add_annotation(vault, "CORRUPT01", page=1, rects=[[0.1, 0.2, 0.5, 0.3]], exact_text="before corrupt")
    with jsonl.open("ab") as fh:
        fh.write(b'{"op":"add","ann_id":"ann_trunc","record":{"ann_id":"ann_trunc"\n')
        fh.write(b"\xff\xfe invalid utf8 line\n")
        fh.write(b"not json at all\n")
    second = add_annotation(vault, "CORRUPT01", page=1, rects=[[0.1, 0.4, 0.5, 0.5]], exact_text="after corrupt")
    with caplog.at_level(logging.WARNING, logger="paperforge.services.annotations_service"):
        listed = list_annotations(vault, "CORRUPT01")
    assert {a["ann_id"] for a in listed} == {first["ann_id"], second["ann_id"]}
    assert "annotations.jsonl" in caplog.text
    assert "line=" in caplog.text
    assert "corrupt_count=" in caplog.text


def test_partial_tail_without_newline_is_separated_on_append(tmp_path: Path) -> None:
    vault, ws, _pdf = _setup_annotated_paper_vault(tmp_path, key="PARTIAL01")
    jsonl = ws / "annotations.jsonl"
    first = add_annotation(vault, "PARTIAL01", page=1, rects=[[0.1, 0.2, 0.5, 0.3]], exact_text="first")
    partial = b'{"op":"add","ann_id":"ann_partial","record":{"ann_id":"ann_partial"'
    with jsonl.open("ab") as fh:
        fh.write(partial)
    second = add_annotation(vault, "PARTIAL01", page=1, rects=[[0.1, 0.4, 0.5, 0.5]], exact_text="second")
    lines = jsonl.read_bytes().splitlines()
    assert lines[-2] == partial
    assert json.loads(lines[-1])["record"]["ann_id"] == second["ann_id"]
    assert {a["ann_id"] for a in list_annotations(vault, "PARTIAL01")} == {first["ann_id"], second["ann_id"]}
    # Same guard on the update path (replays first, then appends).
    with jsonl.open("ab") as fh:
        fh.write(partial)
    update_annotation(vault, "PARTIAL01", first["ann_id"], comment="updated after partial")
    lines = jsonl.read_bytes().splitlines()
    assert lines[-2] == partial
    assert json.loads(lines[-1])["op"] == "update"
    listed = {a["ann_id"]: a for a in list_annotations(vault, "PARTIAL01")}
    assert listed[first["ann_id"]]["comment"] == "updated after partial"
    assert second["ann_id"] in listed


def test_compaction_skips_and_preserves_file_with_corrupt_line(tmp_path: Path, caplog) -> None:
    import logging

    from paperforge.services.annotations_service import _maybe_compact_jsonl_locked, _replay_jsonl_events

    rec = {"ann_id": "ann_keep", "created_at": "2026-01-01T00:00:00Z", "page": 1}
    state = {"ann_keep": rec}
    lines = [json.dumps({"op": "add", "ann_id": "ann_keep", "record": rec})]
    lines += [json.dumps({"op": "delete", "ann_id": f"ann_dead{i}"}) for i in range(120)]
    clean = tmp_path / "clean.jsonl"
    clean.write_text("\n".join(lines) + "\n", encoding="utf-8")
    assert _maybe_compact_jsonl_locked(clean, state) is True
    assert _replay_jsonl_events(clean) == state
    assert len([ln for ln in clean.read_text(encoding="utf-8").splitlines() if ln.strip()]) == 1

    corrupt_lines = lines[:10] + ['{"op":"add","ann_id":"broken"'] + lines[10:]
    corrupt = tmp_path / "corrupt.jsonl"
    corrupt.write_text("\n".join(corrupt_lines) + "\n", encoding="utf-8")
    before = corrupt.read_bytes()
    with caplog.at_level(logging.WARNING, logger="paperforge.services.annotations_service"):
        assert _maybe_compact_jsonl_locked(corrupt, state) is False
    assert corrupt.read_bytes() == before
    assert _replay_jsonl_events(corrupt) == state
    assert "compaction skipped" in caplog.text


def test_all_highlight_colors_and_main_kinds_roundtrip_fresh_calls(tmp_path: Path) -> None:
    vault, _ws, _pdf = _setup_annotated_paper_vault(tmp_path, key="ROUND01")
    created_by_color = {}
    for color in ("yellow", "green", "blue", "pink", "red", "purple"):
        rec = add_annotation(
            vault, "ROUND01", page=1, rects=[[0.1, 0.2, 0.5, 0.3]],
            kind="highlight", color=color, exact_text=f"color {color}",
        )
        created_by_color[color] = rec["ann_id"]
        fresh = {a["ann_id"]: a for a in list_annotations(vault, "ROUND01")}
        assert fresh[rec["ann_id"]]["color"] == color
        assert fresh[rec["ann_id"]]["kind"] == "highlight"
    created_by_kind = {}
    for kind in ("underline", "strikethrough", "area", "textbox", "note"):
        rec = add_annotation(
            vault, "ROUND01", page=1, rects=[[0.1, 0.45, 0.5, 0.6]],
            kind=kind, color="blue", comment=f"kind {kind}",
        )
        created_by_kind[kind] = rec["ann_id"]
        fresh = {a["ann_id"]: a for a in list_annotations(vault, "ROUND01")}
        assert fresh[rec["ann_id"]]["kind"] == kind
    upd = update_annotation(vault, "ROUND01", created_by_color["yellow"], color="purple", comment="recolored")
    assert upd["color"] == "purple"
    fresh = {a["ann_id"]: a for a in list_annotations(vault, "ROUND01")}
    assert fresh[created_by_color["yellow"]]["color"] == "purple"
    delete_annotation(vault, "ROUND01", created_by_kind["note"])
    fresh_ids = {a["ann_id"] for a in list_annotations(vault, "ROUND01")}
    assert created_by_kind["note"] not in fresh_ids
    assert set(created_by_color.values()).issubset(fresh_ids)
    assert set(created_by_kind.values()) - {created_by_kind["note"]} == fresh_ids - set(created_by_color.values())


def test_ocr_derived_rebuild_preserves_annotations_note_and_reading_log(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("PAPERFORGE_OCR_ENGINE", "legacy")
    key = "OCRKEEP1"
    vault, ws, pdf_path = _setup_annotated_paper_vault(tmp_path, key=key)
    seeded = _seed_user_owned_files(vault, ws, key)
    ann, note_path, reading_log = seeded["ann"], seeded["note_path"], seeded["reading_log"]
    before = seeded["before"]
    _seed_legacy_ocr_tree(vault, key)
    _patch_legacy_rebuild_surface(monkeypatch, pdf_path)

    from paperforge.worker.ocr_rebuild import run_derived_rebuild_for_keys

    result = run_derived_rebuild_for_keys(vault, [key], parallel=0)
    assert result["rebuild_count"] == 1, result.get("failure_details")
    # Sync/repair-adjacent real path: memory rebuild re-ingests annotations.
    build_for_keys(vault)
    assert (ws / "annotations.jsonl").read_bytes() == before["annotations"]
    assert note_path.read_bytes() == before["note"]
    assert reading_log.read_bytes() == before["reading_log"]
    assert [a["ann_id"] for a in list_annotations(vault, key)] == [ann["ann_id"]]

# ── OCR-017 / STO-010 residual preservation + fault-injection scenarios ──

_HANDWRITTEN_SUFFIX = b"# Handwritten\r\nkeep byte-identical \xc3\xa9 \xe2\x80\x94 eq. 2\r\ntrailing LF line\n"


def _seed_user_owned_files(vault: Path, ws: Path, key: str) -> dict:
    """Annotation + reading-log entry + handwritten note suffix; snapshot bytes."""
    ann = add_annotation(
        vault, key, page=1, rects=[[0.15, 0.12, 0.7, 0.18]],
        kind="highlight", color="yellow", exact_text="ACL graft tunnel widening was lower in group A.",
        comment="keep me",
    )
    promote_to_reading_log(vault, key, ann["ann_id"], usage="evidence")
    note_path = ws / f"{key}.md"
    note_path.write_bytes(note_path.read_bytes() + _HANDWRITTEN_SUFFIX)
    reading_logs = sorted(vault.rglob("reading-log.jsonl"))
    assert len(reading_logs) == 1
    return {
        "ann": ann,
        "note_path": note_path,
        "reading_log": reading_logs[0],
        "before": {
            "annotations": (ws / "annotations.jsonl").read_bytes(),
            "note": note_path.read_bytes(),
            "reading_log": reading_logs[0].read_bytes(),
        },
    }


def _seed_legacy_ocr_tree(vault: Path, key: str) -> Path:
    ocr_root = vault / ".paperforge" / "ocr" / key
    (ocr_root / "canonical").mkdir(parents=True, exist_ok=True)
    (ocr_root / "raw").mkdir(parents=True, exist_ok=True)
    (ocr_root / "json").mkdir(parents=True, exist_ok=True)
    (ocr_root / "canonical" / "blocks.raw.jsonl").write_text(
        json.dumps({"paper_id": key, "page": 1, "block_id": "p1_b1", "raw_label": "text", "raw_order": 0,
                    "text": "Example text. " * 60, "bbox": [10, 10, 100, 40], "page_width": 600, "page_height": 800}) + "\n",
        encoding="utf-8",
    )
    (ocr_root / "raw" / "source_metadata.json").write_text(json.dumps({"title": "Sample ACL Study"}), encoding="utf-8")
    (ocr_root / "json" / "result.json").write_text("x" * 1200, encoding="utf-8")
    (ocr_root / "index" / "role-index.json").write_text("{}", encoding="utf-8")
    (ocr_root / "meta.json").write_text(
        json.dumps({"zotero_key": key, "page_count": 1, "ocr_status": "done", "source_pdf": "",
                    "span_backfill_version": "2026-07-01.1", "span_visual_container_version": "2026-06-26.6",
                    "span_pdf_fingerprint": "fp-1", "span_backfill_coverage": 1.0}),
        encoding="utf-8",
    )
    return ocr_root


def _patch_legacy_rebuild_surface(monkeypatch, pdf_path: Path) -> None:
    from paperforge.worker.ocr_render import RenderOutput
    monkeypatch.setattr("paperforge.worker.ocr_rebuild._resolve_source_pdf_for_rebuild", lambda *a, **k: pdf_path)
    monkeypatch.setattr("paperforge.worker.ocr_artifacts.compute_pdf_fingerprint", lambda path: "fp-1")
    monkeypatch.setattr("paperforge.worker.ocr_blocks.build_structured_blocks", lambda *a, **k: ([{"page": 1, "block_id": "p1_b1", "role": "body_paragraph", "text": "A"}], {}))
    monkeypatch.setattr("paperforge.worker.ocr_blocks.write_structured_blocks_jsonl", lambda *a, **k: None)
    monkeypatch.setattr("paperforge.worker.ocr_profiles.write_role_span_profiles", lambda *a, **k: None)
    monkeypatch.setattr("paperforge.worker.ocr_metadata.extract_frontmatter_candidates", lambda path: {"title": "Sample ACL Study", "authors_text": None, "doi_candidates": []})
    monkeypatch.setattr("paperforge.worker.ocr_metadata.resolve_metadata", lambda *a, **k: {})
    monkeypatch.setattr("paperforge.worker.ocr_metadata.write_resolved_metadata", lambda *a, **k: None)
    monkeypatch.setattr("paperforge.worker.ocr_figures.build_figure_inventory", lambda *a, **k: {"matched_figures": [], "unmatched_assets": [], "unresolved_clusters": []})
    monkeypatch.setattr("paperforge.worker.ocr_figures.write_back_figure_roles", lambda *a, **k: None)
    monkeypatch.setattr("paperforge.worker.ocr_figures.write_figure_inventory", lambda *a, **k: None)
    monkeypatch.setattr("paperforge.worker.ocr_figure_reader.synthesize_reader_figures", lambda *a, **k: {})
    monkeypatch.setattr("paperforge.worker.ocr_tables.build_table_inventory", lambda *a, **k: {"tables": [], "unmatched_assets": []})
    monkeypatch.setattr("paperforge.worker.ocr_tables.write_back_table_roles", lambda *a, **k: None)
    monkeypatch.setattr("paperforge.worker.ocr_tables.write_table_inventory", lambda *a, **k: None)
    monkeypatch.setattr("paperforge.worker.ocr_render.render_fulltext_markdown", lambda *a, **k: RenderOutput(markdown="", heading_events=[], emitted_block_events=[]))
    monkeypatch.setattr("paperforge.worker.ocr_render.write_render_outputs", lambda *a, meta=None, **k: dict(meta) if meta else {})
    monkeypatch.setattr("paperforge.worker.ocr_health.build_ocr_health", lambda *a, **k: {})
    monkeypatch.setattr("paperforge.worker.ocr_health.build_ocr_raw_integrity_health", lambda *a, **k: {})
    monkeypatch.setattr("paperforge.worker.ocr_health.write_ocr_health", lambda *a, **k: None)
    monkeypatch.setattr("paperforge.worker.ocr_decisions.collect_decisions", lambda *a, **k: [])
    monkeypatch.setattr("paperforge.worker.ocr_decisions.write_decision_log", lambda *a, **k: None)
    monkeypatch.setattr("paperforge.worker.ocr_index.build_role_indexes", lambda *a, **k: {})
    monkeypatch.setattr("paperforge.worker.ocr_index.write_role_index", lambda *a, **k: None)
    monkeypatch.setattr("paperforge.worker.ocr.validate_ocr_meta", lambda *a, **k: ("done", ""))


def _patch_redo_gates(monkeypatch) -> None:
    """Neutralize redo's environment gates/downstream refreshes; the
    transaction itself (snapshot/mutate/rollback) stays fully real."""
    from paperforge.worker import ocr as ocr_mod

    monkeypatch.setattr(ocr_mod, "_source_issue_safe", lambda *a, **k: "")
    monkeypatch.setattr(ocr_mod, "require_free_space", lambda *a, **k: None)
    monkeypatch.setattr(ocr_mod, "_sync_ocr_catalog_best_effort", lambda *a, **k: None)
    monkeypatch.setattr(ocr_mod, "refresh_index_entry", lambda *a, **k: True)


def _seed_redo_paper_dir(vault: Path, key: str) -> Path:
    paper_dir = vault / ".paperforge" / "ocr" / key
    paper_dir.mkdir(parents=True, exist_ok=True)
    (paper_dir / "meta.json").write_text(
        json.dumps({"zotero_key": key, "ocr_status": "done", "page_count": 1}), encoding="utf-8"
    )
    (paper_dir / "marker.txt").write_text("original", encoding="utf-8")
    return paper_dir


def test_ocr_redo_failure_rolls_back_note_annotations_and_reading_log(tmp_path: Path, monkeypatch) -> None:
    from paperforge.worker import ocr as ocr_mod

    key = "OCRFAIL1"
    vault, ws, _pdf = _setup_annotated_paper_vault(tmp_path, key=key)
    seeded = _seed_user_owned_files(vault, ws, key)
    ann, note_path, reading_log = seeded["ann"], seeded["note_path"], seeded["reading_log"]
    before = seeded["before"]
    paper_dir = _seed_redo_paper_dir(vault, key)
    fulltext_path = ws / "fulltext.md"
    fulltext_before = b"# Fulltext v1\r\noriginal \xc3\xa9\n"
    fulltext_path.write_bytes(fulltext_before)

    _patch_redo_gates(monkeypatch)

    def _exploding_run_ocr(_vault, **_kw):
        # Mutate phase already deleted the OCR dir and rewrote the note as
        # pending; leave half-written replacement output, then blow up.
        paper_dir.mkdir(parents=True, exist_ok=True)
        (paper_dir / "marker.txt").write_text("partial-new", encoding="utf-8")
        raise RuntimeError("injected redo failure")

    monkeypatch.setattr(ocr_mod, "run_ocr", _exploding_run_ocr)
    outcome = ocr_mod._redo_one_paper_transaction(
        vault, key, note_path,
        ocr_root=paper_dir.parent, lit_root=ws.parent, paths={"ocr": paper_dir.parent},
    )
    assert outcome == "failed"
    # Transaction rollback: OCR dir + workspace fulltext restored...
    assert (paper_dir / "marker.txt").read_text(encoding="utf-8") == "original"
    assert json.loads((paper_dir / "meta.json").read_text(encoding="utf-8"))["ocr_status"] == "done"
    assert fulltext_path.read_bytes() == fulltext_before
    # ...and every user-owned file byte-identical (CRLF/LF mix included).
    assert note_path.read_bytes() == before["note"]
    assert (ws / "annotations.jsonl").read_bytes() == before["annotations"]
    assert reading_log.read_bytes() == before["reading_log"]
    assert [a["ann_id"] for a in list_annotations(vault, key)] == [ann["ann_id"]]


def test_ocr_redo_success_preserves_annotations_reading_log_and_handwritten_body(tmp_path: Path, monkeypatch) -> None:
    from paperforge.worker import ocr as ocr_mod

    key = "OCRREDO1"
    vault, ws, _pdf = _setup_annotated_paper_vault(tmp_path, key=key)
    seeded = _seed_user_owned_files(vault, ws, key)
    ann, note_path, reading_log = seeded["ann"], seeded["note_path"], seeded["reading_log"]
    before = seeded["before"]
    paper_dir = _seed_redo_paper_dir(vault, key)

    _patch_redo_gates(monkeypatch)
    monkeypatch.setattr(ocr_mod, "validate_ocr_meta", lambda *a, **k: ("done", ""))

    def _fake_run_ocr(_vault, **_kw):
        paper_dir.mkdir(parents=True, exist_ok=True)
        (paper_dir / "marker.txt").write_text("replacement", encoding="utf-8")
        (paper_dir / "meta.json").write_text(
            json.dumps({"zotero_key": key, "ocr_status": "done", "page_count": 1}), encoding="utf-8"
        )
        return 0

    monkeypatch.setattr(ocr_mod, "run_ocr", _fake_run_ocr)
    outcome = ocr_mod._redo_one_paper_transaction(
        vault, key, note_path,
        ocr_root=paper_dir.parent, lit_root=ws.parent, paths={"ocr": paper_dir.parent},
    )
    assert outcome == "success"
    assert (paper_dir / "marker.txt").read_text(encoding="utf-8") == "replacement"
    # Sidecar + reading log are never touched by redo, success or failure.
    assert (ws / "annotations.jsonl").read_bytes() == before["annotations"]
    assert reading_log.read_bytes() == before["reading_log"]
    # The note legitimately gets its OCR frontmatter fields rewritten on
    # commit, but the handwritten body must survive intact.
    note_text = note_path.read_text(encoding="utf-8")
    assert "keep byte-identical é — eq. 2" in note_text
    assert "trailing LF line" in note_text
    assert 'ocr_status: "done"' in note_text
    assert [a["ann_id"] for a in list_annotations(vault, key)] == [ann["ann_id"]]


def test_ocr_derived_rebuild_failure_restores_snapshot_and_preserves_user_files(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("PAPERFORGE_OCR_ENGINE", "legacy")
    key = "OCRFAIL2"
    vault, ws, pdf_path = _setup_annotated_paper_vault(tmp_path, key=key)
    seeded = _seed_user_owned_files(vault, ws, key)
    ann, note_path, reading_log = seeded["ann"], seeded["note_path"], seeded["reading_log"]
    before = seeded["before"]
    ocr_root = _seed_legacy_ocr_tree(vault, key)
    before_meta = (ocr_root / "meta.json").read_bytes()
    before_result = (ocr_root / "json" / "result.json").read_bytes()
    _patch_legacy_rebuild_surface(monkeypatch, pdf_path)

    def _exploding_write_render_outputs(*_a, **_k):
        # Phase 4 runs after earlier phases overwrote derived artifacts;
        # corrupt snapshot-covered files, then fail mid-rebuild.
        (ocr_root / "meta.json").write_text("corrupted mid-rebuild", encoding="utf-8")
        (ocr_root / "json" / "result.json").unlink()
        raise RuntimeError("injected rebuild failure")

    monkeypatch.setattr("paperforge.worker.ocr_render.write_render_outputs", _exploding_write_render_outputs)

    from paperforge.worker.ocr_rebuild import run_derived_rebuild_for_keys

    result = run_derived_rebuild_for_keys(vault, [key], parallel=0)
    assert result["rebuild_count"] == 0, result
    assert result["failed_keys"] == [key], result
    # Snapshot rollback restored the previous derived version untouched.
    assert (ocr_root / "meta.json").read_bytes() == before_meta
    assert (ocr_root / "json" / "result.json").read_bytes() == before_result
    assert not list(ocr_root.glob(".rebuild-txn-*"))
    # User-owned files were never part of the rebuild surface.
    assert (ws / "annotations.jsonl").read_bytes() == before["annotations"]
    assert note_path.read_bytes() == before["note"]
    assert reading_log.read_bytes() == before["reading_log"]
    assert [a["ann_id"] for a in list_annotations(vault, key)] == [ann["ann_id"]]
