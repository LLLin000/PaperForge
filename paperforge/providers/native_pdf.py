"""Tier-1 Zero-API Born-Digital PDF Text Provider (Apache-2.0 ``pypdfium2``).

Extracts per-page text blocks, normalized top-left bounding boxes, multi-column
reading order, and heuristic section headings directly from born-digital PDFs
(~10–40 ms/page, 100% offline, zero cloud API calls, HIPAA/IRB-safe).

All ``pypdfium2`` imports stay strictly lazy (function-local) so importing
``paperforge.providers`` or ``paperforge.worker.ocr`` incurs zero heavy import
overhead (guarded by ``tests/test_import_weight.py``).
"""

from __future__ import annotations

import re
import statistics
import uuid
from collections.abc import Iterator
from pathlib import Path
from typing import Any

from paperforge.providers.base import ProviderStatus

DEFAULT_COORD_SCALE = 2.0  # 72 pt -> 144 px (matches ~1224x1584 canonical grid)

_SECTION_HEADING_EXACT = frozenset(
    {
        "abstract",
        "summary",
        "background",
        "introduction",
        "methods",
        "methodology",
        "materials and methods",
        "patients and methods",
        "study design",
        "study population",
        "statistical analysis",
        "results",
        "findings",
        "discussion",
        "limitations",
        "conclusion",
        "conclusions",
        "references",
        "bibliography",
        "acknowledgments",
        "acknowledgements",
        "funding",
        "conflicts of interest",
        "conflict of interest",
        "competing interests",
        "declarations",
        "ethics approval",
        "data availability",
        "author contributions",
        "supplementary material",
        "supplementary materials",
        "appendix",
        "key points",
        "highlights",
        "clinical implications",
        "摘要",
        "引言",
        "背景",
        "方法",
        "资料与方法",
        "材料与方法",
        "结果",
        "讨论",
        "结论",
        "参考文献",
        "致谢",
    }
)

_NUMBERED_HEADING_RE = re.compile(
    r"^(?:\d+(?:\.\d+)*\.?|[IVXLCDM]+\.)\s+[A-Z\u4e00-\u9fff][^\n]{1,100}$"
)
_FIGURE_CAPTION_RE = re.compile(
    r"^(?:Figure|Fig\.?|Extended\s+Data\s+Fig(?:ure|\.)?|Supplementary\s+Fig(?:ure|\.)?|图)\s*"
    r"(?:S?\d+|[A-Z]\d*)(?:[\s.:：|]|$)",
    re.IGNORECASE,
)
_TABLE_CAPTION_RE = re.compile(
    r"^(?:Table|Supplementary\s+Table|Extended\s+Data\s+Table|表|附表)\s*"
    r"(?:S?\d+|[IVXLCDM]+)(?:[\s.:：|]|$)",
    re.IGNORECASE,
)
_BARE_PAGE_NUM_RE = re.compile(r"^(?:page\s*)?\d{1,4}(?:\s*(?:/|of)\s*\d{1,4})?$", re.IGNORECASE)


class NativePdfTextError(Exception):
    """Raised when native PDF text extraction fails or PDF is unreadable."""


def _is_garbage_char(ch: str) -> bool:
    code = ord(ch)
    if ch == "\ufffd":
        return True
    # Private Use Area / control chars (excluding standard whitespace)
    if 0xE000 <= code <= 0xF8FF:
        return True
    if code < 32 and ch not in ("\n", "\r", "\t"):
        return True
    return False


