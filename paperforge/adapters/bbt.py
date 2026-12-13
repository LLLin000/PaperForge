from __future__ import annotations

import logging
import re
from pathlib import Path

from paperforge.adapters.collections import build_collection_lookup
from paperforge.core.date_utils import extract_year
from paperforge.core.io import read_json

logger = logging.getLogger(__name__)


def normalize_attachment_path(path: str, zotero_dir: Path | None = None) -> tuple[str, str, str]:
    """Normalize a BBT attachment path to a consistent storage: format.

    Handles three real-world BBT export formats:
    1. Absolute Windows paths: D:\\...\\Zotero\\storage\\8CHARKEY\\filename.pdf
       -> storage:8CHARKEY/filename.pdf
    2. storage: prefix: storage:KEY/filename.pdf -> pass through
    3. Bare relative: KEY/filename.pdf -> storage:KEY/filename.pdf

    Args:
        path: Raw path from BBT JSON attachment.
        zotero_dir: Optional absolute path to Zotero data directory for
            validating absolute paths.

    Returns:
        Tuple of (normalized_path, bbt_path_raw, zotero_storage_key).
        normalized_path uses forward slashes and storage: prefix for
        Zotero storage paths. bbt_path_raw preserves the original input
        for debugging. zotero_storage_key is the 8-character Zotero key.
    """
    raw = str(path or "").strip()
    if not raw:
        return ("", "", "")

    bbt_path_raw = raw

    # Format 2: Already has storage: prefix — pass through with slash normalization
    if raw.startswith("storage:"):
        storage_rel = raw[len("storage:") :].lstrip("/").lstrip("\\")
        storage_rel = storage_rel.replace("\\", "/")
        parts = storage_rel.split("/")
        zotero_storage_key = parts[0] if parts else ""
        return (f"storage:{storage_rel}", bbt_path_raw, zotero_storage_key)

    # Format 2b: Linked-attachment base-dir prefix (Zotero attachments:) or explicit absolute:
    if raw.startswith("attachments:"):
        att_rel = raw[len("attachments:") :].replace("\\", "/").lstrip("/")
        return (f"attachments:{att_rel}", bbt_path_raw, "")
    if raw.startswith("absolute:"):
        return (raw, bbt_path_raw, "")

    # Format 1: Absolute Windows path pointing to Zotero storage
    candidate = Path(raw)
    _looks_absolute = candidate.is_absolute() or (len(raw) >= 2 and raw[0].isalpha() and raw[1] == ":")
    if _looks_absolute:
        norm_path = raw.replace("\\", "/")
        # Detect Zotero storage pattern: .../storage/8CHARKEY/...
        m_storage = re.search(r"/storage/([A-Za-z0-9]{8})/(.+)$", norm_path, re.IGNORECASE)
        if m_storage:
            zotero_storage_key = m_storage.group(1)
            filename = m_storage.group(2)
            return (f"storage:{zotero_storage_key}/{filename}", bbt_path_raw, zotero_storage_key)
        # Absolute path but not in Zotero storage — mark as absolute
        return (f"absolute:{raw}", bbt_path_raw, "")

    # Format 3: Bare relative path — prepend storage: prefix
    norm = raw.replace("\\", "/")
    parts = norm.split("/")
    zotero_storage_key = parts[0] if parts else ""
    return (f"storage:{norm}", bbt_path_raw, zotero_storage_key)


def pdf_attachments(attachments: list[dict]) -> list[dict]:
    """Return PDF attachment dicts from a Zotero attachment list."""
    return [a for a in attachments if isinstance(a, dict) and a.get("contentType") == "application/pdf"]


def stable_attachment_key(att: dict) -> tuple[str, str, str]:
    """Deterministic tie-break identity: same attachments → same pick, any input order."""
    return (
        str(att.get("path", "")),
        str(att.get("zotero_storage_key", "")),
        str(att.get("key") or att.get("itemKey") or ""),
    )


def locked_attachment(pdf_atts: list[dict], locked: str | None) -> dict | None:
    """Attachment matching an explicit lock (locator, storage key, or attachment key)."""
    if not locked:
        return None
    for att in pdf_atts:
        if locked in (
            str(att.get("path", "")),
            str(att.get("zotero_storage_key", "")),
            str(att.get("key") or ""),
            str(att.get("itemKey") or ""),
        ):
            return att
    return None


_pdf_attachments = pdf_attachments
_stable_key = stable_attachment_key
_locked_attachment = locked_attachment


def main_pdf_is_ambiguous(attachments: list[dict], locked: str | None = None) -> bool:
    """True when >1 PDF has no strong signal (unique title=="PDF" or unique largest size)."""
    pdf_attachments = _pdf_attachments(attachments)
    if len(pdf_attachments) < 2 or _locked_attachment(pdf_attachments, locked) is not None:
        return False
    if sum(1 for a in pdf_attachments if a.get("title") == "PDF") == 1:
        return False
    sizes = sorted((a.get("size", 0) or 0) for a in pdf_attachments)
    sizes.sort(reverse=True)
    return not (sizes[0] > 0 and sizes[0] > sizes[1])


