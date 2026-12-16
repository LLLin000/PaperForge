"""DS-1A: Multi-channel retrieval engine (R6) with candidate/ranking separation.

Separates BM25, Body Vector, and Object Vector candidate recall from
query-intent adaptive RRF + deterministic rule reranking, scene-aware
diversity control, and an optional Reranker seam for DS-5.
"""

from __future__ import annotations

import re
from collections import defaultdict
from dataclasses import dataclass
from typing import Any, Protocol

_RE_CJK = re.compile(r"[\u4e00-\u9fff]")
_UNIT_ALT = (
    r"mg/mL|μg/mL|µg/mL|ug/mL|ng/mL|mg/kg|U/mL|W/cm2|V/cm|Vp-p|h/day|"
    r"mM|μM|µM|uM|nM|mg|μg|µg|ug|ng|pg|kg|g|mL|μL|µL|uL|L|IU|"
    r"mT|T|Hz|kHz|MHz|kPa|MPa|GPa|Pa|mV|V|mA|μA|µA|uA|Gy|°C|"
    r"nm|μm|µm|um|mm|cm|months?|years?|weeks?|days?|hours?|min|ms|h|s|%"
)
_RE_PARAM_PAIR = re.compile(
    rf"(?<![0-9.])(\d+(?:\.\d+)?)\s*({_UNIT_ALT})(?![A-Za-z0-9_])",
    re.I,
)
_RE_PARAM_CODE = re.compile(r"(?<![A-Za-z0-9])([A-Z]{2,}-\d+(?:-\d+)?|\d+L/\d+G)(?![A-Za-z0-9])", re.I)
_RE_BARE_NUM = re.compile(r"(?<![0-9.])(\d+(?:\.\d+)?)(?![0-9.])")
_RE_PARAM = re.compile(
    rf"(?<![0-9.])\d+(?:\.\d+)?\s*(?:{_UNIT_ALT})(?![A-Za-z0-9_])"
    r"|[A-Z]{2,}-\d+(?:-\d+)?|\d+L/\d+G",
    re.I,
)
_RE_OBJ_INTENT = re.compile(
    r"\b(?:fig(?:ure)?|table|chart|forest\s+plot|bar\s+chart|schematic|diagram|spectra|graph|illustration)\b"
    r"|[图表]|示意图|汇总表|曲线|森林图",
    re.I,
)

_INTENT_WEIGHTS: dict[str, tuple[float, float, float]] = {
    "cjk": (0.2, 1.6, 0.9),
    "obj_cjk": (0.2, 0.7, 1.8),
    "param_cjk": (0.6, 1.4, 0.7),
    "object": (0.6, 0.8, 1.8),
    "obj_param": (1.1, 0.8, 1.7),
    "param": (1.6, 0.9, 0.5),
    "general": (0.8, 1.3, 0.7),
}


def _norm_units_text(text: str) -> str:
    return (text or "").replace("μ", "u").replace("µ", "u").lower()


def _extract_param_patterns(query: str) -> list[re.Pattern[str]]:
    """Build boundary-aware parameter/unit regexes (distinguishes 5 vs 50, mg vs ug)."""
    q = query or ""
    if not q.strip():
        return []
    patterns: list[re.Pattern[str]] = []
    consumed: list[tuple[int, int]] = []

    def _is_consumed(start: int, end: int) -> bool:
        return any(cs <= start and end <= ce for cs, ce in consumed)

    for m in _RE_PARAM_PAIR.finditer(q):
        num = m.group(1)
        unit = _norm_units_text(m.group(2))
        consumed.append((m.start(), m.end()))
        if unit == "%":
            pat = rf"(?<![0-9.]){re.escape(num)}\s*%"
        elif unit == "°c":
            pat = rf"(?<![0-9.]){re.escape(num)}\s*(?:°\s*c|deg\s*c)(?![a-z0-9_])"
        else:
            pat = rf"(?<![0-9.]){re.escape(num)}\s*{re.escape(unit)}(?![a-z0-9_])"
        patterns.append(re.compile(pat))

    for m in _RE_PARAM_CODE.finditer(q):
        if _is_consumed(m.start(), m.end()):
            continue
        code = m.group(1).lower()
        consumed.append((m.start(), m.end()))
        patterns.append(re.compile(rf"(?<![a-z0-9]){re.escape(code)}(?![a-z0-9])"))

    for m in _RE_BARE_NUM.finditer(q):
        if _is_consumed(m.start(), m.end()):
            continue
        num = m.group(1)
        patterns.append(re.compile(rf"(?<![0-9.]){re.escape(num)}(?![0-9.])"))

    return patterns


