"""On-demand PDF visual inspection service for multimodal AI agents."""

from __future__ import annotations

import base64
from pathlib import Path
from typing import Any

from paperforge.config import paperforge_paths
from paperforge.core.io import read_json
from paperforge.services.annotations_service import (
    _resolve_paper_location,
    _resolve_pdf_from_item,
)
from paperforge.services.pdf_grounding import (
    _inventory_object_id,
    _parse_object_id,
    _resolve_object_target,
)


def _find_ocr_object_entry(ocr_dir: Path, object_id: str) -> tuple[dict[str, Any], str] | None:
    target_norm = object_id.strip().lower().replace(" ", "_")
    target_parsed = _parse_object_id(object_id)
    for fname, list_key, kind in (
        ("figure_inventory.json", "matched_figures", "figure"),
        ("table_inventory.json", "matched_tables", "table"),
    ):
        inv_path = ocr_dir / "structure" / fname
        if not inv_path.exists():
            continue
        inv = read_json(inv_path)
        entries = inv.get(list_key) or inv.get("tables") or inv.get("figures") or []
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            eid = _inventory_object_id(entry, kind).lower()
            elabel = str(entry.get("label") or entry.get("object_label") or "").strip().lower().replace(" ", "_")
            if eid == target_norm or (elabel and elabel == target_norm):
                return entry, kind
            if target_parsed is not None:
                e_parsed = _parse_object_id(eid) or _parse_object_id(elabel)
                if e_parsed == target_parsed:
                    return entry, kind
    return None


def _resolve_ocr_crop_file(vault_root: Path, ocr_dir: Path, entry: dict[str, Any]) -> Path | None:
    for field in ("crop_path", "image_path", "asset_path", "img_path", "file"):
        raw = str(entry.get(field) or "").strip()
        if not raw:
            continue
        p = Path(raw)
        candidates = [p] if p.is_absolute() else [ocr_dir / p, ocr_dir / "assets" / p, vault_root / p]
        for cand in candidates:
            try:
                resolved = cand.resolve()
            except OSError:
                continue
            if resolved.is_file():
                try:
                    resolved.relative_to(ocr_dir.resolve())
                    return resolved
                except ValueError:
                    try:
                        resolved.relative_to(vault_root.resolve())
                        return resolved
                    except ValueError:
                        continue
    return None


def _encode_pixmap_png(pix: Any, max_edge_px: int) -> tuple[bytes, int, int]:
    w = int(pix.width)
    h = int(pix.height)
    if max_edge_px > 0 and max(w, h) > max_edge_px:
        import pymupdf

        scale = max_edge_px / float(max(w, h))
        new_w = max(1, int(round(w * scale)))
        new_h = max(1, int(round(h * scale)))
        scaled = pymupdf.Pixmap(pix, new_w, new_h, None)
        return scaled.tobytes("png"), int(scaled.width), int(scaled.height)
    return pix.tobytes("png"), w, h


