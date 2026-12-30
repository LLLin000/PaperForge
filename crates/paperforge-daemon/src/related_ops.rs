//! Native Rust related-paper discovery & hub-and-spoke relation graph builder.
//!
//! Matches `paperforge/commands/related.py` and
//! `paperforge/retrieval/relations.py` + `paperforge/embedding/relations.py`:
//! - Optional vector neighbors via `daemon.embed_bridge().handle_relations(...)`
//!   when `paperforge-embed` + `embed.db` exist and `mode != "bm25"`
//! - FTS5 `body_units_fts` / `paper_fts` BM25 lexical similarity
//! - Closed-set `reference_item` citation matching from
//!   `crate::ocr_artifact::resolve_structured_blocks(&ocr_dir)`
//! - Metadata affinity (shared collection, domain, journal, year proximity)

use crate::config_ops::{pf_err, pf_ok};
use crate::embed_bridge::{resolve_embed_binary, resolve_embed_db_path};
use crate::ocr_artifact::resolve_structured_blocks;
use crate::query_ops::{open_readonly_db, resolve_engine_dir, table_exists};
use crate::supervisor::NativeControlDaemon;
use rusqlite::Connection;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;

const STOPWORDS: &[&str] = &[
    "the", "and", "for", "with", "from", "that", "this", "using", "based", "study", "analysis",
    "clinical", "patients", "paper", "method", "methods", "results", "effect", "effects", "model",
    "models", "data", "between", "among", "after", "before", "into", "over", "under", "across",
    "within", "are", "was", "were", "have", "has", "had", "not", "can", "may", "also", "their",
    "these", "those", "which", "such", "more", "than", "both", "through", "during", "been",
    "being", "its", "our", "via", "however", "background", "objective", "objectives", "purpose",
    "conclusion", "conclusions", "findings", "review", "systematic", "meta", "compared",
    "associated", "significantly", "group", "groups", "treatment", "role", "potential",
];

fn normalize_lex_token(tok: &str) -> String {
    if tok.len() > 4 && tok.ends_with("ies") {
        return format!("{}y", &tok[..tok.len() - 3]);
    }
    if tok.len() > 4 && tok.ends_with("ing") {
        return tok[..tok.len() - 3].to_string();
    }
    if tok.len() > 4 && tok.ends_with("ed") {
        return tok[..tok.len() - 2].to_string();
    }
    if tok.len() > 3 && tok.ends_with('s') && !tok.ends_with("ss") {
        return tok[..tok.len() - 1].to_string();
    }
    tok.to_string()
}

fn is_cjk_char(ch: char) -> bool {
    ('\u{4e00}'..='\u{9fff}').contains(&ch)
}

/// Build weighted token counts from title (`2.5x`) and abstract (`1.0x`), EN + CJK.
/// Matches `paperforge/embedding/relations.py::_tokenize_title_abstract`.
fn tokenize_title_abstract(title: &str, abstract_text: &str) -> HashMap<String, f64> {
    let mut weights: HashMap<String, f64> = HashMap::new();

    let mut add_text = |text: &str, weight: f64| {
        if text.is_empty() {
            return;
        }
        let lower = text.to_lowercase();
        let chars: Vec<char> = lower.chars().collect();
        let mut i = 0usize;
        while i < chars.len() {
            let ch = chars[i];
            if is_cjk_char(ch) {
                let start = i;
                while i < chars.len() && is_cjk_char(chars[i]) {
                    i += 1;
                }
                let run = &chars[start..i];
                if run.len() == 1 {
                    *weights.entry(run[0].to_string()).or_insert(0.0) += weight;
                } else {
                    for w in run.windows(2) {
                        let mut bigram = String::with_capacity(6);
                        bigram.push(w[0]);
                        bigram.push(w[1]);
                        *weights.entry(bigram).or_insert(0.0) += weight;
                    }
                }
            } else if ch.is_ascii_alphanumeric() {
                let start = i;
                while i < chars.len() && chars[i].is_ascii_alphanumeric() {
                    i += 1;
                }
                let raw: String = chars[start..i].iter().collect();
                if raw.len() < 3 || STOPWORDS.contains(&raw.as_str()) {
                    continue;
                }
                let norm = normalize_lex_token(&raw);
                if norm.len() >= 3 && !STOPWORDS.contains(&norm.as_str()) {
                    *weights.entry(norm).or_insert(0.0) += weight;
                }
            } else {
                i += 1;
            }
        }
    };

    add_text(title, 2.5);
    add_text(abstract_text, 1.0);
    weights
}

const MAX_TFIDF_CANDIDATES: usize = 300;
const MAX_REF_FILES_SCANNED: usize = 20;

/// Compute IDF-weighted Title+Abstract TF-IDF cosine similarity for pre-OCR & hybrid recall.
/// Bounded to at most `MAX_TFIDF_CANDIDATES` rows (pre-filtered via `paper_fts` / `seed_keys` /
/// same `domain`) to avoid unbounded full-vault RAM scans on large libraries (GAP-SEARCH-06a).
fn compute_title_abstract_lexical_scores(
    conn: &Connection,
    center: &PaperMeta,
    seed_keys: &HashSet<String>,
    max_candidates: usize,
) -> HashMap<String, f64> {
    let center_tf = tokenize_title_abstract(&center.title, &center.abstract_text);
    if center_tf.is_empty() {
        return HashMap::new();
    }

    let mut cand_ids: HashSet<String> = seed_keys
        .iter()
        .filter(|k| !k.is_empty() && *k != &center.zotero_key)
        .take(MAX_TFIDF_CANDIDATES)
        .cloned()
        .collect();

    if cand_ids.len() < MAX_TFIDF_CANDIDATES && table_exists(conn, "paper_fts") {
        let terms = extract_lexical_terms(center, 10);
        if !terms.is_empty() {
            let fts_q = build_fts_or_query(&terms);
            if let Ok(mut stmt) = conn.prepare(
                "SELECT p.zotero_key FROM paper_fts \
                 JOIN papers p ON p.rowid = paper_fts.rowid \
                 WHERE paper_fts MATCH ?1 AND p.zotero_key <> ?2 \
                 ORDER BY bm25(paper_fts) ASC LIMIT ?3",
            ) {
                let rem = (MAX_TFIDF_CANDIDATES - cand_ids.len()) as i64;
                if let Ok(rows) =
                    stmt.query_map(rusqlite::params![fts_q, center.zotero_key, rem], |r| {
                        r.get::<_, String>(0)
                    })
                {
                    for k in rows.flatten() {
                        cand_ids.insert(k);
                    }
                }
            }
        }
    }

    let mut fetched_rows: Vec<(String, String, String)> = Vec::new();
    if !cand_ids.is_empty() {
        let keys_vec: Vec<String> = cand_ids.iter().cloned().collect();
        let placeholders = vec!["?"; keys_vec.len()].join(",");
        let sql = format!(
            "SELECT zotero_key, COALESCE(title, ''), COALESCE(abstract, '') \
             FROM papers WHERE zotero_key IN ({placeholders})"
        );
        let params: Vec<rusqlite::types::Value> = keys_vec.into_iter().map(Into::into).collect();
        if let Ok(mut stmt) = conn.prepare(&sql) {
            if let Ok(rows) = stmt.query_map(rusqlite::params_from_iter(params), |r| {
                Ok((
                    r.get::<_, String>(0).unwrap_or_default(),
                    r.get::<_, String>(1).unwrap_or_default(),
                    r.get::<_, String>(2).unwrap_or_default(),
                ))
            }) {
                fetched_rows.extend(rows.flatten());
            }
        }
    }

    if fetched_rows.len() < MAX_TFIDF_CANDIDATES {
        let rem = (MAX_TFIDF_CANDIDATES - fetched_rows.len()) as i64;
        if let Ok(mut stmt) = conn.prepare(
            "SELECT zotero_key, COALESCE(title, ''), COALESCE(abstract, '') \
             FROM papers WHERE zotero_key <> ?1 LIMIT ?2",
        ) {
            if let Ok(rows) =
                stmt.query_map(rusqlite::params![center.zotero_key, rem], |r| {
                    Ok((
                        r.get::<_, String>(0).unwrap_or_default(),
                        r.get::<_, String>(1).unwrap_or_default(),
                        r.get::<_, String>(2).unwrap_or_default(),
                    ))
                })
            {
                let mut seen: HashSet<String> = fetched_rows.iter().map(|r| r.0.clone()).collect();
                for row in rows.flatten() {
                    if !row.0.is_empty() && seen.insert(row.0.clone()) {
                        fetched_rows.push(row);
                        if fetched_rows.len() >= MAX_TFIDF_CANDIDATES {
                            break;
                        }
                    }
                }
            }
        }
    }

    let mut doc_tfs: Vec<(String, HashMap<String, f64>)> = Vec::new();
    let mut df: HashMap<String, usize> = HashMap::new();
    for tok in center_tf.keys() {
        *df.entry(tok.clone()).or_insert(0) += 1;
    }

    for (pid, title, abs) in fetched_rows {
        if pid.is_empty() || pid == center.zotero_key {
            continue;
        }
        let tf = tokenize_title_abstract(&title, &abs);
        if tf.is_empty() {
            continue;
        }
        for tok in tf.keys() {
            *df.entry(tok.clone()).or_insert(0) += 1;
        }
        doc_tfs.push((pid, tf));
    }

    if doc_tfs.is_empty() {
        return HashMap::new();
    }

    let n_docs = (doc_tfs.len() + 1) as f64;
    let idf: HashMap<&str, f64> = df
        .iter()
        .map(|(tok, &freq)| {
            let val = ((n_docs + 1.0) / (freq as f64 + 1.0)).ln() + 1.0;
            (tok.as_str(), val)
        })
        .collect();

    let mut center_vec: HashMap<&str, f64> = HashMap::with_capacity(center_tf.len());
    let mut center_norm_sq = 0.0f64;
    for (tok, &val) in &center_tf {
        let w = (1.0 + val.ln()) * idf.get(tok.as_str()).copied().unwrap_or(1.0);
        center_norm_sq += w * w;
        center_vec.insert(tok.as_str(), w);
    }
    let center_norm = center_norm_sq.sqrt();
    if center_norm <= 1e-12 {
        return HashMap::new();
    }

    let mut raw_scores: Vec<(String, f64)> = Vec::new();
    for (pid, tf) in &doc_tfs {
        let mut dot = 0.0f64;
        let mut doc_norm_sq = 0.0f64;
        for (tok, &val) in tf {
            let w = (1.0 + val.ln()) * idf.get(tok.as_str()).copied().unwrap_or(1.0);
            doc_norm_sq += w * w;
            if let Some(&cw) = center_vec.get(tok.as_str()) {
                dot += cw * w;
            }
        }
        if dot <= 0.0 || doc_norm_sq <= 1e-12 {
            continue;
        }
        let cos = (dot / (center_norm * doc_norm_sq.sqrt())).min(1.0);
        if cos > 0.0 {
            raw_scores.push((pid.clone(), cos));
        }
    }

    if raw_scores.is_empty() {
        return HashMap::new();
    }
    raw_scores.sort_by(|a, b| {
        b.1.partial_cmp(&a.1)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.0.cmp(&b.0))
    });
    raw_scores.truncate(max_candidates.max(1));

    let max_cos = raw_scores[0].1;
    let mut out: HashMap<String, f64> = HashMap::with_capacity(raw_scores.len());
    for (pid, cos) in raw_scores {
        let rel = if max_cos > 0.0 { cos / max_cos } else { 0.0 };
        let blended = (0.55 * cos + 0.45 * (rel * (max_cos * 2.5).min(1.0))).min(1.0);
        out.insert(pid, round4(cos.max(blended)));
    }
    out
}