def is_born_digital_pdf(
    pdf_path: str | Path,
    *,
    min_chars_per_page: int = 80,
    max_garbage_ratio: float = 0.15,
    sample_pages: int = 5,
) -> tuple[bool, dict[str, Any]]:
    """Fast triage check: determine whether a PDF has a clean native text layer.

    Uses lazy-imported ``pypdfium2`` (~5–15 ms per paper). Returns
    ``(is_born_digital, stats)``. Scanned/image-only PDFs or PDFs with broken
    ToUnicode mappings return ``False``.
    """
    path = Path(pdf_path)
    if not path.is_file():
        return False, {"reason": "file_missing", "page_count": 0, "total_chars": 0}

    import pypdfium2 as pdfium

    doc = None
    try:
        doc = pdfium.PdfDocument(str(path))
        page_count = len(doc)
        if page_count <= 0:
            return False, {"reason": "empty_pdf", "page_count": 0, "total_chars": 0}

        n_sample = min(page_count, max(1, int(sample_pages)))
        total_non_ws = 0
        garbage_chars = 0
        pages_with_text = 0

        for idx in range(n_sample):
            page = doc[idx]
            textpage = None
            try:
                textpage = page.get_textpage()
                raw_text = textpage.get_text_range() or ""
            finally:
                if textpage is not None:
                    textpage.close()
                page.close()

            non_ws = [c for c in raw_text if not c.isspace()]
            if len(non_ws) >= min_chars_per_page // 2:
                pages_with_text += 1
            total_non_ws += len(non_ws)
            garbage_chars += sum(1 for c in non_ws if _is_garbage_char(c))

        avg_chars = total_non_ws / float(n_sample)
        garbage_ratio = (garbage_chars / float(total_non_ws)) if total_non_ws > 0 else 1.0
        born_digital = (
            avg_chars >= float(min_chars_per_page)
            and garbage_ratio <= float(max_garbage_ratio)
            and pages_with_text > 0
        )
        reason = "born_digital" if born_digital else (
            "garbled_text_encoding" if total_non_ws >= min_chars_per_page and garbage_ratio > max_garbage_ratio
            else "low_text_density"
        )
        return born_digital, {
            "reason": reason,
            "page_count": page_count,
            "sampled_pages": n_sample,
            "pages_with_text": pages_with_text,
            "total_chars": total_non_ws,
            "avg_chars_per_page": round(avg_chars, 2),
            "garbage_ratio": round(garbage_ratio, 4),
        }
    except Exception as exc:  # noqa: BLE001 — unreadable/corrupt PDF fails triage safely
        return False, {"reason": f"pdf_error:{type(exc).__name__}", "page_count": 0, "total_chars": 0}
    finally:
        if doc is not None:
            doc.close()


def _clean_line_text(text: str) -> str:
    cleaned = text.replace("\r\n", "\n").replace("\r", "\n").replace("\x00", "")
    # Collapse internal runs of spaces/tabs/newlines inside a single rect line
    return " ".join(cleaned.split()).strip()


def _merge_line_texts(prev: str, nxt: str) -> str:
    if prev.endswith("-") and len(prev) >= 2 and prev[-2].isalpha() and nxt and nxt[0].islower():
        return prev[:-1] + nxt
    return f"{prev} {nxt}"


def _looks_like_section_heading(text: str, height_pt: float, median_h_pt: float) -> bool:
    stripped = text.strip()
    if not stripped or len(stripped) > 120:
        return False
    if _FIGURE_CAPTION_RE.match(stripped) or _TABLE_CAPTION_RE.match(stripped):
        return False
    normalized = re.sub(r"[:：.\s]+$", "", stripped).lower()
    if normalized in _SECTION_HEADING_EXACT:
        return True
    # Numbered heading (e.g. "2.1 Study Design") that doesn't read like a full sentence
    if _NUMBERED_HEADING_RE.match(stripped) and not stripped.endswith(".") and len(stripped.split()) <= 14:
        return True
    # Typographically prominent short line
    if (
        median_h_pt > 0
        and height_pt >= median_h_pt * 1.15
        and len(stripped) <= 90
        and not stripped.endswith((".", ";", ","))
        and len(stripped.split()) <= 12
    ):
        return True
    return False


