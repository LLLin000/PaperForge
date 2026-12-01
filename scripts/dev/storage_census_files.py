"""Read-only W0 file inventory for a PaperForge engine directory.

Read-only contract: walks ``<engine>`` (e.g. ``<vault>/.paperforge``) with
``os.walk(followlinks=False)``, stats files with ``os.lstat`` (never follows
links), and streams file bytes for hashing. It never writes, deletes, moves,
or compresses anything, and its dedup numbers are a *theoretical*
identical-content saving (``logical - unique``) for capacity planning only --
not a claim that any file is safe to delete or recoverable from elsewhere.

Symlinked and reparse-point files (cloud placeholders, dedup chunks, ...) are
counted in ``skipped`` and never opened, so the census cannot trigger a
hydration/download or follow an escaping link.
"""

from __future__ import annotations

import hashlib
import os
import stat
from pathlib import Path

_CHUNK = 1024 * 1024
_MAX_EXAMPLES = 20
_MAX_GROUPS = 50
_MAX_PATHS_PER_GROUP = 5

_REPARSE_POINT = 0x400  # FILE_ATTRIBUTE_REPARSE_POINT, via lstat st_file_attributes

#: Families whose bytes are hashed for identical-content dedup evidence.
#: versions/backups/bak stay separate families in the report; dedup runs over
#: their union plus the other recovery families.
DEDUP_SCOPE = (
    "ocr.backups",
    "ocr.versions",
    "ocr.bak",
    "global_backups",
    "trash",
    "indexes.recovery",
)

_DIAGNOSTIC_NAMES = frozenset({"document_structure.json", "decision_log.jsonl"})
_STATE_NAMES = frozenset({".state-seq.json", ".daemon-state.json"})


def _is_reparse(st: os.stat_result) -> bool:
    """True for Windows reparse points; always False where unsupported (3.11-safe)."""
    return bool(getattr(st, "st_file_attributes", 0) & _REPARSE_POINT)


def classify_family(rel_posix: str) -> str:
    """Map an engine-relative posix path to a stable family id.

    Only producer-known names and directories map to artifact families;
    everything else falls into ``"unknown"`` so the census always closes.
    Directory routing is case-sensitive; well-known file-name/extension
    identity uses :meth:`str.casefold`.
    """
    parts = rel_posix.split("/")
    if len(parts) == 1:
        if parts[0].casefold() in _STATE_NAMES | {
            "vault-manifest.json", ".migration-journal.json", "ocr_queue.json",
        }:
            return "state"
        return "unknown"
    top, name = parts[0], parts[-1]
    folded = name.casefold()
    if top == "ocr" and len(parts) >= 3:
        if folded in _DIAGNOSTIC_NAMES:
            return "ocr.diagnostics"
        if folded.endswith(".bak"):
            return "ocr.bak"
        sub = parts[2]
        if sub == "pages":
            return "ocr.pages"
        if sub == "backups":
            return "ocr.backups"
        if sub == "versions":
            return "ocr.versions"
        if sub == "json":
            return "ocr.raw_result"
        if sub in ("raw", "metadata"):
            return "ocr.metadata"
        if sub == "canonical":
            return "ocr.canonical"
        if sub == "structure":
            return "ocr.structured"
        if sub == "render":
            return "ocr.render"
        if sub == "index":
            return "ocr.index"
        if sub == "health":
            return "ocr.health"
        if sub == "assets":
            return "ocr.assets"
        if sub == "images":
            return "ocr.images_legacy"
        if len(parts) == 3:
            if folded == "meta.json":
                return "ocr.metadata"
            if folded == "source.pdf":
                return "ocr.source"
            if folded == "fulltext.md":
                return "ocr.render"
        return "unknown"
    if top == "backups":
        return "global_backups"
    if top == "trash":
        return "trash"
    if top in ("state", "logs", "audits", "cache", "methodology", "worker"):
        return top
    if top == "config":
        return "config"
    if top == "exports":
        return "exports"
    if top == "indexes":
        if folded in _STATE_NAMES or folded.endswith(".lock"):
            return "state"
        if ".bak" in folded or "recovery" in folded:
            return "indexes.recovery"
        if folded == "paperforge.db" or folded.startswith("paperforge.db-"):
            return "indexes.sqlite"
        return "indexes.other"
    return "unknown"


