"""Related-paper discovery engine for DS-3.

Combines centroid k-NN over existing ``vec_body`` embeddings (zero external
embedding API calls), FTS5/BM25 lexical & citation-mention search, and
paper-level metadata affinity to produce a hub-and-spoke relation graph with
DS-1B ``bridge_evidence`` contracts.
"""

from __future__ import annotations

import json
import logging
import math
import re
import sqlite3
from collections import Counter
from pathlib import Path
from typing import Any

from paperforge.config import paperforge_paths
from paperforge.embedding.search import _bm25_search, enrich_retrieval_hit
from paperforge.memory.db import ensure_vec_extension, get_memory_db_path, open_live_reader
from paperforge.retrieval import PaperOcrGroundingCache, resolve_hit_grounding
from paperforge.retrieval.evidence import build_evidence_contract
from paperforge.retrieval.relations import (
    classify_citation_mention,
    compute_normalized_centroid,
    extract_normalized_doi,
    l2_distance_to_cosine,
    match_reference_lines_against_catalog,
    normalize_title_key,
    parse_json_str_list,
    score_and_build_relation_graph,
    select_layered_bridge_hits,
)
from paperforge.services.index_pipeline import batch_check_ocr_invalidated

logger = logging.getLogger(__name__)

_STOPWORDS = frozenset(
    {
        "the", "and", "for", "with", "from", "that", "this", "using", "based",
        "study", "analysis", "clinical", "patients", "paper", "method", "methods",
        "results", "effect", "effects", "model", "models", "data", "between",
        "among", "after", "before", "into", "over", "under", "across", "within",
        "are", "was", "were", "have", "has", "had", "not", "can", "may", "also",
        "their", "these", "those", "which", "such", "more", "than", "both",
        "through", "during", "been", "being", "its", "our", "via", "however",
        "background", "objective", "objectives", "purpose", "conclusion", "conclusions",
        "findings", "review", "systematic", "meta", "compared", "associated",
        "significantly", "group", "groups", "treatment", "role", "potential",
    }
)

_TOKEN_RE = re.compile(r"[a-z0-9]{2,}|[\u4e00-\u9fff]+")


def _normalize_lex_token(tok: str) -> str:
    if len(tok) > 4 and tok.endswith("ies"):
        return tok[:-3] + "y"
    if len(tok) > 4 and tok.endswith("ing"):
        return tok[:-3]
    if len(tok) > 4 and tok.endswith("ed"):
        return tok[:-2]
    if len(tok) > 3 and tok.endswith("s") and not tok.endswith("ss"):
        return tok[:-1]
    return tok


def _tokenize_title_abstract(title: str, abstract: str) -> Counter[str]:
    """Build weighted token counts from title (2.5x) and abstract (1.0x), EN + CJK."""
    weights: Counter[str] = Counter()

    def _add(text: str, weight: float) -> None:
        if not text:
            return
        for raw in _TOKEN_RE.findall(text.lower()):
            if raw[0] >= "\u4e00":
                if len(raw) == 1:
                    weights[raw] += weight
                else:
                    for i in range(len(raw) - 1):
                        weights[raw[i : i + 2]] += weight
            else:
                if len(raw) < 3 or raw in _STOPWORDS:
                    continue
                norm = _normalize_lex_token(raw)
                if len(norm) >= 3 and norm not in _STOPWORDS:
                    weights[norm] += weight

    _add(title, 2.5)
    _add(abstract, 1.0)
    return weights


