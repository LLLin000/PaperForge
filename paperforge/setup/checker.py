"""SetupChecker — validates preconditions before setup begins."""

from __future__ import annotations

import shutil
import sys
from pathlib import Path
from typing import Any

from paperforge.setup import SetupStepResult


class SetupChecker:
    """Validate all preconditions before any installation step."""

    MIN_PYTHON = (3, 11)

    def __init__(self, vault: Path):
        self.vault = vault

    def run(self) -> SetupStepResult:
        """Run all precondition checks. Returns result with details."""
        issues: list[str] = []
        details: dict[str, Any] = {}

        # Check Python version
        py_version = sys.version_info[:2]
        details["python_version"] = f"{py_version[0]}.{py_version[1]}"
        if py_version < self.MIN_PYTHON:
            issues.append(f"Python {py_version[0]}.{py_version[1]} < {self.MIN_PYTHON[0]}.{self.MIN_PYTHON[1]}")

        # Check pip availability via python -m pip, plus seedless uv / installed
        # runtime awareness. Seedless `uv venv` environments omit `pip` by
        # design; when `uv` or an already-installed `paperforge` package is
        # present, setup must not fail merely because `pip` is absent.
        import importlib.util
        import subprocess

        pip_ok = False
        pip_timed_out = False
        try:
            r = subprocess.run(
                [sys.executable, "-m", "pip", "--version"],
                # Never let pip block on an inherited stdin; a cold Windows
                # interpreter (Defender) can take far longer than 10s, so the
                # timeout stays generous and a timeout is reported as
                # inconclusive instead of a missing pip.
                stdin=subprocess.DEVNULL,
                capture_output=True,
                timeout=60,
            )
            pip_ok = r.returncode == 0
        except subprocess.TimeoutExpired:
            pip_timed_out = True
        except Exception:
            pip_ok = False

        uv_path = shutil.which("uv") or shutil.which("uv.exe")
        if not uv_path:
            try:
                from paperforge.runtime_pointer import pointer_dir
                from paperforge.runtime_uv import discover_uv

                uv_path = discover_uv(pointer_dir())
            except Exception:
                uv_path = None
        uv_found = uv_path is not None

        pyvenv_cfg = Path(sys.prefix) / "pyvenv.cfg"
        is_uv_venv = False
        try:
            if pyvenv_cfg.is_file():
                cfg_text = pyvenv_cfg.read_text(encoding="utf-8", errors="ignore")
                is_uv_venv = any(line.strip().lower().startswith("uv =") for line in cfg_text.splitlines())
        except OSError:
            is_uv_venv = False

        pf_importable = importlib.util.find_spec("paperforge") is not None

        details["pip_found"] = pip_ok
        details["pip_check_timed_out"] = pip_timed_out
        details["uv_found"] = uv_found
        details["seedless_uv_venv"] = is_uv_venv and not pip_ok
        details["paperforge_importable"] = pf_importable
        if not pip_ok and not pip_timed_out and not uv_found and not is_uv_venv and not pf_importable:
            issues.append("pip not found via python -m pip")

        # Check vault directory
        details["vault_exists"] = self.vault.exists()
        if not self.vault.exists():
            issues.append(f"Vault directory not found: {self.vault}")

        # Check Zotero
        zotero_path = shutil.which("zotero") or shutil.which("zotero.exe")
        details["zotero_found"] = zotero_path is not None

        # Check Better BibTeX exports — via the canonical resolver, and
        # only when a config exists (a fresh vault has no exports yet and
        # must not fail the foundation checks on that account).
        from paperforge.config import ConfigError, load_config, resolve_paths

        try:
            load_config(self.vault)
            exports_dir = resolve_paths(self.vault)["exports"]
            bbt_exists = exports_dir.exists() and len(list(exports_dir.glob("*.json"))) > 0
        except (ConfigError, KeyError):
            # No canonical config yet = fresh vault: BBT exports are a
            # later (library) stage, not a foundation precondition.
            bbt_exists = True
        details["bbt_exports_found"] = bbt_exists

        if issues:
            return SetupStepResult(
                step="checker",
                ok=False,
                message=f"Precondition checks failed ({len(issues)} issue(s))",
                error="; ".join(issues),
                details=details,
            )

        return SetupStepResult(
            step="checker",
            ok=True,
            message="All preconditions met",
            details=details,
        )
