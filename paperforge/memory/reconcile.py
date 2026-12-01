"""Projection reconciler: heal ``paperforge.db`` rows that lag ``formal-library.json``.

Chain of truth: ``ocr/<KEY>/meta.json`` (OCR-owned fact) -> ``formal-library.json``
(derived index) -> ``paperforge.db`` ``papers`` (query projection). A failed
per-paper projection write must not leave the row stale forever, so this pass
compares the derived index against the projection and re-upserts only the rows
that disagree. Local and free: no OCR, no upload, no embedding.

``dry_run`` (default) only reports. Rows whose index entry is itself behind
``meta.json`` are reported as ``index_behind_meta`` and refreshed through
``refresh_index_entry`` (full rebuild of that one entry), never hand-patched.
"""

from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

_TERMINAL_META = frozenset({"done", "done_degraded", "done_incomplete"})
_STALE_MARKER = "projection-stale.json"


def _marker_path(paths: dict) -> Path:
    return Path(paths["paperforge"]) / "indexes" / _STALE_MARKER


def _read_marker(path: Path) -> dict[str, Any]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError, UnicodeDecodeError):
        return {}


def mark_projection_stale(paths: dict, key: str, reason: str) -> None:
    """Durably record that ``key``'s DB row lags the index (atomic write)."""
    from datetime import datetime, timezone

    from paperforge.core.io import write_json_atomic

    path = _marker_path(paths)
    data = _read_marker(path)
    data[key] = {"reason": reason[:300], "at": datetime.now(timezone.utc).isoformat()}
    path.parent.mkdir(parents=True, exist_ok=True)
    write_json_atomic(path, data)


def clear_projection_stale(paths: dict, key: str) -> None:
    from paperforge.core.io import write_json_atomic

    path = _marker_path(paths)
    data = _read_marker(path)
    if key in data:
        data.pop(key)
        write_json_atomic(path, data)


def _db_rows(vault: Path) -> dict[str, tuple[str, str]]:
    from paperforge.memory.db import get_connection, get_memory_db_path

    path = get_memory_db_path(vault)
    if not path.exists():
        return {}
    conn = get_connection(path, read_only=True)
    try:
        return {
            str(k): (str(o or ""), str(life or ""))
            for k, o, life in conn.execute("SELECT zotero_key, ocr_status, lifecycle FROM papers")
        }
    finally:
        conn.close()


def _meta_status(ocr_root: Path, key: str) -> str | None:
    try:
        data = json.loads((ocr_root / key / "meta.json").read_text(encoding="utf-8"))
    except (OSError, ValueError, UnicodeDecodeError):
        return None
    return str(data.get("ocr_status", "") or "").strip().lower() if isinstance(data, dict) else None


def _pf_dir(vault: Path) -> Path:
    try:
        from paperforge.config import paperforge_paths

        return Path(paperforge_paths(Path(vault))["paperforge"])
    except Exception:  # noqa: BLE001 — fallback when config is absent in isolated unit tests
        return Path(vault) / ".paperforge"


def _stale_marker_path(vault: Path) -> Path:
    return _pf_dir(vault) / "indexes" / _STALE_MARKER


def heal_after_publish(vault: Path, changed_keys: list[str] | None) -> dict[str, Any]:
    """Scoped heal run after a publish: touched keys + keys marked stale earlier.

    Cheap when nothing lags (one index read, one DB read, no writes). Writes
    happen only for rows that disagree, so it cannot widen a paid/remote run.
    """
    scope = set(changed_keys or []) | set(_read_marker(_stale_marker_path(vault)))
    if not scope:
        return {"checked": 0, "healed": []}
    report = reconcile_projection(vault, scope, dry_run=False)
    if report["failed"]:
        logger.warning("projection heal incomplete: %s", report["failed"][:5])
    return report


def reconcile_projection(
    vault: Path,
    keys: set[str] | None = None,
    *,
    dry_run: bool = True,
) -> dict[str, Any]:
    """Compare index vs projection (and index vs ``meta.json``); heal when not dry-run."""
    from paperforge.config import paperforge_paths
    from paperforge.worker.asset_index import read_index

    vault = Path(vault)
    envelope = read_index(vault)
    items = list(envelope.get("items", [])) if isinstance(envelope, dict) else []
    index = {str(i.get("zotero_key")): i for i in items if i.get("zotero_key")}
    rows = _db_rows(vault)

    try:
        ocr_root = Path(paperforge_paths(vault)["ocr"])
    except Exception:  # noqa: BLE001
        ocr_root = vault / ".paperforge" / "ocr"

    report: dict[str, Any] = {
        "checked": 0,
        "projection_stale": [],
        "projection_missing": [],
        "index_behind_meta": [],
        "healed": [],
        "failed": [],
    }
    for key, entry in index.items():
        if keys is not None and key not in keys:
            continue
        report["checked"] += 1
        row = rows.get(key)
        idx_status = str(entry.get("ocr_status", "") or "")
        meta = _meta_status(ocr_root, key)
        if meta in _TERMINAL_META and idx_status not in _TERMINAL_META:
            report["index_behind_meta"].append({"key": key, "meta": meta, "index": idx_status})
        if row is None:
            report["projection_missing"].append(key)
        elif row[0] != idx_status or row[1] != str(entry.get("lifecycle", "") or ""):
            report["projection_stale"].append({"key": key, "db": list(row), "index": [idx_status, entry.get("lifecycle")]})

    if dry_run:
        report["marked_stale"] = [k for k in _read_marker(_stale_marker_path(vault)) if k in index]
        return report

    from paperforge.memory.refresh import refresh_paper
    from paperforge.worker.asset_index import refresh_index_entry

    behind = {r["key"]: r["meta"] for r in report["index_behind_meta"]}
    marked = [k for k in _read_marker(_stale_marker_path(vault)) if k in index and (keys is None or k in keys)]
    report["marked_stale"] = marked
    todo = [r["key"] for r in report["projection_stale"]] + list(report["projection_missing"]) + sorted(behind) + marked
    pf_paths = {"paperforge": _pf_dir(vault)}
    for key in dict.fromkeys(todo):
        try:
            if key in behind:
                ok = refresh_index_entry(vault, key)  # rebuilds entry + projection
                if ok is False:
                    # Vault has no Zotero export for this key (e.g. direct/synthetic entry);
                    # heal the SQLite projection directly from OCR-owned meta.json status.
                    patched = dict(index[key])
                    patched["ocr_status"] = behind[key]
                    ok = refresh_paper(vault, patched)
            else:
                ok = refresh_paper(vault, dict(index[key]))
            (report["healed"] if ok is not False else report["failed"]).append(key)
            if ok is not False:
                clear_projection_stale(pf_paths, key)
        except Exception as exc:  # noqa: BLE001 — report, never mask
            report["failed"].append(f"{key}: {exc}")
    if report["healed"]:
        try:
            from paperforge.services.state_signal import bump_state_seq

            bump_state_seq(vault, reason="projection.reconcile", changed_keys=report["healed"][:50])
        except Exception as exc:  # noqa: BLE001
            logger.debug("state_seq bump after reconcile skipped: %s", exc)
    return report
