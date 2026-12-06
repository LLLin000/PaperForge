"""Trash / quarantine — the ONLY way PaperForge deletes user data.

2026-08-14 incident: ``shutil.rmtree(Path())`` with ``ignore_errors=True``
recursively deleted the production vault root.  This module is the
fail-closed replacement:

- Deleting means MOVING into ``.paperforge/trash/<timestamp>/<uuid>/`` and
  writing a manifest — never a raw recursive delete.  A wrong move is
  recoverable; a wrong rmtree is data loss.
- ``trash_remove()`` refuses empty paths, ``.``/``..``, non-existent
  targets, the allowed root itself, and anything that resolves OUTSIDE the
  allowed root (junctions/symlinks are resolved first).
- Purge (the only true delete) is restricted to paths strictly inside the
  trash root and requires an explicit ``purge`` call.
"""

from __future__ import annotations

import errno
import gc
import json
import logging
import os
import shutil
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

TRASH_DIRNAME = "trash"
MANIFEST_NAME = "manifest.json"


class DangerousPathError(ValueError):
    """A delete/move target failed the fail-closed capability check."""


def trash_root(vault: Path) -> Path:
    return Path(vault) / ".paperforge" / TRASH_DIRNAME


def _utcnow_z() -> str:
    return datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def validate_target(target: Path | None, *, allowed_root: Path) -> Path:
    """Fail-closed capability check.  Returns the RESOLVED target.

    Refuses (raises DangerousPathError):
    - None / empty string / "." / ".."
    - a non-existent path (nothing to trash — callers should skip)
    - the allowed root itself or anything resolving outside it
      (junctions/symlinks are resolved before the containment check)
    """
    if target is None:
        raise DangerousPathError("target must not be None")
    raw = str(target).strip()
    if not raw or raw in (".", ".."):
        raise DangerousPathError(f"empty/current-directory path forbidden: {raw!r}")
    path = Path(raw)
    if not path.exists():
        raise DangerousPathError(f"target does not exist: {path}")
    resolved = path.resolve()
    root = Path(allowed_root).resolve()
    forbidden = {root, root.parent, Path(root.anchor)}
    if resolved in forbidden:
        raise DangerousPathError(f"refusing dangerous target: {resolved}")
    try:
        resolved.relative_to(root)
    except ValueError as exc:
        raise DangerousPathError(f"target escapes allowed root {root}: {resolved}") from exc
    return resolved


def move_to_trash_atomic(src: Path, dst: Path, *, retries: int = 8, delay_sec: float = 0.25) -> None:
    """Atomically move *src* to *dst*, retrying Windows locks and never falling back to copytree on lock."""
    for attempt in range(max(1, retries)):
        try:
            os.rename(str(src), str(dst))
            return
        except PermissionError:
            if attempt + 1 >= max(1, retries):
                raise
            gc.collect()
            time.sleep(delay_sec)
        except OSError as exc:
            if exc.errno == errno.EXDEV:
                shutil.move(str(src), str(dst))
                return
            raise


def trash_remove(
    target: Path | None,
    *,
    vault: Path,
    allowed_root: Path,
    operation: str,
    paper_key: str = "",
) -> dict[str, Any] | None:
    """Move *target* into the trash (never delete) and record a manifest.

    Returns the trash record dict (with ``trash_id``) or None when the
    target does not exist.  Raises DangerousPathError when the target
    fails the capability check.  Never uses ignore_errors — a failed move
    raises (the data stays in place, which is the safe failure mode).
    """
    try:
        resolved = validate_target(target, allowed_root=allowed_root)
    except DangerousPathError as exc:
        if str(exc).startswith("target does not exist"):
            return None
        raise

    record_id = uuid.uuid4().hex[:12]
    stamp = _utcnow_z()
    dest_root = trash_root(vault) / stamp / record_id
    dest_root.mkdir(parents=True, exist_ok=True)
    dest = dest_root / resolved.name

    # Atomic rename (retrying transient Windows handle locks; copy+move ONLY on EXDEV).
    # On failure the data stays safely in place without partial copy into trash.
    move_to_trash_atomic(resolved, dest)

    manifest = {
        "trash_id": record_id,
        "operation": operation,
        "paper_key": paper_key,
        "original_path": str(resolved),
        "trash_path": str(dest),
        "timestamp": stamp,
        "trashed_at": _utcnow_z(),
    }
    (dest_root / MANIFEST_NAME).write_text(
        json.dumps(manifest, indent=2, ensure_ascii=False), encoding="utf-8"
    )
    logger.info("trashed %s -> %s (%s)", resolved, dest, operation)
    return manifest


