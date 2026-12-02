"""Low-priority silent background asset maintenance with failure backoff (W3).

Rebuilds stale OCR derived layers strictly locally (zero remote OCR, zero remote
embedding) in bounded serial slices, defers immediately if a foreground vault
operation holds ``VaultOperationLock``, applies per-paper exponential backoff +
circuit breaking on repeated failures, and syncs succeeded keys into local
SQLite/FTS5 via ``build_for_keys`` + ``bump_state_seq``.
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


def load_maintenance_state(vault: Path) -> dict[str, Any]:
    """Load persisted background maintenance backoff state for *vault*."""
    path = _maintenance_state_path(vault)
    if not path.is_file():
        return {"version": 1, "last_run_at": None, "last_summary": {}, "keys": {}}
    with contextlib.suppress(OSError, json.JSONDecodeError, UnicodeDecodeError):
        raw = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(raw, dict):
            keys = raw.get("keys")
            return {
                "version": int(raw.get("version") or 1),
                "last_run_at": raw.get("last_run_at"),
                "last_summary": raw.get("last_summary") if isinstance(raw.get("last_summary"), dict) else {},
                "keys": dict(keys) if isinstance(keys, dict) else {},
            }
    return {"version": 1, "last_run_at": None, "last_summary": {}, "keys": {}}


def save_maintenance_state(vault: Path, state: dict[str, Any]) -> None:
    """Atomically persist background maintenance backoff state."""
    path = _maintenance_state_path(vault)
    path.parent.mkdir(parents=True, exist_ok=True)
    write_json_atomic(path, state)


def reset_maintenance_backoff(vault: Path, keys: list[str] | None = None) -> dict[str, Any]:
    """Clear failure counters and circuit breakers for all or selected *keys*."""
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
    - Non-blocking ``VaultOperationLock``: yields immediately if any foreground
      operation (sync, index, ocr, upgrade, rollback) holds the lock.
    - Strictly local: never triggers remote OCR or remote embeddings.
    - Bounded serial batch (``workers=1``, ``1 <= max_papers <= 50``).
    - Per-paper exponential failure backoff + circuit breaker.
    """
    vault_root = Path(vault).expanduser().resolve()
    now = float(now_ts if now_ts is not None else time.time())
    budget = max(1, min(MAX_PAPERS_CAP, int(max_papers or DEFAULT_MAX_PAPERS)))
    failure_cap = max(1, int(max_failures or DEFAULT_MAX_FAILURES))
    schedule = tuple(int(s) for s in backoff_schedule if int(s) > 0) or DEFAULT_BACKOFF_SCHEDULE_SECONDS

    try:
        with VaultOperationLock(vault_root, operation="background.maintenance", timeout=0.0, create_dir=False):
            if reset_backoff and not dry_run:
                reset_maintenance_backoff(vault_root)

            from paperforge.worker.ocr_maintenance import collect_maintenance_rows

            rows = collect_maintenance_rows(vault_root, include_drift=False)
            eligible_keys = sorted({str(r.key) for r in rows if _is_row_eligible(r) and getattr(r, "key", "")})
            eligible_set = set(eligible_keys)

            state = load_maintenance_state(vault_root)
            raw_key_states: dict[str, Any] = dict(state.get("keys") or {})
            if reset_backoff and dry_run:
                raw_key_states = {}

            # Prune keys that are no longer stale/eligible so the state file stays compact.
            key_states: dict[str, Any] = {k: v for k, v in raw_key_states.items() if k in eligible_set}

            due_keys: list[str] = []
            skipped_backoff: list[dict[str, Any]] = []
            skipped_circuit_open: list[dict[str, Any]] = []

            for key in eligible_keys:
                entry = key_states.get(key)
                if not isinstance(entry, dict):
                    due_keys.append(key)
                    continue
                failures = int(entry.get("failures") or 0)
                next_retry_at = float(entry.get("next_retry_at") or 0.0)
                if failures >= failure_cap or bool(entry.get("circuit_open")):
                    skipped_circuit_open.append({"key": key, "failures": failures, "last_error": entry.get("last_error", "")})
                elif next_retry_at > now:
                    skipped_backoff.append(
                        {
                            "key": key,
                            "failures": failures,
                            "next_retry_at": next_retry_at,
                            "retry_in_seconds": max(0, int(round(next_retry_at - now))),
                        }
                    )
                else:
                    due_keys.append(key)

            batch = due_keys[:budget]

            if dry_run:
                return {
                    "status": "dry_run",
                    "planned": batch,
                    "due_total": len(due_keys),
                    "skipped_backoff": skipped_backoff,
                    "skipped_circuit_open": skipped_circuit_open,
                    "rebuilt": [],
                    "failed": [],
                    "remaining_stale": len(eligible_keys),
                    "remote_calls_allowed": False,
                }

            if not batch:
                if key_states != raw_key_states and _maintenance_state_path(vault_root).exists():
                    state["keys"] = key_states
                    state["last_run_at"] = _utcnow_iso(now)
                    state["last_summary"] = {"status": "noop", "rebuilt": 0, "failed": 0}
                    save_maintenance_state(vault_root, state)
                return {
                    "status": "noop",
                    "rebuilt": [],
                    "failed": [],
                    "skipped_backoff": skipped_backoff,
                    "skipped_circuit_open": skipped_circuit_open,
                    "remaining_stale": len(skipped_backoff) + len(skipped_circuit_open),
                    "memory_sync": {"ok": True, "skipped": True},
                    "remote_calls_allowed": False,
                }

            rebuilt: list[str] = []
            failed: list[dict[str, Any]] = []

            for key in batch:
                try:
                    res = _rebuild_derived_for_key(vault_root, key)
                    if isinstance(res, dict) and res.get("status") == "ok":
                        rebuilt.append(key)
                        key_states.pop(key, None)
                        continue
                    err_msg = str(
                        (res.get("error") or res.get("reason") or res.get("status") or "rebuild_not_ok")
                        if isinstance(res, dict)
                        else "rebuild_invalid_result"
                    )
                except Exception as exc:  # noqa: BLE001 — isolate per-paper failure for backoff
                    err_msg = f"{type(exc).__name__}: {exc}"

                prev = key_states.get(key) if isinstance(key_states.get(key), dict) else {}
                failures = int(prev.get("failures") or 0) + 1
                delay = schedule[min(failures - 1, len(schedule) - 1)]
                next_retry_at = now + delay
                circuit_open = failures >= failure_cap
                err_short = err_msg[:400]
                key_states[key] = {
                    "failures": failures,
                    "last_error": err_short,
                    "last_failed_at": _utcnow_iso(now),
                    "next_retry_at": next_retry_at,
                    "circuit_open": circuit_open,
                }
                failed.append(
                    {
                        "key": key,
                        "error": err_short,
                        "failures": failures,
                        "circuit_open": circuit_open,
                        "next_retry_at": next_retry_at,
                    }
                )

            memory_sync: dict[str, Any] = {"ok": True, "skipped": True}
            if rebuilt:
                try:
                    from paperforge.memory.builder import build_for_keys

                    mem_res = build_for_keys(vault_root, rebuilt)
                    memory_sync = {"ok": True, "keys": len(rebuilt), "result": mem_res}
                except Exception as exc:  # noqa: BLE001
                    logger.warning("background maintenance memory sync failed: %s", exc)
                    memory_sync = {"ok": False, "error": str(exc)}
                with contextlib.suppress(Exception):
                    bump_state_seq(vault_root, reason="background_maintenance", changed_keys=rebuilt)

            remaining_due = max(0, len(due_keys) - len(batch))
            remaining_stale = remaining_due + len(failed) + len(skipped_backoff) + len(skipped_circuit_open)
            if rebuilt and not failed:
                status = "completed"
            elif rebuilt and failed:
                status = "partial"
            else:
                status = "failed"

            summary = {
                "status": status,
                "rebuilt": rebuilt,
                "failed": failed,
                "skipped_backoff": skipped_backoff,
                "skipped_circuit_open": skipped_circuit_open,
                "remaining_stale": remaining_stale,
                "memory_sync": memory_sync,
                "remote_calls_allowed": False,
            }
            state["keys"] = key_states
            state["last_run_at"] = _utcnow_iso(now)
            state["last_summary"] = {
                "status": status,
                "rebuilt": len(rebuilt),
                "failed": len(failed),
                "remaining_stale": remaining_stale,
            }
            save_maintenance_state(vault_root, state)
            return summary
    except VaultOperationConflictError as exc:
        return {
            "status": "deferred_busy",
            "conflicting_operation": exc.operation,
            "holder_pid": exc.holder_pid,
            "rebuilt": [],
            "failed": [],
            "skipped_backoff": [],
            "skipped_circuit_open": [],
            "remaining_stale": None,
            "remote_calls_allowed": False,
        }
