"""Source-identity gate shared by the Rust daemon plan and Python callers.

``source_issue(vault, key)`` answers one question: is the canonical main PDF
for *key* provably still the PDF the existing OCR evidence was made from?
Return ``""`` when nothing contradicts the recorded evidence, else one of:

- ``no_pdf`` — the canonical library entry has no PDF attachment at all.
- ``pdf_missing`` — an attachment/locator is expected but the file is gone.
- ``source_conflict`` — recorded evidence (PDF fingerprint, raw-blocks hash,
  page totals, bundle meta) contradicts the current canonical PDF or itself.
- ``source_unknown`` — an expected source cannot be verified (key absent
  from the canonical index, locator lost, or the file is not a readable PDF).

Rules (fail-closed only on real evidence, never forged from a locator):

- The current PDF is resolved from the canonical library entry
  (``formal-library.json`` ``pdf_path``) or an explicit main-PDF lock.
  OCR's own ``meta.source_pdf`` locator is NEVER used to prove the current
  PDF — a locator is not an identity.
- A missing fingerprint on a legacy paper is not a conflict by itself;
  only recorded page evidence is compared then.
- Explicit main attachment lock: ``ocr_main_pdfs`` in ``paperforge.json``
  (top level, ``{"KEY": "storage:ATTKEY/file.pdf"}``), written through the
  canonical config API (``config.set_main_pdf_lock`` /
  ``paperforge config main-pdf-set``). A lock wins over the heuristic
  selection and suppresses a recorded ``pdf_selection_conflict`` — but the
  cloud uploader sends the canonical entry's ``pdf_path``, never the lock.
  While a lock and the (resolvable) entry locator disagree, the index is
  not yet synced: that is a ``source_conflict``, never a silent pass.
  Re-run sync after locking so the entry locator follows the lock.

Batch use: :func:`source_issues` loads the canonical index and locks once
per call; per-PDF SHA-256 and page counts go through the shared stat cache
(``core.stat_cache`` / ``pdf_resolver``), so incremental calls with only the
changed keys are cheap after the first fill.
"""

from __future__ import annotations

import json
import logging
import re
from collections.abc import Iterable
from pathlib import Path

logger = logging.getLogger(__name__)

NO_PDF = "no_pdf"
PDF_MISSING = "pdf_missing"
SOURCE_CONFLICT = "source_conflict"
SOURCE_UNKNOWN = "source_unknown"

LOCK_FIELD = "ocr_main_pdfs"

_PAGE_RE = re.compile(r'"page"\s*:\s*(\d+)')


# ---------------------------------------------------------------------------
# Main-PDF lock (explicit user designation)
# ---------------------------------------------------------------------------


def read_main_pdf_locks(vault: Path) -> dict[str, str]:
    """Read ``ocr_main_pdfs`` locks via the canonical config API.

    Falls back to a raw read only for configless/invalid vaults (test
    fixtures); supported writes go through
    ``config.set_main_pdf_lock`` / ``config unset_main_pdf_lock``.
    """
    try:
        from paperforge.config import get_main_pdf_locks

        return get_main_pdf_locks(Path(vault))
    except Exception:  # noqa: BLE001 — configless vaults keep the raw fallback
        pass
    path = Path(vault) / "paperforge.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    raw = data.get(LOCK_FIELD) if isinstance(data, dict) else None
    if not isinstance(raw, dict):
        return {}
    return {str(k).strip(): str(v).strip() for k, v in raw.items() if str(k).strip() and str(v).strip()}


def locked_main_pdf(vault: Path, key: str) -> str:
    """Return the locked main-PDF locator for *key*, or ``""`` when unlocked."""
    return read_main_pdf_locks(vault).get(str(key).strip(), "")


# ---------------------------------------------------------------------------
# Context loading (once per batch call)
# ---------------------------------------------------------------------------


class _Ctx:
    __slots__ = ("vault", "ocr_root", "zotero_dir", "entries", "locks")

    def __init__(self, vault: Path, ocr_root: Path, zotero_dir: Path | None,
                 entries: dict[str, dict], locks: dict[str, str]) -> None:
        self.vault = vault
        self.ocr_root = ocr_root
        self.zotero_dir = zotero_dir
        self.entries = entries
        self.locks = locks


