from __future__ import annotations

import datetime
import importlib.util
import json
import os
import shutil
from pathlib import Path

from paperforge.core.io import read_json, write_json

# Pipeline aggregate version — bumped whenever derived pipeline output meaningfully changes
OCR_PIPELINE_VERSION = "2.1.0"

# Version constants - single source of truth
EXPECTED_OCR_PROVIDER = "PaddleOCR"
EXPECTED_OCR_RAW_SCHEMA_VERSION = "2.0.0"
EXPECTED_CANONICAL_BLOCK_VERSION = "2.0.0"
EXPECTED_STRUCTURE_VERSION = "2.2.0"
EXPECTED_METADATA_RESOLVER_VERSION = "2.0.0"
EXPECTED_ASSET_EXTRACTOR_VERSION = "2.0.0"
EXPECTED_RENDERER_VERSION = "2.2.0"
EXPECTED_DOCTOR_VERSION = "2.0.0"


_ARBITER_IDENTITY_CACHE: dict[str, dict[str, str]] = {}


def resolve_arbiter_runtime_identity(explicit_mode: str | None = None) -> dict[str, str]:
    """Resolve active Layer 2 OCR Arbiter mode, bundle identity, and inference backend.

    Uses `importlib.util.find_spec` + manifest JSON read (<0.2 ms, zero heavy imports)
    so derived-version checks stay fast and distinguish `off` / `numpy_geom` / `onnx_vision`.
    """
    raw_mode = (
        explicit_mode if explicit_mode is not None else os.environ.get("PAPERFORGE_OCR_ARBITER", "hybrid")
    ).strip().lower()
    if raw_mode in ("0", "false", "no", "off", "disabled"):
        mode = "off"
    elif raw_mode in ("shadow", "audit", "log"):
        mode = "shadow"
    else:
        mode = "hybrid"

    if mode == "off":
        return {
            "arbiter_mode": "off",
            "arbiter_bundle_version": "none",
            "arbiter_backend": "noop",
        }

    if "PYTEST_CURRENT_TEST" not in os.environ and mode in _ARBITER_IDENTITY_CACHE:
        return dict(_ARBITER_IDENTITY_CACHE[mode])

    models_dir = Path(__file__).resolve().parent / "models"
    manifest_path = models_dir / "manifest.json"
    npz_path = models_dir / "ocr_arbiter_heads.npz"
    onnx_path = models_dir / "mobilenetv3_small_s16.onnx"

    has_numpy = importlib.util.find_spec("numpy") is not None
    if not (has_numpy and manifest_path.is_file() and npz_path.is_file()):
        return {
            "arbiter_mode": mode,
            "arbiter_bundle_version": "unavailable",
            "arbiter_backend": "noop",
        }

    bundle_id = "unknown"
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        bver = str(manifest.get("bundle_version") or "unknown")
        heads_sha = str(((manifest.get("files") or {}).get("ocr_arbiter_heads.npz") or {}).get("sha256") or "")[:8]
        bundle_id = f"{bver}:{heads_sha}" if heads_sha else bver
    except Exception:
        bundle_id = "unreadable"

    has_onnx = onnx_path.is_file() and importlib.util.find_spec("onnxruntime") is not None
    backend = "onnx_vision" if has_onnx else "numpy_geom"
    res = {
        "arbiter_mode": mode,
        "arbiter_bundle_version": bundle_id,
        "arbiter_backend": backend,
    }
    if "PYTEST_CURRENT_TEST" not in os.environ:
        _ARBITER_IDENTITY_CACHE[mode] = dict(res)
    return res


def expected_raw_payload(*, ocr_model: str) -> dict:
    return {
        "ocr_provider": EXPECTED_OCR_PROVIDER,
        "ocr_model": ocr_model,
        "ocr_raw_schema_version": EXPECTED_OCR_RAW_SCHEMA_VERSION,
    }


def expected_derived_payload(
    *,
    arbiter_mode: str | None = None,
    arbiter_identity: dict[str, str] | None = None,
) -> dict:
    identity = (
        dict(arbiter_identity)
        if arbiter_identity is not None
        else resolve_arbiter_runtime_identity(explicit_mode=arbiter_mode)
    )
    return {
        "ocr_pipeline_version": OCR_PIPELINE_VERSION,
        "canonical_block_version": EXPECTED_CANONICAL_BLOCK_VERSION,
        "structure_version": EXPECTED_STRUCTURE_VERSION,
        "metadata_resolver_version": EXPECTED_METADATA_RESOLVER_VERSION,
        "asset_extractor_version": EXPECTED_ASSET_EXTRACTOR_VERSION,
        "renderer_version": EXPECTED_RENDERER_VERSION,
        "doctor_version": EXPECTED_DOCTOR_VERSION,
        **identity,
    }


