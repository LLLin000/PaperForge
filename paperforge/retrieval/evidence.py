"""DS-1B: Unified EvidenceResult contract and honest quality/anchor degradation.

Pure stdlib dataclasses and normalizers over existing BodyUnit / ObjectUnit
retrieval hits — requires zero new database tables or schema migrations.
"""

from __future__ import annotations

import json
from dataclasses import asdict, dataclass, field
from typing import Any


@dataclass(frozen=True)
class RetrievalScores:
    """Multi-channel retrieval score breakdown for a single evidence hit."""

    final_score: float = 0.0
    rrf_score: float = 0.0
    bm25_score: float = 0.0
    vec_score: float = 0.0
    body_vec_score: float = 0.0
    object_vec_score: float = 0.0
    channels: list[str] = field(default_factory=list)
    query_intent: str = "general"


@dataclass(frozen=True)
class PdfAnchor:
    """PDF coordinate anchor with honest page-level or unresolved fallback."""

    status: str = "unresolved"  # "resolved" | "page_fallback" | "unresolved"
    page: int | None = None
    rects: list[list[float]] = field(default_factory=list)
    grounding_tier: str = "unresolved"
    anchor_id: str = ""
    confidence: float = 0.0


@dataclass(frozen=True)
class EvidenceQualityStatus:
    """Explicit quality & HOLD state surfaced to UI and downstream Agents."""

    structure_status: str = "unresolved"  # "resolved" | "sectionless" | "unresolved"
    asset_status: str = "not_applicable"  # "matched" | "hold" | "unverified" | "not_applicable"
    grounding_status: str = "unresolved"  # "exact" | "page_fallback" | "section_only" | "unresolved"
    localization_tier: str = "L0_unresolved"  # "L3_exact" | "L2_page" | "L1_section" | "L0_unresolved"
    quality_hints: list[str] = field(default_factory=list)


@dataclass(frozen=True)
class EvidenceResult:
    """Unified DS-1B evidence contract shared across retrieval, UI, graph, and Agents."""

    paper_key: str
    unit_id: str
    evidence_type: str  # "body" | "figure" | "table" | "object"
    section_path: list[str] = field(default_factory=list)
    section_title: str = ""
    node_id: str = ""
    original_text: str = ""
    caption_text: str = ""
    object_label: str = ""
    page_span: list[int] = field(default_factory=list)
    source_block_ids: list[str] = field(default_factory=list)
    pdf_anchor: PdfAnchor = field(default_factory=PdfAnchor)
    retrieval_scores: RetrievalScores = field(default_factory=RetrievalScores)
    status: EvidenceQualityStatus = field(default_factory=EvidenceQualityStatus)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def _coerce_str_list(val: Any) -> list[str]:
    if isinstance(val, str):
        s = val.strip()
        if s.startswith("["):
            try:
                parsed = json.loads(s)
                if isinstance(parsed, list):
                    return [str(x) for x in parsed if x is not None and str(x) != ""]
            except (TypeError, ValueError):
                pass
        return [s] if s else []
    if isinstance(val, (list, tuple)):
        return [str(x) for x in val if x is not None and str(x) != ""]
    return []


def _coerce_page_span(val: Any) -> list[int]:
    if isinstance(val, str):
        try:
            val = json.loads(val)
        except (TypeError, ValueError):
            return []
    if not isinstance(val, (list, tuple)) or len(val) < 2:
        return []
    try:
        p0, p1 = int(val[0]), int(val[1])
    except (TypeError, ValueError):
        return []
    if p0 <= 0 and p1 <= 0:
        return []
    return [p0, p1]


def _infer_evidence_type(hit: dict[str, Any]) -> str:
    src = str(hit.get("source") or hit.get("source_kind") or "body").strip().lower()
    if src in ("", "body", "body_unit"):
        return "body"
    obj_kind = str(hit.get("object_kind") or "").strip().lower()
    if obj_kind in ("figure", "table"):
        return obj_kind
    lbl = str(hit.get("object_label") or "").strip().lower()
    if lbl.startswith("fig"):
        return "figure"
    if lbl.startswith("tab"):
        return "table"
    return "object"


