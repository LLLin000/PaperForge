"""Packaging, lockfile hash, fail-closed download, and CI workflow tests for ``paperforge-ocr``."""

from __future__ import annotations

import hashlib
import io
import json
import re
import zipfile
from pathlib import Path
from typing import Any

import pytest
import tomllib
import yaml

from paperforge import runtime_installer, runtime_uv
from paperforge.core.versioning import compute_deps_lock_hash
from paperforge.integrations.pfocr import load_ocr_engine_lock

_REPO_ROOT = Path(__file__).resolve().parent.parent
_LOCK_PATH = _REPO_ROOT / "paperforge" / "integrations" / "pfocr" / "ocr-engine.lock.json"
_PYPROJECT_PATH = _REPO_ROOT / "pyproject.toml"
_PUBLISH_YML_PATH = _REPO_ROOT / ".github" / "workflows" / "publish.yml"


def _make_valid_wheel_bytes(pkg_name: str = "paperforge_ocr", version: str = "0.1.0") -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr(f"{pkg_name}/__init__.py", f'__version__ = "{version}"\n'.encode())
        zf.writestr(
            f"{pkg_name}-{version}.dist-info/METADATA",
            f"Metadata-Version: 2.1\nName: {pkg_name}\nVersion: {version}\n".encode(),
        )
    return buf.getvalue()


class _FakeResponse:
    def __init__(self, data: bytes) -> None:
        self._data = data

    def read(self) -> bytes:
        return self._data

    def __enter__(self) -> _FakeResponse:
        return self

    def __exit__(self, *_args: Any) -> bool:
        return False


# ---------------------------------------------------------------------------
# 1. Lockfile, pyproject.toml, and depsLockHash Contract
# ---------------------------------------------------------------------------


def test_ocr_engine_lockfile_and_pyproject_contract() -> None:
    lock = json.loads(_LOCK_PATH.read_text(encoding="utf-8"))
    assert lock == load_ocr_engine_lock()

    assert lock["package"] == "paperforge-ocr"
    assert lock["compat_protocol"] == "v2"
    assert isinstance(lock["version"], str) and lock["version"].strip()
    assert re.fullmatch(r"[0-9a-f]{40}", str(lock["commit_sha"]))
    assert re.fullmatch(r"[0-9a-f]{64}", str(lock["wheel_sha256"]))
    wheel_filename = str(lock["wheel_filename"])
    assert wheel_filename.endswith(".whl")
    assert "/" not in wheel_filename and "\\" not in wheel_filename and ".." not in wheel_filename
    assert wheel_filename.startswith(f"paperforge_ocr-{lock['version']}-")

    pyproject = tomllib.loads(_PYPROJECT_PATH.read_text(encoding="utf-8"))
    pkg_data = pyproject["tool"]["setuptools"]["package-data"]["paperforge"]
    assert "integrations/pfocr/*.json" in pkg_data
    opt_deps = pyproject["project"]["optional-dependencies"]
    assert any(str(dep).startswith("pypdfium2>=5.0") for dep in opt_deps["vector"])
    assert any(str(dep).startswith("pypdfium2>=5.0") for dep in opt_deps["ocr-arbiter"])


def test_compute_deps_lock_hash_tracks_ocr_lock_version_and_sha256(tmp_path: Path) -> None:
    pyproject_copy = tmp_path / "pyproject.toml"
    pyproject_copy.write_text(_PYPROJECT_PATH.read_text(encoding="utf-8"), encoding="utf-8")

    base_lock = json.loads(_LOCK_PATH.read_text(encoding="utf-8"))
    lock_copy = tmp_path / "ocr-engine.lock.json"
    lock_copy.write_text(json.dumps(base_lock, indent=2), encoding="utf-8")

    baseline_hash = compute_deps_lock_hash(pyproject_copy, ocr_lock_path=lock_copy)
    assert re.fullmatch(r"[0-9a-f]{16}", baseline_hash)
    assert baseline_hash == compute_deps_lock_hash(_PYPROJECT_PATH, ocr_lock_path=_LOCK_PATH)

    # Non-artifact metadata changes must leave depsLockHash invariant
    invariant_lock = dict(base_lock)
    invariant_lock["commit_sha"] = "0" * 40
    invariant_lock["tag"] = "v9.9.9"
    invariant_lock["model_bundle_version"] = "other-bundle"
    lock_copy.write_text(json.dumps(invariant_lock, indent=2), encoding="utf-8")
    assert compute_deps_lock_hash(pyproject_copy, ocr_lock_path=lock_copy) == baseline_hash

    # wheel_sha256 bump must invalidate depsLockHash
    bumped_sha_lock = dict(base_lock)
    bumped_sha_lock["wheel_sha256"] = "a" * 64
    lock_copy.write_text(json.dumps(bumped_sha_lock, indent=2), encoding="utf-8")
    bumped_sha_hash = compute_deps_lock_hash(pyproject_copy, ocr_lock_path=lock_copy)
    assert re.fullmatch(r"[0-9a-f]{16}", bumped_sha_hash)
    assert bumped_sha_hash != baseline_hash

    # version bump must also invalidate depsLockHash
    bumped_ver_lock = dict(base_lock)
    bumped_ver_lock["version"] = "0.2.0"
    lock_copy.write_text(json.dumps(bumped_ver_lock, indent=2), encoding="utf-8")
    bumped_ver_hash = compute_deps_lock_hash(pyproject_copy, ocr_lock_path=lock_copy)
    assert bumped_ver_hash != baseline_hash


