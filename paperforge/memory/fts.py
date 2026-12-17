from __future__ import annotations

import re
import sqlite3

_RE_CJK = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]")
# Preserve hyphenated/dotted/slashed biomedical terms intact (PD-1, COVID-19, IL-6, SARS-CoV-2, T2-weighted)
# and keep contiguous CJK runs together so they are not split into stray ASCII digits.
_RE_BIO_TOKEN = re.compile(
    r"[A-Za-z0-9]+(?:[-./+][A-Za-z0-9]+)*|[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+"
)


def has_cjk(text: str) -> bool:
    """Return True if *text* contains CJK/Japanese/Korean characters."""
    return bool(_RE_CJK.search(text or ""))


def extract_biomedical_tokens(q: str) -> list[str]:
    """Extract deduplicated biomedical + CJK tokens preserving hyphenated terms."""
    raw = _RE_BIO_TOKEN.findall(q or "")
    out: list[str] = []
    seen: set[str] = set()
    for tok in raw:
        key = tok.lower() if tok.isascii() else tok
        if key not in seen:
            seen.add(key)
            out.append(tok)
    return out


def cjk_ngrams(term: str, n: int = 2) -> list[str]:
    """Generate sliding n-grams (bigrams/trigrams) for CJK recall fallback."""
    s = (term or "").strip()
    if len(s) <= n:
        return [s] if s else []
    seen: set[str] = set()
    grams: list[str] = []
    for i in range(len(s) - n + 1):
        g = s[i : i + n]
        if g not in seen:
            seen.add(g)
            grams.append(g)
    return grams


def _quote_fts_token(tok: str) -> str:
    return '"' + tok.replace('"', '""') + '"'


def tokenize_for_fts(q: str, *, operator: str = "AND") -> str:
    """Extract biomedical + CJK tokens and quote each as an FTS5 phrase.

    Hyphenated biomedical terms (``PD-1``, ``COVID-19``, ``IL-6``) are kept
    together inside double quotes so FTS5 never throws a syntax error
    (``no such column: 1``) or degrades into ``"PD" OR "1"``.
    """
    tokens = extract_biomedical_tokens(q)
    if not tokens:
        cleaned = (q or "").strip()
        return _quote_fts_token(cleaned) if cleaned else ""
    op = " OR " if str(operator).strip().upper() == "OR" else " "
    return op.join(_quote_fts_token(t) for t in tokens)


def search_papers(conn: sqlite3.Connection, query: str, limit: int = 20,
                  domain: str = "", year_from: int = 0, year_to: int = 0,
                  ocr_status: str = "", deep_status: str = "",
                  lifecycle: str = "", next_step: str = "") -> list[dict]:
    """Full-text search with safe biomedical phrase quoting and CJK/mixed EN+CJK recall."""

    filter_conditions = []
    filter_params = []

    if domain:
        filter_conditions.append("p.domain = ?")
        filter_params.append(domain)
    if year_from:
        filter_conditions.append("CAST(p.year AS INTEGER) >= ?")
        filter_params.append(year_from)
    if year_to:
        filter_conditions.append("CAST(p.year AS INTEGER) <= ?")
        filter_params.append(year_to)
    if ocr_status:
        filter_conditions.append("p.ocr_status = ?")
        filter_params.append(ocr_status)
    if deep_status:
        filter_conditions.append("p.deep_reading_status = ?")
        filter_params.append(deep_status)
    if lifecycle:
        filter_conditions.append("p.lifecycle = ?")
        filter_params.append(lifecycle)
    if next_step:
        filter_conditions.append("p.next_step = ?")
        filter_params.append(next_step)

    filter_clause = (" AND " + " AND ".join(filter_conditions)) if filter_conditions else ""

    # CJK & mixed EN+CJK queries (e.g. "MRI 肝细胞癌"):
    # SQLite FTS5 unicode61 does not segment contiguous CJK phrases, so an FTS5 OR
    # query on "MRI" would return English-only hits and silently drop "肝细胞癌".
    # Run CJK-aware multi-token matching first (AND across all EN+CJK tokens, then
    # trigram/bigram CJK fallback), preserving both EN and CJK constraints!
    if has_cjk(query):
        hits = _like_query(conn, query, filter_clause, filter_params, limit)
        if hits:
            return hits

    # Level 1: Safe phrase-quoted AND FTS5 (preserves hyphenated terms like "PD-1", "COVID-19")
    and_query = tokenize_for_fts(query, operator="AND")
    if and_query:
        try:
            hits = _fts_query(conn, and_query, filter_clause, filter_params, limit)
            if hits:
                return hits
        except sqlite3.OperationalError:
            pass

    # Level 2: Raw FTS5 (supports explicit user operators like prefix* or NEAR when safe)
    if query.strip() and not has_cjk(query) and "-" not in query:
        try:
            hits = _fts_query(conn, query, filter_clause, filter_params, limit)
            if hits:
                return hits
        except sqlite3.OperationalError:
            pass

    # Level 3: Safe phrase-quoted OR FTS5 (only for multi-token non-CJK queries)
    tokens = extract_biomedical_tokens(query)
    if len(tokens) >= 2 and not has_cjk(query):
        or_query = tokenize_for_fts(query, operator="OR")
        try:
            hits = _fts_query(conn, or_query, filter_clause, filter_params, limit)
            if hits:
                return hits
        except sqlite3.OperationalError:
            pass

    # Level 4: LIKE fallback (handles CJK substrings, trigram/bigram partial CJK, and FTS 0-hit queries)
    return _like_query(conn, query, filter_clause, filter_params, limit)