def _compute_title_abstract_lexical_scores(
    conn: sqlite3.Connection,
    center: dict[str, Any],
    *,
    max_candidates: int = 80,
) -> dict[str, float]:
    """Compute IDF-weighted Title+Abstract lexical similarity for pre-OCR & hybrid recall.

    Works on freshly synced vaults with zero `body_units`, returning real cosine
    TF-IDF scores in (0.0, 1.0] so topical sister papers rank ahead of unrelated
    papers instead of collapsing to `lexical: 0.0` alphabetical ties.
    """
    center_key = str(center.get("zotero_key") or "")
    center_tf = _tokenize_title_abstract(
        str(center.get("title") or ""),
        str(center.get("abstract") or ""),
    )
    if not center_tf:
        return {}

    try:
        rows = conn.execute(
            "SELECT zotero_key, COALESCE(title, ''), COALESCE(abstract, '') "
            "FROM papers WHERE zotero_key <> ?",
            (center_key,),
        ).fetchall()
    except Exception:
        return {}
    if not rows:
        return {}

    doc_tfs: dict[str, Counter[str]] = {}
    df: Counter[str] = Counter()
    for tok in center_tf:
        df[tok] += 1

    for row in rows:
        pid = str(row[0] or "")
        if not pid:
            continue
        tf = _tokenize_title_abstract(str(row[1] or ""), str(row[2] or ""))
        if not tf:
            continue
        doc_tfs[pid] = tf
        for tok in tf:
            df[tok] += 1

    if not doc_tfs:
        return {}

    n_docs = len(doc_tfs) + 1
    idf = {tok: math.log((n_docs + 1.0) / (freq + 1.0)) + 1.0 for tok, freq in df.items()}

    center_vec = {tok: (1.0 + math.log(val)) * idf[tok] for tok, val in center_tf.items()}
    center_norm = math.sqrt(sum(v * v for v in center_vec.values()))
    if center_norm <= 1e-12:
        return {}

    raw_scores: list[tuple[str, float]] = []
    for pid, tf in doc_tfs.items():
        dot = 0.0
        doc_norm_sq = 0.0
        for tok, val in tf.items():
            w = (1.0 + math.log(val)) * idf[tok]
            doc_norm_sq += w * w
            cw = center_vec.get(tok)
            if cw is not None:
                dot += cw * w
        if dot <= 0.0 or doc_norm_sq <= 1e-12:
            continue
        cos = dot / (center_norm * math.sqrt(doc_norm_sq))
        if cos > 0.0:
            raw_scores.append((pid, min(1.0, cos)))

    if not raw_scores:
        return {}
    raw_scores.sort(key=lambda item: (-item[1], item[0]))
    top_slice = raw_scores[:max_candidates]
    max_cos = top_slice[0][1]
    # Preserve absolute similarity while scaling well-matched topical peers clearly
    # above weak incidental overlaps (prevents tiny raw cosines from dropping below min_score).
    out: dict[str, float] = {}
    for pid, cos in top_slice:
        rel = cos / max_cos if max_cos > 0 else 0.0
        blended = min(1.0, 0.55 * cos + 0.45 * (rel * min(1.0, max_cos * 2.5)))
        out[pid] = round(max(cos, blended), 4)
    return out


def _resolve_center_paper(conn: sqlite3.Connection, paper_ref: str) -> dict[str, Any] | None:
    ref = (paper_ref or "").strip()
    if not ref:
        return None
    row = conn.execute(
        """SELECT zotero_key, citation_key, title, year, doi, pmid, journal,
                  first_author, authors_json, abstract, domain, collections_json
           FROM papers
           WHERE zotero_key = ? OR LOWER(citation_key) = LOWER(?) OR LOWER(doi) = LOWER(?)
           LIMIT 1""",
        (ref, ref, ref),
    ).fetchone()
    if not row:
        return None
    return {
        "zotero_key": row[0],
        "citation_key": row[1] or "",
        "title": row[2] or "",
        "year": row[3],
        "doi": row[4] or "",
        "pmid": row[5] or "",
        "journal": row[6] or "",
        "first_author": row[7] or "",
        "authors": parse_json_str_list(row[8]),
        "abstract": row[9] or "",
        "domain": row[10] or "",
        "collections": parse_json_str_list(row[11]),
    }


def _extract_lexical_terms(center: dict[str, Any], max_terms: int = 8) -> str:
    text = f"{center.get('title', '')} {center.get('abstract', '')}"
    tokens: list[str] = []
    seen: set[str] = set()
    for raw in text.replace("-", " ").split():
        tok = "".join(ch for ch in raw if ch.isalnum() or "\u4e00" <= ch <= "\u9fff")
        low = tok.lower()
        if len(low) < 3 or low in _STOPWORDS or low in seen:
            continue
        seen.add(low)
        tokens.append(tok)
        if len(tokens) >= max_terms:
            break
    return " ".join(tokens)


