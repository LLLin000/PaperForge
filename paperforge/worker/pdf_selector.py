"""High-performance automatic main-article PDF selector for multi-PDF Zotero items.

Layered short-circuit pipeline (zero PyMuPDF on the hot path):
- Fast path (0 / 1 PDF, or explicit lock): O(1), 0 ms.
- Stage 1: os.stat existence check; if <= 1 file exists on disk, short-circuit.
- Stage 2: Exact duplicate folding by (st_size, xxh3_64) via stat_cache;
  prefer attachment matching existing_ocr_meta.source_pdf so OCR never drifts.
- Stage 3: Pure-string supplementary/non-article regex filtering on filename/title.
- Stage 4: Stat-cached pypdfium2 Page-1/2 feature extraction + scoring
  (DOI hit, title token overlap, Publisher final vs NIHMS/Author manuscript,
  same-article equivalent copy detection).
"""

from __future__ import annotations

import json
import os
import re
from pathlib import Path
from typing import Any

from paperforge.adapters.bbt import (
    identify_main_pdf,
    locked_attachment,
    main_pdf_is_ambiguous,
    pdf_attachments,
    stable_attachment_key,
)
from paperforge.core.stat_cache import cached_stat_verdict
from paperforge.pdf_resolver import resolve_pdf_path

SUPP_RE = re.compile(
    r"(?:^|[_\-\s./])("
    r"supplement(?:al|ary)?|moesm\d*|esm\d*|appendix|supporting[_\-\s]*info|"
    r"table[_\-\s]*s\d+|fig(?:ure)?[_\-\s]*s\d+|cover[_\-\s]*letter|rebuttal|"
    r"response[_\-\s]*to|peer[_\-\s]*review|checklist|consort|prisma|strobe|"
    r"protocol|erratum|corrigendum|graphical[_\-\s]*abstract"
    r")(?=$|[_\-\s./\d])|\bsi\b",
    re.IGNORECASE,
)

MANUSCRIPT_RE = re.compile(
    r"(hhs\s+public\s+access|author\s+manuscript|published\s+in\s+final\s+edited\s+form|"
    r"nihms|accepted\s+manuscript|europe\s+pmc\s+funders|biorxiv|medrxiv|preprint)",
    re.IGNORECASE,
)

_STOPWORDS = frozenset({"the", "and", "for", "with", "from", "that", "this", "pdf", "storage", "full", "text"})


def _norm_tokens(text: str) -> set[str]:
    return {
        tok
        for tok in re.findall(r"[a-z0-9\u4e00-\u9fff]{3,}", (text or "").lower())
        if tok not in _STOPWORDS
    }


def _extract_storage_key(locator: str) -> str:
    raw = str(locator or "").strip().replace("\\", "/")
    m = re.search(r"(?:^storage:|/storage/)([A-Za-z0-9]{8})(?:/|$)", raw, re.IGNORECASE)
    return m.group(1).upper() if m else ""


def _matches_existing_ocr(att: dict, existing_ocr_meta: dict | None) -> bool:
    if not existing_ocr_meta:
        return False
    recorded = str(existing_ocr_meta.get("source_pdf") or "").strip()
    if not recorded:
        return False
    att_path = str(att.get("path") or "").strip()
    if att_path and att_path == recorded:
        return True
    rec_key = _extract_storage_key(recorded)
    att_key = str(att.get("zotero_storage_key") or _extract_storage_key(att_path)).upper()
    if rec_key and att_key and rec_key == att_key:
        return True
    rec_name = Path(recorded.rstrip("]")).name.lower()
    att_name = Path(att_path).name.lower()
    return bool(rec_name and att_name and rec_name == att_name and not rec_key)


def _xxh3_hex_cached(path: Path) -> str:
    def _compute() -> str | None:
        try:
            import xxhash

            h = xxhash.xxh3_64()
        except ImportError:
            import hashlib

            h = hashlib.sha256()
        try:
            with open(path, "rb") as fh:
                while chunk := fh.read(65536):
                    h.update(chunk)
            return h.hexdigest()
        except OSError:
            return None

    res = cached_stat_verdict([path], "pdf_selector.xxh3_v1", _compute)
    return res or ""


