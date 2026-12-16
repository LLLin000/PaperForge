"""Portable ``uv`` bootstrap, hardlink cache, and standalone Python management.

Keeps ``uv``, managed Python interpreters, the global hardlink wheel/package
cache, and candidate virtual environments strictly under ``runtime_dir`` on the
same filesystem volume so NTFS/APFS/ext4 hardlinks succeed without copying.
"""

from __future__ import annotations

import hashlib
import hmac
import io
import os
import platform
import re
import shutil
import subprocess
import tarfile
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path

PAPERFORGE_GITHUB_REPO = "LLLin000/PaperForge"
PAPERFORGE_RELEASE_MIRROR = "https://ghfast.top"
UV_VERSION = "0.13.9"
UV_RELEASE_BASE = f"https://github.com/astral-sh/uv/releases/download/{UV_VERSION}"
UV_MIRROR_RELEASE_BASES = (
    f"https://ghfast.top/https://github.com/astral-sh/uv/releases/download/{UV_VERSION}",
)
UV_ASSET_SHA256: dict[str, str] = {
    "uv-x86_64-pc-windows-msvc.zip": "edd61f7f5728a56cc62455386661860bdfc7bab65872f39b0c25bdcc1d8e1beb",
    "uv-aarch64-pc-windows-msvc.zip": "72eed595983a4d7d22d79f21065b0f4479cc7e5c7a89104bb410c8f47559a878",
    "uv-x86_64-apple-darwin.tar.gz": "617a3211261b0fc739562f0071aa34e9739797c510208ede8e2977c30903d041",
    "uv-aarch64-apple-darwin.tar.gz": "5aeca67f2283f75235de40d0bd9c0a5bbc5fce23b6d48b3bf9fa1b2db08382ca",
    "uv-x86_64-unknown-linux-gnu.tar.gz": "a7fbaff2b9a271d85c1bdb540941090fd1ce011797b4abeb48e4dcd39c2471d5",
    "uv-aarch64-unknown-linux-gnu.tar.gz": "0797542018e541a9288855df555c8077eed06f7a47d206362030480e8ecc9f3d",
}
UV_PYTHON_MIRROR_DEFAULT = "https://registry.npmmirror.com/-/binary/python-build-standalone"
UV_PYPI_INDEXES = (
    None,  # official PyPI (or env UV_INDEX_URL / PIP_INDEX_URL)
    "https://pypi.tuna.tsinghua.edu.cn/simple",
    "https://mirrors.aliyun.com/pypi/simple",
)


def uv_bin_dir(runtime_dir: Path) -> Path:
    return runtime_dir / "bin"


def uv_cache_dir(runtime_dir: Path) -> Path:
    return runtime_dir / "cache" / "uv"


def uv_python_dir(runtime_dir: Path) -> Path:
    return runtime_dir / "python"


def uv_wheel_cache_dir(runtime_dir: Path) -> Path:
    return runtime_dir / "cache" / "wheels"


def _candidate_release_tags(norm_ver: str) -> list[str]:
    tags = [norm_ver]
    m = re.fullmatch(r"(\d+\.\d+\.\d+)(a|b|rc)(\d+)", norm_ver, re.IGNORECASE)
    if m:
        stage_map = {"a": "alpha", "b": "beta", "rc": "rc"}
        tags.append(f"{m.group(1)}-{stage_map[m.group(2).lower()]}.{int(m.group(3))}")
    return tags


def _normalize_wheel_version(version: str) -> str:
    cleaned = (version or "").strip().lstrip("vV")
    m = re.fullmatch(
        r"(\d+(?:\.\d+)*)[-.]?(alpha|beta|rc|a|b)\.?(\d+)(?:\.post(\d+))?",
        cleaned,
        re.IGNORECASE,
    )
    if m:
        stage = {"alpha": "a", "a": "a", "beta": "b", "b": "b", "rc": "rc"}[m.group(2).lower()]
        post = f".post{int(m.group(4))}" if m.group(4) is not None else ""
        return f"{m.group(1)}{stage}{int(m.group(3))}{post}"
    return cleaned


def _safe_wheel_filename(name: str) -> str | None:
    cleaned = (name or "").strip()
    if (
        not cleaned
        or "/" in cleaned
        or "\\" in cleaned
        or ".." in cleaned
        or not cleaned.endswith(".whl")
    ):
        return None
    return cleaned