def _sig(st: os.stat_result) -> tuple:
    """Census identity: dev/ino + size/mtime/ctime, compared lstat-to-lstat."""
    return (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns)


def _open_sig(st: os.stat_result) -> tuple:
    """Open-handle identity: dev/ino/size/mtime.

    ctime is deliberately excluded here -- on Windows lstat and fstat can
    report different st_ctime_ns for the same untouched file, so a
    cross-API ctime comparison false-positives on replacements that never
    happened. dev/ino/size/mtime still catch swaps, truncations, and edits.
    """
    return (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns)


def files_census(engine: Path) -> dict:
    """Walk *engine* read-only; return a JSON-serializable inventory dict."""
    engine = Path(engine)
    root = str(engine)
    families: dict[str, dict[str, int]] = {}
    unknown_examples: list[str] = []
    error_examples: list[str] = []
    skipped = {"symlinks": 0, "reparse_points": 0, "errors": 0}
    changed: list[str] = []
    scope_files: list[tuple[str, str, tuple]] = []

    def add(family: str, size: int) -> None:
        entry = families.setdefault(family, {"files": 0, "bytes": 0})
        entry["files"] += 1
        entry["bytes"] += size

    def record_error(summary: str) -> None:
        skipped["errors"] += 1
        if len(error_examples) < _MAX_EXAMPLES:
            error_examples.append(summary)

    def onerror(exc: OSError) -> None:
        record_error(f"{exc.filename or '?'}: {exc.strerror or exc}")

    for dirpath, dirnames, filenames in os.walk(root, followlinks=False, onerror=onerror):
        for d in list(dirnames):
            full = os.path.join(dirpath, d)
            try:
                st = os.lstat(full)
            except OSError as exc:
                record_error(f"{os.path.relpath(full, root)}: {exc}")
                dirnames.remove(d)
                continue
            if stat.S_ISLNK(st.st_mode):
                skipped["symlinks"] += 1
            elif _is_reparse(st) or not stat.S_ISDIR(st.st_mode):
                skipped["reparse_points"] += 1
            else:
                continue
            dirnames.remove(d)
        for name in filenames:
            full = os.path.join(dirpath, name)
            try:
                st = os.lstat(full)
            except OSError as exc:
                record_error(f"{os.path.relpath(full, root)}: {exc}")
                continue
            if stat.S_ISLNK(st.st_mode):
                skipped["symlinks"] += 1
                continue
            if not stat.S_ISREG(st.st_mode) or _is_reparse(st):
                skipped["reparse_points"] += 1
                continue
            rel = os.path.relpath(full, root).replace(os.sep, "/")
            family = classify_family(rel)
            add(family, st.st_size)
            if family == "unknown" and len(unknown_examples) < _MAX_EXAMPLES:
                unknown_examples.append(rel)
            if family in DEDUP_SCOPE:
                scope_files.append((rel, family, _sig(st)))

    dedup = _dedup_evidence(root, scope_files, skipped, error_examples, record_error, changed)

    total_files = sum(v["files"] for v in families.values())
    total_bytes = sum(v["bytes"] for v in families.values())
    families.setdefault("unknown", {"files": 0, "bytes": 0})
    unk = families["unknown"]
    return {
        "engine": str(engine),
        "families": dict(sorted(families.items())),
        "totals": {"files": total_files, "bytes": total_bytes},
        "unknown": {"files": unk["files"], "bytes": unk["bytes"], "examples": unknown_examples},
        "skipped": {**skipped, "error_examples": error_examples},
        "changed_during_hash": sorted(changed),
        "dedup": dedup,
        "notes": [
            "read-only inventory: no links followed, no files written, reparse-point files never opened.",
            "dedup savings are theoretical identical-content capacity only; "
            "not a deletion plan and not a recoverability claim.",
            "a file is hashed only if its census lstat identity "
            "(dev/ino/size/mtime/ctime) still matches just before opening, "
            "the open handle resolves to the same dev/ino/size/mtime, and "
            "the handle is unchanged after the last byte; anything else "
            "lands in changed_during_hash and is excluded from dedup evidence.",
        ],
    }


