"""L0 tests for the Product Behavior Contract governance ledger."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from scripts import contracts_lint as cl

pytestmark = pytest.mark.unit

REPO_ROOT = Path(__file__).resolve().parent.parent
DOC_PATH = REPO_ROOT / "docs" / "PRODUCT-BEHAVIOR-CONTRACT.md"


def _rows() -> list[dict[str, str]]:
    text = DOC_PATH.read_text(encoding="utf-8")
    rows = cl.parse_detail_rows(text)
    assert len(rows) == 226
    return rows


def _copy_row(rows: list[dict[str, str]], cid: str) -> dict[str, str]:
    return next(dict(r) for r in rows if r["id"] == cid)


def test_repo_contract_document_passes_l0() -> None:
    assert cl.main([]) == 0


def test_contract_ids_unique_and_domain_counts_complete() -> None:
    rows = _rows()
    ids = [r["id"] for r in rows]
    assert len(ids) == len(set(ids)) == 226
    for code, _ in cl.DOMAINS:
        assert any(i.startswith(code + "-") for i in ids)
    summary = cl.extract_summary_block(DOC_PATH.read_text(encoding="utf-8"))
    assert summary is not None
    assert summary == cl.build_summary(rows)
    assert "| 契约总数 | 226 |" in summary
    assert "| Priority P0 / P1 / P2 | 100 / 118 / 8 |" in summary


def test_mixed_status_and_invalid_fields_rejected() -> None:
    rows = _rows()
    bad = _copy_row(rows, "RT-001")
    bad["status"] = "✅/🟡"
    errors: list[str] = []
    cl.validate_contracts([bad], errors)
    assert any("invalid status" in e for e in errors)

    bad_priority = _copy_row(rows, "RT-004")
    bad_priority["priority"] = "P9"
    errors = []
    cl.validate_contracts([bad_priority], errors)
    assert any("invalid priority" in e for e in errors)


def test_covered_requires_matching_evidence_level_and_no_directory_only() -> None:
    rows = _rows()
    covered_l1_only = _copy_row(rows, "UI-001")  # requires L3
    covered_l1_only["evidence"] = "auto(L1) paperforge/plugin/tests/dashboard-sidebar.test.ts"
    errors: list[str] = []
    cl.validate_contracts([covered_l1_only], errors)
    assert any("do not satisfy Required Evidence" in e for e in errors)

    dir_only = _copy_row(rows, "STO-006")
    dir_only["status"] = "COVERED"
    dir_only["gap"] = "—"
    dir_only["evidence"] = "auto(L2) tests/chaos/"
    errors = []
    cl.validate_contracts([dir_only], errors)
    assert any("directories only" in e for e in errors)


def test_evidence_references_to_missing_repo_paths_are_rejected(tmp_path: Path) -> None:
    text = DOC_PATH.read_text(encoding="utf-8")
    mutated = text.replace(
        "paperforge/plugin/tests/dashboard-sidebar.test.ts",
        "paperforge/plugin/tests/does-not-exist-xyz.test.ts",
        1,
    )
    doc = tmp_path / "contract.md"
    doc.write_text(mutated, encoding="utf-8")
    _, errors = cl.validate_doc(doc, REPO_ROOT / "tests" / "contracts_ratchet.json")
    assert any("does-not-exist-xyz" in e for e in errors)


def test_impact_mapping_unknown_contract_id_rejected(tmp_path: Path) -> None:
    text = DOC_PATH.read_text(encoding="utf-8")
    mutated = text.replace("`UI-011`、`UI-012`", "`UI-011`、`UI-999`", 1)
    doc = tmp_path / "contract.md"
    doc.write_text(mutated, encoding="utf-8")
    _, errors = cl.validate_doc(doc, REPO_ROOT / "tests" / "contracts_ratchet.json")
    assert any("UI-999" in e for e in errors)


def test_ratchet_rejects_removed_reused_and_changed_entries(tmp_path: Path) -> None:
    rows = _rows()
    baseline = cl.build_baseline(rows, {})
    path = tmp_path / "ratchet.json"
    path.write_text(json.dumps(baseline), encoding="utf-8")

    # Removed ID without deprecation.
    removed = [r for r in rows if r["id"] != "RT-001"]
    errors: list[str] = []
    cl.validate_ratchet(removed, path, errors)
    assert any("RT-001 removed without deprecation" in e for e in errors)

    # Deprecated ID reused in the document.
    baseline["deprecated"] = {"RT-001": "retired for test"}
    path.write_text(json.dumps(baseline), encoding="utf-8")
    errors = []
    cl.validate_ratchet(rows, path, errors)
    assert any("deprecated and must not be reused" in e for e in errors)

    # Silent downgrade without updating baseline.
    changed = [dict(r) for r in rows]
    target = next(r for r in changed if r["id"] == "PDF-004")
    target["status"] = "PARTIAL"
    baseline.pop("deprecated", None)
    path.write_text(json.dumps(baseline), encoding="utf-8")
    errors = []
    cl.validate_ratchet(changed, path, errors)
    assert any("PDF-004.status" in e for e in errors)


def test_pr_body_declaration_validation() -> None:
    rows = _rows()
    valid_ids = {r["id"] for r in rows}
    valid = """## Product Behavior Contracts

Direct:
- PDF-005

Related:
- A11Y-009

Evidence:
- Command / test / artifact: python scripts/contracts_lint.py + real Obsidian smoke
- Result: passed

Not applicable / Exceptions:
- Reason: none
"""
    errors: list[str] = []
    cl.validate_pr_body(valid, valid_ids, errors)
    assert errors == []

    docs_only = """## Product Behavior Contracts

Direct: none

Related: none

Evidence:
- Command / test / artifact: python scripts/contracts_lint.py
- Result: 0 errors

Not applicable / Exceptions:
- Reason: documentation-only change, no product behavior touched
"""
    errors = []
    cl.validate_pr_body(docs_only, valid_ids, errors)
    assert errors == []

    for body, needle in [
        ("## Summary\nonly", "missing '## Product Behavior Contracts'"),
        (
            "## Product Behavior Contracts\n\nDirect:\n- NOPE-001\n\nRelated:\nnone\n\n"
            "Evidence:\n- x\n\nNot applicable / Exceptions:\n- none\n",
            "unknown contract ID",
        ),
        (
            "## Product Behavior Contracts\n\nDirect:\nnone\n\nRelated:\nnone\n\n"
            "Evidence:\n- Command / test / artifact:\n- Result:\n\nNot applicable / Exceptions:\n- Reason:\n",
            "Evidence is empty",
        ),
        (
            "## Product Behavior Contracts\n\nDirect:\nnone\n\nRelated:\nnone\n\n"
            "Evidence:\n- ran lint\n\nNot applicable / Exceptions:\n- Reason:\n",
            "non-empty reason",
        ),
    ]:
        errors = []
        cl.validate_pr_body(body, valid_ids, errors)
        assert any(needle in e for e in errors), (needle, errors)
