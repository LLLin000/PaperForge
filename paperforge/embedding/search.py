from __future__ import annotations

import json
import logging
import re
import sqlite3
from pathlib import Path

from paperforge.embedding.builder import (
    METADATA_ABSTRACT_SOURCE_KIND,
    is_metadata_abstract_unit_id,
)
from paperforge.embedding.providers import resolve_embedding_provider
from paperforge.embedding.providers.openai_compatible import OpenAICompatibleProvider
from paperforge.embedding.vectors import (
    detect_vec_distance_metric,
    pack_float32_vector,
    vec_distance_to_cosine,
)
from paperforge.memory.db import (
    ensure_vec_extension,
    get_connection,  # noqa: F401 - kept for backward-compat test monkeypatching
    get_memory_db_path,
    open_live_reader,
)
from paperforge.retrieval import PaperOcrGroundingCache, resolve_hit_grounding
from paperforge.retrieval.engine import (
    Reranker,
    RetrievalPolicy,
    build_candidate_pool,
    rank_candidate_pool,
)
from paperforge.retrieval.evidence import build_evidence_contract

logger = logging.getLogger(__name__)

RETRIEVAL_COLLECTIONS = ["paperforge_fulltext", "paperforge_body", "paperforge_objects"]

_VEC_SOURCE_MAP = {
    "vec_body": "body",
    "vec_objects": "object",
}

# ── Object label normalization ───────────────────────────────────────────

_OBJECT_LABEL_RE = re.compile(
    r"\b(?:(?:Extended\s+Data|Supplementary)\s+)?"
    r"(?:Figure|Fig\.?|Table)\s+"
    r"(?:S?\d+[A-Za-z]?|[IVXLCDM]+)\b",
    re.IGNORECASE,
)

def normalize_object_label(stored_label: str, caption: str) -> str:
    """Normalize internal figure/table labels to display labels from caption."""
    if not stored_label.startswith(("figure:p", "table:p")):
        return stored_label
    if not caption:
        return stored_label
    match = _OBJECT_LABEL_RE.search(caption)
    return match.group(0) if match else stored_label

_VEC_META_MAP = {
    "vec_body": "vec_body_meta",
    "vec_objects": "vec_objects_meta",
}


def retrieve_chunks(vault: Path, query: str, limit: int = 5, expand: bool = True) -> list[dict]:
    """Search chunks via vec0 k-NN on vec_fulltext. Returns list with metadata and similarity scores."""
    provider = resolve_embedding_provider(vault, default_cls=OpenAICompatibleProvider)
    query_embedding = provider.encode_single(query)
    n = limit * 3 if expand else limit
    db_path = get_memory_db_path(vault)
    with open_live_reader(vault, db_path) as conn:
        ensure_vec_extension(conn)
        q_emb_blob = pack_float32_vector(query_embedding)
        metric = detect_vec_distance_metric(conn, "vec_fulltext")
        rows = conn.execute(
            """SELECT m.paper_id, m.chunk_index, m.text, v.distance
               FROM vec_fulltext v
               JOIN vec_fulltext_meta m ON v.rowid = m.rowid
               WHERE v.embedding MATCH ? AND v.k = ?""",
            (q_emb_blob, n),
        ).fetchall()

    results = []
    for row in rows:
        results.append(
            {
                "paper_id": row[0],
                "section": "Text",
                "page_number": 1,
                "chunk_index": row[1],
                "chunk_text": row[2],
                "score": round(vec_distance_to_cosine(row[3], metric), 4),
            }
        )
    results.sort(key=lambda r: r["score"], reverse=True)
    return results[:limit]


def _parse_json_list(raw: object) -> list:
    if isinstance(raw, list):
        return raw
    if isinstance(raw, str) and raw.strip():
        try:
            parsed = json.loads(raw)
            return parsed if isinstance(parsed, list) else []
        except (TypeError, ValueError):
            return []
    return []


def enrich_retrieval_hit(conn, *, paper_id: str, source_kind: str, unit_id: str) -> dict:
    """Return structural coordinates for any retrieval hit.

    Used by both merge_retrieve() and hybrid_search().
    """
    enrichment: dict = {"structure_resolved": False}
    if is_metadata_abstract_unit_id(unit_id):
        enrichment["node_id"] = ""
        enrichment["structure_path"] = ["Title & Abstract"]
        enrichment["section_title"] = "Title & Abstract"
        enrichment["section_level"] = 0
        enrichment["part_ordinal"] = 0
        enrichment["unit_kind"] = METADATA_ABSTRACT_SOURCE_KIND
        enrichment["source_kind"] = METADATA_ABSTRACT_SOURCE_KIND
        enrichment["structure_resolved"] = True
        enrichment["page_span"] = []
        enrichment["source_block_ids"] = []
        enrichment["quality_hints"] = []
        enrichment["structure_version"] = ""
        return enrichment
    if source_kind == "body":
        row = conn.execute(
            "SELECT node_id, section_path_json, section_title, section_level, part_ordinal, unit_kind, "
            "       page_span_json, block_span_json, quality_hints_json "
            "FROM body_units WHERE unit_id=? AND paper_id=?",
            (unit_id, paper_id),
        ).fetchone()
        if row:
            node_id = row["node_id"] or ""
            enrichment["node_id"] = node_id
            enrichment["structure_path"] = json.loads(row["section_path_json"]) if row["section_path_json"] else []
            enrichment["section_title"] = row["section_title"]
            enrichment["section_level"] = row["section_level"]
            enrichment["part_ordinal"] = row["part_ordinal"]
            enrichment["unit_kind"] = row["unit_kind"]
            enrichment["structure_resolved"] = bool(node_id)
            ps = _parse_json_list(row["page_span_json"])
            enrichment["page_span"] = ps if ps != [0, 0] else []
            enrichment["source_block_ids"] = [str(x) for x in _parse_json_list(row["block_span_json"])]
            enrichment["quality_hints"] = [str(x) for x in _parse_json_list(row["quality_hints_json"])]
        else:
            enrichment["node_id"] = ""
            enrichment["structure_path"] = []
    elif source_kind == "object":
        row = conn.execute(
            "SELECT node_id, section_path_json, object_kind, "
            "       object_label, caption_text, page_span_json, "
            "       block_span_json, quality_hints_json "
            "FROM object_units WHERE unit_id=? AND paper_id=?",
            (unit_id, paper_id),
        ).fetchone()
        if row:
            node_id = row["node_id"] or ""
            enrichment["node_id"] = node_id
            enrichment["structure_path"] = json.loads(row["section_path_json"]) if row["section_path_json"] else []
            enrichment["object_kind"] = row["object_kind"]

            # Normalize object_label: internal keys like "figure:p6:17" -> extract from caption
            enrichment["object_label"] = normalize_object_label(
                row["object_label"] or "",
                row["caption_text"] or "",
            )
            enrichment["caption_text"] = row["caption_text"] or ""

            # page_span: suppress [0, 0] (unresolved)
            try:
                ps = json.loads(row["page_span_json"]) if row["page_span_json"] else []
                enrichment["page_span"] = ps if ps != [0, 0] else []
            except (json.JSONDecodeError, TypeError):
                enrichment["page_span"] = []
            enrichment["source_block_ids"] = [str(x) for x in _parse_json_list(row["block_span_json"])]
            enrichment["quality_hints"] = [str(x) for x in _parse_json_list(row["quality_hints_json"])]
            enrichment["structure_resolved"] = bool(node_id)
        else:
            enrichment["node_id"] = ""
            enrichment["structure_path"] = []
    else:
        enrichment["node_id"] = ""
        enrichment["structure_path"] = []

    # Read structure_version from DB manifest
    row = conn.execute("SELECT value FROM meta WHERE key = ?", (f"manifest:{paper_id}",)).fetchone()
    if row:
        try:
            manifest = json.loads(row[0])
            enrichment["structure_version"] = str(manifest.get("ocr_result_hash", ""))
        except (TypeError, ValueError, KeyError):
            enrichment["structure_version"] = ""
    else:
        enrichment["structure_version"] = ""

    return enrichment


