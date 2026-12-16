from __future__ import annotations

import argparse
import sys
from pathlib import Path

from paperforge import __version__ as PF_VERSION
from paperforge.core.errors import ErrorCode
from paperforge.core.result import PFError, PFResult
from paperforge.memory.builder import build_from_index
from paperforge.memory.query import get_memory_status



def _restore_backup(vault: Path) -> PFResult:
    """Restore paperforge.db from a validated backup.

    Backup is staged to a temporary file then atomically installed via os.replace.
    The current DB (if any) is copied to a timestamped corrupt-* snapshot before replacement.
    The backup file is never modified — it remains in place.

    Steps:
    1. Validate backup with context-managed PRAGMA integrity_check
    2. Copy current DB to timestamped .corrupt-* snapshot (if exists)
    3. Copy backup to a unique same-directory temp file
    4. Atomic os.replace(temp, db_path)
    5. On any failure, current DB and backup remain unchanged; clean temp.
    """
    from paperforge.memory.db import WriterLock, get_memory_db_path

    with WriterLock(vault):
        return _restore_backup_locked(vault)


def _restore_backup_locked(vault: Path) -> PFResult:
    """Restore paperforge.db from a validated backup (writer lock held)."""
    import os
    import shutil
    import sqlite3
    import time

    from paperforge.memory.db import get_memory_db_path

    db_path = get_memory_db_path(vault)
    backup_path = db_path.with_suffix(db_path.suffix + ".backup")

    if not backup_path.exists():
        return PFResult(
            ok=False,
            command="memory restore-backup",
            version=PF_VERSION,
            error=PFError(
                code=ErrorCode.PATH_NOT_FOUND,
                message=f"No backup found at {backup_path}",
            ),
        )

    # ── Validate backup integrity (read-only, explicit close to release Windows locks) ──
    try:
        backup_uri = "file:" + backup_path.as_posix() + "?mode=ro"
        conn = sqlite3.connect(backup_uri, uri=True)
        row = conn.execute("PRAGMA integrity_check").fetchone()
        conn.close()
        if not row or row[0] != "ok":
            return PFResult(
                ok=False,
                command="memory restore-backup",
                version=PF_VERSION,
                error=PFError(
                    code=ErrorCode.VALIDATION_ERROR,
                    message=f"Backup integrity check failed: {row[0] if row else 'no result'}",
                ),
            )
    except sqlite3.Error as e:
        return PFResult(
            ok=False,
            command="memory restore-backup",
            version=PF_VERSION,
            error=PFError(
                code=ErrorCode.VALIDATION_ERROR,
                message=f"Cannot validate backup: {e}",
            ),
        )

    # ── Staging: unique timestamp ──
    ts = time.strftime("%Y%m%dT%H%M%S")
    ns = str(int(time.time_ns() % 1_000_000_000)).zfill(9)  # ponytail: nanosecond suffix for uniqueness

    # ── Preserve current DB via copy (never move) ──
    corrupt_path = None
    if db_path.exists():
        corrupt_path = db_path.with_name(f"paperforge.corrupt-{ts}-{ns}.db")
        try:
            shutil.copy2(str(db_path), str(corrupt_path))
        except OSError as e:
            return PFResult(
                ok=False,
                command="memory restore-backup",
                version=PF_VERSION,
                error=PFError(
                    code=ErrorCode.INTERNAL_ERROR,
                    message=f"Failed to preserve current database: {e}",
                ),
            )

    # ── Copy backup to unique same-directory temp ──
    temp_path = db_path.with_name(f"paperforge.restore-{ts}-{ns}.tmp")
    try:
        shutil.copy2(str(backup_path), str(temp_path))
        # ponytail: copy2 already flushes; atomic replace is the real guarantee
    except OSError as e:
        # Clean temp on failure
        if temp_path.exists():
            try:
                temp_path.unlink()
            except OSError:
                pass
        return PFResult(
            ok=False,
            command="memory restore-backup",
            version=PF_VERSION,
            error=PFError(
                code=ErrorCode.INTERNAL_ERROR,
                message=f"Failed to stage backup: {e}",
            ),
        )

    # ── Atomic replace temp → db_path under .read.lock publication barrier ──
    from paperforge.memory.db import reader_barrier, restore_journal_mode_if_safe

    try:
        with reader_barrier(db_path, timeout=15.0):
            for sidecar in (Path(str(db_path) + "-wal"), Path(str(db_path) + "-shm")):
                if sidecar.exists():
                    try:
                        sidecar.unlink()
                    except OSError:
                        pass
            os.replace(str(temp_path), str(db_path))
            try:
                restore_journal_mode_if_safe(db_path)
            except Exception:  # noqa: BLE001 — best-effort WAL restore post-restore
                pass
    except OSError as e:
        # Clean temp on failure
        if temp_path.exists():
            try:
                temp_path.unlink()
            except OSError:
                pass
        return PFResult(
            ok=False,
            command="memory restore-backup",
            version=PF_VERSION,
            error=PFError(
                code=ErrorCode.INTERNAL_ERROR,
                message=f"Failed to restore backup: {e}",
            ),
        )

    return PFResult(
        ok=True,
        command="memory restore-backup",
        version=PF_VERSION,
        data={
            "action": "restore_backup",
            "preserved_as": str(corrupt_path) if corrupt_path else None,
        },
    )