def _order_page_lines(lines: list[dict[str, Any]], page_w_pt: float, page_h_pt: float) -> list[dict[str, Any]]:
    """Order extracted lines with 2-column reading-order awareness."""
    if len(lines) <= 1 or page_w_pt <= 0:
        return sorted(lines, key=lambda item: (item["y0"], item["x0"]))

    mid_x = page_w_pt * 0.5
    left_narrow = [ln for ln in lines if ln["x1"] <= page_w_pt * 0.53 and (ln["x1"] - ln["x0"]) <= page_w_pt * 0.48]
    right_narrow = [ln for ln in lines if ln["x0"] >= page_w_pt * 0.47 and (ln["x1"] - ln["x0"]) <= page_w_pt * 0.48]

    if len(left_narrow) < 3 or len(right_narrow) < 3:
        return sorted(lines, key=lambda item: (round(item["y0"], 1), item["x0"]))

    col_top = min(min(ln["y0"] for ln in left_narrow), min(ln["y0"] for ln in right_narrow))
    col_bottom = max(max(ln["y1"] for ln in left_narrow), max(ln["y1"] for ln in right_narrow))

    top_wide: list[dict[str, Any]] = []
    left_col: list[dict[str, Any]] = []
    right_col: list[dict[str, Any]] = []
    bottom_wide: list[dict[str, Any]] = []

    for ln in lines:
        width = ln["x1"] - ln["x0"]
        center_x = (ln["x0"] + ln["x1"]) * 0.5
        is_wide = width > page_w_pt * 0.52 and ln["x0"] < mid_x < ln["x1"]
        if is_wide and ln["y1"] <= col_top + 6.0:
            top_wide.append(ln)
        elif is_wide and ln["y0"] >= col_bottom - 6.0:
            bottom_wide.append(ln)
        elif is_wide:
            # Mid-page spanning banner/caption stays ordered near top of its vertical band
            top_wide.append(ln) if ln["y0"] < page_h_pt * 0.35 else bottom_wide.append(ln)
        elif center_x < mid_x:
            left_col.append(ln)
        else:
            right_col.append(ln)

    key_fn = lambda item: (round(item["y0"], 1), item["x0"])
    return (
        sorted(top_wide, key=key_fn)
        + sorted(left_col, key=key_fn)
        + sorted(right_col, key=key_fn)
        + sorted(bottom_wide, key=key_fn)
    )


def _merge_lines_into_blocks(
    ordered_lines: list[dict[str, Any]],
    *,
    page_w_pt: float,
    page_h_pt: float,
    median_h_pt: float,
) -> list[dict[str, Any]]:
    """Group consecutive wrapped lines into coherent paragraph/heading blocks."""
    if not ordered_lines:
        return []

    blocks: list[dict[str, Any]] = []
    for ln in ordered_lines:
        is_top_band = ln["y1"] <= page_h_pt * 0.06
        is_bot_band = ln["y0"] >= page_h_pt * 0.94
        is_heading = _looks_like_section_heading(ln["text"], ln["h"], median_h_pt)
        is_caption_start = bool(_FIGURE_CAPTION_RE.match(ln["text"]) or _TABLE_CAPTION_RE.match(ln["text"]))

        if blocks and not is_top_band and not is_bot_band and not is_heading and not is_caption_start:
            prev = blocks[-1]
            if not prev["_singleton"]:
                gap_y = ln["y0"] - prev["y1"]
                ref_h = max(prev["last_h"], ln["h"], median_h_pt, 6.0)
                same_height = abs(prev["last_h"] - ln["h"]) / max(prev["last_h"], ln["h"], 1.0) <= 0.30
                x_overlap = min(prev["x1"], ln["x1"]) - max(prev["x0"], ln["x0"])
                same_col = (
                    abs(prev["x0"] - ln["x0"]) <= max(28.0, page_w_pt * 0.06)
                    or x_overlap > min(prev["x1"] - prev["x0"], ln["x1"] - ln["x0"]) * 0.35
                )
                # Keep paragraphs separated when there is a clear blank-line gap
                if -0.35 * ref_h <= gap_y <= 0.85 * ref_h and same_height and same_col:
                    prev["text"] = _merge_line_texts(prev["text"], ln["text"])
                    prev["x0"] = min(prev["x0"], ln["x0"])
                    prev["y0"] = min(prev["y0"], ln["y0"])
                    prev["x1"] = max(prev["x1"], ln["x1"])
                    prev["y1"] = max(prev["y1"], ln["y1"])
                    prev["last_h"] = ln["h"]
                    prev["max_h"] = max(prev["max_h"], ln["h"])
                    continue

        blocks.append(
            {
                "x0": ln["x0"],
                "y0": ln["y0"],
                "x1": ln["x1"],
                "y1": ln["y1"],
                "text": ln["text"],
                "max_h": ln["h"],
                "last_h": ln["h"],
                "_singleton": bool(is_top_band or is_bot_band or is_heading),
            }
        )
    return blocks


