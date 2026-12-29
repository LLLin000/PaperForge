"""Shared Playwright Chromium executable resolver for dev/CI harness scripts."""
from __future__ import annotations

import glob
import os
import shutil
from pathlib import Path
from typing import Any


def find_chromium_executable() -> str | None:
    env_path = os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH")
    if env_path and Path(env_path).exists():
        return env_path

    # Prefer Playwright-managed Chromium binaries if installed (even if revision differs)
    for pattern in (
        "/opt/ms-playwright/chromium-*/chrome-linux64/chrome",
        "/opt/ms-playwright/chromium-*/chrome-linux/chrome",
        str(Path.home() / ".cache/ms-playwright/chromium-*/chrome-linux64/chrome"),
        str(Path.home() / ".cache/ms-playwright/chromium-*/chrome-linux/chrome"),
    ):
        matches = sorted(glob.glob(pattern), reverse=True)
        for m in matches:
            if Path(m).exists():
                return m

    for cmd in ("google-chrome", "chromium", "chromium-browser", "chrome", "msedge"):
        found = shutil.which(cmd)
        if found:
            return found

    for root in (
        os.environ.get("PROGRAMFILES", r"C:\Program Files"),
        os.environ.get("PROGRAMFILES(X86)", r"C:\Program Files (x86)"),
    ):
        for parts in (
            ("Google", "Chrome", "Application", "chrome.exe"),
            ("Microsoft", "Edge", "Application", "msedge.exe"),
        ):
            p = Path(root).joinpath(*parts)
            if p.exists():
                return str(p)
    return None


def launch_chromium(playwright: Any, **kwargs: Any) -> Any:
    opts = dict(kwargs)
    if "headless" not in opts:
        opts["headless"] = True
    if "executable_path" not in opts:
        exe = find_chromium_executable()
        if exe:
            opts["executable_path"] = exe
    return playwright.chromium.launch(**opts)