def _build_vec_meta_select(conn: sqlite3.Connection, vec_table: str, meta_table: str) -> str:
    """Build SELECT ... FROM vec_table JOIN meta_table that falls back to body_units/object_units when meta.text is deduplicated."""
    if vec_table == "vec_body":
        has_units = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='body_units'"
        ).fetchone() is not None
        if has_units:
            return (
                f"SELECT m.paper_id, m.unit_id, "
                f"COALESCE(NULLIF(m.text, ''), bu.unit_text, '') AS resolved_text, "
                f"v.distance "
                f"FROM {vec_table} v "
                f"JOIN {meta_table} m ON v.rowid = m.rowid "
                f"LEFT JOIN body_units bu ON bu.unit_id = m.unit_id AND bu.paper_id = m.paper_id"
            )
    elif vec_table == "vec_objects":
        has_units = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='object_units'"
        ).fetchone() is not None
        if has_units:
            return (
                f"SELECT m.paper_id, m.unit_id, "
                f"COALESCE(NULLIF(m.text, ''), NULLIF(ou.caption_text, ''), ou.nearby_body_text, '') AS resolved_text, "
                f"v.distance "
                f"FROM {vec_table} v "
                f"JOIN {meta_table} m ON v.rowid = m.rowid "
                f"LEFT JOIN object_units ou ON ou.unit_id = m.unit_id AND ou.paper_id = m.paper_id"
            )
    return (
        f"SELECT m.paper_id, m.unit_id, COALESCE(m.text, '') AS resolved_text, v.distance "
        f"FROM {vec_table} v "
        f"JOIN {meta_table} m ON v.rowid = m.rowid"
    )


def merge_retrieve(
    vault: Path,
    query: str,
    limit: int = 5,
    expand: bool = True,
    paper_id: str | None = None,
    domain: str | None = None,
) -> list[dict]:
    """Query vec0 tables, enrich with structural coordinates, dedup by unit_id.
    #159 §6: results pass the reader gate (vector lineage current only)."""
    provider = resolve_embedding_provider(vault, default_cls=OpenAICompatibleProvider)
    q_emb = provider.encode_single(query)
    n = limit * 2 if expand else limit
    if domain and not paper_id:
        n = max(n, limit * 5)

    db_path = get_memory_db_path(vault)
    with open_live_reader(vault, db_path) as conn:
        ensure_vec_extension(conn)
        q_emb_blob = pack_float32_vector(q_emb)

        all_results: list[dict] = []
        for vec_table, source in _VEC_SOURCE_MAP.items():
            meta_table = _VEC_META_MAP[vec_table]
            metric = detect_vec_distance_metric(conn, vec_table)
            try:
                base_sql = (
                    _build_vec_meta_select(conn, vec_table, meta_table)
                    + " WHERE v.embedding MATCH ? AND v.k = ? AND m.unit_id <> ''"
                )
                params: list = [q_emb_blob, n]
                if paper_id:
                    base_sql += f""" AND v.rowid IN (
                        SELECT rowid FROM {meta_table}
                        WHERE paper_id = ? AND unit_id <> ''
                    )"""
                    params.append(paper_id)
                if domain:
                    base_sql += f""" AND v.rowid IN (
                        SELECT m2.rowid FROM {meta_table} m2
                        JOIN papers p2 ON m2.paper_id = p2.zotero_key
                        WHERE LOWER(p2.domain) = LOWER(?) AND m2.unit_id <> ''
                    )"""
                    params.append(domain)
                base_sql += " ORDER BY v.distance"
                rows = conn.execute(base_sql, params).fetchall()
            except Exception as exc:
                logger.warning("merge_retrieve: %s query failed: %s", vec_table, exc)
                continue

            for row in rows:
                all_results.append(
                    {
                        "paper_id": row[0],
                        "unit_id": row[1],
                        "section_path": "",
                        "chunk_text": row[2],
                        "score": round(vec_distance_to_cosine(row[3], metric), 4),
                        "source": source,
                        "object_kind": "",
                        "object_label": "",
                    }
                )

        all_results.sort(key=lambda r: r["score"], reverse=True)
        seen: set = set()
        per_paper: dict[str, int] = {}
        merged: list[dict] = []
        for r in all_results:
            dedupe_key = (r["source"], r["unit_id"])
            if dedupe_key in seen:
                continue
            seen.add(dedupe_key)
            pid = r["paper_id"]
            if per_paper.get(pid, 0) >= 2:
                continue
            per_paper[pid] = per_paper.get(pid, 0) + 1
            # Enrich with structural coordinates
            enrichment = enrich_retrieval_hit(conn, paper_id=pid, source_kind=r["source"], unit_id=r["unit_id"])
            r.update(enrichment)
            merged.append(r)
            if len(merged) >= limit:
                break
        _hydrate_paper_metadata(conn, merged)
        return merged


