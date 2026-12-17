"""Machine-wide PaperForge runtime pointer, published only by the external installer.

`~/.paperforge/runtime/pointer.json` is the machine-wide rendezvous point:

    {
      "schema_version": 1,
      "python_path": "<absolute executable>",
      "environment_root": "<managed candidate environment>",
      "paperforge_version": "<version>"
    }

- Only `paperforge runtime install|update|repair` publishes the pointer, after
  candidate version and dependency verification.
- Vault setup never publishes or mutates this pointer; Obsidian is a reader.
- Failed candidates leave the currently published runtime untouched.
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

POINTER_SCHEMA_VERSION = 1
POINTER_FILENAME = "pointer.json"

DEFAULT_ENVIRONMENT_ROOT_NAME = "runtime"
DEFAULT_HOME_DIR_NAME = ".paperforge"


def pointer_dir(home: Path | None = None) -> Path:
    """~/.paperforge/runtime — the canonical pointer directory (honors PAPERFORGE_HOME when home is None)."""
    if home is not None:
        return home / DEFAULT_HOME_DIR_NAME / DEFAULT_ENVIRONMENT_ROOT_NAME
    pf_home = os.environ.get("PAPERFORGE_HOME", "").strip()
    if pf_home:
        return Path(pf_home).expanduser() / DEFAULT_ENVIRONMENT_ROOT_NAME
    return Path.home() / DEFAULT_HOME_DIR_NAME / DEFAULT_ENVIRONMENT_ROOT_NAME


def pointer_path(home: Path | None = None) -> Path:
    return pointer_dir(home) / POINTER_FILENAME


def read_pointer(home: Path | None = None) -> dict | None:
    """Read the published pointer; None when absent or invalid (reader
    never crashes on a half-written pointer — the writer is atomic).

    Schema v1 requires ALL four fields, typed, non-empty, with absolute
    paths for python_path and environment_root; unknown additive fields
    are ignored."""
    path = pointer_path(home)
    if not path.exists():
        return None
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(raw, dict) or raw.get("schema_version") != POINTER_SCHEMA_VERSION:
        return None
    for key in ("python_path", "environment_root", "paperforge_version"):
        value = raw.get(key)
        if not isinstance(value, str) or not value:
            return None
    if not Path(raw["python_path"]).is_absolute():
        return None
    if not Path(raw["environment_root"]).is_absolute():
        return None
    return raw


def publish_pointer(
    *,
    python_path: str | None = None,
    environment_root: str | None = None,
    paperforge_version: str | None = None,
    deps_lock_hash: str | None = None,
    installer_backend: str | None = None,
    python_source: str | None = None,
    runtime_abi: str | None = None,
    ocr_engine_version: str | None = None,
    home: Path | None = None,
) -> Path:
    """Atomically publish the runtime pointer (tmp + os.replace) — the ONLY
    writer (#143).  Defaults: the running interpreter, its environment root,
    and the installed PaperForge distribution version.

    Version authority (#267): the *distribution* metadata of the running
    environment wins over the imported source.  A publisher started from a
    checkout (cwd on ``sys.path``) must not stamp the checkout's
    ``paperforge.__version__`` onto an environment that has a different
    distribution installed — the imported module can be shadowed by the cwd,
    the dist-info cannot.  ``paperforge.__version__`` remains the fallback for
    source trees with no installed distribution."""
    from paperforge import __version__

    if paperforge_version is None:
        try:
            from importlib.metadata import version as _dist_version

            paperforge_version = _dist_version("paperforge")
        except Exception:  # noqa: BLE001 - metadata is best-effort
            paperforge_version = __version__

    if deps_lock_hash is None:
        try:
            from paperforge.core.versioning import compute_deps_lock_hash

            deps_lock_hash = compute_deps_lock_hash() or None
        except Exception:  # noqa: BLE001 - best-effort additive fingerprint
            deps_lock_hash = None

    payload: dict[str, object] = {
        "schema_version": POINTER_SCHEMA_VERSION,
        "python_path": python_path or sys.executable,
        "environment_root": environment_root or str(
            Path(sys.prefix)
        ),
        "paperforge_version": paperforge_version,
    }
    if deps_lock_hash:
        payload["deps_lock_hash"] = deps_lock_hash
    if installer_backend:
        payload["installer_backend"] = installer_backend
    if python_source:
        payload["python_source"] = python_source
    if runtime_abi:
        payload["runtime_abi"] = runtime_abi
    if ocr_engine_version:
        payload["ocr_engine_version"] = ocr_engine_version
    path = pointer_path(home)
    from paperforge.core.io import write_text_atomic

    write_text_atomic(path, json.dumps(payload, indent=2, sort_keys=True))
    return path