def identify_main_pdf(
    attachments: list[dict], locked: str | None = None
) -> tuple[dict | None, list[dict]]:
    """Identify the main PDF and supplementary materials from attachments.

    Uses a hybrid three-priority strategy (Decision D-02):
    0. Explicit lock (``locked`` locator/storage-key/attachment-key), when it
       matches an attachment — see ``worker.ocr_source.locked_main_pdf``.
    1. Primary: attachment.title == "PDF" AND contentType == "application/pdf"
    2. Fallback heuristic: largest file by size (if available), else shortest title
    3. Final fallback: first PDF attachment in the list

    Ties always break on a stable identity key (path, storage key, key), so
    the same attachment set selects the same main PDF regardless of source
    order. When no strong signal exists the pick is still deterministic but
    :func:`main_pdf_is_ambiguous` reports it for the caller to flag.

    Args:
        attachments: List of attachment dicts from load_export_rows().
        locked: Optional explicit main-PDF locator/key from the vault lock.

    Returns:
        Tuple of (main_pdf_attachment, supplementary_attachments).
        main_pdf_attachment may be None if no PDFs found.
        supplementary_attachments is a list of all other PDF attachments.
    """
    pdf_attachments = _pdf_attachments(attachments)

    if not pdf_attachments:
        return (None, [])

    def _split(main: dict) -> tuple[dict, list[dict]]:
        return (main, [a for a in pdf_attachments if a is not main])

    # Priority 0: explicit lock
    locked_att = _locked_attachment(pdf_attachments, locked)
    if locked_att is not None:
        return _split(locked_att)

    # Priority 1: Title exactly equals "PDF" (stable pick when several)
    titled_pdf = [a for a in pdf_attachments if a.get("title") == "PDF"]
    if titled_pdf:
        return _split(min(titled_pdf, key=_stable_key))

    # Priority 2: Largest file by size (if size field is available and differentiated)
    sized = sorted(pdf_attachments, key=lambda a: (-(a.get("size", 0) or 0), *_stable_key(a)))
    if sized and (sized[0].get("size", 0) or 0) > 0 and (
        len(sized) == 1 or (sized[0].get("size", 0) or 0) > (sized[1].get("size", 0) or 0)
    ):
        return _split(sized[0])

    # Priority 2b (sizes equal or unavailable): shortest title, stable tie-break
    main = min(
        pdf_attachments,
        key=lambda a: (len(str(a.get("title", ""))), str(a.get("title", "")), *_stable_key(a)),
    )
    return _split(main)


def extract_authors(item: dict) -> list[str]:
    authors = []
    for creator in item.get("creators", []):
        if creator.get("creatorType") != "author":
            continue
        full_name = " ".join(
            part for part in [creator.get("firstName", ""), creator.get("lastName", "")] if part
        ).strip()
        if full_name:
            authors.append(full_name)
        elif creator.get("name"):
            authors.append(creator["name"])
    return authors


def collection_fields(collection_paths: list[str]) -> dict[str, str | list[str]]:
    paths = [path for path in collection_paths if path]
    primary = paths[0] if paths else ""
    if paths:
        primary = sorted(paths, key=lambda value: (value.count("/"), len(value), value), reverse=True)[0]
    tags = []
    seen = set()
    for path in paths:
        for part in [segment.strip() for segment in path.split("/") if segment.strip()]:
            if part not in seen:
                seen.add(part)
                tags.append(part)
    group = primary
    return {"collections": paths, "collection_tags": tags, "collection_group": [group] if group else []}


def resolve_item_collection_paths(item: dict, collection_lookup: dict) -> list[str]:
    paths = []
    collection_keys = item.get("collections") or []
    if collection_keys:
        for key in collection_keys:
            paths.append(collection_lookup.get("path_by_key", {}).get(key, key))
    item_id = item.get("itemID")
    if item_id is not None:
        paths.extend(collection_lookup.get("paths_by_item_id", {}).get(item_id, []))
    return sorted({path for path in paths if path}, key=lambda value: (-value.count("/"), value))


def extract_citation_key(item: dict) -> str:
    """Extract the Better BibTeX citation key from a BBT JSON item.

    BBT stores the generated citation key as a top-level ``citationKey`` field,
    e.g. ``aaronStimulationGrowthFactor2004``. Falls back to the Extra field.
    """
    ck = item.get("citationKey", "")
    if ck:
        return ck
    extra = item.get("extra", "")
    if not extra:
        return ""
    for line in extra.splitlines():
        stripped = line.strip()
        if stripped.lower().startswith("citation key:"):
            return stripped.split(":", 1)[1].strip()
    return ""


