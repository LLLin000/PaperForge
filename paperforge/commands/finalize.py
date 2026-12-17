"""Mark a validated deep-reading note complete and refresh its index."""

from __future__ import annotations

import argparse
import sys
from pathlib import Path
from typing import cast

from paperforge import __version__
from paperforge.core.errors import ErrorCode
from paperforge.core.result import PFError, PFResult

_SKIP_NOTE_NAMES = {"fulltext.md", "deep-reading.md", "discussion.md"}


def _failure(args: argparse.Namespace, message: str) -> int:
    result = PFResult(
        ok=False,
        command="deep-finalize",
        version=__version__,
        error=PFError(code=ErrorCode.VALIDATION_ERROR, message=message),
    )
    if getattr(args, "json", False):
        print(result.to_json())
    else:
        print(f"[ERROR] {message}", file=sys.stderr)
    return 1


def _read_matching_note(vault: Path, candidate: Path, key: str) -> tuple[Path, str] | None:
    from paperforge.adapters.obsidian_frontmatter import read_frontmatter_dict

    if candidate.name in _SKIP_NOTE_NAMES:
        return None
    try:
        resolved_vault = vault.resolve()
        resolved_candidate = candidate.resolve()
        resolved_candidate.relative_to(resolved_vault)
    except (OSError, ValueError):
        return None
    if not resolved_candidate.is_file():
        return None
    try:
        with resolved_candidate.open(encoding="utf-8", newline="") as handle:
            text = handle.read()
        frontmatter = cast(dict[str, object], read_frontmatter_dict(text))
    except (OSError, UnicodeError, ValueError):
        return None
    if str(frontmatter.get("zotero_key", "")).strip() == key:
        return candidate, text
    return None


def _candidate_paths_from_record(vault: Path, record: dict[str, object], key: str) -> list[Path]:
    candidates: list[Path] = []
    seen: set[str] = set()

    def _add(raw: object) -> None:
        rel = str(raw or "").strip()
        if not rel or rel in seen:
            return
        seen.add(rel)
        path = Path(rel)
        candidates.append(path if path.is_absolute() else vault / path)

    _add(record.get("main_note_path"))
    _add(record.get("note_path"))
    for root_field in ("paper_root", "workspace_dir"):
        root_rel = str(record.get(root_field) or "").strip()
        if not root_rel:
            continue
        root_dir = Path(root_rel) if Path(root_rel).is_absolute() else vault / root_rel
        if root_dir.is_dir():
            _add(root_dir / f"{key}.md")
            try:
                for p in sorted(root_dir.glob(f"{key} - *.md")):
                    _add(p)
            except OSError:
                pass
    return candidates


def _find_note_via_sqlite(vault: Path, key: str) -> tuple[Path, str] | None:
    try:
        from paperforge.memory.db import get_connection, get_memory_db_path

        db_path = get_memory_db_path(vault)
        if not db_path.is_file():
            return None
        conn = get_connection(db_path, read_only=True)
        try:
            row = conn.execute(
                "SELECT main_note_path, note_path, paper_root FROM papers WHERE zotero_key = ? LIMIT 1",
                (key,),
            ).fetchone()
        finally:
            conn.close()
        if row is None:
            return None
        record = {
            "main_note_path": row[0],
            "note_path": row[1],
            "paper_root": row[2],
        }
        for candidate in _candidate_paths_from_record(vault, record, key):
            match = _read_matching_note(vault, candidate, key)
            if match is not None:
                return match
    except Exception:  # noqa: BLE001 — fall through to JSON index / rglob
        return None
    return None


def _find_note_via_formal_library(vault: Path, key: str) -> tuple[Path, str] | None:
    try:
        from paperforge.worker.asset_index import read_index

        raw = read_index(vault, readonly=True)
        items = (
            raw.get("items", [])
            if isinstance(raw, dict)
            else (raw if isinstance(raw, list) else [])
        )
        for item in items:
            if not isinstance(item, dict):
                continue
            if str(item.get("zotero_key", "")).strip() != key:
                continue
            for candidate in _candidate_paths_from_record(vault, item, key):
                match = _read_matching_note(vault, candidate, key)
                if match is not None:
                    return match
            break
    except Exception:  # noqa: BLE001 — fall through to rglob fallback
        return None
    return None


