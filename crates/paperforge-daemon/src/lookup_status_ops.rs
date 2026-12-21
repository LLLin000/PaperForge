//! Native Rust `paper-lookup` and `paper-status` CLI handlers.
//!
//! Matches `paperforge/commands/paper_lookup.py`,
//! `paperforge/commands/paper_status.py`, `paperforge/memory/query.py`, and
//! `paperforge/worker/asset_state.py`.
//!
//! Supports:
//! - `paper-lookup --from-path <relpath> --json`
//!   (formal-library `note_path` -> `pdf_path` unwrapping `[[...]]` -> note
//!    frontmatter `zotero_key` -> workspace folder key verified against index
//!    -> `.base` domain dir)
//! - `paper-lookup <query> [--limit N] --json` (SQLite `papers`/`paper_aliases`)
//! - `paper-status <query> --json` and `paper-status --keys K1 K2 --json`
//!   (reads `papers` + `paper_assets` + `ocr_artifact::read_ocr_manifest`
//!    `live_ocr` enrichment)

use crate::config_ops::{load_canonical_config, pf_err, pf_ok, resolve_vault_paths};
use crate::index_ops::read_formal_library_envelope;
use crate::ocr_artifact::read_ocr_manifest;
use crate::query_ops::{open_readonly_db, resolve_engine_dir, table_exists};
use rusqlite::{params, Connection};
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

fn norm_slash(raw: &str) -> String {
    raw.replace('\\', "/").trim().to_string()
}

fn unwrap_wikilink(raw: &str) -> &str {
    let t = raw.trim();
    if let Some(rest) = t.strip_prefix("[[") {
        if let Some(end) = rest.find("]]") {
            return &rest[..end];
        }
    }
    t
}

fn read_frontmatter_zotero_key(note_text: &str) -> Option<String> {
    let mut lines = note_text.lines();
    let first = lines.next()?.trim_start_matches('\u{feff}').trim();
    if first != "---" {
        return None;
    }
    for line in lines {
        let trimmed = line.trim();
        if trimmed == "---" || trimmed == "..." {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            if k.trim().eq_ignore_ascii_case("zotero_key") {
                let cleaned = v.trim().trim_matches('"').trim_matches('\'').trim();
                if !cleaned.is_empty() {
                    return Some(cleaned.to_string());
                }
            }
        }
    }
    None
}

fn match_workspace_folder_key(seg: &str) -> Option<String> {
    let trimmed = seg.trim();
    if trimmed.len() < 8 {
        return None;
    }
    let key = &trimmed[..8];
    if !key.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return None;
    }
    let rest = &trimmed[8..];
    if rest.is_empty() {
        return Some(key.to_string());
    }
    let rest_trim = rest.trim_start();
    if rest_trim.starts_with('-') {
        return Some(key.to_string());
    }
    None
}

fn resolve_literature_dir(vault: &Path) -> PathBuf {
    if let Ok(cfg) = load_canonical_config(vault) {
        let paths = resolve_vault_paths(vault, &cfg.doc);
        if let Some(lit) = paths.get("literature").and_then(Value::as_str) {
            return PathBuf::from(lit);
        }
    }
    vault.join("Resources").join("Literature")
}

fn resolve_paper_context(vault: &Path, rel_path: &str) -> Value {
    let rel = norm_slash(rel_path);
    if rel.is_empty() || rel.split('/').any(|s| s == "..") {
        return json!({ "kind": "unknown" });
    }
    let items: Vec<Value> = read_formal_library_envelope(vault)
        .map(|(it, _h, _p)| it)
        .unwrap_or_default();

    // 1. Canonical index note_path exact match
    for it in &items {
        if let Some(np) = it.get("note_path").and_then(Value::as_str) {
            if norm_slash(unwrap_wikilink(np)) == rel {
                return json!({
                    "kind": "paper",
                    "zotero_key": it.get("zotero_key").cloned().unwrap_or(Value::Null),
                    "entry": it,
                });
            }
        }
    }

    // 2. Canonical index pdf_path match (wikilink unwrapped)
    for it in &items {
        if let Some(pp) = it.get("pdf_path").and_then(Value::as_str) {
            if norm_slash(unwrap_wikilink(pp)) == rel {
                return json!({
                    "kind": "paper",
                    "zotero_key": it.get("zotero_key").cloned().unwrap_or(Value::Null),
                    "entry": it,
                });
            }
        }
    }

    // 3. Note frontmatter zotero_key
    if rel.to_ascii_lowercase().ends_with(".md") {
        let note_path = vault.join(&rel);
        if note_path.is_file() {
            if let Ok(text) = fs::read_to_string(&note_path) {
                if let Some(key) = read_frontmatter_zotero_key(&text) {
                    for it in &items {
                        if it
                            .get("zotero_key")
                            .and_then(Value::as_str)
                            .is_some_and(|k| k.eq_ignore_ascii_case(&key))
                        {
                            return json!({
                                "kind": "paper",
                                "zotero_key": it.get("zotero_key").cloned().unwrap_or(Value::Null),
                                "entry": it,
                            });
                        }
                    }
                    return json!({
                        "kind": "paper",
                        "zotero_key": key,
                        "entry": Value::Null,
                    });
                }
            }
        }
    }

    // 4. Workspace folder key (fail closed if key is absent from index)
    let parts: Vec<&str> = rel.split('/').collect();
    if parts.len() > 1 {
        for seg in parts[..parts.len() - 1].iter().rev() {
            if let Some(cand) = match_workspace_folder_key(seg) {
                for it in &items {
                    if it
                        .get("zotero_key")
                        .and_then(Value::as_str)
                        .is_some_and(|k| k.eq_ignore_ascii_case(&cand))
                    {
                        return json!({
                            "kind": "paper",
                            "zotero_key": it.get("zotero_key").cloned().unwrap_or(Value::Null),
                            "entry": it,
                        });
                    }
                }
                return json!({ "kind": "unknown" });
            }
        }
    }

    // 5. Base basename -> literature domain directory
    if let Some(last) = parts.last() {
        if last.to_ascii_lowercase().ends_with(".base") {
            let base = last[..last.len() - 5].trim();
            if !base.is_empty() && resolve_literature_dir(vault).join(base).is_dir() {
                return json!({ "kind": "domain", "domain": base });
            }
        }
    }

    json!({ "kind": "unknown" })
}