def _extract_p1_features_cached(path: Path) -> dict[str, Any]:
    def _compute() -> str | None:
        valid = False
        pages = 0
        excerpt = ""
        try:
            import pypdfium2 as pdfium

            doc = pdfium.PdfDocument(str(path))
            try:
                pages = len(doc)
                parts: list[str] = []
                for idx in range(min(2, pages)):
                    page = doc[idx]
                    tp = page.get_textpage()
                    try:
                        parts.append(tp.get_text_bounded()[: (2500 if idx == 0 else 1200)])
                    finally:
                        tp.close()
                        page.close()
                excerpt = "\n".join(parts)
                valid = pages > 0
            finally:
                doc.close()
        except ImportError:
            try:
                import pymupdf

                with pymupdf.open(str(path)) as doc:
                    pages = len(doc)
                    parts = [doc[idx].get_text("text")[: (2500 if idx == 0 else 1200)] for idx in range(min(2, pages))]
                    excerpt = "\n".join(parts)
                    valid = pages > 0
            except Exception:
                valid = False
        except Exception:
            valid = False

        payload = {
            "valid": valid,
            "pages": pages,
            "excerpt": excerpt,
            "is_manuscript": bool(MANUSCRIPT_RE.search(excerpt[:2500])) if valid else False,
            "p1_is_supp": bool(SUPP_RE.search(excerpt[:500])) if valid else False,
        }
        return json.dumps(payload, ensure_ascii=False)

    raw = cached_stat_verdict([path], "pdf_selector.p1_v1", _compute)
    if not raw:
        return {"valid": False, "pages": 0, "excerpt": "", "is_manuscript": False, "p1_is_supp": False}
    try:
        return json.loads(raw)
    except ValueError:
        return {"valid": False, "pages": 0, "excerpt": "", "is_manuscript": False, "p1_is_supp": False}


def _att_is_string_supp(att: dict) -> bool:
    fname = Path(str(att.get("path") or "")).name
    atitle = str(att.get("title") or "")
    return bool(SUPP_RE.search(fname) or SUPP_RE.search(atitle))


def _pick_group_rep(group: list[dict], existing_ocr_meta: dict | None) -> dict:
    return min(
        group,
        key=lambda a: (
            0 if _matches_existing_ocr(a, existing_ocr_meta) else 1,
            0 if a.get("title") == "PDF" else 1,
            stable_attachment_key(a),
        ),
    )