def _fetch_center_reference_texts(conn: sqlite3.Connection, zotero_key: str) -> list[str]:
    """Fetch bounded reference/tail body_units of the center paper for outgoing citation checks."""
    try:
        rows = conn.execute(
            """SELECT unit_text FROM body_units
               WHERE paper_id = ?
                 AND (LOWER(COALESCE(section_path, '')) LIKE '%reference%'
                      OR LOWER(COALESCE(section_path, '')) LIKE '%bibliograph%'
                      OR LOWER(COALESCE(section_path, '')) LIKE '%intro%'
                      OR LOWER(COALESCE(section_path, '')) LIKE '%discuss%')
               LIMIT 24""",
            (zotero_key,),
        ).fetchall()
        texts = [str(r[0]) for r in rows if r and r[0]]
        if not texts:
            tail_rows = conn.execute(
                """SELECT unit_text FROM body_units
                   WHERE paper_id = ?
                   ORDER BY rowid DESC
                   LIMIT 16""",
                (zotero_key,),
            ).fetchall()
            texts = [str(r[0]) for r in tail_rows if r and r[0]]
        return texts
    except Exception:
        return []


def _extract_ref_lines_from_blocks(blocks_path: Path) -> list[str]:
    """Read reference_item texts from blocks.structured.jsonl with minimal parsing."""
    if not blocks_path.exists():
        return []
    lines: list[str] = []
    try:
        raw = blocks_path.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return []
    for row in raw.splitlines():
        if '"reference_item"' not in row:
            continue
        try:
            obj = json.loads(row)
        except ValueError:
            continue
        if obj.get("role") == "reference_item":
            txt = str(obj.get("text") or "").strip()
            if txt:
                lines.append(txt)
    return lines


def _discover_closed_set_ref_citations(
    conn: sqlite3.Connection,
    ocr_dir: Path,
    center: dict[str, Any],
    bounded_candidate_keys: list[str],
    *,
    max_incoming: int = 45,
) -> tuple[set[str], set[str]]:
    """Return ``(outgoing_cited_keys, incoming_citing_keys)`` via closed-set DOI/title match."""
    center_key = center["zotero_key"]
    doi_to_key: dict[str, str] = {}
    title_to_key: dict[str, str] = {}
    try:
        for zkey, doi, title in conn.execute("SELECT zotero_key, doi, title FROM papers").fetchall():
            if not zkey or zkey == center_key:
                continue
            d = extract_normalized_doi(doi)
            if d:
                doi_to_key[d] = zkey
            tk = normalize_title_key(title)
            if tk:
                title_to_key[tk] = zkey
    except Exception:
        return set(), set()

    # 1. Outgoing citations from center's own reference_item blocks
    center_blocks = ocr_dir / center_key / "structure" / "blocks.structured.jsonl"
    center_refs = _extract_ref_lines_from_blocks(center_blocks)
    outgoing_keys = match_reference_lines_against_catalog(
        center_refs,
        doi_to_key=doi_to_key,
        title_to_key=title_to_key,
        self_key=center_key,
    )

    # 2. Incoming citations from bounded top candidates
    incoming_keys: set[str] = set()
    center_doi = extract_normalized_doi(center.get("doi"))
    center_title_key = normalize_title_key(center.get("title"))
    words = [w for w in re.findall(r"[a-z0-9\u4e00-\u9fff]{4,}", (center.get("title") or "").lower())]
    probe_phrase = " ".join(words[:3]) if len(words) >= 3 else ""

    if not center_doi and not center_title_key:
        return outgoing_keys, incoming_keys

    single_doi = {center_doi: center_key} if center_doi else {}
    single_title = {center_title_key: center_key} if center_title_key else {}

    for cand_key in bounded_candidate_keys[:max_incoming]:
        if not cand_key or cand_key == center_key:
            continue
        bp = ocr_dir / cand_key / "structure" / "blocks.structured.jsonl"
        if not bp.exists():
            continue
        try:
            raw = bp.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        low = raw.lower()
        if not ((center_doi and center_doi in low) or (probe_phrase and probe_phrase in low)):
            continue
        ref_lines: list[str] = []
        for row in raw.splitlines():
            if '"reference_item"' not in row:
                continue
            try:
                obj = json.loads(row)
            except ValueError:
                continue
            if obj.get("role") == "reference_item":
                txt = str(obj.get("text") or "").strip()
                if txt:
                    ref_lines.append(txt)
        if match_reference_lines_against_catalog(
            ref_lines,
            doi_to_key=single_doi,
            title_to_key=single_title,
            self_key=cand_key,
        ):
            incoming_keys.add(cand_key)

    return outgoing_keys, incoming_keys