def _classify_native_block_label(
    block: dict[str, Any],
    *,
    page_num: int,
    page_h_pt: float,
    median_h_pt: float,
    title_assigned: bool,
) -> str:
    text = block["text"].strip()
    h = float(block["max_h"])

    if block["y1"] <= page_h_pt * 0.06 and len(text) <= 140:
        return "number" if _BARE_PAGE_NUM_RE.match(text) else "header"
    if block["y0"] >= page_h_pt * 0.94 and len(text) <= 140:
        return "number" if _BARE_PAGE_NUM_RE.match(text) else "footer"
    if _FIGURE_CAPTION_RE.match(text):
        return "figure_title"
    if _TABLE_CAPTION_RE.match(text):
        return "table_title"
    if (
        page_num == 1
        and not title_assigned
        and block["y0"] <= page_h_pt * 0.42
        and median_h_pt > 0
        and h >= median_h_pt * 1.32
        and 8 <= len(text) <= 320
        and text.lower() not in _SECTION_HEADING_EXACT
    ):
        return "doc_title"
    if _looks_like_section_heading(text, h, median_h_pt):
        return "paragraph_title"
    return "text"


def extract_native_pdf_pages(
    pdf_path: str | Path,
    *,
    scale: float = DEFAULT_COORD_SCALE,
) -> list[dict[str, Any]]:
    """Extract a born-digital PDF into PaperForge's PaddleOCR-compatible payload.

    Returns ``[{"layoutParsingResults": [...]}]`` so results pass cleanly into
    both ``parse_native_pdf_raw_blocks`` and ``postprocess_ocr_result`` (V3 and
    ``pfocr``) without requiring any cloud API calls.
    """
    path = Path(pdf_path)
    if not path.is_file():
        raise NativePdfTextError(f"PDF file not found: {path}")

    import pypdfium2 as pdfium

    doc = None
    try:
        doc = pdfium.PdfDocument(str(path))
        page_count = len(doc)
        if page_count <= 0:
            raise NativePdfTextError(f"PDF contains 0 pages: {path}")

        raw_pages: list[tuple[float, float, list[dict[str, Any]]]] = []
        all_line_heights: list[float] = []

        for page_idx in range(page_count):
            page = doc[page_idx]
            textpage = None
            try:
                w_pt, h_pt = page.get_size()
                w_pt = float(w_pt or 612.0)
                h_pt = float(h_pt or 792.0)
                textpage = page.get_textpage()
                n_rects = textpage.count_rects()
                page_lines: list[dict[str, Any]] = []

                for r_idx in range(n_rects):
                    left, bottom, right, top = textpage.get_rect(r_idx)
                    txt = _clean_line_text(textpage.get_text_bounded(left, bottom, right, top) or "")
                    if not txt:
                        continue
                    x0 = max(0.0, min(w_pt, float(left)))
                    x1 = max(x0 + 1.0, min(w_pt, float(right)))
                    y0 = max(0.0, min(h_pt, h_pt - float(top)))
                    y1 = max(y0 + 1.0, min(h_pt, h_pt - float(bottom)))
                    line_h = max(1.0, y1 - y0)
                    page_lines.append(
                        {"x0": x0, "y0": y0, "x1": x1, "y1": y1, "h": line_h, "text": txt}
                    )
                    if len(txt) >= 12:
                        all_line_heights.append(line_h)

                # Fallback when PDF text stream exists but rect segmentation returns nothing
                if not page_lines:
                    fallback_txt = _clean_line_text(textpage.get_text_range() or "")
                    if fallback_txt:
                        page_lines.append(
                            {
                                "x0": w_pt * 0.08,
                                "y0": h_pt * 0.08,
                                "x1": w_pt * 0.92,
                                "y1": h_pt * 0.92,
                                "h": 10.0,
                                "text": fallback_txt,
                            }
                        )
                        all_line_heights.append(10.0)

                raw_pages.append((w_pt, h_pt, page_lines))
            finally:
                if textpage is not None:
                    textpage.close()
                page.close()
    except NativePdfTextError:
        raise
    except Exception as exc:  # noqa: BLE001
        raise NativePdfTextError(f"Failed to extract native PDF text from {path}: {exc}") from exc
    finally:
        if doc is not None:
            doc.close()

    median_h_pt = statistics.median(all_line_heights) if all_line_heights else 10.0
    layout_results: list[dict[str, Any]] = []
    title_assigned = False

    for page_num, (w_pt, h_pt, page_lines) in enumerate(raw_pages, start=1):
        ordered = _order_page_lines(page_lines, w_pt, h_pt)
        merged = _merge_lines_into_blocks(
            ordered,
            page_w_pt=w_pt,
            page_h_pt=h_pt,
            median_h_pt=median_h_pt,
        )
        page_w_px = max(1, int(round(w_pt * scale)))
        page_h_px = max(1, int(round(h_pt * scale)))
        parsing_res_list: list[dict[str, Any]] = []

        for idx, blk in enumerate(merged):
            label = _classify_native_block_label(
                blk,
                page_num=page_num,
                page_h_pt=h_pt,
                median_h_pt=median_h_pt,
                title_assigned=title_assigned,
            )
            if label == "doc_title":
                title_assigned = True
            bx0 = max(0, min(page_w_px - 1, int(round(blk["x0"] * scale))))
            by0 = max(0, min(page_h_px - 1, int(round(blk["y0"] * scale))))
            bx1 = max(bx0 + 1, min(page_w_px, int(round(blk["x1"] * scale))))
            by1 = max(by0 + 1, min(page_h_px, int(round(blk["y1"] * scale))))
            parsing_res_list.append(
                {
                    "block_id": idx,
                    "block_label": label,
                    "block_order": idx,
                    "block_bbox": [bx0, by0, bx1, by1],
                    "block_content": blk["text"],
                }
            )

        layout_results.append(
            {
                "prunedResult": {
                    "page_count": page_count,
                    "width": page_w_px,
                    "height": page_h_px,
                    "parsing_res_list": parsing_res_list,
                }
            }
        )

    return [{"layoutParsingResults": layout_results}]