def list_trash(vault: Path) -> list[dict[str, Any]]:
    """Read every trash manifest, newest first."""
    root = trash_root(vault)
    if not root.exists():
        return []
    manifest_paths: list[Path] = []
    try:
        with os.scandir(root) as it:
            stamp_dirs = sorted(
                (e for e in it if e.is_dir(follow_symlinks=False)),
                key=lambda e: e.name,
                reverse=True,
            )
    except OSError:
        return []
    for stamp_ent in stamp_dirs:
        try:
            with os.scandir(stamp_ent.path) as it:
                entry_dirs = sorted(
                    (e for e in it if e.is_dir(follow_symlinks=False)),
                    key=lambda e: e.name,
                    reverse=True,
                )
        except OSError:
            continue
        for ent in entry_dirs:
            manifest_paths.append(Path(ent.path) / MANIFEST_NAME)

    root_resolved = root.resolve()

    def _read_one(manifest: Path) -> dict[str, Any] | None:
        try:
            with open(manifest, "r", encoding="utf-8") as fh:
                data = json.load(fh)
            if not isinstance(data, dict):
                return None
            rec_dir = manifest.parent.resolve()
            data["_record_dir"] = str(rec_dir)
            tp = str(data.get("trash_path") or "").strip()
            if tp:
                tp_path = Path(tp)
                try:
                    in_root = tp_path.resolve().is_relative_to(root_resolved)
                except OSError:
                    in_root = False
                if not in_root:
                    rebased = rec_dir / tp_path.name
                    if rebased.exists() or rebased.is_symlink():
                        data["trash_path"] = str(rebased)
            return data
        except FileNotFoundError:
            return None
        except Exception:  # noqa: BLE001 — corrupt manifest skipped
            logger.warning("trash: unreadable manifest %s", manifest)
            return None

    if len(manifest_paths) >= 32:
        from concurrent.futures import ThreadPoolExecutor

        def _read_batch(batch: list[Path]) -> list[dict[str, Any] | None]:
            return [_read_one(mp) for mp in batch]

        batches = [manifest_paths[i : i + 32] for i in range(0, len(manifest_paths), 32)]
        with ThreadPoolExecutor(max_workers=8) as pool:
            futs = [pool.submit(_read_batch, b) for b in batches]
            loaded = [r for f in futs for r in f.result()]
    else:
        loaded = [_read_one(mp) for mp in manifest_paths]
    return [r for r in loaded if r is not None]


def _validate_restore_paths(vault: Path, record: dict[str, Any]) -> tuple[Path, Path]:
    """Fail-closed containment check for restore_trash: both ends stay inside allowed roots."""
    vault_resolved = Path(vault).expanduser().resolve()
    troot_resolved = trash_root(vault).resolve()

    orig_raw = str(record.get("original_path") or "").strip()
    trash_raw = str(record.get("trash_path") or "").strip()
    if not orig_raw or orig_raw in (".", "..") or not trash_raw or trash_raw in (".", ".."):
        raise DangerousPathError("trash manifest contains empty or relative-dot path")

    trashed_path = Path(trash_raw)
    if trashed_path.is_symlink():
        raise DangerousPathError(f"refusing symlink trash_path: {trashed_path}")
    trashed_resolved = trashed_path.resolve()
    if trashed_resolved == troot_resolved or not trashed_resolved.is_relative_to(troot_resolved):
        raise DangerousPathError(
            f"trash_path escapes trash root {troot_resolved}: {trashed_resolved}"
        )

    original_path = Path(orig_raw)
    if original_path.is_symlink():
        raise DangerousPathError(f"refusing symlink original_path: {original_path}")
    original_resolved = original_path.resolve()
    if original_resolved == vault_resolved or not original_resolved.is_relative_to(vault_resolved):
        raise DangerousPathError(
            f"original_path escapes vault root {vault_resolved}: {original_resolved}"
        )
    if original_resolved == troot_resolved or original_resolved.is_relative_to(troot_resolved):
        raise DangerousPathError(
            f"original_path points inside trash root {troot_resolved}: {original_resolved}"
        )
    return trashed_resolved, original_resolved


