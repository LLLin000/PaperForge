from __future__ import annotations

import logging
import os
import re
import shutil
import stat
from pathlib import Path

from paperforge.config import paperforge_paths

logger = logging.getLogger(__name__)


def _collect_duplicate_formal_notes(lit_dir: Path) -> list[dict]:
    """Detect workspaces where both canonical ``<KEY>.md`` and legacy ``<KEY> - *.md`` exist."""
    if not lit_dir.exists() or _is_reparse_or_symlink(lit_dir):
        return []
    dups: list[dict] = []
    for domain_dir in sorted(lit_dir.iterdir()):
        if not domain_dir.is_dir() or _is_reparse_or_symlink(domain_dir):
            continue
        try:
            entries = sorted(domain_dir.iterdir())
        except OSError:
            continue
        for sub in entries:
            if not sub.is_dir() or _is_reparse_or_symlink(sub) or _SYNC_CONFLICT_RE.search(sub.name):
                continue
            parts = sub.name.split(" - ", 1)
            if len(parts) < 2:
                continue
            key = parts[0].strip()
            if not key or not _KEY_TOKEN_RE.match(key):
                continue
            canonical = sub / f"{key}.md"
            if not canonical.is_file():
                continue
            for cand in sorted(sub.glob(f"{key} - *.md")):
                if cand != canonical and cand.is_file() and not _is_reparse_or_symlink(cand):
                    dups.append({
                        "key": key,
                        "domain": domain_dir.name,
                        "canonical_note": str(canonical),
                        "duplicate_note": str(cand),
                    })
    return dups


def _collect_orphan_candidates(lit_dir: Path, fresh_keys: set[str]) -> list[dict]:
    if not lit_dir.exists() or _is_reparse_or_symlink(lit_dir):
        return []
    candidates: list[dict] = []
    for domain_dir in sorted(lit_dir.iterdir()):
        if not domain_dir.is_dir() or _is_reparse_or_symlink(domain_dir):
            continue
        try:
            entries = sorted(domain_dir.iterdir())
        except OSError as exc:
            logger.warning("prune: cannot scan %s: %s", domain_dir, exc)
            continue
        for sub in entries:
            if not sub.is_dir() or _is_reparse_or_symlink(sub) or _SYNC_CONFLICT_RE.search(sub.name):
                continue
            parts = sub.name.split(" - ", 1)
            if len(parts) < 2:
                continue
            key = parts[0].strip()
            if not key or not _KEY_TOKEN_RE.match(key) or not _has_workspace_provenance(sub, key):
                continue
            if key in fresh_keys:
                continue
            candidates.append({"key": key, "domain": domain_dir.name, "workspace_dir": sub, "ocr_dir": None})
    return candidates


def _resolve_ocr_dir(vault: Path, key: str) -> Path:
    from paperforge.config import fallback_paperforge_dir

    cfg = paperforge_paths(vault)
    ocr_root = cfg.get("ocr", fallback_paperforge_dir(vault) / "ocr")
    return ocr_root / key


def _enrich_orphan_preview(vault: Path, candidates: list[dict]) -> list[dict]:
    from paperforge.adapters.obsidian_frontmatter import read_frontmatter_dict

    enriched = []
    for c in candidates:
        key = c["key"]
        ws = c.get("workspace_dir")
        has_ws = bool(ws and str(ws) not in ("", "."))

        title_from_dir = ws.name.split(" - ", 1)[1] if has_ws and " - " in ws.name else key

        fm = {}
        if has_ws:
            note_path = ws / f"{key}.md"
            if note_path.exists():
                try:
                    fm = read_frontmatter_dict(note_path.read_text(encoding="utf-8"))
                except Exception:
                    pass

        title = fm.get("title", title_from_dir) or title_from_dir
        first_author = fm.get("first_author", "") or ""
        coll = fm.get("collection_path", "")
        if isinstance(coll, list):
            coll = " | ".join(coll)

        enriched.append({
            "key": key,
            "citation_key": fm.get("citation_key") or key,
            "title": title,
            "year": str(fm.get("year", "")),
            "authors": first_author,
            "has_pdf": fm.get("has_pdf", False) in (True, "true"),
            "collection_path": coll,
            "domain": c["domain"],
            "workspace": str(ws) if has_ws else "",
            "ocr_dir": str(c["ocr_dir"]) if c["ocr_dir"] and c["ocr_dir"].exists() else None,
        })

    return enriched


