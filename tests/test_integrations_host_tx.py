"""Unit tests for ``paperforge.integrations._host_tx`` and public re-exports."""

from __future__ import annotations

import asyncio
import concurrent.futures
import errno
import json
import subprocess
import sys
from pathlib import Path

import pytest

from paperforge.integrations import (
    SDK_ERROR_CODES,
    SDK_PROTOCOL_VERSION,
    FileSnapshot,
    classify_exception_to_sdk_error_code,
    discard_temp_dir,
    require_free_space,
    unused_sibling,
)
from paperforge.integrations import _host_tx

REPO_ROOT = Path(__file__).resolve().parent.parent

EXPECTED_SDK_ERROR_CODES = {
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


class _CustomSdkError(Exception):
    def __init__(self, message: str, *, sdk_error_code: str | None = None) -> None:
        super().__init__(message)
        self.sdk_error_code = sdk_error_code


class BundleCorruptionError(Exception):
    """Local stand-in matching paperforge_ocr's BundleCorruptionError class name."""


def test_sdk_protocol_constants() -> None:
    assert SDK_PROTOCOL_VERSION == "0.1.0"
    assert SDK_ERROR_CODES == frozenset(EXPECTED_SDK_ERROR_CODES)
    assert _host_tx.SDK_PROTOCOL_VERSION == SDK_PROTOCOL_VERSION
    assert _host_tx.SDK_ERROR_CODES == SDK_ERROR_CODES


def test_file_snapshot_restores_existing_and_unlinks_new_files(tmp_path: Path) -> None:
    existing = tmp_path / "meta.json"
    existing.write_bytes(b'{"version": 1}\n')
    absent = tmp_path / "nested" / "created_later.json"
    still_absent = tmp_path / "never_created.json"

    snap = FileSnapshot([existing, absent, still_absent], prefix=".pf-test-snap-")
    snap_dirs = list(tmp_path.glob(".pf-test-snap-*"))
    assert len(snap_dirs) == 1
    assert snap_dirs[0].is_dir()

    # Mutate live state: overwrite existing, create absent file.
    existing.write_bytes(b'{"version": 2, "corrupt": true}\n')
    absent.parent.mkdir(parents=True, exist_ok=True)
    absent.write_text("should be removed on restore", encoding="utf-8")

    snap.restore()

    assert existing.read_bytes() == b'{"version": 1}\n'
    assert not absent.exists()
    assert not still_absent.exists()

    snap.discard()
    assert not list(tmp_path.glob(".pf-test-snap-*"))
    # Idempotent discard after cleanup.
    snap.discard()


def test_file_snapshot_restores_deleted_file_and_parent(tmp_path: Path) -> None:
    sub = tmp_path / "sub"
    sub.mkdir()
    target = sub / "state.txt"
    target.write_text("original-payload", encoding="utf-8")

    snap = FileSnapshot([target])
    target.unlink()
    assert not target.exists()

    snap.restore()
    assert target.read_text(encoding="utf-8") == "original-payload"

    snap.discard()
    assert not list(sub.glob(".pf-snap-*"))


def test_file_snapshot_only_absent_files_creates_no_temp_dir(tmp_path: Path) -> None:
    new_file = tmp_path / "fresh.txt"
    snap = FileSnapshot([new_file], prefix=".pf-empty-snap-")
    assert not list(tmp_path.glob(".pf-empty-snap-*"))

    new_file.write_text("ephemeral", encoding="utf-8")
    snap.restore()
    assert not new_file.exists()

    snap.discard()
    assert not list(tmp_path.glob(".pf-empty-snap-*"))


def test_unused_sibling_returns_unique_nonexistent_paths(tmp_path: Path) -> None:
    first = unused_sibling(tmp_path, ".stage-")
    second = unused_sibling(tmp_path, ".stage-")

    assert first.parent == tmp_path
    assert second.parent == tmp_path
    assert first.name.startswith(".stage-")
    assert second.name.startswith(".stage-")
    assert not first.exists()
    assert not second.exists()
    assert first != second


def test_discard_temp_dir_removes_tree_and_ignores_missing(tmp_path: Path) -> None:
    tree = tmp_path / "staging"
    nested = tree / "a" / "b"
    nested.mkdir(parents=True)
    (nested / "file.bin").write_bytes(b"1234")

    discard_temp_dir(tree)
    assert not tree.exists()

    # Best-effort: calling again on a missing path must not raise.
    discard_temp_dir(tree)


def test_require_free_space_delegates_and_enforces_enospc(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    require_free_space(tmp_path, required_bytes=0, headroom_bytes=0)

    def _zero_disk_usage(_path: str):
        class _Usage:
            total = 1024
            used = 1024
            free = 0

        return _Usage()

    monkeypatch.setattr("shutil.disk_usage", _zero_disk_usage)
    with pytest.raises(OSError) as exc_info:
        require_free_space(tmp_path)
    assert exc_info.value.errno == errno.ENOSPC


@pytest.mark.parametrize(
    ("exc", "expected"),
    [
        # Direct standard exception types
        (ValueError("bad argument"), "invalid_input"),
        (TypeError("expected path"), "invalid_input"),
        (NotImplementedError("format xyz"), "unsupported"),
        (ModuleNotFoundError("No module named 'paperforge_ocr'"), "not_installed"),
        (ImportError("cannot import symbol"), "not_installed"),
        (FileNotFoundError("missing.pdf"), "not_found"),
        (PermissionError("access denied"), "permission_denied"),
        (TimeoutError("deadline exceeded"), "timeout"),
        (ConnectionRefusedError("localhost:9999"), "network_error"),
        (KeyboardInterrupt(), "cancelled"),
        (asyncio.CancelledError(), "cancelled"),
        (concurrent.futures.CancelledError(), "cancelled"),
        # OSError errno classification
        (OSError(errno.ENOENT, "no such file"), "not_found"),
        (OSError(errno.EACCES, "denied"), "permission_denied"),
        (OSError(errno.ETIMEDOUT, "timed out"), "timeout"),
        (OSError(errno.ECONNREFUSED, "refused"), "network_error"),
        (OSError(errno.EINVAL, "bad arg"), "invalid_input"),
        (OSError(errno.ENOSPC, "No space left on device"), "internal"),
        # Message-based classification aligned with Rust SDK
        (RuntimeError("HTTP 429 Too Many Requests"), "rate_limited"),
        (RuntimeError("Rate limited by upstream"), "rate_limited"),
        (RuntimeError("HTTP 504 Gateway Timeout"), "timeout"),
        (RuntimeError("operation timed out"), "timeout"),
        (RuntimeError("HTTP 401 Unauthorized"), "auth_missing"),
        (RuntimeError("HTTP 403 Forbidden"), "auth_missing"),
        (RuntimeError("API key is missing"), "auth_missing"),
        (RuntimeError("provider requires a token"), "auth_missing"),
        (ValueError("config error: bad model"), "config_error"),
        (RuntimeError("invalid config in TOML"), "config_error"),
        (RuntimeError("Permission denied writing output"), "permission_denied"),
        (RuntimeError("HTTP 502 Bad Gateway"), "network_error"),
        (RuntimeError("network error during upload"), "network_error"),
        (RuntimeError("verification failed for hash"), "verification_failed"),
        (RuntimeError("postprocess validation failed: done_incomplete"), "verification_failed"),
        (RuntimeError("consistency check failed"), "verification_failed"),
        (BundleCorruptionError("corrupt manifest"), "verification_failed"),
        (RuntimeError("invalid input: empty page list"), "invalid_input"),
        (RuntimeError("not a readable PDF"), "invalid_input"),
        (RuntimeError("unsupported operation foo.bar"), "unsupported"),
        (RuntimeError("job cancelled by user"), "cancelled"),
        (RuntimeError("provider error: upstream rejected payload"), "provider_error"),
        (RuntimeError("PDF file not found: paper.pdf"), "not_found"),
        (RuntimeError("No module named 'missing_dep'"), "not_installed"),
        # Explicit attribute override & invalid override fallback
        (_CustomSdkError("anything", sdk_error_code="provider_error"), "provider_error"),
        (_CustomSdkError("anything", sdk_error_code="not_a_real_code"), "internal"),
        # JSONDecodeError and generic fallbacks
        (json.JSONDecodeError("Expecting value", "", 0), "internal"),
        (RuntimeError("unexpected internal bug"), "internal"),
    ],
)
def test_classify_exception_to_sdk_error_code(exc: BaseException, expected: str) -> None:
    code = classify_exception_to_sdk_error_code(exc)
    assert code == expected
    assert code in SDK_ERROR_CODES


def test_classify_exception_follows_chained_cause() -> None:
    try:
        try:
            raise PermissionError("locked file")
        except PermissionError as inner:
            raise RuntimeError("outer wrapper without keywords") from inner
    except RuntimeError as outer:
        assert classify_exception_to_sdk_error_code(outer) == "permission_denied"


def test_integrations_import_stays_lightweight() -> None:
    heavy = ("torch", "chromadb", "pdfplumber", "fitz", "pymupdf", "PIL", "onnxruntime")
    names = ", ".join(repr(m) for m in heavy)
    code = (
        "import sys, paperforge.integrations, paperforge.integrations._host_tx; "
        f"pulled = [m for m in ({names},) if m in sys.modules]; "
        "assert not pulled, f'heavy modules pulled: {pulled}'"
    )
    proc = subprocess.run(
        [sys.executable, "-c", code],
        capture_output=True,
        text=True,
        cwd=REPO_ROOT,
    )
    assert proc.returncode == 0, proc.stderr[-2000:]


def test_pfocr_adapter_keeps_backward_compat_aliases() -> None:
    pytest.importorskip("paperforge_ocr")
    from paperforge.integrations.pfocr import adapter

    assert adapter._FileSnapshot is FileSnapshot
    assert adapter._discard_temp_dir is discard_temp_dir
    assert adapter._unused_sibling is unused_sibling
    assert adapter._require_free_space is require_free_space

