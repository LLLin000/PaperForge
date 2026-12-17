"""paperforge.retrieval.gateway — Layer 4 gateway command routing.

Provides the core `route_gateway()` function that all gateway commands
route through. Each intent is routed to the correct real data source.
"""

from __future__ import annotations
import json
import logging
import re
from pathlib import Path
from typing import Any


from paperforge import __version__ as PF_VERSION
from paperforge.core.io import read_json
from paperforge.core.result import PFResult
from paperforge.memory.db import get_connection, get_memory_db_path, open_live_reader

logger = logging.getLogger(__name__)



def route_gateway(
    vault: Path,
    intent: str,
    query: str,
    *,
    json_mode: bool,  # noqa: ARG001
    limit: int = 5,
) -> PFResult:
    """Route a gateway command to the real Layer 4 data source.

    Parameters
    ----------
    vault : Path
        PaperForge vault root.
    intent : str
        Gateway intent name (``"paper-lookup"``, ``"content-discovery"``,
        ``"paper-navigation"``, or ``"scoped-fetch"``).
    query : str
        Free-text or structured query.
    json_mode : bool
        Whether the caller expects JSON output (passed through to callers).
    limit : int, optional
        Maximum result count (default 5).

    Returns
    -------
    PFResult
        Result packet with data from the real source of truth for the intent.
    """
    if intent == "paper-lookup":
        return _run_paper_lookup(vault, query, limit=limit)
    if intent == "content-discovery":
        return _run_body_unit_discovery(vault, query, limit=limit)
    if intent == "paper-navigation":
        return _run_paper_navigation(vault, query)
    if intent == "scoped-fetch":
        return _run_scoped_fetch(vault, query)
    raise ValueError(f"Unsupported Layer 4 intent: {intent}")


# ---------------------------------------------------------------------------
# FTS helpers
# ---------------------------------------------------------------------------


def _tokenize_for_fts(q: str, *, operator: str = "AND") -> str:
    """Tokenize a query string into safe FTS5 phrase terms (preserving hyphenated bio-terms)."""
    from paperforge.memory.fts import tokenize_for_fts

    return tokenize_for_fts(q, operator=operator)


def _get_body_coverage(conn) -> dict:
    """Return coverage stats for body_units vs OCR papers."""
    body = conn.execute(
        "SELECT COUNT(DISTINCT paper_id) FROM body_units WHERE indexable=1"
    ).fetchone()[0]
    ocr = conn.execute(
        "SELECT COUNT(*) FROM papers WHERE ocr_status='done'"
    ).fetchone()[0]
    lib = conn.execute("SELECT COUNT(*) FROM papers").fetchone()[0]
    return {"body_papers": body, "ocr_papers": ocr, "library_papers": lib}


def _body_units_fts_exists(vault: Path) -> bool:
    """Check whether the body_units_fts table exists and has at least one row (O(1))."""
    db_path = get_memory_db_path(vault)
    if not db_path.exists():
        return False
    try:
        with open_live_reader(vault, db_path) as conn:
            row = conn.execute("SELECT 1 FROM body_units_fts LIMIT 1").fetchone()
            return row is not None
    except Exception:
        return False


# ---------------------------------------------------------------------------
# Paper root resolution (shared by navigation & scoped-fetch)
# ---------------------------------------------------------------------------


def _resolve_paper_root(vault: Path, query: str) -> Path | None:
    """Resolve a paper query to its OCR root directory."""
    from paperforge.config import paperforge_paths
    from paperforge.memory.query import lookup_paper

    db_path = get_memory_db_path(vault)
    if not db_path or not db_path.exists():
        return None
    with open_live_reader(vault, db_path) as conn:
        entries = lookup_paper(conn, query)
        if entries:
            ocr_root = paperforge_paths(vault)["ocr"]
            return ocr_root / entries[0]["zotero_key"]
    return None

# ---------------------------------------------------------------------------
# Intent: paper-lookup
# ---------------------------------------------------------------------------