def _hydrate_paper_metadata(conn: sqlite3.Connection, hits: list[dict]) -> None:
    """Hydrate paper metadata fields (title, first_author, year, journal, domain) in batch."""
    missing_meta_pids = sorted({
        str(r.get("paper_id") or "")
        for r in hits
        if r.get("paper_id") and not (r.get("title") and r.get("first_author") and r.get("domain"))
    })
    if not missing_meta_pids:
        return
    ph = ",".join("?" for _ in missing_meta_pids)
    prows = conn.execute(
        f"SELECT zotero_key, title, first_author, year, journal, domain FROM papers WHERE zotero_key IN ({ph})",
        missing_meta_pids,
    ).fetchall()
    pmap = {row["zotero_key"]: row for row in prows}
    for r in hits:
        prow = pmap.get(r.get("paper_id", ""))
        if prow is not None:
            for fld in ("title", "first_author", "year", "journal", "domain"):
                if not r.get(fld):
                    r[fld] = prow[fld] or ""


def _hk_bridge_enabled(query: str) -> bool:
    """Cross-lingual bridge gate: CJK query, not disabled via env."""
    import os

    if os.environ.get("PAPERFORGE_NO_CROSSLINGUAL_BRIDGE", "").strip().lower() in {"1", "true", "yes"}:
        return False
    from paperforge.embedding.crosslingual_bridge import has_cjk

    return has_cjk(query)


