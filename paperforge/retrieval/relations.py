"""Pure-stdlib relation scoring and graph construction for DS-3.

Computes normalized centroid embeddings from float32 BLOBs, detects explicit
citation/DOI/author-year mentions, and fuses semantic, citation, and metadata
signals into a bounded hub-and-spoke relation graph without external deps.
"""

from __future__ import annotations

import json
import math
import re
import struct
import sys
from array import array
from collections.abc import Sequence
from typing import Any


def decode_f32_blob(blob: bytes | bytearray | memoryview | None) -> list[float]:
    """Decode a little-endian float32 vector BLOB into a Python list of floats."""
    if not blob:
        return []
    raw = bytes(blob)
    if len(raw) % 4 != 0:
        return []
    if sys.byteorder == "little":
        arr = array("f")
        arr.frombytes(raw)
        return list(arr)
    count = len(raw) // 4
    return list(struct.unpack(f"<{count}f", raw))


def l2_normalize(vec: Sequence[float]) -> list[float]:
    """Return an L2-normalized copy of ``vec`` (or empty/zero list if norm is 0)."""
    if not vec:
        return []
    norm_sq = 0.0
    for v in vec:
        norm_sq += v * v
    if norm_sq <= 1e-12:
        return [0.0] * len(vec)
    inv_norm = 1.0 / math.sqrt(norm_sq)
    return [v * inv_norm for v in vec]


def compute_normalized_centroid(blobs: Sequence[bytes | bytearray | memoryview]) -> list[float]:
    """Compute the L2-normalized mean vector across a sequence of float32 BLOBs."""
    acc: list[float] | None = None
    valid_count = 0
    for blob in blobs:
        vec = decode_f32_blob(blob)
        if not vec:
            continue
        if acc is None:
            acc = list(vec)
            valid_count = 1
        elif len(vec) == len(acc):
            for idx, val in enumerate(vec):
                acc[idx] += val
            valid_count += 1
    if acc is None or valid_count == 0:
        return []
    inv = 1.0 / valid_count
    mean_vec = [v * inv for v in acc]
    return l2_normalize(mean_vec)


def cosine_similarity_unit(a: Sequence[float], b: Sequence[float]) -> float:
    """Dot product of two L2-normalized vectors, clamped to [-1.0, 1.0]."""
    if not a or not b or len(a) != len(b):
        return 0.0
    dot = 0.0
    for x, y in zip(a, b, strict=True):
        dot += x * y
    if dot > 1.0:
        return 1.0
    if dot < -1.0:
        return -1.0
    return dot


def l2_distance_to_cosine(distance: float) -> float:
    """Convert Euclidean L2 distance between unit vectors into cosine similarity in [0, 1]."""
    d = max(0.0, float(distance))
    cos = 1.0 - (d * d) / 2.0
    return max(0.0, min(1.0, cos))


def parse_json_str_list(raw: str | Sequence[str] | None) -> list[str]:
    """Parse a JSON-encoded list of strings (or pass through a sequence)."""
    if not raw:
        return []
    if isinstance(raw, (list, tuple)):
        return [str(item).strip() for item in raw if str(item).strip()]
    text = str(raw).strip()
    if not text:
        return []
    try:
        parsed = json.loads(text)
    except (ValueError, TypeError):
        return []
    if not isinstance(parsed, list):
        return []
    out: list[str] = []
    for item in parsed:
        s = str(item).strip()
        if s:
            out.append(s)
    return out


def _extract_surname(first_author: str | None) -> str:
    if not first_author:
        return ""
    raw = str(first_author).strip()
    if not raw:
        return ""
    if "," in raw:
        surname = raw.split(",", 1)[0].strip()
    else:
        parts = raw.split()
        surname = parts[-1].strip() if parts else ""
    surname = re.sub(r"[^A-Za-z\u4e00-\u9fff-]", "", surname)
    return surname if len(surname) >= 2 else ""


def _normalize_title_snippet(title: str | None) -> str:
    if not title:
        return ""
    cleaned = re.sub(r"\s+", " ", str(title)).strip().lower()
    cleaned = re.sub(r"[^\w\s\u4e00-\u9fff]", "", cleaned)
    return cleaned.strip()


