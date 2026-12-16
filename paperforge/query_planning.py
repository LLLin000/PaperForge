from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path

HIGH_SIGNAL_PRIORITY = [
    "doi",
    "zotero_key",
    "citation_key",
    "author",
    "year",
    "title",
    "topic",
]


@dataclass
class QuerySignals:
    doi: str | None
    zotero_key: str | None
    citation_key: str | None
    author_tokens: list[str]
    year_tokens: list[int]
    title_like_tokens: list[str]
    content_terms: list[str]
    collection_hint: str | None = None
    domain_hint: str | None = None


def _dedupe_keep_order(items: list[str]) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for item in items:
        key = item.lower()
        if key in seen:
            continue
        seen.add(key)
        out.append(item)
    return out


def detect_doi(text: str) -> str | None:
    match = re.search(r"(10\.\d{4,9}/[-._;()/:A-Z0-9]+)", text, re.IGNORECASE)
    return match.group(1) if match else None


def detect_zotero_key(text: str) -> str | None:
    """Detect an 8-character Zotero item key without misclassifying ordinary 8-letter English words.

    Real Zotero keys are 8-character uppercase base-32-like tokens (e.g. ``8LZUYXMH``,
    ``3CEUN7T3``). Requiring at least one digit prevents plain 8-letter English words
    such as ``patients``, ``diabetes``, ``cortisol``, or ``fracture`` from being
    routed as exact Zotero identifiers.
    """
    raw = text.strip()
    if not re.fullmatch(r"[A-Za-z0-9]{8}", raw):
        return None
    if not any(ch.isdigit() for ch in raw):
        return None
    return raw.upper()


_RE_YEAR_4 = re.compile(r"(?:19|20)\d{2}")


def detect_citation_key(text: str) -> str | None:
    """Detect a BetterBibTeX/BibTeX citation key while rejecting biomedical hyphenated terms.

    Biomedical symbols like ``COVID-19``, ``PD-1``, ``IL-6``, ``anti-PD-1``,
    ``T2-weighted``, ``BRCA1-mut``, and ``SARS-CoV-2`` must NOT be classified
    as citation keys. A valid citation key contains either a 4-digit publication
    year (e.g. ``lin2024electrical``, ``smith_2023_rct``) or an underscore-delimited
    lowercase author/title slug (e.g. ``smith_etal_study``).
    """
    candidate = text.strip()
    if not re.fullmatch(r"[A-Za-z][A-Za-z0-9_:-]{5,}", candidate):
        return None
    if _RE_YEAR_4.search(candidate):
        return candidate
    if "_" in candidate and candidate[0].islower() and any(ch.isalpha() for ch in candidate):
        return candidate
    return None


def extract_years(text: str) -> list[int]:
    years = []
    for raw in re.findall(r"\b((?:19|20)\d{2})\b", text):
        years.append(int(raw))
    return years


def tokenize(text: str) -> list[str]:
    return re.findall(r"[A-Za-z][A-Za-z0-9.+-]*|[\u4e00-\u9fff]{2,}", text)


def classify_signals(query: str) -> QuerySignals:
    doi = detect_doi(query)
    zotero_key = detect_zotero_key(query)
    citation_key = None if (doi or zotero_key) else detect_citation_key(query)
    year_tokens = extract_years(query)

    raw_tokens = tokenize(query)
    author_tokens: list[str] = []
    title_like_tokens: list[str] = []
    content_terms: list[str] = []

    _lowered = [t.lower() for t in raw_tokens]
    # Generic scientific measurement units and method terms only (no specialty hardcoding).
    content_keywords = {
        "hz",
        "khz",
        "mhz",
        "v/cm",
        "v",
        "ma",
        "mv",
        "mg",
        "ug",
        "ml",
        "mm",
        "cm",
        "nm",
        "um",
        "method",
        "parameter",
        "protocol",
        "dose",
        "dosage",
        "concentration",
    }

    for token in raw_tokens:
        if any(ch.isdigit() for ch in token):
            content_terms.append(token)
            continue
        low = token.lower()
        if low in {"doi", "pmid", "title", "paper", "article"}:
            continue
        if low in content_keywords:
            content_terms.append(token)
            title_like_tokens.append(token)
            continue
        # Only infer author surname tokens when paired with a publication year
        # and not an all-caps acronym (e.g. MRI, CRISPR, RCT).
        is_titlecase_surname = (
            token[0].isupper()
            and not token.isupper()
            and len(token) >= 2
            and token.isascii()
        )
        if is_titlecase_surname and year_tokens and not author_tokens:
            author_tokens.append(token)
            continue
        title_like_tokens.append(token)

    if not author_tokens and year_tokens:
        author_tokens = [
            t
            for t in raw_tokens
            if t.lower() not in content_keywords
            and len(t) >= 2
            and not t.isupper()
            and not any(ch.isdigit() for ch in t)
        ][:1]

    return QuerySignals(
        doi=doi,
        zotero_key=zotero_key,
        citation_key=citation_key,
        author_tokens=_dedupe_keep_order(author_tokens),
        year_tokens=year_tokens,
        title_like_tokens=_dedupe_keep_order(title_like_tokens),
        content_terms=_dedupe_keep_order(content_terms),
    )


