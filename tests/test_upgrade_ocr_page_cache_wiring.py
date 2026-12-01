"""Wiring tests: OCR page-cache candidate through vault upgrade (no UI/TS changes)."""

from __future__ import annotations

import json
import sys
import types
from pathlib import Path
from typing import Any

import pytest

from paperforge.services import vault_upgrade
from paperforge.services.vault_engine import write_vault_manifest
from tests.conftest import canonical_test_config

PREFIX = "cleanup.ocr_page_cache:"
DTO_ID = f"{PREFIX}test123"


def _install_stub(monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    """Locked-service seam: deterministic stub until the real helper ships."""
    state: dict[str, Any] = {
        "dto": {
            "id": DTO_ID,
            "path": "/engine/state/ocr-page-cache-migration.json",
            "reason": "stale rendered page images eligible for quarantine",
            "bytes": 123,
        },
        "pending": False,
        "refresh_calls": [],
        "refresh_result": {"candidate": DTO_ID, "refreshed": True},
        "refresh_error": None,
        "quarantine_calls": [],
        "quarantine_result": {"quarantined": 1, "errors": []},
        "read_calls": 0,
    }
    mod = types.ModuleType("paperforge.services.ocr_page_cache_migration")

    def read_page_cache_candidate(engine: Path) -> dict | None:
        state["read_calls"] += 1
        return dict(state["dto"]) if state["dto"] is not None else None

    def refresh_page_cache_candidate(vault: Path, engine: Path) -> dict | None:
        state["refresh_calls"].append((str(vault), str(engine)))
        if state["refresh_error"] is not None:
            raise RuntimeError(state["refresh_error"])
        res = state["refresh_result"]
        return dict(res) if isinstance(res, dict) else res

    def quarantine_page_cache_candidate(vault: Path, engine: Path, candidate_id: str) -> dict:
        state["quarantine_calls"].append((str(vault), str(engine), candidate_id))
        return json.loads(json.dumps(state["quarantine_result"]))

    def page_cache_audit_pending(engine: Path) -> bool:
        return bool(state["pending"])

    mod.read_page_cache_candidate = read_page_cache_candidate  # type: ignore[attr-defined]
    mod.refresh_page_cache_candidate = refresh_page_cache_candidate  # type: ignore[attr-defined]
    mod.quarantine_page_cache_candidate = quarantine_page_cache_candidate  # type: ignore[attr-defined]
    mod.page_cache_audit_pending = page_cache_audit_pending  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "paperforge.services.ocr_page_cache_migration", mod)
    return state


def _seed_current_vault(vault: Path) -> Path:
    vault.mkdir(parents=True, exist_ok=True)
    canonical_test_config(vault, system_dir=".paperforge")
    (vault / ".paperforge" / "indexes").mkdir(parents=True, exist_ok=True)
    (vault / ".paperforge" / "ocr").mkdir(parents=True, exist_ok=True)
    write_vault_manifest(vault)
    assert vault_upgrade.detect_vault_provenance(vault)["state"] == "standard_current"
    return vault