def select_main_pdf(
    attachments: list[dict],
    *,
    locked: str | None = None,
    title: str = "",
    doi: str = "",
    vault: Path | None = None,
    zotero_dir: Path | None = None,
    existing_ocr_meta: dict | None = None,
) -> tuple[dict | None, list[dict], bool, str]:
    """Identify the main-article PDF automatically using a performance-first layered pipeline.

    Returns ``(main_pdf, supplementary_pdfs, is_ambiguous, reason)``.
    """
    pdf_atts = pdf_attachments(attachments)
    if not pdf_atts:
        return (None, [], False, "no_pdf")
    if len(pdf_atts) == 1:
        return (pdf_atts[0], [], False, "single_pdf")

    def _split(main: dict, *, ambiguous: bool, reason: str) -> tuple[dict, list[dict], bool, str]:
        return (main, [a for a in pdf_atts if a is not main], ambiguous, reason)

    locked_att = locked_attachment(pdf_atts, locked)
    if locked_att is not None:
        return _split(locked_att, ambiguous=False, reason="locked")

    if vault is None and zotero_dir is None:
        main, supp = identify_main_pdf(pdf_atts, locked=locked)
        return (main, supp, main_pdf_is_ambiguous(pdf_atts, locked=locked), "legacy_no_fs")

    # Stage 1: stat-only resolution
    vault_root = Path(vault) if vault is not None else Path(".")
    resolved_rows: list[tuple[dict, Path | None, int]] = []
    for att in pdf_atts:
        loc = str(att.get("path") or "").strip()
        res_str = resolve_pdf_path(loc, True, vault_root, zotero_dir) if loc else ""
        fp = Path(res_str) if res_str else None
        sz = 0
        if fp is not None:
            try:
                sz = int(os.stat(fp).st_size)
            except OSError:
                fp = None
        resolved_rows.append((att, fp, sz))

    existing_rows = [(a, fp, sz) for a, fp, sz in resolved_rows if fp is not None and sz > 0]
    if len(existing_rows) == 1:
        return _split(existing_rows[0][0], ambiguous=False, reason="only_existing")
    if not existing_rows:
        main, supp = identify_main_pdf(pdf_atts, locked=locked)
        return (main, supp, main_pdf_is_ambiguous(pdf_atts, locked=locked), "none_existing")

    # Stage 2: Exact duplicate folding by (size, xxh3) — only hash size-colliding files
    size_counts: dict[int, int] = {}
    for _, _, sz in existing_rows:
        size_counts[sz] = size_counts.get(sz, 0) + 1

    groups_map: dict[tuple[int, str], list[tuple[dict, Path, int]]] = {}
    for idx, (att, fp, sz) in enumerate(existing_rows):
        if size_counts[sz] > 1:
            digest = _xxh3_hex_cached(fp) or f"idx:{idx}"
        else:
            digest = f"unique:{idx}"
        groups_map.setdefault((sz, digest), []).append((att, fp, sz))

    unique_groups: list[tuple[dict, Path, int]] = []
    for grp in groups_map.values():
        rep_att = _pick_group_rep([item[0] for item in grp], existing_ocr_meta)
        rep_tuple = next(item for item in grp if item[0] is rep_att)
        unique_groups.append(rep_tuple)

    if len(unique_groups) == 1:
        return _split(unique_groups[0][0], ambiguous=False, reason="exact_dup_deduped")

    # Stage 3: Pure-string supplementary filter (zero PDF opens)
    non_supp_str = [item for item in unique_groups if not _att_is_string_supp(item[0])]
    if len(non_supp_str) == 1:
        return _split(non_supp_str[0][0], ambiguous=False, reason="supp_filtered")

    # Stage 4: Stat-cached pypdfium2 Page-1/2 content scoring
    pool = non_supp_str if non_supp_str else unique_groups
    title_toks = _norm_tokens(title)
    doi_clean = (doi or "").strip().lower()

    feats_list: list[tuple[dict, Path, int, dict[str, Any]]] = []
    for att, fp, sz in pool:
        feats_list.append((att, fp, sz, _extract_p1_features_cached(fp)))

    valid_list = [item for item in feats_list if item[3].get("valid")]
    if len(valid_list) == 1:
        return _split(valid_list[0][0], ambiguous=False, reason="valid_pdf_only")
    if valid_list:
        feats_list = valid_list

    non_p1_supp = [item for item in feats_list if not item[3].get("p1_is_supp")]
    if len(non_p1_supp) == 1:
        return _split(non_p1_supp[0][0], ambiguous=False, reason="p1_supp_filtered")
    if non_p1_supp:
        feats_list = non_p1_supp

    has_any_manuscript = any(bool(item[3].get("is_manuscript")) for item in feats_list)
    scored: list[dict[str, Any]] = []
    for att, fp, sz, feats in feats_list:
        excerpt = str(feats.get("excerpt") or "")
        pages = int(feats.get("pages") or 0)
        is_manu = bool(feats.get("is_manuscript"))
        doi_hit = bool(doi_clean and doi_clean in excerpt.lower())
        p1_toks = _norm_tokens(excerpt)
        p1_overlap = (len(title_toks & p1_toks) / len(title_toks)) if title_toks else 0.0
        fn_toks = _norm_tokens(f"{fp.name} {att.get('title', '')}")
        fn_overlap = (len(title_toks & fn_toks) / len(title_toks)) if title_toks else 0.0
        score = (
            (2.5 if doi_hit else 0.0)
            + p1_overlap * 3.0
            + fn_overlap * 1.0
            + (1.2 if has_any_manuscript and not is_manu else 0.0)
            + (0.3 if pages >= 3 else 0.0)
        )
        scored.append(
            {
                "att": att,
                "score": score,
                "matches_ocr": _matches_existing_ocr(att, existing_ocr_meta),
                "pages": pages,
                "size": sz,
                "is_manuscript": is_manu,
                "p1_overlap": p1_overlap,
            }
        )

    scored.sort(
        key=lambda c: (
            round(c["score"], 6),
            1 if c["matches_ocr"] else 0,
            c["pages"],
            c["size"],
        ),
        reverse=True,
    )

    top = scored[0]
    second = scored[1]
    if (
        top["pages"] > 0
        and top["pages"] == second["pages"]
        and top["p1_overlap"] >= 0.6
        and second["p1_overlap"] >= 0.6
        and top["is_manuscript"] == second["is_manuscript"]
    ):
        same_copy = next((c for c in scored if c["matches_ocr"] and c["pages"] == top["pages"]), top)
        return _split(same_copy["att"], ambiguous=False, reason="same_article_copy")

    if top["score"] - second["score"] >= 0.6:
        return _split(top["att"], ambiguous=False, reason="content_scored")

    return _split(top["att"], ambiguous=True, reason="ambiguous")
