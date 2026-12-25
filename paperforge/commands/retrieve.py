from __future__ import annotations

import argparse
import inspect
import sys

from paperforge import __version__ as PF_VERSION
from pathlib import Path
from paperforge.core.errors import ErrorCode
from paperforge.core.result import PFError, PFResult


def _invoke_search_fn(
    fn,
    *pos,
    domain: str | None = None,
    offset: int = 0,
    evidence_type: str | None = None,
    **kwargs,
):
    """Call *fn* while forwarding optional args only when *fn* accepts them."""
    ev_type = (evidence_type or "").strip().lower()
    if ev_type == "all":
        ev_type = ""
    try:
        params = inspect.signature(fn).parameters
        accepts_kw = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values())
        if domain and (accepts_kw or "domain" in params):
            kwargs["domain"] = domain
        if offset and (accepts_kw or "offset" in params):
            kwargs["offset"] = offset
        if ev_type and (accepts_kw or "evidence_type" in params):
            kwargs["evidence_type"] = ev_type
    except (TypeError, ValueError):
        if domain:
            kwargs["domain"] = domain
        if offset:
            kwargs["offset"] = offset
        if ev_type:
            kwargs["evidence_type"] = ev_type
    return fn(*pos, **kwargs)

# Lazy-loaded by run(); declared here so callers/tests can patch either this
# module attribute or paperforge.embedding.search.* directly.
hybrid_search = None
merge_retrieve = None


def _looks_generic_chunk(text: str) -> bool:
    compact = (text or "").strip().lower()
    if not compact:
        return True
    if compact in {
        "[figure]",
        "none.",
        "or",
        "### keywords",
        "### abbreviations",
        "### reference",
        "### conclusion",
        "### references",
    }:
        return True
    if len(compact) <= 12:
        return True
    return False


def _is_low_confidence_semantic_result(chunks: list[dict]) -> bool:
    if not chunks:
        return False
    generic_top = sum(1 for chunk in chunks[:5] if _looks_generic_chunk(chunk.get("text", chunk.get("chunk_text", ""))))
    max_score = max(float(chunk.get("score", 0) or 0) for chunk in chunks[:5])
    return generic_top >= 3 or max_score < 0.62

def _paper_scope_check(vault, paper_key: str, allow_bm25_only: bool = False) -> dict | None:
    """Check paper existence, fulltext availability, and vector status.

    Returns a result dict to short-circuit on failure, or None to proceed.
    """
    from paperforge.memory.db import get_memory_db_path, open_live_reader
    from paperforge.services.index_pipeline import is_paper_ocr_invalidated

    db_path = get_memory_db_path(vault)
    if not db_path.exists():
        return None
    invalidated, ocr_state = is_paper_ocr_invalidated(vault, paper_key)
    with open_live_reader(vault, db_path) as conn:
        if invalidated:
            paper_exists = conn.execute("SELECT 1 FROM papers WHERE zotero_key=?", (paper_key,)).fetchone()
            if not paper_exists:
                return {"error": "paper_not_found", "message": f"Paper not found: {paper_key}"}
            return {"fulltext_unavailable": True, "ocr_asset_state": ocr_state}
        return _check_paper_scope_locked(conn, paper_key, allow_bm25_only)


