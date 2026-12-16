"""#265 I4: the release-evidence validator (failure-first)."""

from __future__ import annotations

import importlib.util
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location(
    "release_readiness", REPO / "scripts" / "release_readiness.py"
)
rr = importlib.util.module_from_spec(spec)
assert spec.loader is not None
spec.loader.exec_module(rr)

SHA = "a" * 40
WHEEL = "b" * 64
CANDIDATE = {"source_sha": SHA, "version": "2.0.0", "wheel_sha256": WHEEL}
MATRIX = [
    {
        "capability_id": "A06",
        "host_profile": "P0",
        "required_layer": "H",
        "applicability": "required",
        "cases": ["A06"],
    }
]


def record(**overrides):
    base = {
        "case_id": "A06",
        "status": "pass",
        "source_sha": SHA,
        "host_profile": "P0",
        "runner_kind": "owner-machine",
        "artifacts": {"wheel_sha256": WHEEL},
        "occurred_at": "2026-10-18T00:00:00Z",
    }
    base.update(overrides)
    return base


def decide(matrix, records, candidate=CANDIDATE):
    return rr.evaluate(candidate, matrix, records)


def test_eligible_with_matching_evidence():
    result = decide(MATRIX, {"A06": [record()]})
    assert result["content"]["verdict"] == "eligible"
    assert result["content"]["cells"][0]["decision"] == "VERIFIED"


def test_old_candidate_sha_is_incomplete():
    result = decide(MATRIX, {"A06": [record(source_sha="c" * 40)]})
    assert result["content"]["verdict"] == "incomplete"
    assert "does not match" in result["content"]["cells"][0]["reason"]


def test_missing_required_case_is_incomplete():
    result = decide(MATRIX, {})
    assert result["content"]["verdict"] == "incomplete"
    assert "no evidence file" in result["content"]["cells"][0]["reason"]


def test_skipped_is_not_passed():
    result = decide(MATRIX, {"A06": [record(status="skipped")]})
    assert result["content"]["cells"][0]["decision"] == "UNTESTED"


def test_pass_with_timeout_step_is_not_a_pass():
    history = [
        record(
            status="pass",
            verdict="pass",
            steps=[
                {"id": "installation", "status": "pass"},
                {"id": "probe_all", "status": "timeout"},
            ],
        )
    ]
    result = decide(MATRIX, {"A06": history})
    assert result["content"]["cells"][0]["decision"] == "UNTESTED"
    assert "probe_all" in result["content"]["cells"][0]["reason"]


def test_cli_only_evidence_cannot_prove_host_layer():
    result = decide(MATRIX, {"A06": [record(runner_kind="harness_cli")]})
    assert result["content"]["cells"][0]["decision"] == "UNTESTED"
    assert "layer H" in result["content"]["cells"][0]["reason"]


def test_first_failure_is_kept_and_r9_blocks_retry_green():
    history = [
        record(status="fail", occurred_at="2026-10-17T00:00:00Z"),
        record(status="pass", occurred_at="2026-10-18T00:00:00Z"),
    ]
    result = decide(MATRIX, {"A06": history})
    cell = result["content"]["cells"][0]
    assert cell["decision"] == "UNTESTED"
    assert "R9" in cell["reason"]
    assert cell["evidence"][0]["first_failure"]["occurred_at"] == "2026-10-17T00:00:00Z"


def test_not_applicable_needs_reason_and_is_not_verified():
    without = decide(
        [{**MATRIX[0], "applicability": "not_applicable"}], {"A06": [record()]}
    )
    assert without["content"]["cells"][0]["decision"] == "UNDEFINED"
    with_reason = decide(
        [
            {
                **MATRIX[0],
                "applicability": "not_applicable",
                "reason": "ARM64 is outside the declared support set",
            }
        ],
        {"A06": [record()]},
    )
    assert with_reason["content"]["cells"][0]["decision"] == "NOT_APPLICABLE"
    assert with_reason["content"]["verdict"] != "eligible"


