"""Low-priority silent background asset maintenance with failure backoff (W3).

Rebuilds stale OCR derived layers strictly locally (zero remote OCR, zero remote
embedding) in bounded serial slices, yields cooperatively between papers if a
foreground vault operation acquires ``VaultOperationLock``, settles OCR rebuild
and downstream SQLite/FTS5 ``memory_sync`` in two resumable stages, applies
per-paper exponential backoff + circuit breaking on repeated failures, and syncs
succeeded keys via ``build_for_keys`` + ``bump_state_seq``.
"""

from __future__ import annotations

import contextlib
import json
import logging
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from paperforge.config import paperforge_paths
from paperforge.core.io import write_json_atomic
from paperforge.services.state_signal import bump_state_seq
from paperforge.services.vault_engine import VaultOperationConflictError, VaultOperationLock

logger = logging.getLogger(__name__)

DEFAULT_MAX_PAPERS = 5
MAX_PAPERS_CAP = 50
DEFAULT_BACKOFF_SCHEDULE_SECONDS: tuple[int, ...] = (300, 1800, 7200, 86400)
DEFAULT_MAX_FAILURES = 4
STATE_FILENAME = "bg-maintenance-state.json"


def _maintenance_state_path(vault: Path) -> Path:
    return paperforge_paths(vault)["paperforge"] / "state" / STATE_FILENAME


def _utcnow_iso(ts: float | None = None) -> str:
    dt = datetime.fromtimestamp(ts if ts is not None else time.time(), tz=timezone.utc)
    return dt.isoformat()


def _normalize_pending_keys(raw: Any) -> list[str]:
    if not isinstance(raw, list):
        return []
    return sorted({str(k).strip() for k in raw if str(k).strip()})


def load_maintenance_state(vault: Path) -> dict[str, Any]:
    """Load persisted background maintenance backoff & pending-sync state for *vault*."""
    path = _maintenance_state_path(vault)
    if not path.is_file():
        return {
            "version": 1,
            "last_run_at": None,
            "last_summary": {},
            "pending_memory_sync": [],
            "keys": {},
        }
    with contextlib.suppress(OSError, json.JSONDecodeError, UnicodeDecodeError):
        raw = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(raw, dict):
            keys = raw.get("keys")
            return {
                "version": int(raw.get("version") or 1),
                "last_run_at": raw.get("last_run_at"),
                "last_summary": raw.get("last_summary") if isinstance(raw.get("last_summary"), dict) else {},
                "pending_memory_sync": _normalize_pending_keys(raw.get("pending_memory_sync")),
                "keys": dict(keys) if isinstance(keys, dict) else {},
            }
    return {
        "version": 1,
        "last_run_at": None,
        "last_summary": {},
        "pending_memory_sync": [],
        "keys": {},
    }


def save_maintenance_state(vault: Path, state: dict[str, Any]) -> None:
    """Atomically persist background maintenance backoff & pending-sync state."""
    path = _maintenance_state_path(vault)
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "version": int(state.get("version") or 1),
        "last_run_at": state.get("last_run_at"),
        "last_summary": state.get("last_summary") if isinstance(state.get("last_summary"), dict) else {},
        "pending_memory_sync": _normalize_pending_keys(state.get("pending_memory_sync")),
        "keys": dict(state.get("keys") or {}),
    }
    write_json_atomic(path, payload)


def reset_maintenance_backoff(vault: Path, keys: list[str] | None = None) -> dict[str, Any]:
    """Clear failure counters and circuit breakers for all or selected *keys*.

    Preserves ``pending_memory_sync`` so any already-rebuilt OCR papers still
    complete downstream SQLite/FTS5 synchronization on the next run.
    """
    state = load_maintenance_state(vault)
    existing: dict[str, Any] = dict(state.get("keys") or {})
    if keys is None:
        cleared = sorted(existing.keys())
        state["keys"] = {}
    else:
        target = {str(k).strip() for k in keys if str(k).strip()}
        cleared = sorted(k for k in existing if k in target)
        state["keys"] = {k: v for k, v in existing.items() if k not in target}
    if cleared:
        save_maintenance_state(vault, state)
    return {"cleared_keys": cleared, "cleared_count": len(cleared)}


