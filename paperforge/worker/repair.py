from __future__ import annotations

import logging
import re
from pathlib import Path

from paperforge.adapters.obsidian_frontmatter import (
    set_frontmatter_flag,
    split_frontmatter_block,
)
from paperforge.config import resolve_paths
from paperforge.core.fs_safe import LITERATURE_SKIP_DIRS, safe_rglob
from paperforge.core.io import write_text_atomic
from paperforge.worker._utils import (
    read_json,
    write_json,
)
from paperforge.worker.asset_index import refresh_index_entry
from paperforge.worker.ocr import validate_ocr_meta
from paperforge.worker.sync import (
    load_export_rows,
    obsidian_wikilink_for_pdf,
    update_frontmatter_field,
)

logger = logging.getLogger(__name__)


def _resolve_note_domain(record_path: Path, literature_root: Path, text: str) -> str:
    """Resolve the paper's domain for both workspace (``<lit>/<domain>/<KEY> - <slug>/<KEY>.md``)
    and legacy flat (``<lit>/<domain>/<KEY>.md``) layouts."""
    split = split_frontmatter_block(text)
    fm_block = split[0] if split is not None else text
    dom_match = re.search(r'^domain:\s*"?(.+?)"?\s*$', fm_block, re.MULTILINE)
    if dom_match:
        fm_dom = dom_match.group(1).strip()
        if fm_dom:
            return fm_dom
    try:
        rel = record_path.relative_to(literature_root)
        if len(rel.parts) >= 2:
            return rel.parts[0]
    except ValueError:
        pass
    return record_path.parent.name


def _load_index_ocr_status_map(index_path: Path) -> dict[str, str | None]:
    """Parse ``formal-library.json`` ONCE into a ``{zotero_key: ocr_status}`` map (O(N), not O(N^2))."""
    if not index_path.exists():
        return {}
    try:
        index_data = read_json(index_path)
    except Exception as e:
        logger.warning("Failed to load index %s: %s", index_path, e)
        return {}
    if isinstance(index_data, dict):
        items = index_data.get("items", [])
    elif isinstance(index_data, list):
        items = index_data
    else:
        items = []
    out: dict[str, str | None] = {}
    for entry in items:
        if not isinstance(entry, dict):
            continue
        zkey = str(entry.get("zotero_key") or "").strip()
        if not zkey or zkey in out:
            continue
        idx_status = entry.get("ocr_status", "")
        out[zkey] = str(idx_status).strip().lower() if idx_status else None
    return out


def _find_export_for_domain(paths: dict[str, Path], domain: str) -> Path | None:
    """Find the BBT export JSON file for a given domain."""
    for export_path in sorted(paths["exports"].glob("*.json")):
        if export_path.stem == domain:
            return export_path
    return None


def _detect_path_errors(paths: dict[str, Path], verbose: bool = False) -> dict:
    """Scan formal literature notes for path_error fields.

    Returns dict with:
        - total: total count of records with path_error
        - by_type: dict mapping error type -> count
        - records: list of record dicts with keys: path, zotero_key, domain, path_error, bbt_path_raw
    """
    result: dict = {"total": 0, "by_type": {}, "records": []}
    if not paths["literature"].exists():
        return result
    for record_path in safe_rglob(paths["literature"], suffix=".md", skip_dirs=LITERATURE_SKIP_DIRS):
        if record_path.name in ("fulltext.md", "deep-reading.md", "discussion.md"):
            continue
        try:
            text = record_path.read_text(encoding="utf-8")
        except Exception as e:
            if verbose:
                logger.error("error reading %s: %s", record_path, e)
            continue
        err_match = re.search(r'^path_error:\s*"(.*?)"\s*$', text, re.MULTILINE)
        if not err_match:
            continue
        path_error = err_match.group(1).strip()
        if not path_error:
            continue
        key_match = re.search(r'^zotero_key:\s*"?(.+?)"?\s*$', text, re.MULTILINE)
        if not key_match:
            continue
        zotero_key = key_match.group(1).strip()
        domain = _resolve_note_domain(record_path, paths["literature"], text)
        bbt_match = re.search(r'^bbt_path_raw:\s*"(.*?)"\s*$', text, re.MULTILINE)
        bbt_path_raw = bbt_match.group(1) if bbt_match else ""
        result["total"] += 1
        result["by_type"][path_error] = result["by_type"].get(path_error, 0) + 1
        result["records"].append(
            {
                "path": record_path,
                "zotero_key": zotero_key,
                "domain": domain,
                "path_error": path_error,
                "bbt_path_raw": bbt_path_raw,
                "text": text,
            }
        )
    return result