// ---------------------------------------------------------------------------
// Query signal classification & SQLite lookup (matches memory/query.py)
// ---------------------------------------------------------------------------

struct QuerySignals {
    doi: Option<String>,
    zotero_key: Option<String>,
    citation_key: Option<String>,
    author_tokens: Vec<String>,
    year_tokens: Vec<String>,
    title_like_tokens: Vec<String>,
}

const QUERY_STOPWORDS: &[&str] = &[
    "the", "and", "for", "with", "from", "that", "this", "into", "over", "under", "about", "what",
    "show", "find", "paper", "study", "status", "lookup", "of", "in", "on", "to", "by", "et", "al",
];

fn detect_doi(text: &str) -> Option<String> {
    let lower = text.to_ascii_lowercase();
    let idx = lower.find("10.")?;
    let rest = &text[idx + 3..];
    let slash = rest.find('/')?;
    let prefix = &rest[..slash];
    if !(4..=9).contains(&prefix.len()) || !prefix.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let after = &rest[slash + 1..];
    let end = after
        .find(|c: char| c.is_whitespace() || matches!(c, ',' | ';' | ')' | ']' | '"' | '\''))
        .unwrap_or(after.len());
    if end == 0 {
        return None;
    }
    Some(text[idx..idx + 3 + slash + 1 + end].to_string())
}

fn detect_zotero_key(text: &str) -> Option<String> {
    let raw = text.trim();
    if raw.len() == 8
        && raw.bytes().all(|b| b.is_ascii_alphanumeric())
        && raw.bytes().any(|b| b.is_ascii_digit())
    {
        Some(raw.to_ascii_uppercase())
    } else {
        None
    }
}

fn has_four_digit_year(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.len() < 4 {
        return false;
    }
    for i in 0..=bytes.len() - 4 {
        let w = &bytes[i..i + 4];
        if (w[0] == b'1' && w[1] == b'9' || w[0] == b'2' && w[1] == b'0')
            && w[2].is_ascii_digit()
            && w[3].is_ascii_digit()
        {
            return true;
        }
    }
    false
}

fn detect_citation_key(text: &str) -> Option<String> {
    let cand = text.trim();
    if cand.len() < 6 {
        return None;
    }
    let first = cand.as_bytes()[0];
    if !first.is_ascii_alphabetic() {
        return None;
    }
    if !cand
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b':' | b'-'))
    {
        return None;
    }
    if has_four_digit_year(cand) || (cand.contains('_') && cand == cand.to_ascii_lowercase()) {
        Some(cand.to_string())
    } else {
        None
    }
}

fn classify_signals(query: &str) -> QuerySignals {
    let trimmed = query.trim();
    let doi = detect_doi(trimmed);
    let zotero_key = detect_zotero_key(trimmed);
    let citation_key = if zotero_key.is_none() {
        detect_citation_key(trimmed)
    } else {
        None
    };

    let mut author_tokens = Vec::new();
    let mut year_tokens = Vec::new();
    let mut title_like_tokens = Vec::new();

    for raw in trimmed.split_whitespace() {
        let clean: String = raw
            .chars()
            .filter(|c| c.is_alphanumeric() || ('\u{4e00}'..='\u{9fff}').contains(c))
            .collect();
        if clean.is_empty() {
            continue;
        }
        if clean.len() == 4
            && (clean.starts_with("19") || clean.starts_with("20"))
            && clean.bytes().all(|b| b.is_ascii_digit())
        {
            if !year_tokens.contains(&clean) {
                year_tokens.push(clean);
            }
            continue;
        }
        let low = clean.to_lowercase();
        if QUERY_STOPWORDS.contains(&low.as_str()) {
            continue;
        }
        if clean.chars().count() >= 3 {
            if author_tokens.is_empty()
                && clean
                    .chars()
                    .next()
                    .is_some_and(|c| c.is_ascii_uppercase())
            {
                author_tokens.push(clean.clone());
            }
            if !title_like_tokens.iter().any(|t: &String| t.eq_ignore_ascii_case(&clean)) {
                title_like_tokens.push(clean);
            }
        }
    }

    QuerySignals {
        doi,
        zotero_key,
        citation_key,
        author_tokens,
        year_tokens,
        title_like_tokens,
    }
}