def is_runtime_degraded_only(
    meta: dict | None,
    *,
    expected_derived: dict | None = None,
) -> bool:
    """Return True when a paper's only difference from current derived versions is
    persistent host ONNX degradation to ``numpy_geom`` for the same runtime sig.
    """
    if not isinstance(meta, dict) or not meta:
        return False
    if meta.get("arbiter_degraded_only") is not True:
        return False
    if meta.get("ocr_pipeline_version") != OCR_PIPELINE_VERSION:
        return False
    expected = expected_derived if expected_derived is not None else expected_derived_payload()
    cur_sig = f"{expected.get('arbiter_bundle_version', '')}:{expected.get('arbiter_backend', '')}"
    if meta.get("arbiter_degraded_runtime_sig") != cur_sig:
        return False
    stored_derived = meta.get("derived_version")
    return isinstance(stored_derived, dict) and all(
        stored_derived.get(k) == v
        for k, v in expected.items()
        if k != "arbiter_backend"
    )


def is_derived_asset_stale(
    meta: dict | None,
    *,
    expected_derived: dict | None = None,
) -> bool:
    """Return True when a paper's derived OCR artifacts lag the current local pipeline.

    Preserves backward compatibility for minimal synthetic test fixtures that only
    stamp ``ocr_pipeline_version`` without a ``derived_version`` block. Also avoids
    infinite re-prompt loops when a host runtime persistently degrades ONNX to
    ``numpy_geom`` for the exact same bundle/runtime signature.
    """
    if not isinstance(meta, dict) or not meta:
        return True
    if meta.get("ocr_pipeline_version") != OCR_PIPELINE_VERSION:
        return True
    expected = expected_derived if expected_derived is not None else expected_derived_payload()
    if is_runtime_degraded_only(meta, expected_derived=expected):
        return False
    stored_derived = meta.get("derived_version")
    if meta.get("derived_stale") is True:
        return True
    if isinstance(stored_derived, dict):
        for key, expected_val in expected.items():
            if stored_derived.get(key) != expected_val:
                return True
    return False


def classify_legacy_ocr_state(
    meta: dict,
    ocr_dir: Path | None = None,
) -> dict:
    """Classify if a paper has legacy (pre-structured-pipeline) OCR output.

    A paper is legacy when ocr_status == "done" but neither raw_version
    nor derived_version exist in meta. That means its OCR was produced
    before the structured pipeline was introduced.

    Args:
        meta: The contents of meta.json for the paper.
        ocr_dir: Optional path to the paper's OCR directory, for
            file-level checks like existence of json/result.json.

    Returns:
        Dict with is_legacy, can_backfill, has_version_state,
        missing_keys, has_result_json, ocr_status.
    """
    has_raw = "raw_version" in meta
    has_derived = "derived_version" in meta
    has_version_state = has_raw or has_derived
    ocr_done = meta.get("ocr_status") == "done"

    is_legacy = ocr_done and not has_version_state

    has_result_json = False
    if ocr_dir is not None:
        has_result_json = (ocr_dir / "json" / "result.json").exists()

    can_backfill = bool(is_legacy and (ocr_dir is None or has_result_json))

    missing_keys: list[str] = []
    if not is_legacy:
        if not has_raw:
            missing_keys.append("raw_version")
        if not has_derived:
            missing_keys.append("derived_version")

    return {
        "is_legacy": is_legacy,
        "can_backfill": can_backfill,
        "has_version_state": has_version_state,
        "missing_keys": missing_keys,
        "has_result_json": has_result_json,
        "ocr_status": ocr_done,
    }


