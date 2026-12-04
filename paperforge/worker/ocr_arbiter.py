"""Layer 2 Lightweight Neuro-Symbolic OCR Arbiter.

Consumes Layer 0 whole-document facts (`paperforge.worker.ocr_blueprint`) and
adds lightweight orthogonal visual + lexical probability arbitration across 4
OCR V3 seams with zero mandatory heavy runtime dependencies:

- Zero heavy top-level imports (`numpy` and `onnxruntime` load lazily only in
  `shadow` or `hybrid` mode).
- Shared `MobileNetV3-Small[:10]` ONNX visual backbone (~1.08 MB fp32) +
  pure-NumPy bilinear RoIAlign(2x2) + pure-NumPy flattened GBDT/MLP heads
  (~0.55 MB `ocr_arbiter_heads.npz`), SHA-256 verified.
- Bounded 16-page feature-map cache (cleared on `close()`), vectorized per-page
  batch inference, and fail-closed degradation to geom-only / `NoOpArbiter`.
"""

from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import re
import threading
from collections import OrderedDict, defaultdict
from pathlib import Path
from typing import Any, Callable, Protocol

from paperforge.worker.ocr_blueprint import (
    RE_BODY_VERB_AFTER_FIG,
    RE_FIG_CAP,
    RE_H1_NUM,
    RE_H2_NUM,
    RE_H3_NUM,
    RE_TBL_CAP,
    RE_TOP_LEVEL_ANCHOR,
    ROLE_CLASSES,
    DocumentBlueprint,
    PageVectorLayout,
    PdfNativeHints,
    build_document_blueprint,
    build_page_vector_layout_from_drawings,
    extract_pdf_native_hints_from_doc,
    extract_pdf_style,
    infer_authoritative_heading_level,
    infer_page_dims,
    norm_box,
)

logger = logging.getLogger(__name__)


def _import_pymupdf():
    """Import pymupdf without triggering the deprecated `fitz` stdout warning."""
    try:
        import pymupdf
        return pymupdf
    except ImportError:  # pragma: no cover
        import fitz
        return fitz

# ── Constants shared with export_ocr_arbiter_bundle.py (zero train/serve skew) ──