def build_query_plan(query: str, intent: str) -> dict:
    signals = classify_signals(query)
    query_class = "metadata_topic"

    if signals.doi or signals.zotero_key or signals.citation_key:
        query_class = "identifier_exact"
    elif signals.author_tokens and signals.year_tokens:
        query_class = "author_year" if len(signals.title_like_tokens) == 0 else "mixed_query"
    elif intent == "content":
        query_class = "content_term"
    elif signals.content_terms and not signals.author_tokens:
        query_class = "metadata_topic"

    query_rules: list[str] = []
    fallback_plan: list[dict] = []
    suggested_modes: list[dict] = []

    if query_class == "identifier_exact":
        identifier = signals.doi or signals.zotero_key or signals.citation_key or query.strip()
        primary = {"command": "paper-context", "args": {"key": identifier}}
        query_rules.append("Use exact identifiers directly with paper-context; do not rewrite them.")
        fallback_plan.append({"when": "not_found", "action": "fallback_to_paper_status"})
    elif intent == "evidence":
        query_class = "evidence_query"
        evidence_query = (
            " ".join(signals.content_terms or signals.title_like_tokens or tokenize(query)[:6]).strip() or query.strip()
        )
        primary = {"command": "search", "args": {"query": evidence_query, "limit": 10}}
        query_rules.extend(
            [
                "For evidence/parameter queries, start with metadata search then verify via OCR role index.",
                "When OCR role index exists, check index/role-index.json for body/caption/reference blocks.",
            ]
        )
        fallback_plan.extend(
            [
                {"when": "zero_results", "action": "fallback_to_content_retrieve"},
                {"when": "results_found", "action": "check_ocr_evidence_layer"},
            ]
        )
        suggested_modes = [
            {
                "mode": "ocr_evidence_layer",
                "description": "Check OCR role-index for exact evidence blocks.",
            },
            {
                "mode": "metadata_narrow",
                "description": "Narrow by domain/year/author for targeted verification.",
            },
            {
                "mode": "read_fulltext",
                "description": "Read structured fulltext for evidence context.",
            },
        ]
    elif intent == "content":
        # Strong metadata signals override content intent — route to search for precision
        if signals.author_tokens and signals.year_tokens:
            query_class = "mixed_query"
            primary = {
                "command": "search",
                "args": {
                    "query": signals.author_tokens[0],
                    "year_from": min(signals.year_tokens),
                    "year_to": max(signals.year_tokens),
                    "limit": 10,
                },
            }
            query_rules = [
                "Content query with author+year signals: use metadata search first for precision.",
                "When author and year are known, do not mix title words into the first-pass query.",
            ]
            fallback_plan = [
                {"when": "zero_results", "action": "content_retrieve_fallback"},
                {"when": "multiple_results", "action": "visually_narrow_with_title_terms"},
            ]
        else:
            content_query = query.strip()
            primary = {"command": "retrieve", "args": {"query": content_query, "limit": 30, "deep": True}}
            query_rules = [
                "For content-only queries, start with retrieve --deep (hybrid BM25+vec0) for fulltext semantic search.",
                "Use content-bearing terms, parameters, and method phrases as they would appear in fulltext.",
            ]
            fallback_plan = [
                {"when": "retrieve_unavailable", "action": "metadata_search_fallback"},
                {"when": "zero_results", "action": "metadata_search_fallback"},
            ]
    elif signals.author_tokens and signals.year_tokens:
        primary = {
            "command": "search",
            "args": {
                "query": signals.author_tokens[0],
                "year_from": min(signals.year_tokens),
                "year_to": max(signals.year_tokens),
                "limit": 10,
            },
        }
        query_rules.extend(
            [
                "For metadata search, prefer author and year over mixed natural-language query strings.",
                "When author and year are known, do not include title words in the first-pass search query.",
            ]
        )
        fallback_plan.extend(
            [
                {"when": "zero_results", "action": "report_noncanonical_query_risk"},
                {"when": "multiple_results", "action": "visually_narrow_with_title_terms"},
            ]
        )
    else:
        topic_query = " ".join(signals.title_like_tokens or tokenize(query)[:6]).strip() or query.strip()
        primary = {"command": "search", "args": {"query": topic_query, "limit": 30}}
        query_rules.extend(
            [
                "Use short metadata-facing terms for search: title keywords, author names, domain, or collection.",
                "Do not treat search as semantic fulltext discovery.",
            ]
        )
        fallback_plan.extend(
            [
                {"when": "zero_results", "action": "report_metadata_miss_not_library_absence"},
                {"when": "large_result_set", "action": "narrow_by_domain_year_or_author"},
            ]
        )

    # Build identifier info for resolution-aware output
    identifier = {"type": None, "value": None, "resolved": False}
    if signals.doi:
        identifier = {"type": "doi", "value": signals.doi, "resolved": False}
    elif signals.zotero_key:
        identifier = {"type": "zotero_key", "value": signals.zotero_key, "resolved": False}
    elif signals.citation_key:
        identifier = {"type": "citation_key", "value": signals.citation_key, "resolved": False}
    fallback = None
    if intent == "discover":
        fallback = {"command": "retrieve", "mode": "content", "triggers": ["zero_results", "no_direct_answer"]}
    elif intent == "content":
        fallback = {"command": "search", "mode": "evidence", "triggers": ["zero_results", "no_direct_answer"]}
    # locate has no fallback

    return {
        "intent": intent,
        "query": query,
        "query_class": query_class,
        "scope": "library",
        "paper_key": None,
        "identifier": identifier,
        "primary": primary,
        "fallback": fallback,
        "query_rules": query_rules,
        "fallback_plan": fallback_plan,
        "suggested_modes": suggested_modes,
    }