def _run_paper_lookup(vault: Path, query: str, *, limit: int = 5) -> PFResult:
    """Route paper-lookup intent through ``lookup_paper()``."""
    from paperforge.memory.query import lookup_paper

    db_path = get_memory_db_path(vault)
    if not db_path.exists():
        return PFResult(
            ok=False,
            command="paper-lookup",
            version=PF_VERSION,
            data={
                "intent": "paper-lookup",
                "query": query,
                "results": [],
                "route_explanation": {
                    "primary_arm": "lookup_paper",
                    "error": "database_not_found",
                },
            },
        )
    try:
        with open_live_reader(vault, db_path) as conn:
            entries = lookup_paper(conn, query)
            limited = entries[:limit]
            return PFResult(
                ok=True,
                command="paper-lookup",
                version=PF_VERSION,
                data={
                    "intent": "paper-lookup",
                    "query": query,
                    "results": limited,
                    "count": len(limited),
                    # T9 (#170): no command strings in recommendation data.
                    "next_action": None if limited else {
                        "reason_code": "gateway.content_discovery_suggested",
                        "reason": "Identity lookup exhausted. Try content discovery or narrow with author/year/title fragments.",
                    },
                    "route_explanation": {
                        "primary_arm": "lookup_paper",
                        "matched": len(limited) > 0,
                        "compatibility_mode": False,
                    },
                },
            )
    except Exception as exc:
        logger.exception("paper-lookup failed")
        return PFResult(
            ok=False,
            command="paper-lookup",
            version=PF_VERSION,
            data={
                "intent": "paper-lookup",
                "query": query,
                "results": [],
                "route_explanation": {
                    "primary_arm": "lookup_paper",
                    "error": str(exc),
                },
            },
        )


# ---------------------------------------------------------------------------
# Intent: content-discovery
# ---------------------------------------------------------------------------


def _escape_like(term: str) -> str:
    return term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _like_body_unit_discovery(conn, query: str, limit: int) -> list[dict]:
    """SQL LIKE fallback on body_units (handles CJK substrings, mixed EN+CJK, and n-grams)."""
    from paperforge.memory.fts import cjk_ngrams, extract_biomedical_tokens, has_cjk

    tokens = extract_biomedical_tokens(query)
    if not tokens:
        raw = query.strip()
        tokens = [raw] if raw else []
    if not tokens:
        return []

    seen: set[str] = set()
    results: list[dict] = []

    def _collect(tok_list: list[str], joiner: str) -> None:
        clauses = []
        params: list[Any] = []
        for t in tok_list:
            pat = f"%{_escape_like(t)}%"
            clauses.append("(LOWER(unit_text) LIKE LOWER(?) ESCAPE '\\' OR LOWER(section_path) LIKE LOWER(?) ESCAPE '\\')")
            params.extend([pat, pat])
        where = f" {joiner} ".join(clauses)
        params.append(limit)
        rows = conn.execute(
            f"""SELECT unit_id, paper_id, section_path, unit_text, 0.0 AS rank
                FROM body_units
                WHERE indexable = 1 AND ({where})
                LIMIT ?""",
            params,
        ).fetchall()
        for r in rows:
            d = dict(r)
            uid = str(d.get("unit_id") or "")
            if uid and uid in seen:
                continue
            if uid:
                seen.add(uid)
            results.append(d)

    _collect(tokens, "AND")
    if not results and has_cjk(query):
        cjk_toks = [t for t in tokens if has_cjk(t)]
        ascii_toks = [t for t in tokens if not has_cjk(t)]
        grams: list[str] = []
        for ct in cjk_toks:
            g3 = cjk_ngrams(ct, 3) if len(ct) >= 3 else []
            grams.extend(g3 if g3 else cjk_ngrams(ct, 2))
        if grams:
            gram_clauses = []
            params: list[Any] = []
            for g in grams[:12]:
                pat = f"%{_escape_like(g)}%"
                gram_clauses.append("(unit_text LIKE ? ESCAPE '\\' OR section_path LIKE ? ESCAPE '\\')")
                params.extend([pat, pat])
            where = "(" + " OR ".join(gram_clauses) + ")"
            if ascii_toks:
                a_clauses = []
                a_params: list[Any] = []
                for at in ascii_toks:
                    pat = f"%{_escape_like(at)}%"
                    a_clauses.append(
                        "(LOWER(unit_text) LIKE LOWER(?) ESCAPE '\\' OR LOWER(section_path) LIKE LOWER(?) ESCAPE '\\')"
                    )
                    a_params.extend([pat, pat])
                where = f"({' AND '.join(a_clauses)}) AND {where}"
                params = a_params + params
            params.append(limit)
            for r in conn.execute(
                f"""SELECT unit_id, paper_id, section_path, unit_text, 0.0 AS rank
                    FROM body_units
                    WHERE indexable = 1 AND {where}
                    LIMIT ?""",
                params,
            ).fetchall():
                d = dict(r)
                uid = str(d.get("unit_id") or "")
                if uid and uid in seen:
                    continue
                if uid:
                    seen.add(uid)
                results.append(d)
    if not results and len(tokens) > 1 and not has_cjk(query):
        _collect(tokens, "OR")
    return results[:limit]