def iter_native_pdf_page_results(
    all_results: list[dict[str, Any]],
) -> Iterator[dict[str, Any]]:
    """Yield per-page result payloads from ``extract_native_pdf_pages`` output."""
    for payload in all_results:
        if not isinstance(payload, dict):
            continue
        for page_res in payload.get("layoutParsingResults", []) or []:
            if isinstance(page_res, dict):
                yield page_res


def parse_native_pdf_page_blocks(
    paper_id: str,
    page: int,
    page_result: dict[str, Any],
) -> list[dict[str, Any]]:
    """Normalize one native PDF page result into canonical ``ocr_raw`` rows."""
    pruned = page_result.get("prunedResult", {}) or {}
    width = pruned.get("width", 0)
    height = pruned.get("height", 0)
    blocks = pruned.get("parsing_res_list", []) or []
    rows: list[dict[str, Any]] = []
    for i, block in enumerate(blocks):
        rows.append(
            {
                "paper_id": paper_id,
                "page": page,
                "block_id": block.get("block_id", f"p{page}_b{i}"),
                "raw_label": block.get("block_label", "text"),
                "raw_order": block.get("block_order", i),
                "bbox": block.get("block_bbox", [0, 0, 0, 0]),
                "text": block.get("block_content", "") or "",
                "page_width": width,
                "page_height": height,
                "source": "ocr_raw",
            }
        )
    return rows