def enrich_query_plan_with_runtime(plan: dict, vault: Path) -> dict:
    """Add runtime state and resolve identifier to paper scope."""
    from paperforge.embedding import get_embed_status
    from paperforge.memory.db import get_connection, get_memory_db_path
    from paperforge.memory.query import lookup_paper

    embed = get_embed_status(vault)
    retrieve_available = bool(embed.get("healthy", True) and embed.get("db_exists") and embed.get("valid_total_chunks", 0) > 0)
    ocr_evidence_available = False
    try:
        from paperforge.config import fallback_paperforge_dir, paperforge_paths

        try:
            ocr_root = paperforge_paths(vault)["ocr"]
        except Exception:
            ocr_root = fallback_paperforge_dir(vault) / "ocr"
        if ocr_root.exists():
            ocr_evidence_available = any(
                (paper_dir / "index" / "role-index.json").exists()
                for paper_dir in ocr_root.iterdir()
                if paper_dir.is_dir()
            )
    except Exception:
        pass

    plan["runtime"] = {
        "retrieve_available": retrieve_available,
        "vector_status": {
            "db_exists": embed.get("db_exists", False),
            "chunk_count": embed.get("chunk_count", 0),
            "total_chunks": embed.get("total_chunks", 0),
            "healthy": embed.get("healthy", True),
        },
        "ocr_evidence_available": ocr_evidence_available,
    }

    # Try to resolve identifier to a specific paper
    ident = plan.get("identifier", {})
    if ident.get("value") and not ident.get("resolved"):
        id_val = ident["value"]
        db_path = get_memory_db_path(vault)
        if db_path.exists():
            try:
                from paperforge.memory.db import open_live_reader

                with open_live_reader(vault, db_path) as conn:
                    matches = lookup_paper(conn, id_val)
                    if matches and len(matches) == 1:
                        pk = matches[0]["zotero_key"]
                        plan["scope"] = "paper"
                        plan["paper_key"] = pk
                        plan["identifier"]["resolved"] = True
                        if plan["intent"] == "content":
                            plan["primary"] = {"command": "retrieve", "args": {"paper": pk}}
                            plan["fallback"] = None
                        elif plan["intent"] == "locate":
                            plan["primary"] = {"command": "paper-context", "args": {"key": pk}}
                    else:
                        # Identifier detected but not resolved → use exact search
                        plan["primary"] = {"command": "search", "args": {"query": ident["value"], "limit": 10}}
                        plan["fallback"] = None
            except Exception:
                pass

    if plan["intent"] == "content" and not retrieve_available:
        plan["runtime"]["retrieve_unavailable"] = True

    return plan

