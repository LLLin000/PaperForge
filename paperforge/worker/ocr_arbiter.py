"""Layer 2 Lightweight Neuro-Symbolic OCR Arbiter.

Provides orthogonal visual-layout + lexical arbitration on top of Layer 1
deterministic OCR V3 rules without adding mandatory heavy runtime dependencies:

- Zero heavy top-level imports (``numpy`` and ``onnxruntime`` are imported lazily
  only when an arbiter instance is constructed in ``shadow`` or ``hybrid`` mode).
- Shared ``MobileNetV3-Small[:10]`` ONNX visual backbone (~1.08 MB fp32, ~6-11 ms
  per complex figure page on CPU) + pure-NumPy bilinear RoIAlign(2x2) +
  pure-NumPy flattened GBDT/MLP heads (~0.5 MB ``ocr_arbiter_heads.npz``).
- Conditional page execution: simple text/single-figure pages skip vision (0 ms);
  per-paper feature-map cache is bounded (<= 16 pages) and cleared on ``close()``.
- Graceful fail-safe degradation:
    * ``PAPERFORGE_OCR_ARBITER=off`` -> ``NoOpArbiter`` (pure V3 rules).
    * Missing ``onnxruntime`` or unavailable PDF raster -> pure-NumPy 2D geometry
      + lexical fallback heads (still zero PyTorch / LightGBM / scikit-learn).
    * Missing ``numpy`` or corrupt bundle -> fail-closed ``NoOpArbiter``.
"""

from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import re
import threading
from collections import Counter, OrderedDict, defaultdict
from pathlib import Path
from typing import Any, Callable, Protocol

logger = logging.getLogger(__name__)

# ── Constants matching export_ocr_arbiter_bundle.py (zero train/serve skew) ──

_MODELS_DIR = Path(__file__).resolve().parent / "models"
DEFAULT_MODELS_DIR = _MODELS_DIR
_ROLE_CLASSES = ("body", "heading", "figure_caption", "table_caption", "reference", "other")
_ROLE_RAW_VOCAB = (
    "text", "paragraph_title", "doc_title", "figure_title", "table_title",
    "image", "chart", "figure", "table", "header", "footer", "number",
    "footnote", "reference", "reference_content", "abstract", "aside_text",
    "formula", "formula_number", "algorithm", "seal", "vision_footnote",
    "content", "caption", "other",
)
_ROLE_RAW_TO_ID = {k: i for i, k in enumerate(_ROLE_RAW_VOCAB)}

_PAIR_RAW_LABELS = (
    "text", "image", "figure", "chart", "table", "figure_title", "table_title",
    "paragraph_title", "formula", "number", "caption", "other",
)
_PAIR_RAW_TO_ID = {k: i for i, k in enumerate(_PAIR_RAW_LABELS)}

_RE_FIG_CAP = re.compile(r"^\s*(?:supplementary\s+|extended\s+data\s+)?fig(?:ure|\.)?\s*[sS]?\d+", re.I)
_RE_TBL_CAP = re.compile(r"^\s*(?:supplementary\s+)?(?:table|tbl\.?)\s*[sS]?\d+", re.I)
_RE_NUM_HEAD = re.compile(r"^\s*\d+(?:\.\d+){0,3}\.?\s+[A-Za-z\u4e00-\u9fff]")
_RE_ROMAN_HEAD = re.compile(r"^\s*[IVX]{1,4}\.\s+[A-Z]")
_RE_STD_HEAD = re.compile(
    r"^\s*(?:abstract|introduction|background|methods?|materials?\s+and\s+methods?|patients?\s+and\s+methods?|"
    r"experimental|results?|discussion|conclusions?|acknowledg(?:e)?ments?|references|funding|ethics|limitations|"
    r"statistical\s+analysis|引言|前言|摘要|摘\s*要|材料与方法|结果|讨论|结论|参考文献)\s*\.?\s*$",
    re.I,
)
_RE_BIB = re.compile(
    r"(?:\bet\s+al\.|\bdoi\s*:|\b(?:19|20)\d{2}\s*[;:,]\s*\d+|\[\d+\]\s+[A-Z]|\d{4};\s*\d+\(\d+\))",
    re.I,
)
_RE_BIO = re.compile(r"\b(?:received\s+(?:his|her|the)\s+(?:b\.?s\.?|m\.?s\.?|ph\.?d)|obtained\s+(?:his|her)\s+ph\.?d|professor\s+of|research\s+interests?\s+include)\b", re.I)
_RE_CJK = re.compile(r"[\u4e00-\u9fff]")
_RE_PANEL_LETTER = re.compile(r"^\s*\(?[a-zA-Z]\)?\.?\s*$")
_RE_AXIS_UNIT = re.compile(
    r"(?:\((?:mV|ms|nm|μm|um|mm|cm|s|h|min|%|pA|nA|kDa|°C|Hz|MHz|mol|mg|ml|mL)\)|"
    r"\b(?:time|days?|hours?|concentration|voltage|current|size|counts?|intensity|wavelength|frequency)\b)",
    re.I,
)
_RE_BODY_VERB_AFTER_FIG = re.compile(
    r"^\s*(?:fig(?:ure|\.)?|table|tbl\.?)\s*[sS]?\d+[a-zA-Z]?\s+"
    r"(?:shows?|demonstrates?|illustrates?|presents?|summarizes?|depicts?|reveals?|compares?|indicates?|displays?|lists?|is\s+shown|was\s+used|can\s+be)\b",
    re.I,
)
_RE_TOKEN_WORD = re.compile(r"(?u)\b\w\w+\b")
_RE_NON_HEADING_GUARD = re.compile(
    r"(?:^\s*(?:keywords?|key\s+words?|index\s+terms?)\s*[:：]|"
    r"^\s*[•●▪◦]\s+|"
    r"@[a-z0-9.-]+\.[a-z]{2,}|"
    r"submit\s+your\s+next\s+manuscript|"
    r"just\s+accepted\s+manuscripts)",
    re.I,
)
_RE_BOLD_FONT_NAME = re.compile(r"(?:bold|black|heavy|demi|semi|medi|simhei|heiti|\.b$|-b$|bd$)", re.I)
_RE_ITALIC_FONT_NAME = re.compile(r"(?:ital|obliq|slant|\.i$|-i$)", re.I)
_RE_H3_NUM = re.compile(r"^\s*\d+\.\d+\.\d+\.?\s+\S")
_RE_H2_NUM = re.compile(r"^\s*(?:\d+\.\d+\.?\s+\S|[A-Z]\.\s+[A-Z])")
_RE_H1_NUM = re.compile(r"^\s*(?:\d+\.?\s+[A-Za-z\u4e00-\u9fff]|[IVX]{1,4}\.\s+[A-Z]|第[一二三四五六七八九十\d]+[章节篇]|[一二三四五六七八九十]+[、.])")
_RE_TOP_LEVEL_ANCHOR = re.compile(
    r"^\s*(?:introduction|background|materials?\s+and\s+methods?|patients?\s+and\s+methods?|"
    r"methods?|experimental(?:\s+section)?|results?(?:\s+and\s+discussion)?|discussion|"
    r"conclusions?|summary|acknowledg(?:e)?ments?|references|bibliography|"
    r"author\s+contributions?|competing\s+interests?|conflict\s+of\s+interest|"
    r"data\s+availability(?:\s+statement)?|funding|ethics(?:\s+statement)?|"
    r"目录|缩略语|引言|前言|材料与方法|资料与方法|结果|讨论|结论|参考文献)\s*$",
    re.I,
)