def run(args: argparse.Namespace) -> int:
    vault = args.vault_path
    sub_cmd = args.memory_subcommand

    if sub_cmd == "build":
        try:
            keys = getattr(args, "key", None) or None
            from paperforge.memory.builder import build_for_keys

            counts = build_for_keys(vault, keys)
            if counts.get("global_rebuild_required"):
                result = PFResult(
                    ok=False,
                    command="memory build",
                    version=PF_VERSION,
                    error=PFError(
                        code=ErrorCode.ACTION_UNAVAILABLE,
                        message="memory schema requires a full rebuild — "
                        "run `paperforge memory build` (all keys) first",
                    ),
                )
                if args.json:
                    print(result.to_json())
                else:
                    print(result.error.message, file=sys.stderr)
                return 1
            result = PFResult(
                ok=True,
                command="memory build",
                version=PF_VERSION,
                data=counts,
            )
        except FileNotFoundError:
            result = PFResult(
                ok=False,
                command="memory build",
                version=PF_VERSION,
                error=PFError(
                    code=ErrorCode.PATH_NOT_FOUND,
                    message="Canonical index not found. Run paperforge sync --rebuild-index.",
                ),
                # T9 (#170): no command strings in the action wire — this is
                # diagnostic data (index generation is not a registry action).
                data={"diagnostics": ["action.sync_rebuild_index_required"]},
            )
        except ValueError as exc:
            # #164/T3: unknown paper keys = invalid scope, exit 2.
            result = PFResult(
                ok=False,
                command="memory build",
                version=PF_VERSION,
                error=PFError(
                    code=ErrorCode.ACTION_SCOPE_INVALID,
                    message=str(exc),
                ),
            )
            if args.json:
                print(result.to_json())
            else:
                print(str(exc), file=sys.stderr)
            return 2
        except Exception as exc:
            result = PFResult(
                ok=False,
                command="memory build",
                version=PF_VERSION,
                error=PFError(
                    code=ErrorCode.INTERNAL_ERROR,
                    message=str(exc),
                ),
            )
        if args.json:
            print(result.to_json())
        else:
            if result.ok:
                print(f"Memory built: {result.data}")
            else:
                print(f"Error: {result.error.message}", file=sys.stderr)
        return 0 if result.ok else 1

    if sub_cmd == "status":
        try:
            status = get_memory_status(vault)
            from paperforge.memory.db import get_connection, get_memory_db_path, open_live_reader
            from paperforge.memory.schema import get_schema_version
            _last_full_build = ""
            _schema_ver = None
            _fts_ok = False
            _db_p = get_memory_db_path(vault)
            if _db_p.exists():
                with open_live_reader(vault, _db_p) as conn2:
                    _row = conn2.execute(
                        "SELECT value FROM meta WHERE key IN ('last_full_build_at', 'last_full_build') "
                        "ORDER BY CASE key WHEN 'last_full_build_at' THEN 0 ELSE 1 END LIMIT 1"
                    ).fetchone()
                    _last_full_build = _row["value"] if _row else ""
                    _schema_ver = get_schema_version(conn2)
                    try:
                        conn2.execute("SELECT zotero_key FROM paper_fts LIMIT 1")
                        _fts_ok = True
                    except Exception:
                        _fts_ok = False
            data = {
                **status,
                "last_full_build": _last_full_build,
                "schema_version": _schema_ver,
                "fts_ok": _fts_ok,
            }
            result = PFResult(
                ok=True,
                command="memory status",
                version=PF_VERSION,
                data=data,
            )
        except Exception as exc:
            err_msg = str(exc)
            suggestions: list[str] = []
            if "not a database" in err_msg.lower() or "malformed" in err_msg.lower():
                err_msg = f"Memory database is corrupt ({err_msg}). Run `paperforge memory build` or `paperforge engine rebuild-db` to rebuild."
                suggestions = ["paperforge memory build", "paperforge engine rebuild-db"]
            result = PFResult(
                ok=False,
                command="memory status",
                version=PF_VERSION,
                error=PFError(
                    code=ErrorCode.INTERNAL_ERROR,
                    message=err_msg,
                    suggestions=suggestions,
                ),
            )
        if args.json:
            print(result.to_json())
        else:
            if result.ok:
                for k, v in (result.data or {}).items():
                    print(f"{k}: {v}")
            else:
                print(f"Error: {result.error.message}", file=sys.stderr)
        return 0 if result.ok else 1

    if sub_cmd == "restore-backup":
        result = _restore_backup(vault)
        if args.json:
            print(result.to_json())
        else:
            if result.ok:
                data = result.data or {}
                print("Memory database restored from verified backup.")
                if data.get("preserved_as"):
                    print(f"Corrupted database preserved as: {data['preserved_as']}")
            else:
                print(f"Error: {result.error.message}", file=sys.stderr)
        return 0 if result.ok else 1

    print(f"Unknown memory subcommand: {sub_cmd}", file=sys.stderr)
    return 1