def detect_query_intent(query: str) -> str:
    """Detect retrieval intent strictly from the raw query string (zero LLM)."""
    q = query or ""
    has_cjk = bool(_RE_CJK.search(q))
    has_obj = bool(_RE_OBJ_INTENT.search(q))
    has_param = bool(_RE_PARAM.search(q)) or len(_RE_BARE_NUM.findall(q)) >= 2
    if has_cjk:
        if has_obj:
            return "obj_cjk"
        if has_param:
            return "param_cjk"
        return "cjk"
    if has_obj:
        return "obj_param" if has_param else "object"
    if has_param:
        return "param"
    return "general"


@dataclass(frozen=True)
class RetrievalPolicy:
    """Configurable ranking and scene-aware diversity policy."""

    rrf_k: float = 60.0
    max_per_paper: int | None = 2
    adaptive_weights: bool = True
    consensus_bonus: float = 0.006
    cosine_calib_weight: float = 0.012
    param_match_bonus: float = 0.008


@dataclass
class CandidatePool:
    """Unranked multi-channel candidate pool prior to fusion and reranking."""

    query: str
    query_intent: str
    bm25_hits: list[dict[str, Any]]
    body_vec_hits: list[dict[str, Any]]
    object_vec_hits: list[dict[str, Any]]
    unified_candidates: list[dict[str, Any]]
    bridge_hits: list[dict[str, Any]] | None = None


class Reranker(Protocol):
    """Optional DS-5 reranking seam over CandidatePool."""

    def rerank(self, query: str, candidates: list[dict[str, Any]], *, limit: int) -> list[dict[str, Any]]: ...


class NoOpReranker:
    """Pass-through reranker preserving input order."""

    def rerank(self, query: str, candidates: list[dict[str, Any]], *, limit: int) -> list[dict[str, Any]]:
        return candidates[:limit]


def _canon_source(src: object) -> str:
    s = str(src or "").strip().lower()
    if s in ("", "body", "body_unit"):
        return "body"
    return s


def build_candidate_pool(
    query: str,
    bm25_hits: list[dict[str, Any]],
    body_vec_hits: list[dict[str, Any]],
    object_vec_hits: list[dict[str, Any]],
    bridge_hits: list[dict[str, Any]] | None = None,
) -> CandidatePool:
    """Merge 3 independent recall channels into a deduplicated CandidatePool."""
    intent = detect_query_intent(query)
    merged: dict[tuple[str, str], dict[str, Any]] = {}
    anon_counter = 0

    def _key_for(item: dict[str, Any], default_src: str) -> tuple[str, str]:
        nonlocal anon_counter
        uid = str(item.get("unit_id") or "")
        src = _canon_source(item.get("source") or default_src)
        if uid:
            return (src, uid)
        anon_counter += 1
        return (src, f"__anon_{anon_counter}")

    def _ensure_entry(item: dict[str, Any], default_src: str) -> dict[str, Any]:
        k = _key_for(item, default_src)
        if k not in merged:
            entry = dict(item)
            entry.setdefault("source", default_src if not item.get("source") else item["source"])
            entry.setdefault("bm25_score", 0.0)
            entry.setdefault("vec_score", 0.0)
            entry["body_vec_score"] = 0.0
            entry["object_vec_score"] = 0.0
            entry["channels"] = []
            entry["query_intent"] = intent
            merged[k] = entry
        return merged[k]

    # Bridge hits first so their bridge_rank fields win on merge; body/object
    # loops below still add their own ranks/channels to the same entries.
    for item in bridge_hits or []:
        ent = _ensure_entry(item, _canon_source(item.get("source")))
        vs = round(float(item.get("vec_score") or 0.0), 4)
        src = _canon_source(item.get("source"))
        if src == "object":
            ent["object_vec_score"] = max(float(ent.get("object_vec_score") or 0.0), vs)
        else:
            ent["body_vec_score"] = max(float(ent.get("body_vec_score") or 0.0), vs)
        ent["vec_score"] = round(max(float(ent.get("vec_score") or 0.0), vs), 4)
        if "crosslingual_bridge" not in ent["channels"]:
            ent["channels"].append("crosslingual_bridge")

    for rank, item in enumerate(bm25_hits, start=1):
        ent = _ensure_entry(item, "body")
        ent["bm25_score"] = round(max(float(ent.get("bm25_score") or 0.0), float(item.get("bm25_score") or 0.0)), 4)
        if "bm25_rank" not in ent:
            ent["bm25_rank"] = rank
        if "bm25" not in ent["channels"]:
            ent["channels"].append("bm25")

    for rank, item in enumerate(body_vec_hits, start=1):
        ent = _ensure_entry(item, "body")
        vs = round(float(item.get("vec_score") or 0.0), 4)
        ent["body_vec_score"] = max(float(ent["body_vec_score"]), vs)
        ent["vec_score"] = round(max(float(ent.get("vec_score") or 0.0), vs), 4)
        if "body_vec_rank" not in ent:
            ent["body_vec_rank"] = rank
        if "body_vec" not in ent["channels"]:
            ent["channels"].append("body_vec")

    for rank, item in enumerate(object_vec_hits, start=1):
        ent = _ensure_entry(item, "object")
        vs = round(float(item.get("vec_score") or 0.0), 4)
        ent["object_vec_score"] = max(float(ent["object_vec_score"]), vs)
        ent["vec_score"] = round(max(float(ent.get("vec_score") or 0.0), vs), 4)
        if "object_vec_rank" not in ent:
            ent["object_vec_rank"] = rank
        if "object_vec" not in ent["channels"]:
            ent["channels"].append("object_vec")

    return CandidatePool(
        query=query,
        query_intent=intent,
        bm25_hits=list(bm25_hits),
        body_vec_hits=list(body_vec_hits),
        object_vec_hits=list(object_vec_hits),
        unified_candidates=list(merged.values()),
        bridge_hits=list(bridge_hits or []),
    )