def _check_paper_scope_locked(conn, paper_key: str, allow_bm25_only: bool) -> dict | None:
    """Paper-scope availability check against an open reader connection."""
    paper_exists = conn.execute("SELECT 1 FROM papers WHERE zotero_key=?", (paper_key,)).fetchone()
    if not paper_exists:
        return {"error": "paper_not_found", "message": f"Paper not found: {paper_key}"}

    bc = conn.execute(
        "SELECT COUNT(*) FROM body_units WHERE paper_id=? AND indexable=1",
        (paper_key,),
    ).fetchone()[0]
    if bc == 0:
        return {"fulltext_unavailable": True}

    valid_body = conn.execute(
        "SELECT COUNT(*) FROM vec_body_meta WHERE paper_id=? AND unit_id<>''",
        (paper_key,),
    ).fetchone()[0]
    valid_object = conn.execute(
        "SELECT COUNT(*) FROM vec_objects_meta WHERE paper_id=? AND unit_id<>''",
        (paper_key,),
    ).fetchone()[0]
    if valid_body + valid_object == 0:
        if allow_bm25_only:
            return None  # BM25-only mode: vectors optional
        old_body = conn.execute(
            "SELECT COUNT(*) FROM vec_body_meta WHERE paper_id=?", (paper_key,),
        ).fetchone()[0]
        old_object = conn.execute(
            "SELECT COUNT(*) FROM vec_objects_meta WHERE paper_id=?", (paper_key,),
        ).fetchone()[0]
        raw_total = old_body + old_object
        vs = "stale" if raw_total > 0 else "not_built"
        return {"vector_state": vs}
    return None


def _route_explanation(chunks: list[dict], base: dict) -> dict:
    """Truthful route diagnostics from hybrid_search's per-hit channel report.

    Falls back to deriving channel presence from hit scores when the
    diagnostics payload is absent (patched merge_retrieve path).
    """
    diag = None
    for c in chunks or []:
        d = c.get("_route_diagnostics") if isinstance(c, dict) else None
        if isinstance(d, dict):
            diag = d
            break
    if diag is not None:
        channels = [
            k for k in ("bm25", "body_vec", "object_vec", "crosslingual_bridge") if diag.get(k)
        ]
        core = [k for k in channels if k != "crosslingual_bridge"]
        return {
            **base,
            "bm25": bool(diag.get("bm25")),
            "body_vec": bool(diag.get("body_vec")),
            "object_vec": bool(diag.get("object_vec")),
            "crosslingual_bridge": bool(diag.get("crosslingual_bridge")),
            "bridge_attempted": bool(diag.get("bridge_attempted")),
            "bridge_hit_count": int(diag.get("bridge_hit_count") or 0),
            "channels_run": channels,
            "hybrid": len(core) >= 2,
            "degraded": bool(diag.get("degraded")),
            "degraded_reason": diag.get("degraded_reason"),
        }
    def _src(c: dict) -> str:
        return str(c.get("source") or c.get("source_kind") or "body").strip().lower()

    bm25 = any(float(c.get("bm25_score") or 0.0) > 0 for c in chunks or [])
    body_vec = any(_src(c) != "object" and float(c.get("vec_score") or 0.0) > 0 for c in chunks or [])
    object_vec = any(_src(c) == "object" and float(c.get("vec_score") or 0.0) > 0 for c in chunks or [])
    channels = [
        k for k, v in (("bm25", bm25), ("body_vec", body_vec), ("object_vec", object_vec)) if v
    ]
    return {
        **base,
        "bm25": bm25,
        "body_vec": body_vec,
        "object_vec": object_vec,
        "crosslingual_bridge": False,
        "bridge_attempted": False,
        "bridge_hit_count": 0,
        "channels_run": channels,
        "hybrid": len(channels) >= 2,
        "degraded": False,
        "degraded_reason": None,
    }


def _filter_hybrid_readable(vault: Path, raw_chunks: list[dict], limit: int) -> list[dict]:
    """Apply #159 §6 reader gate while permitting BM25-only hits when vectors are absent."""
    from paperforge.reader_gate import filter_readable

    vec_used = [c for c in raw_chunks if float(c.get("vec_score") or 0.0) > 0.0]
    bm25_only = [c for c in raw_chunks if float(c.get("vec_score") or 0.0) <= 0.0]
    vec_allowed = filter_readable(vault, vec_used, require_vector=True)
    allowed_ids = {id(c) for c in vec_allowed}
    for c in vec_used:
        if id(c) not in allowed_ids and float(c.get("bm25_score") or 0.0) > 0.0:
            bm25_only.append({
                **c,
                "vec_score": 0.0,
                "score": round(float(c["bm25_score"]), 4),
            })
    bm25_allowed = filter_readable(vault, bm25_only, require_vector=False)
    return sorted(
        vec_allowed + bm25_allowed,
        key=lambda r: float(r.get("score") or 0.0),
        reverse=True,
    )[:limit]