# ── PDF Native Style Authority (primary signal for headings & hierarchy) ──


def _extract_pdf_style(block: dict[str, Any]) -> dict[str, Any]:
    """Extract authoritative PDF native typography from span_signature / span_metadata."""
    sig = block.get("span_signature")
    sig = sig if isinstance(sig, dict) else {}
    meta = block.get("span_metadata")

    font_size: float | None = None
    for k in ("font_size_median", "font_size"):
        v = sig.get(k)
        if v is not None:
            try:
                fv = float(v)
                if fv > 0:
                    font_size = fv
                    break
            except (TypeError, ValueError):
                pass

    family = str(sig.get("font_family_norm") or "").strip()
    is_bold = bool(sig.get("bold"))
    is_italic = bool(sig.get("italic"))
    rel_override: float | None = None

    if isinstance(meta, dict):
        if font_size is None and meta.get("size") is not None:
            try:
                fv = float(meta["size"])
                if fv > 0:
                    font_size = fv
            except (TypeError, ValueError):
                pass
        for rk in ("relative_font_size", "font_size_ratio"):
            if meta.get(rk) is not None:
                try:
                    rel_override = float(meta[rk])
                    break
                except (TypeError, ValueError):
                    pass
        if not family:
            family = str(meta.get("font") or meta.get("font_family") or "").strip()
        is_bold = is_bold or bool(meta.get("is_bold") or meta.get("bold"))
        is_italic = is_italic or bool(meta.get("is_italic") or meta.get("italic"))
    elif isinstance(meta, list) and meta:
        sizes = []
        fams = []
        for s in meta:
            if not isinstance(s, dict):
                continue
            if s.get("size") is not None:
                try:
                    fv = float(s["size"])
                    if fv > 0:
                        sizes.append(fv)
                except (TypeError, ValueError):
                    pass
            fn = str(s.get("font") or s.get("font_family") or "").strip()
            if fn:
                fams.append(fn)
            if s.get("bold") or s.get("is_bold"):
                is_bold = True
            if s.get("italic") or s.get("is_italic"):
                is_italic = True
        if font_size is None and sizes:
            sizes.sort()
            font_size = sizes[len(sizes) // 2]
        if not family and fams:
            family = Counter(fams).most_common(1)[0][0]

    # Strip embedded PDF subset prefix like "ABCDEF+CharisSIL-Italic"
    if "+" in family and len(family.split("+", 1)[0]) == 6:
        family = family.split("+", 1)[1]
    fam_norm = family.lower()
    if fam_norm:
        if _RE_BOLD_FONT_NAME.search(fam_norm):
            is_bold = True
        if _RE_ITALIC_FONT_NAME.search(fam_norm):
            is_italic = True

    return {
        "font_size": font_size,
        "font_size_bucket": round(font_size * 2.0) / 2.0 if font_size is not None else None,
        "font_family": fam_norm,
        "is_bold": is_bold,
        "is_italic": is_italic,
        "rel_override": rel_override,
        "has_style": (font_size is not None and font_size > 0) or rel_override is not None,
    }


def _build_document_style_authority(structured_blocks: list[dict[str, Any]]) -> dict[str, Any]:
    """Compute document-level body typography baseline & confirmed heading style tiers."""
    body_sizes: list[float] = []
    body_fams: Counter[str] = Counter()
    body_bold_cnt = 0
    body_italic_cnt = 0
    body_total = 0

    heading_style_votes: dict[tuple[float | None, str], Counter[str]] = defaultdict(Counter)
    heading_styles: list[tuple[float, int, int, str]] = []

    for b in structured_blocks:
        role = str(b.get("role") or "")
        txt = str(b.get("text") or "").strip()
        st = _extract_pdf_style(b)
        if not st["has_style"]:
            continue
        if role == "body_paragraph" and len(txt) >= 60:
            body_total += 1
            if st["font_size"] is not None:
                body_sizes.append(st["font_size"])
            if st["font_family"]:
                body_fams[st["font_family"]] += 1
            if st["is_bold"]:
                body_bold_cnt += 1
            if st["is_italic"]:
                body_italic_cnt += 1

    body_sizes.sort()
    body_fs = body_sizes[len(body_sizes) // 2] if body_sizes else None
    body_fam = body_fams.most_common(1)[0][0] if body_fams else ""
    body_is_bold = body_total > 0 and (body_bold_cnt / body_total) >= 0.6
    body_is_italic = body_total > 0 and (body_italic_cnt / body_total) >= 0.6

    for b in structured_blocks:
        role = str(b.get("role") or "")
        if role not in ("section_heading", "subsection_heading", "sub_subsection_heading"):
            continue
        st = _extract_pdf_style(b)
        if not st["has_style"]:
            continue
        sig_key = (st["font_size_bucket"], st["font_family"])
        heading_style_votes[sig_key][role] += 1
        if st["font_size"] is not None:
            bold_over = 1 if (st["is_bold"] and not body_is_bold) else 0
            not_ital = 0 if (st["is_italic"] and not body_is_italic) else 1
            heading_styles.append((st["font_size_bucket"] or 0.0, bold_over, not_ital, st["font_family"]))

    # Rank distinct heading typography tiers descending by (font_size_bucket, bold_over_body, non_italic)
    tier_by_sig: dict[tuple[float | None, str], str] = {}
    for sig_key, votes in heading_style_votes.items():
        tier_by_sig[sig_key] = votes.most_common(1)[0][0]

    max_heading_fs = max((t[0] for t in heading_styles), default=body_fs or 0.0)

    return {
        "has_body_style": body_fs is not None and body_fs > 0,
        "body_font_size": body_fs,
        "body_font_family": body_fam,
        "body_is_bold": body_is_bold,
        "body_is_italic": body_is_italic,
        "tier_by_sig": tier_by_sig,
        "max_heading_fs": max_heading_fs,
    }


def _infer_authoritative_heading_level(
    text: str,
    style: dict[str, Any],
    doc_style: dict[str, Any],
    seed_role: str = "",
) -> str:
    """Resolve H1/H2/H3 level by explicit numbering > standard anchors > PDF native style > seed."""
    # Priority 1: Explicit hierarchical numbering authority
    if _RE_H3_NUM.match(text):
        return "sub_subsection_heading"
    if _RE_H2_NUM.match(text):
        return "subsection_heading"
    if _RE_H1_NUM.match(text):
        return "section_heading"

    # Priority 2: Standard top-level IMRAD / Chinese structural anchors
    if _RE_TOP_LEVEL_ANCHOR.match(text):
        return "section_heading"

    # Priority 3: PDF native typography authority (dominant signal for unnumbered headings)
    if style["has_style"] and doc_style["has_body_style"]:
        body_fs = doc_style["body_font_size"]
        fs_ratio = (
            style["rel_override"]
            if style["rel_override"] is not None
            else (style["font_size"] / body_fs if style["font_size"] is not None else 1.0)
        )
        sig_key = (style["font_size_bucket"], style["font_family"])
        matched_tier = doc_style["tier_by_sig"].get(sig_key)
        if matched_tier in ("section_heading", "subsection_heading", "sub_subsection_heading"):
            # Guard against inverted seed tiers where a huge (>=1.22x) font was labeled H3
            if matched_tier == "sub_subsection_heading" and fs_ratio >= 1.22:
                return "section_heading"
            return matched_tier
        if fs_ratio >= 1.18:
            return "section_heading"
        bold_over = style["is_bold"] and not doc_style["body_is_bold"]
        fam_diff = bool(style["font_family"]) and style["font_family"] != doc_style["body_font_family"]
        if fs_ratio >= 1.05 or bold_over or fam_diff:
            return "subsection_heading"
        return "sub_subsection_heading"

    # Priority 4: Seed role fallback
    if seed_role in ("section_heading", "subsection_heading", "sub_subsection_heading"):
        return seed_role
    return "subsection_heading"


class OCRArbiter(Protocol):
    """Unified Layer 2 arbitration contract consumed by OCR V3 seams."""

    mode: str

    def score_same_figure_pair(
        self,
        page: int,
        asset_a: dict,
        asset_b: dict,
        page_blocks: list[dict],
    ) -> float | None: ...

    def score_caption_match_group(
        self,
        page: int,
        legend: dict,
        asset_blocks: list[dict],
        page_blocks: list[dict],
    ) -> float | None: ...

    def score_inner_text_ownership(
        self,
        page: int,
        text_block: dict,
        figure: dict,
        page_blocks: list[dict],
    ) -> float | None: ...

    def arbitrate_ambiguous_roles(
        self,
        structured_blocks: list[dict],
    ) -> list[dict[str, Any]]: ...

    def drain_shadow_events(self) -> list[dict[str, Any]]: ...

    def close(self) -> None: ...


class NoOpArbiter:
    """Zero-overhead Layer 1 fallback when arbiter is disabled or unavailable."""

    mode: str = "off"

    def score_same_figure_pair(self, page: int, asset_a: dict, asset_b: dict, page_blocks: list[dict]) -> float | None:
        return None

    def score_caption_match_group(self, page: int, legend: dict, asset_blocks: list[dict], page_blocks: list[dict]) -> float | None:
        return None

    def score_inner_text_ownership(self, page: int, text_block: dict, figure: dict, page_blocks: list[dict]) -> float | None:
        return None

    def arbitrate_ambiguous_roles(self, structured_blocks: list[dict]) -> list[dict[str, Any]]:
        return []

    def drain_shadow_events(self) -> list[dict[str, Any]]:
        return []

    def close(self) -> None:
        return None


# ── Process-wide singleton weight cache (loaded lazily once, ~1.5 MB total) ──

_BUNDLE_LOCK = threading.Lock()
_BUNDLE_CACHE: dict[str, dict[str, Any]] = {}


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _load_shared_bundle(models_dir: Path, *, allow_onnx: bool = True) -> dict[str, Any] | None:
    cache_key = f"{models_dir.resolve()}::onnx={allow_onnx}"
    with _BUNDLE_LOCK:
        cached = _BUNDLE_CACHE.get(cache_key)
        if cached is not None:
            return cached

    manifest_path = models_dir / "manifest.json"
    npz_path = models_dir / "ocr_arbiter_heads.npz"
    onnx_path = models_dir / "mobilenetv3_small_s16.onnx"
    if not manifest_path.is_file() or not npz_path.is_file():
        return None

    try:
        import numpy as np
    except Exception:
        logger.debug("OCRArbiter unavailable: numpy not installed")
        return None

    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        files_meta = manifest.get("files") or {}
        expected_npz_sha = (files_meta.get("ocr_arbiter_heads.npz") or {}).get("sha256")
        if expected_npz_sha and _sha256_file(npz_path) != expected_npz_sha:
            logger.warning("OCRArbiter heads checksum mismatch; failing closed to NoOpArbiter")
            return None

        with np.load(str(npz_path), allow_pickle=False) as arc:
            store = {k: arc[k] for k in arc.files}

        vocab_terms = store["seam1_vocab_terms"]
        vocab_index = {str(term): idx for idx, term in enumerate(vocab_terms.tolist())}
    except Exception as exc:
        logger.warning("OCRArbiter heads load failed (%s); failing closed to NoOpArbiter", exc)
        return None

    ort_sess = None
    if allow_onnx and onnx_path.is_file():
        try:
            expected_onnx_sha = (files_meta.get("mobilenetv3_small_s16.onnx") or {}).get("sha256")
            if expected_onnx_sha and _sha256_file(onnx_path) != expected_onnx_sha:
                logger.warning("OCRArbiter ONNX checksum mismatch; degrading to geom-only fallback")
            else:
                import onnxruntime as ort

                sess_opts = ort.SessionOptions()
                sess_opts.intra_op_num_threads = min(4, max(1, (os.cpu_count() or 2) // 2))
                sess_opts.inter_op_num_threads = 1
                ort_sess = ort.InferenceSession(
                    str(onnx_path),
                    sess_options=sess_opts,
                    providers=["CPUExecutionProvider"],
                )
        except Exception as exc:
            logger.debug("OCRArbiter ONNX unavailable (%s); using pure-NumPy geometry fallback", exc)
            ort_sess = None

    bundle = {
        "store": store,
        "vocab_index": vocab_index,
        "ort_sess": ort_sess,
        "has_vision": ort_sess is not None,
        "manifest": manifest,
    }
    with _BUNDLE_LOCK:
        _BUNDLE_CACHE[cache_key] = bundle
    return bundle


# ── Pure-NumPy inference primitives (zero torch / lightgbm / sklearn) ──


def _is_raw_asset(b: dict[str, Any]) -> bool:
    rl = str(b.get("raw_label") or "").lower()
    if rl in ("image", "figure", "chart"):
        return True
    role = str(b.get("role") or "")
    return role in ("figure_asset", "media_asset")


def _infer_page_dims(blocks: list[dict[str, Any]]) -> tuple[float, float]:
    max_x, max_y = 0.0, 0.0
    for b in blocks:
        pw = float(b.get("page_width") or 0.0)
        ph = float(b.get("page_height") or 0.0)
        if pw > 1.0 and ph > 1.0:
            return (pw, ph)
        bb = b.get("bbox") or b.get("block_bbox")
        if isinstance(bb, (list, tuple)) and len(bb) >= 4:
            max_x = max(max_x, float(bb[2]))
            max_y = max(max_y, float(bb[3]))
    return (max(1.0, max_x) if max_x > 1.0 else 1200.0, max(1.0, max_y) if max_y > 1.0 else 1600.0)


def _norm_box(
    b: dict[str, Any],
    fallback_pw: float = 0.0,
    fallback_ph: float = 0.0,
) -> tuple[float, float, float, float]:
    bb = b.get("bbox") or b.get("block_bbox")
    pw = float(b.get("page_width") or fallback_pw or 0.0)
    ph = float(b.get("page_height") or fallback_ph or 0.0)
    if not (isinstance(bb, (list, tuple)) and len(bb) >= 4 and pw > 0 and ph > 0):
        return (0.0, 0.0, 0.0, 0.0)
    x0 = max(0.0, min(1.0, float(bb[0]) / pw))
    y0 = max(0.0, min(1.0, float(bb[1]) / ph))
    x1 = max(x0, min(1.0, float(bb[2]) / pw))
    y1 = max(y0, min(1.0, float(bb[3]) / ph))
    return (x0, y0, x1, y1)


def _numpy_roi_align_mean(feat_chw: Any, boxes_norm: list[tuple[float, float, float, float]]) -> Any:
    import numpy as np

    c, fh, fw = feat_chw.shape
    n = len(boxes_norm)
    if n == 0:
        return np.zeros((0, c), dtype=np.float32)

    out = np.zeros((n, c), dtype=np.float32)
    rel = (0.25, 0.75)
    for idx, (x0n, y0n, x1n, y1n) in enumerate(boxes_norm):
        x0 = x0n * fw
        y0 = y0n * fh
        x1 = max(x0 + 0.5, x1n * fw)
        y1 = max(y0 + 0.5, y1n * fh)
        acc = np.zeros(c, dtype=np.float32)
        for ry in rel:
            sy = max(0.0, min(fh - 1.0001, y0 + ry * (y1 - y0) - 0.5))
            iy0 = int(sy)
            iy1 = min(fh - 1, iy0 + 1)
            wy1 = sy - iy0
            wy0 = 1.0 - wy1
            for rx in rel:
                sx = max(0.0, min(fw - 1.0001, x0 + rx * (x1 - x0) - 0.5))
                ix0 = int(sx)
                ix1 = min(fw - 1, ix0 + 1)
                wx1 = sx - ix0
                wx0 = 1.0 - wx1
                acc += (
                    feat_chw[:, iy0, ix0] * (wy0 * wx0)
                    + feat_chw[:, iy0, ix1] * (wy0 * wx1)
                    + feat_chw[:, iy1, ix0] * (wy1 * wx0)
                    + feat_chw[:, iy1, ix1] * (wy1 * wx1)
                )
        out[idx] = acc * 0.25
    return out


def _numpy_mlp_predict_proba(prefix: str, store: dict[str, Any], X: Any) -> Any:
    import numpy as np

    scale = store[f"{prefix}__scale"]
    h = (X.astype(np.float32) - store[f"{prefix}__mean"]) / np.where(scale == 0, 1.0, scale)
    n_layers = int(store[f"{prefix}__n_layers"][0])
    for i in range(n_layers):
        h = h @ store[f"{prefix}__w{i}"] + store[f"{prefix}__b{i}"]
        if i < n_layers - 1:
            h = np.maximum(0.0, h)
    if h.shape[1] == 1:
        p1 = 1.0 / (1.0 + np.exp(-np.clip(h[:, 0], -30.0, 30.0)))
        return np.stack([1.0 - p1, p1], axis=1)
    h = h - np.max(h, axis=1, keepdims=True)
    ex = np.exp(np.clip(h, -30.0, 30.0))
    return ex / np.sum(ex, axis=1, keepdims=True)


def _numpy_lgbm_predict_proba(prefix: str, store: dict[str, Any], X: Any) -> Any:
    import numpy as np

    roots = store[f"{prefix}__roots"]
    feat = store[f"{prefix}__feat"]
    thr = store[f"{prefix}__thr"]
    left = store[f"{prefix}__left"]
    right = store[f"{prefix}__right"]
    val = store[f"{prefix}__val"]

    n = X.shape[0]
    if n == 0:
        return np.zeros((0,), dtype=np.float32)
    X64 = np.asarray(X, dtype=np.float64)
    raw = np.zeros(n, dtype=np.float64)
    row_idx = np.arange(n)
    for root in roots:
        cur = np.full(n, int(root), dtype=np.int32)
        while True:
            f = feat[cur]
            active = f >= 0
            if not np.any(active):
                break
            a_rows = row_idx[active]
            a_nodes = cur[active]
            go_left = X64[a_rows, f[active]] <= thr[a_nodes]
            cur[active] = np.where(go_left, left[a_nodes], right[a_nodes])
        raw += val[cur]
    return (1.0 / (1.0 + np.exp(-np.clip(raw, -30.0, 30.0)))).astype(np.float32)


def _pair_geom_features(
    bi: dict[str, Any],
    bj: dict[str, Any],
    page_blocks: list[dict[str, Any]],
    asset_blocks: list[dict[str, Any]],
) -> Any:
    import numpy as np

    fpw, fph = _infer_page_dims(page_blocks or [bi, bj])
    ax0, ay0, ax1, ay1 = _norm_box(bi, fpw, fph)
    bx0, by0, bx1, by1 = _norm_box(bj, fpw, fph)
    aw, ah = max(1e-5, ax1 - ax0), max(1e-5, ay1 - ay0)
    bw, bh = max(1e-5, bx1 - bx0), max(1e-5, by1 - by0)
    acx, acy = 0.5 * (ax0 + ax1), 0.5 * (ay0 + ay1)
    bcx, bcy = 0.5 * (bx0 + bx1), 0.5 * (by0 + by1)

    dx = bcx - acx
    dy = bcy - acy
    dist = math.hypot(dx, dy)
    gap_x = max(0.0, max(ax0, bx0) - min(ax1, bx1))
    gap_y = max(0.0, max(ay0, by0) - min(ay1, by1))
    edge_dist = math.hypot(gap_x, gap_y)

    ov_x = max(0.0, min(ax1, bx1) - max(ax0, bx0))
    ov_y = max(0.0, min(ay1, by1) - max(ay0, by0))
    ov_x_ratio = ov_x / max(1e-5, min(aw, bw))
    ov_y_ratio = ov_y / max(1e-5, min(ah, bh))
    inter = ov_x * ov_y
    union = aw * ah + bw * bh - inter
    iou = inter / max(1e-5, union)
    contain_i_in_j = inter / max(1e-5, aw * ah)

    i_col = -1 if ax1 < 0.53 else (1 if ax0 > 0.47 else 0)
    j_col = -1 if bx1 < 0.53 else (1 if bx0 > 0.47 else 0)
    crosses_col_gutter = 1.0 if (i_col * j_col == -1) else 0.0
    same_col = 1.0 if (i_col == j_col and i_col != 0) else 0.0

    ux0, uy0, ux1, uy1 = min(ax0, bx0), min(ay0, by0), max(ax1, bx1), max(ay1, by1)
    id_i, id_j = str(bi.get("block_id")), str(bj.get("block_id"))
    obstruction_text_cnt = 0
    for other in page_blocks:
        if str(other.get("block_id")) in (id_i, id_j) or _is_raw_asset(other):
            continue
        if len(str(other.get("text") or "").strip()) < 60:
            continue
        ox0, oy0, ox1, oy1 = _norm_box(other, fpw, fph)
        ocx, ocy = 0.5 * (ox0 + ox1), 0.5 * (oy0 + oy1)
        if ux0 <= ocx <= ux1 and uy0 <= ocy <= uy1:
            obstruction_text_cnt += 1

    dists_to_assets = []
    for ab in asset_blocks:
        ox0, oy0, ox1, oy1 = _norm_box(ab, fpw, fph)
        ogx = max(0.0, max(ax0, ox0) - min(ax1, ox1))
        ogy = max(0.0, max(ay0, oy0) - min(ay1, oy1))
        dists_to_assets.append((math.hypot(ogx, ogy), str(ab.get("block_id"))))
    dists_to_assets.sort(key=lambda t: t[0])
    rank_j = next((r for r, (_, aid) in enumerate(dists_to_assets) if aid == id_j), len(dists_to_assets))
    is_nearest_asset = 1.0 if rank_j == 0 else 0.0
    dist_ratio = edge_dist / max(1e-4, dists_to_assets[0][0] + 0.01) if dists_to_assets else 1.0

    txt = str(bi.get("text") or "").strip()
    tlen = len(txt)
    words = len(txt.split())
    rl_i = _PAIR_RAW_TO_ID.get(str(bi.get("raw_label") or "").lower(), _PAIR_RAW_TO_ID["other"])
    rl_j = _PAIR_RAW_TO_ID.get(str(bj.get("raw_label") or "").lower(), _PAIR_RAW_TO_ID["other"])
    is_fig_pref = 1.0 if _RE_FIG_CAP.match(txt) else 0.0
    is_tbl_pref = 1.0 if _RE_TBL_CAP.match(txt) else 0.0
    is_panel_let = 1.0 if (tlen <= 4 and _RE_PANEL_LETTER.match(txt)) else 0.0
    has_axis_tok = 1.0 if _RE_AXIS_UNIT.search(txt) else 0.0
    has_math = 1.0 if ("$" in txt or "=" in txt) else 0.0
    ends_period = 1.0 if txt.endswith(".") else 0.0
    is_long_prose = 1.0 if (tlen >= 120 and not is_fig_pref and not is_tbl_pref) else 0.0

    return np.array([
        ax0, ay0, ax1, ay1, aw, ah,
        bx0, by0, bx1, by1, bw, bh,
        dx, dy, dist, gap_x, gap_y, edge_dist,
        ov_x_ratio, ov_y_ratio, iou, contain_i_in_j,
        crosses_col_gutter, same_col, float(obstruction_text_cnt),
        float(len(asset_blocks)), float(rank_j), is_nearest_asset, min(10.0, dist_ratio),
        math.log1p(tlen), math.log1p(words), float(rl_i), float(rl_j),
        is_fig_pref, is_tbl_pref, is_panel_let, has_axis_tok, has_math, ends_period, is_long_prose,
        1.0 if ay0 >= by1 - 0.02 else 0.0,
        1.0 if ay1 <= by0 + 0.02 else 0.0,
    ], dtype=np.float32)


def _tfidf_svd_transform(texts: list[str], vocab_index: dict[str, int], idf: Any, svd_components: Any) -> Any:
    """Exact sklearn TfidfVectorizer(ngram_range=(1,2), sublinear_tf=True, norm='l2') + TruncatedSVD(32) in pure NumPy."""
    import numpy as np

    n = len(texts)
    k = svd_components.shape[0]
    out = np.zeros((n, k), dtype=np.float32)
    for row_i, raw in enumerate(texts):
        tokens = _RE_TOKEN_WORD.findall(raw.lower())
        if not tokens:
            continue
        counts: dict[int, int] = {}
        for t in tokens:
            idx = vocab_index.get(t)
            if idx is not None:
                counts[idx] = counts.get(idx, 0) + 1
        for a, b in zip(tokens, tokens[1:]):
            idx = vocab_index.get(f"{a} {b}")
            if idx is not None:
                counts[idx] = counts.get(idx, 0) + 1
        if not counts:
            continue
        idxs = np.fromiter(counts.keys(), dtype=np.int32)
        tfs = np.fromiter((1.0 + math.log(c) for c in counts.values()), dtype=np.float32)
        weights = tfs * idf[idxs]
        norm = float(np.linalg.norm(weights))
        if norm > 0.0:
            weights /= norm
            out[row_i] = svd_components[:, idxs] @ weights
    return out


class HybridOCRArbiter:
    """Two-Layer Neuro-Symbolic OCR Arbiter backed by <1.6 MB ONNX + pure-NumPy bundle."""

    def __init__(
        self,
        *,
        mode: str = "hybrid",
        pdf_path: Path | str | None = None,
        page_image_provider: Callable[[int], Any] | None = None,
        models_dir: Path | None = None,
        allow_onnx: bool = True,
        max_cached_pages: int = 16,
    ) -> None:
        self.mode = mode
        self._pdf_path = Path(pdf_path) if pdf_path else None
        self._page_image_provider = page_image_provider
        self._max_cached_pages = max(1, max_cached_pages)
        self._bundle = _load_shared_bundle(models_dir or _MODELS_DIR, allow_onnx=allow_onnx)
        self._feat_cache: OrderedDict[int, Any] = OrderedDict()
        self._fitz_doc: Any = None
        self._shadow_events: list[dict[str, Any]] = []
        if self._bundle is None:
            self.mode = "off"

    @property
    def has_vision(self) -> bool:
        return bool(self._bundle and self._bundle.get("has_vision"))

    def _get_page_feature_map(self, page: int) -> Any | None:
        """Lazily render page at 384x512 in RAM and run ONE MobileNetV3-Small[:10] ONNX pass (~6-11ms)."""
        if not self.has_vision or page <= 0:
            return None
        if page in self._feat_cache:
            self._feat_cache.move_to_end(page)
            return self._feat_cache[page]

        img_rgb = None
        if self._page_image_provider is not None:
            try:
                img_rgb = self._page_image_provider(page)
            except Exception:
                img_rgb = None
        if img_rgb is None and self._pdf_path and self._pdf_path.is_file():
            img_rgb = self._render_pdf_page_rgb(page)
        if img_rgb is None:
            return None

        try:
            import numpy as np

            mean_rgb = np.array([0.485, 0.456, 0.406], dtype=np.float32).reshape(1, 3, 1, 1)
            std_rgb = np.array([0.229, 0.224, 0.225], dtype=np.float32).reshape(1, 3, 1, 1)
            x = np.asarray(img_rgb, dtype=np.float32).transpose(2, 0, 1)[None, :, :, :] / 255.0
            x = (x - mean_rgb) / std_rgb
            feat_chw = self._bundle["ort_sess"].run(None, {"image": x})[0][0]
            self._feat_cache[page] = feat_chw
            while len(self._feat_cache) > self._max_cached_pages:
                self._feat_cache.popitem(last=False)
            return feat_chw
        except Exception as exc:
            logger.debug("OCRArbiter visual pass failed on p%s: %s", page, exc)
            return None

    def _render_pdf_page_rgb(self, page_num: int, target_w: int = 384, target_h: int = 512) -> Any | None:
        try:
            import fitz
            import numpy as np
            from PIL import Image

            if self._fitz_doc is None:
                self._fitz_doc = fitz.open(str(self._pdf_path))
            if page_num < 1 or page_num > len(self._fitz_doc):
                return None
            page = self._fitz_doc[page_num - 1]
            zoom_x = target_w / max(1.0, page.rect.width)
            zoom_y = target_h / max(1.0, page.rect.height)
            pix = page.get_pixmap(matrix=fitz.Matrix(zoom_x, zoom_y), alpha=False)
            img = Image.frombytes("RGB", [pix.width, pix.height], pix.samples).resize(
                (target_w, target_h), Image.BILINEAR
            )
            return np.asarray(img, dtype=np.uint8)
        except Exception:
            return None

    def _score_pair_task_batch(
        self,
        task_name: str,
        page: int,
        pairs: list[tuple[dict[str, Any], dict[str, Any]]],
        page_blocks: list[dict[str, Any]],
    ) -> list[float] | None:
        if self._bundle is None or self.mode == "off" or not pairs:
            return None
        import numpy as np

        store = self._bundle["store"]
        asset_blocks = [b for b in page_blocks if _is_raw_asset(b)]
        if not asset_blocks:
            asset_blocks = [pairs[0][1]]

        xg = np.vstack([
            _pair_geom_features(bi, bj, page_blocks, asset_blocks) for bi, bj in pairs
        ]).astype(np.float32)

        feat_chw = self._get_page_feature_map(page)
        if feat_chw is not None:
            fpw, fph = _infer_page_dims(page_blocks or [pairs[0][0], pairs[0][1]])
            # Deduplicate box RoIAlign calls across all M pairs on the page
            uniq_boxes: dict[tuple[float, float, float, float], int] = {}
            box_list: list[tuple[float, float, float, float]] = []

            def _reg(box: tuple[float, float, float, float]) -> int:
                idx = uniq_boxes.get(box)
                if idx is None:
                    idx = len(box_list)
                    uniq_boxes[box] = idx
                    box_list.append(box)
                return idx

            pair_triplets: list[tuple[int, int, int]] = []
            for bi, bj in pairs:
                b1 = _norm_box(bi, fpw, fph)
                b2 = _norm_box(bj, fpw, fph)
                ub = (min(b1[0], b2[0]), min(b1[1], b2[1]), max(b1[2], b2[2]), max(b1[3], b2[3]))
                pair_triplets.append((_reg(b1), _reg(b2), _reg(ub)))

            all_vecs = _numpy_roi_align_mean(feat_chw, box_list)
            i_idx = np.fromiter((t[0] for t in pair_triplets), dtype=np.int32, count=len(pairs))
            j_idx = np.fromiter((t[1] for t in pair_triplets), dtype=np.int32, count=len(pairs))
            u_idx = np.fromiter((t[2] for t in pair_triplets), dtype=np.int32, count=len(pairs))

            vi = all_vecs[i_idx]
            vj = all_vecs[j_idx]
            vu = all_vecs[u_idx]
            cos_ij = np.sum(vi * vj, axis=1) / (np.linalg.norm(vi, axis=1) * np.linalg.norm(vj, axis=1) + 1e-6)
            l2_ij = np.linalg.norm(vi - vj, axis=1)
            raw_vis = np.hstack([vi, vu]).astype(np.float32)
            pca_proj = (raw_vis - store[f"{task_name}__pca_mean"]) @ store[f"{task_name}__pca_components"].T
            xc = np.hstack([cos_ij[:, None], l2_ij[:, None], pca_proj]).astype(np.float32)
            X = np.hstack([xg, xc])
            return [float(p) for p in _numpy_lgbm_predict_proba(f"{task_name}_vis", store, X)]

        return [float(p) for p in _numpy_lgbm_predict_proba(f"{task_name}_geom", store, xg)]

    def _score_pair_task(
        self,
        task_name: str,
        page: int,
        bi: dict[str, Any],
        bj: dict[str, Any],
        page_blocks: list[dict[str, Any]],
    ) -> float | None:
        res = self._score_pair_task_batch(task_name, page, [(bi, bj)], page_blocks)
        return res[0] if res else None

    def score_same_figure_pairs_batch(
        self,
        page: int,
        pairs: list[tuple[dict, dict]],
        page_blocks: list[dict],
    ) -> list[float] | None:
        return self._score_pair_task_batch("same_figure", page, pairs, page_blocks)

    def score_same_figure_pair(
        self,
        page: int,
        asset_a: dict,
        asset_b: dict,
        page_blocks: list[dict],
    ) -> float | None:
        return self._score_pair_task("same_figure", page, asset_a, asset_b, page_blocks)

    def score_caption_match_group(
        self,
        page: int,
        legend: dict,
        asset_blocks: list[dict],
        page_blocks: list[dict],
    ) -> float | None:
        if not asset_blocks or self._bundle is None or self.mode == "off":
            return None
        scores = self._score_pair_task_batch(
            "caption_match", page, [(legend, a) for a in asset_blocks], page_blocks
        )
        if not scores:
            return None
        return float(sum(scores) / len(scores))

    def _figure_asset_blocks(self, figure: dict, page_blocks: list[dict], ref_block: dict | None = None) -> list[dict]:
        matched_assets = figure.get("matched_assets") or []
        asset_ids = {str(a.get("block_id")) for a in matched_assets if a.get("block_id") is not None}
        asset_ids.update(str(bid) for bid in (figure.get("asset_block_ids") or []) if bid is not None)
        asset_blocks = [b for b in page_blocks if str(b.get("block_id")) in asset_ids]
        if asset_blocks:
            return asset_blocks
        cb = figure.get("cluster_bbox")
        if isinstance(cb, (list, tuple)) and len(cb) >= 4:
            return [{
                "block_id": figure.get("figure_id") or "fig",
                "raw_label": "figure",
                "bbox": list(cb[:4]),
                "page_width": (ref_block or {}).get("page_width") or figure.get("page_width") or 1200.0,
                "page_height": (ref_block or {}).get("page_height") or figure.get("page_height") or 1600.0,
            }]
        return []

    def score_inner_text_batch(
        self,
        page: int,
        text_blocks: list[dict],
        figure: dict,
        page_blocks: list[dict],
    ) -> list[float] | None:
        if not text_blocks or self._bundle is None or self.mode == "off":
            return None
        asset_blocks = self._figure_asset_blocks(figure, page_blocks, text_blocks[0])
        if not asset_blocks:
            return None
        n_a = len(asset_blocks)
        pairs = [(tb, a) for tb in text_blocks for a in asset_blocks]
        flat = self._score_pair_task_batch("inner_text", page, pairs, page_blocks)
        if not flat:
            return None
        return [float(max(flat[idx * n_a : (idx + 1) * n_a])) for idx in range(len(text_blocks))]

    def score_inner_text_ownership(
        self,
        page: int,
        text_block: dict,
        figure: dict,
        page_blocks: list[dict],
    ) -> float | None:
        res = self.score_inner_text_batch(page, [text_block], figure, page_blocks)
        return res[0] if res else None

    def arbitrate_ambiguous_roles(self, structured_blocks: list[dict]) -> list[dict[str, Any]]:
        """Seam 1: PDF-style-authoritative heading/hierarchy arbitration + ambiguous role rescue."""
        if self._bundle is None or self.mode == "off" or not structured_blocks:
            return []
        import numpy as np

        store = self._bundle["store"]
        vocab_index = self._bundle["vocab_index"]
        doc_style = _build_document_style_authority(structured_blocks)
        decisions: list[dict[str, Any]] = []

        def _emit_role_change(
            b: dict[str, Any],
            old_role: str,
            new_role: str,
            conf: float,
            reason: str,
            *,
            render_default: bool = True,
            index_default: bool = True,
        ) -> None:
            ev = {
                "seam": "seam1_role",
                "page": b.get("page"),
                "block_id": b.get("block_id"),
                "old_role": old_role,
                "new_role": new_role,
                "confidence": round(conf, 4),
                "reason": reason,
                "applied": self.mode == "hybrid",
            }
            decisions.append(ev)
            self._shadow_events.append(ev)
            if self.mode == "hybrid":
                b["role"] = new_role
                b["role_source"] = "ocr_arbiter_hybrid"
                b["role_confidence"] = round(conf, 4)
                b["render_default"] = render_default
                b["index_default"] = index_default

        # ── Pass 1A: PDF Native Style & Deterministic Authority (headings, hierarchy, spaced Abstract) ──
        for b in structured_blocks:
            old_role = str(b.get("role") or "")
            if b.get("_object_owner_id"):
                continue

            # (0) Deterministic provider authority for equations & empty-text header/footer chrome
            if old_role == "unknown_structural":
                rl_low = str(b.get("raw_label") or "").lower()
                if rl_low in ("header_image", "footer_image"):
                    _emit_role_change(
                        b, old_role, "noise", 0.95, "provider_chrome_image_noise",
                        render_default=False, index_default=False,
                    )
                    continue
                if rl_low == "display_formula":
                    _emit_role_change(b, old_role, "display_formula", 0.95, "provider_display_formula_authority")
                    continue
                if rl_low == "formula_number":
                    _emit_role_change(
                        b, old_role, "formula_number", 0.95, "provider_formula_number_authority",
                        render_default=False, index_default=False,
                    )
                    continue

            txt = str(b.get("text") or "").strip()
            if not txt:
                continue
            pg = int(b.get("page") or 1)
            lower = txt.lower()
            st = _extract_pdf_style(b)

            # (i) Elsevier spaced "A B S T R A C T" / "ARTICLE INFO" normalization on front pages
            if pg <= 2 and len(txt) <= 24:
                compact = re.sub(r"\s+", "", lower)
                if compact == "abstract" and old_role in ("body_paragraph", "section_heading", "subsection_heading", "unknown_structural"):
                    _emit_role_change(b, old_role, "abstract_heading", 0.99, "pdf_spaced_abstract_fix")
                    continue
                if lower == "article info" and old_role in ("body_paragraph", "section_heading", "subsection_heading", "unknown_structural"):
                    _emit_role_change(
                        b, old_role, "frontmatter_noise", 0.99, "pdf_article_info_noise",
                        render_default=False, index_default=False,
                    )
                    continue

            # (ii) PDF-style-backed rescue of numbered headings mislabeled as body_paragraph
            # (e.g. "2.3. Preparation of ..." with raw_label="text" but CharisSIL-Italic matching other H2s)
            if (
                old_role == "body_paragraph"
                and 4 <= len(txt) <= 115
                and not txt.endswith(".")
                and not _RE_NON_HEADING_GUARD.search(txt)
                and not _RE_BIO.search(txt)
                and (_RE_H2_NUM.match(txt) or _RE_H3_NUM.match(txt) or _RE_ROMAN_HEAD.match(txt))
                and st["has_style"]
                and doc_style["has_body_style"]
            ):
                body_fs = doc_style["body_font_size"]
                fs_ratio = (
                    st["rel_override"]
                    if st["rel_override"] is not None
                    else (st["font_size"] / body_fs if st["font_size"] is not None else 1.0)
                )
                sig_key = (st["font_size_bucket"], st["font_family"])
                matches_heading_tier = sig_key in doc_style["tier_by_sig"]
                style_stands_out = (
                    fs_ratio >= 1.05
                    or (st["is_bold"] and not doc_style["body_is_bold"])
                    or (st["is_italic"] and not doc_style["body_is_italic"])
                    or (bool(st["font_family"]) and st["font_family"] != doc_style["body_font_family"])
                )
                if matches_heading_tier or style_stands_out:
                    target_lvl = _infer_authoritative_heading_level(txt, st, doc_style, str(b.get("seed_role") or ""))
                    _emit_role_change(b, old_role, target_lvl, 0.96, "pdf_style_numbered_heading_rescue")
                    continue

            # (iii) PDF-style hierarchy calibration for inverted headings
            # (e.g. 16pt SimHei "目录" or top-level IMRAD anchor stuck at sub_subsection_heading H3)
            if old_role == "sub_subsection_heading" and not _RE_H3_NUM.match(txt):
                fs_ratio = 1.0
                if st["has_style"] and doc_style["has_body_style"]:
                    body_fs = doc_style["body_font_size"]
                    fs_ratio = (
                        st["rel_override"]
                        if st["rel_override"] is not None
                        else (st["font_size"] / body_fs if st["font_size"] is not None else 1.0)
                    )
                if fs_ratio >= 1.25 or _RE_TOP_LEVEL_ANCHOR.match(txt) or _RE_H1_NUM.match(txt):
                    _emit_role_change(b, old_role, "section_heading", 0.95, "pdf_style_hierarchy_calibration")
                    continue
                if _RE_H2_NUM.match(txt):
                    _emit_role_change(b, old_role, "subsection_heading", 0.95, "pdf_style_hierarchy_calibration")
                    continue

        # ── Pass 1B: Lexical + Structure + Real PDF Style MLP for remaining ambiguous blocks ──
        candidate_indices: list[int] = []
        for idx, b in enumerate(structured_blocks):
            role = str(b.get("role") or "")
            txt = str(b.get("text") or "").strip()
            if not txt:
                continue
            if role == "unknown_structural":
                candidate_indices.append(idx)
            elif role in ("figure_caption", "table_caption", "figure_caption_candidate", "table_caption_candidate") and _RE_BODY_VERB_AFTER_FIG.match(txt):
                candidate_indices.append(idx)
        if not candidate_indices:
            return decisions

        max_page = max(int(b.get("page") or 1) for b in structured_blocks)
        by_page: dict[int, list[int]] = defaultdict(list)
        for i, b in enumerate(structured_blocks):
            by_page[int(b.get("page") or 1)].append(i)

        page_dims: dict[int, tuple[float, float]] = {}
        page_med_h: dict[int, float] = {}
        page_med_w: dict[int, float] = {}
        for pg, idxs in by_page.items():
            fpw, fph = _infer_page_dims([structured_blocks[i] for i in idxs])
            page_dims[pg] = (fpw, fph)
            hs, ws = [], []
            for i in idxs:
                x0, y0, x1, y1 = _norm_box(structured_blocks[i], fpw, fph)
                if x1 > x0 and y1 > y0:
                    ws.append(x1 - x0)
                    hs.append(y1 - y0)
            page_med_h[pg] = float(np.median(hs)) if hs else 0.03
            page_med_w[pg] = float(np.median(ws)) if ws else 0.40

        cand_feats = []
        cand_texts = []
        cand_styles = []
        for i in candidate_indices:
            b = structured_blocks[i]
            pg = int(b.get("page") or 1)
            fpw, fph = page_dims[pg]
            x0, y0, x1, y1 = _norm_box(b, fpw, fph)
            w, h = max(0.0, x1 - x0), max(0.0, y1 - y0)
            gap_above = gap_below = 1.0
            prev_rl = next_rl = _ROLE_RAW_TO_ID["other"]
            prev_len = next_len = 0.0
            if i > 0 and int(structured_blocks[i - 1].get("page") or 0) == pg:
                _, _, _, py1 = _norm_box(structured_blocks[i - 1], fpw, fph)
                gap_above = max(-0.2, min(1.0, y0 - py1))
                prev_rl = _ROLE_RAW_TO_ID.get(str(structured_blocks[i - 1].get("raw_label") or "").lower(), _ROLE_RAW_TO_ID["other"])
                prev_len = math.log1p(len(str(structured_blocks[i - 1].get("text") or "")))
            if i + 1 < len(structured_blocks) and int(structured_blocks[i + 1].get("page") or 0) == pg:
                _, ny0, _, _ = _norm_box(structured_blocks[i + 1], fpw, fph)
                gap_below = max(-0.2, min(1.0, ny0 - y1))
                next_rl = _ROLE_RAW_TO_ID.get(str(structured_blocks[i + 1].get("raw_label") or "").lower(), _ROLE_RAW_TO_ID["other"])
                next_len = math.log1p(len(str(structured_blocks[i + 1].get("text") or "")))

            text = str(b.get("text") or "").strip()
            cand_texts.append(text)
            n_chars = len(text)
            n_words = len(text.split())
            alpha = sum(1 for c in text if c.isalpha())
            upper = sum(1 for c in text if c.isupper())
            digits = sum(1 for c in text if c.isdigit())
            rl_str = str(b.get("raw_label") or "").lower()
            rl_id = _ROLE_RAW_TO_ID.get(rl_str, _ROLE_RAW_TO_ID["other"])

            st = _extract_pdf_style(b)
            cand_styles.append(st)
            if st["rel_override"] is not None:
                fs_ratio = st["rel_override"]
            elif st["font_size"] is not None and doc_style["has_body_style"]:
                fs_ratio = max(0.4, min(3.5, st["font_size"] / doc_style["body_font_size"]))
            else:
                fs_ratio = 1.0
            is_bold = 1.0 if (st["is_bold"] and not doc_style["body_is_bold"]) else 0.0
            is_italic = 1.0 if (st["is_italic"] and not doc_style["body_is_italic"]) else 0.0
            p_idxs = by_page[pg]
            pos_in_page = p_idxs.index(i) / max(1, len(p_idxs) - 1) if len(p_idxs) > 1 else 0.5

            cand_feats.append([
                float(rl_id),
                1.0 if rl_str == "text" else 0.0,
                1.0 if rl_str == "paragraph_title" else 0.0,
                1.0 if rl_str in ("figure_title", "caption") else 0.0,
                1.0 if rl_str == "table_title" else 0.0,
                1.0 if rl_str in ("reference", "reference_content") else 0.0,
                1.0 if rl_str in ("image", "chart", "figure", "table") else 0.0,
                1.0 if rl_str in ("header", "footer", "number", "footnote", "aside_text") else 0.0,
                x0, y0, x1, y1, w, h, w * h, w / max(0.001, h),
                h / max(0.001, page_med_h[pg]),
                w / max(0.001, page_med_w[pg]),
                abs((x0 + x1) * 0.5 - 0.5),
                pg / max(1.0, float(max_page)),
                1.0 if pg == 1 else 0.0,
                1.0 if pg >= max(2, max_page - 1) else 0.0,
                pos_in_page,
                1.0 if b.get("_in_visual_container") else 0.0,
                gap_above, gap_below, float(prev_rl), float(next_rl), prev_len, next_len,
                fs_ratio, is_bold, is_italic,
                math.log1p(n_chars),
                math.log1p(n_words),
                1.0 if text.endswith((".", "!", "?")) else 0.0,
                (upper / max(1, alpha)) if alpha > 0 else 0.0,
                digits / max(1, n_chars),
                1.0 if _RE_FIG_CAP.match(text) else 0.0,
                1.0 if _RE_TBL_CAP.match(text) else 0.0,
                1.0 if _RE_NUM_HEAD.match(text) else 0.0,
                1.0 if _RE_ROMAN_HEAD.match(text) else 0.0,
                1.0 if _RE_STD_HEAD.match(text) else 0.0,
                float(min(4, len(_RE_BIB.findall(text)))),
                1.0 if _RE_BIO.search(text) else 0.0,
                1.0 if _RE_CJK.search(text) else 0.0,
            ])

        X_struct = np.asarray(cand_feats, dtype=np.float32)
        X_lex = _tfidf_svd_transform(cand_texts, vocab_index, store["seam1_idf"], store["seam1_svd_components"])
        probs = _numpy_mlp_predict_proba("seam1_role", store, np.hstack([X_struct, X_lex]))

        for row_k, blk_idx in enumerate(candidate_indices):
            b = structured_blocks[blk_idx]
            old_role = str(b.get("role") or "")
            txt = cand_texts[row_k]
            pred_id = int(np.argmax(probs[row_k]))
            pred_cls = _ROLE_CLASSES[pred_id]
            conf = float(probs[row_k, pred_id])
            if conf < 0.92:
                continue
            # Bio guard: never promote final-page author biographies into captions/headings
            if _RE_BIO.search(txt):
                continue

            new_role: str | None = None
            reason = ""
            if old_role == "unknown_structural":
                if (
                    pred_cls == "heading"
                    and len(txt) <= 120
                    and not _RE_NON_HEADING_GUARD.search(txt)
                    and not (len(txt) > 45 and txt.endswith(":"))
                ):
                    new_role = _infer_authoritative_heading_level(
                        txt, cand_styles[row_k], doc_style, str(b.get("seed_role") or "")
                    )
                    reason = "arbiter_unknown_heading_rescue"
                elif pred_cls == "body" and len(txt) >= 80 and not _RE_NON_HEADING_GUARD.search(txt):
                    new_role = "body_paragraph"
                    reason = "arbiter_unknown_body_rescue"
            elif old_role in ("figure_caption", "table_caption", "figure_caption_candidate", "table_caption_candidate"):
                if pred_cls == "body" and _RE_BODY_VERB_AFTER_FIG.match(txt) and not b.get("_object_owner_id"):
                    new_role = "body_paragraph"
                    reason = "arbiter_false_caption_veto"

            if not new_role or new_role == old_role:
                continue

            _emit_role_change(b, old_role, new_role, conf, reason)
        return decisions

    def record_shadow_event(self, event: dict[str, Any]) -> None:
        self._shadow_events.append(event)

    def drain_shadow_events(self) -> list[dict[str, Any]]:
        ev = list(self._shadow_events)
        self._shadow_events.clear()
        return ev

    def close(self) -> None:
        self._feat_cache.clear()
        if self._fitz_doc is not None:
            try:
                self._fitz_doc.close()
            except Exception:
                pass
            self._fitz_doc = None


def resolve_arbiter_mode(explicit_mode: str | None = None) -> str:
    raw = (explicit_mode if explicit_mode is not None else os.environ.get("PAPERFORGE_OCR_ARBITER", "hybrid")).strip().lower()
    if raw in ("0", "false", "no", "off", "disabled"):
        return "off"
    if raw in ("shadow", "audit", "log"):
        return "shadow"
    return "hybrid"


def create_ocr_arbiter(
    *,
    mode: str | None = None,
    pdf_path: Path | str | None = None,
    page_image_provider: Callable[[int], Any] | None = None,
    models_dir: Path | None = None,
    allow_onnx: bool = True,
) -> OCRArbiter:
    """Factory returning a ready-to-use Layer 2 OCRArbiter or NoOpArbiter."""
    resolved = resolve_arbiter_mode(mode)
    if resolved == "off":
        return NoOpArbiter()
    arb = HybridOCRArbiter(
        mode=resolved,
        pdf_path=pdf_path,
        page_image_provider=page_image_provider,
        models_dir=models_dir,
        allow_onnx=allow_onnx,
    )
    if arb.mode == "off":
        return NoOpArbiter()
    return arb