def hybrid_search(
    vault: Path,
    query: str,
    limit: int = 10,
    paper_id: str | None = None,
    domain: str | None = None,
    *,
    offset: int = 0,
    max_per_paper: int | None = 2,
    reranker: Reranker | None = None,
    evidence_type: str | None = None,
    bridge_encode_fn=None,
    bridge_cache_path: Path | None = None,
) -> list[dict]:
    """Hybrid search: 3-channel recall (BM25 + Body Vec + Object Vec) with DS-1A R6 ranking.

    Vector failures (no API key, stale embeddings) degrade gracefully
    to BM25-only — never crash.
    """
    from paperforge.embedding.query_rewrite import expand_query as do_expand

    db_path = get_memory_db_path(vault)
    if not db_path.exists():
        return []

    query_variants = do_expand(query)
    # P1-3: encode the query BEFORE taking the reader lock — a slow provider
    # call must not hold .read.lock (it stalls other queries and can exceed
    # the publish barrier's 10s timeout).
    is_provider_patched = (
        getattr(resolve_embedding_provider, "__module__", "") != "paperforge.embedding.providers"
        or getattr(OpenAICompatibleProvider, "__module__", "") != "paperforge.embedding.providers.openai_compatible"
    )
    query_embedding = None
    if not is_provider_patched:
        try:
            from paperforge.embedding.providers.fast_query import encode_query_fast

            query_embedding = encode_query_fast(vault, query)
        except Exception:
            query_embedding = None
    if query_embedding is None:
        try:
            query_embedding = resolve_embedding_provider(
                vault, default_cls=OpenAICompatibleProvider
            ).encode_single(query)
        except Exception:
            query_embedding = None
    # Cross-lingual bridge (pre-lock): for CJK queries on the weak potion
    # model, rank paper titles with the stronger cached GTE vectors. Only
    # the fast warm path runs here; a cold cache builds in the background
    # and this query proceeds degraded (bridge_building) instead of freezing.
    bridge_papers: list[tuple[str, float]] = []
    bridge_degraded: str | None = None
    bridge_attempted = False
    bridge_model_weak = False
    if paper_id is None and _hk_bridge_enabled(query):
        from paperforge.embedding.crosslingual_bridge import (
            bridge_candidate_papers,
            fetch_paper_titles,
            get_gte_encoder,
            gte_artifacts_present,
            has_cjk,
            is_potion_active,
        )

        use_bridge = bridge_encode_fn is not None
        if not use_bridge:
            try:
                bridge_model_weak = is_potion_active(vault)
                use_bridge = bridge_model_weak
            except Exception:  # noqa: BLE001
                use_bridge = False
        if use_bridge:
            bridge_attempted = True
            try:
                if bridge_encode_fn is None and not gte_artifacts_present():
                    raise FileNotFoundError("gte_artifacts_missing")
                with open_live_reader(vault, db_path) as _tconn:
                    _titles = fetch_paper_titles(_tconn, domain=domain)
                # Lazy: get_gte_encoder must not run on the cold deferred
                # path — the detached builder loads GTE itself, and a
                # short-lived CLI should not pay the ~190MB model load
                # just to return bridge_building.
                bridge_papers, bridge_degraded = bridge_candidate_papers(
                    _titles,
                    query,
                    bridge_encode_fn,
                    cache_path=bridge_cache_path,
                    build_mode="sync" if bridge_encode_fn is not None else "deferred",
                    vault=None if bridge_encode_fn is not None else vault,
                    encode_factory=None
                    if bridge_encode_fn is not None
                    else (lambda: get_gte_encoder(vault)),
                )
            except FileNotFoundError:
                bridge_degraded = "gte_artifacts_missing"
            except Exception as exc:  # noqa: BLE001
                bridge_degraded = f"bridge_unavailable: {str(exc)[:80]}"

    from paperforge.core.stat_cache import batch_stat_cache

    with batch_stat_cache(), open_live_reader(vault, db_path) as conn:
        try:
            ensure_vec_extension(conn)
        except Exception:
            pass
        safe_offset = max(0, int(offset))
        cand_limit = max((safe_offset + max(0, int(limit))) * 3, 30)
        ev_filter = (evidence_type or "all").strip().lower()
        bm25_results: list[dict] = (
            []
            if ev_filter == "object"
            else _bm25_search(conn, query_variants, cand_limit, paper_id=paper_id, domain=domain)
        )
        vec_error: str | None = None
        try:
            vec_results: list[dict] = _vec_search(
                conn, vault, query, cand_limit, paper_id=paper_id,
                domain=domain, query_embedding=query_embedding,
            )
        except Exception as exc:
            vec_results = []
            vec_error = str(exc)[:120]

        # Scoped potion chunk search inside bridge-selected papers: same
        # embedding space as stored chunks, bounded per paper.
        bridge_hits: list[dict] = []
        if bridge_papers:
            from paperforge.embedding.crosslingual_bridge import BRIDGE_PER_PAPER_HITS

            for _rank, (_pid, _bscore) in enumerate(bridge_papers, start=1):
                try:
                    _scoped = _vec_search(
                        conn, vault, query, BRIDGE_PER_PAPER_HITS,
                        paper_id=_pid, domain=domain,
                        query_embedding=query_embedding,
                    )
                except Exception:  # noqa: BLE001
                    _scoped = []
                for _hit in _scoped or []:
                    _hit = dict(_hit)
                    _hit["bridge_rank"] = _rank
                    _hit["bridge_score"] = round(float(_bscore), 4)
                    bridge_hits.append(_hit)

        obj_lex_results: list[dict] = (
            []
            if ev_filter == "body"
            else _object_lexical_search(conn, query_variants, cand_limit, paper_id=paper_id, domain=domain)
        )

        from paperforge.services.index_pipeline import (
            batch_check_ocr_invalidated,
            is_paper_ocr_invalidated,
        )

        candidate_pids = list(dict.fromkeys(
            str(r.get("paper_id") or "").strip()
            for r in (bm25_results + vec_results + obj_lex_results + bridge_hits)
            if str(r.get("paper_id") or "").strip()
        ))
        is_patched = (
            getattr(is_paper_ocr_invalidated, "__module__", "") != "paperforge.services.index_pipeline"
            or getattr(is_paper_ocr_invalidated, "__qualname__", "") != "is_paper_ocr_invalidated"
        )
        if is_patched:
            inv_cache = {pid: is_paper_ocr_invalidated(vault, pid)[0] for pid in candidate_pids}
        else:
            inv_cache = {
                pid: inv
                for pid, (inv, _state) in batch_check_ocr_invalidated(
                    vault, candidate_pids, conn=conn, fast_batch=True
                ).items()
            }

        def _hit_not_invalidated(hit: dict) -> bool:
            pid = str(hit.get("paper_id") or "")
            if not pid:
                return False
            if is_metadata_abstract_unit_id(hit.get("unit_id")):
                return True
            return not inv_cache.get(pid, True)

        effective_cap = None if paper_id else max_per_paper

        def _build_and_rank() -> list[dict]:
            nonlocal bm25_results, vec_results, obj_lex_results, bridge_hits
            bm25_results = [r for r in bm25_results if _hit_not_invalidated(r)]
            vec_results = [r for r in vec_results if _hit_not_invalidated(r)]
            obj_lex_results = [r for r in obj_lex_results if _hit_not_invalidated(r)]
            bridge_hits = [r for r in bridge_hits if _hit_not_invalidated(r)]

            body_vec_hits = (
                []
                if ev_filter == "object"
                else [r for r in vec_results if _canon_source(r.get("source")) == "body"]
            )
            object_vec_hits = (
                []
                if ev_filter == "body"
                else [r for r in vec_results if _canon_source(r.get("source")) == "object"]
            )
            if obj_lex_results:
                seen_obj = {
                    (str(r.get("paper_id") or ""), str(r.get("unit_id") or ""))
                    for r in object_vec_hits
                }
                for o_hit in obj_lex_results:
                    key = (str(o_hit.get("paper_id") or ""), str(o_hit.get("unit_id") or ""))
                    if key not in seen_obj:
                        seen_obj.add(key)
                        object_vec_hits.append(o_hit)
            if ev_filter == "object":
                _bridge_pool = [h for h in bridge_hits if _canon_source(h.get("source")) == "object"]
            elif ev_filter == "body":
                _bridge_pool = [h for h in bridge_hits if _canon_source(h.get("source")) != "object"]
            else:
                _bridge_pool = bridge_hits
            pool = build_candidate_pool(
                query, bm25_results, body_vec_hits, object_vec_hits,
                bridge_hits=_bridge_pool,
            )
            effective_reranker = reranker
            if effective_reranker is None and not is_provider_patched:
                try:
                    from paperforge.retrieval.onnx_reranker import (
                        resolve_default_local_reranker,
                    )

                    effective_reranker = resolve_default_local_reranker(vault)
                except Exception:  # noqa: BLE001
                    effective_reranker = None
            # Single-paper scoped reading disables per-paper diversity cap
            return rank_candidate_pool(
                pool,
                limit=limit,
                offset=safe_offset,
                policy=RetrievalPolicy(max_per_paper=effective_cap),
                reranker=effective_reranker,
            )

        fused = _build_and_rank()

        # Strict corrupt-JSON verification only on top-K fused papers (zero pre-rank overhead)
        if not is_patched and fused:
            top_pids = list(
                dict.fromkeys(
                    str(r.get("paper_id") or "").strip()
                    for r in fused
                    if r.get("paper_id") and not is_metadata_abstract_unit_id(r.get("unit_id"))
                )
            )
            if top_pids:
                strict_map = batch_check_ocr_invalidated(vault, top_pids, conn=conn, fast_batch=False)
                bad_pids = {pid for pid, (inv, _st) in strict_map.items() if inv}
                if bad_pids:
                    for pid in bad_pids:
                        inv_cache[pid] = True
                    fused = _build_and_rank()

        # Hydrate paper metadata & heading for vector-only hits in batch
        _hydrate_paper_metadata(conn, fused)

        for r in fused:
            if is_metadata_abstract_unit_id(r.get("unit_id")):
                r.setdefault("heading", "Title & Abstract")
                if not r.get("heading"):
                    r["heading"] = "Title & Abstract"
                r["source_kind"] = METADATA_ABSTRACT_SOURCE_KIND

        body_uids = [
            str(r["unit_id"])
            for r in fused
            if r.get("unit_id") and not r.get("heading") and r.get("source", "body") == "body"
        ]
        if body_uids:
            ph = ",".join("?" for _ in body_uids)
            brows = conn.execute(
                f"SELECT unit_id, section_title, section_path FROM body_units WHERE unit_id IN ({ph})",
                body_uids,
            ).fetchall()
            bmap = {row["unit_id"]: (row["section_title"] or row["section_path"] or "") for row in brows}
            for r in fused:
                if not r.get("heading") and r.get("unit_id") in bmap:
                    r["heading"] = bmap[r["unit_id"]]

        obj_uids = [
            str(r["unit_id"])
            for r in fused
            if r.get("unit_id") and not r.get("heading") and r.get("source") == "object"
        ]
        if obj_uids:
            ph = ",".join("?" for _ in obj_uids)
            orows = conn.execute(
                f"SELECT unit_id, object_label FROM object_units WHERE unit_id IN ({ph})",
                obj_uids,
            ).fetchall()
            omap = {row["unit_id"]: (row["object_label"] or "") for row in orows}
            for r in fused:
                if not r.get("heading") and r.get("unit_id") in omap:
                    r["heading"] = omap[r["unit_id"]]

        # Enrich fused results with structural coordinates + DS-1B EvidenceResult contract
        try:
            from paperforge.config import paperforge_paths

            ocr_root: Path | None = paperforge_paths(vault)["ocr"]
        except Exception:
            ocr_root = None
        grounding_cache = PaperOcrGroundingCache()

        for r in fused:
            enrichment = enrich_retrieval_hit(
                conn, paper_id=r.get("paper_id", ""), source_kind=r.get("source", "body"), unit_id=r.get("unit_id", "")
            )
            r.update(enrichment)
            grounding = resolve_hit_grounding(ocr_root, r, query=query, cache=grounding_cache)
            if grounding:
                r.update(grounding)
            if not r.get("title"):
                r["title"] = str(r.get("paper_id") or "")
            contract = build_evidence_contract(r).to_dict()
            r.pop("_resolved_asset_status", None)
            r["evidence_type"] = contract["evidence_type"]
            r["source_block_ids"] = contract["source_block_ids"]
            r["pdf_anchor"] = contract["pdf_anchor"]
            r["retrieval_scores"] = contract["retrieval_scores"]
            r["status"] = contract["status"]
            if contract.get("page_span") and not r.get("page_span"):
                r["page_span"] = contract["page_span"]

        # Truthful channel diagnostics: what actually ran / contributed.
        _body_n = sum(1 for r in vec_results if _canon_source(r.get("source")) == "body")
        _obj_n = sum(1 for r in vec_results if _canon_source(r.get("source")) == "object") + len(obj_lex_results)
        _degraded_reason = bridge_degraded
        if not _degraded_reason and vec_error:
            _degraded_reason = f"vector_unavailable: {vec_error}"
        if not _degraded_reason and query_embedding is None and not vec_results and not bridge_hits:
            _degraded_reason = "vector_query_encoding_failed"
        if not _degraded_reason and bridge_model_weak and has_cjk(query) and not bridge_hits:
            _degraded_reason = "weak_crosslingual_model"
        _diag = {
            "bm25": bool(bm25_results),
            "body_vec": bool(_body_n),
            "object_vec": bool(_obj_n),
            "crosslingual_bridge": bool(bridge_hits),
            "bridge_attempted": bridge_attempted,
            "bridge_paper_count": len(bridge_papers),
            "bridge_hit_count": len(bridge_hits),
            "degraded": bool(_degraded_reason),
            "degraded_reason": _degraded_reason,
        }
        for r in fused:
            r["_route_diagnostics"] = dict(_diag)

        return fused