fn entry_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Map<String, Value>> {
    let mut map = Map::new();
    let col_count = row.as_ref().column_count();
    for idx in 0..col_count {
        let name = row.as_ref().column_name(idx).unwrap_or("").to_string();
        let val_ref = row.get_ref(idx)?;
        let val = match val_ref {
            rusqlite::types::ValueRef::Null => Value::Null,
            rusqlite::types::ValueRef::Integer(n) => {
                if matches!(name.as_str(), "has_pdf" | "do_ocr" | "analyze") {
                    Value::Bool(n != 0)
                } else {
                    json!(n)
                }
            }
            rusqlite::types::ValueRef::Real(f) => json!(f),
            rusqlite::types::ValueRef::Text(b) => {
                Value::String(String::from_utf8_lossy(b).into_owned())
            }
            rusqlite::types::ValueRef::Blob(_) => Value::Null,
        };
        if matches!(name.as_str(), "authors_json" | "collections_json") {
            if let Value::String(ref raw) = val {
                if let Ok(parsed) = serde_json::from_str::<Value>(raw) {
                    map.insert(name[..name.len() - 5].to_string(), parsed);
                    continue;
                }
            }
        }
        map.insert(name, val);
    }
    Ok(map)
}

fn decorate_coverage(
    mut entry: Map<String, Value>,
    matched_by: &str,
    matched_title_tokens: usize,
    title_token_total: usize,
    matched_author: bool,
    matched_year: bool,
) -> Map<String, Value> {
    let score = usize::from(matched_author) + usize::from(matched_year) + matched_title_tokens;
    entry.insert("matched_by".to_string(), json!(matched_by));
    entry.insert("matched_author".to_string(), json!(matched_author));
    entry.insert("matched_year".to_string(), json!(matched_year));
    entry.insert(
        "matched_title_tokens".to_string(),
        json!(format!("{matched_title_tokens}/{title_token_total}")),
    );
    entry.insert("coverage_score".to_string(), json!(score));
    entry
}

fn count_title_matches(title: &str, tokens: &[String]) -> usize {
    let low = title.to_lowercase();
    tokens
        .iter()
        .filter(|t| low.contains(&t.to_lowercase()))
        .count()
}

fn lookup_exact_field(conn: &Connection, field: &str, val: &str) -> Option<Map<String, Value>> {
    let sql_exact = format!("SELECT * FROM papers WHERE {field} = ?1 LIMIT 1");
    if let Ok(row) = conn.query_row(&sql_exact, [val], entry_from_row) {
        return Some(decorate_coverage(row, field, 0, 0, false, false));
    }
    let sql_ci = format!("SELECT * FROM papers WHERE LOWER({field}) = LOWER(?1) LIMIT 1");
    conn.query_row(&sql_ci, [val], entry_from_row)
        .ok()
        .map(|row| decorate_coverage(row, field, 0, 0, false, false))
}