def _run_body_unit_discovery(
    vault: Path, query: str, *, limit: int = 5
) -> PFResult:
    """Search ``body_units_fts`` for content-level discovery.

    Returns empty results with coverage info when no matches found.
    Does NOT fall back to metadata search.
    """
    db_path = get_memory_db_path(vault)
    if not db_path.exists():
        return PFResult(
            ok=False,
            command="content-discovery",
            version=PF_VERSION,
            data={
                "intent": "content-discovery",
                "query": query,
                "results": [],
                "route_explanation": {
                    "primary_arm": "body_units_fts",
                    "error": "database_not_found",
                },
            },
        )
    fallback_to_compat = False
    try:
        with open_live_reader(vault, db_path) as conn:
            has_fts = conn.execute("SELECT 1 FROM body_units_fts LIMIT 1").fetchone()
            if has_fts is None:
                fallback_to_compat = True
            else:
                from paperforge.memory.fts import extract_biomedical_tokens, has_cjk

                results: list[dict] = []
                if has_cjk(query):
                    results = _like_body_unit_discovery(conn, query, limit)
                if not results:
                    fts_query = _tokenize_for_fts(query, operator="AND")
                    if fts_query:
                        rows = conn.execute(
                            """SELECT bu_fts.unit_id, bu_fts.paper_id, bu_fts.section_path, bu_fts.unit_text, bu_fts.rank
                               FROM body_units_fts bu_fts
                               JOIN body_units bu ON bu_fts.rowid = bu.rowid
                               WHERE body_units_fts MATCH ?
                                 AND bu.indexable = 1
                               ORDER BY bu_fts.rank
                               LIMIT ?""",
                            (fts_query, limit),
                        ).fetchall()
                        results = [dict(r) for r in rows]
                if not results and not has_cjk(query) and len(extract_biomedical_tokens(query)) >= 2:
                    fts_or = _tokenize_for_fts(query, operator="OR")
                    if fts_or:
                        rows = conn.execute(
                            """SELECT bu_fts.unit_id, bu_fts.paper_id, bu_fts.section_path, bu_fts.unit_text, bu_fts.rank
                               FROM body_units_fts bu_fts
                               JOIN body_units bu ON bu_fts.rowid = bu.rowid
                               WHERE body_units_fts MATCH ?
                                 AND bu.indexable = 1
                               ORDER BY bu_fts.rank
                               LIMIT ?""",
                            (fts_or, limit),
                        ).fetchall()
                        results = [dict(r) for r in rows]
                if not results:
                    results = _like_body_unit_discovery(conn, query, limit)
                # #159 §6 / #168 T7 P0-3: body_units_fts is RETRIEVAL
                # materialization — gate on the retrieval lineage (no vector
                # requirement for this arm).
                from paperforge.reader_gate import filter_readable

                results = filter_readable(vault, results, require_vector=False)
                coverage = _get_body_coverage(conn)
                if not results:
                    return PFResult(
                        ok=True,
                        command="content-discovery",
                        version=PF_VERSION,
                        data={
                            "intent": "content-discovery",
                            "query": query,
                            "results": [],
                            "count": 0,
                            "coverage": coverage,
                            "route_explanation": {
                                "primary_arm": "body_units_fts",
                                "matched": False,
                            },
                            # T9 (#170): no command strings in recommendation data.
                            "next_action": {
                                "reason_code": "gateway.metadata_search_suggested",
                                "reason": (
                                    f"正文检索无匹配。正文索引覆盖 "
                                    f"{coverage['body_papers']}/{coverage['ocr_papers']} 篇 OCR 完成论文。"
                                    f"尝试元数据全文搜索。"
                                ),
                            },
                        },
                    )
                return PFResult(
                    ok=True,
                    command="content-discovery",
                    version=PF_VERSION,
                    data={
                        "intent": "content-discovery",
                        "query": query,
                        "results": results,
                        "count": len(results),
                        "coverage": coverage,
                        "route_explanation": {
                            "primary_arm": "body_units_fts",
                            "fallback_arms": ["vector_retrieve"],
                            "compatibility_mode": False,
                            "matched": True,
                        },
                    },
                )
    except Exception as exc:
        if "no such table" in str(exc).lower():
            fallback_to_compat = True
        else:
            return PFResult(
                ok=False,
                command="content-discovery",
                version=PF_VERSION,
                data={
                    "intent": "content-discovery",
                    "query": query,
                    "results": [],
                    "error": str(exc),
                    "route_explanation": {
                        "primary_arm": "body_units_fts",
                        "error": f"fts_query_failed: {exc}",
                    },
                },
            )
    if fallback_to_compat:
        return _run_compat_content_discovery(vault, query, limit=limit)


