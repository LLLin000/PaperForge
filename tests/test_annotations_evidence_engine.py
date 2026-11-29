"""Tests for the evidence verification engine, Chinese UTF-8 stdio, anchors, and on-demand PDF vision."""

from __future__ import annotations

import base64
import json
import os
import subprocess
import sys
from pathlib import Path

from paperforge.commands.read import _read_full_or_pages
from paperforge.services.annotations_service import (
    agent_apply_annotations,
    list_annotations,
)
from paperforge.services.pdf_grounding import ground_target_in_pdf
from paperforge.services.pdf_vision import render_pdf_region_for_agent
from paperforge.worker.asset_index import atomic_write_index
from tests.conftest import canonical_test_config


def _seed_evidence_vault(
    tmp_path: Path,
    key: str = "EVD00001",
    *,
    with_ocr: bool = True,
) -> tuple[Path, Path]:
    import pymupdf

    vault = tmp_path / "vault"
    vault.mkdir(parents=True, exist_ok=True)
    canonical_test_config(vault, system_dir=".paperforge")
    pf = vault / ".paperforge"
    ws = vault / "Resources" / "Literature" / "Med" / f"{key} - Evidence Test"
    ws.mkdir(parents=True, exist_ok=True)
    (ws / f"{key}.md").write_text(f'---\nzotero_key: "{key}"\n---\n', encoding="utf-8")

    zot_st = pf / "Zotero" / "storage" / "EV1"
    zot_st.mkdir(parents=True, exist_ok=True)
    pdf_path = zot_st / "paper.pdf"

    with pymupdf.open() as doc:
        p1 = doc.new_page(width=600, height=800)
        p1.insert_text(
            (60, 100),
            "Abstract: Diagnostic model validation AUC reached 0.808 in 60 patients.",
            fontsize=11,
        )
        p1.insert_text(
            (60, 180),
            "The combined model was not statistically significant (p=0.37).",
            fontsize=11,
        )
        p2 = doc.new_page(width=600, height=800)
        p2.insert_text(
            (60, 100),
            "Methods: Supraspinatus tendon tears included 60 validation subjects.",
            fontsize=11,
        )
        p2.insert_text(
            (60, 180),
            "The combined model was not statistically significant (p=0.37).",
            fontsize=11,
        )
        p2.insert_text(
            (60, 260),
            "Table 1 Baseline characteristics showed 62 validation patients and infraspinatus.",
            fontsize=11,
        )
        doc.save(pdf_path)

    atomic_write_index(
        pf / "indexes" / "formal-library.json",
        {
            "version": 1,
            "items": [
                {
                    "zotero_key": key,
                    "title": "Rotator Cuff Evidence Test",
                    "domain": "Med",
                    "has_pdf": True,
                    "pdf_path": "storage:EV1/paper.pdf",
                    "paper_root": f"Resources/Literature/Med/{key} - Evidence Test/",
                    "main_note_path": f"Resources/Literature/Med/{key} - Evidence Test/{key}.md",
                    "note_path": f"Resources/Literature/Med/{key} - Evidence Test/{key}.md",
                }
            ],
        },
    )

    if with_ocr:
        ocr_dir = pf / "ocr" / key
        ocr_struct = ocr_dir / "structure"
        ocr_assets = ocr_dir / "assets"
        ocr_struct.mkdir(parents=True, exist_ok=True)
        ocr_assets.mkdir(parents=True, exist_ok=True)
        (ocr_dir / "fulltext.md").write_text(
            "# Abstract\nDiagnostic model validation AUC reached 0.808 in 60 patients.\n",
            encoding="utf-8",
        )
        blocks = [
            {
                "block_id": "p1_b001",
                "page": 1,
                "page_width": 600,
                "page_height": 800,
                "bbox": [55, 85, 520, 120],
                "section_path": "Abstract",
                "text": "Diagnostic model validation AUC reached 0.808 in 60 patients.",
            },
            {
                "block_id": "p1_b002",
                "page": 1,
                "page_width": 600,
                "page_height": 800,
                "bbox": [55, 165, 520, 200],
                "section_path": "Abstract",
                "text": "The combined model was not statistically significant (p=0.37).",
            },
            {
                "block_id": "p2_b001",
                "page": 2,
                "page_width": 600,
                "page_height": 800,
                "bbox": [55, 85, 520, 120],
                "section_path": "Methods",
                "text": "Methods: Supraspinatus tendon tears included 60 validation subjects.",
            },
            {
                "block_id": "p2_b002",
                "page": 2,
                "page_width": 600,
                "page_height": 800,
                "bbox": [55, 165, 520, 200],
                "section_path": "Results",
                "text": "The combined model was not statistically significant (p=0.37).",
            },
            {
                "block_id": "p2_b003",
                "page": 2,
                "page_width": 600,
                "page_height": 800,
                "bbox": [55, 245, 540, 285],
                "section_path": "Results > Table 1",
                "text": "Table 1 Baseline characteristics showed 62 validation patients and infraspinatus.",
            },
        ]
        (ocr_struct / "blocks.structured.jsonl").write_text(
            "\n".join(json.dumps(b) for b in blocks) + "\n",
            encoding="utf-8",
        )
        # Seed a real PNG crop asset for table_001
        import pymupdf

        crop_path = ocr_assets / "table_001.png"
        with pymupdf.open(pdf_path) as doc:
            pix = doc[1].get_pixmap(clip=pymupdf.Rect(55, 245, 540, 285), dpi=120)
            pix.save(str(crop_path))
        (ocr_struct / "table_inventory.json").write_text(
            json.dumps(
                {
                    "matched_tables": [
                        {
                            "table_id": "table_001",
                            "label": "Table 1",
                            "page": 2,
                            "bbox": [55, 245, 540, 285],
                            "page_width": 600,
                            "page_height": 800,
                            "caption": "Table 1 Baseline characteristics showed 62 validation patients.",
                            "crop_path": "assets/table_001.png",
                        }
                    ]
                }
            ),
            encoding="utf-8",
        )

    return vault, pdf_path