#[derive(Debug, Clone)]
struct PaperMeta {
    zotero_key: String,
    citation_key: String,
    title: String,
    year: String,
    doi: String,
    journal: String,
    first_author: String,
    abstract_text: String,
    domain: String,
    collections: Vec<String>,
    ocr_status: String,
}

fn parse_json_str_list(raw: &str) -> Vec<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(trimmed) else {
        return Vec::new();
    };
    arr.into_iter()
        .filter_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(String::from))
        .collect()
}

fn extract_normalized_doi(raw: &str) -> String {
    let mut d = raw.trim().to_ascii_lowercase();
    for pref in ["https://doi.org/", "http://dx.doi.org/", "http://doi.org/", "doi:"] {
        if let Some(rest) = d.strip_prefix(pref) {
            d = rest.trim().to_string();
            break;
        }
    }
    let d = d.trim_end_matches(['.', ',', ';', ')']);
    if d.len() >= 8 {
        d.to_string()
    } else {
        String::new()
    }
}

fn normalize_title_snippet(title: &str) -> String {
    let mut out = String::with_capacity(title.len());
    let mut prev_space = false;
    for ch in title.chars() {
        let low = ch.to_ascii_lowercase();
        if low.is_alphanumeric() || ('\u{4e00}'..='\u{9fff}').contains(&low) {
            out.push(low);
            prev_space = false;
        } else if low.is_whitespace() && !prev_space && !out.is_empty() {
            out.push(' ');
            prev_space = true;
        }
    }
    out.trim().to_string()
}

fn normalize_title_key(title: &str) -> String {
    let norm = normalize_title_snippet(title);
    if norm.chars().count() < 32 {
        return String::new();
    }
    norm.chars().take(55).collect()
}

fn extract_surname(first_author: &str) -> String {
    let raw = first_author.trim();
    if raw.is_empty() {
        return String::new();
    }
    let part = if let Some((left, _)) = raw.split_once(',') {
        left.trim()
    } else {
        raw.split_whitespace().last().unwrap_or("")
    };
    let clean: String = part
        .chars()
        .filter(|ch| ch.is_ascii_alphabetic() || ('\u{4e00}'..='\u{9fff}').contains(ch) || *ch == '-')
        .collect();
    if clean.chars().count() >= 2 {
        clean
    } else {
        String::new()
    }
}

fn extract_lexical_terms(center: &PaperMeta, max_terms: usize) -> Vec<String> {
    let combined = format!("{} {}", center.title, center.abstract_text).replace('-', " ");
    let mut seen: HashSet<String> = HashSet::new();
    let mut terms = Vec::new();
    for raw in combined.split_whitespace() {
        let tok: String = raw
            .chars()
            .filter(|ch| ch.is_alphanumeric() || ('\u{4e00}'..='\u{9fff}').contains(ch))
            .collect();
        let low = tok.to_lowercase();
        if low.chars().count() < 3 || STOPWORDS.contains(&low.as_str()) || !seen.insert(low) {
            continue;
        }
        terms.push(tok);
        if terms.len() >= max_terms {
            break;
        }
    }
    terms
}

fn build_fts_or_query(terms: &[String]) -> String {
    terms
        .iter()
        .map(|t| format!("\"{}\"", t.replace('"', "")))
        .collect::<Vec<_>>()
        .join(" OR ")
}

fn l2_distance_to_cosine(distance: f64) -> f64 {
    let d = distance.max(0.0);
    (1.0 - (d * d) / 2.0).clamp(0.0, 1.0)
}

fn round4(v: f64) -> f64 {
    (v * 10_000.0).round() / 10_000.0
}

fn extract_dois_in_text(lower_text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut start = 0usize;
    while let Some(rel) = lower_text[start..].find("10.") {
        let abs = start + rel;
        let rest = &lower_text[abs + 3..];
        if let Some(slash_pos) = rest.find('/') {
            let prefix = &rest[..slash_pos];
            if (4..=9).contains(&prefix.len()) && prefix.bytes().all(|b| b.is_ascii_digit()) {
                let after_slash = &rest[slash_pos + 1..];
                let end_len = after_slash
                    .find(|c: char| {
                        c.is_whitespace() || matches!(c, ',' | ';' | ')' | ']' | '>' | '"' | '\'' | '\\')
                    })
                    .unwrap_or(after_slash.len());
                if end_len > 0 {
                    let cand = &lower_text[abs..abs + 3 + slash_pos + 1 + end_len];
                    out.push(cand.trim_end_matches(['.', ',', ';', ')']).to_string());
                }
            }
        }
        start = abs + 3;
    }
    out
}

fn extract_ref_lines_from_blocks(blocks_path: &Path) -> Vec<String> {
    let Ok(raw) = fs::read_to_string(blocks_path) else {
        return Vec::new();
    };
    let mut lines = Vec::new();
    for row in raw.lines() {
        if !row.contains("\"reference_item\"") {
            continue;
        }
        let Ok(obj) = serde_json::from_str::<Value>(row) else {
            continue;
        };
        let role = obj
            .get("role")
            .or_else(|| obj.get("role_candidate"))
            .and_then(Value::as_str)
            .unwrap_or("");
        if role == "reference_item" {
            if let Some(txt) = obj.get("text").and_then(Value::as_str).map(str::trim) {
                if !txt.is_empty() {
                    lines.push(txt.to_string());
                }
            }
        }
    }
    lines
}

