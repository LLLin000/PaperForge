"""Engine resolution and lockfile utilities for the standalone PaperForge-ocr engine."""

from __future__ import annotations

import importlib
import importlib.util
import json
from pathlib import Path
from typing import Any, Literal

OCR_ENGINE_ENV = "PAPERFORGE_OCR_ENGINE"
LOCK_FILE_PATH = Path(__file__).resolve().parent / "ocr-engine.lock.json"


def is_pfocr_available() -> bool:
    """Return True when ``paperforge_ocr`` is installed and importable."""
    try:
        if importlib.util.find_spec("paperforge_ocr") is None:
            return False
        importlib.import_module("paperforge_ocr")
        return True
    except Exception:  # noqa: BLE001 — broken or absent package must not crash probe
        return False


def load_ocr_engine_lock() -> dict[str, Any]:
    """Load the pinned ``ocr-engine.lock.json`` metadata dictionary."""
    return json.loads(LOCK_FILE_PATH.read_text(encoding="utf-8"))


def resolve_ocr_engine() -> Literal["pfocr", "legacy"]:
    """Resolve the active OCR postprocess/rebuild engine from ``PAPERFORGE_OCR_ENGINE``.

    - ``"legacy"`` -> always ``"legacy"``
    - ``"pfocr"``  -> ``"pfocr"``, raising ``RuntimeError`` if ``paperforge_ocr`` is unavailable
    - ``""`` / ``"auto"`` -> ``"pfocr"`` when ``paperforge_ocr`` is importable, else ``"legacy"``
    """
    import os

    raw = os.environ.get(OCR_ENGINE_ENV, "").strip().lower()
    if raw == "legacy":
        return "legacy"
    if raw == "pfocr":
        if not is_pfocr_available():
            raise RuntimeError(
                "PAPERFORGE_OCR_ENGINE='pfocr' is configured, but 'paperforge_ocr' "
                "is not importable in the active Python environment."
            )
        return "pfocr"
    if raw in ("", "auto"):
        return "pfocr" if is_pfocr_available() else "legacy"
    raise RuntimeError(
        f"Invalid {OCR_ENGINE_ENV}={raw!r}; expected 'pfocr', 'legacy', 'auto', or empty."
    )
