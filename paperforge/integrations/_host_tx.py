"""Lightweight host-side transaction, staging, and SDK Protocol 0.1.0 error helpers.

Shared by PaperForge external engine/runtime integrations (starting with
``paperforge.integrations.pfocr``). Intentionally keeps top-level imports to
the Python standard library so importing ``paperforge.integrations`` never
pulls heavy ML/PDF dependencies or creates module-graph cycles.
"""

from __future__ import annotations

import contextlib
import errno
import shutil
import tempfile
from collections.abc import Sequence
from pathlib import Path

SDK_PROTOCOL_VERSION: str = "0.1.0"

SDK_ERROR_CODES: frozenset[str] = frozenset(
    {
        "invalid_input",
        "unsupported",
        "not_installed",
        "not_found",
        "permission_denied",
        "auth_missing",
        "config_error",
        "provider_error",
        "rate_limited",
        "timeout",
        "network_error",
        "verification_failed",
        "cancelled",
        "internal",
    }
)

_NETWORK_ERRNOS: frozenset[int] = frozenset(
    code
    for name in (
        "ENETUNREACH",
        "EHOSTUNREACH",
        "ECONNREFUSED",
        "ECONNRESET",
        "ECONNABORTED",
        "ENETDOWN",
        "ENETRESET",
        "EHOSTDOWN",
        "EPIPE",
    )
    if (code := getattr(errno, name, None)) is not None
)

_MESSAGE_CLASSIFIERS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("rate_limited", ("rate limited", "rate limit", "rate_limited", "http 429", "too many requests")),
    ("timeout", ("timeout", "timed out", "http 408", "http 504")),
    (
        "auth_missing",
        (
            "auth error",
            "auth_missing",
            "http 401",
            "http 403",
            "requires a token",
            "api key is missing",
            "missing api key",
            "unauthorized",
        ),
    ),
    ("config_error", ("config error", "config_error", "invalid config")),
    ("permission_denied", ("permission denied", "permission_denied")),
    (
        "network_error",
        (
            "network error",
            "network_error",
            "http error",
            "connection refused",
            "connection reset",
            "http 500",
            "http 502",
            "http 503",
            "http 529",
        ),
    ),
    (
        "verification_failed",
        (
            "verification failed",
            "verification_failed",
            "verify_rejected",
            "consistency check failed",
            "inconsistent bundle",
            "validation failed",
            "validation_failed",
        ),
    ),
    (
        "not_installed",
        ("no module named", "modulenotfounderror", "not installed", "not_installed", "not importable"),
    ),
    ("invalid_input", ("invalid input", "invalid_input", "not a readable pdf")),
    ("unsupported", ("unsupported", "not supported")),
    ("cancelled", ("cancelled", "canceled")),
    ("provider_error", ("provider error", "provider_error")),
    ("not_found", ("not found", "not_found", "no such file")),
)


def require_free_space(
    path: Path,
    *,
    required_bytes: int = 0,
    headroom_bytes: int | None = None,
) -> None:
    """Fail closed with ENOSPC before any write (StorageGuard contract)."""
    from paperforge.core.io import require_free_space as _core_require_free_space

    if headroom_bytes is None:
        _core_require_free_space(path, required_bytes=required_bytes)
    else:
        _core_require_free_space(
            path,
            required_bytes=required_bytes,
            headroom_bytes=headroom_bytes,
        )


def discard_temp_dir(path: Path) -> None:
    """Best-effort cleanup for disposable temp staging/backup directories."""
    with contextlib.suppress(OSError):
        shutil.rmtree(path)


def unused_sibling(parent: Path, prefix: str) -> Path:
    """Return a non-existent sibling path (stage/backup bundle) under *parent*."""
    p = Path(tempfile.mkdtemp(dir=parent, prefix=prefix))
    p.rmdir()
    return p


class FileSnapshot:
    """Byte copies of a few live files, restored if a gated commit fails."""

    def __init__(self, paths: Sequence[Path], *, prefix: str = ".pf-snap-") -> None:
        self._entries: list[tuple[Path, Path | None]] = []
        self._dir: Path | None = None
        for i, raw_path in enumerate(paths):
            p = Path(raw_path)
            if p.is_file():
                if self._dir is None:
                    self._dir = Path(tempfile.mkdtemp(dir=p.parent, prefix=prefix))
                dest = self._dir / str(i)
                shutil.copy2(p, dest)
                self._entries.append((p, dest))
            else:
                self._entries.append((p, None))

    def restore(self) -> None:
        """Restore snapshotted files and unlink files that did not exist beforehand."""
        for p, dest in self._entries:
            if dest is None:
                p.unlink(missing_ok=True)
            else:
                p.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(dest, p)

    def discard(self) -> None:
        """Remove the temporary snapshot directory if one was created."""
        if self._dir is not None:
            discard_temp_dir(self._dir)
            self._dir = None


def _classify_exception(exc: BaseException, seen: set[int]) -> str:
    if id(exc) in seen:
        return "internal"
    seen.add(id(exc))

    for attr in ("sdk_error_code", "error_code"):
        explicit = getattr(exc, attr, None)
        if isinstance(explicit, str) and explicit in SDK_ERROR_CODES:
            return explicit

    mro_names = {cls.__name__ for cls in type(exc).__mro__}
    if isinstance(exc, KeyboardInterrupt) or "CancelledError" in mro_names:
        return "cancelled"
    if isinstance(exc, TimeoutError):
        return "timeout"
    if isinstance(exc, PermissionError):
        return "permission_denied"
    if isinstance(exc, FileNotFoundError):
        return "not_found"
    if isinstance(exc, ModuleNotFoundError):
        return "not_installed"
    if isinstance(exc, NotImplementedError):
        return "unsupported"
    if isinstance(exc, ConnectionError):
        return "network_error"

    if isinstance(exc, OSError) and exc.errno is not None:
        if exc.errno == errno.ENOENT:
            return "not_found"
        if exc.errno in (errno.EACCES, errno.EPERM):
            return "permission_denied"
        if exc.errno == errno.ETIMEDOUT:
            return "timeout"
        if exc.errno in _NETWORK_ERRNOS:
            return "network_error"

    if "BundleCorruptionError" in mro_names:
        return "verification_failed"
    if "JSONDecodeError" in mro_names:
        return "internal"

    message = str(exc).lower()
    if message:
        for code, needles in _MESSAGE_CLASSIFIERS:
            if any(needle in message for needle in needles):
                return code

    if isinstance(exc, ImportError):
        return "not_installed"
    if isinstance(exc, (ValueError, TypeError)):
        return "invalid_input"
    if isinstance(exc, OSError) and exc.errno == errno.EINVAL:
        return "invalid_input"

    if exc.__cause__ is not None:
        cause_code = _classify_exception(exc.__cause__, seen)
        if cause_code != "internal":
            return cause_code

    return "internal"


def classify_exception_to_sdk_error_code(exc: BaseException) -> str:
    """Map a Python exception into the canonical SDK Protocol 0.1.0 error vocabulary."""
    return _classify_exception(exc, set())


__all__ = [
    "FileSnapshot",
    "SDK_ERROR_CODES",
    "SDK_PROTOCOL_VERSION",
    "classify_exception_to_sdk_error_code",
    "discard_temp_dir",
    "require_free_space",
    "unused_sibling",
]