def prune_orphan_papers(
    vault: Path,
    *,
    fresh_index: dict | None = None,
    fresh_keys: set[str] | None = None,
    dry_run: bool = True,
    enrich: bool = True,
    _candidates: list[dict] | None = None,
    source_ok: bool = True,
    allow_empty_keys: bool = False,
) -> dict:
    """Orphan cleanup.  **Zotero is the authority** (2026-08-14): pass
    ``fresh_keys`` = the Zotero key set (from the live export at sync time)
    so an orphan is a workspace paper whose key is ABSENT from Zotero.
    ``fresh_index`` is a legacy fallback (index snapshot) for callers that
    only have the index; it risks false orphans when Zotero gained papers
    that were not synced yet."""
    cfg = paperforge_paths(vault)
    lit_dir = cfg.get("literature")
    if not lit_dir:
        return {"preview": [], "deleted": [], "counts": {}}
    if _candidates is None and (
        not source_ok or (fresh_keys is not None and not fresh_keys and not allow_empty_keys)
    ):
        logger.warning(
            "prune: refusing orphan scan with incomplete/empty Zotero key set (source_ok=%s)", source_ok)
        return {
            "preview": [], "deleted": [], "counts": {"workspace": 0, "ocr": 0, "vectors": 0, "failed": 0},
            "blocked_reason": "empty_or_incomplete_zotero_keys",
        }
    if fresh_keys is None:
        fresh_keys = {
            item["zotero_key"]
            for item in (fresh_index or {}).get("items", [])
            if item.get("zotero_key")
        }
    candidates = _candidates if _candidates is not None else _collect_orphan_candidates(lit_dir, fresh_keys)
    duplicate_notes = _collect_duplicate_formal_notes(lit_dir) if _candidates is None else []
    if not candidates and not duplicate_notes:
        return {"preview": [], "deleted": [], "counts": {}, "duplicate_notes": []}
    if not candidates and duplicate_notes:
        if dry_run:
            return {"preview": [], "deleted": [], "counts": {"duplicate_notes": len(duplicate_notes)}, "duplicate_notes": duplicate_notes}
        from paperforge.worker.trash import trash_remove

        removed_dups: list[str] = []
        for dup in duplicate_notes:
            try:
                trash_remove(
                    Path(dup["duplicate_note"]),
                    vault=vault,
                    allowed_root=lit_dir.resolve(),
                    operation="duplicate_formal_note",
                    paper_key=dup["key"],
                )
                removed_dups.append(dup["duplicate_note"])
            except Exception as exc:
                logger.warning("prune: failed to trash duplicate note %s: %s", dup["duplicate_note"], exc)
        return {
            "preview": [],
            "deleted": [],
            "counts": {"duplicate_notes": len(removed_dups)},
            "duplicate_notes": duplicate_notes,
            "removed_duplicate_notes": removed_dups,
        }

    for c in candidates:
        c["ocr_dir"] = _resolve_ocr_dir(vault, c["key"])

    if enrich:
        preview = _enrich_orphan_preview(vault, candidates)
    else:
        preview = [
            {
                "key": c["key"],
                "domain": c["domain"],
                "workspace": str(c["workspace_dir"]),
                "ocr_dir": str(c["ocr_dir"]) if c["ocr_dir"].exists() else None,
            }
            for c in candidates
        ]

    if dry_run:
        return {"preview": preview, "deleted": [], "counts": {}}

    # P0-4: the whole destructive pass (OCR dirs + workspace dirs + vectors)
    # must run under the global writer lock — a shadow build holds it while
    # reading OCR fulltext, and deleting those files mid-build would break
    # the worker or produce an inconsistent snapshot.  Locking only the
    # vector delete (as before) left the file deletions unprotected.
    from paperforge.memory.db import WriterLock

    with WriterLock(vault):
        return _prune_orphan_papers_locked(vault, candidates, preview)


