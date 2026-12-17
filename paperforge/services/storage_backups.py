"""Safe historical backup census and fail-closed Trash quarantine.

Allows reclaiming old ``.paperforge/backups/*`` snapshots and
``.paperforge/indexes/*.bak*`` recovery database copies ONLY AFTER vault cutover,
post-upgrade healing, sync, and database health checks are all verified clean.
Moving items to ``.paperforge/trash/`` keeps them 100% recoverable until the
user explicitly empties Trash.
"""

from __future__ import annotations

import contextlib
import json
import os
import sqlite3
from pathlib import Path
from typing import Any


def _engine_dir(vault_root: Path) -> Path:
    from paperforge.config import paperforge_paths

    try:
        return Path(paperforge_paths(vault_root)["paperforge"])
    except Exception:  # noqa: BLE001
        return vault_root / ".paperforge"


def _is_reparse(path: Path) -> bool:
    from paperforge.core.fs_safe import stat_is_symlink_or_junction

    try:
        st = os.lstat(path)
    except OSError:
        return True
    return stat_is_symlink_or_junction(st)


def _entry_bytes(path: Path) -> int:
    from paperforge.core.fs_safe import stat_is_symlink_or_junction

    if _is_reparse(path):
        return 0
    try:
        if path.is_file():
            return path.stat().st_size
    except OSError:
        return 0
    total = 0
    stack: list[Path] = [path]
    while stack:
        cur = stack.pop()
        try:
            with os.scandir(cur) as it:
                for ent in it:
                    try:
                        st = ent.stat(follow_symlinks=False)
                    except OSError:
                        continue
                    if stat_is_symlink_or_junction(st) or ent.is_symlink():
                        continue
                    if ent.is_dir(follow_symlinks=False):
                        stack.append(Path(ent.path))
                    else:
                        total += st.st_size
        except OSError:
            continue
    return total


def check_backup_cleanup_eligibility(vault: Path) -> dict[str, Any]:
    """Fail-closed gate: block historical backup cleanup until migration & DB are completely healthy."""
    from paperforge.memory.db import get_memory_db_path
    from paperforge.services.vault_engine import CURRENT_LAYOUT_VERSION, read_vault_manifest
    from paperforge.services.vault_upgrade import _has_legacy_engine_artifacts, find_legacy_engine_dirs

    vault_root = Path(vault).expanduser().resolve()
    engine = _engine_dir(vault_root)

    manifest = read_vault_manifest(vault_root)
    if not isinstance(manifest, dict) or int(manifest.get("layout_version") or 0) < CURRENT_LAYOUT_VERSION:
        return {
            "eligible": False,
            "blocked_code": "backup_cleanup.manifest_missing_or_outdated",
            "blocked_reason": "迁移清单尚未就绪或版本过旧，请先完成当前库升级后再清理历史备份。",
        }

    if bool(manifest.get("heavy_cutover_pending")):
        return {
            "eligible": False,
            "blocked_code": "backup_cleanup.heavy_cutover_pending",
            "blocked_reason": "大目录迁移尚未完成，请先重启并完成迁移后再清理历史备份。",
        }

    if bool(manifest.get("heal_pending")):
        return {
            "eligible": False,
            "blocked_code": "backup_cleanup.heal_pending",
            "blocked_reason": "迁移后结构整理仍在进行中，请等待整理完成后再清理历史备份。",
        }

    if bool(manifest.get("post_upgrade_sync_pending")):
        return {
            "eligible": False,
            "blocked_code": "backup_cleanup.post_upgrade_sync_pending",
            "blocked_reason": "升级后的首轮文献同步尚未完成，请待同步完成并确认状态正常后再清理。",
        }

    journal_path = engine / ".migration-journal.json"
    if journal_path.is_file():
        try:
            jdata = json.loads(journal_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError, UnicodeDecodeError):
            jdata = None
        if not isinstance(jdata, dict) or jdata.get("state") != "completed":
            return {
                "eligible": False,
                "blocked_code": "backup_cleanup.migration_journal_incomplete",
                "blocked_reason": "检测到未完成或异常的迁移日志，为保留回滚能力暂不允许清理备份。",
            }

    for leg_dir in find_legacy_engine_dirs(vault_root):
        if _has_legacy_engine_artifacts(leg_dir):
            return {
                "eligible": False,
                "blocked_code": "backup_cleanup.legacy_artifacts_remaining",
                "blocked_reason": "旧目录中仍有未迁完的引擎文件，请先完成全部迁移再清理历史备份。",
            }

    try:
        db_path = get_memory_db_path(vault_root)
    except Exception:  # noqa: BLE001
        return {
            "eligible": False,
            "blocked_code": "backup_cleanup.config_not_ready",
            "blocked_reason": "配置文件尚未完成迁移或无效，暂保留历史备份。",
        }
    if not db_path.is_file():
        return {
            "eligible": False,
            "blocked_code": "backup_cleanup.database_missing",
            "blocked_reason": "检索数据库尚未就绪，暂不清理历史备份。",
        }
    try:
        conn = sqlite3.connect(f"file:{db_path.as_posix()}?mode=ro", uri=True, timeout=2)
        try:
            conn.execute("SELECT COUNT(*) FROM papers").fetchone()
        finally:
            conn.close()
    except sqlite3.Error:
        return {
            "eligible": False,
            "blocked_code": "backup_cleanup.database_unreadable",
            "blocked_reason": "检索数据库完整性校验未通过，暂保留历史备份以便恢复。",
        }

    return {
        "eligible": True,
        "blocked_code": None,
        "blocked_reason": None,
    }


