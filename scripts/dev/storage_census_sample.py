"""W0 storage census sampler: size-stratified Zstd benchmark over OCR artifacts.

Read-only. Never writes into the vault/engine. Stdlib only; ``zstandard``
or ``compression.zstd`` is used opportunistically and reported as
unavailable when neither imports.

Import-only: the parent CLI drives this via :func:`sample_census`.
"""

from __future__ import annotations

import hashlib
import io
import json
import os
import stat
import time
from contextlib import contextmanager
from pathlib import Path

TARGETS = (
    "json/result.json",
    "canonical/blocks.raw.jsonl",
    "structure/blocks.structured.jsonl",
)

# Identical text-stream settings for the plaintext and Zstd parse paths:
# strict UTF-8, no silent replacement.
_TEXT_KW: dict[str, Any] = {"encoding": "utf-8", "errors": "strict"}


def _load_zstd() -> dict[str, Any]:
    """Probe for a usable Zstd backend. Never raises."""
    try:
        import zstandard as _z  # type: ignore[import-not-found]

        return {"available": True, "backend": "zstandard",
                "detail": f"zstandard {getattr(_z, '__version__', '?')}"}
    except Exception:
        pass
    try:
        import compression.zstd as _s  # type: ignore[import-not-found]

        return {"available": True, "backend": "compression.zstd",
                "detail": f"stdlib compression.zstd (zstd {getattr(_s, 'zstd_version', lambda: '?')()})"}
    except Exception as exc:
        return {"available": False, "backend": None,
                "detail": f"unavailable: no zstandard package, stdlib compression.zstd missing ({exc})"}


def _compress(data: bytes, level: int, backend: str) -> bytes:
    if backend == "zstandard":
        import zstandard as _z

        return _z.ZstdCompressor(level=level).compress(data)
    import compression.zstd as _s

    return _s.compress(data, level=level)


@contextmanager
def _zstd_text_stream(blob: bytes, backend: str):
    """Yield a strict-UTF-8 text stream over a Zstd blob (streaming read)."""
    if backend == "zstandard":
        import zstandard as _z

        with _z.ZstdDecompressor().stream_reader(io.BytesIO(blob)) as raw:
            with io.TextIOWrapper(raw, **_TEXT_KW) as fh:
                yield fh
        return
    import compression.zstd as _s

    with _s.open(io.BytesIO(blob), "rt", **_TEXT_KW) as fh:
        yield fh


_REPARSE = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)


def _has_reparse(path: Path) -> bool:
    """True if path itself is a symlink or junction (lstat, never follows)."""
    try:
        st = os.lstat(path)
    except OSError:
        return False
    if os.name == "nt":
        return bool(getattr(st, "st_file_attributes", 0) & _REPARSE)
    return stat.S_ISLNK(st.st_mode)


def _under_link(path: Path, stop: Path) -> bool:
    """True if path or any component strictly below stop is a link/junction."""
    cur = path
    while cur != stop and cur.parent != cur:
        if _has_reparse(cur):
            return True
        cur = cur.parent
    return False


def _resolve_ocr_root(engine: Path) -> Path | None:
    engine = Path(engine).expanduser()
    if (engine / "ocr").is_dir():
        return engine / "ocr"
    if (engine / ".paperforge" / "ocr").is_dir():
        return engine / ".paperforge" / "ocr"
    if engine.is_dir() and engine.name == "ocr":
        return engine
    return None


def _count_rows(lines) -> tuple[int, int]:
    rows, bad = 0, 0
    for line in lines:
        if not line.strip():
            continue
        rows += 1
        try:
            json.loads(line)
        except Exception:
            bad += 1
    return rows, bad


def _parse_plaintext(data: bytes, is_jsonl: bool) -> dict[str, Any]:
    """Parse from the shared in-memory buffer (no extra disk I/O)."""
    t0 = time.perf_counter()
    try:
        text = io.TextIOWrapper(io.BytesIO(data), **_TEXT_KW).read()
    except Exception as exc:
        return {"ok": False, "rows": None, "bad_rows": 0,
                "seconds": time.perf_counter() - t0,
                "error": f"{type(exc).__name__}: {exc}"}
    secs = time.perf_counter() - t0
    if not is_jsonl:
        try:
            json.loads(text)
            return {"ok": True, "rows": None, "bad_rows": 0, "seconds": secs}
        except Exception as exc:
            return {"ok": False, "rows": None, "bad_rows": 1, "seconds": secs,
                    "error": f"{type(exc).__name__}: {exc}"}
    rows, bad = _count_rows(text.splitlines())
    return {"ok": True, "rows": rows, "bad_rows": bad, "seconds": secs}