def build_evidence_contract(hit: dict[str, Any]) -> EvidenceResult:
    """Project a retrieval hit dict into a normalized DS-1B EvidenceResult."""
    paper_key = str(hit.get("paper_id") or hit.get("zotero_key") or "")
    unit_id = str(hit.get("unit_id") or "")
    evidence_type = _infer_evidence_type(hit)

    section_path = _coerce_str_list(hit.get("structure_path"))
    if not section_path and hit.get("section_path"):
        raw_sp = str(hit.get("section_path") or "")
        section_path = [p.strip() for p in raw_sp.split("/") if p.strip()]
    section_title = str(hit.get("section_title") or hit.get("heading") or "")
    node_id = str(hit.get("node_id") or "")

    caption_text = str(hit.get("caption_text") or "")
    original_text = str(hit.get("text") or hit.get("chunk_text") or caption_text or "")
    object_label = str(hit.get("object_label") or "")

    page_span = _coerce_page_span(hit.get("page_span"))
    source_block_ids = _coerce_str_list(hit.get("source_block_ids"))
    quality_hints = _coerce_str_list(hit.get("quality_hints"))

    # Structure status (honest sectionless vs resolved vs unresolved)
    if node_id and node_id != "root" and section_path:
        structure_status = "resolved"
    elif node_id == "root" or (original_text.strip() and not section_path):
        structure_status = "sectionless"
    else:
        structure_status = "unresolved"

    # Asset status (never fabricate HOLD bindings)
    explicit_asset_status = str(hit.get("_resolved_asset_status") or "").strip().lower()
    if evidence_type == "body":
        asset_status = "not_applicable"
    elif explicit_asset_status in ("matched", "hold", "unverified"):
        asset_status = explicit_asset_status
    else:
        hints_low = " ".join(h.lower() for h in quality_hints)
        if (
            any(tok in hints_low for tok in ("hold", "unmatched", "unattributed"))
            or not object_label
            or object_label.startswith(("figure:p", "table:p"))
        ):
            asset_status = "hold"
        elif caption_text.strip() or original_text.strip():
            asset_status = "matched"
        else:
            asset_status = "unverified"

    # PDF Anchor (L3_exact -> L2_page -> L1_section -> L0_unresolved)
    raw_anchor = hit.get("pdf_anchor")
    anchor_page: int | None = None
    anchor_rects: list[list[float]] = []
    if isinstance(raw_anchor, dict):
        anchor_rects = [
            [float(c) for c in r[:4]]
            for r in (raw_anchor.get("rects") or [])
            if isinstance(r, (list, tuple)) and len(r) >= 4
        ]
        try:
            raw_p = int(raw_anchor["page"]) if raw_anchor.get("page") else 0
        except (TypeError, ValueError):
            raw_p = 0
        if raw_p >= 1:
            anchor_page = raw_p

    fallback_page = anchor_page or (page_span[0] if page_span and page_span[0] >= 1 else None)
    if isinstance(raw_anchor, dict) and anchor_rects and fallback_page:
        raw_tier = str(raw_anchor.get("grounding_tier") or "exact").strip().lower()
        is_exact_anchor = raw_tier == "exact"
        pdf_anchor = PdfAnchor(
            status="resolved" if is_exact_anchor else "candidate",
            page=fallback_page,
            rects=anchor_rects,
            grounding_tier="exact" if is_exact_anchor else "candidate",
            anchor_id=str(raw_anchor.get("anchor_id") or (source_block_ids[0] if source_block_ids else "")),
            confidence=float(raw_anchor.get("confidence") or (1.0 if is_exact_anchor else 0.7)),
        )
        if is_exact_anchor:
            grounding_status = "exact"
            localization_tier = "L3_exact"
        else:
            grounding_status = "candidate"
            localization_tier = "L2_page"
            if "candidate_block_grounding" not in quality_hints:
                quality_hints.append("candidate_block_grounding")
    elif fallback_page:
        pdf_anchor = PdfAnchor(
            status="page_fallback",
            page=fallback_page,
            rects=[],
            grounding_tier="page_fallback",
            anchor_id=source_block_ids[0] if source_block_ids else "",
            confidence=0.0,
        )
        grounding_status = "page_fallback"
        localization_tier = "L2_page"
    elif section_path or section_title.strip():
        pdf_anchor = PdfAnchor()
        grounding_status = "section_only"
        localization_tier = "L1_section"
    else:
        pdf_anchor = PdfAnchor()
        grounding_status = "unresolved"
        localization_tier = "L0_unresolved"

    channels = _coerce_str_list(hit.get("channels"))
    retrieval_scores = RetrievalScores(
        final_score=round(float(hit.get("score") or 0.0), 4),
        rrf_score=round(float(hit.get("rrf_score") or 0.0), 6),
        bm25_score=round(float(hit.get("bm25_score") or 0.0), 4),
        vec_score=round(float(hit.get("vec_score") or 0.0), 4),
        body_vec_score=round(float(hit.get("body_vec_score") or 0.0), 4),
        object_vec_score=round(float(hit.get("object_vec_score") or 0.0), 4),
        channels=channels,
        query_intent=str(hit.get("query_intent") or "general"),
    )

    return EvidenceResult(
        paper_key=paper_key,
        unit_id=unit_id,
        evidence_type=evidence_type,
        section_path=section_path,
        section_title=section_title,
        node_id=node_id,
        original_text=original_text,
        caption_text=caption_text,
        object_label=object_label,
        page_span=page_span,
        source_block_ids=source_block_ids,
        pdf_anchor=pdf_anchor,
        retrieval_scores=retrieval_scores,
        status=EvidenceQualityStatus(
            structure_status=structure_status,
            asset_status=asset_status,
            grounding_status=grounding_status,
            localization_tier=localization_tier,
            quality_hints=quality_hints,
        ),
    )
