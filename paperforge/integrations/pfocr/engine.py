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


def load_ocr_upgrade_manifest() -> dict[str, Any]:
    """Load engine manifest from installed ``paperforge_ocr`` or fallback to lockfile."""
    try:
        import paperforge_ocr  # noqa: PLC0415

        fn = getattr(paperforge_ocr, "load_engine_manifest", None)
        if callable(fn):
            data = fn()
            if isinstance(data, dict) and data.get("upgrade_rules"):
                return data
    except Exception:  # noqa: BLE001
        pass
    return load_ocr_engine_lock()


def derive_signal_flags_from_health(health: dict[str, Any] | Any) -> int:
    """Derive 53-bit structural signal bitmask from an ``ocr_health.json`` dict."""
    if not isinstance(health, dict):
        return 0
    try:
        import paperforge_ocr  # noqa: PLC0415

        fn = getattr(paperforge_ocr, "derive_signal_flags_from_health", None)
        if callable(fn):
            return int(fn(health))
    except Exception:  # noqa: BLE001
        pass

    lock = load_ocr_engine_lock()
    bits = {str(k): int(v) for k, v in (lock.get("signal_bits") or {}).items()}
    flags = 1 << int(bits.get("HAS_SIGNAL_FINGERPRINT", 52))

    def _cnt(key: str) -> int:
        val = health.get(key, 0)
        if val is None or isinstance(val, bool):
            return 0
        try:
            return int(val)
        except (TypeError, ValueError):
            return 0

    if (
        _cnt("caption_without_media_count") > 0
        or _cnt("media_without_caption_count") > 0
        or _cnt("unresolved_cluster_count") > 0
        or _cnt("figure_legend_completeness_gap_count") > 0
    ):
        flags |= 1 << int(bits.get("HAS_UNMATCHED_FIG_LEGEND", 0))
    if _cnt("held_figure_count") > 0:
        flags |= 1 << int(bits.get("HAS_HELD_FIGURE", 1))
    t_cap = _cnt("table_caption_count")
    f_tbl = _cnt("formal_table_count")
    t_ast = _cnt("table_asset_count")
    if t_cap > f_tbl or _cnt("empty_table_count") > 0:
        flags |= 1 << int(bits.get("HAS_UNMATCHED_TABLE_CAPTION", 2))
    if _cnt("held_table_count") > 0:
        flags |= 1 << int(bits.get("HAS_HELD_TABLE", 3))
    if _cnt("ambiguous_table_match_count") > 0 or _cnt("low_confidence_table_match_count") > 0:
        flags |= 1 << int(bits.get("HAS_LOW_CONF_TABLE", 4))
    if t_cap >= 2 or t_ast >= 2:
        flags |= 1 << int(bits.get("HAS_MULTI_TABLE_PAGE", 5))
    if _cnt("figure_legend_completeness_gap_count") > 0 or _cnt("rendered_text_gap_count") > 0:
        flags |= 1 << int(bits.get("HAS_CAPTION_GAP", 7))
    if _cnt("layout_anomaly_count") > 0 or bool(health.get("degraded_mode_active")):
        flags |= 1 << int(bits.get("HAS_LAYOUT_ANOMALY", 8))
    if not bool(health.get("abstract_found", True)) or _cnt("abstract_island_count") > 1:
        flags |= 1 << int(bits.get("HAS_ABSTRACT_GAP", 9))
    return flags


def compute_target_upgrade_sig(manifest: dict[str, Any] | None = None) -> str:
    """Return deterministic ``<version>:<k=v,...>`` upgrade target signature matching Rust."""
    m = manifest if isinstance(manifest, dict) else load_ocr_upgrade_manifest()
    ver = str(m.get("version") or m.get("engine_version") or "").strip()
    stages = m.get("stage_versions") or {}
    stage_parts = ",".join(f"{k}={int(stages[k])}" for k in sorted(stages.keys()))
    return f"{ver}:{stage_parts}"


def evaluate_paper_upgrade_rules(
    meta: dict[str, Any] | None,
    health: dict[str, Any] | None,
    *,
    tier0_truth_intact: bool = True,
) -> list[dict[str, Any]]:
    """Evaluate declarative upgrade rules for a single paper (mirrors Rust evaluator)."""
    manifest = load_ocr_upgrade_manifest()
    bits = {str(k): int(v) for k, v in (manifest.get("signal_bits") or {}).items()}
    raw_stages = (meta or {}).get("ocr_stage_versions") or (health or {}).get("stage_versions") or {}
    stage_versions = (
        {str(k): int(v) for k, v in raw_stages.items()} if isinstance(raw_stages, dict) else {}
    )
    raw_flags = (meta or {}).get("ocr_signal_flags")
    if raw_flags is None and isinstance(health, dict):
        raw_flags = health.get("signal_flags")
    try:
        signal_flags = int(raw_flags or 0)
    except (TypeError, ValueError):
        signal_flags = 0
    if (signal_flags & (1 << int(bits.get("HAS_SIGNAL_FINGERPRINT", 52)))) == 0:
        signal_flags = derive_signal_flags_from_health(health or {})

    matched: list[dict[str, Any]] = []
    for rule in manifest.get("upgrade_rules") or ():
        if not isinstance(rule, dict):
            continue
        stage = str(rule.get("stage") or "")
        target_ver = int(rule.get("target_version") or 0)
        if int(stage_versions.get(stage, 0)) >= target_ver:
            continue
        if bool(rule.get("requires_tier0_truth", True)) and not tier0_truth_intact:
            continue
        mask = 0
        for bname in rule.get("predicate_bits") or ():
            if bname in bits:
                mask |= 1 << bits[bname]
        mode = str(rule.get("predicate_mode") or "any")
        pred_ok = (
            True
            if mode == "always"
            else ((signal_flags & mask) == mask if mode == "all" and mask else (signal_flags & mask) != 0)
        )
        if pred_ok:
            matched.append(dict(rule))
    return matched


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