def _parse_zstd(blob: bytes, backend: str, is_jsonl: bool) -> dict[str, Any]:
    """Parse via a streaming Zstd reader under identical text settings."""
    t0 = time.perf_counter()
    try:
        with _zstd_text_stream(blob, backend) as fh:
            text = fh.read()
    except Exception as exc:
        return {"ok": False, "rows": None, "bad_rows": 0,
                "seconds": time.perf_counter() - t0,
                "error": f"{type(exc).__name__}: {exc}"}
    secs = time.perf_counter() - t0
    if not is_jsonl:
        try:
            json.loads(text)
            return {"ok": True, "rows": None, "bad_rows": 0, "seconds": secs}
        except Exception as exc:
            return {"ok": False, "rows": None, "bad_rows": 1, "seconds": secs,
                    "error": f"{type(exc).__name__}: {exc}"}
    rows, bad = _count_rows(text.splitlines())
    return {"ok": True, "rows": rows, "bad_rows": bad, "seconds": secs}


def _strip_model(data: bytes) -> dict[str, Any]:
    """Model size of blocks.structured.jsonl without the raw_observation key."""
    stripped, rows, with_key = 0, 0, 0
    for line in data.splitlines():
        if not line.strip():
            continue
        try:
            row = json.loads(line)
        except Exception:
            continue
        if not isinstance(row, dict):
            continue
        rows += 1
        if "raw_observation" in row:
            with_key += 1
            row = {k: v for k, v in row.items() if k != "raw_observation"}
        stripped += len((json.dumps(row, ensure_ascii=False) + "\n").encode("utf-8"))
    return {"rows": rows, "rows_with_raw_observation": with_key, "stripped_bytes": stripped}


def _bench_artifact(path: Path, data: bytes, zstd_info: dict[str, Any]) -> dict[str, Any]:
    n = len(data)
    out: dict[str, Any] = {"present": True, "original_bytes": n,
                            "sha256": "sha256:" + hashlib.sha256(data).hexdigest()}
    is_jsonl = path.suffix == ".jsonl"
    out["parse_plaintext"] = _parse_plaintext(data, is_jsonl)
    out["raw_observation_strip"] = (
        _strip_model(data) if path.name == "blocks.structured.jsonl" else None)
    if not zstd_info["available"]:
        out["zstd"] = {"ok": False, "reason": zstd_info["detail"],
                       "l3": None, "l6": None, "parse_zstd_stream": None}
        return out
    backend = zstd_info["backend"]
    levels: dict[str, Any] = {}
    blob3: bytes | None = None
    for level in (3, 6):
        t0 = time.perf_counter()
        try:
            blob = _compress(data, level, backend)
            if level == 3:
                blob3 = blob
            levels[f"l{level}"] = {"bytes": len(blob), "seconds": time.perf_counter() - t0,
                                   "ratio": (len(blob) / n) if n else 0.0}
        except Exception as exc:
            levels[f"l{level}"] = {"bytes": None, "seconds": time.perf_counter() - t0,
                                   "ratio": None, "error": f"{type(exc).__name__}: {exc}"}
    stream = _parse_zstd(blob3, backend, is_jsonl) if blob3 is not None else None
    out["zstd"] = {"ok": True, "backend": backend, **levels, "parse_zstd_stream": stream}
    return out


def _scan_papers(ocr_root: Path) -> tuple[list[dict[str, Any]], list[str], list[str]]:
    papers, skipped, errors = [], [], []
    try:
        children = sorted(ocr_root.iterdir(), key=lambda p: p.name)
    except OSError as exc:
        errors.append(f"{ocr_root.name}/<listdir: {type(exc).__name__}: {exc}>")
        return papers, skipped, errors
    for child in children:
        try:
            if _under_link(child, ocr_root):
                skipped.append(child.name + "/")
                continue
            if not child.is_dir():
                continue
            present: dict[str, Path] = {}
            for target in TARGETS:
                p = child / target
                if _under_link(p, ocr_root):
                    skipped.append(f"{child.name}/{target}")
                    continue
                try:
                    if p.is_file():
                        present[target] = p
                except OSError as exc:
                    errors.append(f"{child.name}/{target}: {type(exc).__name__}: {exc}")
            if not present:
                continue
            papers.append({"key": child.name,
                           "total_bytes": sum(p.stat().st_size for p in present.values()),
                           "present": sorted(present)})
        except OSError as exc:
            errors.append(f"{child.name}/: {type(exc).__name__}: {exc}")
    papers.sort(key=lambda r: (r["total_bytes"], r["key"]))
    return papers, skipped, errors


def _empty_totals() -> dict[str, Any]:
    return {"papers": 0, "artifacts_present": 0, "artifacts_error": 0,
            "original_bytes": 0,
            "zstd_l3_bytes": None, "zstd_l6_bytes": None,
            "zstd_l3_unmeasured": {"artifacts": 0, "original_bytes": 0},
            "zstd_l6_unmeasured": {"artifacts": 0, "original_bytes": 0},
            "stripped_bytes": 0}


