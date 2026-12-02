"""paperforge.retrieval — retrieval substrate for paper navigation and search."""

from __future__ import annotations

from paperforge.retrieval.grounding import PaperOcrGroundingCache, resolve_hit_grounding

__all__ = ["PaperOcrGroundingCache", "resolve_hit_grounding"]