def test_cli_chinese_utf8_stdin_roundtrip_without_parent_pythonutf8(tmp_path: Path) -> None:
    """Real CLI subprocess must accept Chinese UTF-8 JSON on stdin even when PYTHONUTF8 is stripped."""
    vault, _ = _seed_evidence_vault(tmp_path, with_ocr=True)
    payload = {
        "lens": "critique",
        "items": [
            {
                "anchor_id": "p1_b001",
                "quote": "Diagnostic model validation AUC reached 0.808 in 60 patients.",
                "comment": "作者报告摘要验证集 AUC 为 0.808（60 例），需与正文及 Table 1 的 62 例逐项核对。",
                "color": "red",
            }
        ],
    }
    clean_env = dict(os.environ)
    clean_env.pop("PYTHONUTF8", None)
    clean_env.pop("PYTHONIOENCODING", None)

    proc = subprocess.run(
        [
            sys.executable,
            "-m",
            "paperforge",
            "--vault",
            str(vault),
            "annotations",
            "agent-apply",
            "EVD00001",
            "--input",
            "-",
            "--strict",
            "--json",
        ],
        input=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        capture_output=True,
        env=clean_env,
        check=False,
    )
    assert proc.returncode == 0, f"stderr={proc.stderr.decode('utf-8', 'replace')}"
    out = json.loads(proc.stdout.decode("utf-8"))
    assert out["ok"] is True
    assert out["data"]["created_count"] == 1

    saved = list_annotations(vault, "EVD00001")
    assert len(saved) == 1
    assert "作者报告摘要验证集 AUC 为 0.808（60 例）" in saved[0]["comment"]