def _run_compat_content_discovery(
    vault: Path,
    query: str,
    *,
    limit: int = 5,
    explanation_note: str = "",
) -> PFResult:
    """Fallback content discovery using ``paper_fts`` (metadata-only).

    When the vector arm is available, a secondary vector chunk result is
    included in the response alongside ``paper_fts`` as the primary arm.
    """
    from paperforge.memory.fts import search_papers

    db_path = get_memory_db_path(vault)
    if not db_path.exists():
        return PFResult(
            ok=False,
            command="content-discovery",
            version=PF_VERSION,
            data={
                "intent": "content-discovery",
                "query": query,
                "results": [],
                "route_explanation": {
                    "primary_arm": "paper_fts",
                    "error": "database_not_found",
                },
            },
        )
    try:
        with open_live_reader(vault, db_path) as conn:
            results = search_papers(conn, query, limit=limit)

            # Secondary arm: vector retrieve if available
            secondary_arm: str | None = None
            vector_results = None
    except Exception as exc:
        return PFResult(
            ok=False,
            command="content-discovery",
            version=PF_VERSION,
            data={
                "intent": "content-discovery",
                "query": query,
                "results": [],
                "route_explanation": {
                    "primary_arm": "paper_fts",
                    "error": str(exc),
                },
            },
        )
    else:
        try:
            from paperforge.embedding import get_embed_status, merge_retrieve, retrieve_chunks

            status = get_embed_status(vault)
            if status.get("healthy") and not status.get("identity_changed"):
                chunks: list[dict] = []
                if status.get("valid_total_chunks", 0) > 0:
                    chunks = merge_retrieve(vault, query, limit=limit)
                elif status.get("chunk_count", 0) > 0:
                    chunks = retrieve_chunks(vault, query, limit=limit)
                if chunks:
                    secondary_arm = "vector_retrieve"
                    vector_results = chunks
        except Exception:
            logger.warning("vector secondary arm unavailable in compat mode", exc_info=True)

        route_explanation: dict[str, Any] = {
            "primary_arm": "paper_fts",
            "compatibility_mode": True,
            "note": (
                explanation_note
                or "body_units_fts unavailable, using metadata FTS"
            ),
        }
        if secondary_arm:
            route_explanation["secondary_arm"] = secondary_arm

        return PFResult(
            ok=True,
            command="content-discovery",
            version=PF_VERSION,
            data={
                "intent": "content-discovery",
                "query": query,
                "results": results,
                "count": len(results),
                "vector_results": vector_results,
                "route_explanation": route_explanation,
            },
        )


# ---------------------------------------------------------------------------
# Intent: paper-navigation
# ---------------------------------------------------------------------------


def _run_paper_navigation(vault: Path, query: str) -> PFResult:
    """Read structure-tree.json (or fall back to role-index) for navigation."""
    paper_root = _resolve_paper_root(vault, query)
    if paper_root is None:
        return PFResult(
            ok=False,
            command="paper-navigation",
            version=PF_VERSION,
            data={
                "intent": "paper-navigation",
                "query": query,
                "mode": "not_found",
                "route_explanation": {
                    "primary_arm": "structure_tree",
                    "note": "paper not found",
                },
            },
        )

    tree_path = paper_root / "index" / "structure-tree.json"
    if tree_path.exists():
        tree = read_json(tree_path)
        return PFResult(
            ok=True,
            command="paper-navigation",
            version=PF_VERSION,
            data={
                "intent": "paper-navigation",
                "query": query,
                "mode": "structure_tree",
                "paper_id": tree.get("paper_id", ""),
                "nodes": tree.get("nodes", []),
                "route_explanation": {
                    "primary_arm": "structure_tree",
                    "fallback": False,
                },
            },
        )

    # Fallback: role-index summary
    role_index_path = paper_root / "index" / "role-index.json"
    if role_index_path.exists():
        from paperforge.retrieval.structure_tree import summarize_role_index

        role_index = read_json(role_index_path)
        summary = summarize_role_index(role_index)
        return PFResult(
            ok=True,
            command="paper-navigation",
            version=PF_VERSION,
            data={
                "intent": "paper-navigation",
                "query": query,
                "mode": "role_index_summary",
                "paper_id": query,
                "summary": summary,
                "route_explanation": {
                    "primary_arm": "structure_tree",
                    "fallback_arm": "role_index",
                    "note": "structure-tree.json not found, using role-index",
                },
            },
        )

    return PFResult(
        ok=False,
        command="paper-navigation",
        version=PF_VERSION,
        data={
            "intent": "paper-navigation",
            "query": query,
            "mode": "no_index",
            "route_explanation": {
                "primary_arm": "structure_tree",
                "note": "no index found for paper",
            },
        },
    )


