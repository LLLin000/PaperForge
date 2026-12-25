"""Unified SQLite Literature Organizer snapshot restore & project-path lookup.

Zero-dependency leaf module shared by `memory.builder`, `memory.refresh`,
`worker.asset_index`, and `services.embedding` without introducing import
cycles. Matches the exact `org_folders` / `org_memberships` schema and
`.paperforge/config/org-snapshot.json` contract implemented in Rust
`crates/paperforge-daemon/src/org_ops.rs`.
"""

from __future__ import annotations

import json
import logging
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

from paperforge.config import paperforge_paths
from paperforge.memory.db import get_memory_db_path, open_live_reader

logger = logging.getLogger(__name__)


def org_snapshot_path(vault: Path) -> Path:
    """Resolve `.paperforge/config/org-snapshot.json` (shared with Rust daemon)."""
    try:
        pf_dir = Path(paperforge_paths(vault)["paperforge"])
    except Exception:  # noqa: BLE001 — fallback when vault config is absent
        pf_dir = vault / ".paperforge"
    return pf_dir / "config" / "org-snapshot.json"


def restore_org_from_snapshot_if_empty(conn: sqlite3.Connection, vault: Path) -> int:
    """Auto-restore `org_folders` & `org_memberships` from `.paperforge/config/org-snapshot.json`
    when `org_folders` is empty and a non-empty snapshot exists.

    Never touches `vec_*`, `body_units`, `object_units`, or `build_state`.
    Returns number of folders restored (0 if already populated or no snapshot).
    """
    try:
        cnt_row = conn.execute("SELECT COUNT(*) FROM org_folders").fetchone()
        if cnt_row and int(cnt_row[0] or 0) > 0:
            return 0
    except sqlite3.Error:
        return 0

    snap_path = org_snapshot_path(vault)
    if not snap_path.is_file():
        return 0

    try:
        payload = json.loads(snap_path.read_text(encoding="utf-8"))
    except (OSError, ValueError, UnicodeDecodeError):
        return 0
    if not isinstance(payload, dict):
        return 0

    folders = payload.get("folders")
    memberships = payload.get("memberships")
    if not isinstance(folders, list) or not folders:
        return 0

    now_iso = datetime.now(timezone.utc).isoformat()
    restored_folders = 0
    valid_folder_ids: set[str] = set()
    for f in folders:
        if not isinstance(f, dict):
            continue
        fid = str(f.get("id") or "").strip()
        name = str(f.get("name") or "").strip()
        if not fid or not name:
            continue
        parent_raw = f.get("parent_id")
        parent_id = str(parent_raw).strip() if parent_raw not in (None, "") else None
        color = str(f.get("color") or "")
        try:
            sort_order = int(f.get("sort_order") or 0)
        except (TypeError, ValueError):
            sort_order = 0
        created_at = str(f.get("created_at") or now_iso)
        updated_at = str(f.get("updated_at") or now_iso)
        conn.execute(
            """INSERT OR IGNORE INTO org_folders
               (id, parent_id, name, color, sort_order, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)""",
            (fid, parent_id, name, color, sort_order, created_at, updated_at),
        )
        valid_folder_ids.add(fid)
        restored_folders += 1

    if isinstance(memberships, list) and valid_folder_ids:
        for m in memberships:
            if not isinstance(m, dict):
                continue
            fid = str(m.get("folder_id") or "").strip()
            pkey = str(m.get("paper_key") or "").strip()
            if not fid or not pkey or fid not in valid_folder_ids:
                continue
            added_at = str(m.get("added_at") or now_iso)
            conn.execute(
                """INSERT OR IGNORE INTO org_memberships
                   (folder_id, paper_key, added_at)
                   VALUES (?, ?, ?)""",
                (fid, pkey, added_at),
            )

    if restored_folders:
        logger.info("Restored %d org_folders from %s", restored_folders, snap_path)
    return restored_folders


def load_org_project_paths_by_key(vault: Path) -> dict[str, list[str]]:
    """Return `{paper_key: [sorted unique hierarchical 'Parent/Child' paths]}`.

    Reads from `paperforge.db` (`org_folders` + `org_memberships`) if present;
    falls back to `.paperforge/config/org-snapshot.json` when the DB is absent
    or has no `org_folders` rows. Never creates or mutates DB files.
    """
    folders_by_id: dict[str, tuple[str | None, str]] = {}
    memberships: list[tuple[str, str]] = []

    db_path = get_memory_db_path(vault)
    if db_path.is_file():
        try:
            with open_live_reader(vault, db_path) as conn:
                has_tbl = conn.execute(
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='org_folders'"
                ).fetchone()
                if has_tbl:
                    for fid, parent_id, name in conn.execute(
                        "SELECT id, parent_id, name FROM org_folders"
                    ).fetchall():
                        fid_s = str(fid or "").strip()
                        name_s = str(name or "").strip()
                        if fid_s and name_s:
                            p_s = str(parent_id).strip() if parent_id not in (None, "") else None
                            folders_by_id[fid_s] = (p_s, name_s)
                    if folders_by_id:
                        for fid, pkey in conn.execute(
                            "SELECT folder_id, paper_key FROM org_memberships"
                        ).fetchall():
                            fid_s = str(fid or "").strip()
                            pkey_s = str(pkey or "").strip()
                            if fid_s and pkey_s:
                                memberships.append((fid_s, pkey_s))
        except Exception as exc:  # noqa: BLE001 — fail soft on read
            logger.debug("org_memberships DB read skipped: %s", exc)

    if not folders_by_id:
        snap_path = org_snapshot_path(vault)
        if snap_path.is_file():
            try:
                payload = json.loads(snap_path.read_text(encoding="utf-8"))
                if isinstance(payload, dict):
                    for f in payload.get("folders") or ():
                        if not isinstance(f, dict):
                            continue
                        fid_s = str(f.get("id") or "").strip()
                        name_s = str(f.get("name") or "").strip()
                        if fid_s and name_s:
                            p_raw = f.get("parent_id")
                            p_s = str(p_raw).strip() if p_raw not in (None, "") else None
                            folders_by_id[fid_s] = (p_s, name_s)
                    for m in payload.get("memberships") or ():
                        if not isinstance(m, dict):
                            continue
                        fid_s = str(m.get("folder_id") or "").strip()
                        pkey_s = str(m.get("paper_key") or "").strip()
                        if fid_s and pkey_s:
                            memberships.append((fid_s, pkey_s))
            except (OSError, ValueError, UnicodeDecodeError):
                pass

    if not folders_by_id or not memberships:
        return {}

    path_cache: dict[str, str] = {}

    def _folder_path(fid: str) -> str:
        if fid in path_cache:
            return path_cache[fid]
        parts: list[str] = []
        seen: set[str] = set()
        cur: str | None = fid
        while cur and cur not in seen and cur in folders_by_id:
            seen.add(cur)
            parent_id, name = folders_by_id[cur]
            parts.append(name)
            cur = parent_id
        parts.reverse()
        resolved = "/".join(parts)
        path_cache[fid] = resolved
        return resolved

    by_key: dict[str, set[str]] = {}
    for fid, pkey in memberships:
        fpath = _folder_path(fid)
        if fpath:
            by_key.setdefault(pkey, set()).add(fpath)
    return {k: sorted(v) for k, v in by_key.items()}