def test_dry_run_strict_preverification_detects_exact_ambiguous_unmatched_without_writing(
    tmp_path: Path,
) -> None:
    vault, _ = _seed_evidence_vault(tmp_path, with_ocr=True)
    res = agent_apply_annotations(
        vault,
        "EVD00001",
        [
            {
                "anchor_id": "p1_b001",
                "quote": "Diagnostic model validation AUC reached 0.808",
                "comment": "精确块锚点验证通过，且应返回 resolved anchor_id 与页码。",
                "color": "purple",
            },
            {
                "quote": "The combined model was not statistically significant (p=0.37).",
                "comment": "该句同时出现于第 1 页与第 2 页，未给 page_hint 时应被 strict 判定为歧义。",
                "color": "yellow",
            },
            {
                "quote": "Completely fabricated non-existent sentence 999.",
                "comment": "找不到原文时在 strict 模式下必须被拒绝而非乱画高亮。",
                "color": "red",
            },
        ],
        lens="critique",
        dry_run=True,
        strict=True,
    )
    assert res["dry_run"] is True
    assert res["verified_count"] == 1
    assert res["rejected_count"] == 2
    assert res["staged"][0]["anchor_id"] == "p1_b001"
    assert res["staged"][0]["page"] == 1
    reasons = {r["index"]: r for r in res["rejected"]}
    assert reasons[1]["reason"] == "ambiguous"
    assert len(reasons[1]["candidates"]) >= 2
    assert reasons[2]["reason"] == "unmatched"

    # Zero sidecar writes happened during dry_run
    assert list_annotations(vault, "EVD00001") == []


def test_anchor_id_works_on_native_pdf_without_ocr(tmp_path: Path) -> None:
    vault, pdf_path = _seed_evidence_vault(tmp_path, with_ocr=False)
    read_out, err = _read_full_or_pages(vault, "EVD00001", pages_spec="1-2", with_anchors=True)
    assert err is None and read_out is not None
    assert read_out["reading_mode"] == "native_pdf"
    assert "[p.1·p1_b000]" in read_out["content"]
    assert "[p.2·p2_b000]" in read_out["content"]

    grounded = ground_target_in_pdf(
        vault,
        "EVD00001",
        pdf_path,
        anchor_id="p2_b000",
        strict_verify=True,
    )
    assert grounded["status"] == "exact"
    assert grounded["page"] == 2
    assert grounded["anchor_id"] == "p2_b000"


def test_read_anchors_ocr_and_linked_anchors_and_visual_annotations(tmp_path: Path) -> None:
    vault, _ = _seed_evidence_vault(tmp_path, with_ocr=True)
    read_out, err = _read_full_or_pages(vault, "EVD00001", with_anchors=True)
    assert err is None and read_out is not None
    assert read_out["reading_mode"] == "ocr_structured"
    assert "[p.1·p1_b001]" in read_out["content"]
    assert any(obj["id"] == "table_001" for obj in read_out["objects"])

    res = agent_apply_annotations(
        vault,
        "EVD00001",
        [
            {
                "anchor_id": "p2_b001",
                "quote": "Supraspinatus tendon tears included 60 validation subjects.",
                "comment": "跨章节矛盾：Methods 报告 60 例冈上肌，而 Table 1 写 62 例且涉及冈下肌，保留双方原文。",
                "color": "red",
                "linked_anchors": [
                    {
                        "anchor_id": "p2_b003",
                        "quote": "Table 1 Baseline characteristics showed 62 validation patients and infraspinatus.",
                        "label": "Table 1 (n=62)",
                    }
                ],
            },
            {
                "anchor_id": "p1_b001",
                "kind": "visual",
                "visual_placement": "inline",
                "comment": "```mermaid\nflowchart LR\n  A[Diagnostic Cohort] --> B[Validation AUC 0.808]\n```",
                "color": "blue",
            },
        ],
        lens="critique",
        strict=True,
    )
    assert res["created_count"] == 2
    saved = list_annotations(vault, "EVD00001")
    assert len(saved) == 2

    linked_item = next(a for a in saved if a["kind"] != "visual")
    assert linked_item["block_id"] == "p2_b001"
    assert linked_item["style"]["verification_status"] == "exact"
    links = linked_item["style"]["linked_anchors"]
    assert len(links) == 1
    assert links[0]["page"] == 2
    assert links[0]["anchor_id"] == "p2_b003"
    assert links[0]["label"] == "Table 1 (n=62)"

    visual_item = next(a for a in saved if a["kind"] == "visual")
    assert visual_item["style"]["visual_placement"] == "inline"
    assert "flowchart LR" in visual_item["comment"]


