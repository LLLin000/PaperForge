"""Crash-safe atomic file I/O, CAS guards, and tolerant JSONL readers."""

from __future__ import annotations

import errno
import hashlib
import json
import logging
import os
import secrets
import shutil
import time
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)
_IS_WINDOWS = os.name == "nt"


class CASConflictError(OSError):
    """Raised when a target file changed on disk between read and atomic write."""


def _atomic_replace_with_retry(tmp_path: Path, dst_path: Path, retries: int = 4) -> None:
    """Replace *dst_path* with *tmp_path*, retrying transient Windows AV/indexer locks."""
    for attempt in range(retries):
        try:
            os.replace(str(tmp_path), str(dst_path))
            return
        except PermissionError:
            if attempt >= retries - 1:
                raise
            time.sleep(0.015 * (attempt + 1))


MIN_FREE_SPACE_HEADROOM_BYTES = 4 * 1024 * 1024
"""Minimum free-space reserve kept by ``require_free_space`` (4 MiB).

Sized to one SQLite WAL autocheckpoint cycle (1000 pages x 4 KiB) plus
write slack, so a bulk write admitted by the guard does not immediately
ENOSPC on its first WAL flush. Rust mirrors this exact threshold.
"""


def require_free_space(
    path: Path,
    *,
    required_bytes: int = 0,
    headroom_bytes: int = MIN_FREE_SPACE_HEADROOM_BYTES,
) -> None:
    """Raise ``OSError(ENOSPC)`` if *path*'s volume has less than *required_bytes* free.

    *path* need not exist: the nearest existing ancestor (or the file's
    parent when *path* itself exists as a file) determines the volume.
    This is the write-before-space guard for bulk migration/index/embedding
    writes — callers pass the bytes about to be written so a full disk
    fails before any file is touched, never mid-write.
    """
    target = Path(path)
    anchor = target
    while not anchor.exists():
        parent = anchor.parent
        if parent == anchor:
            break
        anchor = parent
    if anchor.is_file():
        anchor = anchor.parent
    free = int(shutil.disk_usage(str(anchor)).free)
    required = max(int(required_bytes), 0) + max(int(headroom_bytes), 0)
    if required > free:
        raise OSError(
            errno.ENOSPC,
            f"No space left on device: need {required} bytes, only {free} bytes free",
            str(target),
        )


def read_json(path: Path) -> Any:
    """Read and parse a JSON file."""
    return json.loads(path.read_text(encoding="utf-8"))


def _open_atomic_temp(path: Path) -> tuple[int, Path]:
    """Create a unique sibling temp file via ``os.open`` (thread-safe, no ``os.umask()`` race).

    Opening with mode ``0o666`` lets the OS kernel apply the process umask
    atomically on POSIX without ever mutating global umask state.
    """
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0)
    pid = os.getpid()
    for _ in range(32):
        tmp_path = path.parent / f".{path.name}.{pid}.{secrets.token_hex(6)}.tmp"
        try:
            fd = os.open(str(tmp_path), flags, 0o666)
            return fd, tmp_path
        except FileExistsError:
            continue
    raise OSError(errno.EEXIST, "Failed to allocate unique atomic temp filename", str(path))


def _preserve_or_default_posix_mode(tmp_path: Path, dst_path: Path) -> None:
    """Preserve existing POSIX mode via ``os.chmod`` without touching process-global ``os.umask()``."""
    if _IS_WINDOWS:
        return
    try:
        if dst_path.exists():
            mode = dst_path.stat().st_mode & 0o777
            os.chmod(tmp_path, mode)
    except OSError:
        pass


def write_text_atomic(path: Path, text: str, *, newline: str | None = None) -> None:
    """Write text atomically (random sibling temp + fsync + POSIX mode + replace)."""
    path = Path(path)
    # headroom_bytes=0: tiny config/journal writes must land whenever the
    # payload itself fits, so recovery/unlock is never sealed by the reserve.
    require_free_space(path, required_bytes=len(text.encode("utf-8")), headroom_bytes=0)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_path = _open_atomic_temp(path)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline=newline) as fh:
            fh.write(text)
            fh.flush()
            os.fsync(fh.fileno())
        _preserve_or_default_posix_mode(tmp_path, path)
        _atomic_replace_with_retry(tmp_path, path)
    except BaseException:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def write_bytes_atomic(path: Path, data: bytes) -> None:
    """Write raw bytes atomically (random sibling temp + fsync + POSIX mode + replace)."""
    path = Path(path)
    require_free_space(path, required_bytes=len(data), headroom_bytes=0)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_path = _open_atomic_temp(path)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        _preserve_or_default_posix_mode(tmp_path, path)
        _atomic_replace_with_retry(tmp_path, path)
    except BaseException:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def write_text_cas(
    path: Path,
    text: str,
    *,
    expected_sha256: str | None = None,
    newline: str | None = None,
) -> None:
    """Atomically write *text* only if *path*'s current SHA-256 matches *expected_sha256*."""
    path = Path(path)
    if expected_sha256 is not None and path.is_file():
        current_sha = hashlib.sha256(path.read_bytes()).hexdigest()
        if current_sha != expected_sha256:
            raise CASConflictError(
                f"Concurrent modification detected on {path.name}; refusing to overwrite user edits."
            )
    write_text_atomic(path, text, newline=newline)


def write_json_atomic(path: Path, data: Any) -> None:
    """Serialize *data* as JSON and write atomically with fsync."""
    payload = json.dumps(data, ensure_ascii=False, indent=2)
    write_text_atomic(path, payload)


def write_json(path: Path, data: Any) -> None:
    """Write data as JSON atomically, creating parent directories as needed."""
    write_json_atomic(path, data)


def read_jsonl(path: Path, *, strict: bool = False) -> list[dict]:
    """Read newline-delimited JSON, isolating truncated crash lines unless *strict* is True."""
    if not path.exists():
        return []
    rows: list[dict] = []
    with open(path, encoding="utf-8", errors="replace") as f:
        for line_no, raw in enumerate(f, 1):
            line = raw.strip()
            if not line:
                continue
            try:
                parsed = json.loads(line)
                if isinstance(parsed, dict):
                    rows.append(parsed)
                elif strict:
                    raise ValueError(f"Expected JSON object on line {line_no} of {path}")
            except json.JSONDecodeError:
                if strict:
                    raise
                logger.warning("Skipping malformed JSONL line %d in %s", line_no, path)
    return rows


def read_stdin_utf8() -> str:
    """Read piped stdin deterministically as UTF-8 (ignoring Windows ACP/GBK codepage defaults)."""
    import sys

    buf = getattr(sys.stdin, "buffer", None)
    if buf is not None:
        return buf.read().decode("utf-8-sig")
    return sys.stdin.read()