def release_wheel_urls(version: str) -> list[str]:
    """Return ordered GitHub Release + mirror wheel URLs for *version*."""
    norm_ver = _normalize_wheel_version(version)

    override = os.environ.get("PAPERFORGE_RELEASE_WHEEL_URL", "").strip()
    if override:
        parsed = urllib.parse.urlparse(override)
        basename = parsed.path.rsplit("/", 1)[-1]
        if parsed.scheme.lower() != "https" or not parsed.netloc or _safe_wheel_filename(basename) is None:
            return []
        return [override]

    wheel_name = f"paperforge-{norm_ver}-py3-none-any.whl"
    urls: list[str] = []
    for tag in _candidate_release_tags(norm_ver):
        direct = f"https://github.com/{PAPERFORGE_GITHUB_REPO}/releases/download/{tag}/{wheel_name}"
        urls.append(direct)
        urls.append(f"{PAPERFORGE_RELEASE_MIRROR}/{direct}")
    return urls


def _parse_checksum_for_asset(checksums_text: str, asset_name: str) -> str | None:
    for raw_line in checksums_text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split(maxsplit=1)
        if len(parts) != 2:
            continue
        digest, fname = parts[0].strip().lower(), parts[1].strip().lstrip("*").lstrip("./")
        if (
            len(digest) == 64
            and all(ch in "0123456789abcdef" for ch in digest)
            and fname.rsplit("/", 1)[-1] == asset_name
        ):
            return digest
    return None


def _is_valid_wheel_bytes(raw_bytes: bytes) -> bool:
    if not raw_bytes:
        return False
    buf = io.BytesIO(raw_bytes)
    if not zipfile.is_zipfile(buf):
        return False
    buf.seek(0)
    try:
        with zipfile.ZipFile(buf) as zf:
            return zf.testzip() is None
    except (zipfile.BadZipFile, OSError):
        return False


def _is_valid_wheel_file(path: Path) -> bool:
    if not path.is_file() or path.stat().st_size == 0 or not zipfile.is_zipfile(path):
        return False
    try:
        with zipfile.ZipFile(path) as zf:
            return zf.testzip() is None
    except (zipfile.BadZipFile, OSError):
        return False


def _fetch_official_release_checksum(
    norm_ver: str, wheel_name: str, *, timeout: int = 45
) -> str | None:
    """Fetch SHA-256 for *wheel_name* ONLY from authoritative GitHub Release ``checksums.txt``."""
    for tag in _candidate_release_tags(norm_ver):
        url = f"https://github.com/{PAPERFORGE_GITHUB_REPO}/releases/download/{tag}/checksums.txt"
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "PaperForge-Installer/2.1"})
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                text = resp.read().decode("utf-8", errors="replace")
            digest = _parse_checksum_for_asset(text, wheel_name)
            if digest:
                return digest
        except Exception:  # noqa: BLE001 — fail closed unless authoritative checksum found
            continue
    return None


def release_companion_wheel_urls(version: str, wheel_filename: str) -> list[str]:
    """Return ordered GitHub Release + mirror URLs for a companion wheel on PaperForge's release."""
    safe_name = _safe_wheel_filename(wheel_filename)
    if safe_name is None:
        return []
    norm_ver = _normalize_wheel_version(version)
    if not norm_ver:
        return []
    urls: list[str] = []
    for tag in _candidate_release_tags(norm_ver):
        direct = f"https://github.com/{PAPERFORGE_GITHUB_REPO}/releases/download/{tag}/{safe_name}"
        urls.append(direct)
        urls.append(f"{PAPERFORGE_RELEASE_MIRROR}/{direct}")
    return urls


def _cached_wheel_if_valid(dest: Path, expected_sha256: str) -> Path | None:
    if not dest.exists():
        return None
    if _is_valid_wheel_file(dest):
        actual = hashlib.sha256(dest.read_bytes()).hexdigest().lower()
        if hmac.compare_digest(actual, expected_sha256):
            return dest
    dest.unlink(missing_ok=True)
    return None


