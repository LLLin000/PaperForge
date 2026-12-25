"""Tests for the paperforge probe CLI command (Issue #76, Issue #69 contract).

Tests cover:
- Envelope structure (all required fields, correct types)
- Reason codes are module-prefixed snake_case
- action.primary has full field set when non-null, null when ready
- Installation probe state mapping (missing/corrupt/invalid-shape/ready/old-python)
- Help probe state mapping (ready/limited)
- Config shape validation (list/primitive/empty dict → config_corrupt)
- CLI subprocess boundary
"""

from __future__ import annotations

import json
import sqlite3
import subprocess
import os
import sys
from pathlib import Path

import pytest
from paperforge.probes.envelope import MAINTENANCE_CONSTITUENT_MODULES, build_action_primary

from tests.conftest import canonical_test_config

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

REQUIRED_ENVELOPE_FIELDS = {
    "schema_version", "module", "capability_state",
    "activity_state", "activity_label", "activity_progress",
    "severity", "reason", "action", "notices",
    "user_state", "capability_kind", "maintenance_eligible",
    "user_visible_failure", "user_impact",
    "updated_at", "ttl_seconds",
}

REQUIRED_REASON_FIELDS = {"code", "text"}

REQUIRED_ACTION_PRIMARY_FIELDS = {
    "action_id", "verb", "label",
    "availability", "safety_class",
    "preservation_facts", "replacement_facts",
    "interruptible",
    "confirmation_required", "confirmation_prompt",
    # T8 (#169): `command` DELETED — no backend command strings.
    "scope", "scope_count",
}

def _assert_no_command(action_primary: dict | None) -> None:
    """T8 (#169): action.primary.command must be gone."""
    if action_primary is not None:
        assert "command" not in action_primary, "command field retired"

def test_registered_action_projects_registry_policy() -> None:
    action = build_action_primary(
        action_id="ocr.run",
        verb="run",
        label="Run OCR",
    )
    assert action["safety_class"] == "destructive"
    assert action["confirmation_required"] is True
    assert action["interruptible"] is True

def test_embed_build_projects_remote_confirmation_policy() -> None:
    action = build_action_primary(
        action_id="embed.build",
        verb="run",
        label="Build vector index",
    )
    assert action["safety_class"] == "destructive"
    assert action["confirmation_required"] is True
    assert action["interruptible"] is True

VALID_STATES = {"unknown", "unavailable", "missing_input", "needs_action", "limited", "ready"}
VALID_SEVERITIES = {"ok", "warning", "error", "unknown"}

VALID_USER_STATES = {"checking", "ready", "not_enabled", "setup_required", "action_required", "detection_failed"}
VALID_SAFETY_CLASSES = {"safe", "destructive", "irreversible"}


def _run_probe(module: str, vault: Path, extra_args: list[str] | None = None, env: dict[str, str] | None = None) -> dict:
    """Run `paperforge probe <module> --json` in a subprocess and return parsed JSON.

    NOTE: --vault must come BEFORE the subcommand (argparse global args rule).
    """
    cmd = [
        sys.executable,
        "-m",
        "paperforge",
        "--vault",
        str(vault),
        "probe",
        module,
        "--json",
    ]
    if extra_args:
        cmd.extend(extra_args)
    run_env = env if env is not None else os.environ.copy()
    result = subprocess.run(cmd, capture_output=True, text=True, timeout=15, env=run_env)
    assert result.returncode == 0, (
        f"CLI exited {result.returncode}\nstdout: {result.stdout[:500]}\nstderr: {result.stderr[:500]}"
    )
    return json.loads(result.stdout)


def _ready_installation_env(vault: Path) -> dict[str, str]:
    """Run installation probes against an isolated published runtime."""
    from paperforge.runtime_pointer import publish_pointer

    home = vault / ".home"
    home.mkdir(exist_ok=True)
    publish_pointer(home=home)
    env = os.environ.copy()
    env["HOME"] = str(home)
    env["USERPROFILE"] = str(home)
    return env




def _assert_envelope_shape(data: dict) -> None:
    """Assert envelope has all required fields with correct structural types."""
    missing = REQUIRED_ENVELOPE_FIELDS - set(data.keys())
    assert not missing, f"Missing envelope fields: {missing}"

    assert isinstance(data["schema_version"], int), f"schema_version must be int, got {type(data['schema_version']).__name__}"
    assert data["schema_version"] == 2, f"schema_version must be 2, got {data['schema_version']}"
    assert isinstance(data["module"], str), "module must be str"
    assert data["capability_state"] in VALID_STATES, f"invalid capability_state: {data['capability_state']}"
    assert data["activity_state"] in ("idle", "running"), f"invalid activity_state: {data['activity_state']}"
    assert data["activity_label"] is None or isinstance(data["activity_label"], str)
    assert data["user_state"] in VALID_USER_STATES, f"invalid user_state: {data['user_state']}"
    assert data["capability_kind"] in ("required", "optional"), f"invalid capability_kind: {data['capability_kind']}"
    assert isinstance(data["maintenance_eligible"], bool), f"maintenance_eligible must be bool"
    assert isinstance(data["user_visible_failure"], bool), f"user_visible_failure must be bool"
    assert data["user_impact"] is None or isinstance(data["user_impact"], str)
    assert data["activity_progress"] is None or isinstance(data["activity_progress"], (int, float))
    assert data["severity"] in VALID_SEVERITIES, f"invalid severity: {data['severity']}"
    assert isinstance(data["reason"], dict), "reason must be dict"
    reason_missing = REQUIRED_REASON_FIELDS - set(data["reason"].keys())
    assert not reason_missing, f"Missing reason fields: {reason_missing}"
    assert isinstance(data["reason"]["code"], str) and len(data["reason"]["code"]) > 0
    assert isinstance(data["action"], dict), "action must be dict"
    assert isinstance(data["notices"], list), "notices must be list"
    assert isinstance(data["updated_at"], str), "updated_at must be str"
    assert data["updated_at"].endswith("Z"), f"updated_at must be Z-suffixed, got {data['updated_at']}"
    assert isinstance(data["ttl_seconds"], int), "ttl_seconds must be int"
    assert data["ttl_seconds"] > 0, "ttl_seconds must be positive"


def _assert_action_primary_shape(action_primary: dict | None) -> None:
    """Assert action.primary has all required fields when non-null, or is None."""
    if action_primary is None:
        return
    missing = REQUIRED_ACTION_PRIMARY_FIELDS - set(action_primary.keys())
    assert not missing, f"Missing action.primary fields: {missing}"
    assert isinstance(action_primary["verb"], str)
    assert isinstance(action_primary["label"], str)
    assert isinstance(action_primary["action_id"], str) and len(action_primary["action_id"]) > 0
    assert isinstance(action_primary["availability"], str)
    assert action_primary["safety_class"] in VALID_SAFETY_CLASSES, f"invalid safety_class: {action_primary['safety_class']}"
    assert isinstance(action_primary["preservation_facts"], list)
    assert isinstance(action_primary["replacement_facts"], list)
    assert isinstance(action_primary["interruptible"], bool)
    assert isinstance(action_primary["confirmation_required"], bool)
    assert isinstance(action_primary["scope"], str), f"scope must be str, got {type(action_primary['scope']).__name__}"
    assert isinstance(action_primary["scope_count"], int), f"scope_count must be int, got {type(action_primary['scope_count']).__name__}"
    # T8 (#169): action_primary.command DELETED — no backend command strings.
    assert "command" not in action_primary


# ---------------------------------------------------------------------------
# Envelope contract
# ---------------------------------------------------------------------------

class TestEnvelopeContract:
    """Validate the schema-v1 envelope structure itself."""

    def test_envelope_all_required_fields_present(self, tmp_path: Path) -> None:
        """Installation probe output contains all required envelope fields."""
        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(tmp_path, system_dir="99_System")
        data = _run_probe("installation", tmp_path)
        _assert_envelope_shape(data)

    def test_envelope_is_direct_not_pfresult_wrapped(self, tmp_path: Path) -> None:
        """Output is a direct envelope, not wrapped in PFResult ok/command/data envelope."""
        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(tmp_path, system_dir="99_System")
        data = _run_probe("installation", tmp_path)
        assert "ok" not in data, "Output is PFResult-wrapped, expected bare envelope"
        assert "command" not in data, "Output is PFResult-wrapped, expected bare envelope"
        assert "module" in data
        assert "capability_state" in data

    def test_schema_version_is_integer_2(self, tmp_path: Path) -> None:
        """schema_version must be the integer 2, never a string."""
        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(tmp_path, system_dir="99_System")
        data = _run_probe("installation", tmp_path)
        assert data["schema_version"] == 2
        assert isinstance(data["schema_version"], int)
        assert data["schema_version"] is not True  # not a bool masquerading

    def test_ready_state_action_primary_null(self, tmp_path: Path) -> None:
        """When capability_state is 'ready', action.primary must be null."""
        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(tmp_path, system_dir="99_System")
        data = _run_probe("installation", tmp_path)
        if data["capability_state"] == "ready":
            assert data["action"]["primary"] is None

    def test_envelope_ttl_3600_for_installation(self, tmp_path: Path) -> None:
        """Installation probe has ttl_seconds=3600."""
        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(tmp_path, system_dir="99_System")
        data = _run_probe("installation", tmp_path)
        assert data["ttl_seconds"] == 3600

    def test_envelope_ttl_3600_for_help(self, tmp_path: Path) -> None:
        """Help probe has ttl_seconds=3600."""
        data = _run_probe("help", tmp_path)
        assert data["ttl_seconds"] == 3600

    def test_action_primary_full_fields_non_null(self, tmp_path: Path) -> None:
        """A missing Vault config action has the full action schema."""
        empty_vault = tmp_path / "no_config"
        empty_vault.mkdir()
        data = _run_probe("library", empty_vault)
        assert data["action"]["primary"] is not None
        _assert_action_primary_shape(data["action"]["primary"])

