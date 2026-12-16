"""Storage report: where the engine's bytes live and what can safely be reclaimed.

Read-only. Powers the Settings "Storage" panel and ``paperforge storage report``.
Every byte under ``<vault>/.paperforge`` lands in exactly one *component*, and
every component declares how it may be reclaimed:

- ``permanent``  — source-of-truth data (raw OCR, provider JSON, annotations); never offered.
- ``rebuildable``— derived from permanent data; a rebuild is free (local).
- ``cache``      — regenerable from the PDF (page rasters); quarantine -> trash -> purge.
- ``recovery``   — backups / version snapshots / trash; user-controlled retention.

The report also lists papers by *lifecycle state* — including ``never_ocr`` —
so "which papers have no OCR / no PDF / no searchable text" is one glance, not a
fresh investigation each time.
"""

from __future__ import annotations

import json
import os
import sqlite3
import time
from collections import defaultdict
from pathlib import Path
from typing import Any

SCHEMA_VERSION = 1
REPORT_REL = Path("state/storage-report.json")
_PNG_SIG = b"\x89PNG\r\n\x1a\n"
_TERMINAL = frozenset({"done", "done_degraded", "done_incomplete"})
_MAX_KEYS_PER_STATE = 200

# id -> (label, kind). Order = display order.
COMPONENTS: dict[str, tuple[str, str]] = {
    "ocr_raw": ("OCR 原始结果 / Raw OCR", "permanent"),
    "ocr_pages": ("整页栅格 / Page rasters", "cache"),
    "ocr_derived": ("OCR 派生层 / Derived (structure, figures, fulltext)", "rebuildable"),
    "ocr_versions": ("全文版本快照 / Version snapshots", "recovery"),
    "ocr_backups": ("OCR 备份 / OCR backups", "recovery"),
    "database": ("检索数据库 / Search database", "rebuildable"),
    "database_backups": ("数据库备份 / Database backups", "recovery"),
    "annotations": ("批注 / Annotations", "permanent"),
    "index_json": ("索引与状态 / Index & state JSON", "rebuildable"),
    "backups": ("引擎备份 / Engine backups", "recovery"),
    "trash": ("回收站 / Trash", "recovery"),
    "cache": ("缓存 / Cache", "cache"),
    "other": ("其他 / Other", "rebuildable"),
}

_RAW_DIRS = {"raw", "canonical", "json"}
_DERIVED_DIRS = {"structure", "index", "render", "assets", "images", "metadata", "health", "figures", "tables", "objects"}


def _engine(vault: Path) -> Path:
    from paperforge.config import paperforge_paths

    try:
        return Path(paperforge_paths(vault)["paperforge"])
    except Exception:  # noqa: BLE001
        return Path(vault) / ".paperforge"


def _is_reparse(st: os.stat_result) -> bool:
    from paperforge.core.fs_safe import stat_is_symlink_or_junction

    return stat_is_symlink_or_junction(st)


def _classify(rel_parts: tuple[str, ...]) -> str:
    top = rel_parts[0] if rel_parts else ""
    name = rel_parts[-1] if rel_parts else ""
    if top == "ocr":
        if len(rel_parts) <= 2:
            return "ocr_derived"
        sub = rel_parts[2]
        if sub == "pages":
            return "ocr_pages"
        if sub in _RAW_DIRS:
            return "ocr_raw"
        if sub == "versions":
            return "ocr_versions"
        if sub == "backups":
            return "ocr_backups"
        return "ocr_derived"
    if top == "indexes":
        if ".bak" in name:
            return "database_backups"
        if name.startswith("annotations.db"):
            return "annotations"
        if name.startswith("paperforge.db"):
            return "database"
        return "index_json"
    if top == "backups":
        return "backups"
    if top == "trash":
        return "trash"
    if top == "cache":
        return "cache"
    return "other"


def _walk_components(engine: Path) -> dict[str, dict[str, int]]:
    acc: dict[str, dict[str, int]] = defaultdict(lambda: {"bytes": 0, "files": 0})
    stack: list[tuple[Path, tuple[str, ...]]] = [(engine, ())]
    while stack:
        cur, parts = stack.pop()
        try:
            it = os.scandir(cur)
        except OSError:
            continue
        with it:
            for e in it:
                try:
                    st = e.stat(follow_symlinks=False)
                except OSError:
                    continue
                if _is_reparse(st):
                    continue  # never follow links; their targets are not ours to count
                p = parts + (e.name,)
                if e.is_dir(follow_symlinks=False):
                    stack.append((Path(e.path), p))
                else:
                    c = _classify(p)
                    acc[c]["bytes"] += st.st_size
                    acc[c]["files"] += 1
    return acc