def _download_wheel_from_urls(
    urls: list[str], dest: Path, expected_sha256: str, *, timeout: int = 45
) -> Path | None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp_whl = dest.with_suffix(".whl.tmp")
    for url in urls:
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "PaperForge-Installer/2.1"})
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw_bytes = resp.read()
            actual = hashlib.sha256(raw_bytes).hexdigest().lower()
            if not hmac.compare_digest(actual, expected_sha256):
                continue
            if not _is_valid_wheel_bytes(raw_bytes):
                continue
            tmp_whl.write_bytes(raw_bytes)
            os.replace(str(tmp_whl), str(dest))
            return dest
        except Exception:  # noqa: BLE001 — fall through to next mirror or PyPI fallback
            if tmp_whl.exists():
                tmp_whl.unlink(missing_ok=True)
            continue
    return None


def download_release_wheel(version: str, wheel_dir: Path, *, timeout: int = 45) -> Path | None:
    """Fetch ``paperforge-<ver>-py3-none-any.whl`` directly from GitHub Release into *wheel_dir*.

    Verifies authoritative GitHub Release ``checksums.txt`` SHA-256 and full
    zip CRC structure before caching or returning so tampered/truncated wheels
    never reach ``pip`` / ``uv pip``.
    """
    urls = release_wheel_urls(version)
    if not urls:
        return None
    raw_name = urls[0].rsplit("/", 1)[-1].split("?", 1)[0]
    wheel_name = _safe_wheel_filename(raw_name)
    if wheel_name is None:
        return None

    norm_ver = _normalize_wheel_version(version)
    expected_sha256 = _fetch_official_release_checksum(norm_ver, wheel_name, timeout=timeout)
    if not expected_sha256:
        return None

    dest = wheel_dir / wheel_name
    cached = _cached_wheel_if_valid(dest, expected_sha256)
    if cached is not None:
        return cached
    return _download_wheel_from_urls(urls, dest, expected_sha256, timeout=timeout)


def download_companion_release_wheel(
    version: str,
    wheel_filename: str,
    wheel_dir: Path,
    *,
    expected_sha256: str | None = None,
    timeout: int = 45,
) -> Path | None:
    """Fetch a companion wheel (e.g. ``paperforge_ocr``) from PaperForge's GitHub Release.

    Verifies authoritative GitHub Release ``checksums.txt`` SHA-256 (and
    *expected_sha256* from ``ocr-engine.lock.json`` when supplied, failing closed
    on any mismatch) plus full zip CRC integrity. Reuses a matching cached wheel
    with zero network traffic when *expected_sha256* is pinned.
    """
    safe_name = _safe_wheel_filename(wheel_filename)
    if safe_name is None:
        return None

    pinned_sha: str | None = None
    if expected_sha256 is not None and expected_sha256.strip():
        candidate_sha = expected_sha256.strip().lower()
        if len(candidate_sha) != 64 or not all(ch in "0123456789abcdef" for ch in candidate_sha):
            return None
        pinned_sha = candidate_sha

    dest = wheel_dir / safe_name
    if pinned_sha is not None:
        cached = _cached_wheel_if_valid(dest, pinned_sha)
        if cached is not None:
            return cached

    urls = release_companion_wheel_urls(version, safe_name)
    if not urls:
        return None

    norm_ver = _normalize_wheel_version(version)
    official_sha = _fetch_official_release_checksum(norm_ver, safe_name, timeout=timeout)
    if not official_sha:
        return None
    if pinned_sha is not None and not hmac.compare_digest(official_sha, pinned_sha):
        return None

    cached = _cached_wheel_if_valid(dest, official_sha)
    if cached is not None:
        return cached
    return _download_wheel_from_urls(urls, dest, official_sha, timeout=timeout)


def managed_uv_path(runtime_dir: Path) -> Path:
    exe = "uv.exe" if os.name == "nt" else "uv"
    return uv_bin_dir(runtime_dir) / exe


def uv_asset_name(
    *, system: str | None = None, machine: str | None = None
) -> tuple[str, str]:
    """Return ``(archive_filename, archive_kind)`` for the host platform."""
    sys_name = (system or platform.system()).lower()
    arch_raw = (machine or platform.machine()).lower()
    if arch_raw in {"amd64", "x86_64", "x64"}:
        arch = "x86_64"
    elif arch_raw in {"arm64", "aarch64"}:
        arch = "aarch64"
    else:
        raise RuntimeError(f"Unsupported architecture for portable uv: {arch_raw!r}")

    if sys_name == "windows":
        return f"uv-{arch}-pc-windows-msvc.zip", "zip"
    if sys_name == "darwin":
        return f"uv-{arch}-apple-darwin.tar.gz", "tar.gz"
    if sys_name == "linux":
        return f"uv-{arch}-unknown-linux-gnu.tar.gz", "tar.gz"
    raise RuntimeError(f"Unsupported OS for portable uv: {sys_name!r}")


