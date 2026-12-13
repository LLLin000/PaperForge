"""OCR source-conflict inspection and one-click resolution service."""

from __future__ import annotations

import json
import logging
import time
from pathlib import Path
from typing import Any

from paperforge.config import paperforge_paths, set_main_pdf_lock
from paperforge.pdf_resolver import cached_pdf_fingerprint, pdf_page_count, resolve_pdf_path
from paperforge.services.state_signal import bump_state_seq
from paperforge.worker.asset_index import read_index
from paperforge.worker.ocr_source import source_issue, source_issues
from paperforge.worker.trash import move_to_trash_atomic

logger = logging.getLogger(__name__)


def _read_json_dict(path: Path) -> dict[str, Any]:
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _write_json_dict(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def _pdf_pages_fast(pdf_path: Path) -> int:
    try:
        import pypdfium2 as pdfium

        doc = pdfium.PdfDocument(str(pdf_path))
        try:
            return len(doc)
        finally:
            doc.close()
    except Exception:
        return pdf_page_count(pdf_path)


def _display_pdf_name(locator: str) -> str:
    raw = str(locator or "").strip()
    if raw.startswith("[[") and raw.endswith("]]"):
        raw = raw[2:-2].strip()
    return Path(raw).name if raw else ""


def _zotero_pdf_candidates(zotero_dir: Path | None, key: str, vault: Path) -> list[dict[str, Any]]:
    if not zotero_dir:
        return []
    from paperforge.adapters.zotero_sqlite import open_zotero_snapshot_ro

    try:
        with open_zotero_snapshot_ro(Path(zotero_dir)) as (conn, _):
            rows = conn.execute(
                """
                SELECT ai.key, a.path
                FROM items p
                JOIN itemAttachments a ON a.parentItemID = p.itemID
                JOIN items ai ON ai.itemID = a.itemID
                LEFT JOIN deletedItems d ON d.itemID = ai.itemID
                WHERE p.key = ? AND d.itemID IS NULL AND a.contentType = 'application/pdf'
                """,
                (key,),
            ).fetchall()
        out: list[dict[str, Any]] = []
        for ak, ap in rows:
            raw_ap = str(ap or "").strip()
            if not raw_ap:
                continue
            fname = raw_ap[len("storage:") :] if raw_ap.startswith("storage:") else Path(raw_ap).name
            loc = f"storage:{ak}/{fname}"
            res = resolve_pdf_path(loc, True, vault, zotero_dir)
            pages = _pdf_pages_fast(Path(res)) if res else 0
            out.append({"locator": loc, "filename": Path(fname).name, "pages": pages})
        return out
    except Exception:
        return []


def _catalog_conflict_keys(vault: Path) -> tuple[bool, list[str]]:
    """Return ``(has_populated_catalog, sorted_conflict_keys)`` from ``ocr_catalog``."""
    try:
        from paperforge.memory.db import get_memory_db_path
        import sqlite3

        db_path = get_memory_db_path(vault)
        if not db_path.is_file():
            return False, []
        conn = sqlite3.connect(str(db_path))
        try:
            has_row = conn.execute(
                "SELECT 1 FROM ocr_catalog WHERE plan_facts_json != '' LIMIT 1"
            ).fetchone()
            if not has_row:
                return False, []
            rows = conn.execute(
                "SELECT zotero_key, plan_facts_json FROM ocr_catalog WHERE plan_facts_json LIKE ?",
                ("%source_conflict%",),
            ).fetchall()
        finally:
            conn.close()
        out: list[str] = []
        for k, raw in rows:
            try:
                facts = json.loads(raw) if raw else {}
            except (TypeError, ValueError):
                continue
            if isinstance(facts, dict) and facts.get("source_issue") == "source_conflict":
                key_s = str(k or "").strip()
                if key_s:
                    out.append(key_s)
        return True, sorted(set(out))
    except Exception:
        return False, []


def _reconcile_stale_conflicts(vault: Path, ocr_root: Path, stale_keys: list[str]) -> None:
    """Clear stale ``source_conflict`` flags from ``ocr_catalog`` and notify listeners."""
    if not stale_keys:
        return
    pending_keys = [k for k in stale_keys if not (ocr_root / k / "meta.json").exists()]
    if pending_keys:
        try:
            from paperforge.memory.db import WriterLock, get_connection, get_memory_db_path

            db_path = get_memory_db_path(vault)
            if db_path.is_file():
                with WriterLock(vault):
                    conn = get_connection(db_path)
                    try:
                        conn.executemany(
                            "UPDATE papers SET ocr_status = 'pending' WHERE zotero_key = ?",
                            [(k,) for k in pending_keys],
                        )
                        conn.commit()
                    finally:
                        conn.close()
        except Exception as exc:
            logger.warning("Failed to mark stale conflict keys pending (%s): %s", pending_keys, exc)
    try:
        from paperforge.services.vault_engine import sync_ocr_catalog

        sync_ocr_catalog(vault, keys=stale_keys, clear_upgrade_errors=True)
    except Exception as exc:
        logger.warning("sync_ocr_catalog during conflict reconciliation failed: %s", exc)
    try:
        bump_state_seq(vault, reason="ocr.conflicts_reconcile")
    except Exception:
        pass


def list_ocr_conflicts(vault: Path, keys: list[str] | None = None) -> dict[str, Any]:
    """Return structured diagnostics for all papers with ``source_conflict``."""
    vault = Path(vault)
    paths = paperforge_paths(vault)
    zotero_dir = paths.get("zotero_dir")
    ocr_root = paths["ocr"]
    env = read_index(vault)
    items = env.get("items", []) if isinstance(env, dict) else (env or [])
    by_key = {str(e.get("zotero_key") or "").strip(): e for e in items if e.get("zotero_key")}

    has_catalog, cached_conflict_keys = _catalog_conflict_keys(vault)
    cached_set = set(cached_conflict_keys)
    if keys:
        target_keys = [k for k in keys if k in by_key]
    elif has_catalog:
        target_keys = sorted(
            {k for k in cached_conflict_keys if k in by_key}
            | {k for k, e in by_key.items() if e.get("pdf_selection_conflict") is True}
        )
    else:
        target_keys = sorted(by_key.keys())

    issues = source_issues(vault, target_keys) if target_keys else {}
    stale_keys = [k for k in target_keys if k in cached_set and issues.get(k) != "source_conflict"]
    if stale_keys:
        _reconcile_stale_conflicts(vault, ocr_root, stale_keys)

    conflicts: list[dict[str, Any]] = []
    for k in target_keys:
        if issues.get(k) != "source_conflict":
            continue
        entry = by_key[k]
        cur_loc = str(entry.get("pdf_path") or "").strip()
        cur_resolved = resolve_pdf_path(cur_loc, True, vault, zotero_dir) if cur_loc else ""
        cur_pages = _pdf_pages_fast(Path(cur_resolved)) if cur_resolved else 0
        cur_name = Path(cur_resolved).name if cur_resolved else _display_pdf_name(cur_loc)

        meta = _read_json_dict(ocr_root / k / "meta.json")
        rec_loc = str(meta.get("source_pdf") or "")
        rec_name = _display_pdf_name(rec_loc)
        rec_pages = int(meta.get("page_count") or meta.get("source_page_count") or 0)

        if entry.get("pdf_selection_conflict") is True:
            kind = "pdf_selection_conflict"
            rec_action = "lock_pdf"
            cands = _zotero_pdf_candidates(zotero_dir, k, vault)
        elif (
            cur_name
            and rec_name
            and Path(cur_name).stem.lower() == Path(rec_name).stem.lower()
            and cur_pages > 0
            and rec_pages > 0
            and cur_pages == rec_pages
        ):
            kind = "fingerprint_drift"
            rec_action = "accept_existing"
            cands = []
        else:
            kind = "content_mismatch"
            rec_action = "re_ocr"
            cands = []

        conflicts.append(
            {
                "zotero_key": k,
                "title": str(entry.get("title") or k),
                "conflict_kind": kind,
                "current_pdf_name": cur_name,
                "current_pdf_path": cur_resolved or cur_loc,
                "current_pages": cur_pages,
                "recorded_pdf_name": rec_name,
                "recorded_pages": rec_pages,
                "note_path": str(entry.get("main_note_path") or entry.get("note_path") or ""),
                "recommended_action": rec_action,
                "candidates": cands,
            }
        )

    return {"total": len(conflicts), "conflicts": conflicts, "stale_reconciled": stale_keys}


def _refresh_catalog_and_signal(vault: Path, key: str | None = None, *, mark_pending: bool = False) -> None:
    if mark_pending and key:
        try:
            from paperforge.memory.db import WriterLock, get_connection, get_memory_db_path

            db_path = get_memory_db_path(vault)
            if db_path.is_file():
                with WriterLock(vault):
                    conn = get_connection(db_path)
                    try:
                        conn.execute(
                            "UPDATE papers SET ocr_status = 'pending' WHERE zotero_key = ?",
                            (key,),
                        )
                        conn.commit()
                    finally:
                        conn.close()
        except Exception as exc:
            logger.warning("Failed to mark papers.ocr_status=pending for %s: %s", key, exc)
    try:
        from paperforge.services.vault_engine import sync_ocr_catalog

        sync_ocr_catalog(vault, keys=[key] if key else None, clear_upgrade_errors=True)
    except Exception as exc:
        logger.warning("sync_ocr_catalog after conflict resolution failed: %s", exc)
    try:
        bump_state_seq(vault, reason="ocr.resolve_conflict")
    except Exception:
        pass


def resolve_ocr_conflict(
    vault: Path,
    key: str,
    action: str,
    locator: str = "",
) -> dict[str, Any]:
    """Resolve an OCR source conflict via ``accept_existing``, ``lock_pdf``, or ``re_ocr``."""
    vault = Path(vault)
    key = str(key or "").strip()
    action = str(action or "").strip().lower()
    if not key:
        raise ValueError("Missing paper key")
    if action not in ("accept_existing", "lock_pdf", "re_ocr"):
        raise ValueError(f"Unsupported conflict resolution action: {action}")

    paths = paperforge_paths(vault)
    zotero_dir = paths.get("zotero_dir")
    paper_ocr_dir = paths["ocr"] / key

    if action == "lock_pdf":
        if not locator:
            raise ValueError("lock_pdf requires --locator")
        set_main_pdf_lock(vault, key, locator)
        env = read_index(vault)
        if isinstance(env, dict) and isinstance(env.get("items"), list):
            for entry in env["items"]:
                if str(entry.get("zotero_key") or "").strip() == key:
                    entry["pdf_path"] = locator
                    entry["pdf_selection_conflict"] = False
                    break
            _write_json_dict(paths["paperforge"] / "indexes" / "formal-library.json", env)
        _refresh_catalog_and_signal(vault, key=key)
        remaining = source_issue(vault, key)
        return {"zotero_key": key, "action": action, "resolved": remaining == "", "source_issue": remaining}

    if action == "accept_existing":
        env = read_index(vault)
        items = env.get("items", []) if isinstance(env, dict) else (env or [])
        entry = next((e for e in items if str(e.get("zotero_key") or "").strip() == key), None)
        cur_loc = str((entry or {}).get("pdf_path") or "").strip()
        cur_resolved = resolve_pdf_path(cur_loc, True, vault, zotero_dir) if cur_loc else ""
        if not cur_resolved:
            raise FileNotFoundError(f"Cannot resolve current PDF for {key}")
        pdf_path = Path(cur_resolved)
        cur_pages = _pdf_pages_fast(pdf_path)
        cur_fp = cached_pdf_fingerprint(pdf_path)
        now_ts = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())

        meta_path = paper_ocr_dir / "meta.json"
        meta = _read_json_dict(meta_path)
        if meta:
            meta["source_pdf"] = cur_loc
            meta["source_page_count"] = cur_pages
            meta["page_count"] = cur_pages
            meta["submission_pdf_fingerprint"] = cur_fp
            rv = meta.get("raw_version")
            if not isinstance(rv, dict):
                rv = {}
                meta["raw_version"] = rv
            rv["pdf_fingerprint"] = cur_fp
            meta["conflict_accepted_at"] = now_ts
            meta["conflict_accepted_by"] = "user"
            _write_json_dict(meta_path, meta)

        for rel in (
            paper_ocr_dir / "raw" / "raw_meta.json",
            paper_ocr_dir / ".pfocr-bundle" / "raw" / "raw_meta.json",
        ):
            rm = _read_json_dict(rel)
            if rm:
                rm["pdf_fingerprint"] = cur_fp
                if "page_count" in rm:
                    rm["page_count"] = cur_pages
                _write_json_dict(rel, rm)

        health_path = paper_ocr_dir / "health" / "ocr_health.json"
        health = _read_json_dict(health_path)
        if health:
            health["page_count"] = cur_pages
            _write_json_dict(health_path, health)

        _refresh_catalog_and_signal(vault, key=key)
        remaining = source_issue(vault, key)
        return {"zotero_key": key, "action": action, "resolved": remaining == "", "source_issue": remaining}

    # action == "re_ocr": move stale/conflicting OCR folder safely to .paperforge/trash
    if paper_ocr_dir.exists():
        trash_dir = paths["paperforge"] / "trash" / f"conflict_reocr_{int(time.time())}_{key}"
        trash_dir.parent.mkdir(parents=True, exist_ok=True)
        move_to_trash_atomic(paper_ocr_dir, trash_dir)
    env = read_index(vault)
    if isinstance(env, dict) and isinstance(env.get("items"), list):
        changed = False
        for entry in env["items"]:
            if str(entry.get("zotero_key") or "").strip() == key:
                entry["ocr_status"] = "pending"
                changed = True
                break
        if changed:
            _write_json_dict(paths["paperforge"] / "indexes" / "formal-library.json", env)
    _refresh_catalog_and_signal(vault, key=key, mark_pending=True)
    remaining = source_issue(vault, key)
    return {"zotero_key": key, "action": action, "resolved": remaining != "source_conflict", "source_issue": remaining}
