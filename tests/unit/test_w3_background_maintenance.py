"""Wave 3 tests: bounded low-priority background asset maintenance & backoff."""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from paperforge.config import bootstrap_config
from paperforge.services.background_maintenance import (
    load_maintenance_state,
    run_background_asset_maintenance,
)


def _init_vault(vault: Path) -> None:
    bootstrap_config(vault)
    (vault / ".paperforge").mkdir(exist_ok=True)


def _fake_rows(keys: list[str], *, stale: bool = True, can_rebuild: bool = True) -> list[SimpleNamespace]:
    return [
        SimpleNamespace(
            key=k,
            derived_stale=stale,
            can_rebuild=can_rebuild,
            status="done",
        )
        for k in keys
    ]


def test_w3_defers_immediately_when_vault_lock_is_busy(tmp_path: Path) -> None:
    """Background maintenance must yield immediately if any foreground op holds the lock."""
    from paperforge.services.vault_engine import VaultOperationConflictError

    class _BusyLock:
        def __init__(self, *args, **kwargs):
            pass

        def __enter__(self):
            raise VaultOperationConflictError(
                "busy",
                operation="sync",
                holder_pid=4242,
            )

        def __exit__(self, exc_type, exc, tb):
            return False

    with (
        patch("paperforge.services.background_maintenance.VaultOperationLock", _BusyLock),
        patch("paperforge.services.background_maintenance._rebuild_derived_for_key") as mock_rebuild,
    ):
        res = run_background_asset_maintenance(tmp_path, max_papers=5)

    assert res["status"] == "deferred_busy"
    assert res["conflicting_operation"] == "sync"
    assert res["holder_pid"] == 4242
    assert res["rebuilt"] == []
    assert res["remote_calls_allowed"] is False
    mock_rebuild.assert_not_called()


def test_w3_bounded_slicing_progresses_to_noop(tmp_path: Path) -> None:
    """8 stale papers with max_papers=3 finish in 3 + 3 + 2 slices, then noop."""
    _init_vault(tmp_path)
    stale = {f"K{i:02d}" for i in range(1, 9)}
    mem_calls: list[list[str]] = []
    seq_calls: list[list[str]] = []

    def _collect(_vault: Path, *, include_drift: bool = False):
        assert include_drift is False
        return _fake_rows(sorted(stale), stale=True)

    def _rebuild(_vault: Path, key: str) -> dict:
        stale.discard(key)
        return {"key": key, "status": "ok"}

    with (
        patch("paperforge.worker.ocr_maintenance.collect_maintenance_rows", side_effect=_collect),
        patch("paperforge.services.background_maintenance._rebuild_derived_for_key", side_effect=_rebuild),
        patch(
            "paperforge.memory.builder.build_for_keys",
            side_effect=lambda _v, keys: mem_calls.append(list(keys)) or {"built": len(keys)},
        ),
        patch(
            "paperforge.services.background_maintenance.bump_state_seq",
            side_effect=lambda _v, **kw: seq_calls.append(list(kw.get("changed_keys") or [])),
        ),
    ):
        r1 = run_background_asset_maintenance(tmp_path, max_papers=3, now_ts=1000.0)
        r2 = run_background_asset_maintenance(tmp_path, max_papers=3, now_ts=1010.0)
        r3 = run_background_asset_maintenance(tmp_path, max_papers=3, now_ts=1020.0)
        r4 = run_background_asset_maintenance(tmp_path, max_papers=3, now_ts=1030.0)

    assert r1["status"] == "completed"
    assert r1["rebuilt"] == ["K01", "K02", "K03"]
    assert r1["remaining_stale"] == 5

    assert r2["status"] == "completed"
    assert r2["rebuilt"] == ["K04", "K05", "K06"]
    assert r2["remaining_stale"] == 2

    assert r3["status"] == "completed"
    assert r3["rebuilt"] == ["K07", "K08"]
    assert r3["remaining_stale"] == 0

    assert r4["status"] == "noop"
    assert r4["rebuilt"] == []
    assert mem_calls == [["K01", "K02", "K03"], ["K04", "K05", "K06"], ["K07", "K08"]]
    assert seq_calls == mem_calls