_MODELS_DIR = Path(__file__).resolve().parent / "models"
DEFAULT_MODELS_DIR = _MODELS_DIR
_ROLE_CLASSES = ROLE_CLASSES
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
_RE_BIO = re.compile(
    r"\b(?:received\s+(?:his|her|the)\s+(?:b\.?s\.?|m\.?s\.?|ph\.?d)|"
    r"obtained\s+(?:his|her)\s+ph\.?d|professor\s+of|research\s+interests?\s+include)\b",
    re.I,
)
_RE_CJK = re.compile(r"[\u4e00-\u9fff]")
_RE_PANEL_LETTER = re.compile(r"^\s*\(?[a-zA-Z]\)?\.?\s*$")
_RE_AXIS_UNIT = re.compile(
    r"(?:\((?:mV|ms|nm|μm|um|mm|cm|s|h|min|%|pA|nA|kDa|°C|Hz|MHz|mol|mg|ml|mL)\)|"
    r"\b(?:time|days?|hours?|concentration|voltage|current|size|counts?|intensity|wavelength|frequency)\b)",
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


class OCRArbiter(Protocol):
    """Unified Layer 2 arbitration contract consumed by OCR V3 seams."""

    mode: str

    def prepare_document(self, structured_blocks: list[dict]) -> DocumentBlueprint: ...

    def get_blueprint(self) -> DocumentBlueprint | None: ...

    def score_same_figure_pair(
        self, page: int, asset_a: dict, asset_b: dict, page_blocks: list[dict]
    ) -> float | None: ...

    def score_caption_match_group(
        self, page: int, legend: dict, asset_blocks: list[dict], page_blocks: list[dict]
    ) -> float | None: ...

    def score_inner_text_ownership(
        self, page: int, text_block: dict, figure: dict, page_blocks: list[dict]
    ) -> float | None: ...

    def arbitrate_ambiguous_roles(self, structured_blocks: list[dict]) -> list[dict[str, Any]]: ...

    def drain_shadow_events(self) -> list[dict[str, Any]]: ...

    def runtime_identity(self) -> dict[str, str]: ...

    def close(self) -> None: ...


class NoOpArbiter:
    """Zero-overhead Layer 1 fallback when arbiter is disabled or unavailable."""

    mode: str = "off"
    has_vision: bool = False

    def prepare_document(self, structured_blocks: list[dict]) -> DocumentBlueprint:
        return DocumentBlueprint()

    def get_blueprint(self) -> DocumentBlueprint | None:
        return None

    def score_same_figure_pair(self, page: int, asset_a: dict, asset_b: dict, page_blocks: list[dict]) -> float | None:
        return None

    def score_caption_match_group(
        self, page: int, legend: dict, asset_blocks: list[dict], page_blocks: list[dict]
    ) -> float | None:
        return None

    def score_inner_text_ownership(
        self, page: int, text_block: dict, figure: dict, page_blocks: list[dict]
    ) -> float | None:
        return None

    def arbitrate_ambiguous_roles(self, structured_blocks: list[dict]) -> list[dict[str, Any]]:
        return []

    def record_shadow_event(self, event: dict[str, Any]) -> None:
        pass

    def drain_shadow_events(self) -> list[dict[str, Any]]:
        return []

    def runtime_identity(self) -> dict[str, str]:
        return {
            "arbiter_mode": "off",
            "arbiter_bundle_version": "none",
            "arbiter_backend": "noop",
        }

    def close(self) -> None:
        pass


# ── Process-wide singleton bundle loader (SHA-256 verified, lazy imports) ──

_BUNDLE_LOCK = threading.Lock()
_BUNDLE_CACHE: dict[tuple[str, bool], dict[str, Any]] = {}


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _load_shared_bundle(models_dir: Path, allow_onnx: bool = True) -> dict[str, Any] | None:
    cache_key = (str(models_dir.resolve()), bool(allow_onnx))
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

        vocab_index = {str(term): idx for idx, term in enumerate(store["seam1_vocab_terms"].tolist())}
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


# ── Pure-NumPy inference & feature primitives (zero torch / lightgbm / sklearn) ──


def _is_raw_asset(b: dict[str, Any]) -> bool:
    rl = str(b.get("raw_label") or "").lower()
    return rl in ("image", "figure", "chart") or str(b.get("role") or "") in ("figure_asset", "media_asset")


def _numpy_roi_align_mean(feat_chw: Any, boxes_norm: list[tuple[float, float, float, float]]) -> Any:
    import numpy as np

    c, fh, fw = feat_chw.shape
    n = len(boxes_norm)
    if n == 0:
        return np.zeros((0, c), dtype=np.float32)

    out = np.zeros((n, c), dtype=np.float32)
    rel = (0.25, 0.75)
    for idx, (x0n, y0n, x1n, y1n) in enumerate(boxes_norm):
        x0, y0 = x0n * fw, y0n * fh
        x1, y1 = max(x0 + 0.5, x1n * fw), max(y0 + 0.5, y1n * fh)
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
    """Vectorized 2D (n_rows x n_trees) pure-NumPy LightGBM traversal (~15x faster than per-tree loop)."""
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
    n_trees = len(roots)
    if n_trees == 0:
        return np.full((n,), 0.5, dtype=np.float32)
    X64 = np.asarray(X, dtype=np.float64)
    cur = np.broadcast_to(np.asarray(roots, dtype=np.int32)[None, :], (n, n_trees)).copy()
    while True:
        f = feat[cur]
        active = f >= 0
        if not np.any(active):
            break
        r_idx, c_idx = np.nonzero(active)
        nodes = cur[r_idx, c_idx]
        go_left = X64[r_idx, f[r_idx, c_idx]] <= thr[nodes]
        cur[r_idx, c_idx] = np.where(go_left, left[nodes], right[nodes])
    raw = val[cur].sum(axis=1, dtype=np.float64)
    return (1.0 / (1.0 + np.exp(-np.clip(raw, -30.0, 30.0)))).astype(np.float32)


def _tfidf_svd_transform(texts: list[str], vocab_index: dict[str, int], idf: Any, svd_components: Any) -> Any:
    """Exact sklearn TfidfVectorizer(ngram_range=(1,2), sublinear_tf=True, norm='l2') + TruncatedSVD(32)."""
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
        cnts = np.fromiter(counts.values(), dtype=np.float32)
        w = (1.0 + np.log(cnts)) * idf[idxs]
        norm = float(np.linalg.norm(w))
        if norm > 0.0:
            w = w / norm
            out[row_i] = svd_components[:, idxs] @ w
    return out


def extract_seam1_block_features(
    structured_blocks: list[dict[str, Any]],
    blueprint: DocumentBlueprint | None = None,
    indices: list[int] | None = None,
) -> tuple[Any, list[str], list[dict[str, Any]]]:
    """Single source of truth for Seam 1 features (52 dims: local + real PDF style + Blueprint)."""
    import numpy as np

    bp = blueprint if blueprint is not None else build_document_blueprint(structured_blocks)
    target_indices = list(range(len(structured_blocks))) if indices is None else list(indices)
    if not target_indices:
        return np.zeros((0, 52), dtype=np.float32), [], []

    max_page = max(1, bp.total_pages)
    by_page: dict[int, list[int]] = defaultdict(list)
    for i, b in enumerate(structured_blocks):
        by_page[int(b.get("page") or 1)].append(i)

    page_dims: dict[int, tuple[float, float]] = {}
    page_med_h: dict[int, float] = {}
    page_med_w: dict[int, float] = {}
    for pg, idxs in by_page.items():
        fpw, fph = infer_page_dims([structured_blocks[i] for i in idxs])
        page_dims[pg] = (fpw, fph)
        hs, ws = [], []
        for i in idxs:
            x0, y0, x1, y1 = norm_box(structured_blocks[i], fpw, fph)
            if x1 > x0 and y1 > y0:
                ws.append(x1 - x0)
                hs.append(y1 - y0)
        page_med_h[pg] = float(np.median(hs)) if hs else 0.03
        page_med_w[pg] = float(np.median(ws)) if ws else 0.40

    feats: list[list[float]] = []
    texts: list[str] = []
    styles: list[dict[str, Any]] = []

    for i in target_indices:
        b = structured_blocks[i]
        pg = int(b.get("page") or 1)
        bid = str(b.get("block_id") or "")
        fpw, fph = page_dims[pg]
        x0, y0, x1, y1 = norm_box(b, fpw, fph)
        w, h = max(0.0, x1 - x0), max(0.0, y1 - y0)
        gap_above = gap_below = 1.0
        prev_rl = next_rl = _ROLE_RAW_TO_ID["other"]
        prev_len = next_len = 0.0
        if i > 0 and int(structured_blocks[i - 1].get("page") or 0) == pg:
            _, _, _, py1 = norm_box(structured_blocks[i - 1], fpw, fph)
            gap_above = max(-0.2, min(1.0, y0 - py1))
            prev_rl = _ROLE_RAW_TO_ID.get(str(structured_blocks[i - 1].get("raw_label") or "").lower(), _ROLE_RAW_TO_ID["other"])
            prev_len = math.log1p(len(str(structured_blocks[i - 1].get("text") or "")))
        if i + 1 < len(structured_blocks) and int(structured_blocks[i + 1].get("page") or 0) == pg:
            _, ny0, _, _ = norm_box(structured_blocks[i + 1], fpw, fph)
            gap_below = max(-0.2, min(1.0, ny0 - y1))
            next_rl = _ROLE_RAW_TO_ID.get(str(structured_blocks[i + 1].get("raw_label") or "").lower(), _ROLE_RAW_TO_ID["other"])
            next_len = math.log1p(len(str(structured_blocks[i + 1].get("text") or "")))

        text = str(b.get("text") or "").strip()
        texts.append(text)
        n_chars = len(text)
        n_words = len(text.split())
        alpha = sum(1 for c in text if c.isalpha())
        upper = sum(1 for c in text if c.isupper())
        digits = sum(1 for c in text if c.isdigit())
        rl_str = str(b.get("raw_label") or "").lower()
        rl_id = _ROLE_RAW_TO_ID.get(rl_str, _ROLE_RAW_TO_ID["other"])

        st = extract_pdf_style(b)
        styles.append(st)
        if st["rel_override"] is not None:
            fs_ratio = st["rel_override"]
        elif st["font_size"] is not None and bp.has_body_style and bp.body_font_size:
            fs_ratio = max(0.4, min(3.5, st["font_size"] / bp.body_font_size))
        else:
            fs_ratio = 1.0
        is_bold = 1.0 if (st["is_bold"] and not bp.body_is_bold) else 0.0
        is_italic = 1.0 if (st["is_italic"] and not bp.body_is_italic) else 0.0
        is_colored = 1.0 if (st["is_colored"] and not bp.body_is_colored) else 0.0

        cid = bp.cluster_by_key.get((pg, bid))
        cluster_spread = (bp.cluster_page_spread.get(cid, 0) / float(max_page)) if cid else 0.0
        matches_body = 1.0 if bp.matches_body_style(b) else 0.0
        matches_cap = 1.0 if bp.matches_caption_style(b) else 0.0
        is_chrome = 1.0 if (pg, bid) in bp.repeating_chrome_keys else 0.0
        after_ref = 1.0 if (bp.ref_start_page is not None and pg >= bp.ref_start_page) else 0.0

        p_idxs = by_page[pg]
        pos_in_page = p_idxs.index(i) / max(1, len(p_idxs) - 1) if len(p_idxs) > 1 else 0.5

        feats.append([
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
            pg / float(max_page),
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
            1.0 if RE_FIG_CAP.match(text) else 0.0,
            1.0 if RE_TBL_CAP.match(text) else 0.0,
            1.0 if _RE_NUM_HEAD.match(text) else 0.0,
            1.0 if _RE_ROMAN_HEAD.match(text) else 0.0,
            1.0 if _RE_STD_HEAD.match(text) else 0.0,
            float(min(4, len(_RE_BIB.findall(text)))),
            1.0 if _RE_BIO.search(text) else 0.0,
            1.0 if _RE_CJK.search(text) else 0.0,
            is_colored,
            matches_body,
            matches_cap,
            cluster_spread,
            is_chrome,
            after_ref,
        ])

    return np.asarray(feats, dtype=np.float32), texts, styles


def extract_asset_geom_features(
    asset: dict[str, Any],
    page_blocks: list[dict[str, Any]],
    total_pages: int = 1,
) -> Any:
    """Single source of truth for Asset Visual Semantic head (14-dim geom + context)."""
    import numpy as np

    fpw, fph = infer_page_dims(page_blocks or [asset])
    x0, y0, x1, y1 = norm_box(asset, fpw, fph)
    w, h = max(1e-5, x1 - x0), max(1e-5, y1 - y0)
    area = w * h
    aspect = min(10.0, w / h)
    pg = int(asset.get("page") or asset.get("page_num") or 1)
    mp = max(1, total_pages, pg)

    n_page_assets = 0
    near_bio = 0.0
    near_fig_cap = 0.0
    min_cap_dist = 2.0
    for ob in page_blocks:
        if _is_raw_asset(ob):
            n_page_assets += 1
            continue
        otxt = str(ob.get("text") or "").strip()
        if not otxt:
            continue
        ox0, oy0, ox1, oy1 = norm_box(ob, fpw, fph)
        gx = max(0.0, max(x0, ox0) - min(x1, ox1))
        gy = max(0.0, max(y0, oy0) - min(y1, oy1))
        d = math.hypot(gx, gy)
        if _RE_BIO.search(otxt) and d <= 0.18:
            near_bio = 1.0
        if RE_FIG_CAP.match(otxt):
            min_cap_dist = min(min_cap_dist, d)
            if d <= 0.25:
                near_fig_cap = 1.0

    return np.array([
        x0, y0, x1, y1, w, h, area, aspect,
        pg / float(mp),
        1.0 if pg == 1 else 0.0,
        1.0 if pg >= max(2, mp - 1) else 0.0,
        near_bio,
        near_fig_cap,
        min(2.0, min_cap_dist),
        float(n_page_assets),
    ], dtype=np.float32)


def extract_table_asset_geom_features(
    asset: dict[str, Any],
    page_blocks: list[dict[str, Any]],
    vlayout: PageVectorLayout | None = None,
) -> Any:
    """Single source of truth for Image-Table semantic head (14-dim geom + PDF vector rules)."""
    import numpy as np

    fpw, fph = infer_page_dims(page_blocks or [asset])
    x0, y0, x1, y1 = norm_box(asset, fpw, fph)
    w, h = max(1e-5, x1 - x0), max(1e-5, y1 - y0)
    area = w * h
    aspect = min(10.0, w / h)

    min_tbl_dist = 2.0
    min_fig_dist = 2.0
    tbl_cap_above = 0.0
    for ob in page_blocks:
        if _is_raw_asset(ob) or str(ob.get("raw_label") or "").lower() == "table":
            continue
        otxt = str(ob.get("text") or "").strip()
        if not otxt:
            continue
        ox0, oy0, ox1, oy1 = norm_box(ob, fpw, fph)
        gx = max(0.0, max(x0, ox0) - min(x1, ox1))
        gy = max(0.0, max(y0, oy0) - min(y1, oy1))
        d = math.hypot(gx, gy)
        if RE_TBL_CAP.match(otxt) and not RE_BODY_VERB_AFTER_FIG.match(otxt):
            if d < min_tbl_dist:
                min_tbl_dist = d
            if oy1 <= y0 + 0.03 and d <= 0.12:
                tbl_cap_above = 1.0
        elif RE_FIG_CAP.match(otxt) and not RE_BODY_VERB_AFTER_FIG.match(otxt):
            if d < min_fig_dist:
                min_fig_dist = d

    has_vl = 1.0 if vlayout is not None else 0.0
    h_rule_cnt = float(vlayout.count_h_rules_in_box((x0, y0, x1, y1))) if vlayout is not None else 0.0
    in_tbl_band = 1.0 if (vlayout is not None and vlayout.overlaps_table_band((x0, y0, x1, y1))) else 0.0

    return np.array([
        x0, y0, x1, y1, w, h, area, aspect,
        min(2.0, min_tbl_dist),
        min(2.0, min_fig_dist),
        tbl_cap_above,
        has_vl,
        min(10.0, h_rule_cnt),
        in_tbl_band,
    ], dtype=np.float32)


def extract_pair_geom_features(
    bi: dict[str, Any],
    bj: dict[str, Any],
    page_blocks: list[dict[str, Any]],
    asset_blocks: list[dict[str, Any]],
    blueprint: DocumentBlueprint | None = None,
) -> Any:
    """Single source of truth for Seams 2-4 pair features (50 dims: 42 geom/lex + 8 PDF style/Blueprint)."""
    import numpy as np

    fpw, fph = infer_page_dims(page_blocks or [bi, bj])
    ax0, ay0, ax1, ay1 = norm_box(bi, fpw, fph)
    bx0, by0, bx1, by1 = norm_box(bj, fpw, fph)
    aw, ah = max(1e-5, ax1 - ax0), max(1e-5, ay1 - ay0)
    bw, bh = max(1e-5, bx1 - bx0), max(1e-5, by1 - by0)
    acx, acy = 0.5 * (ax0 + ax1), 0.5 * (ay0 + ay1)
    bcx, bcy = 0.5 * (bx0 + bx1), 0.5 * (by0 + by1)

    dx, dy = bcx - acx, bcy - acy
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
        ox0, oy0, ox1, oy1 = norm_box(other, fpw, fph)
        ocx, ocy = 0.5 * (ox0 + ox1), 0.5 * (oy0 + oy1)
        if ux0 <= ocx <= ux1 and uy0 <= ocy <= uy1:
            obstruction_text_cnt += 1

    dists_to_assets = []
    for ab in asset_blocks:
        ox0, oy0, ox1, oy1 = norm_box(ab, fpw, fph)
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
    is_fig_pref = 1.0 if RE_FIG_CAP.match(txt) else 0.0
    is_tbl_pref = 1.0 if RE_TBL_CAP.match(txt) else 0.0
    is_panel_let = 1.0 if (tlen <= 4 and _RE_PANEL_LETTER.match(txt)) else 0.0
    has_axis_tok = 1.0 if _RE_AXIS_UNIT.search(txt) else 0.0
    has_math = 1.0 if ("$" in txt or "=" in txt) else 0.0
    ends_period = 1.0 if txt.endswith(".") else 0.0
    is_long_prose = 1.0 if (tlen >= 120 and not is_fig_pref and not is_tbl_pref) else 0.0

    # 8 Authoritative PDF native typography + Blueprint features for block bi
    st_i = extract_pdf_style(bi)
    has_style_i = 1.0 if st_i["has_style"] else 0.0
    if st_i["rel_override"] is not None:
        fs_ratio_i = max(0.4, min(2.5, float(st_i["rel_override"])))
    elif st_i["font_size"] is not None and blueprint is not None and blueprint.has_body_style and blueprint.body_font_size:
        fs_ratio_i = max(0.4, min(2.5, st_i["font_size"] / blueprint.body_font_size))
    else:
        fs_ratio_i = 1.0
    is_bold_i = 1.0 if st_i["is_bold"] else 0.0
    is_italic_i = 1.0 if st_i["is_italic"] else 0.0
    matches_body_i = 1.0 if (blueprint is not None and blueprint.matches_body_style(bi)) else 0.0
    matches_cap_i = 1.0 if (blueprint is not None and blueprint.matches_caption_style(bi)) else 0.0
    same_fam_body_i = (
        1.0
        if (blueprint is not None and blueprint.body_font_family and st_i["font_family"] == blueprint.body_font_family)
        else 0.0
    )
    cap_distinct = 1.0 if (blueprint is not None and blueprint.caption_style_distinct_from_body) else 0.0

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
        has_style_i, fs_ratio_i, is_bold_i, is_italic_i,
        matches_body_i, matches_cap_i, same_fam_body_i, cap_distinct,
    ], dtype=np.float32)


