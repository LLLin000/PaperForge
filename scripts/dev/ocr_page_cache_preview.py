"""Read-only OCR page-cache preview.

Single-scan inventory of each paper's ``pages/`` cache:

- ``preserved_bytes``: sum of EXISTING recognized (``page_NNN.jpg|png``)
  file sizes on disk.
- ``candidate_bytes``: same sum, but only when a fresh render could
  actually replace those files (terminal status, published result hash,
  no pending marker, matching PDF fingerprint, known dimensions, page in
  range). No rendering or encoding is performed.
- ``unscanned_bytes``: sizes of unsupported/unreadable files in ``pages/``.

Read-only: no vault/repo writes, no provider or network calls. PDF bytes
are the identity (``raw_version.pdf_fingerprint``); a mismatch is reported
conservatively and yields no candidates. A match is reported as
``fingerprint_matched_preview_only``, never as safety against replacement.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import stat
import sys
import time
from pathlib import Path

_THIS_FILE = Path(__file__).resolve()
_REPO_ROOT = _THIS_FILE.parents[2]  # scripts/dev/ -> scripts/ -> repo root
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

try:
    from paperforge.worker.ocr_hash import HASH_FILE, PENDING_MARKER
except Exception:  # noqa: BLE001 — canonical constants, literal fallback
    PENDING_MARKER = "index/result-hash.pending"
    HASH_FILE = "index/result-hash.txt"

SUPPORTED_CACHE_SUFFIXES = (".jpg", ".png")
TERMINAL_STATUS = frozenset({"done", "done_degraded"})

PUBLISH_STALE_SECONDS = 3600
CONTROLLER_LOCK = "controller.lock"
CONTROLLER_STALE_SECONDS = 30

_REPARSE = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)


def _is_link(path: Path) -> bool:
    """True if *path* itself is a symlink/junction (lstat, never follows)."""
    try:
        st = os.lstat(path)
    except OSError:
        return False
    if os.name == "nt":
        return bool(getattr(st, "st_file_attributes", 0) & _REPARSE)
    return stat.S_ISLNK(st.st_mode)


def _under_link(path: Path, stop: Path) -> bool:
    cur = path
    while cur != stop and cur.parent != cur:
        if _is_link(cur):
            return True
        cur = cur.parent
    return False


def _resolve_ocr_root(vault: Path) -> Path | None:
    try:
        from paperforge.config import paperforge_paths

        cand = paperforge_paths(vault).get("ocr")
        if cand is not None and Path(cand).is_dir():
            return Path(cand)
    except Exception:  # noqa: BLE001 — fall back to conventional layouts
        pass
    for rel in ("System/PaperForge/ocr", ".paperforge/ocr", "paperforge/ocr", "ocr"):
        cand = vault / rel
        if cand.is_dir():
            return cand
    return None


def _readable_file(path: Path, paper_dir: Path) -> bool:
    """True when *path* is a regular file with no linked ancestors to trust."""
    if _under_link(path, paper_dir) or _is_link(path):
        return False
    try:
        return path.is_file()
    except OSError:
        return False


def _read_json(path: Path, paper_dir: Path) -> dict | None:
    try:
        if not _readable_file(path, paper_dir):
            return None
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except Exception:  # noqa: BLE001 — unreadable/corrupt reads as absent
        return None


def _scan_pages(paper_dir: Path) -> dict[int, dict]:
    """One iterdir over ``pages/``: recognized sizes + unsupported bytes.

    Never descends into a linked ``pages`` dir. Returns
    ``{page: {"recognized": [(name, size)], "unrecognized": [(name, size)]}}``.
    """
    found: dict[int, dict] = {}
    pages_dir = paper_dir / "pages"
    if _under_link(pages_dir, paper_dir) or _is_link(pages_dir):
        return found
    try:
        entries = sorted(pages_dir.iterdir())
    except OSError:
        return found
    for entry in entries:
        if _is_link(entry):
            continue
        try:
            if not entry.is_file():
                continue
        except OSError:
            continue
        stem, suffix = entry.stem, entry.suffix.lower()
        if not (stem.startswith("page_") and stem[5:].isdigit()):
            continue
        try:
            size = entry.stat().st_size
        except OSError:
            continue
        bucket = found.setdefault(int(stem[5:]), {"recognized": [], "unrecognized": []})
        if suffix in SUPPORTED_CACHE_SUFFIXES:
            bucket["recognized"].append((entry.name, size))
        else:
            bucket["unrecognized"].append((entry.name, size))
    return found


def _page_dimensions(paper_dir: Path) -> dict[int, tuple[int, int]]:
    """First-seen (width, height) per page from raw then structured blocks."""
    dims: dict[int, tuple[int, int]] = {}
    for rel in ("canonical/blocks.raw.jsonl", "structure/blocks.structured.jsonl"):
        path = paper_dir / rel
        if not _readable_file(path, paper_dir):
            continue
        try:
            with open(path, encoding="utf-8", errors="strict") as fh:
                for line in fh:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        block = json.loads(line)
                    except ValueError:
                        continue
                    if not isinstance(block, dict):
                        continue
                    try:
                        page = int(block.get("page", 0) or 0)
                        w = int(block.get("page_width", 0) or 0)
                        h = int(block.get("page_height", 0) or 0)
                    except (TypeError, ValueError):
                        continue
                    if page > 0 and w > 0 and h > 0 and page not in dims:
                        dims[page] = (w, h)
        except OSError:
            continue
    return dims


def _paper_pdf_locator(meta: dict, paper_dir: Path) -> str | None:
    for key in ("source_pdf", "pdf_path", "locator", "pdf_locator"):
        val = meta.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    for rel in ("raw/source_metadata.json", "raw/raw_meta.json"):
        data = _read_json(paper_dir / rel, paper_dir)
        if isinstance(data, dict):
            for key in ("source_pdf", "pdf_path", "locator"):
                val = data.get(key)
                if isinstance(val, str) and val.strip():
                    return val.strip()
    return None


def _resolve_pdf(vault: Path, locator: str | None) -> Path | None:
    if not locator:
        return None
    try:
        from paperforge.pdf_resolver import resolve_source_pdf

        found = resolve_source_pdf(vault, locator)
        return Path(found) if found is not None else None
    except Exception:  # noqa: BLE001 — unresolvable reads as absent
        return None


def _sha256_fp(path: Path) -> str:
    """Streamed ``sha256:<hex>`` of a file; ``unknown`` on any read failure."""
    try:
        h = hashlib.sha256()
        with open(path, "rb") as fh:
            for chunk in iter(lambda: fh.read(1024 * 1024), b""):
                h.update(chunk)
        return "sha256:" + h.hexdigest()
    except OSError:
        return "unknown"


def _publish_guard(paper_dir: Path) -> str | None:
    """Pending-marker / published-hash guard, or None when publishable."""
    marker = paper_dir / PENDING_MARKER
    if _readable_file(marker, paper_dir):
        try:
            age = time.time() - marker.stat().st_mtime
        except OSError:
            age = 0.0
        if age < PUBLISH_STALE_SECONDS:
            return "publish_pending_recent"
        return "publish_pending_stale"
    target = paper_dir / HASH_FILE
    if not _readable_file(target, paper_dir):
        return "unpublished"
    try:
        if target.stat().st_size <= 0:
            return "unpublished"
    except OSError:
        return "unpublished"
    return None


def _controller_active(paper_dir: Path) -> bool:
    lock = paper_dir.parent / CONTROLLER_LOCK
    if _is_link(lock):
        return False
    try:
        if not lock.is_file():
            return False
        return (time.time() - lock.stat().st_mtime) < CONTROLLER_STALE_SECONDS
    except OSError:
        return False

#: Safety cap on claimed render output: pages whose OCR dimensions exceed
#: this pixel count are never rendered or counted as candidates.
_MAX_RENDER_PIXELS = 100_000_000


def _prove_renderable(doc: object, page: int, width: int, height: int) -> bool:
    """Prove one page renders via a fresh in-memory PageRenderContext.

    Exact production path (PageRenderContext.get_page_image), no disk writes
    and no re-encoding: the PIL image is closed and the context discarded so
    pixels are released every page.
    """
    try:
        from paperforge.worker.ocr_objects import PageRenderContext
    except Exception:  # noqa: BLE001 — no render backend, nothing proven
        return False
    try:
        ctx = PageRenderContext(doc)
        img = ctx.get_page_image(page, width, height)
        if img is None or getattr(img, "width", 0) <= 0 or getattr(img, "height", 0) <= 0:
            return False
        img.load()  # force pixel decode while still in memory
        ok = img.width > 0 and img.height > 0
        img.close()  # release pixels every page
        return ok
    except Exception:  # noqa: BLE001 — any render failure proves nothing
        return False


def preview_paper(vault: Path, paper_dir: Path) -> dict:
    """Preview one paper. Guards never drop per-page preserved/unknown bytes."""
    key = paper_dir.name
    if _is_link(paper_dir) or _under_link(paper_dir, vault):
        return {"key": key, "status": "skipped", "reason": "skipped_symlink",
                "pages": [], "scanned_bytes": 0, "unscanned_bytes": 0,
                "candidate_bytes": 0}

    entries = _scan_pages(paper_dir)  # single scan, before any guard
    dims = _page_dimensions(paper_dir)

    reason: str | None = None
    pdf: Path | None = None
    stored_fp = ""
    meta = _read_json(paper_dir / "meta.json", paper_dir)
    if not isinstance(meta, dict):
        reason = "meta_unreadable"
    else:
        status = str(meta.get("ocr_status", "") or "").strip().lower()
        if status not in TERMINAL_STATUS:
            reason = f"status_not_terminal:{status or 'empty'}"
        elif _controller_active(paper_dir):
            reason = "controller_active"
        elif meta.get("ocr_redo") is True:
            reason = "redo_requested"
        elif (reason := _publish_guard(paper_dir)) is None:
            locator = _paper_pdf_locator(meta, paper_dir)
            pdf = _resolve_pdf(vault, locator)
            if locator is None:
                reason = "pdf_locator_missing"
            elif pdf is None:
                reason = "pdf_missing_or_unreadable"
            else:
                raw_ver = meta.get("raw_version")
                stored_fp = str(raw_ver.get("pdf_fingerprint", "") or "").strip() \
                    if isinstance(raw_ver, dict) else ""
                current_fp = _sha256_fp(pdf)
                if not stored_fp or current_fp == "unknown":
                    reason = "fingerprint_unknown"
                elif current_fp != stored_fp:
                    reason = "pdf_fingerprint_mismatch"

    doc = None
    page_count: int | None = None
    if reason is None and pdf is not None:
        try:
            import pymupdf

            doc = pymupdf.open(str(pdf))
            page_count = len(doc)
        except Exception:  # noqa: BLE001 — range/render proof skipped
            doc = None
            page_count = None

    pages: list[dict] = []
    scanned = unscanned = candidate_total = 0
    try:
        for page in sorted(entries):
            rec = entries[page]
            preserved = sum(size for _, size in rec["recognized"]) or None
            if preserved is not None:
                scanned += preserved
            unscanned += sum(size for _, size in rec["unrecognized"])
            page_reason = reason
            candidate: int | None = None
            if preserved is None:
                page_reason = "unsupported_cache_name"
            elif page_reason is None:
                width, height = dims.get(page, (0, 0))
                if width <= 0 or height <= 0:
                    page_reason = "missing_dimensions"
                elif page_count is not None and not 1 <= page <= page_count:
                    page_reason = "page_out_of_range"
                elif width * height > _MAX_RENDER_PIXELS:
                    page_reason = "render_cap_exceeded"
                elif doc is None or not _prove_renderable(doc, page, width, height):
                    page_reason = "unrenderable"
                else:
                    candidate = preserved
                    candidate_total += candidate
                    page_reason = "render_proven_preview_only"
            pages.append({
                "page": page,
                "files": [name for name, _ in rec["recognized"]],
                "preserved_bytes": preserved,
                "candidate_bytes": candidate,
                "status": "preserved" if preserved is not None else "unknown",
                "reason": page_reason,
                "unrecognized": [{"name": n, "bytes": s} for n, s in rec["unrecognized"]],
            })
    finally:
        if doc is not None:
            try:
                doc.close()
            except Exception:  # noqa: BLE001 — read-only probe, nothing to roll back
                pass
    return {
        "key": key,
        "status": "ok" if reason is None else ("guarded" if meta is not None else "unknown"),
        "reason": reason or "fingerprint_matched_preview_only",
        "pages": pages,
        "scanned_bytes": scanned,
        "unscanned_bytes": unscanned,
        "candidate_bytes": candidate_total,
    }


def preview_vault(vault: Path, *, limit: int | None = None, key: str | None = None) -> dict:
    """Preview papers in *vault*; papers past *limit* are unscanned."""
    ocr_root = _resolve_ocr_root(vault)
    if ocr_root is None:
        return {"vault": str(vault), "reason": "ocr_root_not_found", "papers": [],
                "unscanned": [], "scanned_bytes": 0, "unscanned_bytes": 0,
                "candidate_bytes": 0}
    try:
        paper_dirs = sorted(
            (p for p in ocr_root.iterdir() if p.is_dir() and not _is_link(p)),
            key=lambda p: p.name,
        )
    except OSError:
        return {"vault": str(vault), "reason": "ocr_root_unreadable", "papers": [],
                "unscanned": [], "scanned_bytes": 0, "unscanned_bytes": 0,
                "candidate_bytes": 0}
    if key is not None:
        paper_dirs = [p for p in paper_dirs if p.name == key]
    papers: list[dict] = []
    unscanned: list[str] = []
    for paper_dir in paper_dirs:
        if limit is not None and len(papers) >= limit:
            unscanned.append(paper_dir.name)
            continue
        papers.append(preview_paper(vault, paper_dir))
    return {
        "vault": str(vault), "papers": papers, "unscanned": unscanned,
        "scanned_bytes": sum(p["scanned_bytes"] for p in papers),
        "unscanned_bytes": sum(p["unscanned_bytes"] for p in papers),
        "candidate_bytes": sum(p["candidate_bytes"] for p in papers),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("vault", type=Path, help="Obsidian vault root")
    parser.add_argument("--limit", type=int, default=None,
                        help="Preview at most N papers; rest are unscanned")
    parser.add_argument("--key", default=None, help="Preview only this paper key")
    parser.add_argument("--json", action="store_true", help="Emit JSON summary")
    args = parser.parse_args(argv)
    report = preview_vault(args.vault, limit=args.limit, key=args.key)
    if args.json:
        print(json.dumps(report, indent=2))
    else:
        for paper in report["papers"]:
            print(f"{paper['key']}: {paper['status']} ({paper['reason']}) "
                  f"scanned={paper['scanned_bytes']} "
                  f"unscanned={paper['unscanned_bytes']} "
                  f"candidate={paper['candidate_bytes']}")
            for pg in paper["pages"]:
                print(f"  page {pg['page']:03d}: status={pg['status']} "
                      f"preserved={pg['preserved_bytes']} "
                      f"candidate={pg['candidate_bytes']} reason={pg['reason']}")
        if report["unscanned"]:
            print(f"unscanned ({len(report['unscanned'])}): {', '.join(report['unscanned'])}")
        print(f"total scanned={report['scanned_bytes']} "
              f"unscanned={report['unscanned_bytes']} "
              f"candidate={report['candidate_bytes']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