def _rebuild_derived_for_key(vault: Path, key: str) -> dict[str, Any]:
    """Single-key local derived rebuild seam (zero remote OCR calls)."""
    from paperforge.worker.ocr_rebuild import rebuild_derived_for_key

    return dict(rebuild_derived_for_key(vault, key))


def _is_row_eligible(row: Any) -> bool:
    return bool(getattr(row, "can_rebuild", False)) and bool(getattr(row, "derived_stale", False))


def _record_key_failure(
    key_states: dict[str, Any],
    key: str,
    *,
    stage: str,
    err_msg: str,
    now: float,
    failure_cap: int,
    schedule: tuple[int, ...],
) -> dict[str, Any]:
    prev = key_states.get(key) if isinstance(key_states.get(key), dict) else {}
    failures = int(prev.get("failures") or 0) + 1
    delay = schedule[min(failures - 1, len(schedule) - 1)]
    next_retry_at = now + delay
    circuit_open = failures >= failure_cap
    err_short = err_msg[:400]
    key_states[key] = {
        "stage": stage,
        "failures": failures,
        "last_error": err_short,
        "last_failed_at": _utcnow_iso(now),
        "next_retry_at": next_retry_at,
        "circuit_open": circuit_open,
    }
    return {
        "key": key,
        "stage": stage,
        "error": err_short,
        "failures": failures,
        "circuit_open": circuit_open,
        "next_retry_at": next_retry_at,
    }


def _partition_keys_by_backoff(
    candidate_keys: list[str],
    key_states: dict[str, Any],
    *,
    now: float,
    failure_cap: int,
) -> tuple[list[str], list[dict[str, Any]], list[dict[str, Any]]]:
    due: list[str] = []
    skipped_backoff: list[dict[str, Any]] = []
    skipped_circuit_open: list[dict[str, Any]] = []

    for key in candidate_keys:
        entry = key_states.get(key)
        if not isinstance(entry, dict):
            due.append(key)
            continue
        failures = int(entry.get("failures") or 0)
        next_retry_at = float(entry.get("next_retry_at") or 0.0)
        if failures >= failure_cap or bool(entry.get("circuit_open")):
            skipped_circuit_open.append(
                {
                    "key": key,
                    "stage": entry.get("stage", "ocr_rebuild"),
                    "failures": failures,
                    "last_error": entry.get("last_error", ""),
                }
            )
        elif next_retry_at > now:
            skipped_backoff.append(
                {
                    "key": key,
                    "stage": entry.get("stage", "ocr_rebuild"),
                    "failures": failures,
                    "next_retry_at": next_retry_at,
                    "retry_in_seconds": max(0, int(round(next_retry_at - now))),
                }
            )
        else:
            due.append(key)
    return due, skipped_backoff, skipped_circuit_open


