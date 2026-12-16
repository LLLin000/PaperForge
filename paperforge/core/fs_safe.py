"""Filesystem traversal helpers resilient to Windows reserved names and OS quirks."""

from __future__ import annotations

import contextlib
import gc
import os
import stat
import time
from pathlib import Path

_WIN_RESERVED_NAMES = frozenset(
    {
        "con",
        "prn",
        "aux",
        "nul",
        *(f"com{i}" for i in range(1, 10)),
        *(f"lpt{i}" for i in range(1, 10)),
    }
)

DEFAULT_SKIP_DIRS = frozenset({".obsidian", ".trash", ".git", "node_modules"})
LITERATURE_SKIP_DIRS = DEFAULT_SKIP_DIRS | frozenset({"assets", "ai", "render", "figures", "tables"})

# Windows reparse-point & cloud-placeholder constants.
# OneDrive Files On-Demand and iCloud Drive set FILE_ATTRIBUTE_REPARSE_POINT
# (0x0400) with IO_REPARSE_TAG_CLOUD_* (0x9000001A..0x9000F01A) on ordinary
# user folders/files — checking st_reparse_tag ensures ONLY true symlinks and
# NTFS directory junctions are treated as symlinks/junctions.
FILE_ATTRIBUTE_REPARSE_POINT = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x0400)
IO_REPARSE_TAG_MOUNT_POINT = getattr(stat, "IO_REPARSE_TAG_MOUNT_POINT", 0xA0000003)
IO_REPARSE_TAG_SYMLINK = getattr(stat, "IO_REPARSE_TAG_SYMLINK", 0xA000000C)
_SYMLINK_OR_JUNCTION_REPARSE_TAGS = frozenset(
    {IO_REPARSE_TAG_SYMLINK, IO_REPARSE_TAG_MOUNT_POINT}
)
FILE_ATTRIBUTE_OFFLINE = 0x00001000
FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS = 0x00400000
_CLOUD_PLACEHOLDER_ATTRS = FILE_ATTRIBUTE_OFFLINE | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS


def stat_is_symlink_or_junction(st: os.stat_result) -> bool:
    """Return True if *st* (from ``os.lstat`` or ``DirEntry.stat(follow_symlinks=False)``)
    represents a POSIX symlink, Windows symlink, or Windows NTFS junction/mount point.

    OneDrive Files On-Demand / iCloud Drive cloud reparse points carry
    ``FILE_ATTRIBUTE_REPARSE_POINT`` with ``IO_REPARSE_TAG_CLOUD_*`` and return ``False``.
    """
    if stat.S_ISLNK(st.st_mode):
        return True
    attrs = getattr(st, "st_file_attributes", 0)
    if attrs & FILE_ATTRIBUTE_REPARSE_POINT:
        tag = getattr(st, "st_reparse_tag", 0)
        return tag in _SYMLINK_OR_JUNCTION_REPARSE_TAGS
    return False


def is_symlink_or_junction(path: Path) -> bool:
    """Return True if *path* is a symlink or Windows NTFS junction (never OneDrive cloud folders)."""
    try:
        st = os.lstat(path)
    except OSError:
        return False
    return stat_is_symlink_or_junction(st)


def stat_is_cloud_placeholder(st: os.stat_result) -> bool:
    """Return True if *st* indicates an unhydrated cloud-only file placeholder (OneDrive/iCloud)."""
    attrs = getattr(st, "st_file_attributes", 0)
    return bool(attrs & _CLOUD_PLACEHOLDER_ATTRS)


def is_cloud_placeholder(path: Path) -> bool:
    """Return True if *path* is an unhydrated cloud-only placeholder (avoids blocking hydration)."""
    try:
        st = os.lstat(path)
    except OSError:
        return False
    return stat_is_cloud_placeholder(st)


def chunked_io_map(
    fn,
    items,
    *,
    chunk_size: int = 64,
    max_workers: int | None = None,
    min_parallel: int = 64,
) -> list:
    """Apply *fn* over *items* using chunk-batched threads to avoid per-file GIL contention."""
    seq = list(items)
    if not seq:
        return []
    if len(seq) < min_parallel:
        return [fn(item) for item in seq]
    from concurrent.futures import ThreadPoolExecutor

    step = max(1, int(chunk_size))
    chunks = [seq[i : i + step] for i in range(0, len(seq), step)]
    workers = min(max_workers or adaptive_io_workers(), len(chunks))

    def _run_chunk(batch: list) -> list:
        return [fn(item) for item in batch]

    out: list = []
    with ThreadPoolExecutor(max_workers=workers) as pool:
        for part in pool.map(_run_chunk, chunks):
            out.extend(part)
    return out