def repair_pdf_paths(
    vault: Path,
    paths: dict[str, Path],
    error_records: list[dict],
    verbose: bool = False,
) -> int:
    """Re-resolve PDF paths for items with path_error.

    Returns number of paths successfully fixed.
    """
    fixed = 0
    from paperforge.pdf_resolver import resolve_pdf_path

    zotero_dir = paths.get("zotero_dir") if isinstance(paths, dict) else None
    if zotero_dir is None:
        zotero_dir = resolve_paths(vault)["zotero_dir"]

    # Cache export rows by domain to avoid reloading
    domain_exports: dict[str, list[dict]] = {}

    for record in error_records:
        record_path = record["path"]
        zotero_key = record["zotero_key"]
        domain = record["domain"]
        path_error = record["path_error"]
        text = record["text"]

        # For not_found errors, try to find the item in BBT export and re-process
        if path_error == "not_found":
            export_rows = domain_exports.get(domain)
            if export_rows is None:
                export_path = _find_export_for_domain(paths, domain)
                if export_path and export_path.exists():
                    try:
                        export_rows = load_export_rows(export_path)
                        domain_exports[domain] = export_rows
                    except Exception as e:
                        if verbose:
                            logger.error("error loading export for %s: %s", domain, e)
                        export_rows = []
                else:
                    export_rows = []
                    domain_exports[domain] = export_rows

            item = next((r for r in export_rows if r["key"] == zotero_key), None)
            if item:
                pdf_path = item.get("pdf_path", "")
                if pdf_path:
                    new_wikilink = obsidian_wikilink_for_pdf(pdf_path, vault, zotero_dir)
                    if new_wikilink:
                        new_text = update_frontmatter_field(text, "pdf_path", new_wikilink)
                        new_text = update_frontmatter_field(new_text, "path_error", "")
                        new_text = update_frontmatter_field(
                            new_text,
                            "bbt_path_raw",
                            item.get("bbt_path_raw", ""),
                        )
                        new_text = update_frontmatter_field(
                            new_text,
                            "zotero_storage_key",
                            item.get("zotero_storage_key", ""),
                        )
                        if new_text != text:
                            write_text_atomic(record_path, new_text)
                            fixed += 1
                            if verbose:
                                logger.info("fixed path for %s: %s", zotero_key, new_wikilink)
                            try:
                                refresh_index_entry(vault, zotero_key)
                            except Exception as e:
                                logger.warning("Failed to refresh index for %s: %s", zotero_key, e)
                        continue

        # For all errors, try resolving the current pdf_path
        pdf_match = re.search(r'^pdf_path:\s*"(.*?)"\s*$', text, re.MULTILINE)
        if pdf_match:
            current_pdf = pdf_match.group(1).strip()
            if current_pdf:
                raw_path = current_pdf.strip("[]")
                resolved = resolve_pdf_path(raw_path, True, vault, zotero_dir)
                if resolved:
                    new_text = update_frontmatter_field(text, "path_error", "")
                    if new_text != text:
                        write_text_atomic(record_path, new_text)
                        fixed += 1
                        if verbose:
                            logger.info("cleared path_error for %s", zotero_key)
                        try:
                            refresh_index_entry(vault, zotero_key)
                        except Exception as e:
                            logger.warning("Failed to refresh index for %s: %s", zotero_key, e)
                else:
                    if verbose:
                        logger.warning("%s path still unresolved", zotero_key)
            else:
                if verbose:
                    logger.warning("%s has empty pdf_path (not_found)", zotero_key)
        else:
            if verbose:
                logger.warning("%s has no pdf_path field", zotero_key)

    return fixed


def _detect_duplicate_formal_notes(paths: dict[str, Path]) -> list[dict]:
    """Detect workspaces containing both canonical ``<KEY>.md`` and legacy ``<KEY> - *.md``."""
    lit_root = paths.get("literature")
    if not lit_root or not lit_root.exists():
        return []
    duplicates: list[dict] = []
    for domain_dir in sorted(lit_root.iterdir()):
        if not domain_dir.is_dir():
            continue
        for ws_dir in sorted(domain_dir.iterdir()):
            if not ws_dir.is_dir() or " - " not in ws_dir.name:
                continue
            key = ws_dir.name.split(" - ", 1)[0].strip()
            if not key:
                continue
            canonical = ws_dir / f"{key}.md"
            if not canonical.is_file():
                continue
            for cand in sorted(ws_dir.glob(f"{key} - *.md")):
                if cand == canonical or not cand.is_file():
                    continue
                duplicates.append({
                    "zotero_key": key,
                    "domain": domain_dir.name,
                    "canonical_note": str(canonical),
                    "duplicate_note": str(cand),
                })
    return duplicates