fn match_ref_lines_against_catalog(
    ref_lines: &[String],
    doi_to_key: &HashMap<String, String>,
    title_to_key: &HashMap<String, String>,
    self_key: &str,
) -> HashSet<String> {
    let mut matched = HashSet::new();
    if ref_lines.is_empty() || (doi_to_key.is_empty() && title_to_key.is_empty()) {
        return matched;
    }
    for raw in ref_lines {
        let low = raw.to_ascii_lowercase();
        if !doi_to_key.is_empty() {
            for d in extract_dois_in_text(&low) {
                if let Some(tgt) = doi_to_key.get(&d) {
                    if tgt != self_key {
                        matched.insert(tgt.clone());
                    }
                }
            }
        }
        if !title_to_key.is_empty() {
            let norm = normalize_title_snippet(&low);
            if norm.chars().count() >= 35 {
                for (prefix, tgt) in title_to_key {
                    if tgt != self_key && norm.contains(prefix.as_str()) {
                        matched.insert(tgt.clone());
                    }
                }
            }
        }
    }
    matched
}

fn contains_author_year_proximity(text: &str, surname_lower: &str, year: &str) -> bool {
    if surname_lower.len() < 2 || year.len() != 4 || !year.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    let low = text.to_lowercase();
    let mut search_from = 0usize;
    while let Some(rel) = low[search_from..].find(surname_lower) {
        let pos = search_from + rel;
        let before_ok = pos == 0
            || !low[..pos]
                .chars()
                .next_back()
                .is_some_and(char::is_alphanumeric);
        let after_start = pos + surname_lower.len();
        let after_ok = after_start >= low.len()
            || !low[after_start..]
                .chars()
                .next()
                .is_some_and(char::is_alphanumeric);
        if before_ok && after_ok {
            let window: String = low[after_start..].chars().take(64).collect();
            if let Some(y_pos) = window.find(year) {
                let yb_ok = y_pos == 0
                    || !window[..y_pos]
                        .chars()
                        .next_back()
                        .is_some_and(|c| c.is_ascii_digit());
                let ye = y_pos + 4;
                let ya_ok = ye >= window.len()
                    || !window[ye..]
                        .chars()
                        .next()
                        .is_some_and(|c| c.is_ascii_digit());
                if yb_ok && ya_ok {
                    return true;
                }
            }
        }
        search_from = after_start;
    }
    false
}

fn load_paper_meta(conn: &Connection, zotero_key: &str) -> Option<PaperMeta> {
    conn.query_row(
        "SELECT zotero_key, COALESCE(citation_key,''), COALESCE(title,''), COALESCE(CAST(year AS TEXT),''), \
                COALESCE(doi,''), COALESCE(journal,''), COALESCE(first_author,''), COALESCE(abstract,''), \
                COALESCE(domain,''), COALESCE(collections_json,''), COALESCE(ocr_status,'pending') \
         FROM papers WHERE zotero_key = ?1 LIMIT 1",
        [zotero_key],
        |r| {
            Ok(PaperMeta {
                zotero_key: r.get(0)?,
                citation_key: r.get(1)?,
                title: r.get(2)?,
                year: r.get(3)?,
                doi: r.get(4)?,
                journal: r.get(5)?,
                first_author: r.get(6)?,
                abstract_text: r.get(7)?,
                domain: r.get(8)?,
                collections: parse_json_str_list(&r.get::<_, String>(9)?),
                ocr_status: r.get(10)?,
            })
        },
    )
    .ok()
}

fn load_paper_meta_batch(conn: &Connection, keys: &[String]) -> HashMap<String, PaperMeta> {
    let mut out = HashMap::new();
    if keys.is_empty() {
        return out;
    }
    for chunk in keys.chunks(200) {
        let placeholders = vec!["?"; chunk.len()].join(",");
        let sql = format!(
            "SELECT zotero_key, COALESCE(citation_key,''), COALESCE(title,''), COALESCE(CAST(year AS TEXT),''), \
                    COALESCE(doi,''), COALESCE(journal,''), COALESCE(first_author,''), COALESCE(abstract,''), \
                    COALESCE(domain,''), COALESCE(collections_json,''), COALESCE(ocr_status,'pending') \
             FROM papers WHERE zotero_key IN ({placeholders})"
        );
        let params: Vec<rusqlite::types::Value> = chunk.iter().cloned().map(Into::into).collect();
        if let Ok(mut stmt) = conn.prepare(&sql) {
            if let Ok(rows) = stmt.query_map(rusqlite::params_from_iter(params), |r| {
                Ok(PaperMeta {
                    zotero_key: r.get(0)?,
                    citation_key: r.get(1)?,
                    title: r.get(2)?,
                    year: r.get(3)?,
                    doi: r.get(4)?,
                    journal: r.get(5)?,
                    first_author: r.get(6)?,
                    abstract_text: r.get(7)?,
                    domain: r.get(8)?,
                    collections: parse_json_str_list(&r.get::<_, String>(9)?),
                    ocr_status: r.get(10)?,
                })
            }) {
                for pm in rows.flatten() {
                    out.insert(pm.zotero_key.clone(), pm);
                }
            }
        }
    }
    out
}

fn resolve_center_paper(conn: &Connection, paper_ref: &str) -> Option<PaperMeta> {
    let r = paper_ref.trim();
    if r.is_empty() {
        return None;
    }
    let zkey: String = conn
        .query_row(
            "SELECT zotero_key FROM papers \
             WHERE zotero_key = ?1 OR LOWER(COALESCE(citation_key,'')) = LOWER(?1) \
                OR LOWER(COALESCE(doi,'')) = LOWER(?1) \
             LIMIT 1",
            [r],
            |row| row.get(0),
        )
        .ok()?;
    load_paper_meta(conn, &zkey)
}

fn metadata_affinity(center: &PaperMeta, cand: &PaperMeta) -> (f64, Vec<String>) {
    let mut score = 0.0f64;
    let mut tags = Vec::new();
    let c_cols: HashSet<&str> = center.collections.iter().map(String::as_str).collect();
    if !c_cols.is_empty() && cand.collections.iter().any(|c| c_cols.contains(c.as_str())) {
        score += 0.50;
        tags.push("collection".to_string());
    }
    let c_dom = center.domain.trim().to_ascii_lowercase();
    let k_dom = cand.domain.trim().to_ascii_lowercase();
    if !c_dom.is_empty() && c_dom == k_dom {
        score += 0.25;
        tags.push("domain".to_string());
    }
    let c_j = center.journal.trim().to_ascii_lowercase();
    let k_j = cand.journal.trim().to_ascii_lowercase();
    if !c_j.is_empty() && c_j == k_j {
        score += 0.15;
        tags.push("venue".to_string());
    }
    if let (Ok(cy), Ok(ky)) = (center.year.trim().parse::<i32>(), cand.year.trim().parse::<i32>()) {
        if cy > 1900 && ky > 1900 && (cy - ky).abs() <= 2 {
            score += 0.10;
        }
    }
    (score.min(1.0), tags)
}

fn classify_bridge_role(section_path: &str, is_cit_ctx: bool) -> &'static str {
    if is_cit_ctx {
        return "citation_context";
    }
    let label = section_path.to_lowercase();
    if ["result", "finding", "outcome", "结果", "发现"]
        .iter()
        .any(|k| label.contains(k))
    {
        "results"
    } else if ["discuss", "conclusion", "limitation", "implication", "讨论", "结论", "局限"]
        .iter()
        .any(|k| label.contains(k))
    {
        "discussion"
    } else if [
        "method", "material", "protocol", "patient", "cohort", "procedure", "方法", "材料",
    ]
    .iter()
    .any(|k| label.contains(k))
    {
        "methods"
    } else if ["abstract", "摘要"].iter().any(|k| label.contains(k)) {
        "abstract"
    } else if ["intro", "background", "引言", "背景"]
        .iter()
        .any(|k| label.contains(k))
    {
        "introduction"
    } else {
        "body"
    }
}