def _dedup_evidence(
    root: str,
    scope_files: list[tuple[str, str, tuple]],
    skipped: dict[str, int],
    error_examples: list[str],
    record_error,
    changed: list[str],
) -> dict:
    by_digest: dict[str, dict] = {}
    fam_digests: dict[str, set[str]] = {}
    fam_logical: dict[str, dict[str, int]] = {}
    hashed = 0
    for rel, family, sig in sorted(scope_files):
        full = os.path.join(root, *rel.split("/"))
        try:
            before = os.lstat(full)
        except OSError as exc:
            record_error(f"{rel}: {exc}")
            continue
        if (
            _sig(before) != sig
            or stat.S_ISLNK(before.st_mode)
            or not stat.S_ISREG(before.st_mode)
            or _is_reparse(before)
        ):
            changed.append(rel)
            continue
        try:
            with open(full, "rb") as f:
                opened = os.fstat(f.fileno())
                if _open_sig(opened) != _open_sig(before):
                    changed.append(rel)
                    continue
                hasher = hashlib.sha256()
                while True:
                    chunk = f.read(_CHUNK)
                    if not chunk:
                        break
                    hasher.update(chunk)
                after = os.fstat(f.fileno())
        except OSError as exc:
            record_error(f"{rel}: {exc}")
            continue
        if _open_sig(after) != _open_sig(opened):
            changed.append(rel)
            continue
        digest = hasher.hexdigest()
        size = after.st_size
        slot = by_digest.setdefault(digest, {"size": size, "paths": [], "families": set()})
        slot["paths"].append(rel)
        slot["families"].add(family)
        fam_digests.setdefault(family, set()).add(digest)
        logical = fam_logical.setdefault(family, {"files": 0, "logical_bytes": 0})
        logical["files"] += 1
        logical["logical_bytes"] += size
        hashed += 1

    logical_bytes = sum(v["size"] * len(v["paths"]) for v in by_digest.values())
    unique_bytes = sum(v["size"] for v in by_digest.values())

    def _wasted(item: tuple[str, dict]) -> tuple[int, str]:
        _digest, entry = item
        return (entry["size"] * (len(entry["paths"]) - 1), _digest)

    groups = [
        {
            "sha256": digest,
            "files": len(v["paths"]),
            "bytes_each": v["size"],
            "families": sorted(v["families"]),
            "examples": v["paths"][:_MAX_PATHS_PER_GROUP],
        }
        for digest, v in sorted(by_digest.items(), key=_wasted, reverse=True)
        if len(v["paths"]) > 1
    ][:_MAX_GROUPS]
    by_family = {}
    for family in DEDUP_SCOPE:
        logical_f = fam_logical.get(family, {"files": 0, "logical_bytes": 0})
        unique_f = sum(by_digest[d]["size"] for d in fam_digests.get(family, ()))
        by_family[family] = {
            "files": logical_f["files"],
            "logical_bytes": logical_f["logical_bytes"],
            "unique_bytes": unique_f,
            "theoretical_savings_bytes": logical_f["logical_bytes"] - unique_f,
        }
    return {
        "scope_families": list(DEDUP_SCOPE),
        "files_hashed": hashed,
        "files_changed": len(changed),
        "logical_files": sum(v["files"] for v in fam_logical.values()),
        "logical_bytes": logical_bytes,
        "unique_files": len(by_digest),
        "unique_bytes": unique_bytes,
        "duplicate_files": sum(len(v["paths"]) - 1 for v in by_digest.values()),
        "theoretical_savings_bytes": logical_bytes - unique_bytes,
        "by_family": by_family,
        "duplicate_groups": groups,
    }