def render_pdf_region_for_agent(
    vault: Path,
    paper_key: str,
    *,
    object_id: str = "",
    page: int | None = None,
    bbox: list[float] | tuple[float, ...] | None = None,
    dpi: int = 150,
    max_edge_px: int = 1600,
) -> dict[str, Any]:
    """Return a base64 PNG crop of an OCR figure/table, page region, or full PDF page."""
    vault_root = Path(vault).expanduser().resolve()
    paths = paperforge_paths(vault_root)
    item, _ws_dir = _resolve_paper_location(vault_root, paper_key)
    pdf_abs, _, _, _ = _resolve_pdf_from_item(vault_root, paths, paper_key, item)
    if pdf_abs is None or not pdf_abs.exists():
        raise ValueError(f"Canonical PDF not found for {paper_key}")

    ocr_dir = Path(paths["ocr"]) / paper_key
    clean_obj = str(object_id or "").strip()
    clamped_dpi = max(72, min(int(dpi or 150), 300))

    import pymupdf

    if clean_obj:
        found = _find_ocr_object_entry(ocr_dir, clean_obj)
        if found is not None:
            entry, entry_kind = found
            crop_file = _resolve_ocr_crop_file(vault_root, ocr_dir, entry)
            if crop_file is not None:
                pix = pymupdf.Pixmap(str(crop_file))
                png_bytes, out_w, out_h = _encode_pixmap_png(pix, max_edge_px)
                return {
                    "paper_key": paper_key,
                    "source": "ocr_crop",
                    "object_id": _inventory_object_id(entry, entry_kind) or clean_obj,
                    "page": int(entry.get("page") or page or 1),
                    "caption": str(
                        entry.get("caption_text")
                        or entry.get("caption")
                        or entry.get("text")
                        or ""
                    ),
                    "mime_type": "image/png",
                    "width": out_w,
                    "height": out_h,
                    "base64_png": base64.b64encode(png_bytes).decode("ascii"),
                }

        resolved = _resolve_object_target(
            ocr_dir,
            pdf_abs,
            clean_obj,
            page_hint=page,
        )
        target_page = int(resolved["page"])
        norm_rect = resolved["rects"][0]
        with pymupdf.open(str(pdf_abs)) as doc:
            pdf_page = doc[target_page - 1]
            pr = pdf_page.rect
            clip = pymupdf.Rect(
                pr.x0 + norm_rect[0] * pr.width,
                pr.y0 + norm_rect[1] * pr.height,
                pr.x0 + norm_rect[2] * pr.width,
                pr.y0 + norm_rect[3] * pr.height,
            )
            pix = pdf_page.get_pixmap(clip=clip, dpi=max(clamped_dpi, 180))
            png_bytes, out_w, out_h = _encode_pixmap_png(pix, max_edge_px)
        return {
            "paper_key": paper_key,
            "source": "pdf_render",
            "object_id": str(resolved.get("figure_id") or clean_obj),
            "page": target_page,
            "bbox": norm_rect,
            "caption": str(resolved.get("matched_text") or ""),
            "mime_type": "image/png",
            "width": out_w,
            "height": out_h,
            "base64_png": base64.b64encode(png_bytes).decode("ascii"),
        }

    if page is None or int(page) < 1:
        raise ValueError("Provide either object_id or a 1-based page number >= 1")

    with pymupdf.open(str(pdf_abs)) as doc:
        page_no = int(page)
        if page_no > len(doc):
            raise ValueError(f"Page {page_no} exceeds PDF page count {len(doc)}")
        pdf_page = doc[page_no - 1]
        pr = pdf_page.rect
        used_bbox: list[float] | None = None
        clip = pr
        if bbox is not None:
            if len(bbox) != 4:
                raise ValueError("bbox must have 4 normalized values [x0, y0, x1, y1]")
            x0, y0, x1, y1 = [max(0.0, min(1.0, float(v))) for v in bbox]
            if x1 <= x0 or y1 <= y0:
                raise ValueError("bbox must have x1 > x0 and y1 > y0")
            used_bbox = [round(x0, 4), round(y0, 4), round(x1, 4), round(y1, 4)]
            clip = pymupdf.Rect(
                pr.x0 + x0 * pr.width,
                pr.y0 + y0 * pr.height,
                pr.x0 + x1 * pr.width,
                pr.y0 + y1 * pr.height,
            )
        pix = pdf_page.get_pixmap(clip=clip, dpi=clamped_dpi)
        png_bytes, out_w, out_h = _encode_pixmap_png(pix, max_edge_px)

    return {
        "paper_key": paper_key,
        "source": "pdf_render",
        "object_id": "",
        "page": page_no,
        "bbox": used_bbox,
        "caption": "",
        "mime_type": "image/png",
        "width": out_w,
        "height": out_h,
        "base64_png": base64.b64encode(png_bytes).decode("ascii"),
    }