def _prune_orphan_papers_locked(
    vault: Path, candidates: list[dict], preview: list[dict]
) -> dict:
    """Locked body: caller owns the WriterLock.

    Safety (2026-08-14 incident → trash architecture): NO user data is
    ever physically deleted here.  Workspace/OCR directories are MOVED
    into ``.paperforge/trash/<ts>/<id>/`` with a manifest (recoverable via
    ``paperforge trash restore``), behind a fail-closed capability check
    (empty paths, ``.``, vault root, and anything outside the literature/
    OCR roots are refused).  Vectors and DB rows are transactional DB
    deletes (rowid-verified), not filesystem deletes."""
    from paperforge.config import paperforge_paths as _pp
    from paperforge.worker.trash import DangerousPathError, trash_remove

    _paths = _pp(vault)
    _lit_root = (_paths.get("literature") or Path()).resolve()
    _ocr_root = (_paths.get("ocr") or Path()).resolve()

    deleted: list[str] = []
    failed_keys: list[str] = []
    carriers: dict[str, dict[str, str]] = {}
    counts = {"workspace": 0, "ocr": 0, "vectors": 0, "failed": 0}

    for c in candidates:
        key = c["key"]
        status = {
            "workspace": "absent",
            "ocr": "absent",
            "vectors": "absent",
            "database": "absent",
        }
        key_failed = False
        try:
            ocr = c.get("ocr_dir")
            if ocr and ocr.exists():
                try:
                    rec = trash_remove(
                        ocr,
                        vault=vault,
                        allowed_root=_ocr_root,
                        operation="library.prune",
                        paper_key=key,
                    )
                    if rec is not None:
                        counts["ocr"] += 1
                        status["ocr"] = "deleted"
                except DangerousPathError as exc:
                    logger.warning("prune: refuse to trash OCR %s: %s", ocr, exc)
                    counts["failed"] += 1
                    status["ocr"] = "failed"
                    key_failed = True

            ws = c.get("workspace_dir")
            if ws and str(ws) not in ("", ".") and ws.exists():
                try:
                    rec = trash_remove(
                        ws,
                        vault=vault,
                        allowed_root=_lit_root,
                        operation="library.prune",
                        paper_key=key,
                    )
                    if rec is not None:
                        counts["workspace"] += 1
                        status["workspace"] = "deleted"
                except DangerousPathError as exc:
                    logger.warning("prune: refuse to trash workspace %s: %s", ws, exc)
                    counts["failed"] += 1
                    status["workspace"] = "failed"
                    key_failed = True

            try:
                from paperforge.embedding.vectors import _delete_paper_vectors_locked

                n = _delete_paper_vectors_locked(vault, key)
                if n > 0:
                    counts["vectors"] += n
                    status["vectors"] = "deleted"
            except Exception as vec_err:
                logger.warning("prune: failed to delete vectors for %s: %s", key, vec_err)
                counts["failed"] += 1
                status["vectors"] = "failed"
                key_failed = True

            # #135: unified residual cleanup — the full-text index rows,
            # OCR retrieval units, and lineage/alias/event records for the
            # same paper.  Same WriterLock, same transaction family; the
            # papers AFTER-DELETE trigger keeps paper_fts in sync.
            try:
                from paperforge.memory.db import (
                    ensure_vec_extension,
                    get_connection,
                    get_memory_db_path,
                    rebuild_fts_indexes,
                    safe_delete_body_units_fts,
                )

                db_path = get_memory_db_path(vault)
                if db_path.exists():
                    conn = get_connection(db_path)
                    ensure_vec_extension(conn)
                    try:
                        # external-content FTS5: body_units_fts has NO
                        # trigger — sync the delete via safe_delete_body_units_fts
                        # so every indexed column is removed cleanly.
                        fts_ok = safe_delete_body_units_fts(conn, key)
                        conn.execute("DELETE FROM body_units WHERE paper_id = ?", (key,))
                        if not fts_ok:
                            rebuild_fts_indexes(conn, ("body_units_fts",))
                        conn.execute("DELETE FROM object_units WHERE paper_id = ?", (key,))
                        for table in ("lineage", "paper_aliases", "paper_assets", "paper_events"):
                            conn.execute(f"DELETE FROM {table} WHERE paper_id = ?", (key,))
                        # papers AFTER-DELETE trigger clears paper_fts rows.
                        conn.execute("DELETE FROM papers WHERE zotero_key = ?", (key,))
                        conn.commit()
                        status["database"] = "deleted"
                    finally:
                        conn.close()
            except Exception as db_err:
                logger.warning("prune: failed to clean DB records for %s: %s", key, db_err)
                counts["failed"] += 1
                status["database"] = "failed"
                key_failed = True

            deleted.append(key)
            carriers[key] = status
            if key_failed:
                failed_keys.append(key)

        except Exception as exc:
            logger.error("prune: failed to clean up %s: %s", key, exc)
            counts["failed"] += 1
            status["database"] = "failed"
            carriers[key] = status
            failed_keys.append(key)

    return {
        "preview": preview,
        "deleted": deleted,
        "failed_keys": failed_keys,
        "carriers": carriers,
        "counts": counts,
    }


_KEY_TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]+$")
_SYNC_CONFLICT_RE = re.compile(
    r"(?:\.sync-conflict-|conflicted copy|冲突副本|\bconflict\b.*\(\d+\))",
    re.IGNORECASE,
)


def _is_reparse_or_symlink(path: Path) -> bool:
    from paperforge.core.fs_safe import is_symlink_or_junction

    return is_symlink_or_junction(path)


def _has_workspace_provenance(sub: Path, key: str) -> bool:
    """Return False if *sub* looks like a user-sovereign folder rather than a PaperForge workspace."""
    if (sub / "paper-meta.json").is_file() or (sub / "ai").is_dir() or (sub / "fulltext.md").is_file():
        return True
    key_note = sub / f"{key}.md"
    if key_note.is_file():
        return True
    try:
        md_files = [p for p in sub.iterdir() if p.is_file() and p.suffix.lower() == ".md"]
    except OSError:
        return True
    if not md_files:
        return True
    for md in md_files:
        try:
            head = md.read_text(encoding="utf-8", errors="ignore")[:2048]
        except OSError:
            continue
        if head.lstrip("\ufeff").startswith("---") and re.search(
            r'^zotero_key:\s*\S+', head, re.MULTILINE
        ):
            return True
    # Non-empty folder with markdown but no PaperForge markers/zotero_key is
    # user-sovereign; empty orphan dirs keep the earlier True path.
    return False