def find_related_papers(
    vault: Path | str,
    paper_ref: str,
    *,
    limit: int = 10,
    min_score: float = 0.15,
    mode: str = "hybrid",
    include_evidence: bool = True,
) -> dict[str, Any]:
    """Discover related papers for ``paper_ref`` using existing index assets.

    Zero new DB tables, zero full-vault rebuilds, zero external embedding API
    calls. Computes the paper's centroid from ``vec_body`` if available, runs
    bounded k-NN + BM25 citation-mention + metadata affinity, and attaches
    DS-1B ``bridge_evidence`` contracts.
    """
    vault_path = Path(vault)
    paths = paperforge_paths(vault_path)
    db_path = get_memory_db_path(vault_path)
    ocr_dir = paths["ocr"]

    if not db_path.exists():
        raise FileNotFoundError(f"Literature database not found: {db_path}")

    safe_limit = max(1, min(int(limit or 10), 30))

    with open_live_reader(vault_path, db_path) as conn:
        try:
            ensure_vec_extension(conn)
        except Exception as exc:
            logger.debug("vec0 extension unavailable for related search: %s", exc)

        center = _resolve_center_paper(conn, paper_ref)
        if not center:
            raise LookupError(f"Paper not found in library: {paper_ref}")

        center_key = center["zotero_key"]

        # Track per-candidate signals & top raw bridge hits before final scoring
        cand_sem: dict[str, list[float]] = {}
        cand_lex: dict[str, float] = {}
        cand_hits: dict[str, list[dict[str, Any]]] = {}
        cand_texts: dict[str, list[str]] = {}

        # 1. Semantic centroid k-NN (pure local SQLite + vec0, zero API calls)
        if mode != "bm25":
            try:
                blob_rows = conn.execute(
                    """SELECT v.embedding
                       FROM vec_body v
                       JOIN vec_body_meta m ON v.rowid = m.rowid
                       WHERE m.paper_id = ? AND m.unit_id <> ''
                       LIMIT 64""",
                    (center_key,),
                ).fetchall()
                centroid = compute_normalized_centroid([r[0] for r in blob_rows if r and r[0]])
                if centroid:
                    from paperforge.embedding.vectors import (
                        detect_vec_distance_metric,
                        pack_float32_vector,
                        vec_distance_to_cosine,
                    )

                    knn_k = min(250, max(safe_limit * 16, 120))
                    vec_metric = detect_vec_distance_metric(conn, "vec_body")
                    knn_rows = conn.execute(
                        """SELECT m.paper_id, m.unit_id,
                                  COALESCE(NULLIF(m.text, ''), bu.unit_text, '') AS unit_text,
                                  v.distance
                           FROM vec_body v
                           JOIN vec_body_meta m ON v.rowid = m.rowid
                           LEFT JOIN body_units bu ON bu.unit_id = m.unit_id AND bu.paper_id = m.paper_id
                           WHERE v.embedding MATCH ? AND v.k = ? AND m.unit_id <> ''
                           ORDER BY v.distance""",
                        (pack_float32_vector(centroid), knn_k),
                    ).fetchall()
                    for pid, uid, txt, dist in knn_rows:
                        if not pid or pid == center_key:
                            continue
                        sim = max(0.0, vec_distance_to_cosine(float(dist), vec_metric))
                        cand_sem.setdefault(pid, []).append(sim)
                        cand_texts.setdefault(pid, []).append(txt or "")
                        cand_hits.setdefault(pid, []).append(
                            {
                                "paper_id": pid,
                                "unit_id": uid,
                                "source": "body",
                                "text": txt or "",
                                "score": round(sim, 4),
                                "vec_score": round(sim, 4),
                            }
                        )
            except Exception as exc:
                logger.debug("Centroid k-NN skipped for %s: %s", center_key, exc)

        # 2. BM25 lexical fallback & citation-mention probe
        bm25_queries: list[str] = []
        if not cand_sem or mode == "bm25":
            lex_q = _extract_lexical_terms(center)
            if lex_q:
                bm25_queries.append(lex_q)
        if center.get("doi"):
            bm25_queries.append(center["doi"])
        if center.get("first_author") and center.get("year"):
            surname = center["first_author"].split(",")[0].split()[-1]
            if len(surname) >= 2:
                bm25_queries.append(f"{surname} {center['year']}")

        if bm25_queries:
            try:
                bm25_hits = _bm25_search(conn, bm25_queries, limit=max(safe_limit * 8, 60))
                max_bm25 = max((float(h.get("bm25_score") or 0.0) for h in bm25_hits), default=0.0)
                for h in bm25_hits:
                    pid = h.get("paper_id") or ""
                    if not pid or pid == center_key:
                        continue
                    raw_b = float(h.get("bm25_score") or 0.0)
                    norm_b = (raw_b / max_bm25) if max_bm25 > 0 else 0.0
                    cand_lex[pid] = max(cand_lex.get(pid, 0.0), norm_b)
                    cand_texts.setdefault(pid, []).append(h.get("text") or "")
                    cand_hits.setdefault(pid, []).append(
                        {
                            "paper_id": pid,
                            "unit_id": h.get("unit_id") or "",
                            "source": h.get("source") or "body",
                            "text": h.get("text") or "",
                            "score": round(norm_b, 4),
                            "bm25_score": round(raw_b, 4),
                        }
                    )
            except Exception as exc:
                logger.debug("BM25 relation probe skipped for %s: %s", center_key, exc)

        # 2b. Title + Abstract TF-IDF lexical similarity (crucial for un-OCR'd papers
        # where `body_units_fts` is empty, and boosts topical precision in hybrid mode).
        ta_lex_scores = _compute_title_abstract_lexical_scores(
            conn, center, max_candidates=max(safe_limit * 6, 60)
        )
        for pid, score in ta_lex_scores.items():
            if pid == center_key:
                continue
            cand_lex[pid] = max(cand_lex.get(pid, 0.0), score)

        # 3. Metadata peers (same domain / journal, bounded)
        candidate_keys: set[str] = set(cand_sem.keys()) | set(cand_lex.keys())
        try:
            if center.get("domain"):
                meta_rows = conn.execute(
                    """SELECT zotero_key FROM papers
                       WHERE zotero_key <> ? AND LOWER(domain) = LOWER(?)
                       LIMIT 40""",
                    (center_key, center["domain"]),
                ).fetchall()
                candidate_keys.update(r[0] for r in meta_rows if r and r[0])
        except Exception:
            pass

        # 3b. Closed-set reference_item citation discovery (center outgoing + bounded top candidates incoming)
        ranked_probe_keys = sorted(
            candidate_keys,
            key=lambda k: -(
                (sum(sorted(cand_sem.get(k, []), reverse=True)[:2]) / max(1, min(2, len(cand_sem.get(k, [])))))
                if cand_sem.get(k)
                else cand_lex.get(k, 0.0)
            ),
        )
        outgoing_ref_cited_keys, incoming_ref_citing_keys = _discover_closed_set_ref_citations(
            conn,
            ocr_dir,
            center,
            ranked_probe_keys,
            max_incoming=25,
        )
        candidate_keys.update(outgoing_ref_cited_keys)

        if not candidate_keys:
            return score_and_build_relation_graph(
                center=center,
                candidates=[],
                limit=safe_limit,
                min_score=min_score,
                mode=mode,
            )

        placeholders = ",".join("?" for _ in candidate_keys)
        paper_rows = conn.execute(
            f"""SELECT zotero_key, citation_key, title, year, doi, journal,
                       first_author, domain, collections_json
                FROM papers
                WHERE zotero_key IN ({placeholders})""",
            tuple(candidate_keys),
        ).fetchall()

        center_ref_texts = _fetch_center_reference_texts(conn, center_key)
        candidates_payload: list[dict[str, Any]] = []

        for row in paper_rows:
            zkey = row[0]
            cand_meta = {
                "zotero_key": zkey,
                "citation_key": row[1] or "",
                "title": row[2] or "",
                "year": row[3],
                "doi": row[4] or "",
                "journal": row[5] or "",
                "first_author": row[6] or "",
                "domain": row[7] or "",
                "collections": parse_json_str_list(row[8]),
            }

            sims = sorted(cand_sem.get(zkey, []), reverse=True)
            if sims:
                sem_sim: float | None = sum(sims[:2]) / min(len(sims), 2)
            elif cand_sem:
                sem_sim = 0.0
            else:
                sem_sim = None

            in_level = (
                "verified"
                if (zkey in incoming_ref_citing_keys)
                else classify_citation_mention(
                    target_title=center.get("title"),
                    target_doi=center.get("doi"),
                    target_first_author=center.get("first_author"),
                    target_year=center.get("year"),
                    candidate_texts=cand_texts.get(zkey, []),
                )
            )
            out_level = (
                "verified"
                if (zkey in outgoing_ref_cited_keys)
                else classify_citation_mention(
                    target_title=cand_meta.get("title"),
                    target_doi=cand_meta.get("doi"),
                    target_first_author=cand_meta.get("first_author"),
                    target_year=cand_meta.get("year"),
                    candidate_texts=center_ref_texts,
                )
            )
            cites_center = in_level != "none"
            cited_by_center = out_level != "none"
            citation_confidence = (
                "verified"
                if "verified" in (in_level, out_level)
                else ("suspected" if "suspected" in (in_level, out_level) else "none")
            )

            candidates_payload.append(
                {
                    **cand_meta,
                    "semantic_sim": sem_sim,
                    "lexical_sim": cand_lex.get(zkey, 0.0),
                    "cites_center": cites_center,
                    "cited_by_center": cited_by_center,
                    "citation_confidence": citation_confidence,
                    "asset_status": "ready",
                    "bridge_evidence": [],
                }
            )

        result = score_and_build_relation_graph(
            center=center,
            candidates=candidates_payload,
            limit=safe_limit,
            min_score=min_score,
            mode=mode,
        )

        # Stage 2: Check asset validity and run layered bridge_evidence ONLY on top-K winners
        winner_keys = [item["zotero_key"] for item in result["related"]]
        if winner_keys:
            invalidated_map = batch_check_ocr_invalidated(
                vault_path,
                winner_keys,
                conn=conn,
                fast_batch=True,
            )
            grounding_cache = PaperOcrGroundingCache() if include_evidence else None
            for item in result["related"]:
                zkey = item["zotero_key"]
                inv_entry = invalidated_map.get(zkey)
                is_invalid = bool(inv_entry[0]) if isinstance(inv_entry, tuple) else bool(inv_entry)
                item["asset_status"] = "hold" if is_invalid else "ready"
                if not include_evidence or is_invalid:
                    continue

                raw_pool = list(cand_hits.get(zkey, []))
                # If this paper cites center via reference_item, probe its body for citation-context sentences
                if item["signals"].get("cites_center") and center.get("first_author"):
                    surname = center["first_author"].split(",")[0].split()[-1]
                    if len(surname) >= 2 and center.get("year"):
                        try:
                            ctx_hits = _bm25_search(
                                conn,
                                [f"{surname} {center['year']}"],
                                limit=3,
                                paper_id=zkey,
                            )
                            for ch in ctx_hits:
                                raw_pool.append(
                                    {
                                        "paper_id": zkey,
                                        "unit_id": ch.get("unit_id") or "",
                                        "source": ch.get("source") or "body",
                                        "text": ch.get("text") or "",
                                        "score": 0.92,
                                        "bm25_score": float(ch.get("bm25_score") or 0.0),
                                    }
                                )
                        except Exception:
                            pass

                if not raw_pool:
                    continue

                seen_units: set[str] = set()
                enriched_candidates: list[dict[str, Any]] = []
                for raw_hit in sorted(raw_pool, key=lambda h: -float(h.get("score") or 0.0)):
                    uid = str(raw_hit.get("unit_id") or "")
                    if not uid or uid in seen_units:
                        continue
                    seen_units.add(uid)
                    enriched = dict(raw_hit)
                    enriched.update(
                        enrich_retrieval_hit(
                            conn,
                            paper_id=zkey,
                            source_kind=raw_hit.get("source") or "body",
                            unit_id=uid,
                        )
                    )
                    enriched_candidates.append(enriched)
                    if len(enriched_candidates) >= 6:
                        break

                selected_hits = select_layered_bridge_hits(
                    enriched_candidates,
                    center=center,
                    max_hits=2,
                )
                bridge_evidence: list[dict[str, Any]] = []
                for enriched in selected_hits:
                    if grounding_cache is not None:
                        grounding = resolve_hit_grounding(
                            ocr_dir,
                            enriched,
                            query=center.get("title", ""),
                            cache=grounding_cache,
                        )
                        if grounding:
                            enriched.update(grounding)
                    contract = build_evidence_contract(enriched).to_dict()
                    enriched.pop("_resolved_asset_status", None)
                    enriched["evidence_type"] = contract["evidence_type"]
                    enriched["source_block_ids"] = contract["source_block_ids"]
                    enriched["pdf_anchor"] = contract["pdf_anchor"]
                    enriched["retrieval_scores"] = contract["retrieval_scores"]
                    enriched["status"] = contract["status"]
                    if contract.get("page_span") and not enriched.get("page_span"):
                        enriched["page_span"] = contract["page_span"]
                    bridge_evidence.append(enriched)
                item["bridge_evidence"] = bridge_evidence

        return result