def run(args: argparse.Namespace) -> int:
    vault = args.vault_path
    query = args.query
    limit = args.limit or 5
    offset = max(0, int(getattr(args, "offset", 0) or 0))
    deep = getattr(args, "deep", False)
    paper_key = getattr(args, "paper", None)
    domain = getattr(args, "domain", None) or None
    evidence_type = (getattr(args, "evidence_type", None) or "all").strip().lower()
    if evidence_type not in ("all", "body", "object"):
        evidence_type = "all"

    # Paper-scoped availability check (applies to both deep and standard paths)
    if paper_key:
        try:
            scope = _paper_scope_check(vault, paper_key, allow_bm25_only=deep)
        except Exception as e:
            result = PFResult(
                ok=False,
                command="retrieve",
                version=PF_VERSION,
                error=PFError(code=ErrorCode.INTERNAL_ERROR, message=str(e)),
                data={"scoped_paper": paper_key},
            )
            _output(args, result, query)
            return 1
        if scope is not None:
            if "error" in scope:
                result = PFResult(ok=False, command="retrieve", version=PF_VERSION,
                    error=PFError(code=ErrorCode.PATH_NOT_FOUND if scope["error"] == "paper_not_found" else ErrorCode.INTERNAL_ERROR,
                        message=scope["message"]),
                    data={"scoped_paper": paper_key})
                _output(args, result, query)
                return 1
            if scope.get("fulltext_unavailable"):
                result = PFResult(ok=True, command="retrieve", version=PF_VERSION,
                    data={"query": query, "matches": [], "count": 0, "fulltext_unavailable": True, "scoped_paper": paper_key})
                _output(args, result, query)
                return 0
            if "vector_state" in scope:
                vs = scope["vector_state"]
                result = PFResult(ok=False, command="retrieve", version=PF_VERSION,
                    error=PFError(code=ErrorCode.PRECONDITION_FAILED,
                        message=f"Vectors for {paper_key} are {vs}. {'Rebuild required.' if vs == 'stale' else 'Build vectors first.'}"),
                    data={
                        "vector_state": vs,
                        "scoped_paper": paper_key,
                        "next_action_id": "embed.build",
                    })
                _output(args, result, query)
                return 1

    from paperforge.embedding import get_embed_status
    from paperforge.embedding import search as _embedding_search
    # ── @ Deep Search mode: query rewrite + hybrid retrieval ──────
    if deep:
        try:
            hybrid_fn = hybrid_search if callable(hybrid_search) else _embedding_search.hybrid_search
            raw_chunks = _invoke_search_fn(
                hybrid_fn,
                vault,
                query,
                limit=limit,
                paper_id=paper_key,
                domain=domain,
                offset=offset,
                evidence_type=evidence_type,
            )
            raw_chunks = _filter_hybrid_readable(vault, raw_chunks, limit)
        except Exception as e:
            result = PFResult(
                ok=False,
                command="retrieve",
                version=PF_VERSION,
                error=PFError(code=ErrorCode.INTERNAL_ERROR, message=str(e)),
            )
            print(result.to_json() if args.json else result.error.message, file=sys.stderr if not args.json else sys.stdout)
            return 1

        from paperforge.retrieval.engine import detect_query_intent

        matches = _normalize_matches(raw_chunks, source_prefix="deep")
        detected_intent = (
            raw_chunks[0].get("query_intent") if raw_chunks else None
        ) or detect_query_intent(query)
        data = {
            "query": query,
            "matches": matches,
            "count": len(matches),
            "deep": True,
            "route_explanation": _route_explanation(
                raw_chunks,
                {
                    "primary_arm": "deep_search",
                    "engine": "ds1a_r6",
                    "query_intent": detected_intent,
                    "query_rewrite": True,
                },
            ),
        }
        if paper_key:
            data["scoped_paper"] = paper_key
        if domain:
            data["domain"] = domain
        if evidence_type != "all":
            data["evidence_type"] = evidence_type
        result = _build_result(query, data, matches, vault)
        _output(args, result, query)
        return 0

    # ── Standard retrieve (unified onto DS-1A R6 unless legacy merge_retrieve is patched) ──
    status = get_embed_status(vault)
    valid_total = status.get("valid_total_chunks", 0)
    healthy = bool(status.get("healthy", True)) and not bool(status.get("corrupted", False))
    if not healthy or valid_total == 0:
        state = status.get("vector_state", "not_built")
        if not healthy and state == "ready":
            state = "corrupted" if status.get("corrupted") else "unhealthy"
        elif healthy and valid_total == 0 and state in ("ready", "not_built"):
            state = "empty"
        if state == "empty":
            msg = "Vector index is empty (0 chunks indexed — run OCR on PDFs first, then run `paperforge embed build`)."
            next_act = "ocr.run" if int(status.get("total_body_units", 0) or 0) == 0 else "embed.build"
        elif state == "not_built":
            msg = "Vector index is not_built. Rebuild vectors before retrieving."
            next_act = "embed.build"
        else:
            msg = f"Vector index is {state}. Rebuild required."
            next_act = "embed.build"
        result = PFResult(
            ok=False,
            command="retrieve",
            version=PF_VERSION,
            error=PFError(
                code=ErrorCode.PRECONDITION_FAILED,
                message=msg,
            ),
            data={
                # T9 (#170): registered action id, never a command string.
                "next_action_id": next_act,
                "vector_state": state,
            },
        )
        if args.json:
            print(result.to_json())
        else:
            print(f"Error: {result.error.message}", file=sys.stderr)
        return 1

    merge_is_patched = (
        callable(merge_retrieve)
        or getattr(_embedding_search.merge_retrieve, "__qualname__", "") != "merge_retrieve"
        or getattr(_embedding_search.merge_retrieve, "__module__", "") != "paperforge.embedding.search"
    )
    try:
        if merge_is_patched:
            merge_fn = merge_retrieve if callable(merge_retrieve) else _embedding_search.merge_retrieve
            chunks = _invoke_search_fn(
                merge_fn, vault, query, limit=limit, expand=args.expand, paper_id=paper_key, domain=domain
            )
            from paperforge.reader_gate import filter_readable

            chunks = filter_readable(vault, chunks, require_vector=True)
            route_explanation: dict = _route_explanation(
                chunks, {"primary_arm": "vector_retrieve", "compatibility_mode": True}
            )
        else:
            hybrid_fn = hybrid_search if callable(hybrid_search) else _embedding_search.hybrid_search
            chunks = _invoke_search_fn(
                hybrid_fn,
                vault,
                query,
                limit=limit,
                paper_id=paper_key,
                domain=domain,
                offset=offset,
                evidence_type=evidence_type,
            )
            chunks = _filter_hybrid_readable(vault, chunks, limit)
            from paperforge.retrieval.engine import detect_query_intent

            detected_intent = (
                chunks[0].get("query_intent") if chunks else None
            ) or detect_query_intent(query)
            route_explanation = _route_explanation(
                chunks,
                {
                    "primary_arm": "vector_retrieve",
                    "engine": "ds1a_r6",
                    "query_intent": detected_intent,
                    "compatibility_mode": False,
                },
            )
    except Exception as e:
        result = PFResult(
            ok=False,
            command="retrieve",
            version=PF_VERSION,
            error=PFError(code=ErrorCode.INTERNAL_ERROR, message=str(e)),
        )
        if args.json:
            print(result.to_json())
        else:
            print(f"Error: {result.error.message}", file=sys.stderr)
        return 1

    matches = _normalize_matches(chunks)
    data = {
        "query": query,
        "matches": matches,
        "count": len(matches),
        "route_explanation": route_explanation,
    }
    if paper_key:
        data["scoped_paper"] = paper_key
    if domain:
        data["domain"] = domain
    result = _build_result(query, data, matches, vault)
    _output(args, result, query)
    return 0