_pair_geom_features = extract_pair_geom_features


class HybridOCRArbiter:
    """Per-paper Layer 2 arbiter holding a shared DocumentBlueprint & bounded 16-page feature cache."""

    MAX_CACHED_PAGES = 16

    def __init__(
        self,
        *,
        mode: str = "hybrid",
        pdf_path: Path | str | None = None,
        page_image_provider: Callable[[int], Any] | None = None,
        models_dir: Path | None = None,
        allow_onnx: bool = True,
    ) -> None:
        self.mode = mode
        self._pdf_path = Path(pdf_path) if pdf_path else None
        self._page_image_provider = page_image_provider
        self._models_dir = models_dir or _MODELS_DIR
        self._bundle = _load_shared_bundle(self._models_dir, allow_onnx=allow_onnx) if mode != "off" else None
        if self._bundle is None:
            self.mode = "off"
        self.has_vision = bool(self._bundle and self._bundle.get("has_vision"))
        self._feat_cache: OrderedDict[int, Any] = OrderedDict()
        self._vector_cache: OrderedDict[int, PageVectorLayout | None] = OrderedDict()
        self._fitz_doc: Any = None
        self._pdf_hints: PdfNativeHints | None = None
        self._pdf_hints_loaded: bool = False
        self._blueprint: DocumentBlueprint | None = None
        self._shadow_events: list[dict[str, Any]] = []

    def _ensure_pdf_hints(self) -> PdfNativeHints | None:
        if self._pdf_hints_loaded:
            return self._pdf_hints
        self._pdf_hints_loaded = True
        if self._pdf_path is not None and self._pdf_path.is_file():
            try:
                fitz = _import_pymupdf()

                if self._fitz_doc is None:
                    self._fitz_doc = fitz.open(str(self._pdf_path))
                self._pdf_hints = extract_pdf_native_hints_from_doc(self._fitz_doc)
            except Exception:
                self._pdf_hints = None
        return self._pdf_hints

    def prepare_document(self, structured_blocks: list[dict]) -> DocumentBlueprint:
        """Compute and cache Layer 0 DocumentBlueprint (with PDF native TOC/dest/xref hints) once per paper."""
        self._blueprint = build_document_blueprint(structured_blocks, pdf_hints=self._ensure_pdf_hints())
        return self._blueprint

    def get_blueprint(self) -> DocumentBlueprint | None:
        return self._blueprint

    def runtime_identity(self) -> dict[str, str]:
        """Return the EFFECTIVE runtime identity of this initialized arbiter instance."""
        if self.mode == "off" or self._bundle is None:
            return {
                "arbiter_mode": self.mode,
                "arbiter_bundle_version": "none" if self.mode == "off" else "unavailable",
                "arbiter_backend": "noop",
            }
        manifest = self._bundle.get("manifest") or {}
        bver = str(manifest.get("bundle_version") or "unknown")
        heads_sha = str(((manifest.get("files") or {}).get("ocr_arbiter_heads.npz") or {}).get("sha256") or "")[:8]
        bundle_id = f"{bver}:{heads_sha}" if heads_sha else bver
        return {
            "arbiter_mode": self.mode,
            "arbiter_bundle_version": bundle_id,
            "arbiter_backend": "onnx_vision" if self.has_vision else "numpy_geom",
        }

    def get_page_vector_layout(self, page_num: int) -> PageVectorLayout | None:
        """Lazily extract & cache PDF native vector rules/table bands for one page (<2 ms)."""
        if page_num in self._vector_cache:
            self._vector_cache.move_to_end(page_num)
            return self._vector_cache[page_num]
        if self._pdf_path is None or not self._pdf_path.is_file():
            self._vector_cache[page_num] = None
            return None
        layout: PageVectorLayout | None = None
        try:
            fitz = _import_pymupdf()

            if self._fitz_doc is None:
                self._fitz_doc = fitz.open(str(self._pdf_path))
            if 1 <= page_num <= len(self._fitz_doc):
                pg = self._fitz_doc[page_num - 1]
                get_cd = getattr(pg, "get_cdrawings", None)
                drawings = get_cd() if callable(get_cd) else pg.get_drawings()
                layout = build_page_vector_layout_from_drawings(
                    page_num, drawings, float(pg.rect.width), float(pg.rect.height)
                )
        except Exception:
            layout = None
        self._vector_cache[page_num] = layout
        while len(self._vector_cache) > 32:
            self._vector_cache.popitem(last=False)
        return layout

    def _get_page_feature_map(self, page: int) -> Any | None:
        if not self.has_vision or self._bundle is None:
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
        elif self._pdf_path is not None and self._pdf_path.is_file():
            img_rgb = self._render_pdf_page_rgb(page)

        if img_rgb is None:
            return None

        try:
            import numpy as np

            mean_rgb = np.array([0.485, 0.456, 0.406], dtype=np.float32).reshape(1, 3, 1, 1)
            std_rgb = np.array([0.229, 0.224, 0.225], dtype=np.float32).reshape(1, 3, 1, 1)
            x = np.asarray(img_rgb, dtype=np.float32)
            if x.ndim != 3 or x.shape[2] != 3:
                return None
            x = x.transpose(2, 0, 1)[None, :, :, :] / 255.0
            x = (x - mean_rgb) / std_rgb
            feat = self._bundle["ort_sess"].run(None, {"image": x})[0][0]
            self._feat_cache[page] = feat
            while len(self._feat_cache) > self.MAX_CACHED_PAGES:
                self._feat_cache.popitem(last=False)
            return feat
        except Exception as exc:
            logger.debug("OCRArbiter visual pass failed on p%s: %s", page, exc)
            return None

    def _render_pdf_page_rgb(self, page_num: int, target_w: int = 384, target_h: int = 512) -> Any | None:
        try:
            fitz = _import_pymupdf()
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
        asset_blocks = [b for b in page_blocks if _is_raw_asset(b)] or [pairs[0][1]]
        xg = np.vstack([
            extract_pair_geom_features(bi, bj, page_blocks, asset_blocks, blueprint=self._blueprint)
            for bi, bj in pairs
        ]).astype(np.float32)

        feat_chw = self._get_page_feature_map(page)
        if feat_chw is not None:
            fpw, fph = infer_page_dims(page_blocks or [pairs[0][0], pairs[0][1]])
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
                b1, b2 = norm_box(bi, fpw, fph), norm_box(bj, fpw, fph)
                ub = (min(b1[0], b2[0]), min(b1[1], b2[1]), max(b1[2], b2[2]), max(b1[3], b2[3]))
                pair_triplets.append((_reg(b1), _reg(b2), _reg(ub)))

            all_vecs = _numpy_roi_align_mean(feat_chw, box_list)
            i_idx = np.fromiter((t[0] for t in pair_triplets), dtype=np.int32, count=len(pairs))
            j_idx = np.fromiter((t[1] for t in pair_triplets), dtype=np.int32, count=len(pairs))
            u_idx = np.fromiter((t[2] for t in pair_triplets), dtype=np.int32, count=len(pairs))

            vi, vj, vu = all_vecs[i_idx], all_vecs[j_idx], all_vecs[u_idx]
            cos_ij = np.sum(vi * vj, axis=1) / (np.linalg.norm(vi, axis=1) * np.linalg.norm(vj, axis=1) + 1e-6)
            l2_ij = np.linalg.norm(vi - vj, axis=1)
            raw_vis = np.hstack([vi, vu]).astype(np.float32)
            pca_proj = (raw_vis - store[f"{task_name}__pca_mean"]) @ store[f"{task_name}__pca_components"].T
            xc = np.hstack([cos_ij[:, None], l2_ij[:, None], pca_proj]).astype(np.float32)
            expected_g = int(store.get(f"{task_name}__geom_dim", np.array([42]))[0])
            xg_use = xg[:, :expected_g] if xg.shape[1] > expected_g else xg
            return [float(p) for p in _numpy_lgbm_predict_proba(f"{task_name}_vis", store, np.hstack([xg_use, xc]))]

        expected_g = int(store.get(f"{task_name}__geom_dim", np.array([42]))[0])
        xg_use = xg[:, :expected_g] if xg.shape[1] > expected_g else xg
        return [float(p) for p in _numpy_lgbm_predict_proba(f"{task_name}_geom", store, xg_use)]

    def score_same_figure_pairs_batch(
        self, page: int, pairs: list[tuple[dict, dict]], page_blocks: list[dict]
    ) -> list[float] | None:
        return self._score_pair_task_batch("same_figure", page, pairs, page_blocks)

    def score_same_figure_pair(
        self, page: int, asset_a: dict, asset_b: dict, page_blocks: list[dict]
    ) -> float | None:
        res = self._score_pair_task_batch("same_figure", page, [(asset_a, asset_b)], page_blocks)
        return res[0] if res else None

    def score_caption_match_groups_batch(
        self,
        page: int,
        items: list[tuple[dict, list[dict]]],
        page_blocks: list[dict],
    ) -> list[float | None] | None:
        if not items or self._bundle is None or self.mode == "off":
            return None
        flat_pairs: list[tuple[dict, dict]] = []
        slices: list[tuple[int, int]] = []
        for legend, asset_blocks in items:
            start = len(flat_pairs)
            for a in asset_blocks:
                flat_pairs.append((legend, a))
            slices.append((start, len(flat_pairs)))
        if not flat_pairs:
            return [None for _ in items]
        flat_scores = self._score_pair_task_batch("caption_match", page, flat_pairs, page_blocks)
        if not flat_scores:
            return None
        out: list[float | None] = []
        for start, end in slices:
            if end <= start:
                out.append(None)
            else:
                out.append(float(sum(flat_scores[start:end]) / (end - start)))
        return out

    def score_caption_match_group(
        self, page: int, legend: dict, asset_blocks: list[dict], page_blocks: list[dict]
    ) -> float | None:
        if not asset_blocks or self._bundle is None or self.mode == "off":
            return None
        scores = self._score_pair_task_batch("caption_match", page, [(legend, a) for a in asset_blocks], page_blocks)
        return float(sum(scores) / len(scores)) if scores else None

    def _figure_asset_blocks(self, figure: dict, page_blocks: list[dict], ref_block: dict | None = None) -> list[dict]:
        asset_ids = {str(a.get("block_id")) for a in (figure.get("matched_assets") or []) if a.get("block_id") is not None}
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
        self, page: int, text_blocks: list[dict], figure: dict, page_blocks: list[dict]
    ) -> list[float] | None:
        if not text_blocks or self._bundle is None or self.mode == "off":
            return None
        asset_blocks = self._figure_asset_blocks(figure, page_blocks, text_blocks[0])
        if not asset_blocks:
            return None
        n_a = len(asset_blocks)
        flat = self._score_pair_task_batch("inner_text", page, [(tb, a) for tb in text_blocks for a in asset_blocks], page_blocks)
        if not flat:
            return None
        return [float(max(flat[idx * n_a : (idx + 1) * n_a])) for idx in range(len(text_blocks))]

    def score_inner_text_ownership(
        self, page: int, text_block: dict, figure: dict, page_blocks: list[dict]
    ) -> float | None:
        res = self.score_inner_text_batch(page, [text_block], figure, page_blocks)
        return res[0] if res else None

    def score_assets_real_figure_batch(
        self,
        page: int,
        assets: list[dict],
        page_blocks: list[dict],
        total_pages: int = 1,
    ) -> list[float] | None:
        """Score P(asset is a real scientific figure) vs logo/portrait/decorative chrome."""
        if not assets or self._bundle is None or self.mode == "off":
            return None
        store = self._bundle["store"]
        if "asset_real_fig_geom__roots" not in store:
            return None
        import numpy as np

        tp = max(total_pages, self._blueprint.total_pages if self._blueprint else 1)
        xg = np.vstack([extract_asset_geom_features(a, page_blocks, tp) for a in assets]).astype(np.float32)
        feat_chw = self._get_page_feature_map(page)
        if feat_chw is not None and "asset_real_fig_vis__roots" in store:
            fpw, fph = infer_page_dims(page_blocks or assets)
            boxes = [norm_box(a, fpw, fph) for a in assets]
            vecs = _numpy_roi_align_mean(feat_chw, boxes)
            pca_proj = (vecs - store["asset_real_fig__pca_mean"]) @ store["asset_real_fig__pca_components"].T
            X = np.hstack([xg, pca_proj.astype(np.float32)])
            return [float(p) for p in _numpy_lgbm_predict_proba("asset_real_fig_vis", store, X)]
        return [float(p) for p in _numpy_lgbm_predict_proba("asset_real_fig_geom", store, xg)]

    def score_assets_is_table_batch(
        self,
        page: int,
        assets: list[dict],
        page_blocks: list[dict],
        vlayout: PageVectorLayout | None = None,
    ) -> list[float] | None:
        """Score P(image asset is actually an image-based table) using same ONNX backbone + PDF vector rules."""
        if not assets or self._bundle is None or self.mode == "off":
            return None
        store = self._bundle["store"]
        if "asset_is_table_geom__roots" not in store:
            return None
        import numpy as np

        vl = vlayout if vlayout is not None else self.get_page_vector_layout(page)
        xg = np.vstack([extract_table_asset_geom_features(a, page_blocks, vl) for a in assets]).astype(np.float32)
        feat_chw = self._get_page_feature_map(page)
        if feat_chw is not None and "asset_is_table_vis__roots" in store:
            fpw, fph = infer_page_dims(page_blocks or assets)
            boxes = [norm_box(a, fpw, fph) for a in assets]
            vecs = _numpy_roi_align_mean(feat_chw, boxes)
            pca_proj = (vecs - store["asset_is_table__pca_mean"]) @ store["asset_is_table__pca_components"].T
            return [float(p) for p in _numpy_lgbm_predict_proba("asset_is_table_vis", store, np.hstack([xg, pca_proj]))]
        return [float(p) for p in _numpy_lgbm_predict_proba("asset_is_table_geom", store, xg)]

    def arbitrate_ambiguous_roles(self, structured_blocks: list[dict]) -> list[dict[str, Any]]:
        """Seam 1: Layer 0 global deterministic facts + PDF style authority + Style-Cluster pooled MLP."""
        if self._bundle is None or self.mode == "off" or not structured_blocks:
            return []
        import numpy as np

        store = self._bundle["store"]
        vocab_index = self._bundle["vocab_index"]
        bp = build_document_blueprint(structured_blocks, pdf_hints=self._ensure_pdf_hints())
        self._blueprint = bp
        decisions: list[dict[str, Any]] = []

        def _emit(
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

        _RE_NON_IMRAD_HEAD = re.compile(
            r"^\s*(?:lay\s+summary|graphical\s+abstract|highlights|key\s+points|"
            r"nomenclature|abbreviations|glossary|clinical\s+significance|"
            r"significance\s+statement|anatomical\s+study|case\s+presentation|"
            r"supporting\s+information|supplementary\s+(?:material|data|information)|"
            r"research\s+in\s+context|author\s+summary)\s*$",
            re.I,
        )
        page_dims_cache: dict[int, tuple[float, float]] = {}

        # ── Pass 1A: Layer 0 Global Deterministic Facts & PDF Native Style Authority ──
        for b in structured_blocks:
            old_role = str(b.get("role") or "")
            if b.get("_object_owner_id"):
                continue
            pg = int(b.get("page") or 1)
            bid = str(b.get("block_id") or "")
            key = (pg, bid)
            rl_low = str(b.get("raw_label") or "").lower()
            macro_zone = bp.macro_zone_for(b)

            # Stamp non-destructive split-paragraph continuation link
            prev_cont = bp.split_continuation_prev.get(key)
            if prev_cont is not None and self.mode == "hybrid":
                b["_continues_prev_paragraph"] = [prev_cont[0], prev_cont[1]]

            # (0) Cross-page repeating chrome (strictly margin/edge bands; never demote mid-body prose!)
            if key in bp.repeating_chrome_keys and old_role in ("unknown_structural", "body_paragraph", "footnote", "figure_caption_candidate"):
                can_demote = True
                if old_role == "body_paragraph" and rl_low not in ("header", "footer", "number", "aside_text"):
                    if pg not in page_dims_cache:
                        page_dims_cache[pg] = infer_page_dims([x for x in structured_blocks if int(x.get("page") or 1) == pg])
                    nb_c = norm_box(b, *page_dims_cache[pg])
                    can_demote = nb_c[3] <= 0.13 or nb_c[1] >= 0.87 or nb_c[2] <= 0.12 or nb_c[0] >= 0.88
                if can_demote:
                    _emit(b, old_role, "noise", 0.99, "blueprint_repeating_chrome", render_default=False, index_default=False)
                    continue

            # (1) Provider authority for equations & empty-text chrome images
            if old_role == "unknown_structural":
                if rl_low in ("header_image", "footer_image"):
                    _emit(b, old_role, "noise", 0.95, "provider_chrome_image_noise", render_default=False, index_default=False)
                    continue
                if rl_low == "display_formula":
                    _emit(b, old_role, "display_formula", 0.95, "provider_display_formula_authority")
                    continue
                if rl_low == "formula_number":
                    _emit(b, old_role, "formula_number", 0.95, "provider_formula_number_authority", render_default=False, index_default=False)
                    continue
                if key in bp.formula_connector_keys:
                    _emit(b, old_role, "body_paragraph", 0.96, "blueprint_formula_connector")
                    continue
                # (1a) PDF native vector header/footer rule authority (lazy, text-only margin unknowns)
                if rl_low in ("text", "header", "footer", "number", "aside_text") and self._pdf_path is not None:
                    if pg not in page_dims_cache:
                        page_dims_cache[pg] = infer_page_dims([x for x in structured_blocks if int(x.get("page") or 1) == pg])
                    nb = norm_box(b, *page_dims_cache[pg])
                    if nb[3] <= 0.14 or nb[1] >= 0.86:
                        vlayout = self.get_page_vector_layout(pg)
                        if vlayout is not None and (vlayout.is_above_header_rule(nb) or vlayout.is_below_footer_rule(nb)):
                            _emit(b, old_role, "noise", 0.97, "blueprint_vector_chrome_rule", render_default=False, index_default=False)
                            continue

            txt = str(b.get("text") or "").strip()
            if not txt:
                continue
            lower = txt.lower()
            st = extract_pdf_style(b)

            # (1a-toc) Publisher-authored PDF TOC authority (anti-pollution verified: explicit numbering > TOC > style)
            toc_role = bp.toc_heading_level_by_key.get(key)
            if toc_role is not None and not _RE_NON_HEADING_GUARD.search(txt) and not _RE_BIO.search(txt):
                if RE_H3_NUM.match(txt):
                    resolved_toc_role = "sub_subsection_heading"
                elif RE_H2_NUM.match(txt):
                    resolved_toc_role = "subsection_heading"
                elif RE_H1_NUM.match(txt) or RE_TOP_LEVEL_ANCHOR.match(txt):
                    resolved_toc_role = "section_heading"
                elif bp.toc_is_flat:
                    resolved_toc_role = infer_authoritative_heading_level(txt, st, bp, str(b.get("seed_role") or ""))
                else:
                    resolved_toc_role = toc_role

                if old_role in ("unknown_structural", "body_paragraph"):
                    # Conflict gate: promoting body_paragraph -> heading requires corroborating
                    # numbering, paragraph_title label, or non-body typography (else HOLD!).
                    if old_role == "body_paragraph":
                        has_num = bool(RE_H1_NUM.match(txt) or RE_H2_NUM.match(txt) or RE_H3_NUM.match(txt) or RE_TOP_LEVEL_ANCHOR.match(txt))
                        style_contradicts = bool(
                            rl_low == "text"
                            and not has_num
                            and bp.has_body_style
                            and st["has_style"]
                            and bp.matches_body_style(b)
                        )
                        if style_contradicts or (len(txt) > 105 and not has_num and rl_low != "paragraph_title"):
                            continue
                    _emit(b, old_role, resolved_toc_role, 0.98, "pdf_toc_heading_rescue")
                    continue
                if (
                    old_role in ("section_heading", "subsection_heading", "sub_subsection_heading")
                    and not bp.toc_is_flat
                    and resolved_toc_role != old_role
                ):
                    _emit(b, old_role, resolved_toc_role, 0.97, "pdf_toc_hierarchy_calibration")
                    continue

            # (1b) Deterministic standard top-level & non-IMRAD section anchor rescue
            if old_role == "unknown_structural" and RE_TOP_LEVEL_ANCHOR.match(txt) and len(txt) <= 80:
                _emit(b, old_role, "section_heading", 0.97, "blueprint_standard_section_anchor")
                continue
            if (
                old_role in ("unknown_structural", "body_paragraph")
                and macro_zone in ("FRONTMATTER", "ABSTRACT", "BODY")
                and _RE_NON_IMRAD_HEAD.match(txt)
                and not txt.endswith(".")
            ):
                _emit(b, old_role, infer_authoritative_heading_level(txt, st, bp, str(b.get("seed_role") or "")), 0.95, "viterbi_non_imrad_heading_rescue")
                continue

            # (1c) 1D Viterbi macro-zone guard: spurious abstract_heading deep in BODY/REFERENCES
            if old_role == "abstract_heading" and pg >= 3 and macro_zone in ("BODY", "REFERENCES"):
                _emit(b, old_role, "section_heading" if len(txt) <= 40 else "body_paragraph", 0.94, "viterbi_spurious_abstract_guard")
                continue

            # (2) Elsevier spaced "A B S T R A C T" / "ARTICLE INFO" frontmatter normalization
            if pg <= 2 and len(txt) <= 24:
                if re.sub(r"\s+", "", lower) == "abstract" and old_role in ("body_paragraph", "section_heading", "subsection_heading", "unknown_structural"):
                    _emit(b, old_role, "abstract_heading", 0.99, "pdf_spaced_abstract_fix")
                    continue
                if lower == "article info" and old_role in ("body_paragraph", "section_heading", "subsection_heading", "unknown_structural"):
                    _emit(b, old_role, "frontmatter_noise", 0.99, "pdf_article_info_noise", render_default=False, index_default=False)
                    continue

            # (3) Body-style fake-caption demotion (unowned prose mislabeled as figure_caption/candidate)
            if old_role in ("figure_caption", "figure_caption_candidate") and bp.is_body_prose_masquerading_as_caption(b):
                _emit(b, old_role, "body_paragraph", 0.95, "blueprint_body_style_caption_demote")
                continue

            # (4) PDF-style-backed rescue of numbered headings mislabeled as body_paragraph
            if (
                old_role == "body_paragraph"
                and 4 <= len(txt) <= 115
                and not txt.endswith(".")
                and not _RE_NON_HEADING_GUARD.search(txt)
                and not _RE_BIO.search(txt)
                and (RE_H2_NUM.match(txt) or RE_H3_NUM.match(txt) or _RE_ROMAN_HEAD.match(txt))
                and st["has_style"]
                and bp.has_body_style
                and bp.body_font_size
            ):
                fs_ratio = st["rel_override"] if st["rel_override"] is not None else (st["font_size"] / bp.body_font_size if st["font_size"] is not None else 1.0)
                matches_tier = (st["font_size_bucket"], st["font_family"]) in bp.tier_by_sig
                stands_out = (
                    fs_ratio >= 1.05
                    or (st["is_bold"] and not bp.body_is_bold)
                    or (st["is_italic"] and not bp.body_is_italic)
                    or (bool(st["font_family"]) and st["font_family"] != bp.body_font_family)
                )
                if matches_tier or stands_out:
                    _emit(b, old_role, infer_authoritative_heading_level(txt, st, bp, str(b.get("seed_role") or "")), 0.96, "pdf_style_numbered_heading_rescue")
                    continue

            # (5) PDF-style hierarchy calibration for inverted H3 headings
            if old_role == "sub_subsection_heading" and not RE_H3_NUM.match(txt):
                fs_ratio = 1.0
                if st["has_style"] and bp.has_body_style and bp.body_font_size:
                    fs_ratio = st["rel_override"] if st["rel_override"] is not None else (st["font_size"] / bp.body_font_size if st["font_size"] is not None else 1.0)
                if fs_ratio >= 1.25 or RE_TOP_LEVEL_ANCHOR.match(txt) or RE_H1_NUM.match(txt):
                    _emit(b, old_role, "section_heading", 0.95, "pdf_style_hierarchy_calibration")
                    continue
                if RE_H2_NUM.match(txt):
                    _emit(b, old_role, "subsection_heading", 0.95, "pdf_style_hierarchy_calibration")
                    continue

        # ── Pass 1B: Blueprint-Aware Seam 1 MLP + Style-Cluster Posterior Pooling ──
        candidate_indices: list[int] = []
        for idx, b in enumerate(structured_blocks):
            role = str(b.get("role") or "")
            txt = str(b.get("text") or "").strip()
            if not txt:
                continue
            rl_low = str(b.get("raw_label") or "").lower()
            if role == "unknown_structural":
                candidate_indices.append(idx)
            elif role in ("figure_caption", "table_caption", "figure_caption_candidate", "table_caption_candidate") and RE_BODY_VERB_AFTER_FIG.match(txt):
                candidate_indices.append(idx)
            elif role == "reference_item" and (rl_low not in ("reference", "reference_content") or bp.macro_zone_for(b) != "REFERENCES"):
                candidate_indices.append(idx)
            elif role in ("body_paragraph", "backmatter_body") and rl_low == "reference_content" and bp.macro_zone_for(b) == "REFERENCES":
                candidate_indices.append(idx)
        if not candidate_indices:
            return decisions

        X_struct, cand_texts, cand_styles = extract_seam1_block_features(structured_blocks, bp, candidate_indices)
        # Backward-compat slice if an older 46-dim bundle is loaded
        expected_dim = int(store["seam1_role__mean"].shape[0]) - int(store["seam1_svd_components"].shape[0])
        if X_struct.shape[1] > expected_dim:
            X_struct = X_struct[:, :expected_dim]
        X_lex = _tfidf_svd_transform(cand_texts, vocab_index, store["seam1_idf"], store["seam1_svd_components"])
        probs = _numpy_mlp_predict_proba("seam1_role", store, np.hstack([X_struct, X_lex]))

        ref_cls_idx = _ROLE_CLASSES.index("reference")
        for row_k, blk_idx in enumerate(candidate_indices):
            b = structured_blocks[blk_idx]
            old_role = str(b.get("role") or "")
            txt = cand_texts[row_k]
            p_vec = probs[row_k].copy()

            # Style-Cluster Empirical Bayes Posterior Pooling (only when cluster is pure >=0.75 across >=2 pages)
            cid = bp.cluster_by_key.get((int(b.get("page") or 1), str(b.get("block_id") or "")))
            if cid is not None and bp.cluster_page_spread.get(cid, 0) >= 2:
                prior_info = bp.cluster_role_priors.get(cid)
                if prior_info is not None and prior_info[0] >= 4 and max(prior_info[1]) >= 0.75:
                    p_vec = 0.75 * p_vec + 0.25 * np.asarray(prior_info[1], dtype=np.float32)

            pred_id = int(np.argmax(p_vec))
            pred_cls = _ROLE_CLASSES[pred_id]
            conf = float(p_vec[pred_id])
            p_ref = float(p_vec[ref_cls_idx])
            rl_low = str(b.get("raw_label") or "").lower()
            macro_zone_b = bp.macro_zone_for(b)

            new_role: str | None = None
            reason = ""
            eff_conf = conf
            key_b = (int(b.get("page") or 1), str(b.get("block_id") or ""))

            if old_role in ("body_paragraph", "backmatter_body"):
                if rl_low == "reference_content" and macro_zone_b == "REFERENCES" and p_ref >= 0.35 and pred_cls in ("reference", "body"):
                    new_role = "reference_item"
                    reason = "arbiter_viterbi_reference_rescue"
                    eff_conf = p_ref
            elif old_role == "reference_item":
                if pred_cls == "body" and conf >= 0.90 and p_ref < 0.10 and not _RE_BIO.search(txt):
                    new_role = "body_paragraph"
                    reason = "arbiter_false_reference_to_body"
                elif pred_cls in ("figure_caption", "table_caption") and conf >= 0.90 and p_ref < 0.10 and not _RE_BIO.search(txt):
                    new_role = pred_cls
                    reason = "arbiter_false_reference_to_caption"
                elif (
                    pred_cls == "other"
                    and conf >= 0.85
                    and p_ref < 0.15
                    and str(b.get("seed_role") or "") in ("noise", "page_header", "page_footer", "frontmatter_noise")
                ):
                    new_role = str(b.get("seed_role"))
                    reason = "arbiter_false_reference_to_noise"
            elif old_role == "unknown_structural":
                if pred_cls == "reference" and (
                    conf >= 0.90 or (rl_low == "reference_content" and macro_zone_b == "REFERENCES" and p_ref >= 0.55)
                ):
                    new_role = "reference_item"
                    reason = "arbiter_unknown_reference_rescue"
                    eff_conf = max(conf, p_ref)
                elif conf >= 0.90 and not _RE_BIO.search(txt):
                    if (
                        pred_cls == "heading"
                        and len(txt) <= 120
                        and key_b not in bp.split_continuation_prev
                        and not (macro_zone_b == "REFERENCES" and not RE_H1_NUM.match(txt) and not RE_TOP_LEVEL_ANCHOR.match(txt))
                        and not _RE_NON_HEADING_GUARD.search(txt)
                        and not (len(txt) > 45 and txt.endswith(":"))
                    ):
                        new_role = infer_authoritative_heading_level(txt, cand_styles[row_k], bp, str(b.get("seed_role") or ""))
                        reason = "arbiter_unknown_heading_rescue"
                    elif pred_cls == "body" and len(txt) >= 80 and not _RE_NON_HEADING_GUARD.search(txt):
                        new_role = "body_paragraph"
                        reason = "arbiter_unknown_body_rescue"
            elif old_role in ("figure_caption", "table_caption", "figure_caption_candidate", "table_caption_candidate"):
                if conf >= 0.90 and not _RE_BIO.search(txt) and pred_cls == "body" and RE_BODY_VERB_AFTER_FIG.match(txt) and not b.get("_object_owner_id"):
                    new_role = "body_paragraph"
                    reason = "arbiter_false_caption_veto"

            if new_role and new_role != old_role:
                _emit(b, old_role, new_role, eff_conf, reason)
        return decisions

    def record_shadow_event(self, event: dict[str, Any]) -> None:
        self._shadow_events.append(event)

    def drain_shadow_events(self) -> list[dict[str, Any]]:
        ev = list(self._shadow_events)
        self._shadow_events.clear()
        return ev

    def close(self) -> None:
        self._feat_cache.clear()
        self._vector_cache.clear()
        self._blueprint = None
        self._pdf_hints = None
        self._pdf_hints_loaded = False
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
    return NoOpArbiter() if arb.mode == "off" else arb
