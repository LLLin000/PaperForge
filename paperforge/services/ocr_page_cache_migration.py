"""Production-safe OCR page-cache migration helper.

Conservative first pass: only whole-page ``page_NNN.png`` files whose
decoded pixels and dimensions exactly match the current MuPDF raster at
the OCR dimensions may be quarantined. JPG / provider / unsupported
bytes are never candidates and are left alone.

- ``quarantine_page_cache_candidate(vault, engine, candidate_id) -> dict``
- ``preview_page_cache_single(vault, engine, candidate_id, key, page) -> dict``
- ``quarantine_page_cache_single(vault, engine, candidate_id, key, page) -> dict``

Single-page helpers are scope-bound to one ``(key, page)`` entry of a
previously refreshed candidate. They preserve every bulk gate: the
presented candidate id must still match the recomputed manifest id, the
vault operation lock and the OCR controller lock are still required for
apply, the reference scan still walks the whole vault fail-closed, and
the move still requires the exact-raster proof. Apply never mints a new
selection: after one page moves, the cached selection is invalidated so
the remainder recomputes via ``refresh``.

``engine`` is the engine root (``.paperforge/``). State lives at
``engine/state/ocr-page-cache-migration.json`` and is always written
atomically. ``read_*`` / ``audit_pending`` never scan the vault.
"""

from __future__ import annotations

import hashlib
import json
import os
import stat
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

SCHEMA_VERSION = 1
STATE_REL = Path("state/ocr-page-cache-migration.json")
CANDIDATE_ID_PREFIX = "cleanup.ocr_page_cache:"

SUPPORTED_SUFFIX = ".png"
TERMINAL_STATUS = frozenset({"done", "done_degraded"})

try:  # canonical constants, literal fallback
    from paperforge.worker.ocr_hash import HASH_FILE, PENDING_MARKER
except Exception:  # noqa: BLE001
    PENDING_MARKER = "index/result-hash.pending"
    HASH_FILE = "index/result-hash.txt"

_REPARSE = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)

# Safety cap on claimed render output: pages whose OCR dimensions exceed
# this pixel count are never rendered or counted as candidates.
# ponytail: fixed cap, raise only with a streaming pixel comparator.
_MAX_RENDER_PIXELS = 100_000_000

_SCAN_TEXT_SUFFIXES = frozenset({".md", ".markdown", ".base", ".jsonl", ".json"})
_SCAN_EXCLUDED_DIRS = frozenset({".paperforge", ".obsidian", ".git", ".trash", "node_modules"})
# ponytail: flat caps, not a search index; raise only with measured slowness.
_SCAN_MAX_FILE_BYTES = 2_000_000
_SCAN_MAX_FILES = 20_000


def _accounting(moved_bytes: int) -> dict[str, int]:
    """Quarantine accounting: trash moves never free disk; only purge does."""
    n = int(moved_bytes or 0)
    return {"active_bytes_released": n, "trash_bytes_growth": n, "disk_freed_bytes": 0}