def _find_note(vault: Path, key: str) -> tuple[Path, str] | None:
    """Resolve a paper's formal note in O(1) via SQLite or formal-library.json,
    falling back to an rglob scan only when indexes are absent or stale."""
    fast = _find_note_via_sqlite(vault, key)
    if fast is not None:
        return fast

    fast = _find_note_via_formal_library(vault, key)
    if fast is not None:
        return fast

    from paperforge.core.fs_safe import LITERATURE_SKIP_DIRS, safe_rglob
    from paperforge.worker._utils import pipeline_paths

    literature = pipeline_paths(vault)["literature"]
    if not literature.exists():
        return None
    for note_path in safe_rglob(literature, suffix=".md", skip_dirs=LITERATURE_SKIP_DIRS):
        match = _read_matching_note(vault, note_path, key)
        if match is not None:
            return match
    return None


def run(args: argparse.Namespace) -> int:
    """Validate deep-reading content, mark it done, and refresh the index."""
    vault = getattr(args, "vault_path", None)
    if vault is None:
        from paperforge.config import resolve_vault

        vault = resolve_vault(cli_vault=getattr(args, "vault", None))

    key = str(getattr(args, "zotero_key", "") or "").strip()
    if not key:
        return _failure(args, "zotero_key is required")

    found = _find_note(vault, key)
    if found is None:
        return _failure(args, f"formal note not found for {key}")
    note_path, text = found

    from paperforge.adapters.obsidian_frontmatter import (
        has_deep_reading_content,
        read_frontmatter_dict,
        split_frontmatter_block,
        update_frontmatter_field,
    )

    if split_frontmatter_block(text) is None:
        return _failure(args, f"note has no valid frontmatter block: {note_path}")
    frontmatter = cast(dict[str, object], read_frontmatter_dict(text))
    if str(frontmatter.get("zotero_key", "")).strip() != key:
        return _failure(args, f"note key mismatch: {note_path}")
    if not has_deep_reading_content(text):
        return _failure(args, f"deep-reading content is incomplete: {note_path}")

    updated = update_frontmatter_field(text, "deep_reading_status", "done")
    note_updated = updated != text
    if note_updated:
        try:
            import hashlib as _hashlib
            from paperforge.core.io import write_text_cas

            # Read with newline="" to match `_find_note` (preserving CRLF on Windows).
            if note_path.is_file():
                with note_path.open(encoding="utf-8", newline="") as handle:
                    current_text = handle.read()
                if current_text != text:
                    return _failure(args, f"concurrent edit detected on note: {note_path}")
            expected_sha = _hashlib.sha256(text.encode("utf-8")).hexdigest()
            write_text_cas(note_path, updated, expected_sha256=expected_sha, newline="")
        except OSError as exc:
            return _failure(args, f"could not update note: {exc}")

    try:
        from paperforge.worker.asset_index import refresh_index_entry

        index_refreshed = refresh_index_entry(vault, key)
    except Exception as exc:  # noqa: BLE001 — note is already the authority
        index_refreshed = False
        index_error = str(exc)
    else:
        index_error = ""

    note_rel = str(note_path.resolve().relative_to(vault.resolve())).replace("\\", "/")
    data = {
        "zotero_key": key,
        "note_path": note_rel,
        "content_validated": True,
        "note_updated": note_updated,
        "index_refreshed": index_refreshed,
    }
    if index_error:
        data["index_error"] = index_error
    result = PFResult(
        ok=True,
        command="deep-finalize",
        version=__version__,
        data=data,
    )
    if getattr(args, "json", False):
        print(result.to_json())
    else:
        status = "updated" if note_updated else "already done"
        index = "refreshed" if index_refreshed else "refresh deferred"
        print(f"[OK] deep-finalize {key}: {status}, index {index}")
    return 0