def detect_citation_mention(
    *,
    target_title: str | None,
    target_doi: str | None,
    target_first_author: str | None,
    target_year: int | str | None,
    candidate_texts: Sequence[str],
) -> bool:
    """Return True if any candidate text explicitly mentions the target paper.

    Matches via normalized DOI, ``Surname ... Year`` proximity, or a >=24-char
    normalized title substring. Pure regex/string matching, no network calls.
    """
    if not candidate_texts:
        return False

    doi_clean = (target_doi or "").strip().lower()
    if doi_clean.startswith("https://doi.org/"):
        doi_clean = doi_clean[len("https://doi.org/") :]
    elif doi_clean.startswith("http://dx.doi.org/"):
        doi_clean = doi_clean[len("http://dx.doi.org/") :]

    surname = _extract_surname(target_first_author)
    year_str = str(target_year).strip() if target_year not in (None, "", 0) else ""
    author_year_re: re.Pattern[str] | None = None
    if surname and year_str and re.fullmatch(r"\d{4}", year_str):
        author_year_re = re.compile(
            rf"(?<!\w){re.escape(surname)}(?!\w).{{0,64}}(?<!\d){re.escape(year_str)}(?!\d)",
            re.IGNORECASE | re.DOTALL,
        )

    title_norm = _normalize_title_snippet(target_title)
    title_probe = title_norm[:64] if len(title_norm) >= 24 else ""

    for raw_text in candidate_texts:
        if not raw_text:
            continue
        lower = raw_text.lower()
        if doi_clean and len(doi_clean) >= 8 and doi_clean in lower:
            return True
        if author_year_re is not None and author_year_re.search(raw_text):
            return True
        if title_probe and title_probe in _normalize_title_snippet(raw_text):
            return True
    return False


def _metadata_affinity(
    center: dict[str, Any],
    cand: dict[str, Any],
) -> tuple[float, list[str]]:
    """Compute metadata affinity in [0.0, 1.0] and matched relation tags."""
    score = 0.0
    tags: list[str] = []

    c_cols = set(parse_json_str_list(center.get("collections")))
    k_cols = set(parse_json_str_list(cand.get("collections")))
    if c_cols and k_cols and (c_cols & k_cols):
        score += 0.50
        tags.append("collection")

    c_dom = (center.get("domain") or "").strip().lower()
    k_dom = (cand.get("domain") or "").strip().lower()
    if c_dom and k_dom and c_dom == k_dom:
        score += 0.25
        tags.append("domain")

    c_journal = (center.get("journal") or "").strip().lower()
    k_journal = (cand.get("journal") or "").strip().lower()
    if c_journal and k_journal and c_journal == k_journal:
        score += 0.15
        tags.append("venue")

    try:
        cy = int(center.get("year") or 0)
        ky = int(cand.get("year") or 0)
    except (TypeError, ValueError):
        cy, ky = 0, 0
    if cy > 1900 and ky > 1900 and abs(cy - ky) <= 2:
        score += 0.10

    return min(1.0, score), tags