def parse_native_pdf_raw_blocks(
    paper_id: str,
    all_results: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Normalize all native PDF result payloads into canonical ``ocr_raw`` rows."""
    rows: list[dict[str, Any]] = []
    for page_num, res in enumerate(iter_native_pdf_page_results(all_results), start=1):
        rows.extend(parse_native_pdf_page_blocks(paper_id, page_num, res))
    return rows


class NativePdfTextProvider:
    """Zero-API offline ``OCRProvider`` backed by Apache-2.0 ``pypdfium2``."""

    provider_name = "native_pdf"
    model_name = "native-pdfium-v1"

    def __init__(self, *, scale: float = DEFAULT_COORD_SCALE) -> None:
        self._scale = float(scale)
        self._jobs: dict[str, tuple[ProviderStatus, dict[str, object]]] = {}
        self._results: dict[str, list[dict[str, Any]]] = {}
        self._batches: dict[str, list[str]] = {}

    def extract_pdf(self, pdf_path: str | Path) -> list[dict[str, Any]]:
        """Extract one local PDF synchronously into canonical page payloads."""
        return extract_native_pdf_pages(pdf_path, scale=self._scale)

    def submit(self, pdf_path: str | Path, batch_id: str | None = None) -> str:
        """Extract a local PDF immediately and register an in-memory job handle."""
        job_id = f"native-{uuid.uuid4().hex[:12]}"
        try:
            results = self.extract_pdf(pdf_path)
            self._results[job_id] = results
            self._jobs[job_id] = (
                ProviderStatus.DONE,
                {
                    "state": "done",
                    "jobId": job_id,
                    "provider": self.provider_name,
                    "model": self.model_name,
                    "pageCount": sum(
                        len(p.get("layoutParsingResults", []) or []) for p in results
                    ),
                },
            )
        except Exception as exc:  # noqa: BLE001
            self._jobs[job_id] = (
                ProviderStatus.FAILED,
                {
                    "state": "failed",
                    "jobId": job_id,
                    "provider": self.provider_name,
                    "errorMsg": str(exc),
                },
            )
            raise NativePdfTextError(str(exc)) from exc
        if batch_id:
            self._batches.setdefault(batch_id, []).append(job_id)
        return job_id

    def get_job_status(self, job_id: str) -> tuple[ProviderStatus, dict[str, object]]:
        return self._jobs.get(job_id, (ProviderStatus.UNKNOWN, {"state": "unknown"}))

    def get_batch_status(
        self, batch_id: str
    ) -> dict[str, tuple[ProviderStatus, dict[str, object]]]:
        return {
            jid: self.get_job_status(jid)
            for jid in self._batches.get(batch_id, [])
        }

    def get_result(self, job_id: str) -> list[dict[str, Any]]:
        """Retrieve extracted results for a locally submitted job."""
        if job_id not in self._results:
            raise NativePdfTextError(f"Unknown native PDF job id: {job_id!r}")
        return self._results[job_id]

    def extract_result_url(self, job_payload: dict[str, Any]) -> str | None:
        del job_payload
        return None

    def iter_page_results(
        self, all_results: list[dict[str, Any]]
    ) -> Iterator[dict[str, Any]]:
        return iter_native_pdf_page_results(all_results)

    def parse_page_blocks(
        self, paper_id: str, page: int, page_result: dict[str, Any]
    ) -> list[dict[str, Any]]:
        return parse_native_pdf_page_blocks(paper_id, page, page_result)

    def parse_raw_blocks(
        self, paper_id: str, all_results: list[dict[str, Any]]
    ) -> list[dict[str, Any]]:
        return parse_native_pdf_raw_blocks(paper_id, all_results)