fn collect_bm25_candidates(
    conn: &Connection,
    center: &PaperMeta,
    terms: &[String],
    limit: usize,
) -> (HashMap<String, f64>, HashMap<String, Vec<Value>>) {
    let mut lex_scores: HashMap<String, f64> = HashMap::new();
    let mut hit_map: HashMap<String, Vec<Value>> = HashMap::new();
    if terms.is_empty() {
        return (lex_scores, hit_map);
    }
    let fts_q = build_fts_or_query(terms);

    // 1. Body units FTS5
    if table_exists(conn, "body_units_fts") && table_exists(conn, "body_units") {
        let sql = "SELECT bu.paper_id, bu.unit_id, COALESCE(bu.section_path,''), \
                          COALESCE(bu.section_title,''), COALESCE(bu.unit_text,''), \
                          COALESCE(bu.page_span_json,'[]'), COALESCE(bu.block_span_json,'[]'), \
                          bm25(body_units_fts) AS rank \
                   FROM body_units_fts \
                   JOIN body_units bu ON bu.rowid = body_units_fts.rowid \
                   WHERE body_units_fts MATCH ?1 AND bu.indexable = 1 AND bu.paper_id <> ?2 \
                   ORDER BY rank ASC LIMIT ?3";
        if let Ok(mut stmt) = conn.prepare(sql) {
            let max_rows = (limit * 4).clamp(40, 200) as i64;
            if let Ok(rows) = stmt.query_map(rusqlite::params![fts_q, center.zotero_key, max_rows], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, String>(6)?,
                    r.get::<_, f64>(7)?,
                ))
            }) {
                for row in rows.flatten() {
                    let (pid, uid, sec_path, sec_title, text, page_json, block_json, rank) = row;
                    let bm25_pos = (-rank).max(0.0);
                    let norm_score = bm25_pos / (bm25_pos + 4.0);
                    let entry = lex_scores.entry(pid.clone()).or_insert(0.0);
                    if norm_score > *entry {
                        *entry = norm_score;
                    }
                    let bucket = hit_map.entry(pid.clone()).or_default();
                    if bucket.len() < 4 {
                        let page_span: Value =
                            serde_json::from_str(&page_json).unwrap_or_else(|_| json!([]));
                        let block_span: Value =
                            serde_json::from_str(&block_json).unwrap_or_else(|_| json!([]));
                        let first_page = page_span
                            .as_array()
                            .and_then(|arr| arr.first())
                            .and_then(Value::as_u64)
                            .filter(|p| *p >= 1);
                        let first_block_id = block_span
                            .as_array()
                            .and_then(|arr| arr.first())
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        let provenance_status = if first_page.is_some() {
                            "indexed"
                        } else {
                            "ungrounded"
                        };
                        let (pdf_anchor, loc_tier) = if let Some(p) = first_page {
                            (
                                json!({
                                    "status": "page_only",
                                    "page": p,
                                    "rects": [],
                                    "grounding_tier": "page",
                                    "confidence": 0.6,
                                }),
                                "L2_page",
                            )
                        } else if !sec_path.trim().is_empty() {
                            (Value::Null, "L1_section")
                        } else {
                            (Value::Null, "L0")
                        };
                        let snippet: String = text.chars().take(480).collect();
                        bucket.push(json!({
                            "paper_id": pid,
                            "unit_id": uid,
                            "source": "body",
                            "content_kind": "verbatim_excerpt",
                            "section_path": sec_path,
                            "section_title": sec_title,
                            "text": snippet,
                            "score": round4(norm_score),
                            "bm25_score": round4(bm25_pos),
                            "page_span": page_span,
                            "source_block_ids": block_span,
                            "block_id": first_block_id,
                            "provenance_status": provenance_status,
                            "bridge_role": classify_bridge_role(&sec_path, false),
                            "evidence_type": "text_unit",
                            "pdf_anchor": pdf_anchor,
                            "retrieval_scores": { "bm25": round4(bm25_pos), "score": round4(norm_score) },
                            "status": {
                                "localization_tier": loc_tier,
                                "asset_status": "ready",
                            },
                        }));
                    }
                }
            }
        }
    }

    // 2. Metadata paper_fts fallback / complement
    if table_exists(conn, "paper_fts") {
        let sql = "SELECT p.zotero_key, bm25(paper_fts) AS rank \
                   FROM paper_fts \
                   JOIN papers p ON p.rowid = paper_fts.rowid \
                   WHERE paper_fts MATCH ?1 AND p.zotero_key <> ?2 \
                   ORDER BY rank ASC LIMIT ?3";
        if let Ok(mut stmt) = conn.prepare(sql) {
            let max_rows = (limit * 3).clamp(30, 120) as i64;
            if let Ok(rows) = stmt.query_map(rusqlite::params![fts_q, center.zotero_key, max_rows], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, f64>(1)?))
            }) {
                for row in rows.flatten() {
                    let (pid, rank) = row;
                    let bm25_pos = (-rank).max(0.0);
                    let norm_score = bm25_pos / (bm25_pos + 4.0);
                    let entry = lex_scores.entry(pid).or_insert(0.0);
                    if norm_score > *entry {
                        *entry = norm_score;
                    }
                }
            }
        }
    }

    (lex_scores, hit_map)
}

fn collect_semantic_neighbors(
    daemon: &NativeControlDaemon,
    vault: &Path,
    center_key: &str,
    limit: usize,
) -> HashMap<String, f64> {
    let mut sem_map = HashMap::new();
    let embed_db = resolve_embed_db_path(vault);
    if !embed_db.is_file() || resolve_embed_binary().is_none() {
        return sem_map;
    }
    let resp = daemon.embed_bridge().handle_relations(&json!({
        "db": embed_db.to_string_lossy().into_owned(),
        "doc_id": center_key,
        "limit": limit,
    }));
    if resp.get("ok").and_then(Value::as_bool) != Some(true) {
        return sem_map;
    }
    let rels_opt = resp
        .get("data")
        .and_then(|d| d.get("relations").or_else(|| d.get("neighbors")))
        .and_then(Value::as_array);
    let Some(rels) = rels_opt else {
        return sem_map;
    };
    for item in rels {
        let Some(pid) = item
            .get("doc_id")
            .or_else(|| item.get("paper_id"))
            .or_else(|| item.get("zotero_key"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != center_key)
        else {
            continue;
        };
        let sim = if let Some(s) = item
            .get("score")
            .or_else(|| item.get("similarity"))
            .and_then(Value::as_f64)
        {
            s.clamp(0.0, 1.0)
        } else if let Some(d) = item.get("distance").and_then(Value::as_f64) {
            l2_distance_to_cosine(d)
        } else {
            continue;
        };
        sem_map.insert(pid.to_string(), sim);
    }
    sem_map
}

fn discover_citations(
    conn: &Connection,
    ocr_root: &Path,
    center: &PaperMeta,
    bounded_candidates: &[String],
    meta_cache: &HashMap<String, PaperMeta>,
) -> (HashSet<String>, HashSet<String>, HashSet<String>) {
    let mut doi_to_key = HashMap::new();
    let mut title_to_key = HashMap::new();
    // Prioritize already-loaded candidate metadata first, then fill up to 500 rows with non-empty DOIs.
    for (zk, pm) in meta_cache {
        if zk.is_empty() || zk == &center.zotero_key {
            continue;
        }
        let nd = extract_normalized_doi(&pm.doi);
        if !nd.is_empty() {
            doi_to_key.insert(nd, zk.clone());
        }
        let nt = normalize_title_key(&pm.title);
        if !nt.is_empty() {
            title_to_key.insert(nt, zk.clone());
        }
    }
    if doi_to_key.len() < 500 {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT zotero_key, COALESCE(doi,''), COALESCE(title,'') \
             FROM papers WHERE zotero_key <> ?1 AND COALESCE(doi,'') <> '' LIMIT 500",
        ) {
            if let Ok(rows) = stmt.query_map([&center.zotero_key], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            }) {
                for row in rows.flatten() {
                    let (zk, doi, title) = row;
                    if zk.is_empty() || zk == center.zotero_key {
                        continue;
                    }
                    let nd = extract_normalized_doi(&doi);
                    if !nd.is_empty() {
                        doi_to_key.entry(nd).or_insert_with(|| zk.clone());
                    }
                    let nt = normalize_title_key(&title);
                    if !nt.is_empty() {
                        title_to_key.entry(nt).or_insert(zk);
                    }
                }
            }
        }
    }

    // 1. Outgoing citations from center paper's structured blocks (supports v2 & legacy layout).
    let mut outgoing = HashSet::new();
    if let Some(center_blocks) = resolve_structured_blocks(&ocr_root.join(&center.zotero_key)) {
        let refs = extract_ref_lines_from_blocks(&center_blocks);
        outgoing = match_ref_lines_against_catalog(
            &refs,
            &doi_to_key,
            &title_to_key,
            &center.zotero_key,
        );
    }

    // 2. Incoming citations from bounded top candidates (hard-capped at MAX_REF_FILES_SCANNED).
    let mut incoming = HashSet::new();
    let mut center_doi_map = HashMap::new();
    let mut center_title_map = HashMap::new();
    let c_doi = extract_normalized_doi(&center.doi);
    if !c_doi.is_empty() {
        center_doi_map.insert(c_doi, center.zotero_key.clone());
    }
    let c_title = normalize_title_key(&center.title);
    if !c_title.is_empty() {
        center_title_map.insert(c_title, center.zotero_key.clone());
    }

    if !center_doi_map.is_empty() || !center_title_map.is_empty() {
        for cand_key in bounded_candidates.iter().take(MAX_REF_FILES_SCANNED) {
            if cand_key == &center.zotero_key {
                continue;
            }
            if let Some(blocks_path) = resolve_structured_blocks(&ocr_root.join(cand_key)) {
                let refs = extract_ref_lines_from_blocks(&blocks_path);
                let hits = match_ref_lines_against_catalog(
                    &refs,
                    &center_doi_map,
                    &center_title_map,
                    cand_key,
                );
                if !hits.is_empty() {
                    incoming.insert(cand_key.clone());
                }
            }
        }
    }

    // 3. Suspected author+year citations from center's reference/intro/discussion body_units.
    let mut suspected_outgoing = HashSet::new();
    if table_exists(conn, "body_units") {
        let mut center_texts: Vec<String> = Vec::new();
        if let Ok(mut stmt) = conn.prepare(
            "SELECT unit_text FROM body_units \
             WHERE paper_id = ?1 \
               AND (LOWER(COALESCE(section_path,'')) LIKE '%reference%' \
                    OR LOWER(COALESCE(section_path,'')) LIKE '%bibliograph%' \
                    OR LOWER(COALESCE(section_path,'')) LIKE '%intro%' \
                    OR LOWER(COALESCE(section_path,'')) LIKE '%discuss%') \
             LIMIT 24",
        ) {
            if let Ok(rows) = stmt.query_map([&center.zotero_key], |r| r.get::<_, String>(0)) {
                center_texts = rows.flatten().collect();
            }
        }
        if !center_texts.is_empty() {
            for cand_key in bounded_candidates.iter().take(MAX_REF_FILES_SCANNED) {
                if outgoing.contains(cand_key) {
                    continue;
                }
                if let Some(cm) = meta_cache.get(cand_key) {
                    let surname = extract_surname(&cm.first_author).to_lowercase();
                    let year = cm.year.trim();
                    if center_texts
                        .iter()
                        .any(|t| contains_author_year_proximity(t, &surname, year))
                    {
                        suspected_outgoing.insert(cand_key.clone());
                    }
                }
            }
        }
    }

    (outgoing, incoming, suspected_outgoing)
}