fn lookup_paper(conn: &Connection, query: &str) -> Vec<Map<String, Value>> {
    let signals = classify_signals(query);

    for (field, opt_val) in [
        ("doi", signals.doi.as_deref()),
        ("zotero_key", signals.zotero_key.as_deref()),
        ("citation_key", signals.citation_key.as_deref()),
    ] {
        if let Some(val) = opt_val {
            if let Some(hit) = lookup_exact_field(conn, field, val) {
                return vec![hit];
            }
        }
    }

    let mut candidates: Vec<Map<String, Value>> = Vec::new();
    let title_total = signals.title_like_tokens.len();

    // author + year
    if let (Some(author), Some(year)) = (signals.author_tokens.first(), signals.year_tokens.first())
    {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT * FROM papers WHERE LOWER(first_author) LIKE LOWER(?1) AND year = ?2 LIMIT 20",
        ) {
            let pat = format!("%{author}%");
            if let Ok(rows) = stmt.query_map(params![pat, year], entry_from_row) {
                for row in rows.flatten() {
                    let t = row.get("title").and_then(Value::as_str).unwrap_or("");
                    let mt = count_title_matches(t, &signals.title_like_tokens);
                    candidates.push(decorate_coverage(row, "author+year", mt, title_total, true, true));
                }
            }
        }
    }

    // author + title
    if let (Some(author), Some(tok)) = (
        signals.author_tokens.first(),
        signals.title_like_tokens.first(),
    ) {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT * FROM papers WHERE LOWER(first_author) LIKE LOWER(?1) AND LOWER(title) LIKE LOWER(?2) LIMIT 20",
        ) {
            if let Ok(rows) =
                stmt.query_map(params![format!("%{author}%"), format!("%{tok}%")], entry_from_row)
            {
                for row in rows.flatten() {
                    let t = row.get("title").and_then(Value::as_str).unwrap_or("");
                    let y = row.get("year").and_then(Value::as_str).unwrap_or("");
                    let mt = count_title_matches(t, &signals.title_like_tokens);
                    let ym = signals.year_tokens.first().is_some_and(|sy| sy == y);
                    candidates.push(decorate_coverage(row, "author+title", mt, title_total, true, ym));
                }
            }
        }
    }

    // year + title
    if let (Some(year), Some(tok)) = (
        signals.year_tokens.first(),
        signals.title_like_tokens.first(),
    ) {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT * FROM papers WHERE year = ?1 AND LOWER(title) LIKE LOWER(?2) LIMIT 20",
        ) {
            if let Ok(rows) = stmt.query_map(params![year, format!("%{tok}%")], entry_from_row) {
                for row in rows.flatten() {
                    let t = row.get("title").and_then(Value::as_str).unwrap_or("");
                    let fa = row
                        .get("first_author")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_lowercase();
                    let mt = count_title_matches(t, &signals.title_like_tokens);
                    let am = signals
                        .author_tokens
                        .first()
                        .is_some_and(|a| fa.contains(&a.to_lowercase()));
                    candidates.push(decorate_coverage(row, "year+title", mt, title_total, am, true));
                }
            }
        }
    }

    // relaxed title tokens
    let mut seen_rel: HashSet<String> = HashSet::new();
    for tok in &signals.title_like_tokens {
        if let Ok(mut stmt) =
            conn.prepare("SELECT * FROM papers WHERE LOWER(title) LIKE LOWER(?1) LIMIT 10")
        {
            if let Ok(rows) = stmt.query_map([format!("%{tok}%")], entry_from_row) {
                for row in rows.flatten() {
                    let k = row
                        .get("zotero_key")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    if k.is_empty() || !seen_rel.insert(k) {
                        continue;
                    }
                    let t = row.get("title").and_then(Value::as_str).unwrap_or("");
                    let fa = row
                        .get("first_author")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_lowercase();
                    let y = row.get("year").and_then(Value::as_str).unwrap_or("");
                    let mt = count_title_matches(t, &signals.title_like_tokens);
                    let am = signals
                        .author_tokens
                        .first()
                        .is_some_and(|a| fa.contains(&a.to_lowercase()));
                    let ym = signals.year_tokens.first().is_some_and(|sy| sy == y);
                    candidates.push(decorate_coverage(
                        row,
                        "relaxed_title",
                        mt,
                        title_total,
                        am,
                        ym,
                    ));
                }
            }
        }
    }

    // alias lookup
    if table_exists(conn, "paper_aliases") {
        let q_trim = query.trim();
        if let Ok(mut stmt) = conn.prepare(
            "SELECT p.* FROM papers p \
             JOIN paper_aliases a ON a.paper_id = p.zotero_key \
             WHERE a.alias_norm LIKE '%' || LOWER(?1) || '%' \
             LIMIT 20",
        ) {
            if let Ok(rows) = stmt.query_map([q_trim], entry_from_row) {
                for row in rows.flatten() {
                    candidates.push(decorate_coverage(row, "alias", 0, 0, false, false));
                }
            }
        }
    }

    // dedupe and sort by coverage_score descending
    let mut seen: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    for c in candidates {
        let key = c
            .get("zotero_key")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if !key.is_empty() && seen.insert(key) {
            out.push(c);
        }
    }
    out.sort_by(|a, b| {
        let sa = a.get("coverage_score").and_then(Value::as_u64).unwrap_or(0);
        let sb = b.get("coverage_score").and_then(Value::as_u64).unwrap_or(0);
        sb.cmp(&sa)
    });
    out
}

fn compute_health(entry: &Map<String, Value>) -> Value {
    let has_pdf = entry.get("has_pdf").and_then(Value::as_bool).unwrap_or(false);
    let pdf_path = entry.get("pdf_path").and_then(Value::as_str).unwrap_or("");
    let ocr_status = entry
        .get("ocr_status")
        .and_then(Value::as_str)
        .unwrap_or("pending");
    let note_path = entry.get("note_path").and_then(Value::as_str).unwrap_or("");

    let pdf_health = if !has_pdf || !pdf_path.is_empty() {
        "healthy"
    } else {
        "PDF path missing: run `paperforge sync` to regenerate"
    };
    let ocr_health = match ocr_status {
        "done" => "healthy",
        "pending" => "OCR pending: run `paperforge ocr`",
        "processing" => "OCR in progress: wait for completion",
        "failed" => "OCR failed: check meta.json error, then re-run `paperforge ocr`",
        "blocked" => "OCR blocked: check PDF accessibility, then re-run `paperforge ocr`",
        "nopdf" => "No PDF available for OCR: add PDF to Zotero entry",
        "done_incomplete" => "OCR incomplete: results validation failed — re-run `paperforge ocr`",
        _ => "OCR pending: run `paperforge ocr`",
    };
    let note_health = if note_path.is_empty() {
        "Formal note missing: run `paperforge sync` to regenerate"
    } else {
        "healthy"
    };

    let mut missing = Vec::new();
    for field in ["ai_path", "fulltext_path", "main_note_path"] {
        let v = entry.get(field).and_then(Value::as_str).unwrap_or("");
        if v.is_empty() {
            missing.push(field);
        }
    }
    let asset_health = if missing.is_empty() {
        "healthy".to_string()
    } else {
        format!(
            "Missing workspace paths: {}. Run `paperforge sync` to regenerate",
            missing.join(", ")
        )
    };

    json!({
        "pdf_health": pdf_health,
        "ocr_health": ocr_health,
        "note_health": note_health,
        "asset_health": asset_health,
    })
}