def test_w3_exponential_backoff_circuit_breaker_and_reset(tmp_path: Path) -> None:
    """Repeated per-paper failures back off (300->1800->7200->86400), open circuit at 4, and reset cleanly."""
    _init_vault(tmp_path)
    stale = {"BAD1", "GOOD1"}

    def _collect(_vault: Path, *, include_drift: bool = False):
        return _fake_rows(sorted(stale), stale=True)

    def _rebuild(_vault: Path, key: str) -> dict:
        if key == "BAD1":
            return {"key": key, "status": "failed", "error": "corrupt_raw_block"}
        stale.discard(key)
        return {"key": key, "status": "ok"}

    with (
        patch("paperforge.worker.ocr_maintenance.collect_maintenance_rows", side_effect=_collect),
        patch("paperforge.services.background_maintenance._rebuild_derived_for_key", side_effect=_rebuild),
        patch("paperforge.memory.builder.build_for_keys", return_value={"built": 1}),
        patch("paperforge.services.background_maintenance.bump_state_seq"),
    ):
        # Attempt 1 at t=1000: BAD1 fails (+300s), GOOD1 succeeds
        r1 = run_background_asset_maintenance(tmp_path, max_papers=5, now_ts=1000.0)
        assert r1["status"] == "partial"
        assert r1["rebuilt"] == ["GOOD1"]
        assert len(r1["failed"]) == 1
        assert r1["failed"][0]["next_retry_at"] == 1300.0
        assert r1["failed"][0]["circuit_open"] is False

        # At t=1100 (within 300s backoff): BAD1 is skipped
        r_skip = run_background_asset_maintenance(tmp_path, max_papers=5, now_ts=1100.0)
        assert r_skip["status"] == "noop"
        assert len(r_skip["skipped_backoff"]) == 1
        assert r_skip["skipped_backoff"][0]["key"] == "BAD1"

        # Attempt 2 at t=1300 -> fails (+1800s -> 3100)
        r2 = run_background_asset_maintenance(tmp_path, max_papers=5, now_ts=1300.0)
        assert r2["failed"][0]["failures"] == 2
        assert r2["failed"][0]["next_retry_at"] == 3100.0

        # Attempt 3 at t=3100 -> fails (+7200s -> 10300)
        r3 = run_background_asset_maintenance(tmp_path, max_papers=5, now_ts=3100.0)
        assert r3["failed"][0]["failures"] == 3
        assert r3["failed"][0]["next_retry_at"] == 10300.0

        # Attempt 4 at t=10300 -> fails & opens circuit
        r4 = run_background_asset_maintenance(tmp_path, max_papers=5, now_ts=10300.0)
        assert r4["failed"][0]["failures"] == 4
        assert r4["failed"][0]["circuit_open"] is True

        # Attempt 5 even 10 days later -> circuit remains open
        r5 = run_background_asset_maintenance(tmp_path, max_papers=5, now_ts=10300.0 + 864000.0)
        assert r5["status"] == "noop"
        assert len(r5["skipped_circuit_open"]) == 1
        assert r5["skipped_circuit_open"][0]["key"] == "BAD1"

        # Now fix BAD1 and pass reset_backoff=True -> rebuilds & clears state
        def _rebuild_fixed(_vault: Path, key: str) -> dict:
            stale.discard(key)
            return {"key": key, "status": "ok"}

        with patch("paperforge.services.background_maintenance._rebuild_derived_for_key", side_effect=_rebuild_fixed):
            r6 = run_background_asset_maintenance(
                tmp_path, max_papers=5, reset_backoff=True, now_ts=10300.0 + 864001.0
            )
        assert r6["status"] == "completed"
        assert r6["rebuilt"] == ["BAD1"]
        assert load_maintenance_state(tmp_path)["keys"] == {}