# ---------------------------------------------------------------------------
# 2. Companion Wheel Download Fail-Closed & Cache-Hit Tests
# ---------------------------------------------------------------------------


def test_release_companion_wheel_urls_and_safety() -> None:
    urls = runtime_uv.release_companion_wheel_urls("2.0.18", "paperforge_ocr-0.1.0-py3-none-any.whl")
    assert urls == [
        "https://github.com/LLLin000/PaperForge/releases/download/2.0.18/paperforge_ocr-0.1.0-py3-none-any.whl",
        "https://ghfast.top/https://github.com/LLLin000/PaperForge/releases/download/2.0.18/paperforge_ocr-0.1.0-py3-none-any.whl",
    ]
    assert runtime_uv.release_companion_wheel_urls("2.0.18", "../evil.whl") == []
    assert runtime_uv.release_companion_wheel_urls("2.0.18", "nested/evil.whl") == []
    assert runtime_uv.release_companion_wheel_urls("2.0.18", "evil.tar.gz") == []
    assert runtime_uv.release_companion_wheel_urls("", "paperforge_ocr-0.1.0-py3-none-any.whl") == []


def test_download_companion_release_wheel_verified_and_zero_network_cache_hit(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    wheel_name = "paperforge_ocr-0.1.0-py3-none-any.whl"
    good_whl = _make_valid_wheel_bytes()
    good_sha = hashlib.sha256(good_whl).hexdigest()
    requested_urls: list[str] = []

    def _fake_urlopen(req: Any, timeout: int = 45) -> _FakeResponse:
        url = req.full_url if hasattr(req, "full_url") else str(req)
        requested_urls.append(url)
        if url.endswith("/checksums.txt"):
            assert url.startswith("https://github.com/")
            return _FakeResponse(f"{good_sha}  {wheel_name}\n".encode())
        if url.startswith("https://github.com/"):
            return _FakeResponse(good_whl)
        return _FakeResponse(b"unexpected-mirror")

    monkeypatch.setattr(runtime_uv.urllib.request, "urlopen", _fake_urlopen)
    wheel_dir = tmp_path / "wheels"
    result = runtime_uv.download_companion_release_wheel(
        "2.0.18",
        wheel_name,
        wheel_dir,
        expected_sha256=good_sha,
    )
    assert result == wheel_dir / wheel_name
    assert result.is_file()
    assert result.read_bytes() == good_whl
    assert any(u.endswith("/checksums.txt") for u in requested_urls)

    # Second call with matching expected_sha256 must hit local cache with ZERO network calls
    def _fail_on_network(*_args: Any, **_kwargs: Any) -> _FakeResponse:
        raise AssertionError("Expected zero-network cache hit for verified companion wheel")

    monkeypatch.setattr(runtime_uv.urllib.request, "urlopen", _fail_on_network)
    cached = runtime_uv.download_companion_release_wheel(
        "2.0.18",
        wheel_name,
        wheel_dir,
        expected_sha256=good_sha,
    )
    assert cached == wheel_dir / wheel_name


@pytest.mark.parametrize("failure_mode", ["tampered_bytes", "checksums_mismatch", "missing_entry", "corrupt_zip"])
def test_download_companion_release_wheel_fails_closed(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    failure_mode: str,
) -> None:
    wheel_name = "paperforge_ocr-0.1.0-py3-none-any.whl"
    good_whl = _make_valid_wheel_bytes()
    good_sha = hashlib.sha256(good_whl).hexdigest()
    non_zip = b"not-a-valid-zip-archive"
    non_zip_sha = hashlib.sha256(non_zip).hexdigest()

    def _fake_urlopen(req: Any, timeout: int = 45) -> _FakeResponse:
        url = req.full_url if hasattr(req, "full_url") else str(req)
        if url.endswith("/checksums.txt"):
            if failure_mode == "missing_entry":
                return _FakeResponse(f"{good_sha}  paperforge-2.0.18-py3-none-any.whl\n".encode())
            if failure_mode == "checksums_mismatch":
                return _FakeResponse(f"{'f' * 64}  {wheel_name}\n".encode())
            if failure_mode == "corrupt_zip":
                return _FakeResponse(f"{non_zip_sha}  {wheel_name}\n".encode())
            return _FakeResponse(f"{good_sha}  {wheel_name}\n".encode())
        if failure_mode == "tampered_bytes":
            return _FakeResponse(good_whl + b"tampered")
        if failure_mode == "corrupt_zip":
            return _FakeResponse(non_zip)
        return _FakeResponse(good_whl)

    monkeypatch.setattr(runtime_uv.urllib.request, "urlopen", _fake_urlopen)
    wheel_dir = tmp_path / "wheels"
    pinned = non_zip_sha if failure_mode == "corrupt_zip" else good_sha
    res = runtime_uv.download_companion_release_wheel(
        "2.0.18",
        wheel_name,
        wheel_dir,
        expected_sha256=pinned,
    )
    assert res is None
    assert not (wheel_dir / wheel_name).exists()
    assert not (wheel_dir / f"{wheel_name}.tmp").exists()


def test_download_companion_release_wheel_rejects_bad_expected_sha_without_network(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        runtime_uv.urllib.request,
        "urlopen",
        lambda *_a, **_kw: pytest.fail("should not hit network for invalid expected_sha256 or filename"),
    )
    assert (
        runtime_uv.download_companion_release_wheel(
            "2.0.18",
            "paperforge_ocr-0.1.0-py3-none-any.whl",
            tmp_path,
            expected_sha256="short-bad-sha",
        )
        is None
    )
    assert (
        runtime_uv.download_companion_release_wheel(
            "2.0.18",
            "../evil.whl",
            tmp_path,
            expected_sha256="a" * 64,
        )
        is None
    )


def test_runtime_installer_local_companion_wheel_and_pointer_version(tmp_path: Path) -> None:
    lock = load_ocr_engine_lock()
    wheel_filename = lock["wheel_filename"]
    local_dir = tmp_path / "dist"
    local_dir.mkdir(parents=True)
    pf_wheel = local_dir / "paperforge-2.0.18-py3-none-any.whl"
    pf_wheel.write_bytes(_make_valid_wheel_bytes("paperforge", "2.0.18"))
    ocr_sibling = local_dir / wheel_filename
    ocr_sibling.write_bytes(b"wrong-bytes")

    # Sibling with wrong SHA-256 must fail closed
    resolved, find_links = runtime_installer._resolve_companion_wheel(
        "2.0.18",
        tmp_path,
        local_wheel=pf_wheel,
        should_fetch_release_wheels=False,
    )
    assert resolved is None and find_links is None

    # Pointer atomic update records ocr_engine_version
    home_dir = tmp_path / "home"
    ptr_file = runtime_installer.pointer_path(home_dir)
    ptr_file.parent.mkdir(parents=True, exist_ok=True)
    ptr_file.write_text(json.dumps({"paperforge_version": "2.0.18"}), encoding="utf-8")
    runtime_installer._record_pointer_ocr_engine_version(home_dir, "0.1.0")
    updated = json.loads(ptr_file.read_text(encoding="utf-8"))
    assert updated["ocr_engine_version"] == "0.1.0"
    assert updated["paperforge_version"] == "2.0.18"


# ---------------------------------------------------------------------------
# 3. Publish Workflow YAML Validation
# ---------------------------------------------------------------------------


def test_publish_workflow_gate3_bundles_and_verifies_companion_wheel() -> None:
    workflow = yaml.safe_load(_PUBLISH_YML_PATH.read_text(encoding="utf-8"))
    steps = workflow["jobs"]["stage-candidate"]["steps"]
    by_name = {step.get("name"): step for step in steps if isinstance(step, dict) and step.get("name")}

    stage_step = by_name.get("Stage companion paperforge-ocr wheel")
    assert stage_step is not None, "Missing companion wheel staging step in publish.yml"
    stage_run = str(stage_step["run"])
    assert "paperforge/integrations/pfocr/ocr-engine.lock.json" in stage_run
    assert "build_release_wheel.py" in stage_run
    assert "ACTUAL_SHA" in stage_run and "EXPECTED_SHA" in stage_run
    assert "exit 1" in stage_run

    verify_step = by_name.get("Verify wheel hygiene and vector stack")
    assert verify_step is not None, "Missing Gate 3 wheel hygiene verification step in publish.yml"
    verify_run = str(verify_step["run"])
    assert 'WHEEL="$(ls dist/paperforge-*.whl | head -1)"' in verify_run
    assert 'OCR_WHEEL="$(ls dist/paperforge_ocr-*.whl | head -1)"' in verify_run
    assert '"paperforge/integrations/pfocr/ocr-engine.lock.json"' in verify_run
    assert '"${WHEEL}[vector]" "${OCR_WHEEL}"' in verify_run
    assert "python -I -c" in verify_run
    assert "import paperforge, paperforge_ocr" in verify_run


def test_publish_requires_desktop_verification_of_staged_assets() -> None:
    jobs = yaml.safe_load(_PUBLISH_YML_PATH.read_text(encoding="utf-8"))["jobs"]
    assert "stage-candidate" in jobs["candidate-desktop"]["needs"]
    assert "candidate-desktop" in jobs["publish"]["needs"]
    for job in ("candidate-desktop", "publish"):
        downloads = [
            step.get("with", {}).get("name")
            for step in jobs[job]["steps"]
            if "actions/download-artifact@" in step.get("uses", "")
        ]
        assert "paperforge-release-candidate" in downloads


def test_pfocr_engine_and_installer_import_when_paperforge_ocr_missing() -> None:
    """Importing pfocr.engine or runtime_installer must never crash if paperforge_ocr is absent."""
    import subprocess
    import sys

    script = """
import sys
from importlib.abc import MetaPathFinder

class _BlockPfocrFinder(MetaPathFinder):
    def find_spec(self, fullname, path=None, target=None):
        if fullname == "paperforge_ocr" or fullname.startswith("paperforge_ocr."):
            raise ModuleNotFoundError("No module named 'paperforge_ocr'")
        return None

sys.meta_path.insert(0, _BlockPfocrFinder())

from paperforge.integrations.pfocr.engine import (
    is_pfocr_available,
    load_ocr_engine_lock,
    resolve_ocr_engine,
)
import paperforge.core.versioning
import paperforge.runtime_installer

assert is_pfocr_available() is False
assert resolve_ocr_engine() == "legacy"
assert load_ocr_engine_lock()["package"] == "paperforge-ocr"
"""
    proc = subprocess.run(
        [sys.executable, "-c", script],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, f"stderr:\n{proc.stderr}\nstdout:\n{proc.stdout}"


def test_resolve_companion_wheel_uses_verified_cache_when_offline(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import hashlib
    import zipfile

    from paperforge import runtime_installer
    from paperforge.runtime_uv import uv_wheel_cache_dir

    runtime_dir = tmp_path / "runtime"
    wheel_cache = uv_wheel_cache_dir(runtime_dir)
    wheel_cache.mkdir(parents=True, exist_ok=True)
    cached_whl = wheel_cache / "paperforge_ocr-0.1.1-py3-none-any.whl"
    with zipfile.ZipFile(cached_whl, "w") as zf:
        zf.writestr("paperforge_ocr/__init__.py", "__version__ = '0.1.1'\n")
    expected_sha = hashlib.sha256(cached_whl.read_bytes()).hexdigest()

    monkeypatch.setattr(
        runtime_installer,
        "_safe_load_ocr_lock",
        lambda: {"wheel_filename": cached_whl.name, "wheel_sha256": expected_sha},
    )

    whl, fl = runtime_installer._resolve_companion_wheel(
        "2.0.19",
        runtime_dir,
        local_wheel=None,
        should_fetch_release_wheels=False,
    )
    assert whl == cached_whl
    assert fl == wheel_cache

    # Corrupt cache fails closed (rejected)
    cached_whl.write_bytes(b"tampered")
    whl_bad, fl_bad = runtime_installer._resolve_companion_wheel(
        "2.0.19",
        runtime_dir,
        local_wheel=None,
        should_fetch_release_wheels=False,
    )
    assert (whl_bad, fl_bad) == (None, None)