def _unavailable(engine: Path, reason: str, want: int,
                 zstd_info: dict[str, Any]) -> dict[str, Any]:
    return {"engine": str(engine), "ocr_root": None, "available": False,
            "reason": reason, "sample_size_requested": want,
            "papers_scanned": 0, "papers_eligible": 0, "sampled_keys": [],
            "skipped_symlinks": [], "skipped_errors": [],
            "strata": {"method": "evenly-spaced ranks over size-sorted eligible papers",
                       "count": 0},
            "zstd": zstd_info, "papers": [], "totals": _empty_totals()}


def sample_census(engine: Path | str, sample_size: int = 50) -> dict[str, Any]:
    """Size-stratified Zstd census over a sample of papers. Read-only.

    ``engine`` is the ``.paperforge`` engine dir (or vault root, or the
    ``ocr`` dir itself). Papers holding at least one of result.json /
    blocks.raw.jsonl / blocks.structured.jsonl are size-sorted and sampled
    at evenly spaced ranks so small/medium/large papers are all covered;
    ``sample_size=1`` yields the median paper. Symlinks/junctions are
    skipped and reported. A missing OCR root yields a structured
    unavailable report instead of raising.
    """
    # Explicitly resolve the user-supplied root once: it is exempt from
    # link checks, everything at or below the resolved OCR root is not.
    base = Path(os.path.realpath(os.path.expanduser(engine)))
    want = max(0, int(sample_size))
    zstd_info = _load_zstd()
    ocr_root = _resolve_ocr_root(base)
    if ocr_root is None:
        return _unavailable(base, f"no OCR root under engine: {base}", want, zstd_info)
    if ocr_root != base and _under_link(ocr_root, base):
        return _unavailable(base, f"OCR root is a symlink/junction: {ocr_root}",
                            want, zstd_info)
    papers, skipped, scan_errors = _scan_papers(ocr_root)
    n = len(papers)
    if want == 0 or n == 0:
        idxs: list[int] = []
    elif want == 1:
        idxs = [n // 2]
    elif want >= n:
        idxs = list(range(n))
    else:
        idxs = sorted({round(i * (n - 1) / (want - 1)) for i in range(want)})
    rows: list[dict[str, Any]] = []
    read_errors: list[str] = []
    for entry in [papers[i] for i in idxs]:
        paper_dir = ocr_root / entry["key"]
        artifacts = {}
        for target in TARGETS:
            p = paper_dir / target
            if _under_link(p, ocr_root) or not p.is_file():
                artifacts[target] = {"present": False}
                continue
            try:
                artifacts[target] = _bench_artifact(p, p.read_bytes(), zstd_info)
            except OSError as exc:
                artifacts[target] = {"present": False,
                                     "error": f"{type(exc).__name__}: {exc}"}
                read_errors.append(f"{entry['key']}/{target}: {type(exc).__name__}: {exc}")
        rows.append({"key": entry["key"], "total_bytes": entry["total_bytes"],
                     "present": entry["present"], "artifacts": artifacts})
    totals = _empty_totals()
    totals["papers"] = len(rows)
    l3_sum, l6_sum = 0, 0
    l3_ok, l6_ok = False, False
    for row in rows:
        for art in row["artifacts"].values():
            if not art.get("present") or art.get("original_bytes") is None:
                if "error" in art:
                    totals["artifacts_error"] += 1
                continue
            size = art["original_bytes"]
            totals["artifacts_present"] += 1
            totals["original_bytes"] += size
            z = art.get("zstd") or {}
            for lvl, mkey in (("l3", "zstd_l3_unmeasured"), ("l6", "zstd_l6_unmeasured")):
                cell = z.get(lvl) or {}
                if cell.get("bytes") is not None:
                    if lvl == "l3":
                        l3_sum += cell["bytes"]
                        l3_ok = True
                    else:
                        l6_sum += cell["bytes"]
                        l6_ok = True
                else:
                    totals[mkey]["artifacts"] += 1
                    totals[mkey]["original_bytes"] += size
            strip = art.get("raw_observation_strip") or {}
            totals["stripped_bytes"] += strip.get("stripped_bytes", 0)
    if l3_ok:
        totals["zstd_l3_bytes"] = l3_sum
    if l6_ok:
        totals["zstd_l6_bytes"] = l6_sum
    return {"engine": str(base), "ocr_root": str(ocr_root), "available": True,
            "sample_size_requested": want, "papers_scanned": n,
            "papers_eligible": n, "sampled_keys": [r["key"] for r in rows],
            "skipped_symlinks": skipped, "skipped_errors": scan_errors + read_errors,
            "strata": {"method": "evenly-spaced ranks over size-sorted eligible papers",
                       "count": len(rows)},
            "zstd": zstd_info, "papers": rows, "totals": totals}