def test_inspect_appends_cached_dto_only_when_not_fast(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    state = _install_stub(monkeypatch)
    vault = _seed_current_vault(tmp_path / "vault")

    plan = vault_upgrade.inspect_vault_upgrade(vault)
    ids = [c["id"] for c in plan["cleanup_candidates"]]
    assert DTO_ID in ids
    dto = next(c for c in plan["cleanup_candidates"] if c["id"] == DTO_ID)
    assert set(dto) == {"id", "path", "reason", "bytes"}

    state["read_calls"] = 0
    fast = vault_upgrade.inspect_vault_upgrade(vault, fast_summary=True)
    assert DTO_ID not in [c["id"] for c in fast["cleanup_candidates"]]
    assert state["read_calls"] == 0


def test_manifest_state_pending_flag_opt_in(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    state = _install_stub(monkeypatch)
    vault = _seed_current_vault(tmp_path / "vault")

    state["pending"] = True
    plan = vault_upgrade.inspect_vault_upgrade(vault)
    assert plan["manifest_state"].get("ocr_page_cache_audit_pending") is True

    state["pending"] = False
    plan = vault_upgrade.inspect_vault_upgrade(vault)
    assert "ocr_page_cache_audit_pending" not in plan["manifest_state"]


def test_full_heal_refreshes_audit_and_never_fails_on_audit_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    state = _install_stub(monkeypatch)
    vault = _seed_current_vault(tmp_path / "vault")
    state["pending"] = True

    res = vault_upgrade.heal_vault_progressive(vault, run_reconcile=False, run_verify=False)
    assert state["refresh_calls"], "full background heal must refresh regardless of backfill_ocr"
    assert res["page_cache_audit"] == {"candidate": DTO_ID, "refreshed": True}

    state["pending"] = False
    res = vault_upgrade.heal_vault_progressive(vault, run_reconcile=False, run_verify=False)
    assert len(state["refresh_calls"]) == 1, "completed audit must not repeat during subsequent heals"
    assert res["page_cache_audit"] is None

    state["pending"] = True

    state["refresh_error"] = "boom"
    res = vault_upgrade.heal_vault_progressive(vault, run_reconcile=False, run_verify=False)
    assert res["page_cache_audit"] == {"error": "boom"}
    assert res["processed_workspaces"] == 0

    state["refresh_error"] = None
    state["refresh_calls"].clear()
    res = vault_upgrade.heal_vault_progressive(
        vault, limit=1, run_reconcile=False, run_verify=False
    )
    assert state["refresh_calls"] == []
    assert res["page_cache_audit"] is None


def test_audit_only_heal_touches_no_workspace_data(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    state = _install_stub(monkeypatch)
    vault = _seed_current_vault(tmp_path / "vault")
    note = vault / "Resources" / "Literature" / "Ortho" / "K1" / "K1.md"
    note.parent.mkdir(parents=True, exist_ok=True)
    note.write_bytes(b"# user bytes \xf0\x9f\xa7\xaa must stay\n")

    res = vault_upgrade.heal_vault_progressive(vault, page_cache_audit_only=True)
    assert res["audit_only"] is True
    assert res["page_cache_audit"] == {"candidate": DTO_ID, "refreshed": True}
    assert len(state["refresh_calls"]) == 1
    engine_arg = state["refresh_calls"][0][1]
    assert engine_arg == str(vault.resolve() / ".paperforge")
    assert note.read_bytes() == b"# user bytes \xf0\x9f\xa7\xaa must stay\n"


def _plan_with(*candidates: dict[str, Any]) -> dict[str, Any]:
    return {"cleanup_candidates": list(candidates)}


def test_quarantine_only_routes_prefix_via_helper(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    state = _install_stub(monkeypatch)
    vault = tmp_path / "vault"
    vault.mkdir()
    (vault / ".paperforge").mkdir()
    generic = vault / "stale.tmp"
    generic.write_bytes(b"x")
    sentinel = vault / "page-cache-report.json"
    sentinel.write_bytes(b"report")
    plan = _plan_with(
        {
            "id": "cleanup.generic",
            "path": str(generic),
            "reason": "generic",
            "bytes": 1,
        },
        {"id": DTO_ID, "path": str(sentinel), "reason": "page cache", "bytes": 6},
    )

    res = vault_upgrade._quarantine_residuals_only(
        vault, plan=plan, quarantine_residuals=False, quarantine_ids=["cleanup.generic", DTO_ID]
    )
    assert state["quarantine_calls"] == [
        (str(vault.resolve()), str((vault / ".paperforge").resolve()), DTO_ID)
    ]
    assert sentinel.exists(), "raw quarantine_move must never take the page-cache path"
    assert not generic.exists()
    assert res["status"] == "completed"


def test_quarantine_only_stale_page_cache_id_fails_visibly(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _install_stub(monkeypatch)
    vault = tmp_path / "vault"
    vault.mkdir()
    plan = _plan_with({"id": "cleanup.generic", "path": str(vault / "nope"), "reason": "g", "bytes": 0})

    res = vault_upgrade._quarantine_residuals_only(
        vault,
        plan=plan,
        quarantine_residuals=False,
        quarantine_ids=[f"{PREFIX}missing-report"],
    )
    assert res["status"] == "partial_success"
    assert any(
        e["step"] == f"quarantine:{PREFIX}missing-report" for e in res["errors"]
    ), res["errors"]


def test_quarantine_all_never_applies_page_cache(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    state = _install_stub(monkeypatch)
    vault = tmp_path / "vault"
    vault.mkdir()
    (vault / ".paperforge").mkdir()
    sentinel = vault / "page-cache-report.json"
    sentinel.write_bytes(b"report")
    plan = _plan_with({"id": DTO_ID, "path": str(sentinel), "reason": "page cache", "bytes": 6})

    res = vault_upgrade._quarantine_residuals_only(
        vault, plan=plan, quarantine_residuals=True, quarantine_ids=None
    )
    assert state["quarantine_calls"] == [], "implicit all must not apply reported OCR candidates"
    assert sentinel.exists()
    assert res["status"] == "completed"


def test_cli_quarantine_only_residuals_leaves_reported_candidate(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    state = _install_stub(monkeypatch)
    vault = _seed_current_vault(tmp_path / "vault")

    res = vault_upgrade.execute_vault_upgrade(
        vault, dry_run=False, quarantine_only=True, quarantine_residuals=True
    )
    assert state["quarantine_calls"] == []
    assert res["status"] == "completed"
    assert res["errors"] == []