def restore_trash(vault: Path, trash_id: str) -> Path:
    """Move a trashed item back to its original path and clean up its manifest."""
    troot_resolved = trash_root(vault).resolve()
    for record in list_trash(vault):
        if record.get("trash_id") != trash_id:
            continue
        trashed, original = _validate_restore_paths(vault, record)
        if not trashed.exists():
            raise FileNotFoundError(f"trashed item gone: {trashed}")
        if original.exists():
            raise FileExistsError(f"original path already exists: {original}")
        original.parent.mkdir(parents=True, exist_ok=True)
        move_to_trash_atomic(trashed, original)

        # PF-MIG-016: Remove stale manifest and empty container dirs so restored
        # items never linger as ghost entries in `trash list`.
        record_dir = trashed.parent
        if record_dir.is_relative_to(troot_resolved) and record_dir != troot_resolved:
            manifest_file = record_dir / MANIFEST_NAME
            manifest_file.unlink(missing_ok=True)
            try:
                if record_dir.is_dir() and not any(record_dir.iterdir()):
                    record_dir.rmdir()
                stamp_dir = record_dir.parent
                if (
                    stamp_dir != troot_resolved
                    and stamp_dir.is_relative_to(troot_resolved)
                    and stamp_dir.is_dir()
                    and not any(stamp_dir.iterdir())
                ):
                    stamp_dir.rmdir()
            except OSError:
                pass
        return original
    raise KeyError(f"no trash record with id {trash_id}")


def purge_trash(vault: Path, *, older_than_days: int | None = None) -> int:
    """The ONLY true delete.  Restricted to paths strictly inside the
    trash root; anything else is refused (fail-closed)."""
    root = trash_root(vault)
    if not root.exists():
        return 0
    root_resolved = root.resolve()
    purged = 0
    for stamp_dir in sorted(root.iterdir()):
        if not stamp_dir.is_dir():
            continue
        if older_than_days is not None:
            try:
                stamp = datetime.strptime(stamp_dir.name, "%Y%m%dT%H%M%SZ").replace(
                    tzinfo=timezone.utc
                )
                age_days = (datetime.now(timezone.utc) - stamp).total_seconds() / 86400
                if age_days < older_than_days:
                    continue
            except ValueError:
                pass  # unparseable stamp dir → purge anyway (it is inside trash)
        try:
            resolved = stamp_dir.resolve()
            if resolved == root_resolved or root_resolved not in resolved.parents:
                logger.warning("trash purge: refusing %s (outside trash root)", resolved)
                continue
            shutil.rmtree(resolved)
            purged += 1
        except OSError as exc:
            logger.warning("trash purge: failed to remove %s: %s", stamp_dir, exc)
    return purged

def _dir_size_fast(root: Path) -> int:
    """Iterative os.scandir byte counter (avoids Path.rglob object overhead)."""
    total = 0
    stack = [str(root)]
    while stack:
        cur = stack.pop()
        try:
            with os.scandir(cur) as it:
                for e in it:
                    try:
                        if e.is_symlink():
                            continue
                        if e.is_dir(follow_symlinks=False):
                            stack.append(e.path)
                        elif e.is_file(follow_symlinks=False):
                            total += e.stat(follow_symlinks=False).st_size
                    except OSError:
                        pass
        except OSError:
            pass
    return total


