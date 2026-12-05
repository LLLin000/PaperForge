"""Host adapter integrating the standalone ``paperforge_ocr`` engine into PaperForge."""

from __future__ import annotations

from paperforge.integrations.pfocr.engine import (
    is_pfocr_available,
    load_ocr_engine_lock,
    resolve_ocr_engine,
)

__all__ = [
    "is_pfocr_available",
    "load_ocr_engine_lock",
    "postprocess_with_pfocr",
    "rebuild_derived_with_pfocr",
    "resolve_ocr_engine",
]


def __getattr__(name: str):
    if name in ("postprocess_with_pfocr", "rebuild_derived_with_pfocr"):
        from paperforge.integrations.pfocr import adapter

        return getattr(adapter, name)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