def uv_download_urls(
    *, system: str | None = None, machine: str | None = None
) -> list[str]:
    override = os.environ.get("PAPERFORGE_UV_DOWNLOAD_URL", "").strip()
    if override:
        return [override]
    asset, _ = uv_asset_name(system=system, machine=machine)
    urls = [f"{UV_RELEASE_BASE}/{asset}"]
    for base in UV_MIRROR_RELEASE_BASES:
        urls.append(f"{base.rstrip('/')}/{asset}")
    return urls


def discover_uv(runtime_dir: Path) -> str | None:
    """Return managed ``uv`` executable path, or system ``uv`` on PATH."""
    managed = managed_uv_path(runtime_dir)
    if managed.is_file():
        return str(managed)
    on_path = shutil.which("uv")
    return on_path


_SECRET_ENV_SUFFIXES = ("_API_KEY", "_SECRET", "_TOKEN", "_PASSWORD")


def uv_env(runtime_dir: Path, *, extra: dict[str, str] | None = None) -> dict[str, str]:
    """Build sanitized subprocess env pinning uv cache & python dirs on the same volume."""
    env = {
        k: v
        for k, v in os.environ.items()
        if not any(k.upper().endswith(suffix) for suffix in _SECRET_ENV_SUFFIXES)
    }
    env.pop("PYTHONPATH", None)
    env.pop("PYTHONHOME", None)
    env["UV_CACHE_DIR"] = str(uv_cache_dir(runtime_dir))
    env["UV_PYTHON_INSTALL_DIR"] = str(uv_python_dir(runtime_dir))
    env.setdefault("UV_LINK_MODE", "hardlink")
    if extra:
        env.update(extra)
    return env


def _safe_extract_uv_binary(raw_bytes: bytes, kind: str, target_exe: Path) -> None:
    """Extract only the ``uv`` / ``uv.exe`` binary safely (no path traversal)."""
    target_name = target_exe.name.lower()
    target_exe.parent.mkdir(parents=True, exist_ok=True)
    tmp_exe = target_exe.with_suffix(target_exe.suffix + ".tmp")

    data: bytes | None = None
    if kind == "zip":
        with zipfile.ZipFile(io.BytesIO(raw_bytes)) as zf:
            for member in zf.infolist():
                if member.is_dir():
                    continue
                if Path(member.filename).name.lower() == target_name:
                    data = zf.read(member.filename)
                    break
    elif kind == "tar.gz":
        with tarfile.open(fileobj=io.BytesIO(raw_bytes), mode="r:gz") as tf:
            for member in tf.getmembers():
                if not member.isfile():
                    continue
                if Path(member.name).name.lower() == target_name:
                    extracted = tf.extractfile(member)
                    if extracted is not None:
                        data = extracted.read()
                    break
    else:
        raise ValueError(f"Unsupported archive kind: {kind!r}")

    if not data:
        raise RuntimeError(f"Archive did not contain {target_exe.name}")
    tmp_exe.write_bytes(data)
    if os.name != "nt":
        tmp_exe.chmod(0o755)
    os.replace(str(tmp_exe), str(target_exe))


def verify_uv_archive_sha256(
    raw_bytes: bytes,
    asset_name: str,
    *,
    expected_sha256: str | None = None,
) -> str:
    """Fail-closed SHA-256 verification of downloaded ``uv`` archives before extraction."""
    expected = (expected_sha256 or UV_ASSET_SHA256.get(asset_name) or "").strip().lower()
    if not expected:
        raise RuntimeError(f"No pinned SHA-256 checksum available for uv asset: {asset_name!r}")
    actual = hashlib.sha256(raw_bytes).hexdigest().lower()
    if not hmac.compare_digest(actual, expected):
        raise RuntimeError(
            f"uv archive checksum mismatch for {asset_name}: expected {expected}, got {actual}"
        )
    return actual