def _normalize_matches(chunks: list[dict], source_prefix: str = "") -> list[dict]:
    """Normalize retrieval chunks to unified PFResult match format."""
    matches: list[dict] = []
    for c in chunks:
        zkey = c.get("paper_id", c.get("zotero_key", ""))
        base_source = source_prefix or c.get("source", "vector")
        match = {
            "paper_id": zkey,
            "zotero_key": zkey,
            "unit_id": c.get("unit_id", ""),
            "source_kind": c.get("source_kind", c.get("source", "vector")),
            "retrieval_mode": base_source if source_prefix else "standard",
            "title": c.get("title", ""),
            "first_author": c.get("first_author", ""),
            "year": c.get("year", ""),
            "journal": c.get("journal", ""),
            "domain": c.get("domain", ""),
            "abstract": "",
            "score": c.get("score", 0),
            "text": c.get("chunk_text", c.get("text", "")),
            "heading": c.get("section_path", c.get("heading", "")),
            "node_id": c.get("node_id", ""),
            "structure_path": c.get("structure_path", []),
            "structure_version": c.get("structure_version", ""),
            "structure_resolved": c.get("structure_resolved", False),
            "section_title": c.get("section_title", ""),
            "section_level": c.get("section_level", 0),
            "part_ordinal": c.get("part_ordinal", 0),
        }
        if c.get("object_kind"):
            match["object_kind"] = c["object_kind"]
        if c.get("object_label"):
            match["object_label"] = c["object_label"]
        if c.get("caption_text"):
            match["caption_text"] = c["caption_text"]
        if "page_span" in c:
            match["page_span"] = c["page_span"]
        for opt_key in ("evidence_type", "source_block_ids", "pdf_anchor", "retrieval_scores", "status", "query_intent", "bridge_rank", "bridge_score", "channels"):
            if opt_key in c:
                match[opt_key] = c[opt_key]
        matches.append(match)
    return matches