def _escape_like(term: str) -> str:
    return term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


_FTS_STOPWORDS = frozenset({
    "a", "an", "the", "of", "in", "on", "at", "to", "for", "with", "by",
    "from", "as", "is", "are", "was", "were", "be", "been", "being",
    "and", "or", "not", "that", "this", "these", "those", "which", "what",
    "how", "does", "do", "did", "has", "have", "had", "between", "into",
    "after", "before", "during", "about", "using", "show", "shows",
    "study", "studies", "paper",
})
_RE_FTS_TOKEN = re.compile(r"[A-Za-z0-9]+(?:[-./][A-Za-z0-9]+)*|[\u4e00-\u9fff]+")


def _build_fts5_expressions(qv: str) -> list[str]:
    """Build safe double-quoted FTS5 MATCH expressions (precision AND, then recall OR)."""
    raw_tokens = _RE_FTS_TOKEN.findall(qv or "")
    if not raw_tokens:
        return []
    tokens: list[str] = []
    seen_low: set[str] = set()
    for tok in raw_tokens:
        key = tok.lower() if tok.isascii() else tok
        if key not in seen_low:
            seen_low.add(key)
            tokens.append(tok)

    def _quote(tok: str) -> str:
        return '"' + tok.replace('"', '""') + '"'

    exprs = [" ".join(_quote(t) for t in tokens[:12])]
    if len(tokens) >= 2:
        filtered = [t for t in tokens if t.lower() not in _FTS_STOPWORDS]
        pool = filtered if filtered else tokens
        if len(pool) > 12:
            ranked = sorted(
                enumerate(pool),
                key=lambda item: (0 if any(c.isdigit() for c in item[1]) else 1, -len(item[1]), item[0]),
            )[:12]
            pool = [item[1] for item in sorted(ranked, key=lambda item: item[0])]
        if len(pool) >= 2:
            exprs.append(" OR ".join(_quote(t) for t in pool))
        elif len(pool) == 1:
            exprs.append(_quote(pool[0]))
    return exprs