def _apply_max_per_paper(
    ordered: list[dict[str, Any]],
    max_per_paper: int | None,
    window: int,
) -> list[dict[str, Any]]:
    """Enforce per-paper diversity cap within the top *window* results, deferring excess hits."""
    if max_per_paper is None or max_per_paper <= 0 or not ordered:
        return ordered
    top_diverse: list[dict[str, Any]] = []
    deferred: list[dict[str, Any]] = []
    per_paper: dict[str, int] = defaultdict(int)
    for item in ordered:
        pid = str(item.get("paper_id") or "")
        if len(top_diverse) < window and pid and per_paper[pid] >= max_per_paper:
            deferred.append(item)
        else:
            top_diverse.append(item)
            if pid:
                per_paper[pid] += 1
    return top_diverse + deferred


class RuleReranker:
    """Deterministic R6 rule reranker (adaptive RRF + consensus + param boost + diversity)."""

    def __init__(self, policy: RetrievalPolicy | None = None, *, query_intent: str = "general") -> None:
        self.policy = policy or RetrievalPolicy()
        self.query_intent = query_intent

    def rerank(
        self,
        query: str,
        candidates: list[dict[str, Any]],
        *,
        limit: int,
        offset: int = 0,
    ) -> list[dict[str, Any]]:
        safe_offset = max(0, int(offset))
        safe_limit = max(0, int(limit))
        if not candidates or safe_limit == 0:
            return []

        w_bm25, w_body, w_obj = (
            _INTENT_WEIGHTS.get(self.query_intent, _INTENT_WEIGHTS["general"])
            if self.policy.adaptive_weights
            else (1.0, 1.0, 1.0)
        )
        k = self.policy.rrf_k
        param_patterns = _extract_param_patterns(query)

        scored: list[tuple[float, dict[str, Any]]] = []
        for cand in candidates:
            rrf = 0.0
            if "bm25_rank" in cand:
                rrf += w_bm25 / (k + float(cand["bm25_rank"]))
            if "body_vec_rank" in cand:
                rrf += w_body / (k + float(cand["body_vec_rank"]))
            if "object_vec_rank" in cand:
                rrf += w_obj / (k + float(cand["object_vec_rank"]))
            if "bridge_rank" in cand:
                # Cross-lingual title bridge: comparable to a top body_vec rank
                # so scoped English chunks can surface for CJK queries.
                rrf += 1.2 / (k + float(cand["bridge_rank"]))

            bonus = 0.0
            n_chan = len(cand.get("channels") or [])
            if n_chan >= 2:
                bonus += self.policy.consensus_bonus * (n_chan - 1)
            max_vec = max(float(cand.get("body_vec_score") or 0.0), float(cand.get("object_vec_score") or 0.0))
            if max_vec > 0.0:
                bonus += self.policy.cosine_calib_weight * max_vec
            if param_patterns:
                low_txt = _norm_units_text(str(cand.get("text") or ""))
                matched = sum(1 for pat in param_patterns if pat.search(low_txt))
                bonus += self.policy.param_match_bonus * (matched / len(param_patterns))

            rank_score = rrf + bonus
            ent = dict(cand)
            ent["rrf_score"] = round(rrf, 6)
            ent["_r6_rank_score"] = rank_score
            scored.append((rank_score, ent))

        scored.sort(
            key=lambda pair: (pair[0], float(pair[1].get("vec_score") or 0.0), float(pair[1].get("bm25_score") or 0.0)),
            reverse=True,
        )
        ordered = [pair[1] for pair in scored]
        window = safe_offset + safe_limit

        # Scene-aware paper diversity (enabled for cross-paper exploration; None disables for single-paper reading)
        ordered = _apply_max_per_paper(ordered, self.policy.max_per_paper, window)

        windowed = ordered[:window]
        # Calibrate monotonic display score in [0, 1] preserving exact R6 order
        # AND anchored to absolute channel evidence strength so low-confidence
        # pools truthfully score below 0.62 instead of always clamping >= 0.85.
        has_any_vec = any(float(x.get("vec_score") or 0.0) > 0.0 for x in windowed)
        if not has_any_vec:
            for item in windowed:
                bm25 = round(float(item.get("bm25_score") or 0.0), 4)
                item["score"] = bm25
                item["evidence_confidence"] = bm25
                item.pop("_r6_rank_score", None)
        else:
            max_r6 = max((float(x.get("_r6_rank_score") or 0.0) for x in windowed), default=1.0) or 1.0
            abs_confs: list[float] = []
            for item in windowed:
                ev_floor = min(
                    1.0,
                    max(0.0, float(item.get("vec_score") or 0.0), float(item.get("bm25_score") or 0.0)),
                )
                n_chan = len(item.get("channels") or [])
                consensus_lift = 0.10 * max(0, n_chan - 1)
                abs_conf = min(1.0, max(0.0, ev_floor + consensus_lift))
                abs_confs.append(abs_conf)
            top_anchor = max(abs_confs, default=0.0)
            for idx, (item, abs_conf) in enumerate(zip(windowed, abs_confs)):
                raw_r6 = float(item.pop("_r6_rank_score", 0.0))
                rel = raw_r6 / max_r6
                item["evidence_confidence"] = round(abs_conf, 4)
                # Monotonic display score bounded by true top evidence confidence
                display = min(1.0, max(0.0, top_anchor * (0.25 + 0.75 * rel) - idx * 1e-4))
                item["score"] = round(display, 4)

        return windowed[safe_offset:window]