def score_and_build_relation_graph(
    *,
    center: dict[str, Any],
    candidates: Sequence[dict[str, Any]],
    limit: int = 12,
    min_score: float = 0.15,
    mode: str = "hybrid",
) -> dict[str, Any]:
    """Score candidate papers against ``center`` and emit a hub-and-spoke graph.

    Each candidate dict may provide:
      - ``zotero_key``, ``citation_key``, ``title``, ``year``, ``journal``,
        ``first_author``, ``doi``, ``domain``, ``collections``
      - ``semantic_sim`` (float in [0, 1], or None if unavailable)
      - ``lexical_sim`` (float in [0, 1], optional BM25 fallback)
      - ``cites_center`` (bool), ``cited_by_center`` (bool)
      - ``bridge_evidence`` (list[dict], optional DS-1B EvidenceResult dicts)
      - ``asset_status`` (str, e.g. ``"ready"`` | ``"hold"``)
    """
    has_semantic = mode != "bm25" and any(
        c.get("semantic_sim") is not None for c in candidates
    )

    scored: list[dict[str, Any]] = []
    for cand in candidates:
        zkey = str(cand.get("zotero_key") or "").strip()
        if not zkey or zkey == str(center.get("zotero_key") or "").strip():
            continue

        sem_raw = float(cand.get("semantic_sim") or 0.0)
        sem_score = max(0.0, min(1.0, sem_raw))
        lex_raw = float(cand.get("lexical_sim") or 0.0)
        lex_score = max(0.0, min(1.0, lex_raw))

        cites_center = bool(cand.get("cites_center"))
        cited_by_center = bool(cand.get("cited_by_center"))
        if cites_center and cited_by_center:
            cit_score = 1.0
        elif cites_center or cited_by_center:
            cit_score = 0.85
        else:
            cit_score = 0.0

        meta_score, meta_tags = _metadata_affinity(center, cand)

        if has_semantic:
            total = 0.58 * sem_score + 0.24 * cit_score + 0.18 * meta_score
        else:
            total = 0.50 * lex_score + 0.30 * cit_score + 0.20 * meta_score

        if total < min_score and cit_score == 0.0:
            continue

        rel_types: list[str] = []
        if has_semantic and sem_score >= 0.35:
            rel_types.append("semantic")
        elif not has_semantic and lex_score >= 0.25:
            rel_types.append("lexical")
        if cit_score > 0.0:
            rel_types.append("citation")
        for tag in meta_tags:
            if tag not in rel_types:
                rel_types.append(tag)
        if not rel_types:
            rel_types.append("semantic" if has_semantic else "metadata")

        primary_type = (
            "citation"
            if cit_score > 0.0
            else ("semantic" if "semantic" in rel_types else rel_types[0])
        )

        scored.append(
            {
                "zotero_key": zkey,
                "citation_key": cand.get("citation_key") or "",
                "title": cand.get("title") or "",
                "year": cand.get("year"),
                "journal": cand.get("journal") or "",
                "first_author": cand.get("first_author") or "",
                "doi": cand.get("doi") or "",
                "domain": cand.get("domain") or "",
                "score": round(total, 4),
                "primary_type": primary_type,
                "relation_types": rel_types,
                "signals": {
                    "semantic": round(sem_score, 4),
                    "lexical": round(lex_score, 4),
                    "citation": round(cit_score, 4),
                    "cites_center": cites_center,
                    "cited_by_center": cited_by_center,
                    "metadata": round(meta_score, 4),
                },
                "asset_status": cand.get("asset_status") or "ready",
                "bridge_evidence": list(cand.get("bridge_evidence") or []),
            }
        )

    scored.sort(
        key=lambda item: (
            -float(item["score"]),
            -(1 if item["signals"]["citation"] > 0 else 0),
            str(item["zotero_key"]),
        )
    )
    top_related = scored[: max(1, int(limit))]

    center_node = {
        "id": str(center.get("zotero_key") or ""),
        "zotero_key": str(center.get("zotero_key") or ""),
        "citation_key": center.get("citation_key") or "",
        "title": center.get("title") or "",
        "year": center.get("year"),
        "journal": center.get("journal") or "",
        "first_author": center.get("first_author") or "",
        "domain": center.get("domain") or "",
        "is_center": True,
        "score": 1.0,
    }
    nodes = [center_node]
    edges: list[dict[str, Any]] = []
    for item in top_related:
        nodes.append(
            {
                "id": item["zotero_key"],
                "zotero_key": item["zotero_key"],
                "citation_key": item["citation_key"],
                "title": item["title"],
                "year": item["year"],
                "journal": item["journal"],
                "first_author": item["first_author"],
                "domain": item["domain"],
                "is_center": False,
                "score": item["score"],
                "primary_type": item["primary_type"],
                "relation_types": item["relation_types"],
            }
        )
        edges.append(
            {
                "source": center_node["id"],
                "target": item["zotero_key"],
                "weight": item["score"],
                "primary_type": item["primary_type"],
                "types": item["relation_types"],
                "cites_center": item["signals"]["cites_center"],
                "cited_by_center": item["signals"]["cited_by_center"],
            }
        )

    return {
        "center": center_node,
        "related": top_related,
        "graph": {
            "nodes": nodes,
            "edges": edges,
        },
        "summary": {
            "mode": "hybrid_centroid" if has_semantic else "bm25_metadata_fallback",
            "candidate_count": len(candidates),
            "returned_count": len(top_related),
            "citation_edges": sum(1 for e in edges if "citation" in e["types"]),
            "semantic_edges": sum(1 for e in edges if "semantic" in e["types"]),
        },
    }