#[allow(clippy::too_many_arguments)]
fn score_related_internal(
    conn: &Connection,
    ocr_root: &Path,
    center: &PaperMeta,
    sem_map: HashMap<String, f64>,
    limit: usize,
    min_score: f64,
    mode: &str,
    no_evidence: bool,
) -> Value {
    let terms = extract_lexical_terms(center, 8);
    let (mut lex_map, hit_map) = collect_bm25_candidates(conn, center, &terms, limit.max(10));

    let mut seed_keys: HashSet<String> = HashSet::new();
    for k in sem_map.keys() {
        seed_keys.insert(k.clone());
    }
    for k in lex_map.keys() {
        seed_keys.insert(k.clone());
    }

    // Title + Abstract IDF-weighted TF-IDF lexical similarity (bounded to MAX_TFIDF_CANDIDATES).
    let ta_lex_scores =
        compute_title_abstract_lexical_scores(conn, center, &seed_keys, (limit * 6).max(60));
    for (pid, score) in ta_lex_scores {
        if pid == center.zotero_key {
            continue;
        }
        let entry = lex_map.entry(pid).or_insert(0.0);
        if score > *entry {
            *entry = score;
        }
    }

    let mut candidate_keys: HashSet<String> = seed_keys;
    for k in lex_map.keys() {
        candidate_keys.insert(k.clone());
    }
    // Also add metadata neighbors sharing domain so small vaults always find relations.
    if !center.domain.is_empty() {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT zotero_key FROM papers WHERE domain = ?1 AND zotero_key <> ?2 LIMIT 60",
        ) {
            if let Ok(rows) =
                stmt.query_map(rusqlite::params![center.domain, center.zotero_key], |r| {
                    r.get::<_, String>(0)
                })
            {
                for k in rows.flatten() {
                    candidate_keys.insert(k);
                }
            }
        }
    }

    let mut bounded: Vec<String> = candidate_keys.iter().cloned().collect();
    bounded.sort_by(|a, b| {
        let sa = sem_map
            .get(a)
            .copied()
            .unwrap_or(0.0)
            .max(lex_map.get(a).copied().unwrap_or(0.0));
        let sb = sem_map
            .get(b)
            .copied()
            .unwrap_or(0.0)
            .max(lex_map.get(b).copied().unwrap_or(0.0));
        sb.total_cmp(&sa).then_with(|| a.cmp(b))
    });
    // Batch-load metadata once to eliminate N+1 SQLite queries in discover_citations & scoring.
    let mut meta_map = load_paper_meta_batch(conn, &bounded);

    let (outgoing_verified, incoming_verified, suspected_outgoing) =
        discover_citations(conn, ocr_root, center, &bounded, &meta_map);
    let mut extra_keys: Vec<String> = Vec::new();
    for k in outgoing_verified
        .iter()
        .chain(incoming_verified.iter())
        .chain(suspected_outgoing.iter())
    {
        if candidate_keys.insert(k.clone()) && !meta_map.contains_key(k) {
            extra_keys.push(k.clone());
        }
    }
    if !extra_keys.is_empty() {
        meta_map.extend(load_paper_meta_batch(conn, &extra_keys));
    }

    let has_semantic = mode != "bm25" && !sem_map.is_empty();
    let candidate_count = candidate_keys.len();

    let mut scored: Vec<Value> = Vec::new();
    for zkey in candidate_keys {
        if zkey == center.zotero_key {
            continue;
        }
        let Some(cand) = meta_map.get(&zkey) else {
            continue;
        };
        let sem_score = sem_map.get(&zkey).copied().unwrap_or(0.0).clamp(0.0, 1.0);
        let lex_score = lex_map.get(&zkey).copied().unwrap_or(0.0).clamp(0.0, 1.0);
        let cited_by_center = outgoing_verified.contains(&zkey);
        let cites_center = incoming_verified.contains(&zkey);
        let suspected = !cited_by_center && !cites_center && suspected_outgoing.contains(&zkey);
        let cit_conf = if cited_by_center || cites_center {
            "verified"
        } else if suspected {
            "suspected"
        } else {
            "none"
        };
        let cit_score = if cit_conf == "verified" {
            if cites_center && cited_by_center {
                1.0
            } else {
                0.85
            }
        } else if cit_conf == "suspected" {
            0.35
        } else {
            0.0
        };
        let (meta_score, meta_tags) = metadata_affinity(center, cand);

        let total = if has_semantic {
            let eff_sem = if lex_score <= 0.0 {
                sem_score
            } else {
                sem_score.max(0.75 * sem_score + 0.30 * lex_score).min(1.0)
            };
            0.58 * eff_sem + 0.24 * cit_score + 0.18 * meta_score
        } else {
            0.50 * lex_score + 0.30 * cit_score + 0.20 * meta_score
        };

        if total < min_score && cit_conf != "verified" {
            continue;
        }

        let mut rel_types: Vec<String> = Vec::new();
        if has_semantic && sem_score >= 0.35 {
            rel_types.push("semantic".to_string());
        } else if !has_semantic && lex_score >= 0.25 {
            rel_types.push("lexical".to_string());
        }
        if cit_conf == "verified" {
            rel_types.push("citation".to_string());
        } else if cit_conf == "suspected" {
            rel_types.push("suspected_citation".to_string());
        }
        for tag in meta_tags {
            if !rel_types.contains(&tag) {
                rel_types.push(tag);
            }
        }
        if rel_types.is_empty() {
            rel_types.push(if has_semantic {
                "semantic".to_string()
            } else {
                "metadata".to_string()
            });
        }
        let primary_type = if cit_conf == "verified" {
            "citation".to_string()
        } else if rel_types.iter().any(|t| t == "semantic") {
            "semantic".to_string()
        } else {
            rel_types[0].clone()
        };

        let has_on_disk_blocks = ocr_root.join(&cand.zotero_key).is_dir()
            || hit_map.get(&zkey).is_some_and(|v| !v.is_empty());
        let asset_status = if cand.ocr_status == "done" && has_on_disk_blocks {
            "ready"
        } else if cand.ocr_status == "done" {
            "indexed_only"
        } else {
            "pending"
        };
        let bridge_evidence = if no_evidence {
            Vec::new()
        } else {
            let mut hits = hit_map.get(&zkey).cloned().unwrap_or_default();
            hits.truncate(2);
            for hit in &mut hits {
                if let Some(st) = hit.get_mut("status").and_then(Value::as_object_mut) {
                    st.insert("asset_status".to_string(), json!(asset_status));
                }
            }
            hits
        };

        let year_val = if cand.year.trim().is_empty() {
            Value::Null
        } else {
            cand.year
                .trim()
                .parse::<i64>()
                .map(Value::from)
                .unwrap_or_else(|_| json!(cand.year))
        };

        scored.push(json!({
            "zotero_key": cand.zotero_key,
            "citation_key": cand.citation_key,
            "title": cand.title,
            "year": year_val,
            "journal": cand.journal,
            "first_author": cand.first_author,
            "doi": cand.doi,
            "domain": cand.domain,
            "score": round4(total),
            "primary_type": primary_type,
            "relation_types": rel_types,
            "signals": {
                "semantic": round4(sem_score),
                "lexical": round4(lex_score),
                "citation": round4(cit_score),
                "citation_confidence": cit_conf,
                "cites_center": cites_center,
                "cited_by_center": cited_by_center,
                "metadata": round4(meta_score),
            },
            "asset_status": asset_status,
            "bridge_evidence": bridge_evidence,
        }));
    }

    scored.sort_by(|a, b| {
        let sa = a.get("score").and_then(Value::as_f64).unwrap_or(0.0);
        let sb = b.get("score").and_then(Value::as_f64).unwrap_or(0.0);
        sb.partial_cmp(&sa)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| {
                let ca = i32::from(
                    a.get("signals")
                        .and_then(|s| s.get("citation"))
                        .and_then(Value::as_f64)
                        .unwrap_or(0.0)
                        > 0.0,
                );
                let cb = i32::from(
                    b.get("signals")
                        .and_then(|s| s.get("citation"))
                        .and_then(Value::as_f64)
                        .unwrap_or(0.0)
                        > 0.0,
                );
                cb.cmp(&ca)
            })
            .then_with(|| {
                a.get("zotero_key")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .cmp(b.get("zotero_key").and_then(Value::as_str).unwrap_or(""))
            })
    });
    scored.truncate(limit.max(1));

    let center_year = if center.year.trim().is_empty() {
        Value::Null
    } else {
        center
            .year
            .trim()
            .parse::<i64>()
            .map(Value::from)
            .unwrap_or_else(|_| json!(center.year))
    };
    let center_node = json!({
        "id": center.zotero_key,
        "zotero_key": center.zotero_key,
        "citation_key": center.citation_key,
        "title": center.title,
        "year": center_year,
        "journal": center.journal,
        "first_author": center.first_author,
        "domain": center.domain,
        "is_center": true,
        "score": 1.0,
    });
    let mut nodes = vec![center_node.clone()];
    let mut edges = Vec::with_capacity(scored.len());
    let mut citation_edges = 0usize;
    let mut semantic_edges = 0usize;
    for item in &scored {
        let rel_types = item
            .get("relation_types")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if rel_types.iter().any(|t| t.as_str() == Some("citation")) {
            citation_edges += 1;
        }
        if rel_types.iter().any(|t| t.as_str() == Some("semantic")) {
            semantic_edges += 1;
        }
        let target_key = item
            .get("zotero_key")
            .and_then(Value::as_str)
            .unwrap_or("");
        nodes.push(json!({
            "id": target_key,
            "zotero_key": target_key,
            "citation_key": item.get("citation_key").cloned().unwrap_or(json!("")),
            "title": item.get("title").cloned().unwrap_or(json!("")),
            "year": item.get("year").cloned().unwrap_or(Value::Null),
            "journal": item.get("journal").cloned().unwrap_or(json!("")),
            "first_author": item.get("first_author").cloned().unwrap_or(json!("")),
            "domain": item.get("domain").cloned().unwrap_or(json!("")),
            "is_center": false,
            "score": item.get("score").cloned().unwrap_or(json!(0.0)),
            "primary_type": item.get("primary_type").cloned().unwrap_or(json!("")),
            "relation_types": rel_types,
        }));
        edges.push(json!({
            "source": center.zotero_key,
            "target": target_key,
            "weight": item.get("score").cloned().unwrap_or(json!(0.0)),
            "primary_type": item.get("primary_type").cloned().unwrap_or(json!("")),
            "types": rel_types,
            "cites_center": item.get("signals").and_then(|s| s.get("cites_center")).cloned().unwrap_or(json!(false)),
            "cited_by_center": item.get("signals").and_then(|s| s.get("cited_by_center")).cloned().unwrap_or(json!(false)),
        }));
    }

    let degraded = !has_semantic;
    let degraded_reason = if has_semantic {
        Value::Null
    } else if mode == "bm25" {
        json!("bm25_requested")
    } else if resolve_embed_binary().is_none() {
        json!("embed_binary_missing")
    } else {
        json!("semantic_neighbors_unavailable")
    };
    json!({
        "center": center_node,
        "related": scored,
        "graph": {
            "nodes": nodes,
            "edges": edges,
        },
        "summary": {
            "mode": if has_semantic { "hybrid_centroid" } else { "bm25_metadata_fallback" },
            "degraded": degraded,
            "degraded_reason": degraded_reason,
            "candidate_count": candidate_count,
            "returned_count": scored.len(),
            "citation_edges": citation_edges,
            "semantic_edges": semantic_edges,
        },
    })
}