def _page_cache(engine: Path) -> dict[str, dict[str, int]]:
    """Cheap header-level census of ``ocr/*/pages`` (no decoding, no rendering)."""
    out: dict[str, dict[str, int]] = defaultdict(lambda: {"pages": 0, "bytes": 0})
    root = engine / "ocr"
    try:
        papers = [p for p in root.iterdir() if p.is_dir()]
    except OSError:
        return {}
    for d in papers:
        pages = d / "pages"
        try:
            files = list(pages.iterdir())
        except OSError:
            continue
        for f in files:
            try:
                if not f.is_file() or f.is_symlink():
                    continue
                size = f.stat().st_size
                if f.suffix.lower() == ".png":
                    with open(f, "rb") as fh:
                        state = "png_valid_header" if fh.read(8) == _PNG_SIG else "png_damaged_header"
                else:
                    state = "provider_or_other"
            except OSError:
                state = "unreadable"
                size = 0
            out[state]["pages"] += 1
            out[state]["bytes"] += size
    return dict(out)


def _db_stats(db: Path) -> dict[str, Any]:
    info: dict[str, Any] = {"path": str(db), "exists": db.exists()}
    if not db.exists():
        return info
    total = sum(p.stat().st_size for p in (db, Path(str(db) + "-wal"), Path(str(db) + "-shm")) if p.exists())
    info["file_bytes"] = total
    try:
        conn = sqlite3.connect(f"file:{db.as_posix()}?mode=ro", uri=True, timeout=2)
        try:
            page_size = conn.execute("PRAGMA page_size").fetchone()[0]
            pages = conn.execute("PRAGMA page_count").fetchone()[0]
            free = conn.execute("PRAGMA freelist_count").fetchone()[0]
        finally:
            conn.close()
        info.update(
            page_size=page_size,
            page_count=pages,
            freelist_pages=free,
            reclaimable_bytes=free * page_size,
            reclaimable_pct=round(100.0 * free / pages, 2) if pages else 0.0,
        )
    except sqlite3.Error as exc:
        info["error"] = str(exc)
    return info


def _trash_summary(vault: Path) -> dict[str, Any]:
    from paperforge.worker.trash import list_trash

    items: list[dict[str, Any]] = []
    by_op: dict[str, dict[str, int]] = defaultdict(lambda: {"count": 0, "bytes": 0})
    for r in list_trash(vault):
        op = str(r.get("operation") or "?")
        group = op.split(":", 2)[0] + (":" + op.split(":")[1] if op.startswith("upgrade_quarantine:") else "")
        group = "page_cache_quarantine" if "ocr_page_cache" in op else group
        size = 0
        try:
            tp = Path(str(r.get("trash_path") or ""))
            if tp.is_file():
                size = tp.stat().st_size
            elif tp.is_dir():
                size = sum(f.stat().st_size for f in tp.rglob("*") if f.is_file())
        except OSError:
            pass
        by_op[group]["count"] += 1
        by_op[group]["bytes"] += size
        orig = str(r.get("original_path") or "")
        display_name = Path(orig).name if orig else str(r.get("trash_id") or "")
        if "ocr_page_cache" in op:
            category = "page_cache"
        elif "db_compaction" in op or "backup" in op:
            category = "db_backup"
        elif "prune" in op:
            category = "removed"
        else:
            category = "other"
        items.append(
            {
                "trash_id": r.get("trash_id"),
                "operation": op,
                "group": group,
                "category": category,
                "display_name": display_name,
                "paper_key": r.get("paper_key"),
                "trashed_at": r.get("trashed_at"),
                "original_path": orig,
                "bytes": size,
            }
        )
    return {
        "count": len(items),
        "bytes": sum(i["bytes"] for i in items),
        "groups": dict(by_op),
        "items": items[:500],
        "truncated": len(items) > 500,
    }


