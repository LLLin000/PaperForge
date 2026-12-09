"""`paperforge storage` — explicit storage census, safe compaction, and trash/cache lifecycle."""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any

from paperforge import __version__
from paperforge.core.errors import ErrorCode
from paperforge.core.result import PFError, PFResult


def _emit(command: str, data: dict[str, Any] | None, *, json_output: bool, error: PFError | None = None) -> int:
    ok = error is None
    if json_output:
        print(PFResult(ok=ok, command=command, version=__version__, data=data, error=error).to_json())
    elif error is not None:
        print(f"{command}: {error.message}")
    elif data is not None:
        print(json.dumps(data, ensure_ascii=False, indent=2))
    return 0 if ok else 1


def _run_report(vault: Path, args: argparse.Namespace) -> int:
    from paperforge.services.storage_report import build_report, read_cached_report

    refresh = bool(getattr(args, "refresh", False))
    json_output = bool(getattr(args, "json", False))
    data = None if refresh else read_cached_report(vault)
    if data is None:
        data = build_report(vault)
        data["cached"] = False
    else:
        data["cached"] = True
    return _emit("storage.report", data, json_output=json_output)


def _run_compact(vault: Path, args: argparse.Namespace) -> int:
    from paperforge.services.db_compaction import compact_database
    from paperforge.services.storage_report import invalidate_cached_report

    apply = bool(getattr(args, "apply", False))
    force = bool(getattr(args, "force", False))
    json_output = bool(getattr(args, "json", False))
    data = compact_database(vault, apply=apply, force=force)
    if apply:
        invalidate_cached_report(vault)
    return _emit("storage.compact", data, json_output=json_output)


def _run_trash_purge(vault: Path, args: argparse.Namespace) -> int:
    from paperforge.worker.trash import list_trash, purge_trash_records

    json_output = bool(getattr(args, "json", False))
    confirmed = bool(getattr(args, "yes", False) or getattr(args, "confirm", False))
    if not confirmed:
        return _emit(
            "storage.trash_purge",
            None,
            json_output=json_output,
            error=PFError(
                code=ErrorCode.INVALID_REQUEST,
                message="Confirmation required — pass --yes to permanently purge selected trash records",
            ),
        )
    group = getattr(args, "group", None)
    purge_all = bool(getattr(args, "all", False))
    trash_ids = list(getattr(args, "trash_id", None) or [])
    all_records = list_trash(vault)
    if purge_all and not trash_ids:
        trash_ids = [str(r["trash_id"]) for r in all_records if r.get("trash_id")]
    elif group and not trash_ids:
        trash_ids = []
        for r in all_records:
            op = str(r.get("operation") or "?")
            if "ocr_page_cache" in op:
                g = "page_cache_quarantine"
            elif op.startswith("upgrade_quarantine:"):
                parts = op.split(":", 2)
                g = parts[0] + (":" + parts[1] if len(parts) > 1 else "")
            else:
                g = op.split(":", 2)[0]
            if g == group and r.get("trash_id"):
                trash_ids.append(str(r["trash_id"]))
    data = purge_trash_records(vault, trash_ids, records=all_records)
    from paperforge.services.storage_report import invalidate_cached_report

    invalidate_cached_report(vault)
    return _emit("storage.trash_purge", data, json_output=json_output)


def _run_trash_restore(vault: Path, args: argparse.Namespace) -> int:
    from paperforge.worker.trash import restore_trash

    json_output = bool(getattr(args, "json", False))
    trash_id = str(getattr(args, "trash_id", "") or "").strip()
    if not trash_id:
        return _emit(
            "storage.trash_restore",
            None,
            json_output=json_output,
            error=PFError(code=ErrorCode.INVALID_REQUEST, message="--trash-id is required"),
        )
    try:
        restored = restore_trash(vault, trash_id)
    except (KeyError, ValueError, FileExistsError, FileNotFoundError) as exc:
        return _emit(
            "storage.trash_restore",
            None,
            json_output=json_output,
            error=PFError(code=ErrorCode.INTERNAL_ERROR, message=str(exc)),
        )
    from paperforge.services.storage_report import invalidate_cached_report

    invalidate_cached_report(vault)
    return _emit(
        "storage.trash_restore",
        {"trash_id": trash_id, "restored_path": str(restored)},
        json_output=json_output,
    )


def _run_cache_quarantine(vault: Path, args: argparse.Namespace) -> int:
    from paperforge.config import paperforge_paths
    from paperforge.services.ocr_page_cache_migration import (
        quarantine_page_cache_candidate,
        read_page_cache_candidate,
        refresh_page_cache_candidate,
    )

    json_output = bool(getattr(args, "json", False))
    apply = bool(getattr(args, "apply", False))
    refresh = bool(getattr(args, "refresh", False))
    try:
        engine = Path(paperforge_paths(vault)["paperforge"])
    except Exception:  # noqa: BLE001
        engine = Path(vault) / ".paperforge"

    dto = None if refresh else read_page_cache_candidate(engine)
    if dto is None:
        dto = refresh_page_cache_candidate(vault, engine)

    if not apply:
        return _emit(
            "storage.cache_quarantine",
            {"applied": False, "candidate": dto},
            json_output=json_output,
        )
    if dto is None:
        return _emit(
            "storage.cache_quarantine",
            {"applied": False, "candidate": None, "quarantined": 0, "errors": []},
            json_output=json_output,
        )
    res = quarantine_page_cache_candidate(vault, engine, str(dto["id"]))
    from paperforge.services.storage_report import invalidate_cached_report

    invalidate_cached_report(vault)
    return _emit(
        "storage.cache_quarantine",
        {"applied": True, "candidate": dto, **res},
        json_output=json_output,
    )


def _run_backups_quarantine(vault: Path, args: argparse.Namespace) -> int:
    from paperforge.services.storage_backups import (
        build_backups_cleanup_summary,
        quarantine_historical_backups,
    )
    from paperforge.services.storage_report import invalidate_cached_report

    json_output = bool(getattr(args, "json", False))
    apply = bool(getattr(args, "apply", False))
    if not apply:
        summary = build_backups_cleanup_summary(vault)
        return _emit(
            "storage.backups_quarantine",
            {"applied": False, **summary},
            json_output=json_output,
        )
    res = quarantine_historical_backups(vault)
    if not res.get("eligible"):
        return _emit(
            "storage.backups_quarantine",
            res,
            json_output=json_output,
            error=PFError(
                code=ErrorCode.CONFLICT,
                message=str(res.get("blocked_reason") or "Backup cleanup is blocked until migration is complete and healthy"),
            ),
        )
    invalidate_cached_report(vault)
    return _emit("storage.backups_quarantine", res, json_output=json_output)


def run(args: argparse.Namespace) -> int:
    vault = args.vault_path
    sub = args.storage_subcommand
    if sub == "report":
        return _run_report(vault, args)
    if sub == "compact":
        return _run_compact(vault, args)
    if sub == "trash-purge":
        return _run_trash_purge(vault, args)
    if sub == "trash-restore":
        return _run_trash_restore(vault, args)
    if sub == "cache-quarantine":
        return _run_cache_quarantine(vault, args)
    if sub == "backups-quarantine":
        return _run_backups_quarantine(vault, args)
    return _emit(
        "storage",
        None,
        json_output=bool(getattr(args, "json", False)),
        error=PFError(code=ErrorCode.INVALID_REQUEST, message=f"unknown storage subcommand: {sub}"),
    )