def _assess_scope(items: list[dict], signals: dict) -> dict:
    matched_items = items
    source = "library"
    label = "full library"

    title_terms = [str(t) for t in signals.get("title_like_tokens", [])]
    content_terms = [str(t) for t in signals.get("content_terms", [])]
    query_terms = title_terms + content_terms

    domain_counts: dict[str, int] = {}
    collection_counts: dict[str, int] = {}
    for entry in items:
        domain = entry.get("domain", "")
        if domain:
            domain_counts[domain] = domain_counts.get(domain, 0) + 1
        for collection in entry.get("collections", []) or []:
            if isinstance(collection, str) and collection:
                collection_counts[collection] = collection_counts.get(collection, 0) + 1

    normalized_terms = [str(t).strip().lower() for t in query_terms if str(t).strip()]
    matched_domain = next(
        (
            d
            for d in domain_counts
            if any(str(d).strip().lower() == token or token in str(d).strip().lower() for token in normalized_terms)
        ),
        None,
    )
    if matched_domain:
        matched_items = [entry for entry in items if entry.get("domain") == matched_domain]
        source = "domain"
        label = matched_domain
    else:
        matched_collection = next(
            (
                c
                for c in collection_counts
                if any(
                    str(c).strip().lower() == token
                    or token in str(c).strip().lower()
                    or any(part.strip().lower() == token for part in str(c).split("/"))
                    for token in normalized_terms
                )
            ),
            None,
        )
        if matched_collection:
            matched_items = [
                entry
                for entry in items
                if any(
                    isinstance(col, str) and col.startswith(matched_collection)
                    for col in entry.get("collections", []) or []
                )
            ]
            source = "collection"
            label = matched_collection

    estimated = len(matched_items)
    fulltext_ready = sum(
        1
        for entry in matched_items
        if entry.get("lifecycle") in {"fulltext_ready", "deep_read_done", "ai_context_ready"}
    )

    if estimated <= 20:
        recommended_mode = "rg_now"
    elif estimated <= 60:
        recommended_mode = "rg_with_warning"
    else:
        recommended_mode = "ask_user_before_broad_grep"

    return {
        "source": source,
        "label": label,
        "estimated_paper_count": estimated,
        "fulltext_ready_count": fulltext_ready,
        "recommended_mode": recommended_mode,
    }


def _suggest_content_fallback_modes(scope: dict) -> list[dict]:
    source = scope.get("source", "library")
    label = scope.get("label", "current scope")
    modes = [
        {
            "mode": "fulltext_rg_or_grep",
            "description": f"Run literal fulltext search within {label} ({source}) for exact verification.",
        },
        {
            "mode": "metadata_narrow_then_fulltext",
            "description": "Use metadata search to narrow candidate papers first, then run fulltext verification.",
        },
    ]
    if scope.get("recommended_mode") == "ask_user_before_broad_grep":
        modes.insert(
            0,
            {
                "mode": "ask_for_scope_limit",
                "description": "Ask the user to limit collection, domain, or year before broad fulltext search.",
            },
        )
    return modes