def test_duplicate_records_use_the_last_and_report_history():
    history = [
        record(status="pass", occurred_at="2026-10-17T00:00:00Z"),
        record(status="pass", occurred_at="2026-10-18T00:00:00Z"),
    ]
    result = decide(MATRIX, {"A06": history})
    assert result["content"]["cells"][0]["evidence"][0]["records"] == 2
    assert result["content"]["verdict"] == "eligible"


def test_tampered_evidence_is_rejected():
    result = decide(MATRIX, {"A06": [{"__invalid__": "A06.json is not valid JSON"}]})
    assert result["content"]["cells"][0]["decision"] == "UNTESTED"
    assert "invalid evidence" in result["content"]["cells"][0]["reason"]


def test_evidence_for_another_profile_does_not_fill_a_cell():
    matrix = [dict(MATRIX[0], host_profile="P1")]
    result = decide(matrix, {"A06": [record(host_profile="P0")]})
    cell = result["content"]["cells"][0]
    assert cell["decision"] == "UNTESTED"
    assert "does not match cell profile" in cell["reason"]


def test_undeclared_profile_is_undefined_not_inherited():
    extra = dict(record(host_profile="P2"))
    result = decide(MATRIX, {"A06": [record()], "B01": [extra]})
    assert "P2" in result["content"]["undefined_profiles"]


def test_content_hash_is_recomputable_and_time_stable():
    first = decide(MATRIX, {"A06": [record()]})
    second = decide(MATRIX, {"A06": [record()]})
    assert first["content_sha256"] == second["content_sha256"]
    assert "generated_at" not in first["content"]


@pytest.mark.parametrize(
    "mutation",
    [
        {"source_sha": None},
        {"artifacts": {"wheel_sha256": "d" * 64}},
    ],
)
def test_identity_defects_are_incomplete(mutation):
    result = decide(MATRIX, {"A06": [record(**mutation)]})
    assert result["content"]["verdict"] == "incomplete"


def _load_bump_module():
    bump_spec = importlib.util.spec_from_file_location("bump", REPO / "scripts" / "bump.py")
    assert bump_spec is not None and bump_spec.loader is not None
    mod = importlib.util.module_from_spec(bump_spec)
    bump_spec.loader.exec_module(mod)
    return mod


def test_bump_version_preserves_min_engine_version_by_default():
    bump = _load_bump_module()
    pkg = (
        '{\n'
        '  "name": "paperforge-plugin",\n'
        '  "version": "2.0.37",\n'
        '  "minEngineVersion": "2.0.37"\n'
        '}\n'
    )
    updated = bump.bump_version_content(Path("paperforge/plugin/package.json"), pkg, "2.0.37", "2.0.38")
    assert '"version": "2.0.38"' in updated
    assert '"minEngineVersion": "2.0.37"' in updated


def test_bump_version_updates_min_engine_version_only_when_requested():
    bump = _load_bump_module()
    pkg = (
        '{\n'
        '  "name": "paperforge-plugin",\n'
        '  "version": "2.0.37",\n'
        '  "minEngineVersion": "2.0.35"\n'
        '}\n'
    )
    updated = bump.bump_version_content(
        Path("paperforge/plugin/package.json"),
        pkg,
        "2.0.37",
        "2.1.0",
        bump_min_engine=True,
    )
    assert '"version": "2.1.0"' in updated
    assert '"minEngineVersion": "2.1.0"' in updated


def test_bump_version_targets_only_version_fields_across_manifests():
    bump = _load_bump_module()
    manifest = '{\n  "id": "paperforge",\n  "version": "1.11.4",\n  "minAppVersion": "1.11.4"\n}\n'
    updated_manifest = bump.bump_version_content(Path("manifest.json"), manifest, "1.11.4", "1.11.5")
    assert '"version": "1.11.5"' in updated_manifest
    assert '"minAppVersion": "1.11.4"' in updated_manifest

    cargo = '[package]\nname = "paperforge-daemon"\nversion = "2.0.37"\n'
    assert 'version = "2.0.38"' in bump.bump_version_content(Path("Cargo.toml"), cargo, "2.0.37", "2.0.38")

    init_py = '__version__ = "2.0.37"\n'
    assert '__version__ = "2.0.38"' in bump.bump_version_content(Path("__init__.py"), init_py, "2.0.37", "2.0.38")