fn enrich_live_ocr(vault: &Path, entry: &mut Map<String, Value>) {
    let zk = entry
        .get("zotero_key")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if zk.is_empty() {
        return;
    }
    let ocr_dir = resolve_engine_dir(vault).join("ocr").join(zk);
    let fallback_status = entry
        .get("ocr_status")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();

    if let Some(manifest) = read_ocr_manifest(&ocr_dir) {
        if !manifest.corrupt {
            let mut submission_state = String::new();
            let mut ocr_job_id = String::new();
            let mut provider_batch_id = String::new();
            let mut error_msg = String::new();
            if let Ok(raw) = fs::read_to_string(ocr_dir.join("meta.json")) {
                if let Ok(meta) = serde_json::from_str::<Value>(&raw) {
                    submission_state = meta
                        .get("submission_state")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    ocr_job_id = meta
                        .get("ocr_job_id")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    provider_batch_id = meta
                        .get("provider_batch_id")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    error_msg = meta
                        .get("error")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                }
            }
            let status_str = if manifest.status.is_empty() {
                fallback_status
            } else {
                manifest.status
            };
            entry.insert(
                "live_ocr".to_string(),
                json!({
                    "ocr_status": status_str,
                    "submission_state": submission_state,
                    "ocr_job_id": ocr_job_id,
                    "provider_batch_id": provider_batch_id,
                    "error": error_msg,
                }),
            );
        }
    }
}

fn get_paper_status_conn(vault: &Path, conn: &Connection, query: &str) -> Option<Value> {
    let entries = lookup_paper(conn, query);
    if entries.is_empty() {
        return None;
    }
    if entries.len() > 1 {
        let candidates: Vec<Value> = entries
            .into_iter()
            .map(|e| {
                json!({
                    "zotero_key": e.get("zotero_key").cloned().unwrap_or(Value::Null),
                    "title": e.get("title").cloned().unwrap_or(Value::Null),
                    "year": e.get("year").cloned().unwrap_or(Value::Null),
                    "citation_key": e.get("citation_key").cloned().unwrap_or(Value::Null),
                    "lifecycle": e.get("lifecycle").cloned().unwrap_or(Value::Null),
                })
            })
            .collect();
        return Some(json!({
            "resolved": false,
            "candidates": candidates,
        }));
    }

    let mut entry = entries.into_iter().next()?;
    let zk = entry
        .get("zotero_key")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let mut assets = Vec::new();
    if table_exists(conn, "paper_assets") {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT asset_type, path, exists_on_disk FROM paper_assets WHERE paper_id = ?1",
        ) {
            if let Ok(rows) = stmt.query_map([zk.as_str()], |r| {
                Ok(json!({
                    "asset_type": r.get::<_, String>(0)?,
                    "path": r.get::<_, String>(1)?,
                    "exists_on_disk": r.get::<_, i64>(2)?,
                }))
            }) {
                assets = rows.flatten().collect();
            }
        }
    }
    let health = compute_health(&entry);
    entry.insert("health".to_string(), health);
    entry.insert("assets".to_string(), Value::Array(assets));
    entry.insert("resolved".to_string(), json!(true));
    let next_step = entry
        .get("next_step")
        .and_then(Value::as_str)
        .unwrap_or("");
    let rec = match next_step {
        "/pf-deep" => json!(format!("/pf-deep {zk}")),
        "ocr" => json!(format!("paperforge ocr --key {zk}")),
        "sync" => json!("paperforge sync"),
        _ => Value::Null,
    };
    entry.insert("recommended_action".to_string(), rec);
    enrich_live_ocr(vault, &mut entry);
    Some(Value::Object(entry))
}