def ensure_uv(runtime_dir: Path, *, allow_download: bool = True, timeout: int = 45) -> str | None:
    """Locate ``uv``, or download & SHA-256 verify portable ``uv`` into ``runtime_dir/bin``."""
    existing = discover_uv(runtime_dir)
    if existing:
        return existing
    if not allow_download:
        return None
    try:
        asset_name, kind = uv_asset_name()
        urls = uv_download_urls()
    except RuntimeError:
        return None

    override_sha = os.environ.get("PAPERFORGE_UV_SHA256", "").strip() or None
    target = managed_uv_path(runtime_dir)
    for url in urls:
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "PaperForge-Installer/2.1"})
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw_bytes = resp.read()
            verify_uv_archive_sha256(raw_bytes, asset_name, expected_sha256=override_sha)
            _safe_extract_uv_binary(raw_bytes, kind, target)
            return str(target)
        except Exception:  # noqa: BLE001 — fall through to next mirror or None
            continue
    return None


def _run_uv(
    command: list[str], *, runtime_dir: Path, timeout: int = 1800, extra_env: dict[str, str] | None = None
) -> subprocess.CompletedProcess[str]:
    env = uv_env(runtime_dir, extra=extra_env)
    return subprocess.run(
        command,
        cwd=str(runtime_dir),
        env=env,
        capture_output=True,
        text=True,
        timeout=timeout,
    )


def bootstrap_uv_python(
    uv_exe: str,
    runtime_dir: Path,
    *,
    python_spec: str = "3.12",
    run_fn=None,
) -> str | None:
    """Install standalone managed Python via ``uv`` and return its interpreter path."""
    runner = run_fn or _run_uv
    uv_python_dir(runtime_dir).mkdir(parents=True, exist_ok=True)
    res = runner([uv_exe, "python", "install", python_spec], runtime_dir=runtime_dir, timeout=600)
    if res.returncode != 0 and not os.environ.get("UV_PYTHON_INSTALL_MIRROR"):
        mirror = os.environ.get("PAPERFORGE_UV_PYTHON_MIRROR", UV_PYTHON_MIRROR_DEFAULT)
        res = runner(
            [uv_exe, "python", "install", python_spec],
            runtime_dir=runtime_dir,
            timeout=600,
            extra_env={"UV_PYTHON_INSTALL_MIRROR": mirror},
        )
    if res.returncode != 0:
        return None
    found = runner([uv_exe, "python", "find", python_spec], runtime_dir=runtime_dir, timeout=60)
    if found.returncode != 0:
        return None
    exe = (found.stdout or "").strip().splitlines()[0].strip()
    return exe or None


def uv_create_venv(
    uv_exe: str,
    candidate_dir: Path,
    *,
    python: str | None = None,
    runtime_dir: Path,
    run_fn=None,
) -> subprocess.CompletedProcess[str]:
    runner = run_fn or _run_uv
    cmd = [uv_exe, "venv", "--clear"]
    if python:
        cmd.extend(["--python", python])
    cmd.append(str(candidate_dir))
    return runner(cmd, runtime_dir=runtime_dir, timeout=180)


def uv_pip_install(
    uv_exe: str,
    candidate_python: Path,
    spec: str,
    *,
    runtime_dir: Path,
    no_deps: bool = False,
    find_links: Path | None = None,
    run_fn=None,
) -> subprocess.CompletedProcess[str]:
    """Install *spec* into *candidate_python* with hardlink cache & CN mirror fallback."""
    runner = run_fn or _run_uv
    uv_cache_dir(runtime_dir).mkdir(parents=True, exist_ok=True)
    base_cmd = [str(uv_exe), "pip", "install", "--python", str(candidate_python)]
    if no_deps:
        base_cmd.append("--no-deps")
    if find_links is None:
        wheel_cache = uv_wheel_cache_dir(runtime_dir)
        if wheel_cache.is_dir() and any(wheel_cache.glob("paperforge*.whl")):
            find_links = wheel_cache
    if find_links is not None and find_links.is_dir():
        base_cmd.extend(["--find-links", str(find_links)])

    if (
        os.environ.get("UV_INDEX_URL")
        or os.environ.get("PIP_INDEX_URL")
        or os.environ.get("PIP_FIND_LINKS")
        or spec.lower().endswith(".whl")
    ):
        return runner([*base_cmd, spec], runtime_dir=runtime_dir, timeout=1800)

    last_res: subprocess.CompletedProcess[str] | None = None
    for index_url in UV_PYPI_INDEXES:
        cmd = [*base_cmd]
        if index_url:
            cmd.extend(["--index-url", index_url])
        cmd.append(spec)
        res = runner(cmd, runtime_dir=runtime_dir, timeout=1800)
        if res.returncode == 0:
            return res
        last_res = res
    assert last_res is not None
    return last_res
