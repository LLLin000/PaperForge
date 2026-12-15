"""L0 tests for the Product Behavior Contract governance ledger."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

import pytest

from scripts import contracts_lint as cl

pytestmark = pytest.mark.unit

REPO_ROOT = Path(__file__).resolve().parent.parent
DOC_PATH = REPO_ROOT / "docs" / "PRODUCT-BEHAVIOR-CONTRACT.md"
BASELINE_PATH = REPO_ROOT / "tests" / "contracts_ratchet.json"


def _doc_text() -> str:
    return DOC_PATH.read_text(encoding="utf-8")


def _rows() -> list[dict[str, str]]:
    return cl.parse_detail_rows(_doc_text())


def _copy_row(rows: list[dict[str, str]], cid: str) -> dict[str, str]:
    return next(dict(r) for r in rows if r["id"] == cid)


def _replace_row(rows: list[dict[str, str]], cid: str, **changes: str) -> list[dict[str, str]]:
    out: list[dict[str, str]] = []
    for row in rows:
        row = dict(row)
        if row["id"] == cid:
            row.update(changes)
        out.append(row)
    return out


def _base_baseline(rows: list[dict[str, str]]) -> dict:
    return cl.build_baseline(rows, {})


def _transition_errors(
    rows: list[dict[str, str]],
    base_rows: list[dict[str, str]] | None = None,
    *,
    deprecated: dict[str, str] | None = None,
    exceptions: dict[str, str] | None = None,
    base_baseline: dict | None = None,
) -> list[str]:
    errors: list[str] = []
    base = base_baseline or _base_baseline(base_rows if base_rows is not None else rows)
    cl.validate_transition(base, rows, deprecated or {}, exceptions or {}, errors)
    return errors


def _valid_pr_body(**overrides: str) -> str:
    fields = {
        "direct": "- PDF-005",
        "related": "- A11Y-009",
        "command": "python scripts/contracts_lint.py + pytest",
        "result": "passed",
        "exceptions": "- Reason: none",
    }
    fields.update(overrides)
    return (
        "## Product Behavior Contracts\n\n"
        f"Direct:\n{fields['direct']}\n\n"
        f"Related:\n{fields['related']}\n\n"
        "Evidence:\n"
        f"- Command / test / artifact: {fields['command']}\n"
        f"- Result: {fields['result']}\n\n"
        "Not applicable / Exceptions:\n"
        f"{fields['exceptions']}\n"
    )


def test_repo_contract_document_passes_l0() -> None:
    assert cl.main([]) == 0


def test_contract_ids_unique_domains_valid_and_summary_matches() -> None:
    rows = _rows()
    assert rows
    ids = [r["id"] for r in rows]
    assert len(ids) == len(set(ids))
    domains = {i.split("-", 1)[0] for i in ids}
    assert domains <= cl.DOMAIN_CODES
    assert domains == cl.DOMAIN_CODES
    summary = cl.extract_summary_block(_doc_text())
    assert summary is not None
    assert summary == cl.build_summary(rows)
    # Counts in the generated summary are derived from rows, not hardcoded constants.
    assert f"| 契约总数 | {len(rows)} |" in summary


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
    assert any("must cite test/check entry files" in e for e in errors)


def test_evidence_references_to_missing_repo_paths_are_rejected(tmp_path: Path) -> None:
    mutated = _doc_text().replace(
        "paperforge/plugin/tests/dashboard-sidebar.test.ts",
        "paperforge/plugin/tests/does-not-exist-xyz.test.ts",
        1,
    )
    doc = tmp_path / "contract.md"
    doc.write_text(mutated, encoding="utf-8")
    _, errors = cl.validate_doc(doc, BASELINE_PATH)
    assert any("does-not-exist-xyz" in e for e in errors)


def test_impact_mapping_unknown_contract_id_rejected(tmp_path: Path) -> None:
    mutated = _doc_text().replace("`UI-011`、`UI-012`", "`UI-011`、`UI-999`", 1)
    doc = tmp_path / "contract.md"
    doc.write_text(mutated, encoding="utf-8")
    _, errors = cl.validate_doc(doc, BASELINE_PATH)
    assert any("UI-999" in e for e in errors)


# ---------------------------------------------------------------------------
# Lifecycle and ratchet transitions


def test_defect_can_be_repaired_and_promoted_to_covered() -> None:
    rows = _rows()
    fixed = _replace_row(
        rows,
        "CITE-008",
        status="COVERED",
        evidence="run(L3) 2026-12-15 real Obsidian keyboard check @ commit 90c986c1",
        gap="—",
    )
    errors: list[str] = []
    cl.validate_contracts(fixed, errors)
    assert errors == []

    transition_errors = _transition_errors(fixed, rows)
    assert transition_errors == []


def test_silent_status_downgrade_with_updated_baseline_fails() -> None:
    rows = _rows()
    downgraded = _replace_row(rows, "PDF-004", status="PARTIAL", gap="downgraded for test")
    errors = _transition_errors(downgraded, rows)
    assert any("PDF-004" in e and "status downgraded" in e for e in errors)


def test_silent_priority_and_required_evidence_weakening_fail() -> None:
    rows = _rows()
    downgraded = _replace_row(rows, "RT-001", priority="P2")
    errors = _transition_errors(downgraded, rows)
    assert any("priority downgraded" in e for e in errors)

    weaker = _replace_row(rows, "PDF-005", required_evidence="L1")
    errors = _transition_errors(weaker, rows)
    assert any("required evidence changed" in e for e in errors)


def test_declared_downgrade_with_exception_passes() -> None:
    rows = _rows()
    downgraded = _replace_row(rows, "PDF-004", status="PARTIAL", gap="fixture removed")
    errors = _transition_errors(
        downgraded,
        rows,
        exceptions={"PDF-004": "fixture removed after upstream change"},
    )
    assert errors == []


def test_deprecated_id_cannot_be_reused_even_via_write_baseline(tmp_path: Path) -> None:
    rows = _rows()
    baseline_path = tmp_path / "ratchet.json"
    baseline = _base_baseline(rows)
    baseline["deprecated"] = {"RT-001": "retired for test"}
    baseline_path.write_text(json.dumps(baseline), encoding="utf-8")
    before = baseline_path.read_text(encoding="utf-8")

    errors: list[str] = []
    cl.validate_ratchet(rows, baseline_path, errors)
    assert any("deprecated and must not be reused" in e for e in errors)

    write_errors = cl.update_baseline(baseline_path, rows)
    assert any("deprecated and must not be reused" in e for e in write_errors)
    assert baseline_path.read_text(encoding="utf-8") == before


def test_write_baseline_validates_before_atomic_write(tmp_path: Path) -> None:
    rows = _rows()
    baseline_path = tmp_path / "ratchet.json"
    original = {"schema_version": 1, "updated": "2026-12-14", "contracts": {}, "deprecated": {}}
    baseline_path.write_text(json.dumps(original), encoding="utf-8")

    bad_rows = _replace_row(rows, "RT-001", status="NOT_A_STATUS")
    errors = cl.update_baseline(baseline_path, bad_rows)
    assert errors
    assert json.loads(baseline_path.read_text(encoding="utf-8")) == original


def test_legal_add_deprecate_and_gap_retention_transitions_pass() -> None:
    rows = _rows()
    base = _base_baseline(rows)

    # Historical gaps retained unchanged by an unrelated PR.
    assert _transition_errors(rows, base_baseline=base) == []

    # Legal contract addition.
    added = dict(_copy_row(rows, "UI-001"))
    added.update(
        id="UI-999",
        summary="test-only added contract",
        priority="P2",
        required_evidence="L1",
        evidence="auto(L1) paperforge/plugin/tests/dashboard-sidebar.test.ts",
        status="COVERED",
        gap="—",
    )
    with_add = rows + [added]
    assert _transition_errors(with_add, base_baseline=base) == []

    # Legal deprecation requires declared reason and removes the row.
    removed_id = "RT-004"
    without = [r for r in rows if r["id"] != removed_id]
    assert _transition_errors(
        without,
        base_baseline=base,
        deprecated={removed_id: "superseded by new contract"},
        exceptions={removed_id: "superseded by new contract"},
    ) == []
    errors = _transition_errors(
        without,
        base_baseline=base,
        deprecated={removed_id: "superseded by new contract"},
    )
    assert any(removed_id in e and "needs PR declaration" in e for e in errors)


def test_deprecated_history_is_permanent_in_transition(tmp_path: Path) -> None:
    rows = _rows()
    base = _base_baseline(rows)
    base["deprecated"] = {"OLD-001": "retired earlier"}
    errors = _transition_errors(rows, base_baseline=base)
    assert any("deprecated history removed: OLD-001" in e for e in errors)


def test_write_baseline_requires_declared_transition_exception(tmp_path: Path) -> None:
    rows = _rows()
    baseline_path = tmp_path / "ratchet.json"
    baseline_path.write_text(json.dumps(_base_baseline(rows)), encoding="utf-8")
    before = baseline_path.read_text(encoding="utf-8")
    downgraded = _replace_row(rows, "PDF-004", status="PARTIAL", gap="test")
    errors = cl.update_baseline(baseline_path, downgraded)
    assert any("PDF-004" in e and "needs PR declaration" in e for e in errors)
    assert baseline_path.read_text(encoding="utf-8") == before

    errors = cl.update_baseline(
        baseline_path,
        downgraded,
        exceptions={"PDF-004": "fixture removed"},
    )
    assert errors == []
    written = json.loads(baseline_path.read_text(encoding="utf-8"))
    assert written["contracts"]["PDF-004"]["status"] == "PARTIAL"


# ---------------------------------------------------------------------------
# Evidence structure


def test_history_only_or_disguised_active_tags_cannot_cover() -> None:
    rows = _rows()
    history_only = _copy_row(rows, "UI-001")
    history_only.update(
        status="COVERED",
        gap="—",
        evidence="history: auto(L3) old pass @ commit 90c986c1",
    )
    errors: list[str] = []
    cl.validate_contracts([history_only], errors)
    assert any("COVERED cannot rely on history-only" in e for e in errors)


@pytest.mark.parametrize(
    ("evidence", "needle"),
    [
        ("auto(L1) failure", "auto evidence must cite a concrete test/check file"),
        ("auto(L1) tests/chaos", "auto evidence must cite test/check entry files"),
        ("auto(L1) docs/README.md", "invalid: docs/README.md"),
        ("bench(L2) benchmark", "needs a commit/workflow run or existing repo artifact"),
        ("run(L3) passed", "needs a commit/workflow run or existing repo artifact"),
        ("manual(L4) audited", "manual evidence needs a date"),
        ("history: passed", "history evidence needs a traceable"),
    ],
)
def test_evidence_missing_traceable_structure_fails(evidence: str, needle: str) -> None:
    rows = _rows()
    row = _copy_row(rows, "UI-001")
    row["evidence"] = evidence
    errors: list[str] = []
    cl.validate_evidence_and_levels(row, errors)
    assert any(needle in e for e in errors), (needle, errors)


def test_free_text_keywords_do_not_satisfy_required_modifiers() -> None:
    rows = _rows()
    fault = _copy_row(rows, "OCR-018")  # L2+故障注入, COVERED
    fault.update(
        evidence="auto(L2) tests/test_ocr_errors.py failure 故障注入",
        status="COVERED",
        gap="—",
    )
    errors: list[str] = []
    cl.validate_contracts([fault], errors)
    assert any("does not structurally satisfy required '+故障注入'" in e for e in errors)

    bench = _copy_row(rows, "LIB-017")  # L1+benchmark, COVERED
    bench.update(
        evidence="auto(L1) paperforge/plugin/tests/quick-switcher.test.ts benchmark",
        status="COVERED",
        gap="—",
    )
    errors = []
    cl.validate_contracts([bench], errors)
    assert any("does not structurally satisfy required '+benchmark'" in e for e in errors)

    # Explicit structural tag modifier still satisfies the requirement.
    fault_ok = _copy_row(rows, "OCR-018")
    fault_ok.update(
        evidence="auto(L2+故障注入) tests/test_ocr_errors.py",
        status="COVERED",
        gap="—",
    )
    errors = []
    cl.validate_contracts([fault_ok], errors)
    assert errors == []


def test_manual_evidence_requires_date_and_report_location() -> None:
    row = _copy_row(_rows(), "CITE-008")
    row.update(evidence="manual(L4) 2026-12-14 audit record", status="DEFECT", gap="defect")
    errors: list[str] = []
    cl.validate_evidence_and_levels(row, errors)
    assert any("manual evidence needs a report location" in e for e in errors)


# ---------------------------------------------------------------------------
# PR declaration, changed files and git-backed baselines


def test_pr_body_declaration_validation() -> None:
    rows = _rows()
    valid_ids = {r["id"] for r in rows}
    errors: list[str] = []
    cl.validate_pr_body(_valid_pr_body(), valid_ids, errors)
    assert errors == []

    docs_only = _valid_pr_body(
        direct="none",
        related="none",
        exceptions="- Reason: documentation-only change, no product behavior touched",
    )
    errors = []
    cl.validate_pr_body(docs_only, valid_ids, errors)
    assert errors == []

    for body, needle in [
        ("## Summary\nonly", "missing '## Product Behavior Contracts'"),
        (_valid_pr_body(direct="- NOPE-001"), "unknown contract ID"),
        (_valid_pr_body(command=""), "Command / test / artifact"),
        (_valid_pr_body(result=""), "Result"),
        (_valid_pr_body(direct="- ID:"), "template placeholder"),
        (
            "## Product Behavior Contracts\n\nDirect:\n- PDF-005\n\nDirect:\n- PDF-006\n\n"
            "Related: none\n\nEvidence:\n- Command / test / artifact: x\n- Result: ok\n\n"
            "Not applicable / Exceptions:\n- Reason: none\n",
            "duplicate PR declaration field",
        ),
        (
            _valid_pr_body(
                direct="none",
                related="none",
                exceptions="- Reason: documentation-only",
            ),
            None,
        ),
    ]:
        errors = []
        cl.validate_pr_body(body, valid_ids, errors)
        if needle is None:
            assert errors == []
        else:
            assert any(needle in e for e in errors), (needle, errors)


def test_high_risk_change_requires_candidate_contract_scope() -> None:
    rows = _rows()
    valid_ids = {r["id"] for r in rows}
    doc_text = _doc_text()
    changed = ["paperforge/plugin/styles.css"]

    body = _valid_pr_body(
        direct="none",
        related="none",
        exceptions="- Reason: refactoring only",
    )
    errors: list[str] = []
    cl.validate_pr_body(body, valid_ids, errors, doc_text=doc_text, changed_files=changed)
    assert any("high-risk code change" in e and "candidate contract scope" in e for e in errors)

    body_with_scope = _valid_pr_body(
        direct="none",
        related="- A11Y-009",
        exceptions="- Reason: CSS clean-up, non-behavioral",
    )
    errors = []
    cl.validate_pr_body(
        body_with_scope, valid_ids, errors, doc_text=doc_text, changed_files=changed
    )
    # Related candidate declaration satisfies the high-risk scope guard; the generic
    # non-behavioral wording still needs an explicit non-behavior reason for production files.
    assert not any("candidate contract scope" in e for e in errors)


def test_docs_only_and_unrelated_pr_retaining_gaps_pass() -> None:
    rows = _rows()
    valid_ids = {r["id"] for r in rows}
    docs_body = _valid_pr_body(
        direct="none",
        related="none",
        exceptions="- Reason: documentation-only change, no product behavior touched",
    )
    errors: list[str] = []
    cl.validate_pr_body(
        docs_body,
        valid_ids,
        errors,
        doc_text=_doc_text(),
        changed_files=["docs/PRODUCT-BEHAVIOR-CONTRACT.md", ".github/PULL_REQUEST_TEMPLATE.md"],
    )
    assert errors == []


def test_new_contract_requires_covered_or_declared_exception() -> None:
    rows = _rows()
    base = _base_baseline(rows)
    added = dict(_copy_row(rows, "PDF-005"))
    added.update(
        id="UI-999",
        summary="new contract awaiting implementation",
        status="MISSING",
        gap="not implemented yet",
        evidence="—",
    )
    errors = _transition_errors(rows + [added], base_baseline=base)
    assert any("UI-999" in e and "new contract added with status MISSING" in e for e in errors)

    declared = _transition_errors(
        rows + [added],
        base_baseline=base,
        exceptions={"UI-999": "phased delivery declared in PR"},
    )
    assert declared == []

    covered = dict(added)
    covered.update(
        status="COVERED",
        evidence="auto(L3) paperforge/plugin/tests/dashboard-sidebar.test.ts",
        gap="—",
    )
    # Transition check itself accepts COVERED/RULE; validate_contracts validates evidence level.
    assert _transition_errors(rows + [covered], base_baseline=base) == []

    rule = dict(added)
    rule.update(status="RULE", required_evidence="RULE", evidence="rule", gap="—")
    assert _transition_errors(rows + [rule], base_baseline=base) == []


def test_changed_required_evidence_modifier_is_not_treated_as_strengthening() -> None:
    rows = _rows()
    swapped = _replace_row(rows, "PDF-004", required_evidence="L2+语料")
    errors = _transition_errors(swapped, rows)
    assert any("PDF-004" in e and "required evidence changed" in e for e in errors)

    same = _replace_row(rows, "PDF-004", required_evidence="L2+benchmark")
    assert _transition_errors(same, rows) == []


def test_high_risk_change_with_unrelated_direct_id_still_fails_candidate_scope() -> None:
    rows = _rows()
    valid_ids = {r["id"] for r in rows}
    body = _valid_pr_body(
        direct="- RT-004",
        related="none",
        exceptions="- Reason: touched some CSS",
    )
    errors: list[str] = []
    cl.validate_pr_body(
        body,
        valid_ids,
        errors,
        doc_text=_doc_text(),
        changed_files=["paperforge/plugin/styles.css"],
    )
    assert any("high-risk code change must declare candidate contract scope" in e for e in errors)


def test_write_baseline_keeps_baseline_when_pr_declaration_invalid(tmp_path: Path) -> None:
    baseline = tmp_path / "ratchet.json"
    original = json.dumps(_base_baseline(_rows())) + "\n"
    baseline.write_text(original, encoding="utf-8")
    bad_body = tmp_path / "body.md"
    bad_body.write_text("## Summary\nno contract declaration here\n", encoding="utf-8")

    rc = cl.main(
        [
            "--baseline",
            str(baseline),
            "--write-baseline",
            "--pr-body",
            str(bad_body),
        ]
    )
    assert rc == 1
    assert baseline.read_text(encoding="utf-8") == original


def test_base_baseline_loaded_from_git(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    baseline = repo / "ratchet.json"
    baseline.write_text(json.dumps(_base_baseline(_rows())), encoding="utf-8")
    subprocess.run(["git", "init"], cwd=repo, check=True, capture_output=True)
    subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=repo, check=True)
    subprocess.run(["git", "add", "ratchet.json"], cwd=repo, check=True)
    subprocess.run(["git", "commit", "-m", "base"], cwd=repo, check=True, capture_output=True)
    rev = subprocess.run(
        ["git", "rev-parse", "HEAD"], cwd=repo, check=True, capture_output=True, text=True
    ).stdout.strip()

    errors: list[str] = []
    loaded = cl.load_base_baseline(rev, baseline, errors, root=repo)
    assert errors == []
    assert loaded is not None and loaded["contracts"]
    # Missing baseline on a valid base revision returns None without fatal error.
    missing = repo / "missing.json"
    assert cl.load_base_baseline(rev, missing, errors, root=repo) is None
    assert errors == []
    # Invalid base revision is an error.
    assert cl.load_base_baseline("deadbeefdeadbeef", baseline, errors, root=repo) is None
    assert any("base revision not found" in e for e in errors)