def _paper_states(vault: Path, engine: Path) -> dict[str, Any]:
    """Lifecycle census — one state per paper, including ``never_ocr``."""
    from paperforge.memory.db import get_connection, get_memory_db_path

    db = get_memory_db_path(vault)
    if not db.exists():
        return {"total": 0, "states": {}}
    conn = get_connection(db, read_only=True)
    try:
        cols = {r[1] for r in conn.execute("PRAGMA table_info(papers)")}
        has_pdf_col = "has_pdf" in cols
        has_path_col = "pdf_path" in cols
        if has_pdf_col and has_path_col:
            rows = conn.execute("SELECT zotero_key, ocr_status, lifecycle, has_pdf, pdf_path FROM papers")
            papers = {
                str(k): (str(o or ""), str(life or ""), int(hp or 0), str(pp or ""))
                for k, o, life, hp, pp in rows
            }
        elif has_pdf_col:
            rows = conn.execute("SELECT zotero_key, ocr_status, lifecycle, has_pdf FROM papers")
            papers = {str(k): (str(o or ""), str(life or ""), int(hp or 0), "") for k, o, life, hp in rows}
        else:
            rows = conn.execute("SELECT zotero_key, ocr_status, lifecycle FROM papers")
            papers = {str(k): (str(o or ""), str(life or ""), 1, "") for k, o, life in rows}
        units = {str(k): n for k, n in conn.execute("SELECT paper_id, COUNT(*) FROM body_units GROUP BY paper_id")}
    finally:
        conn.close()
    ocr_root = engine / "ocr"
    states: dict[str, list[str]] = defaultdict(list)
    for key in sorted(papers):
        _db_ocr, db_life, has_pdf, pdf_path = papers[key]
        meta_status = None
        try:
            meta = json.loads((ocr_root / key / "meta.json").read_text(encoding="utf-8"))
            meta_status = str(meta.get("ocr_status", "") or "").strip().lower() if isinstance(meta, dict) else None
        except (OSError, ValueError, UnicodeDecodeError):
            meta_status = None
        if meta_status in _TERMINAL:
            state = "searchable" if units.get(key, 0) > 0 else "ocr_done_no_text_units"
        elif meta_status is not None:
            state = "ocr_incomplete"
        elif has_pdf == 0 or db_life == "no_pdf":
            state = "pdf_missing"
        else:
            # Verify PDF actually exists on disk only for un-OCR'd papers (cheap: ~0.1s).
            pdf_ok = True
            if pdf_path:
                try:
                    from paperforge.pdf_resolver import resolve_source_pdf

                    pdf_ok = resolve_source_pdf(vault, pdf_path) is not None
                except Exception:  # noqa: BLE001
                    pdf_ok = True
            state = "never_ocr" if pdf_ok else "pdf_missing"
        states[state].append(key)
    return {
        "total": len(papers),
        "states": {
            s: {"count": len(ks), "keys": ks[:_MAX_KEYS_PER_STATE], "truncated": len(ks) > _MAX_KEYS_PER_STATE}
            for s, ks in states.items()
        },
    }


def build_report(vault: Path) -> dict[str, Any]:
    vault = Path(vault)
    engine = _engine(vault)
    t0 = time.time()
    acc = _walk_components(engine)
    total = sum(v["bytes"] for v in acc.values()) or 1
    components = []
    for cid, (label, kind) in COMPONENTS.items():
        row = acc.get(cid, {"bytes": 0, "files": 0})
        components.append(
            {
                "id": cid,
                "label": label,
                "kind": kind,
                "bytes": row["bytes"],
                "files": row["files"],
                "pct": round(100.0 * row["bytes"] / total, 2),
            }
        )
    from paperforge.memory.db import get_memory_db_path
    from paperforge.services.storage_backups import build_backups_cleanup_summary

    report = {
        "schema_version": SCHEMA_VERSION,
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "engine": str(engine),
        "total_bytes": sum(v["bytes"] for v in acc.values()),
        "components": components,
        "page_cache": _page_cache(engine),
        "trash": _trash_summary(vault),
        "backups_cleanup": build_backups_cleanup_summary(vault),
        "database": _db_stats(get_memory_db_path(vault)),
        "papers": _paper_states(vault, engine),
    }
    try:
        from paperforge.core.io import write_json_atomic

        path = engine / REPORT_REL
        path.parent.mkdir(parents=True, exist_ok=True)
        write_json_atomic(path, report)
    except Exception:  # noqa: BLE001 — caching the report is optional
        pass
    report["scan_seconds"] = round(time.time() - t0, 1)
    return report


def invalidate_cached_report(vault: Path) -> None:
    """Remove cached storage-report.json so subsequent reads re-scan disk."""
    try:
        (_engine(Path(vault)) / REPORT_REL).unlink(missing_ok=True)
    except OSError:
        pass


def read_cached_report(vault: Path) -> dict[str, Any] | None:
    vault = Path(vault)
    try:
        data = json.loads((_engine(vault) / REPORT_REL).read_text(encoding="utf-8"))
    except (OSError, ValueError, UnicodeDecodeError):
        return None
    if not (isinstance(data, dict) and data.get("schema_version") == SCHEMA_VERSION):
        return None
    # Cross-check cached trash count against live trash directory so a stale
    # report (e.g. after manual cleanup or vault copy) never shows phantom items.
    cached_trash = data.get("trash")
    if isinstance(cached_trash, dict):
        try:
            from paperforge.worker.trash import list_trash

            cached_cnt = int(cached_trash.get("count") or 0)
            live_cnt = len(list_trash(vault))
            if cached_cnt != live_cnt:
                return None
        except Exception:  # noqa: BLE001
            pass
    return data