def run_repair(vault: Path, paths: dict, verbose: bool = False, fix: bool = False, fix_paths: bool = False) -> dict:
    """Scan all domains for three-way state divergence and optionally repair.

    Compares three sources of ocr_status:
    1. library_record.md frontmatter ocr_status
    2. formal_note.md frontmatter ocr_status
    3. meta.json ocr_status (post-validate_ocr_meta())

    Returns:
        dict with scanned, divergent, fixed, errors counts
    """
    result = {"scanned": 0, "divergent": [], "fixed": 0, "errors": [], "rebuilt": 0, "duplicate_notes": []}
    index_ocr_by_key = _load_index_ocr_status_map(paths["index"])
    record_paths = [
        p
        for p in safe_rglob(paths["literature"], suffix=".md", skip_dirs=LITERATURE_SKIP_DIRS)
        if p.name not in ("fulltext.md", "deep-reading.md", "discussion.md")
    ]
    for record_path in record_paths:
        try:
            record_text = record_path.read_text(encoding="utf-8")
        except Exception as e:
            result["errors"].append({"file": str(record_path), "error": str(e)})
            continue
        key_match = re.search('^zotero_key:\\s*"?(.+?)"?\\s*$', record_text, re.MULTILINE)
        if not key_match:
            continue
        zotero_key = key_match.group(1).strip()
        domain = _resolve_note_domain(record_path, paths["literature"], record_text)
        result["scanned"] += 1
        note_ocr_match = re.search('^ocr_status:\\s*"?(.+?)"?\\s*$', record_text, re.MULTILINE)
        note_ocr_status = note_ocr_match.group(1).strip() if note_ocr_match else "pending"
        index_ocr_status = index_ocr_by_key.get(zotero_key)
        meta_path = paths["ocr"] / zotero_key / "meta.json"
        meta_ocr_status = None
        meta_validated_status = None
        validated_status = None
        validated_error = ""
        if meta_path.exists():
            try:
                meta = read_json(meta_path)
                validated_status, validated_error = validate_ocr_meta(paths, meta)
                meta_validated_status = validated_status
                if validated_error and verbose:
                    logger.warning("%s meta validation error: %s", zotero_key, validated_error)
                raw_status = str(meta.get("ocr_status", "") or "").strip().lower()
                meta_ocr_status = raw_status if raw_status else None
                if meta_validated_status == "done_incomplete":
                    meta_ocr_status = "done_incomplete"
            except Exception as e:
                result["errors"].append({"file": str(meta_path), "error": str(e)})
                meta_ocr_status = None
        is_divergent = False
        div_reason = ""
        if meta_validated_status == "done_incomplete":
            is_divergent = True
            div_reason = f"meta validation: done_incomplete ({validated_error})"
        elif note_ocr_status == "done" and meta_ocr_status in ("pending", "processing", None):
            is_divergent = True
            div_reason = f"formal_note done but meta {meta_ocr_status or 'missing'}"
        elif index_ocr_status == "done" and (meta_ocr_status is None or meta_validated_status == "done_incomplete"):
            is_divergent = True
            div_reason = "index done but meta.json missing/invalid"
        elif (
            meta_ocr_status is not None
            and meta_validated_status is not None
            and note_ocr_status != meta_validated_status
            and not (note_ocr_status == "pending" and meta_validated_status == "pending")
        ):
            is_divergent = True
            div_reason = f"formal_note={note_ocr_status} vs meta post-validation={meta_validated_status}"
        if is_divergent:
            item = {
                "zotero_key": zotero_key,
                "domain": domain,
                "formal_note_ocr_status": note_ocr_status,
                "index_ocr_status": index_ocr_status,
                "meta_ocr_status": meta_validated_status or meta_ocr_status,
                "reason": div_reason,
            }
            result["divergent"].append(item)
            if verbose:
                logger.info("divergent: %s | %s", zotero_key, div_reason)
            if fix:
                fixed_formal_note_primary = False
                fixed_index_entry = False
                fixed_meta = False
                new_status = "pending"
                if meta_ocr_status is None or meta_validated_status == "done_incomplete":
                    new_status = "pending"
                    new_record_text = update_frontmatter_field(record_text, "ocr_status", new_status)
                    if new_record_text != record_text:
                        write_text_atomic(record_path, new_record_text)
                        fixed_formal_note_primary = True
                    if meta_validated_status is not None and meta_validated_status != "done":
                        if meta_path.exists():
                            try:
                                meta = read_json(meta_path)
                                meta["ocr_status"] = "pending"
                                write_json(meta_path, meta)
                                fixed_meta = True
                            except Exception as e:
                                logger.warning("Failed to reset meta ocr_status for %s: %s", zotero_key, e)
                    record_do_ocr_match = re.search(r"^do_ocr:\s*(true|false)\s*$", new_record_text, re.MULTILINE)
                    is_do_ocr = bool(record_do_ocr_match and record_do_ocr_match.group(1) == "true")
                    if not is_do_ocr:
                        final_record_text = set_frontmatter_flag(new_record_text, "do_ocr", True)
                        if final_record_text != new_record_text:
                            write_text_atomic(record_path, final_record_text)
                            fixed_formal_note_primary = True
                elif note_ocr_status == "done" and meta_ocr_status in ("pending", "processing"):
                    new_status = "pending"
                    new_record_text = update_frontmatter_field(record_text, "ocr_status", new_status)
                    if new_record_text != record_text:
                        write_text_atomic(record_path, new_record_text)
                        fixed_formal_note_primary = True
                    if meta_path.exists():
                        try:
                            meta = read_json(meta_path)
                            meta["ocr_status"] = "pending"
                            write_json(meta_path, meta)
                            fixed_meta = True
                        except Exception as e:
                            logger.warning("Failed to reset meta ocr_status for %s: %s", zotero_key, e)
                    record_do_ocr_match = re.search(r"^do_ocr:\s*(true|false)\s*$", new_record_text, re.MULTILINE)
                    is_do_ocr = bool(record_do_ocr_match and record_do_ocr_match.group(1) == "true")
                    if not is_do_ocr:
                        final_record_text = set_frontmatter_flag(new_record_text, "do_ocr", True)
                        if final_record_text != new_record_text:
                            write_text_atomic(record_path, final_record_text)
                            fixed_formal_note_primary = True
                else:
                    print(f"[WARNING] No --fix handler for {zotero_key}: {div_reason}")
                fixed_count = sum([fixed_formal_note_primary, fixed_index_entry, fixed_meta])
                result["fixed"] += fixed_count
                if verbose and fixed_count > 0:
                    logger.info("fixed %d files for %s", fixed_count, zotero_key)
                if fixed_count > 0:
                    try:
                        fixed_index_entry = refresh_index_entry(vault, zotero_key)
                    except Exception as e:
                        logger.warning("Failed to refresh index for %s: %s", zotero_key, e)
                    else:
                        if fixed_index_entry:
                            result["fixed"] += 1
                        else:
                            logger.warning("Failed to update index entry for %s via shared refresh", zotero_key)
    # Duplicate formal note detection (PF-P0-02: <KEY>.md + <KEY> - <Title>.md in same workspace)
    dup_notes = _detect_duplicate_formal_notes(paths)
    result["duplicate_notes"] = dup_notes
    if dup_notes:
        for dup in dup_notes:
            result["divergent"].append({
                "zotero_key": dup["zotero_key"],
                "domain": dup["domain"],
                "reason": f"duplicate formal note: {Path(dup['duplicate_note']).name}",
            })
            if fix:
                from paperforge.worker.trash import trash_remove

                try:
                    trash_remove(
                        Path(dup["duplicate_note"]),
                        vault=vault,
                        allowed_root=paths["literature"],
                        operation="duplicate_formal_note",
                        paper_key=dup["zotero_key"],
                    )
                    result["fixed"] += 1
                except Exception as exc:
                    result["errors"].append({"file": dup["duplicate_note"], "error": str(exc)})

    # Path error detection and repair
    path_errors = _detect_path_errors(paths, verbose)
    if path_errors["total"] > 0:
        error_summary = ", ".join(f"{count} {err}" for err, count in sorted(path_errors["by_type"].items()))
        print(f"[repair] Found {path_errors['total']} items with path errors: {error_summary}")
        if fix_paths:
            fixed_count = repair_pdf_paths(vault, paths, path_errors["records"], verbose)
            print(f"[repair] Fixed {fixed_count} PDF paths")
        else:
            print("[repair] Tip: run with --fix-paths to attempt auto-resolution")
    elif verbose:
        print("[repair] No path errors found")

    # Phase 25: Full rebuild after repair (D-12)
    # After fixing source artifacts, rebuild the canonical index so all derived
    # state fields (lifecycle, health, maturity, next_step) reflect the repaired state.
    if fix or fix_paths:
        try:
            from paperforge.worker.asset_index import build_index

            rebuilt_count = build_index(vault, verbose)
            print(f"[repair] Rebuilt canonical index: {rebuilt_count} entries")
            result["rebuilt"] = rebuilt_count

            print()
            print(f"[repair] All source artifacts repaired. Canonical index rebuilt with {rebuilt_count} entries.")
            print("[repair] Run `paperforge status` or open the plugin dashboard to verify.")
            if rebuilt_count > 0:
                print("[repair] If the result looks incomplete, run `paperforge sync --rebuild-index`")
                print("[repair] to regenerate from scratch (existing .bak file available for recovery).")
        except Exception as e:
            logger.error("Failed to rebuild index after repair: %s", e)
            print(f"[repair] WARNING: Index rebuild failed: {e}")
            result["rebuilt"] = -1
    else:
        # dry-run mode: no rebuild needed
        pass

    result["path_errors"] = path_errors
    return result