def _bm25_search(
    conn: sqlite3.Connection,
    query_variants: list[str],
    limit: int,
    paper_id: str | None = None,
    domain: str | None = None,
) -> list[dict]:
    """Run BM25 (FTS5) search across body_units_fts for each query variant.

    Uses INTEGER ``rowid`` joins for speed and handles CJK / mixed EN+CJK queries
    (e.g. ``"MRI 肝细胞癌"``) so CJK terms are never silently dropped by an English
    FTS5 OR match.
    """
    from paperforge.memory.fts import cjk_ngrams, extract_biomedical_tokens, has_cjk

    seen: set[tuple[str, str]] = set()
    results: list[dict] = []

    def _run_fts(expr: str) -> list[sqlite3.Row]:
        params: list = [expr]
        sql = """SELECT
                bu.unit_id,
                bu.paper_id,
                bu.section_path,
                bu.section_title,
                bu.unit_text,
                p.title,
                p.first_author,
                p.year,
                p.journal,
                p.domain,
                bu_fts.rank as bm25_raw
               FROM body_units_fts bu_fts
               JOIN body_units bu ON bu_fts.rowid = bu.rowid
               JOIN papers p ON bu.paper_id = p.zotero_key
               WHERE body_units_fts MATCH ?
                 AND bu.indexable = 1"""
        if paper_id:
            sql += " AND bu.paper_id = ?"
            params.append(paper_id)
        if domain:
            sql += " AND LOWER(p.domain) = LOWER(?)"
            params.append(domain)
        sql += " ORDER BY bu_fts.rank LIMIT ?"
        params.append(limit)
        return conn.execute(sql, params).fetchall()

    def _append_rows(rows: list[sqlite3.Row]) -> int:
        added = 0
        for row in rows:
            key = (row["unit_id"], row["paper_id"])
            if key in seen:
                continue
            seen.add(key)
            added += 1
            bm25_raw = float(row["bm25_raw"])
            # Normalize: invert sign so positive = better, then squash to [0, 1]
            bm25_norm = 1.0 - (1.0 / (1.0 + abs(bm25_raw))) if bm25_raw != 0 else 0.0
            results.append(
                {
                    "unit_id": row["unit_id"],
                    "paper_id": row["paper_id"],
                    "source": "body",
                    "title": row["title"],
                    "first_author": row["first_author"],
                    "year": row["year"],
                    "journal": row["journal"],
                    "domain": row["domain"],
                    "text": row["unit_text"],
                    "heading": row["section_title"],
                    "bm25_score": round(bm25_norm, 4),
                    "vec_score": 0.0,
                }
            )
        return added

    def _run_like_tokens(tokens: list[str], *, score: float, joiner: str = "AND") -> int:
        if not tokens:
            return 0
        like_clauses = []
        params: list = []
        for tok in tokens:
            pat = f"%{_escape_like(tok)}%"
            like_clauses.append(
                "(LOWER(bu.unit_text) LIKE LOWER(?) ESCAPE '\\' "
                "OR LOWER(bu.section_path) LIKE LOWER(?) ESCAPE '\\')"
            )
            params.extend([pat, pat])
        sql = f"""SELECT
                bu.unit_id,
                bu.paper_id,
                bu.section_path,
                bu.section_title,
                bu.unit_text,
                p.title,
                p.first_author,
                p.year,
                p.journal,
                p.domain
               FROM body_units bu
               JOIN papers p ON bu.paper_id = p.zotero_key
               WHERE bu.indexable = 1 AND ({f' {joiner} '.join(like_clauses)})"""
        if paper_id:
            sql += " AND bu.paper_id = ?"
            params.append(paper_id)
        if domain:
            sql += " AND LOWER(p.domain) = LOWER(?)"
            params.append(domain)
        sql += " LIMIT ?"
        params.append(limit)
        try:
            rows = conn.execute(sql, params).fetchall()
        except Exception as exc:
            logger.warning("BM25 LIKE query failed for %r: %s", tokens, exc)
            return 0
        added = 0
        for row in rows:
            key = (row["unit_id"], row["paper_id"])
            if key in seen:
                continue
            seen.add(key)
            added += 1
            results.append(
                {
                    "unit_id": row["unit_id"],
                    "paper_id": row["paper_id"],
                    "source": "body",
                    "title": row["title"],
                    "first_author": row["first_author"],
                    "year": row["year"],
                    "journal": row["journal"],
                    "domain": row["domain"],
                    "text": row["unit_text"],
                    "heading": row["section_title"],
                    "bm25_score": round(score, 4),
                    "vec_score": 0.0,
                }
            )
        return added

    recall_target = min(5, max(1, limit))
    any_cjk_variant = False
    for qv in query_variants:
        qv_has_cjk = has_cjk(qv)
        if qv_has_cjk:
            any_cjk_variant = True
            tokens = extract_biomedical_tokens(qv)
            if not tokens:
                raw = qv.strip()
                tokens = [raw] if raw else []
            # Mixed EN+CJK (e.g. "MRI 肝细胞癌") or pure CJK: always require ALL
            # tokens first so English FTS5 hits never silently drop CJK terms.
            like_score = min(0.88, 0.45 + 0.1 * len(tokens))
            cjk_hits = _run_like_tokens(tokens, score=like_score, joiner="AND")
            if cjk_hits == 0:
                # CJK trigram / bigram fallback (requiring any ASCII tokens alongside CJK n-grams)
                cjk_toks = [t for t in tokens if has_cjk(t)]
                ascii_toks = [t for t in tokens if not has_cjk(t)]
                grams: list[str] = []
                for ct in cjk_toks:
                    g3 = cjk_ngrams(ct, 3) if len(ct) >= 3 else []
                    grams.extend(g3 if g3 else cjk_ngrams(ct, 2))
                if grams:
                    gram_clauses = []
                    params: list = []
                    for g in grams[:12]:
                        pat = f"%{_escape_like(g)}%"
                        gram_clauses.append(
                            "(bu.unit_text LIKE ? ESCAPE '\\' OR bu.section_path LIKE ? ESCAPE '\\')"
                        )
                        params.extend([pat, pat])
                    where = "(" + " OR ".join(gram_clauses) + ")"
                    if ascii_toks:
                        ascii_clauses = []
                        ascii_params: list = []
                        for at in ascii_toks:
                            pat = f"%{_escape_like(at)}%"
                            ascii_clauses.append(
                                "(LOWER(bu.unit_text) LIKE LOWER(?) ESCAPE '\\' "
                                "OR LOWER(bu.section_path) LIKE LOWER(?) ESCAPE '\\')"
                            )
                            ascii_params.extend([pat, pat])
                        where = f"({' AND '.join(ascii_clauses)}) AND {where}"
                        params = ascii_params + params
                    sql_g = f"""SELECT
                            bu.unit_id, bu.paper_id, bu.section_path, bu.section_title, bu.unit_text,
                            p.title, p.first_author, p.year, p.journal, p.domain
                           FROM body_units bu
                           JOIN papers p ON bu.paper_id = p.zotero_key
                           WHERE bu.indexable = 1 AND {where}"""
                    if paper_id:
                        sql_g += " AND bu.paper_id = ?"
                        params.append(paper_id)
                    if domain:
                        sql_g += " AND LOWER(p.domain) = LOWER(?)"
                        params.append(domain)
                    sql_g += " LIMIT ?"
                    params.append(limit)
                    try:
                        for row in conn.execute(sql_g, params).fetchall():
                            key = (row["unit_id"], row["paper_id"])
                            if key not in seen:
                                seen.add(key)
                                results.append(
                                    {
                                        "unit_id": row["unit_id"],
                                        "paper_id": row["paper_id"],
                                        "source": "body",
                                        "title": row["title"],
                                        "first_author": row["first_author"],
                                        "year": row["year"],
                                        "journal": row["journal"],
                                        "domain": row["domain"],
                                        "text": row["unit_text"],
                                        "heading": row["section_title"],
                                        "bm25_score": 0.42,
                                        "vec_score": 0.0,
                                    }
                                )
                    except Exception as exc:
                        logger.warning("BM25 CJK ngram fallback failed for %r: %s", qv, exc)
            continue

        exprs = _build_fts5_expressions(qv)
        if not exprs:
            continue
        qv_hits = 0
        try:
            qv_hits += _append_rows(_run_fts(exprs[0]))
        except Exception as exc:
            logger.warning("BM25 query failed for %r (%s): %s", qv, exprs[0], exc)
        if qv_hits < recall_target and len(exprs) > 1:
            try:
                _append_rows(_run_fts(exprs[1]))
            except Exception as exc:
                logger.warning("BM25 OR fallback failed for %r (%s): %s", qv, exprs[1], exc)

    if not results and not any_cjk_variant:
        for qv in query_variants:
            tokens = extract_biomedical_tokens(qv)
            if not tokens:
                raw = qv.strip()
                tokens = [raw] if raw else []
            if not tokens:
                continue
            like_score = round(min(0.85, 0.35 + 0.1 * len(tokens)), 4)
            _run_like_tokens(tokens, score=like_score, joiner="AND")

    results.sort(key=lambda r: r["bm25_score"], reverse=True)
    return results[:limit]