def classify_version_state(
    meta: dict,
    expected_raw: dict,
    expected_derived: dict,
) -> dict:
    stored_raw = meta.get("raw_version", {})
    stored_derived = meta.get("derived_version", {})

    raw_reasons: list[str] = []
    derived_reasons: list[str] = []

    for key, expected_value in expected_raw.items():
        stored_value = stored_raw.get(key)
        if stored_value is None:
            raw_reasons.append(f"raw.{key}: missing in meta")
        elif stored_value != expected_value:
            raw_reasons.append(f"raw.{key}: {stored_value} != {expected_value}")

    for key, expected_value in expected_derived.items():
        stored_value = stored_derived.get(key)
        if stored_value is None:
            derived_reasons.append(f"derived.{key}: missing in meta")
        elif stored_value != expected_value:
            derived_reasons.append(f"derived.{key}: {stored_value} != {expected_value}")

    return {
        "raw_upgradable": bool(raw_reasons),
        "derived_stale": bool(derived_reasons),
        "raw_reasons": raw_reasons,
        "derived_reasons": derived_reasons,
        "has_version_state": "raw_version" in meta or "derived_version" in meta,
    }


def compute_structured_hash(vault: Path, key: str) -> str | None:
    """Compute xxhash of blocks.structured.jsonl for a paper.

    Returns hex digest string, or None if the file doesn't exist.
    """
    from paperforge.worker._utils import pipeline_paths
    from paperforge.worker.ocr_artifacts import artifact_paths_for_root

    import xxhash

    ocr_root = Path(pipeline_paths(vault)["ocr"])
    artifacts = artifact_paths_for_root(ocr_root, key)

    if not artifacts.blocks_structured.exists():
        return None

    hasher = xxhash.xxh64()
    with artifacts.blocks_structured.open("rb") as f:
        while True:
            chunk = f.read(8192)
            if not chunk:
                break
            hasher.update(chunk)
    return hasher.hexdigest()

def backup_render_before_rebuild(paper_root: Path) -> str | None:
    """Backup current render/ before rebuild overwrites it.

    Copies render/fulltext.md (and related artifacts) to versions/v{N}/.
    Creates or updates versions/manifest.json. Idempotent: skips when
    render/fulltext.md doesn't exist (no prior render to preserve).

    Returns version label (e.g. "v1") or None if nothing was backed up.
    """
    render_dir = paper_root / "render"
    ft_path = render_dir / "fulltext.md"
    if not ft_path.exists():
        return None

    versions_root = paper_root / "versions"
    manifest_path = versions_root / "manifest.json"

    # Read existing manifest
    manifest: dict = {"versions": [], "current": {}}
    if manifest_path.exists():
        try:
            manifest = read_json(manifest_path)
        except Exception:
            manifest = {"versions": [], "current": {}}

    # Determine next version label
    existing = manifest.get("versions", [])
    next_num = 1
    if existing:
        labels = [v.get("label", "") for v in existing]
        nums = [int(l[1:]) for l in labels if l.startswith("v") and l[1:].isdigit()]
        if nums:
            next_num = max(nums) + 1
    label = f"v{next_num}"

    # Copy backup files
    dest = versions_root / label
    dest.mkdir(parents=True, exist_ok=True)
    for fname in ["fulltext.md", "render-map.json", "heading-events.json"]:
        src = render_dir / fname
        if src.exists():
            shutil.copy2(src, dest / fname)

    # Build version entry
    entry: dict = {
        "label": label,
        "created_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "source": "pre-rebuild",
        "fulltext_size": ft_path.stat().st_size,
    }

    # Carry forward structured_content_hash from meta.json if available
    meta_path = paper_root / "meta.json"
    if meta_path.exists():
        try:
            meta = read_json(meta_path)
            h = meta.get("structured_content_hash")
            if h:
                entry["structured_content_hash"] = h
            rv = meta.get("derived_version", {})
            if rv:
                entry["renderer_version"] = rv.get("renderer_version", "")
        except Exception:
            pass

    existing.append(entry)
    try:
        max_versions = max(1, int(os.environ.get("PAPERFORGE_MAX_OCR_VERSIONS", "5")))
    except ValueError:
        max_versions = 5
    while len(existing) > max_versions:
        evicted = existing.pop(0)
        evicted_label = str(evicted.get("label") or "")
        if evicted_label:
            evicted_dir = versions_root / evicted_label
            if evicted_dir.exists() and evicted_dir.is_dir() and evicted_dir.parent == versions_root:
                try:
                    shutil.rmtree(evicted_dir)
                except OSError:
                    pass
    manifest["versions"] = existing
    manifest["current"] = {"label": label}

    write_json(manifest_path, manifest)
    return label