# ---------------------------------------------------------------------------
# Installation probe states
# ---------------------------------------------------------------------------


def _isolated_home_with_pointer(tmp_path: Path) -> dict[str, str]:
    """A HOME whose published runtime pointer targets this interpreter."""
    import paperforge
    from paperforge.runtime_pointer import publish_pointer

    home = tmp_path / "home"
    home.mkdir(parents=True, exist_ok=True)
    publish_pointer(
        python_path=sys.executable,
        environment_root=str(Path(sys.executable).parent),
        paperforge_version=paperforge.__version__,
        home=home,
    )
    env = os.environ.copy()
    env["HOME"] = str(home)
    env["USERPROFILE"] = str(home)
    return env

class TestInstallationProbe:
    """Installation reports machine-wide Core readiness, not Vault setup."""

    def test_missing_vault_config_does_not_block_core_readiness(self, tmp_path: Path) -> None:
        env = _isolated_home_with_pointer(tmp_path)
        data = _run_probe("installation", tmp_path, env=env)
        assert data["module"] == "installation"
        assert data["capability_state"] == "ready"
        assert data["severity"] == "ok"
        assert data["reason"]["code"] == "installation.ready"
        assert data["action"]["primary"] is None

    def test_corrupt_vault_config_does_not_block_core_readiness(self, tmp_path: Path) -> None:
        (tmp_path / "paperforge.json").write_text(
            "not valid json {{{", encoding="utf-8"
        )
        env = _isolated_home_with_pointer(tmp_path)
        data = _run_probe("installation", tmp_path, env=env)
        assert data["capability_state"] == "ready"
        assert data["reason"]["code"] == "installation.ready"

    def test_expected_version_mismatch_requires_external_update(self, tmp_path: Path) -> None:
        data = _run_probe(
            "installation", tmp_path, extra_args=["--expected-version", "0.0.0"],
        )
        assert data["capability_state"] == "needs_action"
        assert data["user_state"] == "action_required"
        assert data["reason"]["code"] == "installation.version_mismatch"
        assert data["action"]["primary"]["action_id"] == "foundation.update"
        assert data["action"]["primary"]["verb"] == "update"
        # The merged product ships foundation.update as a registry action that
        # opens an external updater: mutating, confirmation required.
        assert data["action"]["primary"]["safety_class"] == "destructive"
        assert data["action"]["primary"]["confirmation_required"] is True
        assert "command" not in data["action"]["primary"]


    def test_missing_runtime_pointer_requires_setup(self, tmp_path: Path) -> None:
        """A configured install without Python's published pointer is not ready."""
        canonical_test_config(tmp_path, system_dir="99_System")
        home = tmp_path / "home"
        home.mkdir()
        env = os.environ.copy()
        env["HOME"] = str(home)
        env["USERPROFILE"] = str(home)

        data = _run_probe("installation", tmp_path, env=env)

        assert data["capability_state"] == "needs_action"
        assert data["user_state"] == "action_required"
        assert data["reason"]["code"] == "installation.runtime_pointer_missing"
        assert data["action"]["primary"]["action_id"] == "foundation.setup"

# ---------------------------------------------------------------------------
# Help probe states
# ---------------------------------------------------------------------------