def _fts_query(conn, query, filter_clause, filter_params, limit):
    sql = f"""
        SELECT p.zotero_key, p.citation_key, p.title, p.year, p.doi,
               p.first_author, p.journal, p.domain, p.lifecycle,
               p.ocr_status, p.deep_reading_status, p.next_step,
               substr(p.abstract, 1, 300) as abstract,
               (SELECT COUNT(*) FROM body_units b WHERE b.paper_id = p.zotero_key AND b.indexable = 1) as body_units_count,
               rank
        FROM paper_fts f
        JOIN papers p ON p.rowid = f.rowid
        WHERE paper_fts MATCH ?{filter_clause}
        ORDER BY rank
        LIMIT ?
    """
    conn.row_factory = sqlite3.Row
    rows = conn.execute(sql, [query] + filter_params + [limit]).fetchall()
    return [dict(r) for r in rows]


def _escape_like(term: str) -> str:
    return term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


_SEARCHABLE_PAPER_FIELDS = [
    "p.title",
    "p.abstract",
    "p.doi",
    "p.citation_key",
    "p.first_author",
    "p.authors_json",
    "p.journal",
    "p.domain",
    "p.collection_path",
    "p.collections_json",
    "p.zotero_key",
]


def _build_cross_field_like(tokens: list[str]) -> tuple[str, list[str]]:
    """Require every token to match at least one searchable paper field (supports mixed EN+CJK across title/abstract)."""
    token_groups: list[str] = []
    params: list[str] = []
    for tok in tokens:
        pat = f"%{_escape_like(tok)}%"
        per_field = [f"LOWER(COALESCE({field}, '')) LIKE LOWER(?) ESCAPE '\\'" for field in _SEARCHABLE_PAPER_FIELDS]
        params.extend([pat] * len(_SEARCHABLE_PAPER_FIELDS))
        token_groups.append("(" + " OR ".join(per_field) + ")")
    return "(" + " AND ".join(token_groups) + ")", params


def _like_query(conn, query, filter_clause, filter_params, limit):
    tokens = extract_biomedical_tokens(query)
    if not tokens:
        cleaned = (query or "").strip()
        tokens = [cleaned] if cleaned else []
    if not tokens:
        return []

    where_clause, params = _build_cross_field_like(tokens)
    sql = f"""
        SELECT p.zotero_key, p.citation_key, p.title, p.year, p.doi,
               p.first_author, p.journal, p.domain, p.lifecycle,
               p.ocr_status, p.deep_reading_status, p.next_step,
               substr(p.abstract, 1, 300) as abstract,
               (SELECT COUNT(*) FROM body_units b WHERE b.paper_id = p.zotero_key AND b.indexable = 1) as body_units_count,
               0 as rank
        FROM papers p
        WHERE {where_clause}{filter_clause}
        ORDER BY p.year DESC
        LIMIT ?
    """
    conn.row_factory = sqlite3.Row
    rows = conn.execute(sql, params + filter_params + [limit]).fetchall()
    if rows:
        return [dict(r) for r in rows]

    # CJK trigram/bigram fallback when exact contiguous CJK phrase didn't match verbatim
    if has_cjk(query):
        cjk_tokens = [t for t in tokens if has_cjk(t)]
        ascii_tokens = [t for t in tokens if not has_cjk(t)]
        grams: list[str] = []
        for ct in cjk_tokens:
            g3 = cjk_ngrams(ct, 3) if len(ct) >= 3 else []
            grams.extend(g3 if g3 else cjk_ngrams(ct, 2))
        if grams:
            gram_or_clauses: list[str] = []
            gram_params: list[str] = []
            for g in grams[:12]:
                pat = f"%{_escape_like(g)}%"
                per_field = [f"COALESCE({field}, '') LIKE ? ESCAPE '\\'" for field in _SEARCHABLE_PAPER_FIELDS]
                gram_params.extend([pat] * len(_SEARCHABLE_PAPER_FIELDS))
                gram_or_clauses.append("(" + " OR ".join(per_field) + ")")
            cjk_where = "(" + " OR ".join(gram_or_clauses) + ")"
            if ascii_tokens:
                ascii_where, ascii_params = _build_cross_field_like(ascii_tokens)
                combined_where = f"({ascii_where} AND {cjk_where})"
                combined_params = ascii_params + gram_params
            else:
                combined_where = cjk_where
                combined_params = gram_params
            sql_gram = f"""
                SELECT p.zotero_key, p.citation_key, p.title, p.year, p.doi,
                       p.first_author, p.journal, p.domain, p.lifecycle,
                       p.ocr_status, p.deep_reading_status, p.next_step,
                       substr(p.abstract, 1, 300) as abstract,
                       (SELECT COUNT(*) FROM body_units b WHERE b.paper_id = p.zotero_key AND b.indexable = 1) as body_units_count,
                       0 as rank
                FROM papers p
                WHERE {combined_where}{filter_clause}
                ORDER BY p.year DESC
                LIMIT ?
            """
            rows = conn.execute(sql_gram, combined_params + filter_params + [limit]).fetchall()
            return [dict(r) for r in rows]

    return []