def _protection_blocker(vault_p: Path) -> str | None:
    """Active rollback/protection check; a reason string blocks, None allows."""
    journal = vault_p / ".paperforge" / ".migration-journal.json"
    try:
        if _is_link(journal):
            return "migration journal linked; default retain"
        if _lstat_exists(journal):
            try:
                data = json.loads(journal.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                return "migration journal unreadable; default retain"
            if not isinstance(data, dict) or data.get("state") not in {"completed", "rolled_back"}:
                return "vault migration in progress or state unknown; default retain"
    except OSError:
        return "migration journal unscannable; default retain"
    return None


def _live_reference_holder(vault_p: Path, pages: list[dict[str, Any]]) -> str | None:
    """Vault-local direct-reference scan; a holder description blocks, None allows.

    Consumers outside the vault cannot be proven absent; quarantine stays
    reversible via trash (only purge frees disk) exactly for that reason.
    Any unscannable state also blocks (fail-closed).
    """
    needles: dict[str, str] = {}
    for p in pages:
        f = Path(p["file"])
        needles[f.name] = f.name
        try:
            rel = f.resolve().relative_to(vault_p).as_posix()
        except (OSError, ValueError):
            return f"cannot resolve {p['file']}; default retain"
        needles[rel] = rel
    folded_needles = [(needle, needle.casefold()) for needle in needles]
    if not folded_needles:
        return None
    # Lossless pre-filters: if every needle contains a literal token (e.g. ".png"
    # and "page_"), any file lacking that token cannot match any needle.
    req_png = all(".png" in nf for _, nf in folded_needles)
    req_page = all("page_" in nf for _, nf in folded_needles)
    raw_needles: list[tuple[str, bytes, bytes, bytes]] | None = None
    try:
        scanned = 0
        stack = [vault_p]
        while stack:
            cur = stack.pop()
            try:
                with os.scandir(cur) as it:
                    raw_entries = sorted(it, key=lambda e: e.name)
            except OSError:
                return f"directory unscannable: {cur}; default retain"
            for dent in raw_entries:
                entry = Path(dent.path)
                try:
                    if _is_link(entry):
                        return f"linked entry unscannable: {entry}; default retain"
                    if dent.is_dir(follow_symlinks=False):
                        if dent.name in _SCAN_EXCLUDED_DIRS or dent.name.startswith("."):
                            # Hidden dirs belong to other tools (.opencode, .venv, ...);
                            # page images are only referenced from vault content.
                            continue
                        stack.append(entry)
                        continue
                    if not dent.is_file(follow_symlinks=False):
                        continue
                    if os.path.splitext(dent.name)[1].lower() not in _SCAN_TEXT_SUFFIXES:
                        continue
                except OSError:
                    return f"entry unscannable: {entry}; default retain"
                try:
                    if dent.stat(follow_symlinks=False).st_size > _SCAN_MAX_FILE_BYTES:
                        return f"file exceeds reference scan budget: {entry}; default retain"
                except OSError:
                    return f"entry unscannable: {entry}; default retain"
                scanned += 1
                if scanned > _SCAN_MAX_FILES:
                    return "reference scan file cap reached; default retain"
                try:
                    raw = entry.read_bytes()
                except OSError:
                    return f"file unreadable: {entry}; default retain"
                # Fast raw-byte prefilter (C-level bytes.lower + substring) skips
                # UTF-8 decode + Unicode casefold on >99% of vault files losslessly.
                low = raw.lower()
                if req_png and (
                    b".png" not in low
                    and b".\x00p\x00n\x00g\x00" not in low
                    and b"\x00.\x00p\x00n\x00g" not in low
                ):
                    continue
                if req_page and (
                    b"page_" not in low
                    and b"p\x00a\x00g\x00e\x00_\x00" not in low
                    and b"\x00p\x00a\x00g\x00e\x00_" not in low
                ):
                    continue
                try:
                    text = raw.decode("utf-8-sig").casefold()
                except UnicodeDecodeError:
                    # Damaged / non-UTF-8 file: still prove absence by raw
                    # byte search (UTF-8 and UTF-16) instead of blocking.
                    text = None
                if text is not None:
                    for needle, nf in folded_needles:
                        if nf in text:
                            try:
                                rel = entry.resolve().relative_to(vault_p).as_posix()
                            except (OSError, ValueError):
                                rel = str(entry)
                            return f"live reference to {needle} in {rel}"
                else:
                    if raw_needles is None:
                        raw_needles = [
                            (
                                needle,
                                needle.lower().encode("utf-8"),
                                needle.lower().encode("utf-16-le"),
                                needle.lower().encode("utf-16-be"),
                            )
                            for needle in needles
                        ]
                    for needle, b_u8, b_16le, b_16be in raw_needles:
                        if b_u8 in low or b_16le in low or b_16be in low:
                            try:
                                rel = entry.resolve().relative_to(vault_p).as_posix()
                            except (OSError, ValueError):
                                rel = str(entry)
                            return f"live reference to {needle} in {rel}"
    except OSError:
        return "reference scan failed; default retain"
    return None


def _utcnow_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _state_path(engine: Path) -> Path:
    return Path(engine).expanduser() / STATE_REL


def _state_parent_trusted(engine: Path) -> bool:
    """True when no component of the state dir chain is a link (lstat-based)."""
    try:
        engine_p = Path(engine).expanduser()
        parent = (_state_path(engine_p)).parent
        cur = parent
        while True:
            if _is_link(cur):
                return False
            if cur == engine_p or cur.parent == cur:
                break
            cur = cur.parent
        return True
    except OSError:
        return False


def _valid_key(key: object) -> bool:
    """A paper key must be a single clean path segment."""
    if not isinstance(key, str) or not key:
        return False
    if key in (".", "..") or "/" in key or "\\" in key:
        return False
    return key == Path(key).name


def _is_link(path: Path) -> bool:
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


def _page_dimensions(
    paper_dir: Path, needed_pages: "set[int] | None" = None
) -> dict[int, tuple[int, int]]:
    dims: dict[int, tuple[int, int]] = {}
    for rel in ("canonical/blocks.raw.jsonl", "structure/blocks.structured.jsonl"):
        if needed_pages is not None and needed_pages.issubset(dims):
            break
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
                        if needed_pages is not None and needed_pages.issubset(dims):
                            break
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
    try:
        h = hashlib.sha256()
        with open(path, "rb") as fh:
            for chunk in iter(lambda: fh.read(1024 * 1024), b""):
                h.update(chunk)
        return "sha256:" + h.hexdigest()
    except OSError:
        return "unknown"


def _stat_sig(path: Path) -> dict[str, int] | None:
    try:
        st = path.stat()
        return {"size": st.st_size, "mtime_ns": st.st_mtime_ns}
    except OSError:
        return None


def _canonical_ocr_root(vault: Path) -> Path | None:
    """Resolved OCR root, required to live inside *vault* with no linked ancestors."""
    raw = _resolve_ocr_root(vault)
    if raw is None:
        return None
    try:
        resolved = raw.resolve()
    except OSError:
        return None
    try:
        resolved.relative_to(vault)
    except ValueError:
        return None
    if _is_link(raw) or _under_link(raw, vault):
        return None
    return resolved


def _lstat_exists(path: Path) -> bool:
    """True when anything exists at *path* (file, dir, symlink incl. broken)."""
    try:
        os.lstat(path)
        return True
    except OSError:
        return False


def _publish_ok(paper_dir: Path) -> bool:
    """True only when no pending marker exists and the hash file is non-empty.

    Any pending marker entry — regular file, symlink, or broken symlink —
    blocks eligibility; only a fully absent marker passes.
    """
    if _lstat_exists(paper_dir / PENDING_MARKER):
        return False
    target = paper_dir / HASH_FILE
    if not _readable_file(target, paper_dir):
        return False
    try:
        return target.stat().st_size > 0
    except OSError:
        return False


def _compare_decoded_png_to_render(
    disk_img: Any, doc: Any, page: int, width: int, height: int, ctx: Any = None
) -> bool:
    """Compare an already-decoded PIL image against the live MuPDF raster."""
    try:
        from paperforge.worker.ocr_objects import PageRenderContext
    except ImportError:
        return False
    if width <= 0 or height <= 0 or width * height > _MAX_RENDER_PIXELS:
        return False
    try:
        if disk_img.size != (width, height):
            return False
        if disk_img.mode != "RGB":
            disk_img = disk_img.convert("RGB")
        render_ctx = ctx if ctx is not None else PageRenderContext(doc)
        live = render_ctx.get_page_image(page, width, height)
        if live is None:
            return False
        try:
            live.load()
            if (live.width, live.height) != (width, height):
                return False
            if live.mode != "RGB":
                live = live.convert("RGB")
            # Chunked compare to avoid a third full-size copy.
            a = disk_img.tobytes()
            b = live.tobytes()
            return len(a) == len(b) and all(
                a[off : off + 1024 * 1024] == b[off : off + 1024 * 1024] for off in range(0, len(a), 1024 * 1024)
            )
        finally:
            try:
                live.close()
            except Exception:  # noqa: BLE001
                pass
    except Exception:  # noqa: BLE001 — any decode/render fault proves nothing
        return False


def _png_exactly_matches_render(cached: Path, doc: Any, page: int, width: int, height: int) -> bool:
    """True only when the cached PNG decodes to exactly the MuPDF raster."""
    try:
        from PIL import Image
    except ImportError:
        return False
    if width <= 0 or height <= 0 or width * height > _MAX_RENDER_PIXELS:
        return False
    disk_img = None
    try:
        disk_img = Image.open(cached)
        disk_img.load()
        return _compare_decoded_png_to_render(disk_img, doc, page, width, height)
    except Exception:  # noqa: BLE001 — any decode/render fault proves nothing
        return False
    finally:
        if disk_img is not None:
            try:
                disk_img.close()
            except Exception:  # noqa: BLE001
                pass


def _png_page_state(
    cached: Path, doc: Any, page: int, width: int, height: int, ctx: Any = None
) -> str:
    """Classify one cached page PNG against the live PDF raster (single decode).

    - ``exact``: decodes and equals the MuPDF raster (re-renderable, safe).
    - ``damaged``: bytes read fine but do not decode as an image — pure cache
      garbage that the PDF can regenerate for free; nothing to preserve.
    - ``mismatch``: decodes but differs from the raster (older render params,
      annotations, ...): not reproducible, retained.
    - ``unverified``: filesystem read fault; proves nothing, retained.
    """
    import io

    try:
        data = Path(cached).read_bytes()
    except OSError:
        return "unverified"
    try:
        from PIL import Image
    except ImportError:
        return "unverified"
    disk_img = None
    try:
        disk_img = Image.open(io.BytesIO(data))
        disk_img.load()
    except Exception:  # noqa: BLE001 — undecodable bytes are the damaged proof
        return "damaged"
    try:
        return "exact" if _compare_decoded_png_to_render(disk_img, doc, page, width, height, ctx=ctx) else "mismatch"
    finally:
        if disk_img is not None:
            try:
                disk_img.close()
            except Exception:  # noqa: BLE001
                pass


def _cache_page_provable(
    cached: Path, doc: Any, page: int, width: int, height: int, ctx: Any = None
) -> bool:
    """Apply-time proof: the page is an exact render or undecodable garbage."""
    return _png_page_state(cached, doc, page, width, height, ctx=ctx) in ("exact", "damaged")


def _tally(stats: "dict[str, dict[str, int]] | None", state: str, nbytes: int, pages: int = 1) -> None:
    if stats is None:
        return
    row = stats.setdefault(state, {"pages": 0, "bytes": 0})
    row["pages"] += pages
    row["bytes"] += int(nbytes)


def _scan_workers() -> int:
    """Bounded worker count for multi-paper raster verification.

    Capped at 4 workers so each process keeps at most one decoded page bitmap
    in RAM (``max_entries=1``) while amortizing MuPDF render + Pillow PNG
    decode across cores on multi-hundred-paper vaults.
    """
    raw = os.environ.get("PAPERFORGE_PAGE_CACHE_SCAN_WORKERS", "").strip()
    if raw:
        try:
            return max(1, min(8, int(raw)))
        except ValueError:
            pass
    cpus = os.cpu_count() or 2
    return max(1, min(4, cpus // 2))


def _scan_single_paper(
    vault_str: str,
    ocr_root_str: str,
    paper_dir_str: str,
    collect_stats: bool,
) -> tuple[list[dict[str, Any]], dict[str, dict[str, int]]]:
    """Scan one paper directory (top-level picklable helper for bounded workers)."""
    vault = Path(vault_str)
    ocr_root = Path(ocr_root_str)
    paper_dir = Path(paper_dir_str)
    out: list[dict[str, Any]] = []
    stats: dict[str, dict[str, int]] | None = {} if collect_stats else None

    def _skip(state: str) -> None:
        if stats is None:
            return
        n = b = 0
        try:
            for f in (paper_dir / "pages").iterdir():
                if f.is_file() and not _is_link(f):
                    n += 1
                    b += f.stat().st_size
        except OSError:
            pass
        _tally(stats, state, b, n)

    key = paper_dir.name
    if not _valid_key(key) or paper_dir != ocr_root / key:
        return out, stats or {}
    if _is_link(paper_dir) or _under_link(paper_dir, vault):
        return out, stats or {}
    pages_dir = paper_dir / "pages"
    if _under_link(pages_dir, paper_dir) or _is_link(pages_dir):
        return out, stats or {}
    try:
        entries = sorted(pages_dir.iterdir())
    except OSError:
        return out, stats or {}
    if not entries:
        return out, stats or {}

    grouped: dict[int, list[Path]] = {}
    has_png = False
    for entry in entries:
        if _is_link(entry):
            continue
        stem = entry.stem
        if not (stem.startswith("page_") and stem[5:].isdigit()):
            continue
        try:
            if not entry.is_file():
                continue
        except OSError:
            continue
        if entry.suffix.lower() == SUPPORTED_SUFFIX:
            has_png = True
        grouped.setdefault(int(stem[5:]), []).append(entry)
    if not has_png and stats is None:
        return out, {}

    meta = _read_json(paper_dir / "meta.json", paper_dir)
    if not isinstance(meta, dict):
        _skip("retain_meta_unreadable")
        return out, stats or {}
    status = str(meta.get("ocr_status", "") or "").strip().lower()
    if status not in TERMINAL_STATUS or meta.get("ocr_redo") is True:
        _skip("retain_not_terminal")
        return out, stats or {}
    if not _publish_ok(paper_dir):
        _skip("retain_publish_unverified")
        return out, stats or {}
    locator = _paper_pdf_locator(meta, paper_dir)
    pdf = _resolve_pdf(vault, locator)
    if pdf is None:
        _skip("retain_no_source_pdf")
        return out, stats or {}
    raw_ver = meta.get("raw_version")
    stored_fp = str(raw_ver.get("pdf_fingerprint", "") or "").strip() if isinstance(raw_ver, dict) else ""
    if not stored_fp or _sha256_fp(pdf) != stored_fp:
        _skip("retain_pdf_changed")
        return out, stats or {}
    pdf_sig = _stat_sig(pdf)
    if pdf_sig is None:
        _skip("retain_no_source_pdf")
        return out, stats or {}
    if not has_png:
        for page in sorted(grouped):
            for f in grouped[page]:
                if f.suffix.lower() != SUPPORTED_SUFFIX:
                    _tally(stats, "retain_non_png", (_stat_sig(f) or {"size": 0})["size"])
        return out, stats or {}

    needed_pages = {
        page
        for page, fs in grouped.items()
        if any(f.suffix.lower() == SUPPORTED_SUFFIX for f in fs)
    }
    dims = _page_dimensions(paper_dir, needed_pages=needed_pages)
    doc = None
    render_ctx: Any = None
    try:
        try:
            import pymupdf

            doc = pymupdf.open(str(pdf))
        except Exception:  # noqa: BLE001
            doc = None
        if doc is None:
            return out, stats or {}
        try:
            from paperforge.worker.ocr_objects import PageRenderContext

            render_ctx = PageRenderContext(doc, max_entries=1)
        except ImportError:
            render_ctx = None
        for page in sorted(grouped):
            files = grouped[page]
            pngs = [f for f in files if f.suffix.lower() == SUPPORTED_SUFFIX]
            for f in files:
                if f.suffix.lower() != SUPPORTED_SUFFIX:  # JPG/provider/unsupported: always leave alone
                    _tally(stats, "retain_non_png", (_stat_sig(f) or {"size": 0})["size"])
            if len(pngs) != 1:
                for f in pngs:
                    _tally(stats, "retain_unverified", (_stat_sig(f) or {"size": 0})["size"])
                continue
            cached = pngs[0]
            sig = _stat_sig(cached)
            size = sig["size"] if sig else 0
            if cached != pages_dir / f"page_{int(page):03d}.png" or sig is None:
                _tally(stats, "retain_unverified", size)
                continue
            if not 1 <= page <= len(doc):
                _tally(stats, "retain_page_out_of_range", size)
                continue
            w, h = dims.get(page, (0, 0))
            if w <= 0 or h <= 0:
                try:
                    rect = doc[page - 1].rect
                    w, h = max(1, int(rect.width)), max(1, int(rect.height))
                    dims_known = False
                except Exception:  # noqa: BLE001
                    _tally(stats, "retain_unverified", size)
                    continue
            else:
                dims_known = True
            if w * h > _MAX_RENDER_PIXELS:
                _tally(stats, "retain_unverified", size)
                continue
            state = _png_page_state(cached, doc, page, w, h, ctx=render_ctx) if dims_known else (
                "damaged" if _png_page_state(cached, doc, page, 0, 0, ctx=render_ctx) == "damaged" else "unverified"
            )
            if state == "exact":
                _tally(stats, "reproducible_exact", size)
            elif state == "damaged":
                _tally(stats, "damaged_rebuildable", size)
            elif state == "mismatch":
                _tally(stats, "retain_decodable_mismatch", size)
                continue
            else:
                _tally(stats, "retain_unverified", size)
                continue
            out.append(
                {
                    "key": paper_dir.name,
                    "paper_dir": str(paper_dir),
                    "page": page,
                    "file": str(cached),
                    "bytes": sig["size"],
                    "mtime_ns": sig["mtime_ns"],
                    "width": w,
                    "height": h,
                    "pdf": str(pdf),
                    "pdf_fingerprint": stored_fp,
                    "pdf_size": pdf_sig["size"],
                    "pdf_mtime_ns": pdf_sig["mtime_ns"],
                }
            )
    finally:
        if render_ctx is not None:
            try:
                render_ctx.close()
            except Exception:  # noqa: BLE001
                pass
        if doc is not None:
            try:
                doc.close()
            except Exception:  # noqa: BLE001
                pass
    return out, stats or {}


def _scan_candidates(
    vault: Path,
    keys: "set[str] | None" = None,
    stats: "dict[str, dict[str, int]] | None" = None,
) -> list[dict[str, Any]]:
    """Vault scan; bounded memory (1 decoded page per worker) and deterministic output.

    ``keys`` restricts the scan to those paper keys (staged rollout); the
    default ``None`` scans every paper. ``stats`` (optional) is filled with
    per-state ``{pages, bytes}`` so every page lands in exactly one state.
    """
    vault = Path(vault).expanduser().resolve()
    ocr_root = _canonical_ocr_root(vault)
    if ocr_root is None:
        return []
    try:
        paper_dirs = sorted(
            (p for p in ocr_root.iterdir() if p.is_dir() and not _is_link(p)),
            key=lambda p: p.name,
        )
    except OSError:
        return []

    # Fast pre-filter in main process: only schedule papers that have pages to inspect
    # (any file when stats are requested, or >=1 page_*.png when scanning candidates).
    work_dirs: list[Path] = []
    for paper_dir in paper_dirs:
        key = paper_dir.name
        if keys is not None and key not in keys:
            continue
        if not _valid_key(key) or paper_dir != ocr_root / key:
            continue
        if _is_link(paper_dir) or _under_link(paper_dir, vault):
            continue
        pages_dir = paper_dir / "pages"
        if _under_link(pages_dir, paper_dir) or _is_link(pages_dir):
            continue
        try:
            with os.scandir(pages_dir) as it:
                if stats is not None:
                    has_work = any(True for _ in it)
                else:
                    has_work = any(
                        e.name.startswith("page_")
                        and e.name.lower().endswith(SUPPORTED_SUFFIX)
                        and e.is_file(follow_symlinks=False)
                        for e in it
                    )
        except OSError:
            continue
        if has_work:
            work_dirs.append(paper_dir)

    out: list[dict[str, Any]] = []
    collect_stats = stats is not None
    workers = _scan_workers()
    vault_s = str(vault)
    ocr_root_s = str(ocr_root)

    def _merge(paper_out: list[dict[str, Any]], paper_stats: dict[str, dict[str, int]]) -> None:
        out.extend(paper_out)
        if stats is not None:
            for st_key, row in paper_stats.items():
                _tally(stats, st_key, row.get("bytes", 0), row.get("pages", 0))

    if workers > 1 and len(work_dirs) >= 8:
        try:
            from concurrent.futures import ProcessPoolExecutor

            with ProcessPoolExecutor(max_workers=workers) as pool:
                futs = [
                    pool.submit(_scan_single_paper, vault_s, ocr_root_s, str(p), collect_stats)
                    for p in work_dirs
                ]
                for fut in futs:
                    paper_out, paper_stats = fut.result()
                    _merge(paper_out, paper_stats)
            out.sort(key=lambda r: (str(r["key"]), int(r["page"])))
            return out
        except Exception:  # noqa: BLE001 — fall back to inline scan on spawn failure
            out.clear()
            if stats is not None:
                stats.clear()

    for paper_dir in work_dirs:
        paper_out, paper_stats = _scan_single_paper(vault_s, ocr_root_s, str(paper_dir), collect_stats)
        _merge(paper_out, paper_stats)
    return out


_ID_FIELDS = ("key", "paper_dir", "page", "file", "bytes", "mtime_ns",
              "width", "height", "pdf", "pdf_fingerprint", "pdf_size", "pdf_mtime_ns")


def _coerce_page_entry(p: object) -> dict[str, Any] | None:
    """Validate types and normalize a manifest page entry; None when invalid."""
    if not isinstance(p, dict):
        return None
    for _k in ("page", "bytes", "mtime_ns", "width", "height", "pdf_size", "pdf_mtime_ns"):
        if isinstance(p.get(_k), bool):
            return None
    try:
        norm = {
            "key": str(p["key"]),
            "paper_dir": str(p["paper_dir"]),
            "page": int(p["page"]),
            "file": str(p["file"]),
            "bytes": int(p["bytes"]),
            "mtime_ns": int(p["mtime_ns"]),
            "width": int(p["width"]),
            "height": int(p["height"]),
            "pdf": str(p["pdf"]),
            "pdf_fingerprint": str(p["pdf_fingerprint"]),
            "pdf_size": int(p["pdf_size"]),
            "pdf_mtime_ns": int(p["pdf_mtime_ns"]),
        }
    except (KeyError, TypeError, ValueError):
        return None
    if not _valid_key(norm["key"]) or norm["page"] <= 0:
        return None
    if norm["width"] <= 0 or norm["height"] <= 0:
        return None
    if norm["bytes"] < 0 or norm["pdf_size"] < 0:
        return None
    return norm


def _candidate_id(pages: list[dict[str, Any]]) -> str:
    payload = json.dumps(
        [{k: p.get(k) for k in _ID_FIELDS} for p in pages],
        sort_keys=True,
    )
    return CANDIDATE_ID_PREFIX + hashlib.sha256(payload.encode()).hexdigest()[:12]


def _dto(candidate: dict[str, Any] | None) -> dict | None:
    if not isinstance(candidate, dict):
        return None
    try:
        return {
            "id": candidate["id"],
            "path": candidate["path"],
            "reason": candidate["reason"],
            "bytes": candidate["bytes"],
        }
    except KeyError:
        return None


def _write_manifest(engine: Path, vault: Path, pages: list[dict[str, Any]]) -> dict | None:
    from paperforge.core.io import write_json_atomic

    engine_p = Path(engine).expanduser()
    vault_p = Path(vault).expanduser().resolve()
    if not _state_parent_trusted(engine_p):
        return None
    if pages:
        total = sum(int(p["bytes"]) for p in pages)
        display = str(Path(pages[0]["file"]))
        candidate: dict[str, Any] | None = {
            "id": _candidate_id(pages),
            "path": display,
            "reason": (
                f"{len(pages)} cached whole-page PNG(s) are regenerable from the current "
                f"PDF (exact raster match or undecodable) and are safe to move to trash"
            ),
            "bytes": total,
            "papers": pages,
        }
    else:
        candidate = None
    manifest = {
        "schema_version": SCHEMA_VERSION,
        "vault": str(vault_p),
        "generated_at": _utcnow_iso(),
        "completed": True,
        "candidate": candidate,
    }
    write_json_atomic(_state_path(engine_p), manifest)
    return _dto(candidate)


def page_cache_state_report(vault: Path, keys: "set[str] | None" = None) -> dict[str, dict[str, int]]:
    """Read-only per-state census of cached pages: ``{state: {pages, bytes}}``.

    States and their policy:
    - ``reproducible_exact`` / ``damaged_rebuildable``: quarantine candidates
      (PDF regenerates them for free; no paid OCR involved).
    - ``retain_decodable_mismatch``: valid image that is not the current raster; kept.
    - ``retain_no_source_pdf`` / ``retain_pdf_changed``: nothing to regenerate
      from — needs the source PDF restored or a Zotero re-sync first.
    - ``retain_not_terminal`` / ``retain_publish_unverified`` /
      ``retain_meta_unreadable``: OCR result itself is not trustworthy — the
      only states where re-running OCR (paid) is the repair, per paper.
    - ``retain_non_png`` / ``retain_unverified`` / ``retain_page_out_of_range``: kept.
    """
    stats: dict[str, dict[str, int]] = {}
    _scan_candidates(vault, keys, stats)
    return stats


def refresh_page_cache_candidate(
    vault: Path, engine: Path, keys: "set[str] | None" = None
) -> dict | None:
    """Background-only scan; caches the immutable selection atomically.

    Returns the cheap DTO ``{id, path, reason, bytes}`` or None when
    nothing is eligible. Always persists the manifest, even when empty,
    so empty/pending never claims eligibility. ``keys`` limits the scan.
    """
    pages = _scan_candidates(vault, keys)
    return _write_manifest(engine, vault, pages)


def read_page_cache_candidate(engine: Path) -> dict | None:
    """Cheap cached DTO read only; never scans the vault."""
    if not _state_parent_trusted(engine):
        return None
    try:
        data = json.loads(_state_path(engine).read_text(encoding="utf-8"))
    except (OSError, ValueError, UnicodeDecodeError):
        return None
    if not isinstance(data, dict) or data.get("schema_version") != SCHEMA_VERSION:
        return None
    if data.get("completed") is not True:
        return None
    cand = data.get("candidate")
    return _dto(cand if isinstance(cand, dict) else None)


def page_cache_audit_pending(engine: Path) -> bool:
    """Cheap startup gate for the normal upgrade plan.

    False when there is no engine OCR work, or a current-version
    completed manifest (empty or populated) is loaded. True when the
    manifest is absent, corrupt, incompatible, or incomplete.
    """
    engine_p = Path(engine).expanduser()
    if not _state_parent_trusted(engine_p):
        return True
    try:
        # Also honour a legacy/vault-adjacent ocr dir when the engine
        # root itself doubles as the vault (tests); otherwise nothing to audit.
        if not (engine_p / "ocr").is_dir() and not (engine_p / "System" / "PaperForge" / "ocr").is_dir():
            return False
    except OSError:
        return False
    try:
        data = json.loads(_state_path(engine_p).read_text(encoding="utf-8"))
    except (OSError, ValueError, UnicodeDecodeError):
        return True
    if not isinstance(data, dict) or data.get("schema_version") != SCHEMA_VERSION:
        return True
    return data.get("completed") is not True


_LOCK_STALE_SECONDS = 30.0
_HEARTBEAT_INTERVAL = 10.0


class _OcrControllerLock:
    """Exclusive OCR ``controller.lock`` with ownership token + heartbeat.

    The normal OCR controller treats a lock older than 30s as stale and
    unlinks it, so a long apply must keep its mtime fresh. The heartbeat
    thread touches the lock every 10s while held. The lock file carries an
    owner token; release and in-apply checks only honour our own token, so
    a foreign lock is never unlinked or mistaken for ours.
    """

    def __init__(self, ocr_root: Path) -> None:
        self.path = ocr_root / "controller.lock"
        self.token = f"ocr-page-cache-migration pid={os.getpid()} nonce={uuid.uuid4().hex[:16]}"
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def acquire(self) -> None:
        """Create the lock exclusively; never delete a foreign lock."""
        if _is_link(self.path):
            raise RuntimeError("controller lock is a symlink; refusing")
        try:
            fd = os.open(str(self.path), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(self.token)
        except FileExistsError:
            raise RuntimeError("OCR controller is active or a lock is held; refusing to apply")
        except OSError as exc:
            raise RuntimeError(f"cannot acquire OCR controller lock: {exc}")
        self._thread = threading.Thread(
            target=self._heartbeat, name="ocr-cache-migration-heartbeat", daemon=True
        )
        self._thread.start()

    def _heartbeat(self) -> None:
        while not self._stop.wait(_HEARTBEAT_INTERVAL):
            try:
                if not self.owned():
                    return
                os.utime(str(self.path))
            except OSError:
                return

    def owned(self) -> bool:
        """True only when the lock file still carries our token."""
        try:
            if _is_link(self.path):
                return False
            return self.path.read_text(encoding="utf-8") == self.token
        except (OSError, ValueError, UnicodeDecodeError):
            return False

    def release(self) -> None:
        """Stop the heartbeat; unlink only when still ours."""
        self._stop.set()
        thread, self._thread = self._thread, None
        if thread is not None:
            thread.join(timeout=_HEARTBEAT_INTERVAL + 5.0)
        try:
            if self.owned():
                self.path.unlink(missing_ok=True)
        except OSError:
            pass


def _invalidate_after_partial(engine_p: Path, vault_p: Path, cid: str, moved_count: int) -> None:
    """Drop the actionable selection after a partial move; reopen the audit gate.

    Cheap atomic rewrite only (no vault scan): ``candidate`` becomes None so
    ``read_*`` stops advertising pages that are already in trash, and
    ``completed`` becomes False so the next explicit/background audit
    recomputes once via ``refresh``. Best-effort; OSError never propagates.
    """
    try:
        if not _state_parent_trusted(engine_p):
            return
        from paperforge.core.io import write_json_atomic

        write_json_atomic(
            _state_path(engine_p),
            {
                "schema_version": SCHEMA_VERSION,
                "vault": str(vault_p),
                "generated_at": _utcnow_iso(),
                "completed": False,
                "candidate": None,
                "invalidated": cid,
                "quarantined": moved_count,
            },
        )
    except OSError:
        pass


def quarantine_page_cache_candidate(vault: Path, engine: Path, candidate_id: str) -> dict:
    """Quarantine every page of a previously refreshed candidate via trash.

    Returns ``{"quarantined": int, "errors": [...], "accounting": {...}}``
    where ``accounting`` reports ``active_bytes_released`` (sum of moved
    file sizes), ``trash_bytes_growth`` (same move, same volume) and
    ``disk_freed_bytes`` (always 0: quarantine never frees disk, only
    ``purge_trash`` does). Fail-closed: any pre-lock validation failure
    quarantines nothing; mid-apply failures report the actual moved count
    plus the error. Live vault direct references and active
    rollback/protection (migration journal, vault-op lock) block the move
    and default to retain; consumers outside the vault cannot be proven
    absent, which is why quarantine stays reversible via trash.
    When at least one page moved before the failure, the cached selection
    is invalidated (``candidate`` cleared, ``completed`` False) so a retry
    never re-advertises pages already in trash; the next refresh recomputes.
    """
    from paperforge.services.vault_engine import VaultOperationLock

    try:
        with VaultOperationLock(vault, operation="page-cache-quarantine", timeout=0.0, create_dir=False):
            return _quarantine_page_cache_locked(vault, engine, candidate_id)
    except (OSError, RuntimeError) as exc:
        message = str(exc)
        if "blocked by active" in message.lower():
            message = f"vault operation active; default retain ({message})"
        return {"quarantined": 0, "errors": [{"step": "quarantine", "error": message}], "accounting": _accounting(0)}


def _verify_paper_apply_proof(
    vault_str: str,
    ocr_root_str: str,
    key: str,
    group: list[dict[str, Any]],
) -> str | None:
    """Read-only per-paper apply verification (top-level picklable helper).

    Returns an error string on any validation/proof failure, or None when every
    page in ``group`` is proven safe to quarantine.
    """
    vault_p = Path(vault_str)
    paper_dir = Path(ocr_root_str) / key
    meta = _read_json(paper_dir / "meta.json", paper_dir)
    if not isinstance(meta, dict):
        return "publish status unverified at apply time"
    if str(meta.get("ocr_status", "") or "").strip().lower() not in TERMINAL_STATUS:
        return "publish status unverified at apply time"
    if meta.get("ocr_redo") is True or not _publish_ok(paper_dir):
        return "publish status unverified at apply time"
    pdf = _resolve_pdf(vault_p, _paper_pdf_locator(meta, paper_dir))
    if pdf is None or str(pdf) != group[0]["pdf"]:
        return "stale plan: PDF changed at apply time"
    live_fp = _sha256_fp(pdf)
    raw_ver = meta.get("raw_version")
    current_fp = str(raw_ver.get("pdf_fingerprint", "") or "").strip() if isinstance(raw_ver, dict) else ""
    if not current_fp or live_fp != current_fp or live_fp != group[0]["pdf_fingerprint"]:
        return "stale plan: PDF changed at apply time"
    try:
        import pymupdf

        doc = pymupdf.open(str(pdf))
    except Exception as exc:  # noqa: BLE001
        return f"PDF open failed at apply time: {exc}"
    render_ctx: Any = None
    try:
        try:
            from paperforge.worker.ocr_objects import PageRenderContext

            render_ctx = PageRenderContext(doc, max_entries=1)
        except ImportError:
            render_ctx = None
        for p in group:
            if not 1 <= p["page"] <= len(doc):
                return "stale plan: page out of range"
            if p["width"] * p["height"] > _MAX_RENDER_PIXELS:
                return f"render cap exceeded {p['file']}"
            f = Path(p["file"])
            if not _cache_page_provable(f, doc, p["page"], p["width"], p["height"], ctx=render_ctx):
                return f"raster proof failed {p['file']}"
            sig = _stat_sig(f)
            if sig is None or sig["size"] != p["bytes"] or sig["mtime_ns"] != p["mtime_ns"]:
                return f"stale plan: file changed at apply time {p['file']}"
        return None
    finally:
        if render_ctx is not None:
            try:
                render_ctx.close()
            except Exception:  # noqa: BLE001
                pass
        try:
            doc.close()
        except Exception:  # noqa: BLE001
            pass


def _quarantine_page_cache_locked(vault: Path, engine: Path, candidate_id: str) -> dict:
    errors: list[dict[str, str]] = []
    vault_p = Path(vault).expanduser().resolve()
    engine_p = Path(engine).expanduser()

    def _fail(step: str, error: str) -> dict:
        errors.append({"step": step, "error": error})
        return {"quarantined": 0, "errors": errors, "accounting": _accounting(0)}

    cid = str(candidate_id or "").strip()
    if not cid.startswith(CANDIDATE_ID_PREFIX):
        return _fail(f"quarantine:{cid or 'missing'}", "unknown candidate id")
    if not _state_parent_trusted(engine_p):
        return _fail(f"quarantine:{cid}", "stale plan: state dir untrusted")
    try:
        data = json.loads(_state_path(engine_p).read_text(encoding="utf-8"))
    except (OSError, ValueError, UnicodeDecodeError) as exc:
        return _fail(f"quarantine:{cid}", f"stale plan: cannot load manifest ({exc})")
    if not isinstance(data, dict) or data.get("schema_version") != SCHEMA_VERSION:
        return _fail(f"quarantine:{cid}", "stale plan: incompatible manifest version")
    cand = data.get("candidate")
    if not isinstance(cand, dict) or cand.get("id") != cid:
        return _fail(f"quarantine:{cid}", "stale plan: candidate id mismatch")
    raw_pages = cand.get("papers")
    if not isinstance(raw_pages, list) or not raw_pages:
        return _fail(f"quarantine:{cid}", "stale plan: empty candidate payload")
    if str(data.get("vault") or "") != str(vault_p):
        return _fail(f"quarantine:{cid}", "stale plan: vault mismatch")

    pages: list[dict[str, Any]] = []
    for entry in raw_pages:
        norm = _coerce_page_entry(entry)
        if norm is None:
            return _fail(f"quarantine:{cid}", "stale plan: corrupt page entry")
        pages.append(norm)
    if _candidate_id(pages) != cid:
        return _fail(f"quarantine:{cid}", "stale plan: candidate payload changed")

    ocr_root = _canonical_ocr_root(vault_p)
    if ocr_root is None:
        return _fail(f"quarantine:{cid}", "stale plan: OCR root missing or untrusted")

    # Phase 1: read-only revalidation, no mutations, no lock.
    paper_evidence: dict[str, tuple[str, str, dict[str, int]]] = {}
    for p in pages:
        paper_dir = ocr_root / p["key"]
        if Path(p["paper_dir"]) != paper_dir or _is_link(paper_dir) or _under_link(paper_dir, vault_p):
            return _fail(f"quarantine:{cid}", "stale plan: paper dir mismatch")
        expect = paper_dir / "pages" / f"page_{p['page']:03d}.png"
        f = Path(p["file"])
        if f != expect or f.suffix.lower() != SUPPORTED_SUFFIX:
            return _fail(f"quarantine:{cid}", f"unexpected target path {p['file']}")
        if _is_link(f) or _under_link(f, vault_p):
            return _fail(f"quarantine:{cid}", f"refusing linked path {p['file']}")
        try:
            f.resolve().relative_to(vault_p)
        except ValueError:
            return _fail(f"quarantine:{cid}", f"target escapes vault: {p['file']}")
        except OSError:
            return _fail(f"quarantine:{cid}", f"stale plan: cannot resolve {p['file']}")
        sig = _stat_sig(f)
        if sig is None or sig["size"] != p["bytes"] or sig["mtime_ns"] != p["mtime_ns"]:
            return _fail(f"quarantine:{cid}", f"stale plan: file changed {p['file']}")
        if p["key"] not in paper_evidence:
            meta = _read_json(paper_dir / "meta.json", paper_dir)
            if not isinstance(meta, dict) or str(meta.get("ocr_status", "")).strip().lower() not in TERMINAL_STATUS:
                return _fail(f"quarantine:{cid}", "publish status unverified: meta unreadable or not terminal")
            if meta.get("ocr_redo") is True or not _publish_ok(paper_dir):
                return _fail(f"quarantine:{cid}", "publish status unverified: pending, unpublished, or redo requested")
            pdf = _resolve_pdf(vault_p, _paper_pdf_locator(meta, paper_dir))
            if pdf is None:
                return _fail(f"quarantine:{cid}", "stale plan: PDF locator unavailable")
            psig = _stat_sig(pdf)
            raw_ver = meta.get("raw_version")
            stored_fp = raw_ver.get("pdf_fingerprint") if isinstance(raw_ver, dict) else None
            if psig is None or not isinstance(stored_fp, str) or not stored_fp.startswith("sha256:"):
                return _fail(f"quarantine:{cid}", "stale plan: PDF identity unavailable")
            paper_evidence[p["key"]] = str(pdf), stored_fp, psig
        pdf_path, stored_fp, psig = paper_evidence[p["key"]]
        if (pdf_path != p["pdf"] or stored_fp != p["pdf_fingerprint"]
                or psig["size"] != p["pdf_size"] or psig["mtime_ns"] != p["pdf_mtime_ns"]):
            return _fail(f"quarantine:{cid}", "stale plan: PDF changed")
    # direct references block before any lock or mutation is taken.
    blocker = _protection_blocker(vault_p)
    if blocker is not None:
        return _fail(f"quarantine:{cid}", blocker)
    holder = _live_reference_holder(vault_p, pages)
    if holder is not None:
        return _fail(f"quarantine:{cid}", f"stale plan: live reference ({holder})")

    # Phase 2: exclusive controller lock (heartbeat + ownership; never steal
    # a foreign lock), then per-paper cached PDF handle + pixel proof with
    # stat validation immediately before each move.
    try:
        lock = _OcrControllerLock(ocr_root)
        lock.acquire()
    except RuntimeError as exc:
        return _fail(f"quarantine:{cid}", str(exc))
    moved: list[dict[str, Any]] = []
    moved_bytes = 0

    def _abort(step: str, error: str) -> dict:
        errors.append({"step": step, "error": error})
        if moved:
            _invalidate_after_partial(engine_p, vault_p, cid, len(moved))
        return {"quarantined": len(moved), "errors": errors, "accounting": _accounting(moved_bytes)}
    # Under-lock revalidation: references or protection that appeared after
    # Phase 1 refuse the whole apply before any move.
    blocker = _protection_blocker(vault_p)
    if blocker is not None:
        try:
            return _abort(f"quarantine:{cid}", blocker)
        finally:
            lock.release()
    holder = _live_reference_holder(vault_p, pages)
    if holder is not None:
        try:
            return _abort(f"quarantine:{cid}", f"stale plan: live reference ({holder})")
        finally:
            lock.release()
    try:
        from paperforge.services.vault_engine import quarantine_move

        by_paper: dict[str, list[dict[str, Any]]] = {}
        for p in pages:
            by_paper.setdefault(p["key"], []).append(p)
        sorted_keys = sorted(by_paper)
        workers = _scan_workers()
        if workers > 1 and len(sorted_keys) >= 8:
            # Parallel bounded read-only raster proof across papers before moving
            # any file; fail-closed if any paper fails verification or lock drops.
            try:
                from concurrent.futures import ProcessPoolExecutor

                vault_s = str(vault_p)
                ocr_root_s = str(ocr_root)
                with ProcessPoolExecutor(max_workers=workers) as pool:
                    futs = [
                        (
                            key,
                            sorted(by_paper[key], key=lambda q: q["page"]),
                            pool.submit(
                                _verify_paper_apply_proof,
                                vault_s,
                                ocr_root_s,
                                key,
                                sorted(by_paper[key], key=lambda q: q["page"]),
                            ),
                        )
                        for key in sorted_keys
                    ]
                    for key, _group, fut in futs:
                        if not lock.owned():
                            return _abort(f"quarantine:{cid}", "controller lock lost; refusing to continue")
                        err = fut.result()
                        if err is not None:
                            return _abort(f"quarantine:{cid}", err)
                for key in sorted_keys:
                    group = sorted(by_paper[key], key=lambda q: q["page"])
                    for p in group:
                        if not lock.owned():
                            return _abort(f"quarantine:{cid}", "controller lock lost; refusing to continue")
                        f = Path(p["file"])
                        sig = _stat_sig(f)
                        if sig is None or sig["size"] != p["bytes"] or sig["mtime_ns"] != p["mtime_ns"]:
                            return _abort(f"quarantine:{cid}", f"stale plan: file changed at apply time {p['file']}")
                        try:
                            rec = quarantine_move(
                                f,
                                vault=vault_p,
                                allowed_root=vault_p,
                                operation=f"upgrade_quarantine:{cid}",
                                paper_key=key,
                            )
                        except Exception as exc:  # noqa: BLE001 — data stays in place
                            return _abort(f"quarantine:{cid}:{key}/page_{p['page']:03d}.png", str(exc))
                        if rec is None:
                            return _abort(f"quarantine:{cid}", f"stale plan: target vanished {p['file']}")
                        moved.append(rec)
                        moved_bytes += int(p["bytes"])
                sorted_keys = []
            except Exception:  # noqa: BLE001 — fall back to serial path if pool cannot spawn
                if moved:
                    raise
        for key in sorted_keys:
            group = sorted(by_paper[key], key=lambda q: q["page"])
            if not lock.owned():
                return _abort(f"quarantine:{cid}", "controller lock lost; refusing to continue")
            paper_dir = ocr_root / key
            meta = _read_json(paper_dir / "meta.json", paper_dir)
            if not isinstance(meta, dict):
                return _abort(f"quarantine:{cid}", "publish status unverified at apply time")
            if str(meta.get("ocr_status", "") or "").strip().lower() not in TERMINAL_STATUS:
                return _abort(f"quarantine:{cid}", "publish status unverified at apply time")
            if meta.get("ocr_redo") is True or not _publish_ok(paper_dir):
                return _abort(f"quarantine:{cid}", "publish status unverified at apply time")
            pdf = _resolve_pdf(vault_p, _paper_pdf_locator(meta, paper_dir))
            if pdf is None or str(pdf) != group[0]["pdf"]:
                return _abort(f"quarantine:{cid}", "stale plan: PDF changed at apply time")
            # One fingerprint hash per paper, not per page.
            live_fp = _sha256_fp(pdf)
            raw_ver = meta.get("raw_version")
            current_fp = str(raw_ver.get("pdf_fingerprint", "") or "").strip() if isinstance(raw_ver, dict) else ""
            if not current_fp or live_fp != current_fp or live_fp != group[0]["pdf_fingerprint"]:
                return _abort(f"quarantine:{cid}", "stale plan: PDF changed at apply time")
            try:
                import pymupdf

                doc = pymupdf.open(str(pdf))
            except Exception as exc:  # noqa: BLE001
                return _abort(f"quarantine:{cid}", f"PDF open failed at apply time: {exc}")
            render_ctx: Any = None
            try:
                try:
                    from paperforge.worker.ocr_objects import PageRenderContext

                    render_ctx = PageRenderContext(doc, max_entries=1)
                except ImportError:
                    render_ctx = None
                if not lock.owned():
                    return _abort(f"quarantine:{cid}", "controller lock lost; refusing to continue")
                for p in group:
                    if not 1 <= p["page"] <= len(doc):
                        return _abort(f"quarantine:{cid}", "stale plan: page out of range")
                    if p["width"] * p["height"] > _MAX_RENDER_PIXELS:
                        return _abort(f"quarantine:{cid}", f"render cap exceeded {p['file']}")
                    f = Path(p["file"])
                    if not _cache_page_provable(f, doc, p["page"], p["width"], p["height"], ctx=render_ctx):
                        return _abort(f"quarantine:{cid}", f"raster proof failed {p['file']}")
                    # Stat validation immediately before the move.
                    sig = _stat_sig(f)
                    if sig is None or sig["size"] != p["bytes"] or sig["mtime_ns"] != p["mtime_ns"]:
                        return _abort(f"quarantine:{cid}", f"stale plan: file changed at apply time {p['file']}")
                    if not lock.owned():
                        return _abort(f"quarantine:{cid}", "controller lock lost; refusing to continue")
                    try:
                        rec = quarantine_move(
                            f,
                            vault=vault_p,
                            allowed_root=vault_p,
                            operation=f"upgrade_quarantine:{cid}",
                            paper_key=key,
                        )
                    except Exception as exc:  # noqa: BLE001 — data stays in place
                        return _abort(f"quarantine:{cid}:{key}/page_{p['page']:03d}.png", str(exc))
                    if rec is None:
                        return _abort(f"quarantine:{cid}", f"stale plan: target vanished {p['file']}")
                    moved.append(rec)
                    moved_bytes += int(p["bytes"])
            finally:
                if render_ctx is not None:
                    try:
                        render_ctx.close()
                    except Exception:  # noqa: BLE001
                        pass
                try:
                    doc.close()
                except Exception:  # noqa: BLE001
                    pass
    finally:
        lock.release()

    if errors:
        if moved:
            _invalidate_after_partial(engine_p, vault_p, cid, len(moved))
        return {"quarantined": len(moved), "errors": errors, "accounting": _accounting(moved_bytes)}
    # Retain a completed (empty) marker so startup does not rescan every time.
    try:
        from paperforge.core.io import write_json_atomic

        write_json_atomic(
            _state_path(engine_p),
            {
                "schema_version": SCHEMA_VERSION,
                "vault": str(vault_p),
                "generated_at": _utcnow_iso(),
                "completed": True,
                "candidate": None,
                "consumed": cid,
                "quarantined": len(moved),
            },
        )
    except OSError:
        pass
    return {"quarantined": len(moved), "errors": [], "accounting": _accounting(moved_bytes)}

def _load_single_entry(
    engine_p: Path, vault_p: Path, candidate_id: str, key: str, page: int
) -> tuple[dict[str, Any] | None, list[dict[str, Any]], str | None]:
    """Read-only manifest load + candidate-id check + single entry lookup.

    Returns ``(entry, pages, error)``; ``entry`` is None when ``error`` is set.
    Never scans the vault, never locks, never mutates.
    """
    cid = str(candidate_id or "").strip()
    if not cid.startswith(CANDIDATE_ID_PREFIX):
        return None, [], "unknown candidate id"
    if not _state_parent_trusted(engine_p):
        return None, [], "stale plan: state dir untrusted"
    try:
        data = json.loads(_state_path(engine_p).read_text(encoding="utf-8"))
    except (OSError, ValueError, UnicodeDecodeError) as exc:
        return None, [], f"stale plan: cannot load manifest ({exc})"
    if not isinstance(data, dict) or data.get("schema_version") != SCHEMA_VERSION:
        return None, [], "stale plan: incompatible manifest version"
    cand = data.get("candidate")
    if not isinstance(cand, dict) or cand.get("id") != cid:
        return None, [], "stale plan: candidate id mismatch"
    raw_pages = cand.get("papers")
    if not isinstance(raw_pages, list) or not raw_pages:
        return None, [], "stale plan: empty candidate payload"
    if str(data.get("vault") or "") != str(vault_p):
        return None, [], "stale plan: vault mismatch"
    pages: list[dict[str, Any]] = []
    for item in raw_pages:
        norm = _coerce_page_entry(item)
        if norm is None:
            return None, [], "stale plan: corrupt page entry"
        pages.append(norm)
    if _candidate_id(pages) != cid:
        return None, [], "stale plan: candidate payload changed"
    for norm in pages:
        if norm["key"] == key and int(norm["page"]) == int(page):
            return norm, pages, None
    return None, pages, f"stale plan: page not in candidate {key}/page_{int(page):03d}.png"


def preview_page_cache_single(
    vault: Path, engine: Path, candidate_id: str, key: str, page: int
) -> dict[str, Any]:
    """Read-only eligibility preview for one candidate page; never mutates.

    Runs the same gates the apply would enforce (manifest/candidate-id,
    file stat, terminal publish state, PDF stat identity, live PDF
    fingerprint, exact-raster proof, migration-journal protection, and a
    complete fail-closed vault reference scan for this file) and reports
    each check. Takes no lock and moves nothing.
    """
    vault_p = Path(vault).expanduser().resolve()
    engine_p = Path(engine).expanduser()
    checks: dict[str, Any] = {}
    entry, _pages, error = _load_single_entry(engine_p, vault_p, candidate_id, key, page)
    if error is not None or entry is None:
        return {"eligible": False, "entry": None, "checks": checks, "blocker": error}
    ocr_root = _canonical_ocr_root(vault_p)
    if ocr_root is None:
        return {"eligible": False, "entry": None, "checks": checks,
                "blocker": "stale plan: OCR root missing or untrusted"}
    paper_dir = ocr_root / entry["key"]
    if Path(entry["paper_dir"]) != paper_dir or _is_link(paper_dir) or _under_link(paper_dir, vault_p):
        return {"eligible": False, "entry": None, "checks": checks,
                "blocker": "stale plan: paper dir mismatch"}
    expect = paper_dir / "pages" / f"page_{int(entry['page']):03d}.png"
    f = Path(entry["file"])
    if f != expect or f.suffix.lower() != SUPPORTED_SUFFIX or _is_link(f) or _under_link(f, vault_p):
        return {"eligible": False, "entry": None, "checks": checks,
                "blocker": f"unexpected target path {entry['file']}"}
    try:
        f.resolve().relative_to(vault_p)
    except (ValueError, OSError):
        return {"eligible": False, "entry": None, "checks": checks,
                "blocker": f"target escapes vault: {entry['file']}"}
    sig = _stat_sig(f)
    checks["stat"] = sig is not None and sig["size"] == entry["bytes"] and sig["mtime_ns"] == entry["mtime_ns"]
    if not checks["stat"]:
        return {"eligible": False, "entry": dict(entry), "checks": checks,
                "blocker": f"stale plan: file changed {entry['file']}"}
    meta = _read_json(paper_dir / "meta.json", paper_dir)
    checks["publish"] = (
        isinstance(meta, dict)
        and str(meta.get("ocr_status", "") or "").strip().lower() in TERMINAL_STATUS
        and meta.get("ocr_redo") is not True
        and _publish_ok(paper_dir)
    )
    if not checks["publish"]:
        return {"eligible": False, "entry": dict(entry), "checks": checks,
                "blocker": "publish status unverified: meta unreadable, not terminal, pending, or redo requested"}
    pdf = _resolve_pdf(vault_p, _paper_pdf_locator(meta, paper_dir))
    psig = _stat_sig(pdf) if pdf is not None else None
    raw_ver = meta.get("raw_version") if isinstance(meta, dict) else None
    stored_fp = str(raw_ver.get("pdf_fingerprint", "") or "").strip() if isinstance(raw_ver, dict) else ""
    checks["pdf_identity"] = (
        pdf is not None and str(pdf) == entry["pdf"] and stored_fp == entry["pdf_fingerprint"]
        and psig is not None and psig["size"] == entry["pdf_size"] and psig["mtime_ns"] == entry["pdf_mtime_ns"]
        and _sha256_fp(pdf) == stored_fp
    )
    if not checks["pdf_identity"]:
        return {"eligible": False, "entry": dict(entry), "checks": checks,
                "blocker": "stale plan: PDF changed"}
    try:
        import pymupdf

        doc = pymupdf.open(str(pdf))
    except Exception as exc:  # noqa: BLE001
        checks["raster"] = False
        return {"eligible": False, "entry": dict(entry), "checks": checks,
                "blocker": f"PDF open failed: {exc}"}
    try:
        if not 1 <= int(entry["page"]) <= len(doc):
            checks["raster"] = False
            return {"eligible": False, "entry": dict(entry), "checks": checks,
                    "blocker": "stale plan: page out of range"}
        if int(entry["width"]) * int(entry["height"]) > _MAX_RENDER_PIXELS:
            checks["raster"] = False
            return {"eligible": False, "entry": dict(entry), "checks": checks,
                    "blocker": f"render cap exceeded {entry['file']}"}
        checks["raster"] = bool(_cache_page_provable(
            f, doc, int(entry["page"]), int(entry["width"]), int(entry["height"])))
    finally:
        try:
            doc.close()
        except Exception:  # noqa: BLE001
            pass
    if not checks["raster"]:
        return {"eligible": False, "entry": dict(entry), "checks": checks,
                "blocker": f"raster proof failed {entry['file']}"}
    blocker = _protection_blocker(vault_p)
    checks["protection"] = blocker
    if blocker is not None:
        return {"eligible": False, "entry": dict(entry), "checks": checks, "blocker": blocker}
    holder = _live_reference_holder(vault_p, [entry])
    checks["references"] = holder
    if holder is not None:
        return {"eligible": False, "entry": dict(entry), "checks": checks,
                "blocker": f"stale plan: live reference ({holder})"}
    checks["controller_lock_free"] = not (ocr_root / "controller.lock").exists()
    return {"eligible": True, "entry": dict(entry), "checks": checks, "blocker": None}


def quarantine_page_cache_single(vault: Path, engine: Path, candidate_id: str, key: str, page: int) -> dict:
    """Quarantine exactly one candidate page via trash; same shape as bulk.

    The presented id must match the recomputed manifest id over *all*
    pages; only the requested ``(key, page)`` entry moves. Vault and OCR
    controller locks, the complete reference scan, and the exact-raster
    proof all still apply. After a clean single move the cached selection
    is invalidated so the remainder recomputes via ``refresh`` (never
    re-advertising the page already in trash).
    """
    from paperforge.services.vault_engine import VaultOperationLock

    try:
        with VaultOperationLock(vault, operation="page-cache-quarantine", timeout=0.0, create_dir=False):
            return _quarantine_page_cache_single_locked(vault, engine, candidate_id, key, page)
    except (OSError, RuntimeError) as exc:
        message = str(exc)
        if "blocked by active" in message.lower():
            message = f"vault operation active; default retain ({message})"
        return {"quarantined": 0, "errors": [{"step": "quarantine", "error": message}], "accounting": _accounting(0)}


def _quarantine_page_cache_single_locked(
    vault: Path, engine: Path, candidate_id: str, key: str, page: int
) -> dict:
    errors: list[dict[str, str]] = []
    vault_p = Path(vault).expanduser().resolve()
    engine_p = Path(engine).expanduser()

    def _fail(step: str, error: str) -> dict:
        errors.append({"step": step, "error": error})
        return {"quarantined": 0, "errors": errors, "accounting": _accounting(0)}

    entry, _pages, load_error = _load_single_entry(
        engine_p, vault_p, candidate_id, str(key), int(page))
    cid = str(candidate_id or "").strip()
    if load_error is not None or entry is None:
        return _fail(f"quarantine:{cid or 'missing'}", load_error or "stale plan: page not in candidate")
    ocr_root = _canonical_ocr_root(vault_p)
    if ocr_root is None:
        return _fail(f"quarantine:{cid}", "stale plan: OCR root missing or untrusted")
    # Phase 1: read-only revalidation of the single target, no lock yet.
    paper_dir = ocr_root / entry["key"]
    if Path(entry["paper_dir"]) != paper_dir or _is_link(paper_dir) or _under_link(paper_dir, vault_p):
        return _fail(f"quarantine:{cid}", "stale plan: paper dir mismatch")
    expect = paper_dir / "pages" / f"page_{int(entry['page']):03d}.png"
    f = Path(entry["file"])
    if f != expect or f.suffix.lower() != SUPPORTED_SUFFIX:
        return _fail(f"quarantine:{cid}", f"unexpected target path {entry['file']}")
    if _is_link(f) or _under_link(f, vault_p):
        return _fail(f"quarantine:{cid}", f"refusing linked path {entry['file']}")
    try:
        f.resolve().relative_to(vault_p)
    except ValueError:
        return _fail(f"quarantine:{cid}", f"target escapes vault: {entry['file']}")
    except OSError:
        return _fail(f"quarantine:{cid}", f"stale plan: cannot resolve {entry['file']}")
    sig = _stat_sig(f)
    if sig is None or sig["size"] != entry["bytes"] or sig["mtime_ns"] != entry["mtime_ns"]:
        return _fail(f"quarantine:{cid}", f"stale plan: file changed {entry['file']}")
    meta = _read_json(paper_dir / "meta.json", paper_dir)
    if not isinstance(meta, dict) or str(meta.get("ocr_status", "") or "").strip().lower() not in TERMINAL_STATUS:
        return _fail(f"quarantine:{cid}", "publish status unverified: meta unreadable or not terminal")
    if meta.get("ocr_redo") is True or not _publish_ok(paper_dir):
        return _fail(f"quarantine:{cid}", "publish status unverified: pending, unpublished, or redo requested")
    pdf = _resolve_pdf(vault_p, _paper_pdf_locator(meta, paper_dir))
    if pdf is None:
        return _fail(f"quarantine:{cid}", "stale plan: PDF locator unavailable")
    psig = _stat_sig(pdf)
    raw_ver = meta.get("raw_version")
    stored_fp = str(raw_ver.get("pdf_fingerprint", "") or "").strip() if isinstance(raw_ver, dict) else ""
    if psig is None or not isinstance(stored_fp, str) or not stored_fp.startswith("sha256:"):
        return _fail(f"quarantine:{cid}", "stale plan: PDF identity unavailable")
    if (str(pdf) != entry["pdf"] or stored_fp != entry["pdf_fingerprint"]
            or psig["size"] != entry["pdf_size"] or psig["mtime_ns"] != entry["pdf_mtime_ns"]):
        return _fail(f"quarantine:{cid}", "stale plan: PDF changed")
    blocker = _protection_blocker(vault_p)
    if blocker is not None:
        return _fail(f"quarantine:{cid}", blocker)
    holder = _live_reference_holder(vault_p, [entry])
    if holder is not None:
        return _fail(f"quarantine:{cid}", f"stale plan: live reference ({holder})")
    # Phase 2: exclusive controller lock, then single PDF handle + raster proof.
    try:
        lock = _OcrControllerLock(ocr_root)
        lock.acquire()
    except RuntimeError as exc:
        return _fail(f"quarantine:{cid}", str(exc))
    moved: list[dict[str, Any]] = []
    moved_bytes = 0

    def _abort(step: str, error: str) -> dict:
        errors.append({"step": step, "error": error})
        return {"quarantined": len(moved), "errors": errors, "accounting": _accounting(moved_bytes)}
    try:
        blocker = _protection_blocker(vault_p)
        if blocker is not None:
            try:
                return _abort(f"quarantine:{cid}", blocker)
            finally:
                lock.release()
        holder = _live_reference_holder(vault_p, [entry])
        if holder is not None:
            try:
                return _abort(f"quarantine:{cid}", f"stale plan: live reference ({holder})")
            finally:
                lock.release()
        if not lock.owned():
            try:
                return _abort(f"quarantine:{cid}", "controller lock lost; refusing to continue")
            finally:
                lock.release()
        from paperforge.services.vault_engine import quarantine_move

        paper_dir = ocr_root / entry["key"]
        meta = _read_json(paper_dir / "meta.json", paper_dir)
        if not isinstance(meta, dict):
            try:
                return _abort(f"quarantine:{cid}", "publish status unverified at apply time")
            finally:
                lock.release()
        if str(meta.get("ocr_status", "") or "").strip().lower() not in TERMINAL_STATUS:
            try:
                return _abort(f"quarantine:{cid}", "publish status unverified at apply time")
            finally:
                lock.release()
        if meta.get("ocr_redo") is True or not _publish_ok(paper_dir):
            try:
                return _abort(f"quarantine:{cid}", "publish status unverified at apply time")
            finally:
                lock.release()
        pdf = _resolve_pdf(vault_p, _paper_pdf_locator(meta, paper_dir))
        if pdf is None or str(pdf) != entry["pdf"]:
            try:
                return _abort(f"quarantine:{cid}", "stale plan: PDF changed at apply time")
            finally:
                lock.release()
        live_fp = _sha256_fp(pdf)
        raw_ver = meta.get("raw_version")
        current_fp = str(raw_ver.get("pdf_fingerprint", "") or "").strip() if isinstance(raw_ver, dict) else ""
        if not current_fp or live_fp != current_fp or live_fp != entry["pdf_fingerprint"]:
            try:
                return _abort(f"quarantine:{cid}", "stale plan: PDF changed at apply time")
            finally:
                lock.release()
        try:
            import pymupdf

            doc = pymupdf.open(str(pdf))
        except Exception as exc:  # noqa: BLE001
            try:
                return _abort(f"quarantine:{cid}", f"PDF open failed at apply time: {exc}")
            finally:
                lock.release()
        try:
            if not lock.owned():
                return _abort(f"quarantine:{cid}", "controller lock lost; refusing to continue")
            if not 1 <= int(entry["page"]) <= len(doc):
                return _abort(f"quarantine:{cid}", "stale plan: page out of range")
            if int(entry["width"]) * int(entry["height"]) > _MAX_RENDER_PIXELS:
                return _abort(f"quarantine:{cid}", f"render cap exceeded {entry['file']}")
            target = Path(entry["file"])
            if not _cache_page_provable(
                    target, doc, int(entry["page"]), int(entry["width"]), int(entry["height"])):
                return _abort(f"quarantine:{cid}", f"raster proof failed {entry['file']}")
            sig = _stat_sig(target)
            if sig is None or sig["size"] != entry["bytes"] or sig["mtime_ns"] != entry["mtime_ns"]:
                return _abort(f"quarantine:{cid}", f"stale plan: file changed at apply time {entry['file']}")
            if not lock.owned():
                return _abort(f"quarantine:{cid}", "controller lock lost; refusing to continue")
            try:
                rec = quarantine_move(
                    target,
                    vault=vault_p,
                    allowed_root=vault_p,
                    operation=f"upgrade_quarantine:{cid}",
                    paper_key=str(entry["key"]),
                )
            except Exception as exc:  # noqa: BLE001 — data stays in place
                return _abort(f"quarantine:{cid}:{entry['key']}/page_{int(entry['page']):03d}.png", str(exc))
            if rec is None:
                return _abort(f"quarantine:{cid}", f"stale plan: target vanished {entry['file']}")
            moved.append(rec)
            moved_bytes += int(entry["bytes"])
        finally:
            try:
                doc.close()
            except Exception:  # noqa: BLE001
                pass
    finally:
        lock.release()
    if errors:
        return {"quarantined": len(moved), "errors": errors, "accounting": _accounting(moved_bytes)}
    # One page of a larger selection moved: invalidate so the remainder
    # recomputes via refresh instead of re-advertising the trashed page.
    _invalidate_after_partial(engine_p, vault_p, cid, len(moved))
    return {"quarantined": len(moved), "errors": [], "accounting": _accounting(moved_bytes)}