def _check_bbt_export_data(data: object, filename: str) -> str | None:
    """Validate already-parsed BBT JSON content without touching the filesystem."""
    if isinstance(data, dict) and isinstance(data.get("items"), list):
        return None

    if isinstance(data, list):
        if data and isinstance(data[0], dict):
            sample = data[0]
            has_csl_shape = "id" in sample and "type" in sample
            has_bbt_or_pf_shape = any(
                k in sample for k in ("key", "itemKey", "itemType", "zotero_key")
            )
            if has_csl_shape and not has_bbt_or_pf_shape:
                return (
                    f"{filename} is a CSL JSON export, not Better BibTeX JSON. "
                    "In Zotero, install Better BibTeX, export as 'Better BibTeX JSON' "
                    "(check 'Keep updated'), and save into the exports folder."
                )
        return None

    return (
        f"Unsupported export format in {filename}: not a valid Better BibTeX JSON export "
        "(missing top-level 'items' array)."
    )


def detect_bbt_export_problem(path: Path) -> str | None:
    """Return an actionable error message if *path* is not a valid BBT JSON export."""
    try:
        data = read_json(path)
    except Exception as exc:
        return f"Invalid JSON in export file {path.name}: {exc}"

    return _check_bbt_export_data(data, path.name)


def load_export_rows(path: Path, main_pdf_locks: dict[str, str] | None = None) -> list[dict]:
    data = read_json(path)
    problem = _check_bbt_export_data(data, path.name)
    if problem:
        raise ValueError(problem)
    if isinstance(data, list):
        return data
    if isinstance(data, dict) and isinstance(data.get("items"), list):
        collection_lookup = build_collection_lookup(data.get("collections", {}))
        rows = []
        for item in data["items"]:
            if item.get("itemType") in {"attachment", "note", "annotation"}:
                continue
            attachments = []
            for attachment in item.get("attachments", []):
                if not isinstance(attachment, dict):
                    continue
                raw_path = attachment.get("path", "")
                normalized_path, bbt_path_raw, zotero_storage_key = normalize_attachment_path(raw_path)
                # Preserve contentType from BBT if present; fallback to file extension
                content_type = attachment.get("contentType", "")
                if not content_type and str(normalized_path).lower().endswith(".pdf"):
                    content_type = "application/pdf"
                attachments.append(
                    {
                        "path": normalized_path,
                        "contentType": content_type,
                        "title": attachment.get("title", ""),
                        "bbt_path_raw": bbt_path_raw,
                        "zotero_storage_key": zotero_storage_key,
                        "size": attachment.get("size", 0) or 0,
                    }
                )
            _item_key = str(item.get("key") or item.get("itemKey", "") or "").strip()
            _lock = (main_pdf_locks or {}).get(_item_key) or None
            main_pdf, supplementary_pdfs = identify_main_pdf(attachments, locked=_lock)
            selection_conflict = main_pdf_is_ambiguous(attachments, locked=_lock)
            pdf_path = main_pdf["path"] if main_pdf else ""
            bbt_path_raw = main_pdf["bbt_path_raw"] if main_pdf else ""
            zotero_storage_key = main_pdf["zotero_storage_key"] if main_pdf else ""
            path_error = "not_found" if not main_pdf else ""
            supplementary = [a["path"] for a in supplementary_pdfs] if supplementary_pdfs else []
            attachment_count = len(attachments)
            rows.append(
                {
                    "key": item.get("key") or item.get("itemKey", ""),
                    "title": item.get("title", ""),
                    "authors": extract_authors(item),
                    "creators": item.get("creators", []),
                    "abstract": item.get("abstractNote", ""),
                    "journal": item.get("publicationTitle", ""),
                    "issn": item.get("ISSN", "") or item.get("issn", ""),
                    "citation_key": extract_citation_key(item),
                    "extra": item.get("extra", ""),
                    "year": extract_year(item.get("date", "")),
                    "date": item.get("date", ""),
                    "doi": item.get("DOI", ""),
                    "pmid": item.get("PMID", ""),
                    "collections": resolve_item_collection_paths(item, collection_lookup),
                    "attachments": attachments,
                    "pdf_path": pdf_path,
                    "pdf_selection_conflict": selection_conflict,
                    "locked_main_pdf": bool(_lock and main_pdf is not None and _locked_attachment(attachments, _lock) is main_pdf),
                    "supplementary": supplementary,
                    "attachment_count": attachment_count,
                    "bbt_path_raw": bbt_path_raw,
                    "zotero_storage_key": zotero_storage_key,
                    "path_error": path_error,
                }
            )
        return rows
    raise ValueError(f"Unsupported export format: {path}")


# ── Backward-compat aliases (v2.1 → 2.2 migration) ──
_normalize_attachment_path = normalize_attachment_path
_identify_main_pdf = identify_main_pdf
_extract_year = extract_year
