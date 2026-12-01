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
_RE_PARAM = re.compile(
    r"\b\d+(?:\.\d+)?\s*(?:mT|Hz|kHz|MHz|kPa|MPa|Pa|mV|Vp-p|V/cm|mg/mL|mm|cm|months?|years?|weeks?|min|h/day|%)\b"
    r"|[A-Z]{2,}-\d+(?:-\d+)?|\d+L/\d+G",
    re.I,
)
_RE_OBJ_INTENT = re.compile(
    r"\b(?:fig(?:ure)?|table|chart|forest\s+plot|bar\s+chart|schematic|diagram|spectra|graph|illustration)\b"
    r"|[图表]|示意图|汇总表|曲线|森林图",
    re.I,
)
_RE_NUM_TOKEN = re.compile(r"\b\d+(?:\.\d+)?\b|[A-Za-z]+-\d+(?:-\d+)?")

_INTENT_WEIGHTS: dict[str, tuple[float, float, float]] = {
    "cjk": (0.2, 1.6, 0.9),
    "obj_cjk": (0.2, 0.7, 1.8),
    "object": (0.6, 0.8, 1.8),
    "param": (1.6, 0.9, 0.5),
    "general": (0.8, 1.3, 0.7),
}


def detect_query_intent(query: str) -> str:
    """Detect retrieval intent strictly from the raw query string (zero LLM)."""
    q = query or ""
    if _RE_CJK.search(q):
        return "obj_cjk" if _RE_OBJ_INTENT.search(q) else "cjk"
    if _RE_OBJ_INTENT.search(q):
        return "object"
    if _RE_PARAM.search(q) or len(re.findall(r"\b\d+(?:\.\d+)?\b", q)) >= 2:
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
    )


class RuleReranker:
    """Deterministic R6 rule reranker (adaptive RRF + consensus + param boost + diversity)."""

    def __init__(self, policy: RetrievalPolicy | None = None, *, query_intent: str = "general") -> None:
        self.policy = policy or RetrievalPolicy()
        self.query_intent = query_intent

    def rerank(self, query: str, candidates: list[dict[str, Any]], *, limit: int) -> list[dict[str, Any]]:
        if not candidates:
            return []

        w_bm25, w_body, w_obj = (
            _INTENT_WEIGHTS.get(self.query_intent, _INTENT_WEIGHTS["general"])
            if self.policy.adaptive_weights
            else (1.0, 1.0, 1.0)
        )
        k = self.policy.rrf_k
        num_tokens = [t.lower() for t in _RE_NUM_TOKEN.findall(query or "")]

        scored: list[tuple[float, dict[str, Any]]] = []
        for cand in candidates:
            rrf = 0.0
            if "bm25_rank" in cand:
                rrf += w_bm25 / (k + float(cand["bm25_rank"]))
            if "body_vec_rank" in cand:
                rrf += w_body / (k + float(cand["body_vec_rank"]))
            if "object_vec_rank" in cand:
                rrf += w_obj / (k + float(cand["object_vec_rank"]))

            bonus = 0.0
            n_chan = len(cand.get("channels") or [])
            if n_chan >= 2:
                bonus += self.policy.consensus_bonus * (n_chan - 1)
            max_vec = max(float(cand.get("body_vec_score") or 0.0), float(cand.get("object_vec_score") or 0.0))
            if max_vec > 0.0:
                bonus += self.policy.cosine_calib_weight * max_vec
            if num_tokens and self.query_intent == "param":
                low_txt = str(cand.get("text") or "").lower()
                matched = sum(1 for nt in num_tokens if nt in low_txt)
                bonus += self.policy.param_match_bonus * (matched / len(num_tokens))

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

        # Scene-aware paper diversity (enabled for cross-paper exploration; None disables for single-paper reading)
        if self.policy.max_per_paper is not None and self.policy.max_per_paper > 0:
            cap = self.policy.max_per_paper
            top_diverse: list[dict[str, Any]] = []
            deferred: list[dict[str, Any]] = []
            per_paper: dict[str, int] = defaultdict(int)
            for item in ordered:
                pid = str(item.get("paper_id") or "")
                if len(top_diverse) < limit and pid and per_paper[pid] >= cap:
                    deferred.append(item)
                else:
                    top_diverse.append(item)
                    if pid:
                        per_paper[pid] += 1
            ordered = top_diverse + deferred

        final = ordered[:limit]
        # Calibrate monotonic display score in [0, 1] preserving exact R6 order
        # while honoring BM25-only raw confidence when no vectors participated.
        has_any_vec = any(float(x.get("vec_score") or 0.0) > 0.0 for x in final)
        if not has_any_vec:
            for item in final:
                item["score"] = round(float(item.get("bm25_score") or 0.0), 4)
                item.pop("_r6_rank_score", None)
        else:
            max_r6 = max((float(x.get("_r6_rank_score") or 0.0) for x in final), default=1.0) or 1.0
            for idx, item in enumerate(final):
                raw_r6 = float(item.pop("_r6_rank_score", 0.0))
                ev_floor = max(float(item.get("vec_score") or 0.0), float(item.get("bm25_score") or 0.0))
                rel = raw_r6 / max_r6
                # Monotonic blend anchored to channel evidence strength
                display = min(1.0, max(0.0, 0.85 * rel + 0.15 * min(1.0, ev_floor) - idx * 1e-4))
                item["score"] = round(display, 4)

        return final


def rank_candidate_pool(
    pool: CandidatePool,
    *,
    limit: int = 10,
    policy: RetrievalPolicy | None = None,
    reranker: Reranker | None = None,
) -> list[dict[str, Any]]:
    """Rank a CandidatePool using RuleReranker (R6) and optional DS-5 Reranker."""
    active_policy = policy or RetrievalPolicy()
    rule_ranked = RuleReranker(active_policy, query_intent=pool.query_intent).rerank(
        pool.query,
        pool.unified_candidates,
        limit=max(limit, len(pool.unified_candidates)) if reranker is not None else limit,
    )
    if reranker is not None:
        return reranker.rerank(pool.query, rule_ranked, limit=limit)
    return rule_ranked[:limit]