def adaptive_io_workers(default_cap: int = 8) -> int:
    """Return a gentle bounded I/O worker count for cold file scans.

    Respects ``PAPERFORGE_IO_WORKERS`` (clamped to ``1..16``) and otherwise
    scales conservatively with CPU count (capped at *default_cap*) so low-spec
    laptops, HDDs, and cloud-synced drives are never saturated.
    """
    raw = os.environ.get("PAPERFORGE_IO_WORKERS", "").strip()
    if raw:
        try:
            return max(1, min(16, int(raw)))
        except ValueError:
            pass
    cpus = os.cpu_count() or 4
    return min(default_cap, max(2, cpus))


def is_windows_reserved_name(name: str) -> bool:
    """Return True if *name* matches a Windows DOS reserved device name (e.g. ``nul``, ``CON.txt``)."""
    cleaned = str(name or "").rstrip(". ").strip()
    if not cleaned:
        return False
    stem = cleaned.split(".", 1)[0].lower()
    return stem in _WIN_RESERVED_NAMES


def safe_is_dir(path: Path) -> bool:
    """Return True if *path* is an existing directory, guarding Windows reserved names and OSError."""
    if is_windows_reserved_name(path.name):
        return False
    try:
        return path.is_dir()
    except OSError:
        return False


def safe_is_file(path: Path) -> bool:
    """Return True if *path* is an existing regular file, guarding Windows reserved names and OSError."""
    if is_windows_reserved_name(path.name):
        return False
    try:
        return path.is_file()
    except OSError:
        return False


def safe_iterdir(path: Path) -> list[Path]:
    """List direct child Paths of *path* sorted by name, skipping Windows reserved names and OSError."""
    if is_windows_reserved_name(path.name):
        return []
    entries: list[Path] = []
    try:
        with os.scandir(path) as it:
            for entry in it:
                if is_windows_reserved_name(entry.name):
                    continue
                entries.append(Path(entry.path))
    except OSError:
        return []
    entries.sort(key=lambda p: p.name)
    return entries


def safe_rglob(
    root: Path,
    suffix: str = ".md",
    skip_dirs: frozenset[str] = DEFAULT_SKIP_DIRS,
) -> list[Path]:
    """Recursively collect files matching *suffix* under *root*, skipping reserved names and junctions."""
    if not safe_is_dir(root):
        return []
    norm_suffix = suffix.lower()
    matched: list[Path] = []
    try:
        for dirpath_str, dirnames, filenames in os.walk(str(root), followlinks=False):
            kept_dirs = [
                d
                for d in sorted(dirnames)
                if d not in skip_dirs and not is_windows_reserved_name(d)
            ]
            dirnames[:] = kept_dirs
            base = Path(dirpath_str)
            for fname in sorted(filenames):
                if is_windows_reserved_name(fname):
                    continue
                if norm_suffix and not fname.lower().endswith(norm_suffix):
                    continue
                matched.append(base / fname)
    except OSError:
        return sorted(matched)
    matched.sort()
    return matched


def clear_readonly_best_effort(path: Path) -> None:
    """Clear read-only bit best-effort while preserving POSIX directory execute/traverse bits."""
    with contextlib.suppress(OSError):
        cur_mode = os.stat(str(path)).st_mode
        add_bits = stat.S_IWUSR | stat.S_IRUSR | (stat.S_IXUSR if stat.S_ISDIR(cur_mode) else 0)
        os.chmod(str(path), stat.S_IMODE(cur_mode) | add_bits)


def try_atomic_dir_rename(
    src_dir: Path,
    dst_dir: Path,
    *,
    retries: int = 4,
    delay_sec: float = 0.2,
) -> bool:
    """Attempt an atomic O(1) directory rename without ever calling ``shutil.move``.

    Never falls back to ``copytree`` + ``rmtree`` and never nests ``src_dir`` inside an
    already-existing ``dst_dir``; returning ``False`` signals the caller to handle conflicts.
    """
    for attempt in range(max(1, retries)):
        if dst_dir.exists():
            return False
        try:
            os.rename(str(src_dir), str(dst_dir))
            return True
        except FileExistsError:
            return False
        except PermissionError:
            clear_readonly_best_effort(src_dir)
            if attempt + 1 >= max(1, retries):
                return False
            gc.collect()
            time.sleep(delay_sec)
        except OSError:
            return False
    return False