def rank_candidate_pool(
    pool: CandidatePool,
    *,
    limit: int = 10,
    offset: int = 0,
    policy: RetrievalPolicy | None = None,
    reranker: Reranker | None = None,
) -> list[dict[str, Any]]:
    """Rank a CandidatePool using RuleReranker (R6) and optional DS-5 Reranker.

    Re-applies ``policy.max_per_paper`` diversity AFTER cross-encoder / bi-encoder
    reranking so post-rerank results never collapse onto a single paper.
    """
    active_policy = policy or RetrievalPolicy()
    safe_offset = max(0, int(offset))
    safe_limit = max(0, int(limit))
    if safe_limit == 0:
        return []
    if reranker is None:
        return RuleReranker(active_policy, query_intent=pool.query_intent).rerank(
            pool.query,
            pool.unified_candidates,
            limit=safe_limit,
            offset=safe_offset,
        )
    window = safe_offset + safe_limit
    rule_ranked = RuleReranker(active_policy, query_intent=pool.query_intent).rerank(
        pool.query,
        pool.unified_candidates,
        limit=max(window, len(pool.unified_candidates)),
    )
    rerank_k = max(window * 3, len(rule_ranked)) if active_policy.max_per_paper else window
    reranked = reranker.rerank(pool.query, rule_ranked, limit=min(len(rule_ranked), rerank_k))
    diverse = _apply_max_per_paper(reranked, active_policy.max_per_paper, window)
    return diverse[safe_offset:window]