def _object_lexical_search(
    conn: sqlite3.Connection,
    query_variants: list[str],
    limit: int,
    paper_id: str | None = None,
    domain: str | None = None,
) -> list[dict]:
    """Lexical caption/context recall over ``object_units`` (figures & tables)."""
    seen: set[tuple[str, str]] = set()
    results: list[dict] = []
    for qv in query_variants:
        tokens = [tok for tok in re.findall(r"[\w\u4e00-\u9fff]+", qv) if len(tok) >= 2]
        if not tokens:
            raw = qv.strip()
            tokens = [raw] if raw else []
        if not tokens:
            continue
        like_clauses = []
        params: list = []
        for tok in tokens:
            pat = f"%{_escape_like(tok)}%"
            like_clauses.append(
                "(LOWER(ou.caption_text) LIKE LOWER(?) ESCAPE '\\' "
                "OR LOWER(ou.nearby_body_text) LIKE LOWER(?) ESCAPE '\\' "
                "OR LOWER(ou.object_label) LIKE LOWER(?) ESCAPE '\\')"
            )
            params.extend([pat, pat, pat])
        sql = f"""SELECT
                ou.unit_id,
                ou.paper_id,
                ou.object_kind,
                ou.object_label,
                ou.caption_text,
                ou.nearby_body_text,
                ou.section_path,
                p.title,
                p.first_author,
                p.year,
                p.journal,
                p.domain
               FROM object_units ou
               JOIN papers p ON ou.paper_id = p.zotero_key
               WHERE ou.indexable = 1 AND ({" AND ".join(like_clauses)})"""
        if paper_id:
            sql += " AND ou.paper_id = ?"
            params.append(paper_id)
        if domain:
            sql += " AND LOWER(p.domain) = LOWER(?)"
            params.append(domain)
        sql += " LIMIT ?"
        params.append(limit)
        try:
            rows = conn.execute(sql, params).fetchall()
        except Exception as exc:
            logger.debug("Object lexical search failed for %r: %s", qv, exc)
            continue
        lex_score = round(min(0.88, 0.45 + 0.1 * len(tokens)), 4)
        for row in rows:
            key = (row["unit_id"], row["paper_id"])
            if key in seen:
                continue
            seen.add(key)
            caption = (row["caption_text"] or "").strip()
            nearby = (row["nearby_body_text"] or "").strip()
            results.append(
                {
                    "unit_id": row["unit_id"],
                    "paper_id": row["paper_id"],
                    "source": "object",
                    "object_kind": row["object_kind"],
                    "object_label": row["object_label"],
                    "caption_text": caption,
                    "title": row["title"],
                    "first_author": row["first_author"],
                    "year": row["year"],
                    "journal": row["journal"],
                    "domain": row["domain"],
                    "text": caption or nearby,
                    "heading": row["object_label"],
                    "bm25_score": lex_score,
                    "vec_score": 0.0,
                }
            )
    results.sort(key=lambda r: r["bm25_score"], reverse=True)
    return results[:limit]