def run_background_asset_maintenance(
    vault: Path,
    *,
    max_papers: int = DEFAULT_MAX_PAPERS,
    max_failures: int = DEFAULT_MAX_FAILURES,
    backoff_schedule: tuple[int, ...] = DEFAULT_BACKOFF_SCHEDULE_SECONDS,
    dry_run: bool = False,
    reset_backoff: bool = False,
    now_ts: float | None = None,
) -> dict[str, Any]:
    """Run one bounded, low-priority local derived-asset maintenance slice.

    Guarantees:
    - Cooperative non-blocking ``VaultOperationLock``: yields immediately before
      starting AND between individual papers if any foreground operation holds
      the lock.
    - Two-stage settlement: OCR derived rebuilds succeed into
      ``pending_memory_sync`` until ``build_for_keys`` succeeds; if SQLite/FTS5
      sync fails, the next run retries ONLY ``build_for_keys`` without repeating OCR.
    - Strictly local: never triggers remote OCR or remote embeddings.
    - Bounded serial batch (``workers=1``, ``1 <= max_papers <= 50``).
    - Per-paper exponential failure backoff + circuit breaker.
    """
    vault_root = Path(vault).expanduser().resolve()
    now = float(now_ts if now_ts is not None else time.time())
    budget = max(1, min(MAX_PAPERS_CAP, int(max_papers or DEFAULT_MAX_PAPERS)))
    failure_cap = max(1, int(max_failures or DEFAULT_MAX_FAILURES))
    schedule = tuple(int(s) for s in backoff_schedule if int(s) > 0) or DEFAULT_BACKOFF_SCHEDULE_SECONDS

    # Stage 0: non-blocking discovery & state load under short lock
    try:
        with VaultOperationLock(vault_root, operation="background.maintenance", timeout=0.0, create_dir=False):
            if reset_backoff and not dry_run:
                reset_maintenance_backoff(vault_root)

            from paperforge.worker.ocr_maintenance import collect_maintenance_rows

            rows = collect_maintenance_rows(vault_root, include_drift=False)
            eligible_keys = sorted({str(r.key) for r in rows if _is_row_eligible(r) and getattr(r, "key", "")})
            eligible_set = set(eligible_keys)

            state = load_maintenance_state(vault_root)
            pending_mem_set = set(_normalize_pending_keys(state.get("pending_memory_sync")))
            raw_key_states: dict[str, Any] = dict(state.get("keys") or {})
            if reset_backoff and dry_run:
                raw_key_states = {}

            # Keep backoff entries for keys still stale OR awaiting downstream memory sync.
            tracked_set = eligible_set | pending_mem_set
            key_states: dict[str, Any] = {k: v for k, v in raw_key_states.items() if k in tracked_set}
    except VaultOperationConflictError as exc:
        return {
            "status": "deferred_busy",
            "yielded_mid_batch": False,
            "conflicting_operation": exc.operation,
            "holder_pid": exc.holder_pid,
            "rebuilt": [],
            "memory_synced": [],
            "pending_memory_sync": [],
            "failed": [],
            "skipped_backoff": [],
            "skipped_circuit_open": [],
            "remaining_stale": None,
            "remote_calls_allowed": False,
        }

    # Partition pending downstream memory syncs first (no redundant OCR)
    due_pending_mem, mem_backoff, mem_circuit = _partition_keys_by_backoff(
        sorted(pending_mem_set),
        key_states,
        now=now,
        failure_cap=failure_cap,
    )
    ocr_candidates = [k for k in eligible_keys if k not in pending_mem_set]
    due_ocr_keys, ocr_backoff, ocr_circuit = _partition_keys_by_backoff(
        ocr_candidates,
        key_states,
        now=now,
        failure_cap=failure_cap,
    )
    skipped_backoff = mem_backoff + ocr_backoff
    skipped_circuit_open = mem_circuit + ocr_circuit
    batch = due_ocr_keys[:budget]

    if dry_run:
        return {
            "status": "dry_run",
            "planned": batch,
            "planned_memory_sync": due_pending_mem,
            "due_total": len(due_ocr_keys),
            "skipped_backoff": skipped_backoff,
            "skipped_circuit_open": skipped_circuit_open,
            "rebuilt": [],
            "memory_synced": [],
            "pending_memory_sync": sorted(pending_mem_set),
            "failed": [],
            "remaining_stale": len(tracked_set),
            "yielded_mid_batch": False,
            "remote_calls_allowed": False,
        }

    if not batch and not due_pending_mem:
        if key_states != raw_key_states and _maintenance_state_path(vault_root).exists():
            state["keys"] = key_states
            state["pending_memory_sync"] = sorted(pending_mem_set)
            state["last_run_at"] = _utcnow_iso(now)
            state["last_summary"] = {"status": "noop", "rebuilt": 0, "memory_synced": 0, "failed": 0}
            save_maintenance_state(vault_root, state)
        return {
            "status": "noop",
            "rebuilt": [],
            "memory_synced": [],
            "pending_memory_sync": sorted(pending_mem_set),
            "failed": [],
            "skipped_backoff": skipped_backoff,
            "skipped_circuit_open": skipped_circuit_open,
            "remaining_stale": len({s["key"] for s in skipped_backoff} | {s["key"] for s in skipped_circuit_open}),
            "memory_sync": {"ok": True, "skipped": True},
            "yielded_mid_batch": False,
            "remote_calls_allowed": False,
        }

    rebuilt: list[str] = []
    failed: list[dict[str, Any]] = []

    # Stage 1: Per-paper cooperative locking so foreground ops can preempt between papers.
    for key in batch:
        try:
            with VaultOperationLock(vault_root, operation="background.maintenance", timeout=0.0, create_dir=False):
                try:
                    res = _rebuild_derived_for_key(vault_root, key)
                    if isinstance(res, dict) and res.get("status") == "ok":
                        rebuilt.append(key)
                        pending_mem_set.add(key)
                        key_states.pop(key, None)
                        continue
                    err_msg = str(
                        (res.get("error") or res.get("reason") or res.get("status") or "rebuild_not_ok")
                        if isinstance(res, dict)
                        else "rebuild_invalid_result"
                    )
                except Exception as exc:  # noqa: BLE001 — isolate per-paper failure for backoff
                    err_msg = f"{type(exc).__name__}: {exc}"

                failed.append(
                    _record_key_failure(
                        key_states,
                        key,
                        stage="ocr_rebuild",
                        err_msg=err_msg,
                        now=now,
                        failure_cap=failure_cap,
                        schedule=schedule,
                    )
                )
        except VaultOperationConflictError as exc:
            # Foreground operation arrived mid-batch: persist any progress and yield immediately.
            state["keys"] = key_states
            state["pending_memory_sync"] = sorted(pending_mem_set)
            state["last_run_at"] = _utcnow_iso(now)
            state["last_summary"] = {
                "status": "deferred_busy",
                "rebuilt": len(rebuilt),
                "pending_memory_sync": len(pending_mem_set),
                "yielded_mid_batch": True,
            }
            save_maintenance_state(vault_root, state)
            remaining_set = (
                set(due_ocr_keys) - set(rebuilt) - {f["key"] for f in failed}
            ) | pending_mem_set | {f["key"] for f in failed} | {s["key"] for s in skipped_backoff} | {
                s["key"] for s in skipped_circuit_open
            }
            return {
                "status": "deferred_busy",
                "yielded_mid_batch": True,
                "conflicting_operation": exc.operation,
                "holder_pid": exc.holder_pid,
                "rebuilt": rebuilt,
                "memory_synced": [],
                "pending_memory_sync": sorted(pending_mem_set),
                "failed": failed,
                "skipped_backoff": skipped_backoff,
                "skipped_circuit_open": skipped_circuit_open,
                "remaining_stale": len(remaining_set),
                "memory_sync": {"ok": True, "skipped": True, "deferred": True},
                "remote_calls_allowed": False,
            }

    # Stage 2: Downstream SQLite/FTS5 memory sync for due pending keys + newly rebuilt keys
    sync_targets = sorted(set(due_pending_mem) | set(rebuilt))
    memory_synced: list[str] = []
    memory_sync: dict[str, Any] = {"ok": True, "skipped": True}
    memory_sync_failed: list[dict[str, Any]] = []

    if sync_targets:
        try:
            with VaultOperationLock(vault_root, operation="background.maintenance", timeout=0.0, create_dir=False):
                try:
                    from paperforge.memory.builder import build_for_keys

                    mem_res = build_for_keys(vault_root, sync_targets)
                    memory_synced = list(sync_targets)
                    for k in sync_targets:
                        pending_mem_set.discard(k)
                        key_states.pop(k, None)
                    memory_sync = {"ok": True, "keys": len(sync_targets), "result": mem_res}
                    with contextlib.suppress(Exception):
                        bump_state_seq(vault_root, reason="background_maintenance", changed_keys=sync_targets)
                except Exception as exc:  # noqa: BLE001
                    logger.warning("background maintenance memory sync failed: %s", exc)
                    err_str = f"{type(exc).__name__}: {exc}"
                    for k in sync_targets:
                        pending_mem_set.add(k)
                        memory_sync_failed.append(
                            _record_key_failure(
                                key_states,
                                k,
                                stage="memory_sync",
                                err_msg=err_str,
                                now=now,
                                failure_cap=failure_cap,
                                schedule=schedule,
                            )
                        )
                    memory_sync = {"ok": False, "error": str(exc), "pending_keys": list(sync_targets)}
        except VaultOperationConflictError as exc:
            state["keys"] = key_states
            state["pending_memory_sync"] = sorted(pending_mem_set)
            state["last_run_at"] = _utcnow_iso(now)
            state["last_summary"] = {
                "status": "deferred_busy",
                "rebuilt": len(rebuilt),
                "pending_memory_sync": len(pending_mem_set),
                "yielded_mid_batch": True,
            }
            save_maintenance_state(vault_root, state)
            remaining_set = (
                set(due_ocr_keys[len(batch) :])
                | pending_mem_set
                | {f["key"] for f in failed}
                | {s["key"] for s in skipped_backoff}
                | {s["key"] for s in skipped_circuit_open}
            )
            return {
                "status": "deferred_busy",
                "yielded_mid_batch": True,
                "conflicting_operation": exc.operation,
                "holder_pid": exc.holder_pid,
                "rebuilt": rebuilt,
                "memory_synced": [],
                "pending_memory_sync": sorted(pending_mem_set),
                "failed": failed,
                "skipped_backoff": skipped_backoff,
                "skipped_circuit_open": skipped_circuit_open,
                "remaining_stale": len(remaining_set),
                "memory_sync": {"ok": True, "skipped": True, "deferred": True},
                "remote_calls_allowed": False,
            }

    all_failed = failed + memory_sync_failed
    remaining_set = (
        set(due_ocr_keys[len(batch) :])
        | pending_mem_set
        | {f["key"] for f in failed}
        | {s["key"] for s in skipped_backoff}
        | {s["key"] for s in skipped_circuit_open}
    )
    remaining_stale = len(remaining_set)

    # Honest status settlement: never report "completed" when memory_sync failed.
    if memory_sync.get("ok") is False:
        status = "partial" if rebuilt else "failed"
    elif (rebuilt or memory_synced) and not failed:
        status = "completed"
    elif (rebuilt or memory_synced) and failed:
        status = "partial"
    else:
        status = "failed"

    summary = {
        "status": status,
        "rebuilt": rebuilt,
        "memory_synced": memory_synced,
        "pending_memory_sync": sorted(pending_mem_set),
        "failed": all_failed,
        "skipped_backoff": skipped_backoff,
        "skipped_circuit_open": skipped_circuit_open,
        "remaining_stale": remaining_stale,
        "memory_sync": memory_sync,
        "yielded_mid_batch": False,
        "remote_calls_allowed": False,
    }
    state["keys"] = key_states
    state["pending_memory_sync"] = sorted(pending_mem_set)
    state["last_run_at"] = _utcnow_iso(now)
    state["last_summary"] = {
        "status": status,
        "rebuilt": len(rebuilt),
        "memory_synced": len(memory_synced),
        "pending_memory_sync": len(pending_mem_set),
        "failed": len(all_failed),
        "remaining_stale": remaining_stale,
    }
    save_maintenance_state(vault_root, state)
    return summary