def _runtime_capabilities() -> dict:
    """Describe the runtime that actually served this response.

    Clients (the Obsidian plugin) need to tell "the library has no matching
    evidence" apart from "this runtime predates cross-lingual retrieval".
    The capability marker is emitted only by runtimes that implement the
    bridge; an older runtime simply omits the block, which clients treat as
    unsupported rather than a normal empty result.
    """
    return {
        "package_version": PF_VERSION,
        "capabilities": {
            "crosslingual_retrieval": True,
        },
    }


def _build_result(query: str, data: dict, matches: list[dict], vault: Path) -> PFResult:
    """Build PFResult with warnings and next actions."""
    data.setdefault("runtime", _runtime_capabilities())
    warnings: list[str] = []
    next_actions: list[dict] = []
    is_scoped = bool(data.get("scoped_paper"))
    if not matches:
        if not is_scoped:
            warnings.append("Retrieval returned no results for the query.")
            # T9 (#170): diagnostic, not a command-string action wire.
            data["diagnostics"] = data.get("diagnostics", []) + ["retrieval.no_results_query_plan_available"]
    else:
        if _is_low_confidence_semantic_result(matches):
            warnings.append("Low-confidence hits — verify with fulltext grep before treating as evidence.")
    return PFResult(
        ok=True, command="retrieve", version=PF_VERSION, data=data, warnings=warnings, next_actions=next_actions
    )

def _output(args: argparse.Namespace, result: PFResult, query: str) -> None:
    """Print result in JSON or human-readable format."""
    if args.json:
        print(result.to_json())
    else:
        if result.ok:
            matches = result.data.get("matches", [])
            scoped = result.data.get("scoped_paper", "")
            prefix = f" [{scoped}]" if scoped else ""
            print(f"{len(matches)} matches{prefix} for: {query}")
            for m in matches:
                path = "/".join(m.get("structure_path", [])) or m.get("heading", "")
                print(f"  [{m.get('source_kind', '?')}] {m.get('zotero_key', '')}: {path} — {m.get('text', '')[:60]}...")
        else:
            print(f"Error: {result.error.message}", file=sys.stderr)