# ---------------------------------------------------------------------------
# Intent: scoped-fetch
# ---------------------------------------------------------------------------


def _run_scoped_fetch(vault: Path, query: str) -> PFResult:
    """Fetch body units scoped by paper, optionally filtered by section or node.

    The *query* is treated as a paper identifier (author, title, DOI, etc.).
    An optional ``:section_path`` or ``#node_id`` suffix narrows the results.
    """
    from paperforge.memory.query import lookup_paper

    # Parse optional section / node filter from query suffix
    base_query: str = query
    section_filter: str | None = None
    node_filter: str | None = None
    if ":" in query and not query.startswith(":"):
        parts = query.split(":", 1)
        base_query = parts[0]
        section_filter = parts[1].strip()
    elif "#" in query:
        parts = query.split("#", 1)
        base_query = parts[0]
        node_filter = parts[1].strip()

    db_path = get_memory_db_path(vault)
    if not db_path.exists():
        return PFResult(
            ok=False,
            command="scoped-fetch",
            version=PF_VERSION,
            data={
                "intent": "scoped-fetch",
                "query": query,
                "body_units": [],
                "route_explanation": {
                    "primary_arm": "body_units",
                    "error": "database_not_found",
                },
            },
        )

    try:
        with open_live_reader(vault, db_path) as conn:
            entries = lookup_paper(conn, base_query)
            if not entries:
                return PFResult(
                    ok=False,
                    command="scoped-fetch",
                    version=PF_VERSION,
                    data={
                        "intent": "scoped-fetch",
                        "query": query,
                        "body_units": [],
                        "route_explanation": {
                            "primary_arm": "body_units",
                            "note": "paper not found",
                        },
                    },
                )

            paper_id = entries[0].get("zotero_key", "")

            if section_filter:
                rows = conn.execute(
                    """SELECT unit_id, paper_id, section_path, unit_text,
                              page_span_json, block_span_json
                       FROM body_units
                       WHERE paper_id = ? AND section_path LIKE ?
                       ORDER BY unit_id""",
                    (paper_id, f"%{section_filter}%"),
                ).fetchall()
            elif node_filter:
                rows = conn.execute(
                    """SELECT unit_id, paper_id, section_path, unit_text,
                              page_span_json, block_span_json
                       FROM body_units
                       WHERE paper_id = ? AND unit_id LIKE ?
                       ORDER BY unit_id""",
                    (paper_id, f"%{node_filter}%"),
                ).fetchall()
            else:
                rows = conn.execute(
                    """SELECT unit_id, paper_id, section_path, unit_text,
                              page_span_json, block_span_json
                       FROM body_units
                       WHERE paper_id = ?
                       ORDER BY unit_id""",
                    (paper_id,),
                ).fetchall()

            units = [dict(r) for r in rows]

            # Attach manifest if available
            manifest_row = conn.execute(
                "SELECT value FROM meta WHERE key = ?",
                (f"manifest:{paper_id}",),
            ).fetchone()
            manifest_data: dict | None = (
                json.loads(manifest_row["value"]) if manifest_row else None
            )

            return PFResult(
                ok=True,
                command="scoped-fetch",
                version=PF_VERSION,
                data={
                    "intent": "scoped-fetch",
                    "query": query,
                    "paper_id": paper_id,
                    "body_units": units,
                    "count": len(units),
                    "manifest": manifest_data,
                    "route_explanation": {
                        "primary_arm": "body_units",
                        "section_filter": bool(section_filter),
                        "node_filter": bool(node_filter),
                    },
                },
            )
    except Exception as exc:
        logger.exception("scoped-fetch failed")
        return PFResult(
            ok=False,
            command="scoped-fetch",
            version=PF_VERSION,
            data={
                "intent": "scoped-fetch",
                "query": query,
                "body_units": [],
                "route_explanation": {
                    "primary_arm": "body_units",
                    "error": str(exc),
                },
            },
        )