def _vec_search(
    conn: sqlite3.Connection, vault: Path, query: str, limit: int, paper_id: str | None = None,
    *, domain: str | None = None, query_embedding: list[float] | None = None,
) -> list[dict]:
    """Run vec0 k-NN on vec_body and vec_objects with unit_id.

    ``query_embedding`` should be computed OUTSIDE the reader lock (P1-3):
    a slow provider call must not hold the .read.lock and stall publish or
    other queries.  Gracefully returns empty list when vec0 extension or
    tables are missing.  Supports paper-scoped filtering via rowid
    pre-filter.
    """
    logger = logging.getLogger(__name__)
    if query_embedding is None:
        provider = resolve_embedding_provider(vault, default_cls=OpenAICompatibleProvider)
        query_embedding = provider.encode_single(query)
    q_emb_blob = pack_float32_vector(query_embedding)

    results: list[dict] = []
    for vec_table, source in _VEC_SOURCE_MAP.items():
        meta_table = _VEC_META_MAP[vec_table]
        metric = detect_vec_distance_metric(conn, vec_table)
        try:
            base_sql = (
                _build_vec_meta_select(conn, vec_table, meta_table)
                + " WHERE v.embedding MATCH ? AND v.k = ? AND m.unit_id <> ''"
            )
            params: list = [q_emb_blob, limit]
            if paper_id:
                base_sql += f""" AND v.rowid IN (
                    SELECT rowid FROM {meta_table}
                    WHERE paper_id = ? AND unit_id <> ''
                )"""
                params.append(paper_id)
            if domain:
                base_sql += f""" AND v.rowid IN (
                    SELECT m2.rowid FROM {meta_table} m2
                    JOIN papers p2 ON m2.paper_id = p2.zotero_key
                    WHERE LOWER(p2.domain) = LOWER(?) AND m2.unit_id <> ''
                )"""
                params.append(domain)
            base_sql += " ORDER BY v.distance"
            rows = conn.execute(base_sql, params).fetchall()
        except Exception as exc:
            logger.warning("vec0 query failed for %s: %s", vec_table, exc)
            continue

        for row in rows:
            vec_sim = round(vec_distance_to_cosine(row[3], metric), 4)
            results.append(
                {
                    "paper_id": row[0],
                    "unit_id": row[1],
                    "source": source,
                    "text": row[2] or "",
                    "vec_score": vec_sim,
                }
            )

    return results

def _canon_source(src: object) -> str:
    s = str(src or "").strip()
    if s in ("", "body", "body_unit"):
        return "body"
    return s


def _fuse_results(
    bm25_results: list[dict], vec_results: list[dict], limit: int
) -> list[dict]:
    """Fuse full union of BM25 and vec0 results with combined score.

    Fusion formula:
    - matched in both: 0.3 * bm25_norm + 0.7 * vec_norm
    - bm25-only: bm25_norm
    - vec-only: 0.7 * vec_norm (when bm25 present) or vec_norm (when bm25 empty)
    Deduplicates by (canonical_source, unit_id).
    """
    vec_lookup: dict[tuple[str, str], float] = {}
    for vr in vec_results:
        uid = str(vr.get("unit_id") or "")
        if not uid:
            continue
        key = (_canon_source(vr.get("source")), uid)
        if key not in vec_lookup or vr["vec_score"] > vec_lookup[key]:
            vec_lookup[key] = vr["vec_score"]

    has_vec = bool(vec_results)
    has_bm25 = bool(bm25_results)

    candidates: list[dict] = []
    seen: set[tuple[str, str]] = set()

    for idx, br in enumerate(bm25_results):
        uid = str(br.get("unit_id") or "")
        src = _canon_source(br.get("source"))
        dedupe_key = (src, uid) if uid else ("__bm25_anon__", str(idx))
        if dedupe_key in seen:
            continue
        seen.add(dedupe_key)

        bm25_norm = float(br.get("bm25_score", 0.0))
        lookup_key = (src, uid)
        if has_vec and uid and lookup_key in vec_lookup:
            vec_raw = float(vec_lookup[lookup_key])
            vec_norm = 1.0 - (1.0 / (1.0 + vec_raw)) if vec_raw > 0 else 0.0
            br["vec_score"] = round(vec_raw, 4)
            br["score"] = round(0.3 * bm25_norm + 0.7 * vec_norm, 4)
        else:
            br["vec_score"] = 0.0
            br["score"] = round(bm25_norm, 4)
        br.setdefault("matched_terms", "")
        candidates.append(br)

    # Full union: include ALL unmatched vector hits (both body and object)
    if has_vec:
        for idx, vr in enumerate(vec_results):
            uid = str(vr.get("unit_id") or "")
            src = _canon_source(vr.get("source"))
            raw_src = str(vr.get("source") or src)
            dedupe_key = (src, uid) if uid else ("__vec_anon__", str(idx))
            if dedupe_key in seen:
                continue
            seen.add(dedupe_key)
            vec_raw = float(vr.get("vec_score", 0.0))
            vec_norm = 1.0 - (1.0 / (1.0 + vec_raw)) if vec_raw > 0 else 0.0
            combined = 0.7 * vec_norm if has_bm25 else vec_norm
            candidates.append(
                {
                    "paper_id": vr["paper_id"],
                    "source": raw_src,
                    "unit_id": uid,
                    "text": vr.get("text", ""),
                    "bm25_score": 0.0,
                    "vec_score": round(vec_raw, 4),
                    "score": round(combined, 4),
                    "matched_terms": "",
                    "heading": vr.get("heading", ""),
                    "title": vr.get("title", ""),
                    "first_author": vr.get("first_author", ""),
                    "year": vr.get("year", ""),
                    "journal": vr.get("journal", ""),
                    "domain": vr.get("domain", ""),
                }
            )

    candidates.sort(
        key=lambda r: (float(r.get("score", 0.0)), float(r.get("vec_score", 0.0))),
        reverse=True,
    )
    return candidates[:limit]