def test_w3_strict_zero_remote_calls_invariant(tmp_path: Path) -> None:
    """Background maintenance must never perform network/remote OCR or embedding calls."""
    _init_vault(tmp_path)

    def _forbid_network(*args, **kwargs):
        raise AssertionError("Network call attempted during background local maintenance!")

    with (
        patch("urllib.request.urlopen", side_effect=_forbid_network),
        patch(
            "paperforge.worker.ocr_maintenance.collect_maintenance_rows",
            return_value=_fake_rows(["P01"], stale=True),
        ),
        patch(
            "paperforge.services.background_maintenance._rebuild_derived_for_key",
            return_value={"key": "P01", "status": "ok"},
        ),
        patch("paperforge.memory.builder.build_for_keys", return_value={"built": 1}),
        patch("paperforge.services.background_maintenance.bump_state_seq"),
    ):
        res = run_background_asset_maintenance(tmp_path, max_papers=5, now_ts=2000.0)

    assert res["status"] == "completed"
    assert res["remote_calls_allowed"] is False
    assert res["memory_sync"]["ok"] is True


def test_w3_cli_refresh_assets_and_reset_backoff_guard(tmp_path: Path) -> None:
    """CLI `upgrade --refresh-assets --dry-run --json` works and `--reset-backoff` guards properly."""
    _init_vault(tmp_path)

    proc_ok = subprocess.run(
        [
            sys.executable,
            "-m",
            "paperforge",
            "--vault",
            str(tmp_path),
            "upgrade",
            "--refresh-assets",
            "--dry-run",
            "--limit",
            "2",
            "--json",
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc_ok.returncode == 0, proc_ok.stderr
    payload = json.loads(proc_ok.stdout)
    assert payload["ok"] is True
    assert payload["data"]["status"] == "dry_run"
    assert payload["data"]["remote_calls_allowed"] is False

    proc_bad = subprocess.run(
        [
            sys.executable,
            "-m",
            "paperforge",
            "--vault",
            str(tmp_path),
            "upgrade",
            "--reset-backoff",
            "--json",
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc_bad.returncode == 2
    bad_payload = json.loads(proc_bad.stdout)
    assert bad_payload["ok"] is False
    assert "--refresh-assets" in bad_payload["error"]["message"]


def test_fc02_memory_sync_failure_recovers_without_rerunning_ocr(tmp_path: Path) -> None:
    """FC-02: if build_for_keys fails after OCR rebuild, status is not completed and retry runs ONLY memory sync."""
    _init_vault(tmp_path)
    stale = {"M01", "M02"}
    ocr_calls: list[str] = []
    mem_calls: list[list[str]] = []

    def _collect(_vault: Path, *, include_drift: bool = False):
        return _fake_rows(sorted(stale), stale=True)

    def _rebuild(_vault: Path, key: str) -> dict:
        ocr_calls.append(key)
        stale.discard(key)
        return {"key": key, "status": "ok"}

    def _fail_mem(_vault: Path, keys: list[str]) -> dict:
        mem_calls.append(list(keys))
        raise RuntimeError("sqlite locked")

    with (
        patch("paperforge.worker.ocr_maintenance.collect_maintenance_rows", side_effect=_collect),
        patch("paperforge.services.background_maintenance._rebuild_derived_for_key", side_effect=_rebuild),
        patch("paperforge.memory.builder.build_for_keys", side_effect=_fail_mem),
        patch("paperforge.services.background_maintenance.bump_state_seq"),
    ):
        r1 = run_background_asset_maintenance(tmp_path, max_papers=5, now_ts=1000.0)

    assert r1["status"] == "partial"
    assert r1["rebuilt"] == ["M01", "M02"]
    assert r1["memory_synced"] == []
    assert r1["pending_memory_sync"] == ["M01", "M02"]
    assert r1["memory_sync"]["ok"] is False
    assert r1["remaining_stale"] == 2
    assert ocr_calls == ["M01", "M02"]

    # Within 300s backoff: noop, no OCR or memory sync attempted
    with (
        patch("paperforge.worker.ocr_maintenance.collect_maintenance_rows", side_effect=_collect),
        patch("paperforge.services.background_maintenance._rebuild_derived_for_key", side_effect=_rebuild),
        patch("paperforge.memory.builder.build_for_keys", return_value={"built": 2}) as mock_mem,
    ):
        r_cool = run_background_asset_maintenance(tmp_path, max_papers=5, now_ts=1100.0)
    assert r_cool["status"] == "noop"
    assert len(r_cool["skipped_backoff"]) == 2
    mock_mem.assert_not_called()

    # After backoff expires: ONLY build_for_keys runs, zero redundant OCR calls
    ocr_calls.clear()
    with (
        patch("paperforge.worker.ocr_maintenance.collect_maintenance_rows", side_effect=_collect),
        patch("paperforge.services.background_maintenance._rebuild_derived_for_key", side_effect=_rebuild),
        patch("paperforge.memory.builder.build_for_keys", return_value={"built": 2}) as mock_mem_ok,
        patch("paperforge.services.background_maintenance.bump_state_seq"),
    ):
        r2 = run_background_asset_maintenance(tmp_path, max_papers=5, now_ts=1400.0)
        r3 = run_background_asset_maintenance(tmp_path, max_papers=5, now_ts=1410.0)

    assert r2["status"] == "completed"
    assert r2["rebuilt"] == []
    assert r2["memory_synced"] == ["M01", "M02"]
    assert r2["pending_memory_sync"] == []
    assert r2["remaining_stale"] == 0
    assert ocr_calls == []
    mock_mem_ok.assert_called_once_with(tmp_path.resolve(), ["M01", "M02"])
    assert r3["status"] == "noop"


def test_fc03_yields_mid_batch_when_foreground_lock_arrives(tmp_path: Path) -> None:
    """FC-03: if a foreground op acquires the vault lock mid-batch, stop immediately and preserve progress."""
    from paperforge.services.vault_engine import VaultOperationConflictError

    _init_vault(tmp_path)
    stale = {"Y01", "Y02", "Y03"}
    ocr_calls: list[str] = []
    lock_attempts = {"count": 0}

    class _PreemptingLock:
        def __init__(self, *args, **kwargs):
            pass

        def __enter__(self):
            lock_attempts["count"] += 1
            # Attempt 1: initial scan; Attempt 2: paper Y01; Attempt 3: foreground arrives before Y02
            if lock_attempts["count"] >= 3:
                raise VaultOperationConflictError("busy", operation="sync", holder_pid=9999)
            return self

        def __exit__(self, exc_type, exc, tb):
            return False

    def _collect(_vault: Path, *, include_drift: bool = False):
        return _fake_rows(sorted(stale), stale=True)

    def _rebuild(_vault: Path, key: str) -> dict:
        ocr_calls.append(key)
        stale.discard(key)
        return {"key": key, "status": "ok"}

    with (
        patch("paperforge.services.background_maintenance.VaultOperationLock", _PreemptingLock),
        patch("paperforge.worker.ocr_maintenance.collect_maintenance_rows", side_effect=_collect),
        patch("paperforge.services.background_maintenance._rebuild_derived_for_key", side_effect=_rebuild),
        patch("paperforge.memory.builder.build_for_keys") as mock_mem,
    ):
        r1 = run_background_asset_maintenance(tmp_path, max_papers=5, now_ts=2000.0)

    assert r1["status"] == "deferred_busy"
    assert r1["yielded_mid_batch"] is True
    assert r1["conflicting_operation"] == "sync"
    assert r1["rebuilt"] == ["Y01"]
    assert r1["pending_memory_sync"] == ["Y01"]
    assert ocr_calls == ["Y01"]
    mock_mem.assert_not_called()

    # Next idle slice syncs Y01 and rebuilds+syncs Y02, Y03 without re-running OCR on Y01
    with (
        patch("paperforge.worker.ocr_maintenance.collect_maintenance_rows", side_effect=_collect),
        patch("paperforge.services.background_maintenance._rebuild_derived_for_key", side_effect=_rebuild),
        patch("paperforge.memory.builder.build_for_keys", return_value={"built": 3}) as mock_mem2,
        patch("paperforge.services.background_maintenance.bump_state_seq"),
    ):
        r2 = run_background_asset_maintenance(tmp_path, max_papers=5, now_ts=2050.0)

    assert r2["status"] == "completed"
    assert r2["rebuilt"] == ["Y02", "Y03"]
    assert r2["memory_synced"] == ["Y01", "Y02", "Y03"]
    assert r2["pending_memory_sync"] == []
    mock_mem2.assert_called_once_with(tmp_path.resolve(), ["Y01", "Y02", "Y03"])