def _load_context(vault: Path) -> _Ctx:
    vault = Path(vault).expanduser().resolve()
    index_path: Path
    ocr_root: Path
    zotero_dir: Path | None = None
    try:
        from paperforge.config import paperforge_paths

        paths = paperforge_paths(vault)
        ocr_root = Path(paths["ocr"])
        index_path = Path(paths["index"])
        zotero_dir = paths.get("zotero_dir")
    except Exception:  # noqa: BLE001 — configless vaults fall back to the on-disk layout
        from paperforge.config import fallback_paperforge_dir

        pf = fallback_paperforge_dir(vault)
        ocr_root = pf / "ocr"
        index_path = pf / "indexes" / "formal-library.json"

    entries: dict[str, dict] = {}
    try:
        data = json.loads(index_path.read_text(encoding="utf-8"))
        items = data.get("items", []) if isinstance(data, dict) else data
        if isinstance(items, list):
            for it in items:
                if isinstance(it, dict):
                    k = str(it.get("zotero_key") or it.get("key") or "").strip()
                    if k:
                        entries[k] = it
    except (OSError, ValueError):
        entries = {}
    return _Ctx(vault, ocr_root, zotero_dir, entries, read_main_pdf_locks(vault))


def _read_json_dict(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _as_int(value: object) -> int:
    try:
        n = int(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return 0
    return n if n > 0 else 0


_SAMPLE_BYTES = 128 * 1024


def _sampled_max_page(blocks_path: Path) -> int:
    """Lower-bound max ``page`` from head+tail samples only (never a full scan).

    Blocks are written in page order, so the tail sample carries the highest
    pages; any sampled page beyond the current PDF proves a conflict.
    """
    best = 0
    try:
        size = blocks_path.stat().st_size
        with blocks_path.open("rb") as fh:
            chunks = [fh.read(_SAMPLE_BYTES)]
            if size > _SAMPLE_BYTES:
                fh.seek(max(_SAMPLE_BYTES, size - _SAMPLE_BYTES))
                chunks.append(fh.read(_SAMPLE_BYTES))
    except OSError:
        return 0
    for chunk in chunks:
        for m in _PAGE_RE.finditer(chunk.decode("utf-8", errors="ignore")):
            n = int(m.group(1))
            if n > best:
                best = n
    return best


def _blocks_max_page(blocks_path: Path) -> int:
    """Stat-cached sampled max page (shared stat cache; recomputed only on change)."""
    try:
        from paperforge.core.stat_cache import cached_stat_verdict

        verdict = cached_stat_verdict(
            [blocks_path], "ocr_source.blocks_max_page", lambda: str(_sampled_max_page(blocks_path))
        )
        return int(verdict) if verdict else _sampled_max_page(blocks_path)
    except Exception:  # noqa: BLE001 — cache is an optimization, never a gate
        return _sampled_max_page(blocks_path)


def _check_evidence(ctx: _Ctx, key: str, pdf: Path, pdf_pages: int) -> str:
    """Compare recorded OCR evidence against the current canonical PDF."""
    paper_dir = ctx.ocr_root / key
    meta = _read_json_dict(paper_dir / "meta.json")
    if not meta:
        return ""

    from paperforge.core.stat_cache import cached_sha256_hex
    from paperforge.pdf_resolver import cached_pdf_fingerprint

    raw_version = meta.get("raw_version") if isinstance(meta.get("raw_version"), dict) else {}

    # --- PDF fingerprint (strong identity; absent on legacy papers) ---
    recorded_fps = {
        v
        for v in (
            raw_version.get("pdf_fingerprint"),
            meta.get("submission_pdf_fingerprint"),
            _read_json_dict(paper_dir / "raw" / "raw_meta.json").get("pdf_fingerprint"),
        )
        if isinstance(v, str) and v.startswith("sha256:")
    }
    if len(recorded_fps) > 1:
        return SOURCE_CONFLICT
    if recorded_fps:
        current = cached_pdf_fingerprint(pdf)
        if current == "unknown":
            try:
                current = "sha256:" + cached_sha256_hex(pdf)
            except OSError:
                return SOURCE_UNKNOWN
        if current not in recorded_fps:
            return SOURCE_CONFLICT

    # --- Raw blocks hash (recorded raw must still be the file on disk) ---
    blocks_path = paper_dir / "canonical" / "blocks.raw.jsonl"
    recorded_raw_hash = raw_version.get("raw_blocks_hash")
    if (
        isinstance(recorded_raw_hash, str)
        and recorded_raw_hash.startswith("sha256:")
        and blocks_path.is_file()
    ):
        try:
            current_raw = "sha256:" + cached_sha256_hex(blocks_path)
        except OSError:
            return SOURCE_UNKNOWN
        if current_raw != recorded_raw_hash:
            return SOURCE_CONFLICT

    # --- Page evidence ---
    bundle_meta = _read_json_dict(paper_dir / ".pfocr-bundle" / "raw" / "raw_meta.json")
    bundle_pages = _as_int(bundle_meta.get("page_count"))
    totals = {n for n in (_as_int(meta.get("source_page_count")), bundle_pages) if n}
    if len(totals) > 1:
        return SOURCE_CONFLICT
    if totals and any(t != pdf_pages for t in totals):
        return SOURCE_CONFLICT

    blocks_max = _blocks_max_page(blocks_path) if blocks_path.is_file() else 0
    if bundle_pages and blocks_max > bundle_pages:
        return SOURCE_CONFLICT
    if blocks_max > pdf_pages:
        return SOURCE_CONFLICT

    # Completed papers: recorded output page totals must equal the current
    # PDF's pages. Covers papers whose fingerprint was overwritten by a
    # later partial rebuild (PDF replaced but meta.page_count/health left
    # at the submitted PDF's count) — e.g. PDF 18p vs meta/health 5p.
    status = str(meta.get("ocr_status") or "").strip().lower()
    if status in ("done", "done_degraded"):
        health = _read_json_dict(paper_dir / "health" / "ocr_health.json")
        for recorded in (meta.get("page_count"), health.get("page_count")):
            n = _as_int(recorded)
            if n and n != pdf_pages:
                return SOURCE_CONFLICT
    elif _as_int(meta.get("page_count")) > pdf_pages:
        return SOURCE_CONFLICT
    return ""


def _issue_for(ctx: _Ctx, key: str) -> str:
    entry = ctx.entries.get(key)
    lock = ctx.locks.get(key, "")
    if entry is None and not lock:
        return SOURCE_UNKNOWN

    # Ambiguous multi-PDF selection recorded at sync time; a lock resolves it.
    if entry is not None and not lock and entry.get("pdf_selection_conflict") is True:
        return SOURCE_CONFLICT

    locator = lock or ""
    if not locator and entry is not None:
        locator = str(entry.get("pdf_path") or entry.get("pdf_relpath") or "").strip()
    if not locator:
        if entry is not None and entry.get("has_pdf") is True:
            return SOURCE_UNKNOWN  # attachment expected but its locator was lost
        if entry is not None and "has_pdf" in entry:
            return NO_PDF
        return SOURCE_UNKNOWN

    from paperforge.pdf_resolver import pdf_page_count, resolve_pdf_path

    resolved = resolve_pdf_path(locator, True, ctx.vault, ctx.zotero_dir)
    if not resolved:
        return PDF_MISSING
    pdf = Path(resolved)

    # Lock/entry divergence: the cloud uploader sends the canonical entry's
    # pdf_path, never the lock. While the index still points at a different
    # (resolvable) file than the lock, verifying the lock would bless an
    # upload of the other file — block as conflict until re-synced.
    if lock and entry is not None:
        entry_loc = str(entry.get("pdf_path") or entry.get("pdf_relpath") or "").strip()
        if entry_loc and entry_loc != lock:
            other = resolve_pdf_path(entry_loc, True, ctx.vault, ctx.zotero_dir)
            if other and Path(other).resolve() != pdf.resolve():
                return SOURCE_CONFLICT
    pdf_pages = pdf_page_count(pdf)
    if pdf_pages <= 0:
        return SOURCE_UNKNOWN  # file exists but is not a verifiable PDF
    return _check_evidence(ctx, key, pdf, pdf_pages)


# ---------------------------------------------------------------------------
# Public contract
# ---------------------------------------------------------------------------


def source_issues(vault: Path, keys: Iterable[str]) -> dict[str, str]:
    """Batch ``source_issue``: index/locks loaded once, hashes stat-cached.

    Incremental callers pass only their changed keys; the first fill passes
    every key once (PDF hashes then live in the shared stat cache).
    """
    ctx = _load_context(Path(vault))
    return {k: _issue_for(ctx, k) for k in dict.fromkeys(str(key).strip() for key in keys if str(key).strip())}


def source_issue(vault: Path, key: str) -> str:
    """``""`` when the canonical PDF matches recorded OCR evidence, else an issue code."""
    return source_issues(vault, [key]).get(str(key).strip(), SOURCE_UNKNOWN)