def test_render_pdf_region_for_agent_crop_and_native_bbox(tmp_path: Path) -> None:
    vault, _ = _seed_evidence_vault(tmp_path, with_ocr=True)

    obj_view = render_pdf_region_for_agent(vault, "EVD00001", object_id="table_001")
    assert obj_view["source"] == "ocr_crop"
    assert obj_view["object_id"] == "table_001"
    assert obj_view["page"] == 2
    raw_crop = base64.b64decode(obj_view["base64_png"])
    assert raw_crop.startswith(b"\x89PNG\r\n\x1a\n")

    bbox_view = render_pdf_region_for_agent(
        vault,
        "EVD00001",
        page=1,
        bbox=[0.05, 0.05, 0.95, 0.35],
        dpi=120,
        max_edge_px=800,
    )
    assert bbox_view["source"] == "pdf_render"
    assert bbox_view["page"] == 1
    assert bbox_view["width"] <= 800 and bbox_view["height"] <= 800
    raw_render = base64.b64decode(bbox_view["base64_png"])
    assert raw_render.startswith(b"\x89PNG\r\n\x1a\n")


def test_vnext_numeric_block_ids_and_matched_assets_inventory(tmp_path: Path) -> None:
    vault, pdf_path = _seed_evidence_vault(tmp_path, with_ocr=True)
    ocr_struct = vault / ".paperforge" / "ocr" / "EVD00001" / "structure"
    # Overwrite with vnext schema: numeric per-page block_ids, matched_assets figure, tables[].asset_bbox
    blocks = [
        {
            "block_id": 0,
            "page": 1,
            "page_width": 600,
            "page_height": 800,
            "bbox": [55, 85, 520, 120],
            "section_path": "Abstract",
            "text": "Diagnostic model validation AUC reached 0.808 in 60 patients.",
        },
        {
            "block_id": 0,
            "page": 2,
            "page_width": 600,
            "page_height": 800,
            "bbox": [55, 85, 520, 120],
            "section_path": "Methods",
            "text": "Methods: Supraspinatus tendon tears included 60 validation subjects.",
        },
    ]
    (ocr_struct / "blocks.structured.jsonl").write_text(
        "\n".join(json.dumps(b) for b in blocks) + "\n", encoding="utf-8"
    )
    (ocr_struct / "figure_inventory.json").write_text(
        json.dumps(
            {
                "pipeline_mode": "vnext",
                "matched_figures": [
                    {
                        "figure_id": "figure_001",
                        "figure_number": 1,
                        "page": 1,
                        "text": "Fig. 1. Diagnostic workflow.",
                        "matched_assets": [
                            {"block_id": 15, "bbox": [60, 80, 520, 220], "page": 1}
                        ],
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    (ocr_struct / "table_inventory.json").write_text(
        json.dumps(
            {
                "tables": [
                    {
                        "table_number": 1,
                        "page": 2,
                        "caption_text": "Table 1 Baseline characteristics showed 62 validation patients.",
                        "asset_bbox": [55, 240, 540, 310],
                    }
                ]
            }
        ),
        encoding="utf-8",
    )

    read_out, err = _read_full_or_pages(vault, "EVD00001", with_anchors=True)
    assert err is None and read_out is not None
    assert "[p.1·p1_b0]" in read_out["content"]
    assert "[p.2·p2_b0]" in read_out["content"]
    objs = {o["id"]: o for o in read_out["objects"]}
    assert "figure_001" in objs and objs["figure_001"]["caption"] == "Fig. 1. Diagnostic workflow."
    assert "table_001" in objs

    # Per-page numeric block_ids resolve cleanly via p<N>_b<id>, whereas raw "0" is rejected as ambiguous under strict
    g_p2 = ground_target_in_pdf(vault, "EVD00001", pdf_path, anchor_id="p2_b0", strict_verify=True)
    assert g_p2["status"] == "exact" and g_p2["page"] == 2 and g_p2["anchor_id"] == "p2_b0"
    g_amb = ground_target_in_pdf(vault, "EVD00001", pdf_path, anchor_id="0", strict_verify=True)
    assert g_amb["status"] == "ambiguous"

    fig_view = render_pdf_region_for_agent(vault, "EVD00001", object_id="figure_001")
    assert fig_view["page"] == 1 and base64.b64decode(fig_view["base64_png"]).startswith(b"\x89PNG")
    tbl_view = render_pdf_region_for_agent(vault, "EVD00001", object_id="table_001")
    assert tbl_view["page"] == 2 and base64.b64decode(tbl_view["base64_png"]).startswith(b"\x89PNG")