def list_reclaimable_backups(vault: Path) -> list[dict[str, Any]]:
    """Enumerate reclaimable historical snapshots under ``backups/`` and ``indexes/*.bak*``."""
    vault_root = Path(vault).expanduser().resolve()
    engine = _engine_dir(vault_root)
    items: list[dict[str, Any]] = []

    backups_dir = engine / "backups"
    if backups_dir.is_dir() and not _is_reparse(backups_dir):
        with contextlib.suppress(OSError):
            for child in sorted(backups_dir.iterdir(), key=lambda p: p.name):
                # Migration conflicts may be the only copy of an older OCR result.
                if child.name.casefold() == "legacy-conflicts" or _is_reparse(child):
                    continue
                size = _entry_bytes(child)
                items.append(
                    {
                        "name": child.name,
                        "kind": "engine_backup",
                        "rel_path": child.relative_to(engine).as_posix(),
                        "bytes": size,
                    }
                )

    indexes_dir = engine / "indexes"
    if indexes_dir.is_dir() and not _is_reparse(indexes_dir):
        with contextlib.suppress(OSError):
            for child in sorted(indexes_dir.iterdir(), key=lambda p: p.name):
                if _is_reparse(child):
                    continue
                # Only historical *.bak* artifacts — never touch live paperforge.db / annotations.db
                if ".bak" not in child.name:
                    continue
                size = _entry_bytes(child)
                items.append(
                    {
                        "name": child.name,
                        "kind": "database_backup",
                        "rel_path": child.relative_to(engine).as_posix(),
                        "bytes": size,
                    }
                )

    items.sort(key=lambda it: (-int(it["bytes"]), str(it["name"])))
    return items


def build_backups_cleanup_summary(vault: Path) -> dict[str, Any]:
    """Return eligibility gate + reclaimable historical backup inventory."""
    gate = check_backup_cleanup_eligibility(vault)
    items = list_reclaimable_backups(vault)
    return {
        "eligible": bool(gate["eligible"]),
        "blocked_code": gate["blocked_code"],
        "blocked_reason": gate["blocked_reason"],
        "item_count": len(items),
        "total_bytes": sum(int(i["bytes"]) for i in items),
        "items": items[:100],
        "truncated": len(items) > 100,
    }


def quarantine_historical_backups(vault: Path) -> dict[str, Any]:
    """Fail-closed move of historical backups into ``.paperforge/trash/``."""
    from paperforge.worker.trash import DangerousPathError, trash_remove

    vault_root = Path(vault).expanduser().resolve()
    gate = check_backup_cleanup_eligibility(vault_root)
    if not gate["eligible"]:
        return {
            "applied": False,
            "eligible": False,
            "blocked_code": gate["blocked_code"],
            "blocked_reason": gate["blocked_reason"],
            "quarantined": 0,
            "bytes": 0,
            "trash_ids": [],
            "errors": [],
        }

    engine = _engine_dir(vault_root)
    items = list_reclaimable_backups(vault_root)
    if not items:
        return {
            "applied": False,
            "eligible": True,
            "blocked_code": None,
            "blocked_reason": None,
            "quarantined": 0,
            "bytes": 0,
            "trash_ids": [],
            "errors": [],
        }

    from paperforge.services.vault_engine import VaultOperationConflictError, VaultOperationLock

    trash_ids: list[str] = []
    moved_bytes = 0
    errors: list[dict[str, str]] = []
    try:
        with VaultOperationLock(vault_root, operation="backup-cleanup", timeout=0.0, create_dir=False):
            for item in items:
                target = engine / str(item["rel_path"])
                try:
                    rec = trash_remove(
                        target,
                        vault=vault_root,
                        allowed_root=engine,
                        operation="backup_cleanup",
                    )
                    trash_ids.append(str(rec.get("trash_id") or ""))
                    moved_bytes += int(item["bytes"])
                except (DangerousPathError, OSError) as exc:
                    errors.append({"path": str(item["rel_path"]), "error": str(exc)})
    except VaultOperationConflictError as exc:
        return {
            "applied": False,
            "eligible": False,
            "blocked_code": "backup_cleanup.vault_busy",
            "blocked_reason": str(exc),
            "quarantined": 0,
            "bytes": 0,
            "trash_ids": [],
            "errors": [],
        }

    return {
        "applied": len(trash_ids) > 0,
        "eligible": True,
        "blocked_code": None,
        "blocked_reason": None,
        "quarantined": len(trash_ids),
        "bytes": moved_bytes,
        "trash_ids": trash_ids,
        "errors": errors,
    }