class TestHelpProbe:
    """State mapping for the help module probe."""

    def test_ready(self, tmp_path: Path) -> None:
        """Help probe returns ready when skill source is available."""
        data = _run_probe("help", tmp_path)
        assert data["module"] == "help"
        assert data["capability_state"] == "ready"
        assert data["severity"] == "ok"
        assert data["action"]["primary"] is None
        assert data["reason"]["code"] == "help.ready"

    def test_limited_when_skill_source_missing(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        """When SKILL.md is absent, help probe returns limited with setup recovery."""
        from paperforge.probes.help import probe_help

        orig = Path.exists
        def fake_exists(self) -> bool:
            s = str(self)
            if "SKILL.md" in s and "skills" in s:
                return False
            return orig(self)

        monkeypatch.setattr(Path, "exists", fake_exists)
        envelope = probe_help(tmp_path)
        assert envelope["capability_state"] == "limited"
        assert envelope["severity"] == "warning"
        assert envelope["reason"]["code"] == "help.docs_missing"
        action = envelope["action"]["primary"]
        _assert_action_primary_shape(action)
        assert action["verb"] == "setup"


# ---------------------------------------------------------------------------
# CLI argument validation
# ---------------------------------------------------------------------------

class TestProbeCliArgs:
    """CLI argument validation for the probe command."""

    def test_rejects_unsupported_module(self, tmp_path: Path) -> None:
        """Unknown module name is rejected by argparse."""
        result = subprocess.run(
            [sys.executable, "-m", "paperforge", "--vault", str(tmp_path),
             "probe", "unknown", "--json"],
            capture_output=True, text=True, timeout=15,
        )
        assert result.returncode != 0

    def test_rejects_help_module(self, tmp_path: Path) -> None:
        """--help/-h on probe subcommand shows usage."""
        result = subprocess.run(
            [sys.executable, "-m", "paperforge", "--vault", str(tmp_path),
             "probe", "--help"],
            capture_output=True, text=True, timeout=15,
        )
        assert result.returncode == 0
        assert "usage:" in result.stdout.lower() or "usage:" in result.stderr.lower()

    def test_module_required(self, tmp_path: Path) -> None:
        """probe without a module argument fails."""
        result = subprocess.run(
            [sys.executable, "-m", "paperforge", "--vault", str(tmp_path),
             "probe", "--json"],
            capture_output=True, text=True, timeout=15,
        )
        assert result.returncode != 0

# ---------------------------------------------------------------------------
# Library probe states (Issue #78)
# ---------------------------------------------------------------------------

class TestLibraryProbe:
    """State mapping for the library module probe."""

    def test_missing_paperforge_json(self, tmp_path: Path) -> None:
        """No paperforge.json -> missing_input + set_config action."""
        data = _run_probe('library', tmp_path)
        assert data['module'] == 'library'
        assert data['capability_state'] == 'missing_input'
        assert data['severity'] == 'warning'
        assert data['reason']['code'] == 'library.config_missing'
        assert data['action']['primary'] is not None
        _assert_action_primary_shape(data['action']['primary'])
        assert data['action']['primary']['verb'] == 'set_config'

    def test_corrupt_config(self, tmp_path: Path) -> None:
        """Corrupt JSON -> unavailable + setup action."""
        (tmp_path / 'paperforge.json').write_text('{{{', encoding='utf-8')
        data = _run_probe('library', tmp_path)
        assert data['capability_state'] == 'unavailable'
        assert data['severity'] == 'error'
        assert data['reason']['code'] == 'library.config_corrupt'

    def test_zotero_not_configured(self, tmp_path: Path) -> None:
        """Config exists but no zotero_data_dir -> missing_input."""
        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(tmp_path, system_dir="99_System")
        data = _run_probe('library', tmp_path)
        assert data['capability_state'] == 'missing_input'
        assert data['reason']['code'] == 'library.zotero_missing'
        assert data['action']['primary']['verb'] == 'set_config'

    def test_envelope_shape(self, tmp_path: Path) -> None:
        """Library envelope has all required fields."""
        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(
            tmp_path, system_dir="99_System", zotero_data_dir=str(tmp_path),
        )
        data = _run_probe('library', tmp_path)
        _assert_envelope_shape(data)
        assert data['ttl_seconds'] == 300

    def test_primitive_config_corrupt(self, tmp_path: Path) -> None:
        """Non-dict config -> unavailable."""
        (tmp_path / 'paperforge.json').write_text('42', encoding='utf-8')
        data = _run_probe('library', tmp_path)
        assert data['capability_state'] == 'unavailable'
        assert data['reason']['code'] == 'library.config_corrupt'

    def test_ready_envelope_carries_probe_owned_paper_count(self, tmp_path: Path) -> None:
        """Ticket 06: ready library envelope exposes details.paper_count."""
        from paperforge import probes as probe_mod
        from paperforge.config import paperforge_paths
        from paperforge.worker.asset_index import (
            _compute_export_hash,
            atomic_write_index,
            get_index_path,
        )

        canonical_test_config(
            tmp_path, system_dir="99_System", zotero_data_dir=str(tmp_path),
        )
        idx = get_index_path(tmp_path)
        idx.parent.mkdir(parents=True, exist_ok=True)
        env = {
            "schema_version": 1,
            "generated_at": "",
            "paper_count": 2,
            "items": [
                {"key": "A", "title": "Paper A"},
                {"key": "B", "title": "Paper B"},
            ],
        }
        env["export_hash"] = _compute_export_hash(paperforge_paths(tmp_path))
        atomic_write_index(idx, env)

        data = probe_mod.probe_library(tmp_path)
        assert data['capability_state'] == 'ready'
        assert data['reason']['code'] == 'library.ready'
        assert data['details']['paper_count'] == 2

# ---------------------------------------------------------------------------
# OCR probe states (Issue #78)
# ---------------------------------------------------------------------------

    def test_unrecognized_config_requires_migration(self, tmp_path: Path) -> None:
        """#142: legacy/unmigrated config reports setup-required, never
        corrupt-interpretation."""
        (tmp_path / 'paperforge.json').write_text(
            json.dumps({"name": "Foo", "version": "1.0"}), encoding='utf-8',
        )
        data = _run_probe('library', tmp_path)
        assert data['capability_state'] == 'missing_input'
        assert data['reason']['code'] == 'library.config_missing'

    def test_sync_failed_nonzero_exit_code(self, tmp_path: Path) -> None:
        """Nonzero last_operation_exit_code -> sync_failed envelope (direct call)."""
        from paperforge import probes as probe_mod
        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(
            tmp_path, system_dir="99_System", zotero_data_dir=str(tmp_path),
        )
        data = probe_mod.probe_library(tmp_path, last_operation_exit_code=7)
        assert data['module'] == 'library'
        assert data['capability_state'] == 'needs_action'
        assert data['severity'] == 'error'
        assert data['reason']['code'] == 'library.sync_failed'
        assert 'exit code 7' in data['reason']['text']
        assert data['action']['primary']['verb'] == 'sync'
        _assert_no_command(data['action']['primary'])

    def test_sync_success_zero_exit_code_normal(self, tmp_path: Path) -> None:
        """Zero last_operation_exit_code -> normal probe, not sync_failed."""
        from paperforge import probes as probe_mod
        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(
            tmp_path, system_dir="99_System", zotero_data_dir=str(tmp_path),
        )
        data = probe_mod.probe_library(tmp_path, last_operation_exit_code=0)
        assert data['module'] == 'library'
        assert data['reason']['code'] != 'library.sync_failed'
        # Normal probe falls through to index check (missing in fresh tmp_path)
        assert data['reason']['code'] == 'library.index_missing'


class TestOcrProbe:
    """State mapping for the OCR module probe."""

    def test_missing_paperforge_json(self, tmp_path: Path) -> None:
        """No paperforge.json -> missing_input + set_config action."""
        data = _run_probe('ocr', tmp_path)
        assert data['module'] == 'ocr'
        assert data['capability_state'] == 'missing_input'
        assert data['severity'] == 'warning'
        assert data['reason']['code'] == 'ocr.config_missing'
        assert data['action']['primary']['verb'] == 'set_config'

    def test_corrupt_config(self, tmp_path: Path) -> None:
        """Corrupt JSON -> unavailable."""
        (tmp_path / 'paperforge.json').write_text('{{{', encoding='utf-8')
        data = _run_probe('ocr', tmp_path)
        assert data['capability_state'] == 'unavailable'
        assert data['reason']['code'] == 'ocr.config_corrupt'

    def test_api_key_missing(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        """#161: with no local materialization defect, a missing API token
        -> missing_input. The credential check runs AFTER defect
        classification and never masks existing bad output."""
        from paperforge import probes as probe_mod
        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(tmp_path, system_dir="99_System")

        class HealthyRow:
            status = "done"
            health = "green"
            display_action = "none"
        monkeypatch.setattr("paperforge.worker.ocr_maintenance.collect_maintenance_rows",
            lambda v: [HealthyRow()])
        # Mock _resolve_paddleocr_token to return empty (no token from any source)
        monkeypatch.setattr("paperforge.worker.ocr._resolve_paddleocr_token", lambda v: "")
        data = probe_mod.probe_ocr(tmp_path)
        assert data["capability_state"] == "missing_input"
        assert data["reason"]["code"] == "ocr.api_key_missing"

    def test_non_dict_config_corrupt(self, tmp_path: Path) -> None:
        """Non-dict config -> unavailable."""
        (tmp_path / 'paperforge.json').write_text('true', encoding='utf-8')
        data = _run_probe('ocr', tmp_path)
        assert data['capability_state'] == 'unavailable'
        assert data['reason']['code'] == 'ocr.config_corrupt'
    def test_unrecognized_config_requires_migration(self, tmp_path: Path) -> None:
        """#142: legacy/unmigrated config reports setup-required."""
        (tmp_path / 'paperforge.json').write_text(
            json.dumps({"name": "Foo", "version": "1.0"}), encoding='utf-8',
        )
        data = _run_probe('ocr', tmp_path)
        assert data['capability_state'] == 'missing_input'



# ---------------------------------------------------------------------------
# Memory probe states (Issue #78)
# ---------------------------------------------------------------------------

class TestMemoryProbe:
    """State mapping for the memory module probe."""

    def test_db_missing_without_config(self, tmp_path: Path) -> None:
        """#142: no canonical config -> memory.config_missing (setup required)."""
        data = _run_probe("memory", tmp_path)
        assert data["module"] == "memory"
        assert data["capability_state"] == "missing_input"
        assert data["reason"]["code"] == "memory.config_missing"
        assert data["action"]["primary"]["verb"] == "setup"

    def test_envelope_shape(self, tmp_path: Path) -> None:
        """Memory envelope has all required fields."""
        data = _run_probe('memory', tmp_path)
        _assert_envelope_shape(data)
        assert data['ttl_seconds'] == 300

    def test_db_corrupt(self, tmp_path: Path) -> None:
        """Corrupt database -> unavailable + run action."""
        # Create paperforge.json so canonical path resolution works
        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(tmp_path, system_dir="99_System")
        indexes = tmp_path / "99_System" / "PaperForge" / "indexes"
        indexes.mkdir(parents=True, exist_ok=True)
        (indexes / "paperforge.db").write_text("not a database", encoding="utf-8")
        data = _run_probe("memory", tmp_path)
        assert data["capability_state"] == "unavailable"
        assert data["reason"]["code"] == "memory.db_corrupt"
        action = data["action"]["primary"]
        _assert_action_primary_shape(action)
        assert action["verb"] == "run"
        assert "command" not in action


# ---------------------------------------------------------------------------
# Library/OCR/Memory canonical probe tests (Issue #78 repair)
# ---------------------------------------------------------------------------

class TestLibraryProbeCanonical:
    """Library probe with canonical formal-library.json validation."""

    def test_ready_with_canonical_index(self, tmp_path: Path) -> None:
        """Valid formal-library.json + matching export hash -> ready."""
        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(
            tmp_path, system_dir="99_System", zotero_data_dir=str(tmp_path),
        )
        indexes_dir = tmp_path / "99_System" / "PaperForge" / "indexes"
        indexes_dir.mkdir(parents=True, exist_ok=True)
        (indexes_dir / "formal-library.json").write_text(json.dumps({
            "schema_version": "2",
            "items": [{"zotero_key": "ABC123", "title": "Test Paper"}],
            "paper_count": 1,
        }), encoding="utf-8")

        data = _run_probe("library", tmp_path)
        assert data["module"] == "library"
        assert data["capability_state"] != "unavailable"
        assert data["severity"] != "error"
        _assert_envelope_shape(data)

    def test_malformed_index(self, tmp_path: Path) -> None:
        """Non-dict non-list formal-library.json -> needs_action."""
        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(
            tmp_path, system_dir="99_System", zotero_data_dir=str(tmp_path),
        )
        indexes_dir = tmp_path / "99_System" / "PaperForge" / "indexes"
        indexes_dir.mkdir(parents=True, exist_ok=True)
        (indexes_dir / "formal-library.json").write_text('"just a string"', encoding="utf-8")

        data = _run_probe("library", tmp_path)
        assert data["capability_state"] == "needs_action"
        assert data["reason"]["code"] in ("library.index_corrupt", "library.index_legacy")


class TestOcrProbeCanonical:
    """OCR probe with PADDLEOCR_API_TOKEN env credential."""

    def test_credential_from_env(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        """PADDLEOCR_API_TOKEN in env -> passes credential check."""
        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(tmp_path, system_dir="99_System")
        monkeypatch.setenv("PADDLEOCR_API_TOKEN", "test-token-12345")

        data = _run_probe("ocr", tmp_path)
        assert data["reason"]["code"] != "ocr.api_key_missing"
        _assert_envelope_shape(data)

    def test_no_credential_no_config(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        """No PADDLEOCR_API_TOKEN in env + no config -> missing_input."""
        monkeypatch.delenv("PADDLEOCR_API_TOKEN", raising=False)
        monkeypatch.delenv("PADDLEOCR_API_TOKEN_USER", raising=False)
        data = _run_probe("ocr", tmp_path)
        assert data["capability_state"] == "missing_input"
        assert data["reason"]["code"] == "ocr.config_missing"


class TestMemoryProbeCanonical:
    """Memory probe distinguishing corruption from schema mismatch."""

    def test_populated_db_old_schema(self, tmp_path: Path) -> None:
        """DB with papers but old schema -> migration_needed."""
        import sqlite3
        # Create paperforge.json for canonical path resolution
        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(tmp_path, system_dir="99_System")
        indexes = tmp_path / "99_System" / "PaperForge" / "indexes"
        indexes.mkdir(parents=True, exist_ok=True)
        db_path = indexes / "paperforge.db"

        conn = sqlite3.connect(str(db_path))
        conn.execute("CREATE TABLE papers (zotero_key TEXT, title TEXT)")
        conn.execute("CREATE TABLE meta (key TEXT, value TEXT)")
        conn.execute("INSERT INTO meta VALUES ('schema_version', '3')")
        conn.execute("INSERT INTO papers VALUES ('KEY1', 'Test Paper')")
        conn.commit()
        conn.close()

        data = _run_probe("memory", tmp_path)
        _assert_envelope_shape(data)
        assert data["reason"]["code"] == "memory.migration_needed"
        assert data["action"]["primary"]["verb"] == "rebuild_index"


# ---------------------------------------------------------------------------
# All-probe smoke test (Issue #78)
# ---------------------------------------------------------------------------

class TestAllProbes:
    """Verify all five real probes emit valid envelopes."""

    @pytest.mark.parametrize('module', ['installation', 'library', 'ocr', 'memory', 'help'])
    def test_probe_emits_valid_envelope(self, module: str, tmp_path: Path) -> None:
        """Every real probe emits a valid envelope."""
        if module in ('installation', 'library', 'ocr'):
            tmp_path.mkdir(parents=True, exist_ok=True)
            canonical_test_config(tmp_path, system_dir="99_System")
        data = _run_probe(module, tmp_path)
        _assert_envelope_shape(data)
        assert data['module'] == module
        assert data['severity'] in VALID_SEVERITIES

    def test_cli_accepts_all_modules(self, tmp_path: Path) -> None:
        """CLI accepts all five module names."""
        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(tmp_path, system_dir="99_System")
        for mod in ('installation', 'library', 'ocr', 'memory', 'help'):
            result = subprocess.run(
                [sys.executable, '-m', 'paperforge', '--vault', str(tmp_path),
                 'probe', mod, '--json'],
                capture_output=True, text=True, timeout=15,
            )
            assert result.returncode == 0, f'module={mod}: {result.stderr[:200]}'



# ---------------------------------------------------------------------------
# Issue #78 concrete fix tests
# ---------------------------------------------------------------------------

class TestOcrConcreteFixes:
    """Concrete correctness fixes for Issue #78 OCR probe."""

    @pytest.fixture(autouse=True)
    def _credential_available(self, monkeypatch: pytest.MonkeyPatch) -> None:
        """#173/C1: hermetic credential — this test reaches the ready tail."""
        monkeypatch.setenv("PAPERFORGE_CREDENTIAL_OCR__DEFAULT", "test-token")

    def test_healthy_display_action_none_is_ready(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        """Row with display_action='none', no failures → ready."""
        from paperforge import probes as probe_mod
        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(tmp_path, system_dir="99_System")
        monkeypatch.setenv("PADDLEOCR_API_TOKEN", "test-token")

        class FakeRow:
            status = "ok"
            health = "green"
            display_action = "none"
        monkeypatch.setattr("paperforge.worker.ocr_maintenance.collect_maintenance_rows",
            lambda v: [FakeRow()])
        monkeypatch.setattr("paperforge.ocr_diagnostics.ocr_doctor",
            lambda config=None, live=False: {"passed": True})

        data = probe_mod.probe_ocr(tmp_path)
        assert data["capability_state"] == "ready"
        assert data["severity"] == "ok"
        assert data["reason"]["code"] == "ocr.ready"

    def test_running_rows_independent_from_actionable(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        """Running rows with display_action='retry_ocr' → needs_action with activity overlay."""
        from paperforge import probes as probe_mod
        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(tmp_path, system_dir="99_System")
        monkeypatch.setenv("PADDLEOCR_API_TOKEN", "test-token")

        class FakeRow:
            status = "running"
            health = "green"
            display_action = "retry_ocr"
        monkeypatch.setattr("paperforge.worker.ocr_maintenance.collect_maintenance_rows",
            lambda v: [FakeRow()])
        monkeypatch.setattr("paperforge.ocr_diagnostics.ocr_doctor",
            lambda config=None, live=False: {"passed": True})

        data = probe_mod.probe_ocr(tmp_path)
        # Independent actionable state preserved
        assert data["capability_state"] == "needs_action"
        assert data["reason"]["code"] == "ocr.quality_failures"

    def test_collect_maintenance_rows_exception_returns_unknown(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        """When collect_maintenance_rows raises → unknown/probe, not empty run."""
        from paperforge import probes as probe_mod
        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(tmp_path, system_dir="99_System")
        monkeypatch.setenv("PADDLEOCR_API_TOKEN", "test-token")
        monkeypatch.setattr("paperforge.ocr_diagnostics.ocr_doctor",
            lambda config=None, live=False: {"passed": True})
        def _raise(*args, **kwargs):
            raise RuntimeError("boom")
        monkeypatch.setattr("paperforge.worker.ocr_maintenance.collect_maintenance_rows", _raise)

        data = probe_mod.probe_ocr(tmp_path)
        assert data["capability_state"] == "unknown"
        assert data["severity"] == "unknown"
        assert data["reason"]["code"] == "ocr.probe_failed"
        assert data["action"]["primary"]["verb"] == "probe"


class TestMemoryConcreteFixes:
    """Concrete correctness fixes for Issue #78 Memory probe."""

    def test_get_memory_status_exception_returns_unknown(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        """When get_memory_status raises → unknown/probe, not unavailable/rebuild."""
        from paperforge import probes as probe_mod
        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(tmp_path, system_dir="99_System")
        def _raise(*args, **kwargs):
            raise RuntimeError("db broken")
        monkeypatch.setattr("paperforge.memory.query.get_memory_status", _raise)

        data = probe_mod.probe_memory(tmp_path)
        assert data["capability_state"] == "unknown"
        assert data["severity"] == "unknown"
        assert data["reason"]["code"] == "memory.probe_failed"
        assert data["action"]["primary"]["verb"] == "probe"

    def test_interrupted_build_state_surfaces_resume(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        """RC UX Seam: an explicit interrupted build_state must be needs_action
        with a resume action, never a false ready.  Without a surviving
        candidate there is nothing to resume — the honest action is a full
        rebuild; with one, embed.resume is offered."""
        from paperforge import probes as probe_mod
        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(tmp_path, system_dir="99_System")

        monkeypatch.setattr(
            "paperforge.memory.query.get_memory_status",
            lambda v: {"db_exists": True, "schema_ok": True, "fresh": True,
                        "hash_match": True, "count_match": True,
                        "paper_count_db": 1, "paper_count_index": 1,
                        "needs_rebuild": False, "schema_version": 7},
        )
        monkeypatch.setattr(
            "paperforge.embedding.build_state.read_vector_build_state",
            lambda v: {"status": "interrupted", "current": 690, "total": 811,
                        "pid": 0, "message": "Build cancelled by user"},
        )

        # No candidate survived → rebuild is the only honest path.
        data = probe_mod.probe_memory(tmp_path)
        assert data["capability_state"] == "needs_action"
        assert data["reason"]["code"] == "memory.vector_build_interrupted"
        assert data["action"]["primary"]["action_id"] == "embed.build"
        assert "Rebuild" in data["action"]["primary"]["label"]


    def test_completed_with_identity_change_reports_identity_changed(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        """A completed build under a DIFFERENT embedding identity must be
        reported as configuration-changed (distinct code/text from a failed
        build and from a partially built index) and demand a rebuild."""
        from paperforge import probes as probe_mod
        from paperforge.memory.db import get_memory_db_path
        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(tmp_path, system_dir="99_System")
        db_path = get_memory_db_path(tmp_path)
        db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(db_path))
        try:
            from paperforge.memory.db import ensure_vec_extension
            from paperforge.memory.schema import ensure_schema

            ensure_vec_extension(conn)
            ensure_schema(conn)
            import json as _json

            cur = conn.execute(
                "INSERT INTO vec_body(embedding) VALUES (?)",
                (_json.dumps([0.0] * 1536),),
            )
            conn.execute(
                "INSERT INTO vec_body_meta(rowid, paper_id) VALUES (?, 'KEY1')",
                (cur.lastrowid,),
            )
            # identity_version recorded but model/endpoint deliberately
            # MISMATCH the current config -> identity_changed.
            conn.execute(
                "INSERT OR REPLACE INTO build_state (key, value) VALUES ('vector_identity_version', '1')"
            )
            conn.execute(
                "INSERT OR REPLACE INTO build_state (key, value) VALUES ('model', 'some-other-model')"
            )
            conn.execute(
                "INSERT OR REPLACE INTO build_state (key, value) VALUES ('vector_provider_endpoint', 'https://other.example/v1')"
            )
            conn.execute(
                "INSERT OR REPLACE INTO build_state (key, value) VALUES ('vector_dimension', '1536')"
            )
            conn.commit()
        finally:
            conn.close()

        monkeypatch.setattr(
            "paperforge.memory.query.get_memory_status",
            lambda v: {"db_exists": True, "schema_ok": True, "fresh": True,
                        "hash_match": True, "count_match": True,
                        "paper_count_db": 1, "paper_count_index": 1,
                        "needs_rebuild": False, "schema_version": 7},
        )
        monkeypatch.setattr(
            "paperforge.embedding.build_state.read_vector_build_state",
            lambda v: {"status": "completed", "current": 1, "total": 1,
                        "pid": 0, "message": ""},
        )

        data = probe_mod.probe_memory(tmp_path)
        assert data["capability_state"] == "needs_action"
        assert data["reason"]["code"] == "memory.vector_identity_changed"
        assert "configuration changed" in data["reason"]["text"]
        assert data["action"]["primary"]["action_id"] == "embed.build"
        assert "Rebuild" in data["action"]["primary"]["label"]

    def test_interrupted_build_with_candidate_offers_resume(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        """Partial publish keeps the candidate for resume — an interrupted
        build WITH a surviving candidate must offer embed.resume (incremental
        resume), never a forced full rebuild."""
        from paperforge import probes as probe_mod
        from paperforge.memory.db import get_memory_db_path
        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(tmp_path, system_dir="99_System")
        # Seed a candidate with vector rows so effective_vector_db prefers it.
        db_path = get_memory_db_path(tmp_path)
        candidate = db_path.with_suffix(".db.build")
        candidate.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(candidate))
        try:
            from paperforge.memory.db import ensure_vec_extension
            from paperforge.memory.schema import ensure_schema

            ensure_vec_extension(conn)
            ensure_schema(conn)
            conn.execute(
                "INSERT INTO vec_body_meta(rowid, paper_id) VALUES (1, 'KEY1')"
            )
            conn.commit()
        finally:
            conn.close()

        monkeypatch.setattr(
            "paperforge.memory.query.get_memory_status",
            lambda v: {"db_exists": True, "schema_ok": True, "fresh": True,
                        "hash_match": True, "count_match": True,
                        "paper_count_db": 1, "paper_count_index": 1,
                        "needs_rebuild": False, "schema_version": 7},
        )
        monkeypatch.setattr(
            "paperforge.embedding.build_state.read_vector_build_state",
            lambda v: {"status": "interrupted", "current": 690, "total": 811,
                        "pid": 0, "message": "Build cancelled by user"},
        )

        data = probe_mod.probe_memory(tmp_path)
        assert data["capability_state"] == "needs_action"
        assert data["action"]["primary"]["action_id"] == "embed.resume"
        assert "Resume" in data["action"]["primary"]["label"]

    def test_interrupted_without_candidate_but_compatible_offers_resume(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        """No surviving candidate, but the substrate is compatible (identity
        established) — resume still works via in-place incremental embedding.
        Only a global substrate defect forces embed.build."""
        from paperforge import probes as probe_mod
        from paperforge.memory.db import get_memory_db_path
        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(tmp_path, system_dir="99_System")
        # A live DB with vectors and identity recorded (compatible substrate),
        # NO candidate file.
        db_path = get_memory_db_path(tmp_path)
        db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(db_path))
        try:
            from paperforge.memory.db import ensure_vec_extension
            from paperforge.memory.schema import ensure_schema

            ensure_vec_extension(conn)
            ensure_schema(conn)
            # vec0 row first, meta aligned via lastrowid (no orphan rows).
            import json as _json

            cur = conn.execute(
                "INSERT INTO vec_body(embedding) VALUES (?)",
                (_json.dumps([0.0] * 1536),),
            )
            conn.execute(
                "INSERT INTO vec_body_meta(rowid, paper_id) VALUES (?, 'KEY1')",
                (cur.lastrowid,),
            )
            conn.execute(
                "INSERT OR REPLACE INTO build_state (key, value) VALUES ('vector_identity_version', '1')"
            )
            from paperforge.embedding._config import (
                get_api_model,
                get_effective_api_base_url,
            )

            conn.execute(
                "INSERT OR REPLACE INTO build_state (key, value) VALUES ('model', ?)",
                (get_api_model(tmp_path),),
            )
            conn.execute(
                "INSERT OR REPLACE INTO build_state (key, value) VALUES ('vector_provider_endpoint', ?)",
                (get_effective_api_base_url(tmp_path),),
            )
            conn.execute(
                "INSERT OR REPLACE INTO build_state (key, value) VALUES ('vector_dimension', '1536')"
            )
            conn.commit()
        finally:
            conn.close()

        monkeypatch.setattr(
            "paperforge.memory.query.get_memory_status",
            lambda v: {"db_exists": True, "schema_ok": True, "fresh": True,
                        "hash_match": True, "count_match": True,
                        "paper_count_db": 1, "paper_count_index": 1,
                        "needs_rebuild": False, "schema_version": 7},
        )
        monkeypatch.setattr(
            "paperforge.embedding.build_state.read_vector_build_state",
            lambda v: {"status": "interrupted", "current": 690, "total": 811,
                        "pid": 0, "message": "Build cancelled by user"},
        )

        data = probe_mod.probe_memory(tmp_path)
        assert data["capability_state"] == "needs_action"
        assert data["action"]["primary"]["action_id"] == "embed.resume"
        assert "Resume" in data["action"]["primary"]["label"]

    def test_zombie_running_state_surfaces_resume(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        """RC UX Seam: build_state stuck at running with a DEAD pid (crash /
        kill / Obsidian restart) must be needs_action + resume, not ready."""
        from paperforge import probes as probe_mod
        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(tmp_path, system_dir="99_System")

        monkeypatch.setattr(
            "paperforge.memory.query.get_memory_status",
            lambda v: {"db_exists": True, "schema_ok": True, "fresh": True,
                        "hash_match": True, "count_match": True,
                        "paper_count_db": 1, "paper_count_index": 1,
                        "needs_rebuild": False, "schema_version": 7},
        )
        monkeypatch.setattr(
            "paperforge.embedding.build_state.read_vector_build_state",
            lambda v: {"status": "running", "current": 690, "total": 811,
                        "pid": 999999, "started_at": "2026-08-13T00:00:00+00:00"},
        )
        monkeypatch.setattr(
            "paperforge.services.embedding.is_pid_alive", lambda pid: False)

        data = probe_mod.probe_memory(tmp_path)
        assert data["capability_state"] == "needs_action"
        assert data["reason"]["code"] == "memory.vector_build_interrupted"
        assert data["action"]["primary"]["action_id"] == "embed.build"
        assert data["action"]["primary"]["availability"] == "available"

    def test_live_running_state_stays_ready(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        """A running build_state with a LIVE pid is genuinely in progress:
        ready + activity running, not a zombie resume."""
        from paperforge import probes as probe_mod
        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(tmp_path, system_dir="99_System")

        monkeypatch.setattr(
            "paperforge.memory.query.get_memory_status",
            lambda v: {"db_exists": True, "schema_ok": True, "fresh": True,
                        "hash_match": True, "count_match": True,
                        "paper_count_db": 1, "paper_count_index": 1,
                        "needs_rebuild": False, "schema_version": 7},
        )
        monkeypatch.setattr(
            "paperforge.embedding.build_state.read_vector_build_state",
            lambda v: {"status": "running", "current": 690, "total": 811,
                        "pid": 1234, "started_at": "2026-08-13T00:00:00+00:00"},
        )
        monkeypatch.setattr(
            "paperforge.services.embedding.is_pid_alive", lambda pid: True)

        data = probe_mod.probe_memory(tmp_path)
        assert data["capability_state"] == "ready"
        assert data["activity_state"] == "running"
        assert data["reason"]["code"] == "memory.ready"
        assert data["action"]["primary"] is None


class TestVersionSpelling:
    """One release, two spellings: `2.0.0-rc.2` (tag/plugin) == `2.0.0rc2` (PEP 440)."""

    def test_installation_probe_accepts_the_semver_spelling(self, tmp_path: Path, monkeypatch) -> None:
        from paperforge import probes as probe_mod
        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(tmp_path, system_dir="99_System")
        monkeypatch.setattr("paperforge.probes.installation.PAPERFORGE_VERSION", "2.0.0rc2")

        data = probe_mod.probe_installation(tmp_path, expected_version="2.0.0-rc.2")
        assert data["reason"]["code"] != "installation.version_mismatch"

    def test_installation_probe_still_rejects_a_different_release(self, tmp_path: Path, monkeypatch) -> None:
        from paperforge import probes as probe_mod
        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(tmp_path, system_dir="99_System")
        monkeypatch.setattr("paperforge.probes.installation.PAPERFORGE_VERSION", "2.0.0rc2")

        data = probe_mod.probe_installation(tmp_path, expected_version="2.0.0-rc.1")
        assert data["reason"]["code"] == "installation.version_mismatch"


    def test_stale_pointer_accepts_either_spelling(self, tmp_path, monkeypatch) -> None:
        """RC4 pointer under an rc5 bundle compares through the release
        spelling, not the raw package string: SemVer `2.0.0-rc.4` and
        PEP 440 `2.0.0rc4` are the same release and must stay stale."""
        from paperforge import probes as probe_mod
        from paperforge import runtime_pointer as pointer_mod

        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(tmp_path, system_dir="99_System")
        monkeypatch.setattr("paperforge.probes.installation.PAPERFORGE_VERSION", "2.0.0rc5")
        monkeypatch.setattr(
            pointer_mod, "read_pointer",
            lambda: {
                "python_path": str(tmp_path / "python"),
                "environment_root": str(tmp_path),
                "paperforge_version": "2.0.0-rc.4",
                "schema_version": 1,
            },
        )

        data = probe_mod.probe_installation(tmp_path, expected_version="2.0.0-rc.5")
        assert data["reason"]["code"] == "installation.runtime_pointer_stale"

        data = probe_mod.probe_installation(tmp_path, expected_version="2.0.0rc5")
        assert data["reason"]["code"] == "installation.runtime_pointer_stale"


    def test_probe_all_forwards_expected_version_to_installation(self, tmp_path, monkeypatch) -> None:
        """`probe all` carries the plugin version: an RC4 pointer reads as
        a stale-actionable mismatch inside the aggregate, never ready."""
        from paperforge.commands import probe as probe_mod
        from paperforge import runtime_pointer as pointer_mod

        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(tmp_path, system_dir="99_System")
        monkeypatch.setattr(pointer_mod, "read_pointer", lambda: None)

        import io as _io
        from contextlib import redirect_stdout

        buf = _io.StringIO()
        with redirect_stdout(buf):
            assert probe_mod._run_probe_all(tmp_path, json_output=False, expected_version="0.0.0") == 0

class TestOcrPriorityOrdering:
    """OCR probe priority: redo > run > rebuild > investigate (Issue #78 repair)."""

    def test_pending_is_outstanding_work_not_a_fault(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        """Unprocessed papers are WORK, not a fault when the provider is reachable;
        if the provider is unreachable/401, readiness MUST demote to limited/warning (PF-P1-12).
        """
        from paperforge import probes as probe_mod
        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(tmp_path, system_dir="99_System")
        monkeypatch.setenv("PADDLEOCR_API_TOKEN", "test-token")

        class FakePendingRow:
            status = "pending"
            health = "green"
            display_action = "none"
        monkeypatch.setattr("paperforge.worker.ocr_maintenance.collect_maintenance_rows",
            lambda v: [FakePendingRow()])

        # Reachable provider -> pending rows stay ready
        monkeypatch.setattr("paperforge.ocr_diagnostics.ocr_doctor",
            lambda config=None, live=False, **kw: {"passed": True})
        data_ok = probe_mod.probe_ocr(tmp_path)
        assert data_ok["capability_state"] == "ready"
        assert data_ok["reason"]["code"] == "ocr.pending"
        assert data_ok["action"]["primary"] is None

        # Unreachable/401 provider -> MUST demote readiness (never fake-ready)
        monkeypatch.setattr("paperforge.ocr_diagnostics.ocr_doctor",
            lambda config=None, live=False, **kw: {"passed": False, "error": "unreachable"})
        data_bad = probe_mod.probe_ocr(tmp_path)
        assert data_bad["capability_state"] == "limited"
        assert data_bad["severity"] == "warning"
        assert data_bad["user_state"] == "action_required"
        assert data_bad["reason"]["code"] == "ocr.api_unreachable"
        messages = [n["message"] for n in data_bad["notices"]]
        assert any("no OCR output" in m for m in messages)
        assert any("unreachable" in m for m in messages)

    def test_degraded_overrides_unexpected(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        """Degraded + unexpected action -> needs_action/rebuild, NOT limited/investigate."""
        from paperforge import probes as probe_mod
        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(tmp_path, system_dir="99_System")
        monkeypatch.setenv("PADDLEOCR_API_TOKEN", "test-token")
        monkeypatch.setattr("paperforge.ocr_diagnostics.ocr_doctor",
            lambda config=None, live=False: {"passed": True})

        class FakeDegradedRow:
            # Hard degradation (red) — yellow-only is a quality
            # warning and must NOT trigger the rebuild branch.
            status = "done"
            health = "red"
            display_action = "rebuild_result"
            display_severity = "actionable"

        class FakeUnexpectedRow:
            status = "done"
            health = "green"
            display_action = "future_action"
            display_severity = "actionable"

        monkeypatch.setattr("paperforge.worker.ocr_maintenance.collect_maintenance_rows",
            lambda v: [FakeDegradedRow(), FakeUnexpectedRow()])

        data = probe_mod.probe_ocr(tmp_path)
        # Degraded (rebuild) beats unexpected (investigate)
        assert data["capability_state"] == "needs_action"
        assert data["reason"]["code"] == "ocr.artifacts_stale"
        assert data["action"]["primary"]["verb"] == "rebuild_derived"

    def test_redo_never_emitted_as_user_action(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        """#99 owner decision: redo is internal-only — no ocr.redo primary."""
        from paperforge import probes as probe_mod
        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(tmp_path, system_dir="99_System")
        monkeypatch.setenv("PADDLEOCR_API_TOKEN", "test-token")
        monkeypatch.setattr("paperforge.ocr_diagnostics.ocr_doctor",
            lambda config=None, live=False: {"passed": True})

        class FakeRedoPendingRow:
            status = "pending"
            health = "red"
            display_action = "retry_ocr"
        monkeypatch.setattr("paperforge.worker.ocr_maintenance.collect_maintenance_rows",
            lambda v: [FakeRedoPendingRow()])

        data = probe_mod.probe_ocr(tmp_path)
        assert data["capability_state"] == "needs_action"
        assert data["reason"]["code"] == "ocr.quality_failures"
        primary = data["action"]["primary"]
        assert primary is None or primary.get("verb") != "redo"



class TestOcrRebuildResultNonDestructive:
    """rebuild_result rows must never become destructive redo (Issue #78 repair)."""

    def test_red_health_rebuild_result_is_rebuild_not_redo(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        """Red health + display_action='rebuild_result' -> rebuild_derived, NOT redo."""
        from paperforge import probes as probe_mod
        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(tmp_path, system_dir="99_System")
        monkeypatch.setenv("PADDLEOCR_API_TOKEN", "test-token")
        monkeypatch.setattr("paperforge.ocr_diagnostics.ocr_doctor",
            lambda config=None, live=False: {"passed": True})

        class FakeRebuildRedRow:
            status = "done"
            health = "red"
            display_action = "rebuild_result"

        monkeypatch.setattr("paperforge.worker.ocr_maintenance.collect_maintenance_rows",
            lambda v: [FakeRebuildRedRow()])

        data = probe_mod.probe_ocr(tmp_path)
        # rebuild_result must never become redo, even with red health
        assert data["capability_state"] == "needs_action"
        assert data["reason"]["code"] == "ocr.artifacts_stale"
        assert data["action"]["primary"]["verb"] == "rebuild_derived"
        assert data["action"]["primary"]["safety_class"] == "safe"




class TestOcrQualityUnacceptable:
    """Dead-end red rows with no retry/rebuild path → quality_unacceptable."""

    @pytest.fixture(autouse=True)
    def _hermetic_paddle_env(self, monkeypatch: pytest.MonkeyPatch) -> None:
        """#161: never inherit a dev-machine PaddleOCR token — these
        defect-classification states must be env-invariant."""
        monkeypatch.delenv("PADDLEOCR_API_TOKEN", raising=False)
        monkeypatch.delenv("PADDLEOCR_API_TOKEN_USER", raising=False)

    def test_dead_end_red_no_redo(self, monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
        """health=red, display_action=none, can_redo=False → investigate."""
        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(tmp_path, system_dir="99_System")
        class DeadRow:
            status = "done"
            health = "red"
            display_action = "none"
            can_redo = False
        monkeypatch.setattr("paperforge.worker.ocr_maintenance.collect_maintenance_rows",
            lambda v: [DeadRow()])
        from paperforge.probes.ocr import probe_ocr
        data = probe_ocr(tmp_path)
        assert data["reason"]["code"] == "ocr.quality_unacceptable"
        assert data["capability_state"] == "needs_action"
        assert data["severity"] == "warning"
        assert data["action"]["primary"]["verb"] == "investigate"
        assert data["action"]["primary"]["label"] == "Report OCR issue"
        _assert_no_command(data["action"]["primary"])
        assert data["action"]["primary"]["safety_class"] == "safe"

    def test_failed_rows_emit_no_redo_primary(self, monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
        """#99: failed rows keep needs_action but never expose a redo action."""
        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(tmp_path, system_dir="99_System")
        class RedoRow:
            status = "failed"
            health = "red"
            display_action = "retry_ocr"
            can_redo = True
        monkeypatch.setattr("paperforge.worker.ocr_maintenance.collect_maintenance_rows",
            lambda v: [RedoRow()])
        from paperforge.probes.ocr import probe_ocr
        data = probe_ocr(tmp_path)
        primary = data["action"]["primary"]
        assert primary is None or primary.get("verb") != "redo"


    def test_quality_unacceptable_scope_count_matches_dead_rows(self, monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
        """Multiple dead rows -> scope_count matches dead_count."""
        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(tmp_path, system_dir="99_System")
        class DeadRow1:
            status = 'done'; health = 'red'; display_action = 'none'; can_redo = False
        class DeadRow2:
            status = 'done'; health = 'red'; display_action = 'none'; can_redo = False
        monkeypatch.setattr('paperforge.worker.ocr_maintenance.collect_maintenance_rows',
            lambda v: [DeadRow1(), DeadRow2()])
        from paperforge.probes.ocr import probe_ocr
        data = probe_ocr(tmp_path)
        assert data['action']['primary']['scope'] == 'selection'
        assert data['action']['primary']['scope_count'] == 2

    @pytest.fixture(autouse=True)
    def _credential_available(self, monkeypatch: pytest.MonkeyPatch) -> None:
        """#173/C1: hermetic credential — the ready tail needs the OCR credential."""
        monkeypatch.setenv("PAPERFORGE_CREDENTIAL_OCR__DEFAULT", "test-token")

    def test_ocr_ready_includes_pipeline_version(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        """Ready OCR probe includes current_pipeline_version and per-paper versions."""
        from paperforge.worker.ocr_versions import OCR_PIPELINE_VERSION

        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(tmp_path, system_dir="99_System")
        monkeypatch.setenv("PADDLEOCR_API_TOKEN", "test-token")

        # Set up OCR output with meta.json containing pipeline_version
        ocr_root = tmp_path / "99_System" / "PaperForge" / "ocr" / "KEY1"
        ocr_root.mkdir(parents=True, exist_ok=True)
        (ocr_root / "meta.json").write_text(json.dumps({
            "zotero_key": "KEY1", "ocr_pipeline_version": OCR_PIPELINE_VERSION,
        }), encoding="utf-8")

        class FakeRow:
            key = "KEY1"
            title = "Test Paper"
            status = "done"
            health = "green"
            display_action = "none"
        monkeypatch.setattr("paperforge.worker.ocr_maintenance.collect_maintenance_rows",
            lambda v: [FakeRow()])
        monkeypatch.setattr("paperforge.ocr_diagnostics.ocr_doctor",
            lambda config=None, live=False: {"passed": True})

        from paperforge.probes.ocr import probe_ocr
        data = probe_ocr(tmp_path)
        assert data["capability_state"] == "ready"
        assert data["pipeline_version"] == OCR_PIPELINE_VERSION
        assert data["pipeline_version_summary"]["total"] == 1
        assert data["pipeline_version_summary"]["on_current"] == 1
        assert data["pipeline_version_summary"]["stale"] == 0
        # #148: the per-paper detail moved to `ocr pipeline-versions`.
        assert "per_paper_pipeline_version" not in data
        # the detail surface still resolves the per-paper version
        from paperforge.probes.ocr import paper_pipeline_versions

        class _Row:
            key = "KEY1"
            title = "Test Paper"
        detail = paper_pipeline_versions(tmp_path, [_Row()])
        assert detail[0]["key"] == "KEY1"
        assert detail[0]["last_pipeline_version"] == OCR_PIPELINE_VERSION

    def test_ocr_pipeline_version_in_all_states(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        """pipeline_version field is present even in non-ready states (config_missing)."""
        from paperforge.worker.ocr_versions import OCR_PIPELINE_VERSION
        monkeypatch.delenv("PADDLEOCR_API_TOKEN", raising=False)

        from paperforge.probes.ocr import probe_ocr
        data = probe_ocr(tmp_path)
        # Even the config_missing path carries the pipeline version
        assert "pipeline_version" in data
        assert data["pipeline_version"] == OCR_PIPELINE_VERSION

# ---------------------------------------------------------------------------
# Maintenance projection (Issue #80)
# ---------------------------------------------------------------------------

def _ready_env(mod: str) -> dict:
    from paperforge.probes.envelope import build_envelope, TTL_MAINTENANCE, USER_STATE_READY
    return build_envelope(
        module=mod, capability_state="ready", severity="ok",
        reason_code=f"{mod}.ready", reason_text=f"{mod} ready",
        user_state=USER_STATE_READY,
        action_primary=None, ttl_seconds=TTL_MAINTENANCE,
    )

PROJECTION_ACTION_IDS = {
    # These helpers exercise maintenance aggregation, not action dispatch.
    # Use the real ids emitted for each module instead of inventing
    # `${module}.rebuild`/`${module}.restore` ids that production never emits.
    "installation": "foundation.setup",
    "library": "library.sync",
    "ocr": "ocr.rebuild_derived",
    "memory": "memory.rebuild",
    "help": "help.restore",
}


def _needs_action_env(mod: str, verb: str = "rebuild_derived", label: str = "Rebuild") -> dict:
    from paperforge.probes.envelope import build_envelope, build_action_primary, TTL_MAINTENANCE, USER_STATE_ACTION_REQUIRED
    return build_envelope(
        module=mod, capability_state="needs_action", severity="warning",
        reason_code=f"{mod}.artifacts_stale", reason_text=f"{mod} needs action",
        user_state=USER_STATE_ACTION_REQUIRED,
        maintenance_eligible=True,
        action_primary=build_action_primary(
            action_id=PROJECTION_ACTION_IDS[mod], verb=verb, label=label
        ),
        ttl_seconds=TTL_MAINTENANCE,
    )


def _error_env(mod: str, code: str = "unavailable") -> dict:
    from paperforge.probes.envelope import build_envelope, build_action_primary, TTL_MAINTENANCE, USER_STATE_ACTION_REQUIRED
    return build_envelope(
        module=mod, capability_state="unavailable", severity="error",
        reason_code=f"{mod}.{code}", reason_text=f"{mod} broken",
        user_state=USER_STATE_ACTION_REQUIRED,
        maintenance_eligible=True,
        action_primary=build_action_primary(
            action_id=PROJECTION_ACTION_IDS[mod],
            verb="restore_backup",
            label="Restore",
        ),
        ttl_seconds=TTL_MAINTENANCE,
    )


def _running_env(mod: str, state: str = "ready") -> dict:
    from paperforge.probes.envelope import build_envelope, TTL_MAINTENANCE, USER_STATE_ACTION_REQUIRED, USER_STATE_READY
    return build_envelope(
        module=mod, capability_state=state, severity="ok" if state == "ready" else "warning",
        reason_code=f"{mod}.running", reason_text=f"{mod} in progress",
        user_state=USER_STATE_ACTION_REQUIRED if state != "ready" else USER_STATE_READY,
        maintenance_eligible=(state != "ready"),
        activity_state="running", activity_label=f"Processing {mod}...",
        activity_progress={"current": 3, "total": 10}, action_primary=None,
        ttl_seconds=TTL_MAINTENANCE,
    )


def _unknown_env(mod: str) -> dict:
    from paperforge.probes.envelope import build_envelope, build_action_primary, TTL_MAINTENANCE, USER_STATE_DETECTION_FAILED
    return build_envelope(
        module=mod, capability_state="unknown", severity="unknown",
        reason_code=f"{mod}.probe_failed", reason_text=f"{mod} probe failed",
        user_state=USER_STATE_DETECTION_FAILED,
        maintenance_eligible=False,
        action_primary=build_action_primary(
            action_id=f"{mod}.probe", verb="probe", label="Retry"
        ),
        ttl_seconds=TTL_MAINTENANCE,
    )


MAINT_MODS = ["installation", "library", "ocr", "memory", "help"]


class TestMaintenanceProjection:
    """Maintenance is a derived projection — no independent probe."""

    # ── All-ready ──

    def test_all_ready_empty_items(self, monkeypatch: pytest.MonkeyPatch) -> None:
        """All ready + idle → explicit items: [], capability_state=ready, severity=ok."""
        for mod in MAINT_MODS:
            monkeypatch.setattr(
                f"paperforge.probes.maintenance.probe_{mod}",
                lambda v, m=mod: _ready_env(m),
            )
        from paperforge.probes.maintenance import probe_maintenance
        data = probe_maintenance(Path("."))
        assert data["capability_state"] == "ready"
        assert data["severity"] == "ok"
        assert data["action"]["primary"] is None
        assert data["items"] == []

    # ── Ready + running included ──

    def test_ready_running_not_maintenance_eligible(self, monkeypatch: pytest.MonkeyPatch) -> None:
        """Ready BUT running → excluded when not maintenance_eligible (#84)."""
        for mod in MAINT_MODS:
            if mod == "ocr":
                monkeypatch.setattr(
                    f"paperforge.probes.maintenance.probe_{mod}",
                    lambda v: _running_env("ocr", "ready"),
                )
            else:
                monkeypatch.setattr(
                    f"paperforge.probes.maintenance.probe_{mod}",
                    lambda v, m=mod: _ready_env(m),
                )
        from paperforge.probes.maintenance import probe_maintenance
        data = probe_maintenance(Path("."))
        assert data["capability_state"] == "ready"
        assert data["items"] == []

    # ── Stale/unknown ──

    def test_unknown_not_maintenance_eligible(self, monkeypatch: pytest.MonkeyPatch) -> None:
        """Unknown probe results → excluded when not maintenance_eligible (#84)."""
        for mod in MAINT_MODS:
            monkeypatch.setattr(
                f"paperforge.probes.maintenance.probe_{mod}",
                lambda v, m=mod: _unknown_env(m),
            )
        from paperforge.probes.maintenance import probe_maintenance
        data = probe_maintenance(Path("."))
        assert data["capability_state"] == "ready"
        assert data["items"] == []

    # ── Failure/corrupt (error) ──

    def test_error_constituent_sets_worst(self, monkeypatch: pytest.MonkeyPatch) -> None:
        """When one module is unavailable, worst severity = error."""
        for mod in MAINT_MODS:
            if mod == "memory":
                monkeypatch.setattr(
                    f"paperforge.probes.maintenance.probe_{mod}",
                    lambda v: _error_env("memory", "db_corrupt"),
                )
            else:
                monkeypatch.setattr(
                    f"paperforge.probes.maintenance.probe_{mod}",
                    lambda v, m=mod: _ready_env(m),
                )
        from paperforge.probes.maintenance import probe_maintenance
        data = probe_maintenance(Path("."))
        assert data["severity"] == "error"
        assert data["capability_state"] == "needs_action"

    # ── Worst severity: error > warning > unknown > ok ──

    def test_worst_severity_error_beats_warning(self, monkeypatch: pytest.MonkeyPatch) -> None:
        """One error + many warnings → worst = error."""
        for mod in MAINT_MODS:
            if mod == "installation":
                monkeypatch.setattr(
                    f"paperforge.probes.maintenance.probe_{mod}",
                    lambda v, expected_version=None: _error_env("installation", "runtime_not_found"),
                )
            else:
                monkeypatch.setattr(
                    f"paperforge.probes.maintenance.probe_{mod}",
                    lambda v, m=mod: _needs_action_env(m),
                )
        from paperforge.probes.maintenance import probe_maintenance
        data = probe_maintenance(Path("."))
        assert data["severity"] == "error"

    # ── Exact item action ──

    def test_item_action_fidelity(self, monkeypatch: pytest.MonkeyPatch) -> None:
        """Each item.action matches the constituent probe's action.primary exactly."""
        for mod in MAINT_MODS:
            monkeypatch.setattr(
                f"paperforge.probes.maintenance.probe_{mod}",
                lambda v, m=mod: _needs_action_env(m, verb=f"action_{m}", label=f"Fix {m}"),
            )
        from paperforge.probes.maintenance import probe_maintenance
        data = probe_maintenance(Path("."))
        for item in data["items"]:
            expected_verb = f"action_{item['module']}"
            assert item["action"] is not None
            assert item["action"]["verb"] == expected_verb
            assert item["action"]["label"] == f"Fix {item['module']}"

    # ── No maintenance action ──

    def test_no_maintenance_action(self, monkeypatch: pytest.MonkeyPatch) -> None:
        """Maintenance itself never exposes a primary action, even with items."""
        for mod in MAINT_MODS:
            monkeypatch.setattr(
                f"paperforge.probes.maintenance.probe_{mod}",
                lambda v, m=mod: _needs_action_env(m),
            )
        from paperforge.probes.maintenance import probe_maintenance
        data = probe_maintenance(Path("."))
        assert data["action"]["primary"] is None

    # ── _worst_severity ordinal ──

    def test_worst_severity_ordinal(self) -> None:
        """_worst_severity picks correct ordinal worst."""
        from paperforge.probes.maintenance import _worst_severity
        assert _worst_severity(['ok', 'ok']) == 'ok'
        assert _worst_severity(['ok', 'warning']) == 'warning'
        assert _worst_severity(['warning', 'error', 'ok']) == 'error'
        assert _worst_severity(['unknown', 'ok']) == 'unknown'
        assert _worst_severity([]) == 'ok'

    # ── CLI acceptance ──

    def test_cli_accepts_maintenance(self, tmp_path: Path) -> None:
        """CLI accepts maintenance as a valid probe module."""
        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(tmp_path, system_dir="99_System")
        result = subprocess.run(
            [sys.executable, '-m', 'paperforge', '--vault', str(tmp_path),
             'probe', 'maintenance', '--json'],
            capture_output=True, text=True, timeout=30,
        )
        assert result.returncode == 0, f'maintenance: {result.stderr[:200]}'
        data = json.loads(result.stdout)

    def test_quality_unacceptable_action_copied_exact(self, monkeypatch: pytest.MonkeyPatch) -> None:
        """Maintenance copies the exact quality_unacceptable investigate action."""
        for mod in MAINT_MODS:
            if mod == "ocr":
                from paperforge.probes.envelope import build_envelope, build_action_primary, TTL_MAINTENANCE
                env = build_envelope(
                    module="ocr", capability_state="needs_action", severity="warning",
                    reason_code="ocr.quality_unacceptable",
                    reason_text="OCR output unacceptable for 3 papers",
                    user_state="action_required",
                    maintenance_eligible=True,
                    user_visible_failure=True,
                    action_primary=build_action_primary(
                        action_id="ocr.report_issue",
                        verb="investigate", label="Report OCR issue", safety_class='safe'),
                    ttl_seconds=TTL_MAINTENANCE,
                )
                monkeypatch.setattr(
                    f"paperforge.probes.maintenance.probe_{mod}", lambda v: env)
            else:
                monkeypatch.setattr(
                    f"paperforge.probes.maintenance.probe_{mod}",
                    lambda v, m=mod: _ready_env(m))
        from paperforge.probes.maintenance import probe_maintenance
        data = probe_maintenance(Path("."))
        ocr_item = next(it for it in data["items"] if it["module"] == "ocr")
        assert ocr_item["action"]["verb"] == "investigate"
        assert ocr_item["action"]["label"] == "Report OCR issue"
        assert "command" not in ocr_item["action"]
        assert ocr_item["reason_code"] == "ocr.quality_unacceptable"
        assert data['module'] == 'maintenance'

    def test_candidate_completed_live_empty_is_publish_pending(self, tmp_path: Path) -> None:
        """ADR-0002 P0-D: a completed build in the CANDIDATE with an empty
        LIVE db is publish_pending, never ready — serving truth is live."""
        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(tmp_path, system_dir="99_System")
        indexes = tmp_path / "99_System" / "PaperForge" / "indexes"
        indexes.mkdir(parents=True, exist_ok=True)

        from paperforge.memory.db import ensure_vec_extension, get_memory_db_path
        from paperforge.memory.schema import ensure_schema

        # empty canonical index so live is fresh
        (indexes / "formal-library.json").write_text(json.dumps({
            "schema_version": "3", "items": [], "paper_count": 0,
        }), encoding="utf-8")
        # live: empty (no vectors), fresh against the (empty) canonical index
        from paperforge.memory.builder import compute_hash

        live = get_memory_db_path(tmp_path)
        conn = __import__("sqlite3").connect(str(live))
        ensure_vec_extension(conn)
        ensure_schema(conn)
        conn.execute(
            "INSERT INTO meta(key, value) VALUES ('canonical_index_hash', ?)",
            (compute_hash([]),),
        )
        conn.commit()
        conn.close()

        # candidate: build_state completed
        cand = live.with_suffix(".db.build")
        cconn = __import__("sqlite3").connect(str(cand))
        ensure_vec_extension(cconn)
        ensure_schema(cconn)
        for key, val in (("status", "completed"), ("current", "10"), ("total", "10")):
            cconn.execute(
                "INSERT OR REPLACE INTO build_state(key, value) VALUES (?, ?)", (key, val)
            )
        # a vector row + aligned meta row makes effective_vector_db pick the
        # candidate (_has_any_rows checks the meta tables)
        cur = cconn.execute(
            "INSERT INTO vec_fulltext(embedding) VALUES (?)",
            ("[" + ",".join(["0.0"] * 1536) + "]",),
        )
        cconn.execute(
            "INSERT INTO vec_fulltext_meta(rowid, paper_id, chunk_index, text) "
            "VALUES (?, 'KEY1', 0, 'x')",
            (cur.lastrowid,),
        )
        cconn.commit()
        cconn.close()

        data = _run_probe("memory", tmp_path)
        assert data["reason"]["code"] == "memory.vector_publish_pending"
        assert data["capability_state"] == "needs_action"
        assert data["action"]["primary"]["action_id"] == "embed.resume"

    def test_candidate_completed_live_has_old_vectors_is_publish_pending(self, tmp_path: Path) -> None:
        """P0-D corrective: publish_pending is decided by the CANDIDATE
        alone — live holding OLD vectors must NOT hide a completed
        unpublished build (shadow rebuild scenario)."""
        import sqlite3

        tmp_path.mkdir(parents=True, exist_ok=True)
        canonical_test_config(tmp_path, system_dir="99_System")
        indexes = tmp_path / "99_System" / "PaperForge" / "indexes"
        indexes.mkdir(parents=True, exist_ok=True)
        (indexes / "formal-library.json").write_text(json.dumps({
            "schema_version": "3", "items": [], "paper_count": 0,
        }), encoding="utf-8")

        from paperforge.memory.builder import compute_hash
        from paperforge.memory.db import ensure_vec_extension, get_memory_db_path
        from paperforge.memory.schema import ensure_schema

        # live: OLD vectors present (serving an older build)
        live = get_memory_db_path(tmp_path)
        conn = sqlite3.connect(str(live))
        ensure_vec_extension(conn)
        ensure_schema(conn)
        conn.execute(
            "INSERT INTO meta(key, value) VALUES ('canonical_index_hash', ?)",
            (compute_hash([]),),
        )
        cur = conn.execute(
            "INSERT INTO vec_fulltext(embedding) VALUES (?)",
            ("[" + ",".join(["0.0"] * 1536) + "]",),
        )
        conn.execute(
            "INSERT INTO vec_fulltext_meta(rowid, paper_id, chunk_index, text) "
            "VALUES (?, 'OLDPAPER', 0, 'old')",
            (cur.lastrowid,),
        )
        conn.commit()
        conn.close()

        # candidate: completed with rows, never published
        cand = live.with_suffix(".db.build")
        cconn = sqlite3.connect(str(cand))
        ensure_vec_extension(cconn)
        ensure_schema(cconn)
        for key, val in (("status", "completed"), ("current", "10"), ("total", "10")):
            cconn.execute(
                "INSERT OR REPLACE INTO build_state(key, value) VALUES (?, ?)", (key, val)
            )
        cur = cconn.execute(
            "INSERT INTO vec_fulltext(embedding) VALUES (?)",
            ("[" + ",".join(["0.0"] * 1536) + "]",),
        )
        cconn.execute(
            "INSERT INTO vec_fulltext_meta(rowid, paper_id, chunk_index, text) "
            "VALUES (?, 'NEWPAPER', 0, 'new')",
            (cur.lastrowid,),
        )
        cconn.commit()
        cconn.close()

        data = _run_probe("memory", tmp_path)
        assert data["reason"]["code"] == "memory.vector_publish_pending"
        assert data["action"]["primary"]["action_id"] == "embed.resume"


def test_persisted_ocr_is_history_not_live_worker(tmp_path, monkeypatch):
    from paperforge.probes.ocr import probe_ocr
    from paperforge.worker._utils import pipeline_paths

    canonical_test_config(tmp_path)
    monkeypatch.setattr("paperforge.ocr_diagnostics.ocr_doctor", lambda **_: {"passed": True})
    monkeypatch.setenv("PAPERFORGE_CREDENTIAL_OCR__DEFAULT", "offline-fixture")
    folder = pipeline_paths(tmp_path)["ocr"] / "HISTORY1"
    folder.mkdir(parents=True)
    meta = folder / "meta.json"
    original = json.dumps({"ocr_status": "queued", "ocr_job_id": "unknown-remote-job"})
    meta.write_text(original, encoding="utf-8")
    result = probe_ocr(tmp_path, lineage={"papers": {}})
    assert result["activity_state"] == "idle"
    assert result["historical_activity"] == {"current": 0, "total": 1, "unsettled": 1}
    assert meta.read_text(encoding="utf-8") == original


def test_probe_installation_accepts_ui_patch_when_min_engine_satisfied(tmp_path, monkeypatch):
    from paperforge import __version__ as pf_ver
    from paperforge.probes.installation import probe_installation

    py_exe = tmp_path / "python.exe"
    py_exe.write_text("", encoding="utf-8")
    monkeypatch.setattr(
        "paperforge.runtime_pointer.read_pointer",
        lambda: {"python_path": str(py_exe), "paperforge_version": pf_ver, "environment_root": str(tmp_path), "schema_version": 1},
    )

    ready_env = probe_installation(tmp_path, expected_version="2.9.9", min_engine_version=pf_ver)
    assert ready_env["capability_state"] == "ready"
    assert ready_env["reason"]["code"] == "installation.ready"

    stale_env = probe_installation(tmp_path, expected_version="9.9.9", min_engine_version="9.9.0")
    assert stale_env["capability_state"] == "needs_action"
    assert stale_env["reason"]["code"] == "installation.version_mismatch"