fn handle_paper_lookup_cli(vault: &Path, argv: &[String]) -> Option<(i32, String, String)> {
    let json_mode = argv.iter().any(|a| a == "--json");
    if !json_mode {
        return None;
    }
    let mut from_path: Option<String> = None;
    let mut limit: usize = 5;
    let mut pos: Vec<String> = Vec::new();
    let mut i = 1usize;
    while i < argv.len() {
        let a = argv[i].as_str();
        match a {
            "--json" => i += 1,
            "--from-path" => {
                from_path = Some(argv.get(i + 1).cloned().unwrap_or_default());
                i += 2;
            }
            "--limit" => {
                limit = argv
                    .get(i + 1)
                    .and_then(|v| v.parse::<usize>().ok())
                    .unwrap_or(5);
                i += 2;
            }
            _ if a.starts_with("--") => {
                if let Some((flag, val)) = a.split_once('=') {
                    match flag {
                        "--from-path" => from_path = Some(val.to_string()),
                        "--limit" => limit = val.parse::<usize>().unwrap_or(5),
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
    let query = pos.first().cloned();
    if from_path.is_some() && query.is_some() {
        let err = pf_err(
            "paper-lookup",
            "VALIDATION_ERROR",
            "paper-lookup takes exactly one of query or --from-path",
            json!({}),
            &[],
        );
        return Some((1, format!("{err}\n"), String::new()));
    }
    if from_path.is_none() && query.is_none() {
        let err = pf_err(
            "paper-lookup",
            "VALIDATION_ERROR",
            "paper-lookup requires a query or --from-path",
            json!({}),
            &[],
        );
        return Some((1, format!("{err}\n"), String::new()));
    }

    if let Some(rel) = from_path {
        let identity = resolve_paper_context(vault, &rel);
        let data = json!({
            "intent": "paper-lookup",
            "identity": identity,
        });
        return Some((0, format!("{}\n", pf_ok("paper-lookup", data)), String::new()));
    }

    let q = query.unwrap_or_default();
    let db_path = resolve_engine_dir(vault).join("indexes").join("paperforge.db");
    let Some(conn) = open_readonly_db(&db_path) else {
        let env = json!({
            "ok": false,
            "command": "paper-lookup",
            "version": crate::config_ops::PF_VERSION,
            "data": {
                "intent": "paper-lookup",
                "query": q,
                "results": [],
                "route_explanation": {
                    "primary_arm": "lookup_paper",
                    "error": "database_not_found",
                },
            },
        });
        return Some((1, format!("{env}\n"), String::new()));
    };
    if !table_exists(&conn, "papers") {
        let err = pf_err(
            "paper-lookup",
            "INTERNAL_ERROR",
            "papers table missing from paperforge.db",
            json!({}),
            &[],
        );
        return Some((1, format!("{err}\n"), String::new()));
    }
    let mut results = lookup_paper(&conn, &q);
    results.truncate(limit.max(1));
    let count = results.len();
    let data = json!({
        "intent": "paper-lookup",
        "query": q,
        "results": results.into_iter().map(Value::Object).collect::<Vec<_>>(),
        "count": count,
        "next_action": if count == 0 {
            json!({ "kind": "broad_search_available" })
        } else {
            Value::Null
        },
    });
    Some((0, format!("{}\n", pf_ok("paper-lookup", data)), String::new()))
}

fn normalize_keys_list(raw: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in raw {
        for part in item.split([',', ' ', '\t', '\n']) {
            let trimmed = part.trim();
            if trimmed.is_empty() {
                continue;
            }
            let norm = if trimmed.len() == 8 && trimmed.bytes().all(|b| b.is_ascii_alphanumeric()) {
                trimmed.to_ascii_uppercase()
            } else {
                trimmed.to_string()
            };
            if seen.insert(norm.clone()) {
                out.push(norm);
            }
        }
    }
    out
}

fn handle_paper_status_cli(vault: &Path, argv: &[String]) -> Option<(i32, String, String)> {
    let json_mode = argv.iter().any(|a| a == "--json");
    if !json_mode {
        return None;
    }
    let mut raw_keys: Vec<String> = Vec::new();
    let mut has_keys_flag = false;
    let mut pos: Vec<String> = Vec::new();
    let mut i = 1usize;
    while i < argv.len() {
        let a = argv[i].as_str();
        if a == "--json" {
            i += 1;
            continue;
        }
        if a == "--keys" {
            has_keys_flag = true;
            i += 1;
            while i < argv.len() && !argv[i].starts_with('-') {
                raw_keys.push(argv[i].clone());
                i += 1;
            }
            continue;
        }
        if let Some(v) = a.strip_prefix("--keys=") {
            has_keys_flag = true;
            raw_keys.push(v.to_string());
            i += 1;
            continue;
        }
        if a.starts_with('-') {
            return None;
        }
        pos.push(a.to_string());
        i += 1;
    }

    let db_path = resolve_engine_dir(vault).join("indexes").join("paperforge.db");

    if has_keys_flag {
        let keys = normalize_keys_list(&raw_keys);
        if keys.is_empty() {
            let err = pf_err(
                "paper-status",
                "VALIDATION_ERROR",
                "--keys cannot be empty",
                json!({}),
                &[],
            );
            return Some((2, format!("{err}\n"), String::new()));
        }
        let conn_opt = open_readonly_db(&db_path);
        let mut papers = Vec::new();
        let mut missing = Vec::new();
        for k in keys {
            let st_opt = conn_opt.as_ref().and_then(|c| {
                if table_exists(c, "papers") {
                    get_paper_status_conn(vault, c, &k)
                } else {
                    None
                }
            });
            match st_opt {
                None => missing.push(k),
                Some(mut st) => {
                    if st.get("resolved").and_then(Value::as_bool) != Some(true) {
                        if let Some(obj) = st.as_object_mut() {
                            obj.insert("query".to_string(), json!(k));
                        }
                    }
                    papers.push(st);
                }
            }
        }
        let data = json!({
            "papers": papers,
            "missing": missing,
            "count": papers.len(),
        });
        return Some((0, format!("{}\n", pf_ok("paper-status", data)), String::new()));
    }

    let Some(query) = pos.first().map(String::as_str).filter(|s| !s.trim().is_empty()) else {
        let err = pf_err(
            "paper-status",
            "VALIDATION_ERROR",
            "query or --keys is required",
            json!({}),
            &[],
        );
        return Some((2, format!("{err}\n"), String::new()));
    };

    let status_opt = open_readonly_db(&db_path).and_then(|c| {
        if table_exists(&c, "papers") {
            get_paper_status_conn(vault, &c, query)
        } else {
            None
        }
    });
    match status_opt {
        Some(st) => Some((0, format!("{}\n", pf_ok("paper-status", st)), String::new())),
        None => {
            let err = json!({
                "ok": false,
                "command": "paper-status",
                "version": crate::config_ops::PF_VERSION,
                "data": {
                    "absence_proof": "multi-path lookup exhausted",
                    "diagnostics": ["action.paper_lookup_available"],
                },
                "error": {
                    "code": "PATH_NOT_FOUND",
                    "message": format!("No paper found for: {query}"),
                    "details": {},
                    "suggestions": [],
                },
            });
            Some((1, format!("{err}\n"), String::new()))
        }
    }
}

/// Native CLI fast-path for `paper-lookup` and `paper-status`.
pub fn try_handle_lookup_status_cli(vault: &Path, argv: &[String]) -> Option<(i32, String, String)> {
    match argv.first().map(String::as_str) {
        Some("paper-lookup") => handle_paper_lookup_cli(vault, argv),
        Some("paper-status") => handle_paper_status_cli(vault, argv),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::index_ops::ensure_schema;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static LS_TEST_SEQ: AtomicUsize = AtomicUsize::new(1);

    fn temp_vault(prefix: &str) -> PathBuf {
        let id = LS_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "pf_lookup_status_test_{prefix}_{}_{id}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join(".paperforge").join("indexes")).unwrap();
        fs::write(
            dir.join("paperforge.json"),
            r#"{"schema_version":2,"system_dir":".paperforge","resources_dir":"Resources","literature_dir":"Literature"}"#,
        )
        .unwrap();
        dir
    }

    fn seed_fixture(vault: &Path) {
        let note_rel = "Resources/Literature/Oncology/ABCD1234 - Test/note.md";
        let pdf_rel = "Resources/Literature/Oncology/ABCD1234 - Test/paper.pdf";
        let note_path = vault.join(note_rel);
        fs::create_dir_all(note_path.parent().unwrap()).unwrap();
        fs::write(note_path, "---\nzotero_key: ABCD1234\n---\n# Test\n").unwrap();
        fs::write(vault.join(pdf_rel), b"%PDF-1.4\n").unwrap();

        let index = json!({
            "items": [{
                "zotero_key": "ABCD1234",
                "citation_key": "lin2024onc",
                "title": "Tumor Microenvironment Study",
                "note_path": note_rel,
                "pdf_path": format!("[[{pdf_rel}]]"),
            }]
        });
        fs::write(
            vault.join(".paperforge/indexes/formal-library.json"),
            serde_json::to_vec(&index).unwrap(),
        )
        .unwrap();

        let db_path = vault.join(".paperforge/indexes/paperforge.db");
        let conn = Connection::open(&db_path).unwrap();
        ensure_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO papers (zotero_key, citation_key, title, year, doi, journal, first_author, has_pdf, ocr_status, deep_reading_status, lifecycle, next_step, pdf_path, note_path, main_note_path, fulltext_path, ai_path) \
             VALUES ('ABCD1234', 'lin2024onc', 'Tumor Microenvironment Study', '2024', '10.1000/onc.2024', 'Nature', 'Lin', 1, 'done', 'pending', 'fulltext_ready', '/pf-deep', ?1, ?2, ?2, 'ft.md', 'ai')",
            params![pdf_rel, note_rel],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO paper_assets (paper_id, asset_type, path, exists_on_disk) \
             VALUES ('ABCD1234', 'fulltext', 'ft.md', 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO paper_aliases (paper_id, alias, alias_norm, alias_type) \
             VALUES ('ABCD1234', 'TME Study', 'tme study', 'short_title')",
            [],
        )
        .unwrap();

        // v2 bundle manifest only (no meta.json) to test unified live_ocr enrichment
        let ocr_dir = vault.join(".paperforge/ocr/ABCD1234");
        fs::create_dir_all(&ocr_dir).unwrap();
        fs::write(
            ocr_dir.join("bundle.manifest.json"),
            r#"{"schema_version":"2.0","result_hash":"abc123"}"#,
        )
        .unwrap();
    }

    #[test]
    fn paper_lookup_from_path_all_branches() {
        let vault = temp_vault("fp");
        seed_fixture(&vault);

        // 1. note_path exact
        let (rc, out, _) = try_handle_lookup_status_cli(
            &vault,
            &[
                "paper-lookup".into(),
                "--from-path".into(),
                "Resources/Literature/Oncology/ABCD1234 - Test/note.md".into(),
                "--json".into(),
            ],
        )
        .unwrap();
        assert_eq!(rc, 0, "out={out}");
        let v: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["data"]["identity"]["kind"], "paper");
        assert_eq!(v["data"]["identity"]["zotero_key"], "ABCD1234");

        // 2. pdf_path unwrapping [[...]]
        let (rc2, out2, _) = try_handle_lookup_status_cli(
            &vault,
            &[
                "paper-lookup".into(),
                "--from-path".into(),
                "Resources/Literature/Oncology/ABCD1234 - Test/paper.pdf".into(),
                "--json".into(),
            ],
        )
        .unwrap();
        assert_eq!(rc2, 0);
        let v2: Value = serde_json::from_str(&out2).unwrap();
        assert_eq!(v2["data"]["identity"]["zotero_key"], "ABCD1234");

        // 3. note frontmatter fallback
        let extra_note = vault.join("scratch.md");
        fs::write(&extra_note, "---\nzotero_key: ABCD1234\n---\n").unwrap();
        let (rc3, out3, _) = try_handle_lookup_status_cli(
            &vault,
            &[
                "paper-lookup".into(),
                "--from-path".into(),
                "scratch.md".into(),
                "--json".into(),
            ],
        )
        .unwrap();
        assert_eq!(rc3, 0);
        let v3: Value = serde_json::from_str(&out3).unwrap();
        assert_eq!(v3["data"]["identity"]["zotero_key"], "ABCD1234");

        // 4. workspace folder key verified vs unknown fail-closed
        let (rc4, out4, _) = try_handle_lookup_status_cli(
            &vault,
            &[
                "paper-lookup".into(),
                "--from-path".into(),
                "Resources/Literature/Oncology/ABCD1234 - Test/extra.txt".into(),
                "--json".into(),
            ],
        )
        .unwrap();
        assert_eq!(rc4, 0);
        let v4: Value = serde_json::from_str(&out4).unwrap();
        assert_eq!(v4["data"]["identity"]["zotero_key"], "ABCD1234");

        let (_rc5, out5, _) = try_handle_lookup_status_cli(
            &vault,
            &[
                "paper-lookup".into(),
                "--from-path".into(),
                "Resources/Literature/Oncology/ZZZZ9999 - Unknown/extra.txt".into(),
                "--json".into(),
            ],
        )
        .unwrap();
        let v5: Value = serde_json::from_str(&out5).unwrap();
        assert_eq!(v5["data"]["identity"]["kind"], "unknown");

        // 5. .base domain dir
        let (rc6, out6, _) = try_handle_lookup_status_cli(
            &vault,
            &[
                "paper-lookup".into(),
                "--from-path".into(),
                "Bases/Oncology.base".into(),
                "--json".into(),
            ],
        )
        .unwrap();
        assert_eq!(rc6, 0);
        let v6: Value = serde_json::from_str(&out6).unwrap();
        assert_eq!(v6["data"]["identity"]["kind"], "domain");
        assert_eq!(v6["data"]["identity"]["domain"], "Oncology");

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn paper_lookup_query_and_paper_status() {
        let vault = temp_vault("qs");
        seed_fixture(&vault);

        // Positional alias lookup
        let (rc, out, _) = try_handle_lookup_status_cli(
            &vault,
            &["paper-lookup".into(), "TME Study".into(), "--json".into()],
        )
        .unwrap();
        assert_eq!(rc, 0, "out={out}");
        let lv: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(lv["data"]["count"], 1);
        assert_eq!(lv["data"]["results"][0]["zotero_key"], "ABCD1234");

        // Single status with v2 bundle live_ocr enrichment
        let (rc_s, out_s, _) = try_handle_lookup_status_cli(
            &vault,
            &["paper-status".into(), "ABCD1234".into(), "--json".into()],
        )
        .unwrap();
        assert_eq!(rc_s, 0, "out={out_s}");
        let sv: Value = serde_json::from_str(&out_s).unwrap();
        assert_eq!(sv["data"]["resolved"], true);
        assert_eq!(sv["data"]["live_ocr"]["ocr_status"], "done");
        assert_eq!(sv["data"]["assets"].as_array().unwrap().len(), 1);
        assert_eq!(sv["data"]["health"]["ocr_health"], "healthy");
        assert_eq!(sv["data"]["recommended_action"], "/pf-deep ABCD1234");

        // Batch --keys
        let (rc_k, out_k, _) = try_handle_lookup_status_cli(
            &vault,
            &[
                "paper-status".into(),
                "--keys".into(),
                "ABCD1234".into(),
                "MISS0001".into(),
                "--json".into(),
            ],
        )
        .unwrap();
        assert_eq!(rc_k, 0, "out={out_k}");
        let kv: Value = serde_json::from_str(&out_k).unwrap();
        assert_eq!(kv["data"]["count"], 1);
        assert_eq!(kv["data"]["missing"], json!(["MISS0001"]));

        // Missing single key returns exit 1
        let (rc_m, out_m, _) = try_handle_lookup_status_cli(
            &vault,
            &["paper-status".into(), "MISS0001".into(), "--json".into()],
        )
        .unwrap();
        assert_eq!(rc_m, 1);
        let mv: Value = serde_json::from_str(&out_m).unwrap();
        assert_eq!(mv["error"]["code"], "PATH_NOT_FOUND");

        let _ = fs::remove_dir_all(&vault);
    }
}