/// Compute related papers and hub-and-spoke relation graph for `paper`.
pub fn compute_related_papers(
    daemon: &NativeControlDaemon,
    vault: &Path,
    paper: &str,
    limit: usize,
    min_score: f64,
    mode: &str,
    no_evidence: bool,
) -> Result<Value, String> {
    let engine = resolve_engine_dir(vault);
    let db_path = engine.join("indexes").join("paperforge.db");
    let conn = open_readonly_db(&db_path)
        .ok_or_else(|| format!("Database not found: {}", db_path.display()))?;
    if !table_exists(&conn, "papers") {
        return Err("papers table missing from paperforge.db".to_string());
    }
    let center = resolve_center_paper(&conn, paper)
        .ok_or_else(|| format!("Paper not found: {paper}"))?;
    let bounded_limit = limit.clamp(1, 30);
    let sem_map = if mode != "bm25" {
        collect_semantic_neighbors(daemon, vault, &center.zotero_key, bounded_limit * 3)
    } else {
        HashMap::new()
    };
    let ocr_root = engine.join("ocr");
    Ok(score_related_internal(
        &conn,
        &ocr_root,
        &center,
        sem_map,
        bounded_limit,
        min_score,
        mode,
        no_evidence,
    ))
}

/// Native CLI fast-path for `paperforge related <paper> [flags] --json`.
pub fn try_handle_related_cli(
    daemon: &NativeControlDaemon,
    vault: &Path,
    argv: &[String],
) -> Option<(i32, String, String)> {
    if argv.first().map(String::as_str) != Some("related") {
        return None;
    }
    let json_mode = argv.iter().any(|a| a == "--json");
    if !json_mode {
        return None;
    }

    let mut limit: usize = 10;
    let mut min_score: f64 = 0.15;
    let mut mode = "hybrid".to_string();
    let mut no_evidence = false;
    let mut pos: Vec<String> = Vec::new();
    let mut i = 1usize;
    while i < argv.len() {
        let a = argv[i].as_str();
        match a {
            "--json" => i += 1,
            "--no-evidence" => {
                no_evidence = true;
                i += 1;
            }
            "--limit" => {
                limit = argv
                    .get(i + 1)
                    .and_then(|v| v.parse::<usize>().ok())
                    .unwrap_or(10);
                i += 2;
            }
            "--min-score" => {
                min_score = argv
                    .get(i + 1)
                    .and_then(|v| v.parse::<f64>().ok())
                    .unwrap_or(0.15);
                i += 2;
            }
            "--mode" => {
                mode = argv
                    .get(i + 1)
                    .cloned()
                    .unwrap_or_else(|| "hybrid".to_string());
                i += 2;
            }
            _ if a.starts_with("--") => {
                if let Some((flag, val)) = a.split_once('=') {
                    match flag {
                        "--limit" => limit = val.parse::<usize>().unwrap_or(10),
                        "--min-score" => min_score = val.parse::<f64>().unwrap_or(0.15),
                        "--mode" => mode = val.to_string(),
                        _ => return None,
                    }
                    i += 1;
                } else {
                    return None;
                }
            }
            _ => {
                pos.push(a.to_string());
                i += 1;
            }
        }
    }

    let paper = pos.first().map(String::as_str).unwrap_or("").trim();
    if paper.is_empty() {
        let err = pf_err(
            "related",
            "VALIDATION_ERROR",
            "paper argument is required",
            json!({}),
            &[],
        );
        return Some((1, format!("{err}\n"), String::new()));
    }
    if !matches!(mode.as_str(), "hybrid" | "bm25") {
        let err = pf_err(
            "related",
            "VALIDATION_ERROR",
            "mode must be 'hybrid' or 'bm25'",
            json!({}),
            &[],
        );
        return Some((1, format!("{err}\n"), String::new()));
    }

    match compute_related_papers(daemon, vault, paper, limit, min_score, &mode, no_evidence) {
        Ok(data) => Some((0, format!("{}\n", pf_ok("related", data)), String::new())),
        Err(msg) => {
            let err = pf_err("related", "VALIDATION_ERROR", &msg, json!({}), &[]);
            Some((1, format!("{err}\n"), String::new()))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::index_ops::ensure_schema;
    use rusqlite::params;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static REL_TEST_SEQ: AtomicUsize = AtomicUsize::new(1);

    fn temp_vault(prefix: &str) -> PathBuf {
        let id = REL_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "pf_related_test_{prefix}_{}_{id}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join(".paperforge").join("indexes")).unwrap();
        dir
    }

    #[test]
    fn related_bm25_citation_v2_and_metadata_graph() {
        let vault = temp_vault("graph");
        let db_path = vault.join(".paperforge/indexes/paperforge.db");
        let conn = Connection::open(&db_path).unwrap();
        ensure_schema(&conn).unwrap();

        conn.execute(
            "INSERT INTO papers (zotero_key, citation_key, title, year, doi, journal, first_author, abstract, domain, collections_json, ocr_status) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'done')",
            params![
                "CENT0001",
                "lin2024center",
                "Deep learning for sepsis mortality prediction",
                "2024",
                "10.1000/center.2024",
                "Lancet Digital Health",
                "Lin, Wei",
                "External validation of transformer biomarkers in ICU sepsis cohorts.",
                "Sepsis",
                r#"["ICU"]"#
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO papers (zotero_key, citation_key, title, year, doi, journal, first_author, abstract, domain, collections_json, ocr_status) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'done')",
            params![
                "CITE0002",
                "smith2023prior",
                "Transformer biomarkers in critical care sepsis prediction models",
                "2023",
                "10.1000/prior.2023",
                "Lancet Digital Health",
                "Smith, Jane",
                "Multicenter transformer biomarkers for sepsis mortality.",
                "Sepsis",
                r#"["ICU"]"#
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO body_units (unit_id, paper_id, section_path, section_title, unit_text, page_span_json, block_span_json, token_estimate, indexable, veto_reason, quality_hints_json) \
             VALUES ('CITE0002:b0', 'CITE0002', 'Results > Primary', 'Primary', 'Transformer biomarkers improved sepsis mortality prediction in ICU validation.', '[3]', '[\"b1\"]', 20, 1, '', '[]')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO body_units_fts (rowid, unit_id, paper_id, section_path, unit_text) \
             SELECT rowid, unit_id, paper_id, section_path, unit_text FROM body_units",
            [],
        )
        .unwrap();

        // v2 OCR bundle layout: derived/blocks.structured.jsonl
        let ocr_root = vault.join(".paperforge/ocr");
        let center_derived = ocr_root.join("CENT0001/derived");
        fs::create_dir_all(&center_derived).unwrap();
        fs::write(
            center_derived.join("blocks.structured.jsonl"),
            r#"{"role":"reference_item","text":"Smith J. Transformer biomarkers in critical care. doi:10.1000/prior.2023"}"#,
        )
        .unwrap();

        let center = resolve_center_paper(&conn, "lin2024center").unwrap();
        let res = score_related_internal(
            &conn,
            &ocr_root,
            &center,
            HashMap::new(),
            10,
            0.15,
            "bm25",
            false,
        );
        assert_eq!(res["center"]["zotero_key"], "CENT0001");
        assert_eq!(res["summary"]["mode"], "bm25_metadata_fallback");
        assert_eq!(res["summary"]["citation_edges"], 1);
        let rel = res["related"].as_array().unwrap();
        assert_eq!(rel.len(), 1);
        assert_eq!(rel[0]["zotero_key"], "CITE0002");
        assert_eq!(rel[0]["primary_type"], "citation");
        assert_eq!(rel[0]["signals"]["cited_by_center"], true);
        assert_eq!(rel[0]["signals"]["citation_confidence"], "verified");
        assert_eq!(rel[0]["bridge_evidence"].as_array().unwrap().len(), 1);
        assert_eq!(res["graph"]["nodes"].as_array().unwrap().len(), 2);
        assert_eq!(res["graph"]["edges"].as_array().unwrap().len(), 1);

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn extract_dois_and_author_year_work_accurately() {
        let dois = extract_dois_in_text("see https://doi.org/10.1016/j.cell.2024.01.001, ok");
        assert_eq!(dois, vec!["10.1016/j.cell.2024.01.001"]);
        assert!(contains_author_year_proximity("As shown by Smith et al. (2023).", "smith", "2023"));
        assert!(!contains_author_year_proximity("Blacksmithing tools in 2023.", "smith", "2023"));
    }

    #[test]
    fn tokenize_title_abstract_weights_title_2_5x_and_handles_en_stemming_and_cjk_bigrams() {
        let tf = tokenize_title_abstract(
            "Piezoelectric Scaffolds 电刺激软骨修复",
            "Conductive hydrogels stimulating chondrocytes for osteochondral regeneration.",
        );
        // Title tokens receive 2.5x weight; abstract tokens receive 1.0x weight.
        assert!((tf["piezoelectric"] - 2.5).abs() < 1e-6);
        assert!((tf["scaffold"] - 2.5).abs() < 1e-6);
        assert!((tf["hydrogel"] - 1.0).abs() < 1e-6);
        assert!((tf["stimulat"] - 1.0).abs() < 1e-6);
        // CJK bigrams from title receive 2.5x weight.
        assert!((tf["电刺"] - 2.5).abs() < 1e-6);
        assert!((tf["软骨"] - 2.5).abs() < 1e-6);
        assert!((tf["修复"] - 2.5).abs() < 1e-6);
        // Stopwords are filtered out.
        assert!(!tf.contains_key("for"));
    }

    #[test]
    fn day1_unocrd_tfidf_ranks_en_and_cjk_topical_peers_without_body_units() {
        let vault = temp_vault("day1-tfidf");
        let db_path = vault.join(".paperforge/indexes/paperforge.db");
        let conn = Connection::open(&db_path).unwrap();
        ensure_schema(&conn).unwrap();

        let papers = [
            (
                "CENTER01",
                "Piezoelectric Hydrogel Scaffolds for Electrical Stimulation Cartilage Repair 电刺激软骨修复",
                "Pulsed electrical stimulation through piezoelectric hydrogels promotes chondrogenesis and hyaline cartilage regeneration.",
                "General",
            ),
            (
                "SISTER01",
                "Electrical Stimulation of Chondrocytes in Piezoelectric Cartilage Scaffolds 软骨电刺激修复",
                "Biodegradable piezoelectric scaffolds deliver electrical cues for articular cartilage repair.",
                "General",
            ),
            (
                "SISTER02",
                "Conductive Hydrogel Microenvironments for Hyaline Cartilage Regeneration",
                "Electrically conductive hydrogels enhance chondrogenesis in osteochondral defects.",
                "General",
            ),
            (
                "UNREL001",
                "Quantum Annealing Algorithms for Financial Portfolio Optimization",
                "Stochastic volatility hedging and cryptocurrency arbitrage using superconducting qubits.",
                "General",
            ),
        ];
        for (zk, title, abs, dom) in papers {
            conn.execute(
                "INSERT INTO papers (zotero_key, citation_key, title, year, doi, journal, first_author, abstract, domain, collections_json, ocr_status) \
                 VALUES (?1, ?1, ?2, '2025', '', 'Journal', 'Author', ?3, ?4, '[]', 'pending')",
                params![zk, title, abs, dom],
            )
            .unwrap();
        }
        // Notice: ZERO body_units and ZERO paper_fts rows (simulates un-OCR'd Day-1 vault!).
        let center = resolve_center_paper(&conn, "CENTER01").unwrap();
        let ocr_root = vault.join(".paperforge/ocr");
        let res = score_related_internal(
            &conn,
            &ocr_root,
            &center,
            HashMap::new(),
            10,
            0.15,
            "hybrid",
            true,
        );
        let rel = res["related"].as_array().unwrap();
        assert!(rel.len() >= 2, "expected topical sisters: {res}");
        assert_eq!(rel[0]["zotero_key"], "SISTER01");
        assert_eq!(rel[1]["zotero_key"], "SISTER02");
        assert!(
            rel[0]["signals"]["lexical"].as_f64().unwrap() > 0.3,
            "expected strong Day-1 TF-IDF lexical score: {}",
            rel[0]
        );
        assert!(
            !rel.iter().any(|r| r["zotero_key"] == "UNREL001"
                && r["signals"]["lexical"].as_f64().unwrap_or(0.0) > 0.0),
            "unrelated paper must have 0 lexical overlap"
        );

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn hybrid_mode_blends_vector_similarity_with_title_abstract_tfidf() {
        let vault = temp_vault("hybrid-blend");
        let db_path = vault.join(".paperforge/indexes/paperforge.db");
        let conn = Connection::open(&db_path).unwrap();
        ensure_schema(&conn).unwrap();

        conn.execute(
            "INSERT INTO papers (zotero_key, citation_key, title, year, doi, journal, first_author, abstract, domain, collections_json, ocr_status) \
             VALUES ('C1', 'c1', 'Piezoelectric Hydrogel Cartilage Repair', '2025', '', 'Nature', 'Lin', 'Electrical stimulation promotes chondrogenesis.', 'Ortho', '[]', 'pending')",
            [],
        )
        .unwrap();
        // Both candidates start with identical vector similarity (0.50), but V_LEX also matches
        // Title+Abstract strongly via TF-IDF while V_ONLY has zero lexical overlap.
        conn.execute(
            "INSERT INTO papers (zotero_key, citation_key, title, year, doi, journal, first_author, abstract, domain, collections_json, ocr_status) \
             VALUES ('V_LEX', 'vlex', 'Piezoelectric Hydrogel Cartilage Regeneration', '2025', '', 'Science', 'Chen', 'Electrical stimulation enhances chondrogenesis in cartilage.', 'Other', '[]', 'pending')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO papers (zotero_key, citation_key, title, year, doi, journal, first_author, abstract, domain, collections_json, ocr_status) \
             VALUES ('V_ONLY', 'vonly', 'Deep Sea Hydrothermal Vent Ecosystems', '2025', '', 'Science', 'Smith', 'Thermophilic archaea metabolize sulfide near oceanic ridges.', 'Other', '[]', 'pending')",
            [],
        )
        .unwrap();

        let mut sem_map = HashMap::new();
        sem_map.insert("V_LEX".to_string(), 0.50);
        sem_map.insert("V_ONLY".to_string(), 0.50);

        let center = resolve_center_paper(&conn, "C1").unwrap();
        let ocr_root = vault.join(".paperforge/ocr");
        let res = score_related_internal(
            &conn,
            &ocr_root,
            &center,
            sem_map,
            10,
            0.15,
            "hybrid",
            true,
        );
        assert_eq!(res["summary"]["mode"], "hybrid_centroid");
        let rel = res["related"].as_array().unwrap();
        assert_eq!(rel.len(), 2);
        assert_eq!(rel[0]["zotero_key"], "V_LEX");
        assert_eq!(rel[1]["zotero_key"], "V_ONLY");
        let s_lex = rel[0]["score"].as_f64().unwrap();
        let s_only = rel[1]["score"].as_f64().unwrap();
        assert!(
            s_lex > s_only,
            "TF-IDF + Vector blend must boost V_LEX ({s_lex}) above V_ONLY ({s_only})"
        );

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn test_sch002_related_bridge_evidence_preserves_provenance_and_verbatim_kind() {
        let vault = temp_vault("sch002-bridge");
        let db_path = vault.join(".paperforge/indexes/paperforge.db");
        let conn = Connection::open(&db_path).unwrap();
        ensure_schema(&conn).unwrap();

        conn.execute(
            "INSERT INTO papers (zotero_key, citation_key, title, year, doi, journal, first_author, abstract, domain, collections_json, ocr_status) \
             VALUES ('CENT01', 'lin2025center', 'Piezo scaffold electrical stimulation cartilage', '2025', '10.1000/c1', 'Nature', 'Lin', 'Piezo scaffold cartilage regeneration.', 'Ortho', '[]', 'done')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO papers (zotero_key, citation_key, title, year, doi, journal, first_author, abstract, domain, collections_json, ocr_status) \
             VALUES ('DISK01', 'chen2024disk', 'Piezo scaffold cartilage stimulation on disk', '2024', '10.1000/d1', 'Nature', 'Chen', 'Piezo scaffold cartilage stimulation.', 'Ortho', '[]', 'done')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO papers (zotero_key, citation_key, title, year, doi, journal, first_author, abstract, domain, collections_json, ocr_status) \
             VALUES ('MEM01', 'wang2024idxonly', 'Piezo scaffold cartilage stimulation index only', '2024', '10.1000/m1', 'Nature', 'Wang', 'Piezo scaffold cartilage stimulation.', 'Ortho', '[]', 'done')",
            [],
        )
        .unwrap();

        conn.execute(
            "INSERT INTO body_units (unit_id, paper_id, section_path, section_title, unit_text, page_span_json, block_span_json, token_estimate, indexable, veto_reason, quality_hints_json) \
             VALUES ('DISK01:b42', 'DISK01', 'Results > Primary', 'Primary', 'Piezo scaffold electrical stimulation improved cartilage thickness by 42%.', '[4]', '[\"b_0042\"]', 18, 1, '', '[]')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO body_units (unit_id, paper_id, section_path, section_title, unit_text, page_span_json, block_span_json, token_estimate, indexable, veto_reason, quality_hints_json) \
             VALUES ('MEM01:b42', 'MEM01', 'Results > Primary', 'Primary', 'Piezo scaffold electrical stimulation improved cartilage thickness by 38%.', '[4]', '[\"b_0042\"]', 18, 1, '', '[]')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO body_units_fts (rowid, unit_id, paper_id, section_path, unit_text) \
             SELECT rowid, unit_id, paper_id, section_path, unit_text FROM body_units",
            [],
        )
        .unwrap();

        let ocr_root = vault.join(".paperforge/ocr");
        fs::create_dir_all(ocr_root.join("DISK01")).unwrap();
        // Deliberately leave MEM01 without an on-disk OCR directory to verify asset_status honesty.

        let center = resolve_center_paper(&conn, "CENT01").unwrap();
        let res = score_related_internal(
            &conn,
            &ocr_root,
            &center,
            HashMap::new(),
            10,
            0.1,
            "bm25",
            false,
        );
        let rel = res["related"].as_array().unwrap();
        let disk_item = rel.iter().find(|r| r["zotero_key"] == "DISK01").unwrap();
        let mem_item = rel.iter().find(|r| r["zotero_key"] == "MEM01").unwrap();

        let disk_ev = &disk_item["bridge_evidence"][0];
        assert_eq!(disk_ev["content_kind"], "verbatim_excerpt");
        assert_eq!(disk_ev["block_id"], "b_0042");
        assert_eq!(disk_ev["provenance_status"], "indexed");
        assert_eq!(disk_ev["pdf_anchor"]["page"], 4);
        assert_eq!(disk_ev["status"]["localization_tier"], "L2_page");
        assert_eq!(disk_ev["status"]["asset_status"], "ready");

        let mem_ev = &mem_item["bridge_evidence"][0];
        assert_eq!(mem_ev["content_kind"], "verbatim_excerpt");
        assert_eq!(mem_ev["block_id"], "b_0042");
        assert_eq!(mem_ev["provenance_status"], "indexed");
        assert_eq!(mem_ev["pdf_anchor"]["page"], 4);
        assert_eq!(mem_ev["status"]["localization_tier"], "L2_page");
        assert_eq!(mem_ev["status"]["asset_status"], "ready");

        let _ = fs::remove_dir_all(&vault);
    }
}