def purge_trash_records(
    vault: Path,
    trash_ids: list[str],
    *,
    records: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Permanently delete only the named trash records (fail-closed).

    Unlike ``purge_trash`` (whole stamp dirs), this removes exactly the
    ``<trash>/<stamp>/<id>`` record directories whose ids are listed, so the UI
    can purge one *group* (e.g. regenerable page rasters) and leave the rest.
    Every directory must resolve strictly inside the trash root at depth 2 and
    must not be a link; anything else is skipped and reported.
    """
    root = trash_root(vault)
    result: dict[str, Any] = {"purged": 0, "bytes": 0, "skipped": [], "disk_free_delta": 0}
    if not root.exists():
        return result
    root_resolved = root.resolve()
    wanted = {str(i) for i in trash_ids}
    if not wanted:
        return result
    free0 = shutil.disk_usage(root_resolved).free
    all_records = records if records is not None else list_trash(vault)

    # Phase 1: fail-closed containment validation on every matching record.
    targets: list[tuple[str, Path]] = []
    for record in all_records:
        tid = str(record.get("trash_id"))
        if tid not in wanted:
            continue
        rec_dir_raw = str(record.get("_record_dir") or "").strip()
        trash_path = Path(str(record.get("trash_path") or ""))
        try:
            if rec_dir_raw:
                rec_p = Path(rec_dir_raw)
                if rec_p.is_symlink():
                    raise DangerousPathError("record directory is a link")
                record_dir = rec_p.resolve()
            else:
                if trash_path.is_symlink():
                    raise DangerousPathError("trash_path is a link")
                record_dir = trash_path.resolve().parent
            if (
                record_dir == root_resolved
                or root_resolved not in record_dir.parents
                or record_dir.parent == root_resolved
            ):
                raise DangerousPathError("record directory is not <trash>/<stamp>/<id>")
            targets.append((tid, record_dir))
        except (OSError, DangerousPathError) as exc:
            result["skipped"].append({"trash_id": tid, "reason": str(exc)})

    def _delete_one(item: tuple[str, Path]) -> tuple[str, Path, int, str | None]:
        tid, record_dir = item
        try:
            nbytes = _dir_size_fast(record_dir)
            shutil.rmtree(record_dir)
            return tid, record_dir.parent, nbytes, None
        except OSError as exc:
            return tid, record_dir.parent, 0, str(exc)

    # Phase 2: delete validated record dirs (bounded 4-thread pool for large batches
    # so NTFS unlink syscalls overlap while memory stays tiny).
    touched_stamps: set[Path] = set()
    if len(targets) >= 16:
        from concurrent.futures import ThreadPoolExecutor

        def _delete_batch(
            batch: list[tuple[str, Path]],
        ) -> list[tuple[str, Path, int, str | None]]:
            return [_delete_one(item) for item in batch]

        batches = [targets[i : i + 16] for i in range(0, len(targets), 16)]
        with ThreadPoolExecutor(max_workers=4) as pool:
            futs = [pool.submit(_delete_batch, b) for b in batches]
            outcomes = [res for f in futs for res in f.result()]
    else:
        outcomes = [_delete_one(item) for item in targets]

    for tid, stamp_dir, nbytes, err in outcomes:
        if err is not None:
            result["skipped"].append({"trash_id": tid, "reason": err})
        else:
            result["purged"] += 1
            result["bytes"] += nbytes
            if stamp_dir != root_resolved:
                touched_stamps.add(stamp_dir)

    # Phase 3: prune each touched stamp directory ONCE (avoids O(N^2) iterdir per file).
    for stamp_dir in touched_stamps:
        try:
            with os.scandir(stamp_dir) as it:
                if next(it, None) is None:
                    stamp_dir.rmdir()
        except OSError:
            pass

    result["disk_free_delta"] = shutil.disk_usage(root_resolved).free - free0
    return result
