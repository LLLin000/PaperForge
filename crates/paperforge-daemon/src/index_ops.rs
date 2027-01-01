//! Native Rust `memory build` and `memory status` indexer for `paperforge.db`.
//!
//! Ensures the exact `CURRENT_SCHEMA_VERSION = 7` SQLite schema, indexes, and
//! FTS5 triggers used by Python (`paperforge/memory/schema.py`) and read by
//! `query_ops.rs`, `board_ops.rs`, and `annotations_ops.rs`.
//!
//! Invariants:
//! - Acquires the cross-process advisory lock `paperforge.db.write.lock`
//! - Uses WAL mode and a single atomic transaction for publication
//! - Preserves Tier-0 user tables (`reading_log`, `project_log`,
//!   `paper_annotations`, `paper_memory_cards`, `paper_memory_history`) and
//!   vector metadata (`vec_*_meta`, `lineage`, `build_state`) across rebuilds
//! - Falls through (`return None`) on `--embed` or any unrecognized flag

use crate::config_ops::{pf_err, pf_ok, PF_VERSION};
use crate::mcp::{bump_vault_state_seq, format_unix_iso_utc};
use crate::platform::{acquire_advisory_lock, atomic_write_bytes};
use crate::query_ops::resolve_engine_dir;
use rusqlite::{params, Connection, OpenFlags};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const CURRENT_SCHEMA_VERSION: i64 = 7;
const DB_WRITE_LOCK_TIMEOUT_MS: u64 = 10_000;
const DEFAULT_MAX_UNIT_TOKENS: usize = 384;

const SCHEMA_DDL: &str = r#"
CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS papers (
    zotero_key           TEXT PRIMARY KEY,
    citation_key         TEXT NOT NULL DEFAULT '',
    title                TEXT NOT NULL,
    year                 TEXT,
    doi                  TEXT,
    pmid                 TEXT,
    journal              TEXT,
    first_author         TEXT,
    authors_json         TEXT,
    abstract             TEXT,
    domain               TEXT,
    collection_path      TEXT,
    collections_json     TEXT,
    has_pdf              INTEGER NOT NULL DEFAULT 0,
    do_ocr               INTEGER,
    analyze              INTEGER,
    ocr_status           TEXT,
    deep_reading_status  TEXT,
    ocr_job_id           TEXT,
    impact_factor        REAL,
    impact_factor_source TEXT DEFAULT '',
    journal_partition    TEXT DEFAULT '',
    lifecycle            TEXT,
    maturity_level       INTEGER,
    maturity_name        TEXT,
    next_step            TEXT,
    pdf_path             TEXT,
    note_path            TEXT,
    main_note_path       TEXT,
    paper_root           TEXT,
    fulltext_path        TEXT,
    ocr_md_path          TEXT,
    ocr_json_path        TEXT,
    ai_path              TEXT,
    deep_reading_md_path TEXT,
    updated_at           TEXT
);

CREATE TABLE IF NOT EXISTS paper_assets (
    paper_id       TEXT NOT NULL,
    asset_type     TEXT NOT NULL,
    path           TEXT NOT NULL,
    exists_on_disk INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (paper_id, asset_type),
    FOREIGN KEY (paper_id) REFERENCES papers(zotero_key)
);

CREATE TABLE IF NOT EXISTS paper_aliases (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    paper_id   TEXT NOT NULL,
    alias      TEXT NOT NULL,
    alias_norm TEXT NOT NULL,
    alias_type TEXT NOT NULL,
    FOREIGN KEY (paper_id) REFERENCES papers(zotero_key)
);

CREATE VIRTUAL TABLE IF NOT EXISTS paper_fts USING fts5(
    zotero_key,
    citation_key,
    title,
    first_author,
    authors_json,
    abstract,
    journal,
    domain,
    collection_path,
    collections_json,
    content='papers',
    content_rowid='rowid'
);

CREATE TABLE IF NOT EXISTS paper_events (
    event_id     INTEGER PRIMARY KEY AUTOINCREMENT,
    paper_id     TEXT NOT NULL,
    event_type   TEXT NOT NULL,
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    payload_json TEXT,
    FOREIGN KEY (paper_id) REFERENCES papers(zotero_key)
);

CREATE TABLE IF NOT EXISTS reading_log (
    id          TEXT PRIMARY KEY,
    paper_id    TEXT NOT NULL,
    project     TEXT DEFAULT '',
    section     TEXT NOT NULL,
    excerpt     TEXT NOT NULL,
    context     TEXT DEFAULT '',
    usage       TEXT NOT NULL,
    note        TEXT DEFAULT '',
    tags_json   TEXT DEFAULT '[]',
    created_at  TEXT NOT NULL,
    agent       TEXT DEFAULT '',
    verified    INTEGER DEFAULT 0,
    FOREIGN KEY (paper_id) REFERENCES papers(zotero_key)
);

CREATE TABLE IF NOT EXISTS project_log (
    id                  TEXT PRIMARY KEY,
    project             TEXT NOT NULL,
    date                TEXT NOT NULL,
    type                TEXT NOT NULL,
    title               TEXT NOT NULL,
    decisions_json      TEXT DEFAULT '[]',
    detours_json        TEXT DEFAULT '[]',
    reusable_json       TEXT DEFAULT '[]',
    todos_json          TEXT DEFAULT '[]',
    related_papers_json TEXT DEFAULT '[]',
    tags_json           TEXT DEFAULT '[]',
    created_at          TEXT NOT NULL,
    agent               TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS body_units (
    unit_id            TEXT PRIMARY KEY,
    paper_id           TEXT NOT NULL,
    section_path       TEXT NOT NULL,
    section_path_json  TEXT NOT NULL DEFAULT '[]',
    section_level      INTEGER NOT NULL DEFAULT 0,
    section_title      TEXT NOT NULL DEFAULT '',
    node_id            TEXT NOT NULL DEFAULT '',
    unit_text          TEXT NOT NULL,
    unit_kind          TEXT NOT NULL DEFAULT 'body',
    part_ordinal       INTEGER NOT NULL DEFAULT 0,
    page_span_json     TEXT NOT NULL,
    block_span_json    TEXT NOT NULL,
    token_estimate     INTEGER NOT NULL,
    indexable          INTEGER NOT NULL,
    veto_reason        TEXT NOT NULL,
    quality_hints_json TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS body_units_fts USING fts5(
    unit_id,
    paper_id,
    section_path,
    unit_text,
    content='body_units',
    content_rowid='rowid'
);

CREATE TABLE IF NOT EXISTS object_units (
    unit_id            TEXT PRIMARY KEY,
    paper_id           TEXT NOT NULL,
    section_path       TEXT NOT NULL,
    node_id            TEXT NOT NULL DEFAULT '',
    section_path_json  TEXT NOT NULL DEFAULT '[]',
    object_kind        TEXT NOT NULL,
    object_label       TEXT NOT NULL,
    caption_text       TEXT NOT NULL,
    nearby_body_text   TEXT NOT NULL DEFAULT '',
    page_span_json     TEXT NOT NULL,
    block_span_json    TEXT NOT NULL,
    token_estimate     INTEGER NOT NULL DEFAULT 0,
    indexable          INTEGER NOT NULL DEFAULT 1,
    veto_reason        TEXT NOT NULL DEFAULT '',
    quality_hints_json TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS vec_fulltext_meta (
    rowid       INTEGER PRIMARY KEY,
    paper_id    TEXT NOT NULL,
    chunk_index INTEGER,
    text        TEXT,
    source      TEXT
);

CREATE TABLE IF NOT EXISTS vec_body_meta (
    rowid                    INTEGER PRIMARY KEY,
    paper_id                 TEXT NOT NULL,
    chunk_index              INTEGER,
    unit_id                  TEXT NOT NULL DEFAULT '',
    text                     TEXT,
    text_sha256              TEXT NOT NULL DEFAULT '',
    body_units_hash          TEXT,
    retrieval_policy_version TEXT
);

CREATE TABLE IF NOT EXISTS vec_objects_meta (
    rowid                    INTEGER PRIMARY KEY,
    paper_id                 TEXT NOT NULL,
    chunk_index              INTEGER,
    unit_id                  TEXT NOT NULL DEFAULT '',
    text                     TEXT,
    text_sha256              TEXT NOT NULL DEFAULT '',
    object_units_hash        TEXT,
    retrieval_policy_version TEXT
);

CREATE TABLE IF NOT EXISTS lineage (
    paper_id           TEXT NOT NULL,
    layer              TEXT NOT NULL,
    identity           TEXT NOT NULL,
    derived_from       TEXT,
    embedding_identity TEXT,
    updated_at         TEXT NOT NULL,
    PRIMARY KEY (paper_id, layer)
);

CREATE TABLE IF NOT EXISTS build_state (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS paper_annotations (
    ann_id         TEXT PRIMARY KEY,
    paper_id       TEXT NOT NULL,
    page           INTEGER NOT NULL,
    kind           TEXT NOT NULL DEFAULT 'highlight',
    color          TEXT NOT NULL DEFAULT 'yellow',
    intent         TEXT NOT NULL DEFAULT 'general',
    author         TEXT NOT NULL DEFAULT 'user',
    lens           TEXT NOT NULL DEFAULT '',
    grounding_tier TEXT NOT NULL DEFAULT 'manual',
    exact_text     TEXT NOT NULL DEFAULT '',
    comment        TEXT NOT NULL DEFAULT '',
    section_path   TEXT NOT NULL DEFAULT '',
    block_id       TEXT NOT NULL DEFAULT '',
    figure_id      TEXT NOT NULL DEFAULT '',
    rects_json     TEXT NOT NULL DEFAULT '[]',
    crop_asset_rel TEXT NOT NULL DEFAULT '',
    embed_wikilink TEXT NOT NULL DEFAULT '',
    tags_json      TEXT NOT NULL DEFAULT '[]',
    style_json     TEXT NOT NULL DEFAULT '{}',
    pdf_sha256     TEXT NOT NULL DEFAULT '',
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL,
    FOREIGN KEY (paper_id) REFERENCES papers(zotero_key)
);

CREATE TABLE IF NOT EXISTS paper_memory_cards (
    zotero_key TEXT NOT NULL,
    facet      TEXT NOT NULL,
    content    TEXT NOT NULL DEFAULT '',
    revision   INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (zotero_key, facet),
    FOREIGN KEY (zotero_key) REFERENCES papers(zotero_key)
);

CREATE TABLE IF NOT EXISTS paper_memory_history (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    zotero_key TEXT NOT NULL,
    facet      TEXT NOT NULL,
    content    TEXT NOT NULL DEFAULT '',
    revision   INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workspace_registry (
    zotero_key        TEXT PRIMARY KEY,
    domain            TEXT NOT NULL DEFAULT '',
    workspace_relpath TEXT NOT NULL,
    main_note_relpath TEXT NOT NULL DEFAULT '',
    dir_mtime_ns      INTEGER NOT NULL DEFAULT 0,
    identity_source   TEXT NOT NULL DEFAULT '',
    status            TEXT NOT NULL DEFAULT 'active',
    verified_at       TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ocr_catalog (
    zotero_key            TEXT PRIMARY KEY,
    ocr_status            TEXT NOT NULL DEFAULT '',
    tier0_truth_intact    INTEGER NOT NULL DEFAULT 0,
    result_json_sha256    TEXT NOT NULL DEFAULT '',
    has_blocks_raw        INTEGER NOT NULL DEFAULT 0,
    has_blocks_structured INTEGER NOT NULL DEFAULT 0,
    has_fulltext          INTEGER NOT NULL DEFAULT 0,
    pipeline_version      TEXT NOT NULL DEFAULT '',
    salvage_action        TEXT NOT NULL DEFAULT '',
    derived_defects_json  TEXT NOT NULL DEFAULT '[]',
    ocr_engine_version    TEXT NOT NULL DEFAULT '',
    stage_versions_json   TEXT NOT NULL DEFAULT '{}',
    signal_flags          INTEGER NOT NULL DEFAULT 0,
    upgrade_error_class   TEXT NOT NULL DEFAULT '',
    upgrade_error_code    TEXT NOT NULL DEFAULT '',
    upgrade_error_msg     TEXT NOT NULL DEFAULT '',
    upgrade_failed_sig    TEXT NOT NULL DEFAULT '',
    plan_facts_json       TEXT NOT NULL DEFAULT '',
    upgrade_retry_count   INTEGER NOT NULL DEFAULT 0,
    updated_at            TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS vault_kv (
    key        TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS engine_jobs (
    job_id       TEXT PRIMARY KEY,
    job_type     TEXT NOT NULL,
    target_key   TEXT NOT NULL DEFAULT '',
    status       TEXT NOT NULL DEFAULT 'pending',
    payload_json TEXT NOT NULL DEFAULT '{}',
    attempts     INTEGER NOT NULL DEFAULT 0,
    last_error   TEXT NOT NULL DEFAULT '',
    updated_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS org_folders (
    id         TEXT PRIMARY KEY,
    parent_id  TEXT,
    name       TEXT NOT NULL,
    color      TEXT DEFAULT '',
    sort_order INTEGER DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS org_memberships (
    folder_id  TEXT NOT NULL,
    paper_key  TEXT NOT NULL,
    added_at   TEXT NOT NULL,
    PRIMARY KEY (folder_id, paper_key),
    FOREIGN KEY (folder_id) REFERENCES org_folders(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_papers_doi ON papers(doi);
CREATE INDEX IF NOT EXISTS idx_papers_doi_lower ON papers(LOWER(COALESCE(doi, '')));
CREATE INDEX IF NOT EXISTS idx_papers_citation_key ON papers(citation_key);
CREATE INDEX IF NOT EXISTS idx_papers_domain ON papers(domain);
CREATE INDEX IF NOT EXISTS idx_papers_domain_lower ON papers(LOWER(COALESCE(domain, '')));
CREATE INDEX IF NOT EXISTS idx_papers_year ON papers(year);
CREATE INDEX IF NOT EXISTS idx_papers_ocr_status ON papers(ocr_status);
CREATE INDEX IF NOT EXISTS idx_papers_deep_status ON papers(deep_reading_status);
CREATE INDEX IF NOT EXISTS idx_papers_lifecycle ON papers(lifecycle);
CREATE INDEX IF NOT EXISTS idx_papers_next_step ON papers(next_step);
CREATE INDEX IF NOT EXISTS idx_body_units_paper_indexable ON body_units(paper_id, indexable);
CREATE INDEX IF NOT EXISTS idx_object_units_paper_indexable ON object_units(paper_id, indexable);
CREATE INDEX IF NOT EXISTS idx_vec_body_meta_paper_unit ON vec_body_meta(paper_id, unit_id);
CREATE INDEX IF NOT EXISTS idx_vec_objects_meta_paper_unit ON vec_objects_meta(paper_id, unit_id);
CREATE INDEX IF NOT EXISTS idx_vec_fulltext_meta_paper ON vec_fulltext_meta(paper_id);
CREATE INDEX IF NOT EXISTS idx_aliases_paper ON paper_aliases(paper_id);
CREATE INDEX IF NOT EXISTS idx_aliases_alias ON paper_aliases(alias);
CREATE INDEX IF NOT EXISTS idx_aliases_alias_norm ON paper_aliases(alias_norm);
CREATE INDEX IF NOT EXISTS idx_events_paper ON paper_events(paper_id);
CREATE INDEX IF NOT EXISTS idx_events_type ON paper_events(event_type);
CREATE INDEX IF NOT EXISTS idx_events_time ON paper_events(created_at);
CREATE INDEX IF NOT EXISTS idx_paper_annotations_paper ON paper_annotations(paper_id, page);
CREATE INDEX IF NOT EXISTS idx_paper_memory_history_key ON paper_memory_history(zotero_key, facet, id);
CREATE INDEX IF NOT EXISTS idx_workspace_registry_domain ON workspace_registry(domain);
CREATE INDEX IF NOT EXISTS idx_ocr_catalog_salvage ON ocr_catalog(salvage_action);
CREATE INDEX IF NOT EXISTS idx_engine_jobs_status ON engine_jobs(job_type, status);
CREATE INDEX IF NOT EXISTS idx_org_folders_parent ON org_folders(parent_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_org_memberships_paper ON org_memberships(paper_key);
"#;

const PAPERS_AI_TRIGGER: &str = r#"CREATE TRIGGER IF NOT EXISTS papers_ai AFTER INSERT ON papers BEGIN
    INSERT INTO paper_fts(rowid, zotero_key, citation_key, title, first_author, authors_json, abstract, journal, domain, collection_path, collections_json)
    VALUES (new.rowid, new.zotero_key, new.citation_key, new.title, new.first_author, new.authors_json, new.abstract, new.journal, new.domain, new.collection_path, new.collections_json);
END;"#;

const PAPERS_AD_TRIGGER: &str = r#"CREATE TRIGGER IF NOT EXISTS papers_ad AFTER DELETE ON papers BEGIN
    INSERT INTO paper_fts(paper_fts, rowid, zotero_key, citation_key, title, first_author, authors_json, abstract, journal, domain, collection_path, collections_json)
    VALUES ('delete', old.rowid, old.zotero_key, old.citation_key, old.title, old.first_author, old.authors_json, old.abstract, old.journal, old.domain, old.collection_path, old.collections_json);
END;"#;

const PAPERS_AU_TRIGGER: &str = r#"CREATE TRIGGER IF NOT EXISTS papers_au AFTER UPDATE ON papers BEGIN
    INSERT INTO paper_fts(paper_fts, rowid, zotero_key, citation_key, title, first_author, authors_json, abstract, journal, domain, collection_path, collections_json)
    VALUES ('delete', old.rowid, old.zotero_key, old.citation_key, old.title, old.first_author, old.authors_json, old.abstract, old.journal, old.domain, old.collection_path, old.collections_json);
    INSERT INTO paper_fts(rowid, zotero_key, citation_key, title, first_author, authors_json, abstract, journal, domain, collection_path, collections_json)
    VALUES (new.rowid, new.zotero_key, new.citation_key, new.title, new.first_author, new.authors_json, new.abstract, new.journal, new.domain, new.collection_path, new.collections_json);
END;"#;

fn now_utc_iso() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or(Duration::ZERO)
        .as_secs();
    format_unix_iso_utc(secs)
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    let digest = h.finalize();
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(out, "{b:02x}");
    }
    out
}

/// Deterministic canonical JSON string matching Python `json.dumps(v, sort_keys=True, ensure_ascii=False)`.
fn write_canonical_py_json(val: &Value, out: &mut String) {
    match val {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => out.push_str(&n.to_string()),
        Value::String(s) => {
            if let Ok(enc) = serde_json::to_string(s) {
                out.push_str(&enc);
            } else {
                out.push_str("\"\"");
            }
        }
        Value::Array(arr) => {
            out.push('[');
            for (i, item) in arr.iter().enumerate() {
                if i > 0 {
                    out.push_str(", ");
                }
                write_canonical_py_json(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            out.push('{');
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            for (i, k) in keys.iter().enumerate() {
                if i > 0 {
                    out.push_str(", ");
                }
                if let Ok(enc) = serde_json::to_string(k) {
                    out.push_str(&enc);
                } else {
                    out.push_str("\"\"");
                }
                out.push_str(": ");
                write_canonical_py_json(&map[*k], out);
            }
            out.push('}');
        }
    }
}

pub fn compute_index_hash(items: &[Value]) -> String {
    let mut sorted: Vec<&Value> = items.iter().collect();
    sorted.sort_by(|a, b| {
        let ka = a.get("zotero_key").and_then(Value::as_str).unwrap_or("");
        let kb = b.get("zotero_key").and_then(Value::as_str).unwrap_or("");
        ka.cmp(kb)
    });
    let mut buf = String::with_capacity(items.len().saturating_mul(256).max(64));
    buf.push('[');
    for (i, item) in sorted.iter().enumerate() {
        if i > 0 {
            buf.push_str(", ");
        }
        write_canonical_py_json(item, &mut buf);
    }
    buf.push(']');
    sha256_hex(buf.as_bytes())
}

pub fn read_formal_library_envelope(vault: &Path) -> Option<(Vec<Value>, String, PathBuf)> {
    let engine = resolve_engine_dir(vault);
    let idx_path = engine.join("indexes").join("formal-library.json");
    if !idx_path.is_file() {
        return None;
    }
    let raw = fs::read_to_string(&idx_path).ok()?;
    let val: Value = serde_json::from_str(&raw).ok()?;
    match val {
        Value::Array(items) => Some((items, String::new(), idx_path)),
        Value::Object(obj) => {
            let items = obj
                .get("items")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let generated_at = obj
                .get("generated_at")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            Some((items, generated_at, idx_path))
        }
        _ => None,
    }
}

pub fn ensure_schema(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(SCHEMA_DDL)?;
    // Additive column upgrades for older v7 databases.
    let existing_paper_cols = table_columns(conn, "papers");
    for (col_name, col_def) in [
        ("impact_factor_source", "TEXT DEFAULT ''"),
        ("journal_partition", "TEXT DEFAULT ''"),
    ] {
        if !existing_paper_cols.iter().any(|c| c == col_name) {
            let _ = conn.execute(
                &format!("ALTER TABLE papers ADD COLUMN {col_name} {col_def}"),
                [],
            );
        }
    }
    let existing_ocr_cols = table_columns(conn, "ocr_catalog");
    for (col_name, col_def) in [
        ("ocr_engine_version", "TEXT NOT NULL DEFAULT ''"),
        ("stage_versions_json", "TEXT NOT NULL DEFAULT '{}'"),
        ("signal_flags", "INTEGER NOT NULL DEFAULT 0"),
        ("upgrade_error_class", "TEXT NOT NULL DEFAULT ''"),
        ("upgrade_error_code", "TEXT NOT NULL DEFAULT ''"),
        ("upgrade_error_msg", "TEXT NOT NULL DEFAULT ''"),
        ("upgrade_failed_sig", "TEXT NOT NULL DEFAULT ''"),
        ("plan_facts_json", "TEXT NOT NULL DEFAULT ''"),
        ("upgrade_retry_count", "INTEGER NOT NULL DEFAULT 0"),
    ] {
        if !existing_ocr_cols.iter().any(|c| c == col_name) {
            let _ = conn.execute(
                &format!("ALTER TABLE ocr_catalog ADD COLUMN {col_name} {col_def}"),
                [],
            );
        }
    }
    let existing_ann_cols = table_columns(conn, "paper_annotations");
    for (col_name, col_def) in [
        ("author", "TEXT NOT NULL DEFAULT 'user'"),
        ("lens", "TEXT NOT NULL DEFAULT ''"),
        ("grounding_tier", "TEXT NOT NULL DEFAULT 'manual'"),
        ("style_json", "TEXT NOT NULL DEFAULT '{}'"),
    ] {
        if !existing_ann_cols.iter().any(|c| c == col_name) {
            let _ = conn.execute(
                &format!("ALTER TABLE paper_annotations ADD COLUMN {col_name} {col_def}"),
                [],
            );
        }
    }
    conn.execute_batch(PAPERS_AI_TRIGGER)?;
    conn.execute_batch(PAPERS_AD_TRIGGER)?;
    conn.execute_batch(PAPERS_AU_TRIGGER)?;
    conn.execute(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?1)",
        [CURRENT_SCHEMA_VERSION.to_string()],
    )?;
    Ok(())
}

fn table_columns(conn: &Connection, table: &str) -> Vec<String> {
    let Ok(mut stmt) = conn.prepare(&format!("PRAGMA table_info({table})")) else {
        return Vec::new();
    };
    stmt.query_map([], |r| r.get::<_, String>(1))
        .ok()
        .map(|it| it.filter_map(Result::ok).collect())
        .unwrap_or_default()
}

fn get_schema_version(conn: &Connection) -> i64 {
    conn.query_row(
        "SELECT value FROM meta WHERE key = 'schema_version'",
        [],
        |r| r.get::<_, String>(0),
    )
    .ok()
    .and_then(|s| s.parse::<i64>().ok())
    .unwrap_or(0)
}

fn str_field(v: &Value, key: &str) -> String {
    match v.get(key) {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}

fn compute_lifecycle(entry: &Value) -> &'static str {
    let has_pdf = entry.get("has_pdf").and_then(Value::as_bool).unwrap_or(false);
    let ocr_status = entry
        .get("ocr_status")
        .and_then(Value::as_str)
        .unwrap_or("pending");
    let deep_status = entry
        .get("deep_reading_status")
        .and_then(Value::as_str)
        .unwrap_or("pending");
    if !has_pdf {
        "indexed"
    } else if ocr_status == "done" {
        if deep_status == "done" {
            "deep_read_done"
        } else {
            "fulltext_ready"
        }
    } else {
        "pdf_ready"
    }
}

fn compute_maturity(entry: &Value) -> (i64, &'static str) {
    let has_pdf = entry.get("has_pdf").and_then(Value::as_bool).unwrap_or(false);
    let ocr_done = entry
        .get("ocr_status")
        .and_then(Value::as_str)
        .unwrap_or("pending")
        == "done";
    let deep_done = compute_lifecycle(entry) == "deep_read_done";
    if !has_pdf {
        (1, "Indexed")
    } else if !ocr_done {
        (2, "PDF Ready")
    } else if !deep_done {
        (3, "Fulltext Ready")
    } else {
        (4, "Deep Read")
    }
}

fn compute_next_step(entry: &Value) -> &'static str {
    let has_pdf = entry.get("has_pdf").and_then(Value::as_bool).unwrap_or(false);
    let ocr_status = entry
        .get("ocr_status")
        .and_then(Value::as_str)
        .unwrap_or("pending");
    let deep_status = entry
        .get("deep_reading_status")
        .and_then(Value::as_str)
        .unwrap_or("pending");
    if matches!(ocr_status, "failed" | "blocked" | "done_incomplete") {
        return "ocr";
    }
    if !has_pdf {
        return "sync";
    }
    if matches!(ocr_status, "pending" | "nopdf") {
        return "ocr";
    }
    if ocr_status == "processing" {
        return "ready";
    }
    if str_field(entry, "note_path").is_empty()
        || str_field(entry, "main_note_path").is_empty()
        || str_field(entry, "ai_path").is_empty()
    {
        return "sync";
    }
    if ocr_status == "done" && deep_status == "pending" {
        return "/pf-deep";
    }
    "ready"
}

fn is_cjk(ch: char) -> bool {
    matches!(
        ch,
        '\u{3400}'..='\u{4dbf}'
            | '\u{4e00}'..='\u{9fff}'
            | '\u{3040}'..='\u{30ff}'
            | '\u{ac00}'..='\u{d7af}'
    )
}

fn estimate_tokens(text: &str) -> usize {
    if text.is_empty() {
        return 0;
    }
    let mut cjk = 0usize;
    let mut other = 0usize;
    for ch in text.chars() {
        if is_cjk(ch) {
            cjk += 1;
        } else {
            other += 1;
        }
    }
    if cjk == 0 {
        other / 4
    } else {
        ((cjk as f64) * 1.3 + (other as f64) / 4.0) as usize
    }
}

struct BodyUnitRow {
    unit_id: String,
    paper_id: String,
    section_path: String,
    section_path_json: String,
    section_level: i64,
    section_title: String,
    node_id: String,
    unit_text: String,
    part_ordinal: i64,
    page_span_json: String,
    block_span_json: String,
    token_estimate: i64,
    indexable: i64,
}

fn extract_body_units_from_blocks(paper_id: &str, blocks_path: &Path) -> Vec<BodyUnitRow> {
    let Ok(raw) = fs::read_to_string(blocks_path) else {
        return Vec::new();
    };
    let mut groups: BTreeMap<String, Vec<(String, i64, String)>> = BTreeMap::new();
    let mut order: Vec<String> = Vec::new();
    let mut seen_sections: HashSet<String> = HashSet::new();

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(b) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let role = b
            .get("role")
            .or_else(|| b.get("role_candidate"))
            .and_then(Value::as_str)
            .unwrap_or("text")
            .to_ascii_lowercase();
        if matches!(role.as_str(), "reference_item" | "reference_heading") {
            continue;
        }
        let text = b.get("text").and_then(Value::as_str).unwrap_or("").trim();
        if text.is_empty() {
            continue;
        }
        let section_path = b
            .get("section_path")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Body")
            .to_string();
        let page = b.get("page").and_then(Value::as_i64).unwrap_or(0);
        let bid = match b.get("block_id") {
            Some(Value::String(s)) => s.clone(),
            Some(Value::Number(n)) => n.to_string(),
            _ => String::new(),
        };
        let bkey = if !bid.is_empty() && page > 0 {
            format!("p{page}:{bid}")
        } else {
            bid
        };
        if seen_sections.insert(section_path.clone()) {
            order.push(section_path.clone());
        }
        groups
            .entry(section_path)
            .or_default()
            .push((bkey, page, text.to_string()));
    }

    let mut units = Vec::new();
    for section_path in order {
        let Some(entries) = groups.remove(&section_path) else {
            continue;
        };
        let segs: Vec<&str> = section_path
            .split(" > ")
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        let sec_level = segs.len().max(1) as i64;
        let sec_title = segs.last().copied().unwrap_or(&section_path).to_string();
        let sec_path_json =
            serde_json::to_string(&segs).unwrap_or_else(|_| "[]".to_string());
        let sec_hash = &sha256_hex(section_path.as_bytes())[..8];

        let mut cur_texts: Vec<String> = Vec::new();
        let mut cur_bids: Vec<String> = Vec::new();
        let mut cur_pages: Vec<i64> = Vec::new();
        let mut cur_toks = 0usize;
        let mut part = 0i64;

        let flush = |part: &mut i64,
                     cur_texts: &mut Vec<String>,
                     cur_bids: &mut Vec<String>,
                     cur_pages: &mut Vec<i64>,
                     cur_toks: &mut usize,
                     units: &mut Vec<BodyUnitRow>| {
            if cur_texts.is_empty() {
                return;
            }
            let unit_text = cur_texts.join("\n\n");
            let mut uniq_pages: Vec<i64> = cur_pages.iter().copied().filter(|&p| p > 0).collect();
            uniq_pages.sort_unstable();
            uniq_pages.dedup();
            let toks = estimate_tokens(&unit_text).max(1) as i64;
            units.push(BodyUnitRow {
                unit_id: format!("{paper_id}:body:{sec_hash}:{part}"),
                paper_id: paper_id.to_string(),
                section_path: section_path.clone(),
                section_path_json: sec_path_json.clone(),
                section_level: sec_level,
                section_title: sec_title.clone(),
                node_id: format!("sec:{sec_hash}"),
                unit_text,
                part_ordinal: *part,
                page_span_json: serde_json::to_string(&uniq_pages)
                    .unwrap_or_else(|_| "[]".to_string()),
                block_span_json: serde_json::to_string(cur_bids)
                    .unwrap_or_else(|_| "[]".to_string()),
                token_estimate: toks,
                indexable: 1,
            });
            *part += 1;
            cur_texts.clear();
            cur_bids.clear();
            cur_pages.clear();
            *cur_toks = 0;
        };

        for (bkey, page, txt) in entries {
            let btoks = estimate_tokens(&txt);
            if cur_toks + btoks > DEFAULT_MAX_UNIT_TOKENS && !cur_texts.is_empty() {
                flush(
                    &mut part,
                    &mut cur_texts,
                    &mut cur_bids,
                    &mut cur_pages,
                    &mut cur_toks,
                    &mut units,
                );
            }
            if !bkey.is_empty() {
                cur_bids.push(bkey);
            }
            if page > 0 {
                cur_pages.push(page);
            }
            cur_toks += btoks;
            cur_texts.push(txt);
        }
        flush(
            &mut part,
            &mut cur_texts,
            &mut cur_bids,
            &mut cur_pages,
            &mut cur_toks,
            &mut units,
        );
    }

    units
}

struct ObjectUnitRow {
    unit_id: String,
    paper_id: String,
    section_path: String,
    object_kind: String,
    object_label: String,
    caption_text: String,
    page_span_json: String,
    token_estimate: i64,
}

fn extract_object_units(paper_id: &str, ocr_dir: &Path) -> Vec<ObjectUnitRow> {
    let mut rows = Vec::new();
    let fig_path = crate::ocr_artifact::resolve_figure_inventory(ocr_dir);
    let tbl_path = crate::ocr_artifact::resolve_table_inventory(ocr_dir);
    for (path_opt, kind, list_keys) in [
        (
            fig_path,
            "figure",
            &["matched_figures", "figures", "items"][..],
        ),
        (
            tbl_path,
            "table",
            &["matched_tables", "tables", "items"][..],
        ),
    ] {
        let Some(path) = path_opt else {
            continue;
        };
        let Ok(raw) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let items: &[Value] = if let Some(arr) = val.as_array() {
            arr.as_slice()
        } else {
            let mut found = &[][..];
            for k in list_keys {
                if let Some(arr) = val.get(*k).and_then(Value::as_array) {
                    found = arr.as_slice();
                    break;
                }
            }
            found
        };
        for (idx, item) in items.iter().enumerate() {
            let obj_id = item
                .get("figure_id")
                .or_else(|| item.get("table_id"))
                .or_else(|| item.get("id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| format!("{kind}_{idx:03}"));
            let label = item
                .get("label")
                .and_then(Value::as_str)
                .unwrap_or(&obj_id)
                .to_string();
            let caption = item
                .get("caption_text")
                .or_else(|| item.get("caption"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            if caption.is_empty() && label.is_empty() {
                continue;
            }
            let page = item.get("page").and_then(Value::as_i64).unwrap_or(0);
            let pages = if page > 0 { vec![page] } else { Vec::new() };
            let toks = estimate_tokens(&caption) as i64;
            rows.push(ObjectUnitRow {
                unit_id: format!("{paper_id}:obj:{obj_id}"),
                paper_id: paper_id.to_string(),
                section_path: kind.to_string(),
                object_kind: kind.to_string(),
                object_label: label,
                caption_text: caption,
                page_span_json: serde_json::to_string(&pages).unwrap_or_else(|_| "[]".to_string()),
                token_estimate: toks,
            });
        }
    }
    rows
}

struct OcrCatalogRow {
    ocr_status: String,
    tier0_truth_intact: i64,
    result_json_sha256: String,
    has_blocks_raw: i64,
    has_blocks_structured: i64,
    has_fulltext: i64,
    pipeline_version: String,
    salvage_action: String,
    ocr_engine_version: String,
    stage_versions_json: String,
    signal_flags: i64,
    plan_facts_json: String,
    updated_at: String,
}

fn read_small_json_obj(path: &Path) -> Option<serde_json::Map<String, Value>> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > 512 * 1024 {
        return None;
    }
    let raw = fs::read_to_string(path).ok()?;
    match serde_json::from_str::<Value>(&raw).ok()? {
        Value::Object(m) => Some(m),
        _ => None,
    }
}

fn extract_stage_versions_map(obj: Option<&serde_json::Map<String, Value>>) -> BTreeMap<String, u32> {
    let mut out = BTreeMap::new();
    let Some(map) = obj
        .and_then(|m| m.get("stage_versions"))
        .and_then(Value::as_object)
    else {
        return out;
    };
    for (k, v) in map {
        if let Some(n) = v.as_u64() {
            out.insert(k.clone(), n as u32);
        }
    }
    out
}

fn normalize_vault_rel(vault: &Path, path: &Path) -> String {
    if let Ok(rel) = path.strip_prefix(vault) {
        return rel.to_string_lossy().replace('\\', "/");
    }
    let clean = |p: &Path| {
        let c = fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
        let s = c.to_string_lossy().replace('\\', "/");
        s.strip_prefix("//?/").map(ToOwned::to_owned).unwrap_or(s)
    };
    let v_s = clean(vault);
    let p_s = clean(path);
    let v_prefix = format!("{}/", v_s.trim_end_matches('/'));
    if let Some(rest) = p_s.strip_prefix(&v_prefix) {
        return rest.to_string();
    }
    p_s
}

/// Reconcile an entry's `ocr_status` (and empty OCR asset paths) from verified
/// `.paperforge/ocr/<KEY>/meta.json` or `bundle.manifest.json`.
/// Returns `true` if `entry` was mutated.
fn reconcile_entry_ocr_from_disk(vault: &Path, ocr_root: &Path, entry: &mut Value) -> bool {
    let Some(obj) = entry.as_object_mut() else {
        return false;
    };
    let key = obj
        .get("zotero_key")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    if key.is_empty() {
        return false;
    }
    let ocr_dir = ocr_root.join(&key);
    if !ocr_dir.is_dir() {
        return false;
    }
    let Some(manifest) = crate::ocr_artifact::read_ocr_manifest(&ocr_dir).filter(|m| !m.corrupt)
    else {
        return false;
    };
    let disk_status = manifest.status.trim().to_ascii_lowercase();
    if !matches!(disk_status.as_str(), "done" | "done_degraded") {
        return false;
    }

    let mut changed = false;
    let cur_status = obj
        .get("ocr_status")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_ascii_lowercase();
    if cur_status != disk_status {
        obj.insert("ocr_status".into(), json!(disk_status));
        changed = true;
    }

    let disk_ft = crate::ocr_artifact::resolve_fulltext_md(&ocr_dir)
        .map(|p| normalize_vault_rel(vault, &p))
        .unwrap_or_default();
    if !disk_ft.is_empty() {
        for field in ["fulltext_path", "ocr_md_path"] {
            let empty = obj
                .get(field)
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("")
                .is_empty();
            if empty {
                obj.insert(field.into(), json!(disk_ft));
                changed = true;
            }
        }
    }

    let disk_json = crate::ocr_artifact::resolve_raw_truth(&ocr_dir)
        .or_else(|| crate::ocr_artifact::resolve_structured_blocks(&ocr_dir))
        .map(|p| normalize_vault_rel(vault, &p))
        .unwrap_or_default();
    if !disk_json.is_empty() {
        let empty = obj
            .get("ocr_json_path")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .is_empty();
        if empty {
            obj.insert("ocr_json_path".into(), json!(disk_json));
            changed = true;
        }
    }

    changed
}

fn sync_reconciled_formal_library(
    idx_path: &Path,
    reconciled_updates: &HashMap<String, Value>,
) -> Result<(), String> {
    if reconciled_updates.is_empty() || !idx_path.is_file() {
        return Ok(());
    }
    let lock_path = PathBuf::from(format!("{}.lock", idx_path.to_string_lossy()));
    let _guard = acquire_advisory_lock(&lock_path, DB_WRITE_LOCK_TIMEOUT_MS)
        .map_err(|e| format!("Failed to lock formal-library.json: {e}"))?;
    let raw = fs::read_to_string(idx_path)
        .map_err(|e| format!("Failed to read formal-library.json: {e}"))?;
    let mut doc: Value = serde_json::from_str(&raw)
        .map_err(|e| format!("Failed to parse formal-library.json: {e}"))?;

    let items_arr = match &mut doc {
        Value::Array(arr) => Some(arr),
        Value::Object(map) => map.get_mut("items").and_then(Value::as_array_mut),
        _ => None,
    };
    let Some(items) = items_arr else {
        return Ok(());
    };
    let mut patched = false;
    for item in items.iter_mut() {
        let key = item
            .get("zotero_key")
            .and_then(Value::as_str)
            .unwrap_or("");
        if let Some(updated) = reconciled_updates.get(key) {
            if let (Some(dst), Some(src)) = (item.as_object_mut(), updated.as_object()) {
                for field in ["ocr_status", "fulltext_path", "ocr_md_path", "ocr_json_path"] {
                    if let Some(val) = src.get(field) {
                        if dst.get(field) != Some(val) {
                            dst.insert(field.into(), val.clone());
                            patched = true;
                        }
                    }
                }
            }
        }
    }
    if patched {
        let bytes = serde_json::to_vec_pretty(&doc)
            .map_err(|e| format!("Failed to serialize formal-library.json: {e}"))?;
        atomic_write_bytes(idx_path, &bytes)
            .map_err(|e| format!("Failed to write formal-library.json: {e}"))?;
    }
    Ok(())
}

fn read_ocr_catalog_row(
    entry: &Value,
    entry_ocr_status: &str,
    ocr_dir: &Path,
    now_iso: &str,
    upgrade_manifest: &crate::ocr_upgrade_eval::EngineUpgradeManifest,
) -> OcrCatalogRow {
    let manifest = crate::ocr_artifact::read_ocr_manifest(ocr_dir).filter(|m| !m.corrupt);
    let meta_obj = read_small_json_obj(&ocr_dir.join("meta.json"));
    let bundle_obj = read_small_json_obj(&ocr_dir.join("bundle.manifest.json"));
    let health_obj = read_small_json_obj(&ocr_dir.join("health").join("ocr_health.json"));

    let ocr_status = manifest
        .as_ref()
        .map(|m| m.status.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(entry_ocr_status)
        .to_string();
    let pipeline_version = manifest
        .as_ref()
        .map(|m| m.pipeline_version.clone())
        .unwrap_or_default();
    let raw_truth = crate::ocr_artifact::resolve_raw_truth(ocr_dir);
    let result_sha = raw_truth
        .as_ref()
        .and_then(|p| fs::read(p).ok())
        .map(|b| sha256_hex(&b))
        .unwrap_or_default();
    let has_raw = i64::from(
        crate::ocr_artifact::resolve_ocr_artifact(ocr_dir, "blocks.raw.jsonl").is_some(),
    );
    let has_structured =
        i64::from(crate::ocr_artifact::resolve_structured_blocks(ocr_dir).is_some());
    let has_fulltext = i64::from(crate::ocr_artifact::resolve_fulltext_md(ocr_dir).is_some());
    let tier0_intact = i64::from(has_raw == 1 || raw_truth.is_some());
    let salvage_action = if has_structured == 1 && has_fulltext == 1 {
        "current"
    } else if has_raw == 1 {
        "rebuild_derived_local"
    } else if raw_truth.is_some() {
        "backfill_from_result_json"
    } else if ocr_status == "done" {
        "re_ocr_needed"
    } else {
        ""
    }
    .to_string();

    let mut engine_version = manifest
        .as_ref()
        .map(|m| m.engine_version.clone())
        .unwrap_or_default();
    if engine_version.is_empty() {
        if let Some(ev) = health_obj
            .as_ref()
            .and_then(|h| h.get("ocr_engine_version").and_then(Value::as_str))
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            engine_version = ev.to_string();
        } else if has_structured == 1 && has_fulltext == 1 {
            engine_version = upgrade_manifest.version.clone();
        }
    }

    // Stage versions: meta.json -> bundle.manifest.json -> ocr_health.json -> lock defaults
    let mut stage_versions = extract_stage_versions_map(meta_obj.as_ref());
    if stage_versions.is_empty() {
        stage_versions = extract_stage_versions_map(bundle_obj.as_ref());
    }
    if stage_versions.is_empty() {
        stage_versions = extract_stage_versions_map(health_obj.as_ref());
    }
    if stage_versions.is_empty()
        && (has_structured == 1 && has_fulltext == 1 || ocr_status == "done")
    {
        stage_versions = upgrade_manifest.stage_versions.clone();
    }
    let stage_versions_json =
        serde_json::to_string(&stage_versions).unwrap_or_else(|_| "{}".to_string());

    // Signal flags: ocr_health.json -> meta.json -> HAS_SIGNAL_FINGERPRINT for completed bundles
    let signal_flags: u64 = if let Some(ref h_map) = health_obj {
        let h_val = Value::Object(h_map.clone());
        if let Some(sf) = h_map.get("signal_flags").and_then(Value::as_u64) {
            if (sf & crate::ocr_upgrade_eval::HAS_SIGNAL_FINGERPRINT) != 0 {
                sf
            } else {
                crate::ocr_upgrade_eval::derive_signal_flags_from_health_json(
                    &h_val,
                    upgrade_manifest,
                )
            }
        } else {
            crate::ocr_upgrade_eval::derive_signal_flags_from_health_json(&h_val, upgrade_manifest)
        }
    } else if let Some(sf) = meta_obj
        .as_ref()
        .and_then(|m| m.get("signal_flags").and_then(Value::as_u64))
    {
        sf
    } else if has_structured == 1 && has_fulltext == 1 {
        crate::ocr_upgrade_eval::HAS_SIGNAL_FINGERPRINT
    } else {
        0
    };

    // Build plan_facts_json matching `ocr_upgrade_eval/plan.rs::Facts`.
    let has_pdf = entry.get("has_pdf").and_then(Value::as_bool);
    let pdf_path = str_field(entry, "pdf_path");
    let locator_hash = sha256_hex(pdf_path.as_bytes());
    let source_issue = if has_pdf == Some(false) {
        "no_pdf"
    } else if entry
        .get("pdf_selection_conflict")
        .and_then(Value::as_bool)
        == Some(true)
    {
        "source_conflict"
    } else {
        ""
    };
    let meta_str = |k: &str| -> String {
        meta_obj
            .as_ref()
            .and_then(|m| m.get(k).and_then(Value::as_str))
            .map(str::trim)
            .unwrap_or("")
            .to_string()
    };
    let meta_bool = |k: &str| -> bool {
        meta_obj
            .as_ref()
            .and_then(|m| m.get(k).and_then(Value::as_bool))
            .unwrap_or(false)
    };
    let has_job = !str_field(entry, "ocr_job_id").is_empty() || meta_bool("has_job");
    let stale = manifest.as_ref().is_some_and(|m| m.derived_stale);
    let quality = {
        let q = meta_str("quality");
        if !q.is_empty() {
            q
        } else {
            health_obj
                .as_ref()
                .and_then(|h| {
                    h.get("quality_tier")
                        .or_else(|| h.get("quality"))
                        .and_then(Value::as_str)
                })
                .map(str::trim)
                .unwrap_or("")
                .to_string()
        }
    };
    let plan_facts = json!({
        "source_issue": source_issue,
        "locator_hash": locator_hash,
        "submission": meta_str("submission"),
        "has_job": has_job,
        "rate_limited": meta_bool("rate_limited"),
        "error_stage": meta_str("error_stage"),
        "stale": stale,
        "quality": quality,
        "quality_checked": meta_bool("quality_checked"),
    });
    let plan_facts_json = serde_json::to_string(&plan_facts).unwrap_or_default();

    OcrCatalogRow {
        ocr_status,
        tier0_truth_intact: tier0_intact,
        result_json_sha256: result_sha,
        has_blocks_raw: has_raw,
        has_blocks_structured: has_structured,
        has_fulltext,
        pipeline_version,
        salvage_action,
        ocr_engine_version: engine_version,
        stage_versions_json,
        signal_flags: signal_flags as i64,
        plan_facts_json,
        updated_at: now_iso.to_string(),
    }
}

fn upsert_paper_metadata(
    tx: &rusqlite::Transaction<'_>,
    vault: &Path,
    entry: &Value,
    now_iso: &str,
) -> rusqlite::Result<(String, String, usize, usize)> {
    let key = str_field(entry, "zotero_key");
    if key.is_empty() {
        return Ok((String::new(), "pending".to_string(), 0, 0));
    }
    let authors_json = serde_json::to_string(entry.get("authors").unwrap_or(&json!([])))
        .unwrap_or_else(|_| "[]".to_string());
    let collections_json = serde_json::to_string(entry.get("collections").unwrap_or(&json!([])))
        .unwrap_or_else(|_| "[]".to_string());
    let has_pdf = i64::from(entry.get("has_pdf").and_then(Value::as_bool).unwrap_or(false));
    let do_ocr = i64::from(entry.get("do_ocr").and_then(Value::as_bool).unwrap_or(false));
    let analyze = i64::from(entry.get("analyze").and_then(Value::as_bool).unwrap_or(false));
    let lifecycle = compute_lifecycle(entry);
    let (maturity_level, maturity_name) = compute_maturity(entry);
    let next_step = compute_next_step(entry);
    let impact_factor: Option<f64> = match entry.get("impact_factor") {
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::String(s)) => s.trim().parse::<f64>().ok(),
        _ => None,
    };
    let impact_factor_source = str_field(entry, "impact_factor_source");
    let journal_partition = str_field(entry, "journal_partition");
    let ocr_status = str_field(entry, "ocr_status");
    let ocr_status_eff = if ocr_status.is_empty() {
        "pending".to_string()
    } else {
        ocr_status
    };
    let deep_status = str_field(entry, "deep_reading_status");
    let deep_status_eff = if deep_status.is_empty() {
        "pending".to_string()
    } else {
        deep_status
    };
    let title = str_field(entry, "title");
    let citation_key = str_field(entry, "citation_key");
    let doi = str_field(entry, "doi");
    let pmid = str_field(entry, "pmid");
    let first_author = str_field(entry, "first_author");
    let note_path = str_field(entry, "note_path");
    let main_note_path = {
        let m = str_field(entry, "main_note_path");
        if m.is_empty() {
            note_path.clone()
        } else {
            m
        }
    };
    let fulltext_path = str_field(entry, "fulltext_path");
    let deep_md_path = str_field(entry, "deep_reading_md_path");

    tx.prepare_cached("DELETE FROM paper_assets WHERE paper_id = ?1")?
        .execute([&key])?;
    tx.prepare_cached("DELETE FROM paper_aliases WHERE paper_id = ?1")?
        .execute([&key])?;

    tx.prepare_cached(
        "INSERT INTO papers (
            zotero_key, citation_key, title, year, doi, pmid,
            journal, first_author, authors_json, abstract, domain,
            collection_path, collections_json,
            has_pdf, do_ocr, analyze, ocr_status, deep_reading_status,
            ocr_job_id, impact_factor, impact_factor_source, journal_partition,
            lifecycle, maturity_level, maturity_name, next_step,
            pdf_path, note_path, main_note_path, paper_root,
            fulltext_path, ocr_md_path, ocr_json_path, ai_path,
            deep_reading_md_path, updated_at
        ) VALUES (
            ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,
            ?19,?20,?21,?22,?23,?24,?25,?26,?27,?28,?29,?30,?31,?32,?33,?34,?35,?36
        )
        ON CONFLICT(zotero_key) DO UPDATE SET
            citation_key=excluded.citation_key,
            title=excluded.title,
            year=excluded.year,
            doi=excluded.doi,
            pmid=excluded.pmid,
            journal=excluded.journal,
            first_author=excluded.first_author,
            authors_json=excluded.authors_json,
            abstract=excluded.abstract,
            domain=excluded.domain,
            collection_path=excluded.collection_path,
            collections_json=excluded.collections_json,
            has_pdf=excluded.has_pdf,
            do_ocr=excluded.do_ocr,
            analyze=excluded.analyze,
            ocr_status=excluded.ocr_status,
            deep_reading_status=excluded.deep_reading_status,
            ocr_job_id=excluded.ocr_job_id,
            impact_factor=excluded.impact_factor,
            impact_factor_source=excluded.impact_factor_source,
            journal_partition=excluded.journal_partition,
            lifecycle=excluded.lifecycle,
            maturity_level=excluded.maturity_level,
            maturity_name=excluded.maturity_name,
            next_step=excluded.next_step,
            pdf_path=excluded.pdf_path,
            note_path=excluded.note_path,
            main_note_path=excluded.main_note_path,
            paper_root=excluded.paper_root,
            fulltext_path=excluded.fulltext_path,
            ocr_md_path=excluded.ocr_md_path,
            ocr_json_path=excluded.ocr_json_path,
            ai_path=excluded.ai_path,
            deep_reading_md_path=excluded.deep_reading_md_path,
            updated_at=excluded.updated_at",
    )?
    .execute(params![
            key,
            citation_key,
            title,
            str_field(entry, "year"),
            doi,
            pmid,
            str_field(entry, "journal"),
            first_author,
            authors_json,
            str_field(entry, "abstract"),
            str_field(entry, "domain"),
            str_field(entry, "collection_path"),
            collections_json,
            has_pdf,
            do_ocr,
            analyze,
            ocr_status_eff,
            deep_status_eff,
            str_field(entry, "ocr_job_id"),
            impact_factor,
            impact_factor_source,
            journal_partition,
            lifecycle,
            maturity_level,
            maturity_name,
            next_step,
            str_field(entry, "pdf_path"),
            note_path,
            main_note_path,
            str_field(entry, "paper_root"),
            fulltext_path,
            str_field(entry, "ocr_md_path"),
            str_field(entry, "ocr_json_path"),
            str_field(entry, "ai_path"),
            deep_md_path,
            now_iso,
        ],
    )?;

    // Assets (preserve Python/Rust parity: pdf, formal_note, ai_dir alongside
    // note/main_note/fulltext/deep_reading; strip Obsidian [[...]] wikilinks and
    // resolve both external absolute paths and vault-relative paths).
    let mut assets_cnt = 0usize;
    let pdf_raw = str_field(entry, "pdf_path");
    let ai_raw = str_field(entry, "ai_path");
    for (asset_type, raw_val) in [
        ("pdf", pdf_raw.as_str()),
        ("note", note_path.as_str()),
        ("formal_note", note_path.as_str()),
        ("main_note", main_note_path.as_str()),
        ("fulltext", fulltext_path.as_str()),
        ("deep_reading", deep_md_path.as_str()),
        ("ai_dir", ai_raw.as_str()),
    ] {
        let mut stripped = raw_val.trim();
        if stripped.starts_with("[[") && stripped.ends_with("]]") {
            stripped = stripped[2..stripped.len() - 2].trim();
            if let Some((target, _alias)) = stripped.split_once('|') {
                stripped = target.trim();
            }
        }
        if stripped.is_empty() {
            continue;
        }
        let rel = stripped.replace('\\', "/");
        let abs = if Path::new(&rel).is_absolute() {
            PathBuf::from(&rel)
        } else {
            vault.join(&rel)
        };
        let exists = if abs.exists() {
            if asset_type == "deep_reading" {
                fs::read_to_string(&abs)
                    .map(|s| i64::from(s.contains("## 🔍 精读")))
                    .unwrap_or(0)
            } else {
                1
            }
        } else {
            0
        };
        tx.prepare_cached(
            "INSERT OR REPLACE INTO paper_assets (paper_id, asset_type, path, exists_on_disk)
             VALUES (?1, ?2, ?3, ?4)",
        )?
        .execute(params![key, asset_type, rel, exists])?;
        assets_cnt += 1;
    }

    // Aliases
    let mut aliases_cnt = 0usize;
    for (alias_type, raw_val) in [
        ("zotero_key", key.as_str()),
        ("citation_key", citation_key.as_str()),
        ("doi", doi.as_str()),
        ("pmid", pmid.as_str()),
        ("title", title.as_str()),
    ] {
        let s = raw_val.trim();
        if s.is_empty() {
            continue;
        }
        tx.prepare_cached(
            "INSERT INTO paper_aliases (paper_id, alias, alias_norm, alias_type)
             VALUES (?1, ?2, ?3, ?4)",
        )?
        .execute(params![key, s, s.to_lowercase(), alias_type])?;
        aliases_cnt += 1;
    }

    Ok((key, ocr_status_eff, assets_cnt, aliases_cnt))
}

fn upsert_paper_and_children(
    tx: &rusqlite::Transaction<'_>,
    vault: &Path,
    entry: &Value,
    ocr_root: &Path,
    now_iso: &str,
    upgrade_manifest: &crate::ocr_upgrade_eval::EngineUpgradeManifest,
) -> rusqlite::Result<(usize, usize, usize, usize, usize)> {
    let key = str_field(entry, "zotero_key");
    if key.is_empty() {
        return Ok((0, 0, 0, 0, 0));
    }

    // Preserve FK integrity when replacing derived OCR child rows (NOT Tier-0
    // reading_log/annotations/memory_cards).
    tx.prepare_cached("DELETE FROM body_units WHERE paper_id = ?1")?
        .execute([&key])?;
    tx.prepare_cached("DELETE FROM object_units WHERE paper_id = ?1")?
        .execute([&key])?;

    let (key, ocr_status_eff, assets_cnt, aliases_cnt) =
        upsert_paper_metadata(tx, vault, entry, now_iso)?;

    // OCR bundle units + ocr_catalog
    let ocr_dir = ocr_root.join(&key);
    let mut body_cnt = 0usize;
    let mut obj_cnt = 0usize;
    let mut catalog_cnt = 0usize;

    if ocr_dir.is_dir() {
        if let Some(blocks_path) = crate::ocr_artifact::resolve_structured_blocks(&ocr_dir) {
            let body_units = extract_body_units_from_blocks(&key, &blocks_path);
            for u in &body_units {
                tx.prepare_cached(
                    "INSERT OR REPLACE INTO body_units (
                        unit_id, paper_id, section_path, section_path_json,
                        section_level, section_title, node_id, unit_text,
                        unit_kind, part_ordinal, page_span_json, block_span_json,
                        token_estimate, indexable, veto_reason, quality_hints_json
                    ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,'body',?9,?10,?11,?12,?13,'','[]')",
                )?
                .execute(params![
                        u.unit_id,
                        u.paper_id,
                        u.section_path,
                        u.section_path_json,
                        u.section_level,
                        u.section_title,
                        u.node_id,
                        u.unit_text,
                        u.part_ordinal,
                        u.page_span_json,
                        u.block_span_json,
                        u.token_estimate,
                        u.indexable,
                    ],
                )?;
            }
            body_cnt = body_units.len();
        }

        let obj_units = extract_object_units(&key, &ocr_dir);
        for o in &obj_units {
            tx.prepare_cached(
                "INSERT OR REPLACE INTO object_units (
                    unit_id, paper_id, section_path, node_id, section_path_json,
                    object_kind, object_label, caption_text, nearby_body_text,
                    page_span_json, block_span_json, token_estimate, indexable,
                    veto_reason, quality_hints_json
                ) VALUES (?1,?2,?3,'','[]',?4,?5,?6,'',?7,'[]',?8,1,'','[]')",
            )?
            .execute(params![
                    o.unit_id,
                    o.paper_id,
                    o.section_path,
                    o.object_kind,
                    o.object_label,
                    o.caption_text,
                    o.page_span_json,
                    o.token_estimate,
                ],
            )?;
        }
        obj_cnt = obj_units.len();

        let cat = read_ocr_catalog_row(entry, &ocr_status_eff, &ocr_dir, now_iso, upgrade_manifest);
        tx.prepare_cached(
            "INSERT OR REPLACE INTO ocr_catalog (
                zotero_key, ocr_status, tier0_truth_intact, result_json_sha256,
                has_blocks_raw, has_blocks_structured, has_fulltext,
                pipeline_version, salvage_action, derived_defects_json,
                ocr_engine_version, stage_versions_json, signal_flags,
                upgrade_error_class, upgrade_error_code, upgrade_error_msg,
                upgrade_failed_sig, plan_facts_json, upgrade_retry_count, updated_at
            ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,'[]',?10,?11,?12,'','','','',?13,0,?14)",
        )?
        .execute(params![
                key,
                cat.ocr_status,
                cat.tier0_truth_intact,
                cat.result_json_sha256,
                cat.has_blocks_raw,
                cat.has_blocks_structured,
                cat.has_fulltext,
                cat.pipeline_version,
                cat.salvage_action,
                cat.ocr_engine_version,
                cat.stage_versions_json,
                cat.signal_flags,
                cat.plan_facts_json,
                cat.updated_at,
            ],
        )?;
        catalog_cnt = 1;
    }

    Ok((assets_cnt, aliases_cnt, body_cnt, obj_cnt, catalog_cnt))
}

fn rebuild_fts_indexes(tx: &rusqlite::Transaction<'_>) -> rusqlite::Result<()> {
    tx.execute("INSERT INTO paper_fts(paper_fts) VALUES('rebuild')", [])?;
    tx.execute(
        "INSERT INTO body_units_fts(body_units_fts) VALUES('rebuild')",
        [],
    )?;
    Ok(())
}

fn is_sqlite_corrupt_err(err: &rusqlite::Error) -> bool {
    if let Some(code) = err.sqlite_error_code() {
        if matches!(
            code,
            rusqlite::ErrorCode::NotADatabase | rusqlite::ErrorCode::DatabaseCorrupt
        ) {
            return true;
        }
    }
    let msg = err.to_string().to_ascii_lowercase();
    msg.contains("file is not a database")
        || msg.contains("database disk image is malformed")
        || msg.contains("not a database")
}

fn try_open_and_init_memory_db(db_path: &Path) -> rusqlite::Result<Connection> {
    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    let _ = conn.busy_timeout(Duration::from_millis(5000));
    conn.execute_batch(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;",
    )?;
    let qc: String = conn.query_row("PRAGMA quick_check(1)", [], |r| r.get(0))?;
    if !qc.eq_ignore_ascii_case("ok") {
        return Err(rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CORRUPT),
            Some(format!("database disk image is malformed: {qc}")),
        ));
    }
    ensure_schema(&conn)?;
    Ok(conn)
}

fn quarantine_corrupt_db(db_path: &Path) -> Result<PathBuf, String> {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or(Duration::ZERO)
        .as_secs();
    let base = db_path.to_string_lossy();
    let mut quarantine = PathBuf::from(format!("{base}.corrupt.{ts}"));
    let mut suffix = 1u32;
    while quarantine.exists() {
        quarantine = PathBuf::from(format!("{base}.corrupt.{ts}.{suffix}"));
        suffix += 1;
    }
    // Drop any pooled read-only handles BEFORE renaming on Windows to avoid os error 32.
    crate::db_pool::invalidate_db_path(db_path);
    fs::rename(db_path, &quarantine).map_err(|e| {
        format!(
            "Failed to quarantine corrupt paperforge.db -> {}: {e}",
            quarantine.display()
        )
    })?;
    for sidecar in ["-wal", "-shm"] {
        let sp = PathBuf::from(format!("{base}{sidecar}"));
        if sp.exists() {
            let _ = fs::remove_file(&sp);
        }
    }
    Ok(quarantine)
}

fn open_or_heal_memory_db(db_path: &Path) -> Result<(Connection, Option<PathBuf>), String> {
    match try_open_and_init_memory_db(db_path) {
        Ok(conn) => Ok((conn, None)),
        Err(err) if db_path.is_file() && is_sqlite_corrupt_err(&err) => {
            let quarantined = quarantine_corrupt_db(db_path)?;
            let conn = try_open_and_init_memory_db(db_path)
                .map_err(|e| format!("Failed to rebuild paperforge.db after quarantine: {e}"))?;
            Ok((conn, Some(quarantined)))
        }
        Err(err) => Err(format!("Failed to initialize paperforge.db: {err}")),
    }
}

/// Project paper metadata into `paperforge.db` (`papers`, `paper_aliases`,
/// `paper_assets`, `paper_fts`) in one atomic transaction without modifying
/// `ocr_catalog`, `body_units`, `object_units`, vectors, or unrelated rows.
/// Mirrors Python's `paperforge.memory.refresh.refresh_papers()`.
pub fn refresh_papers_in_db(vault: &Path, items: &[Value]) -> Result<usize, String> {
    let engine = resolve_engine_dir(vault);
    let indexes_dir = engine.join("indexes");
    fs::create_dir_all(&indexes_dir)
        .map_err(|e| format!("Failed to create indexes directory: {e}"))?;
    let db_path = indexes_dir.join("paperforge.db");
    let lock_path = PathBuf::from(format!("{}.write.lock", db_path.to_string_lossy()));
    let _lock = acquire_advisory_lock(&lock_path, DB_WRITE_LOCK_TIMEOUT_MS)
        .map_err(|e| format!("Failed to acquire memory DB write lock: {e}"))?;

    let mut conn = Connection::open_with_flags(
        &db_path,
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("Failed to open paperforge.db: {e}"))?;
    let _ = conn.busy_timeout(Duration::from_millis(5000));
    conn.execute_batch(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;",
    )
    .map_err(|e| format!("Failed to configure paperforge.db pragmas: {e}"))?;
    ensure_schema(&conn).map_err(|e| format!("Failed to initialize paperforge.db schema: {e}"))?;

    let now_iso = now_utc_iso();
    let tx = conn
        .transaction()
        .map_err(|e| format!("Failed to begin transaction: {e}"))?;
    let mut updated = 0usize;
    for entry in items {
        if str_field(entry, "zotero_key").is_empty() {
            continue;
        }
        upsert_paper_metadata(&tx, vault, entry, &now_iso)
            .map_err(|e| format!("Failed to upsert paper metadata: {e}"))?;
        updated += 1;
    }
    tx.commit()
        .map_err(|e| format!("Failed to commit paperforge.db transaction: {e}"))?;
    crate::db_pool::invalidate_db_path(&db_path);
    Ok(updated)
}

fn with_foreign_keys_disabled<T, E, F>(
    conn: &mut Connection,
    map_pragma_err: impl FnOnce(rusqlite::Error) -> E,
    f: F,
) -> Result<T, E>
where
    F: FnOnce(&mut Connection) -> Result<T, E>,
{
    conn.execute_batch("PRAGMA foreign_keys=OFF;")
        .map_err(map_pragma_err)?;
    let res = f(conn);
    let _ = conn.execute_batch("PRAGMA foreign_keys=ON;");
    res
}

/// Full-library projection called by native `sync`:
/// - Always initializes `paperforge.db` schema even when `items` is empty (0 papers).
/// - When `prune_missing` is true (full/unscoped sync), prunes papers deleted from Zotero
///   out of `papers`, `paper_fts`, `paper_aliases`, and `paper_assets` without touching
///   `org_folders`, `org_memberships`, or `ocr_catalog`.
/// - Updates `meta.canonical_index_hash` and `meta.last_full_build_at` so `memory status`
///   immediately reports `fresh: true, hash_match: true, needs_rebuild: false`.
pub fn refresh_papers_in_db_full(
    vault: &Path,
    items: &[Value],
    prune_missing: bool,
    generated_at: &str,
) -> Result<(usize, Vec<String>), String> {
    let engine = resolve_engine_dir(vault);
    let indexes_dir = engine.join("indexes");
    fs::create_dir_all(&indexes_dir)
        .map_err(|e| format!("Failed to create indexes directory: {e}"))?;
    let db_path = indexes_dir.join("paperforge.db");
    let lock_path = PathBuf::from(format!("{}.write.lock", db_path.to_string_lossy()));
    let _lock = acquire_advisory_lock(&lock_path, DB_WRITE_LOCK_TIMEOUT_MS)
        .map_err(|e| format!("Failed to acquire memory DB write lock: {e}"))?;

    let mut conn = Connection::open_with_flags(
        &db_path,
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("Failed to open paperforge.db: {e}"))?;
    let _ = conn.busy_timeout(Duration::from_millis(5000));
    conn.execute_batch(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;",
    )
    .map_err(|e| format!("Failed to configure paperforge.db pragmas: {e}"))?;
    ensure_schema(&conn).map_err(|e| format!("Failed to initialize paperforge.db schema: {e}"))?;
    let _ = crate::org_ops::maybe_restore_org_snapshot(&mut conn, vault);

    let now_iso = now_utc_iso();
    let canonical_hash = compute_index_hash(items);

    let res = with_foreign_keys_disabled(
        &mut conn,
        |e| format!("Failed to pause foreign_keys pragma: {e}"),
        |conn| {
            let tx = conn
                .transaction()
                .map_err(|e| format!("Failed to begin transaction: {e}"))?;

            let mut pruned_keys: Vec<String> = Vec::new();
            let mut updated = 0usize;
            let mut org_memberships_pruned = 0usize;

            (|| -> rusqlite::Result<()> {
                if prune_missing {
                    let live_keys: HashSet<String> = items
                        .iter()
                        .filter_map(|e| {
                            e.get("zotero_key")
                                .and_then(Value::as_str)
                                .map(ToOwned::to_owned)
                        })
                        .filter(|k| !k.is_empty())
                        .collect();
                    let existing_keys: Vec<String> = {
                        let mut stmt = tx.prepare("SELECT zotero_key FROM papers")?;
                        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
                        rows.filter_map(Result::ok).collect()
                    };
                    let has_org_memberships: bool = tx
                        .query_row(
                            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='org_memberships'",
                            [],
                            |_| Ok(true),
                        )
                        .unwrap_or(false);
                    for old_key in existing_keys {
                        if !live_keys.contains(&old_key) {
                            tx.execute("DELETE FROM paper_assets WHERE paper_id = ?1", [&old_key])?;
                            tx.execute("DELETE FROM paper_aliases WHERE paper_id = ?1", [&old_key])?;
                            if has_org_memberships {
                                org_memberships_pruned += tx.execute(
                                    "DELETE FROM org_memberships WHERE paper_key = ?1",
                                    [&old_key],
                                )?;
                            }
                            tx.execute("DELETE FROM papers WHERE zotero_key = ?1", [&old_key])?;
                            pruned_keys.push(old_key);
                        }
                    }
                    // Also clean any pre-existing orphan memberships whose paper_key is no longer live.
                    if has_org_memberships {
                        let mem_keys: Vec<String> = {
                            let mut stmt =
                                tx.prepare("SELECT DISTINCT paper_key FROM org_memberships")?;
                            let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
                            rows.filter_map(Result::ok).collect()
                        };
                        for mk in mem_keys {
                            if !live_keys.contains(&mk) {
                                org_memberships_pruned += tx.execute(
                                    "DELETE FROM org_memberships WHERE paper_key = ?1",
                                    [&mk],
                                )?;
                            }
                        }
                    }
                }

                for entry in items {
                    if str_field(entry, "zotero_key").is_empty() {
                        continue;
                    }
                    upsert_paper_metadata(&tx, vault, entry, &now_iso)?;
                    updated += 1;
                }

                tx.execute("INSERT INTO paper_fts(paper_fts) VALUES('rebuild')", [])?;
                tx.execute(
                    "INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?1)",
                    [CURRENT_SCHEMA_VERSION.to_string()],
                )?;
                tx.execute(
                    "INSERT OR REPLACE INTO meta (key, value) VALUES ('paperforge_version', ?1)",
                    [PF_VERSION],
                )?;
                tx.execute(
                    "INSERT OR REPLACE INTO meta (key, value) VALUES ('last_full_build_at', ?1)",
                    [&now_iso],
                )?;
                tx.execute(
                    "INSERT OR REPLACE INTO meta (key, value) VALUES ('canonical_index_hash', ?1)",
                    [&canonical_hash],
                )?;
                tx.execute(
                    "INSERT OR REPLACE INTO meta (key, value) VALUES ('canonical_index_generated_at', ?1)",
                    [generated_at],
                )?;
                Ok(())
            })()
            .map_err(|e| format!("Failed to project synced library into paperforge.db: {e}"))?;

            tx.commit()
                .map_err(|e| format!("Failed to commit paperforge.db transaction: {e}"))?;
            Ok((updated, pruned_keys, org_memberships_pruned))
        },
    )?;
    if res.2 > 0 {
        let _ = crate::org_ops::write_org_snapshot(&conn, vault);
    }
    crate::db_pool::invalidate_db_path(&db_path);
    Ok((res.0, res.1))
}

/// Execute native `memory build` on `vault`.
pub fn build_memory_db(vault: &Path, keys: Option<&[String]>) -> (i32, Value) {
    let Some((mut items, generated_at, idx_path)) = read_formal_library_envelope(vault) else {
        return (
            1,
            pf_err(
                "memory build",
                "PATH_NOT_FOUND",
                "Canonical index not found. Run paperforge sync --rebuild-index.",
                json!({ "diagnostics": ["action.sync_rebuild_index_required"] }),
                &["Run `paperforge sync --rebuild-index` first."],
            ),
        );
    };

    let pre_reconcile_hash = compute_index_hash(&items);
    let engine = resolve_engine_dir(vault);
    let ocr_root = engine.join("ocr");

    let mut target_items: Vec<Value> = if let Some(req_keys) = keys {
        let canonical_keys: HashSet<String> = items
            .iter()
            .filter_map(|e| e.get("zotero_key").and_then(Value::as_str).map(ToOwned::to_owned))
            .filter(|k| !k.is_empty())
            .collect();
        let mut unknown: Vec<String> = req_keys
            .iter()
            .filter(|k| !canonical_keys.contains(*k))
            .cloned()
            .collect();
        unknown.sort();
        unknown.dedup();
        if !unknown.is_empty() {
            return (
                2,
                pf_err(
                    "memory build",
                    "ACTION_SCOPE_INVALID",
                    &format!("unknown paper keys: {unknown:?}"),
                    json!({ "unknown_keys": unknown }),
                    &[],
                ),
            );
        }
        let req_set: HashSet<&str> = req_keys.iter().map(String::as_str).collect();
        items
            .iter()
            .filter(|e| {
                e.get("zotero_key")
                    .and_then(Value::as_str)
                    .is_some_and(|k| req_set.contains(k))
            })
            .cloned()
            .collect()
    } else {
        items.clone()
    };

    // Reconcile verified on-disk OCR terminal status (`meta.json` / `bundle.manifest.json`)
    // into target entries AND `formal-library.json` so `papers.ocr_status` never lags behind
    // native OCR (eliminates false `projection_stale` blocks in `board_ops.rs` / `retrieve`).
    let mut reconciled_updates: HashMap<String, Value> = HashMap::new();
    for entry in &mut target_items {
        if reconcile_entry_ocr_from_disk(vault, &ocr_root, entry) {
            let k = str_field(entry, "zotero_key");
            if !k.is_empty() {
                reconciled_updates.insert(k, entry.clone());
            }
        }
    }
    if !reconciled_updates.is_empty() {
        for item in &mut items {
            let k = str_field(item, "zotero_key");
            if let Some(updated) = reconciled_updates.get(&k) {
                if let (Some(dst), Some(src)) = (item.as_object_mut(), updated.as_object()) {
                    for field in ["ocr_status", "fulltext_path", "ocr_md_path", "ocr_json_path"] {
                        if let Some(val) = src.get(field) {
                            dst.insert(field.into(), val.clone());
                        }
                    }
                }
            }
        }
        let _ = sync_reconciled_formal_library(&idx_path, &reconciled_updates);
    }

    let indexes_dir = engine.join("indexes");
    if let Err(e) = fs::create_dir_all(&indexes_dir) {
        return (
            1,
            pf_err(
                "memory build",
                "INTERNAL_ERROR",
                &format!("Failed to create indexes directory: {e}"),
                json!({}),
                &[],
            ),
        );
    }
    let db_path = indexes_dir.join("paperforge.db");
    let lock_path = PathBuf::from(format!("{}.write.lock", db_path.to_string_lossy()));
    let _lock = match acquire_advisory_lock(&lock_path, DB_WRITE_LOCK_TIMEOUT_MS) {
        Ok(g) => g,
        Err(e) => {
            return (
                1,
                pf_err(
                    "memory build",
                    "DB_LOCK_TIMEOUT",
                    &format!("Failed to acquire memory DB write lock: {e}"),
                    json!({ "lock_path": lock_path.to_string_lossy() }),
                    &[],
                ),
            );
        }
    };

    let (mut conn, quarantined_corrupt_db) = match open_or_heal_memory_db(&db_path) {
        Ok(res) => res,
        Err(e) => {
            return (
                1,
                pf_err(
                    "memory build",
                    "INTERNAL_ERROR",
                    &e,
                    json!({ "db_path": db_path.to_string_lossy() }),
                    &[],
                ),
            );
        }
    };
    // Auto-restore user literature organizer folders from disaster-recovery snapshot
    // if `org_folders` is empty (e.g. after DB recreation or corrupt DB self-heal).
    // Never touches vector tables.
    let _ = crate::org_ops::maybe_restore_org_snapshot(&mut conn, vault);

    let now_iso = now_utc_iso();
    let canonical_hash = compute_index_hash(&items);
    let upgrade_manifest = crate::ocr_upgrade_eval::load_engine_upgrade_manifest(Some(vault));

    // If a corrupt DB was just rebuilt from scratch during a scoped build, index the full
    // library so `papers` is not left incomplete.
    let effective_full_build = keys.is_none() || quarantined_corrupt_db.is_some();
    if quarantined_corrupt_db.is_some() && keys.is_some() {
        target_items = items.clone();
        for entry in &mut target_items {
            let _ = reconcile_entry_ocr_from_disk(vault, &ocr_root, entry);
        }
    }

    let mut assets_indexed = 0usize;
    let mut aliases_indexed = 0usize;
    let mut body_units_indexed = 0usize;
    let mut object_units_built = 0usize;
    let mut ocr_catalog_indexed = 0usize;
    let mut successful_keys = Vec::new();
    let mut deleted_keys = Vec::new();

    // Pause FK checks BEFORE starting the transaction (SQLite treats PRAGMA foreign_keys
    // inside an active transaction as a no-op) and unconditionally restore ON afterward so
    // Tier-0 child rows referencing deleted/updated zotero_keys never abort rebuilds.
    let papers_total = match with_foreign_keys_disabled(
        &mut conn,
        |e| {
            (
                1,
                pf_err(
                    "memory build",
                    "INTERNAL_ERROR",
                    &format!("Failed to pause foreign_keys pragma: {e}"),
                    json!({}),
                    &[],
                ),
            )
        },
        |conn| {
            let tx = conn.transaction().map_err(|e| {
                (
                    1,
                    pf_err(
                        "memory build",
                        "INTERNAL_ERROR",
                        &format!("Failed to begin transaction: {e}"),
                        json!({}),
                        &[],
                    ),
                )
            })?;

            let mut org_pruned_any = false;
            (|| -> rusqlite::Result<()> {
                if effective_full_build {
                    let live_keys: HashSet<String> = items
                        .iter()
                        .filter_map(|e| {
                            e.get("zotero_key")
                                .and_then(Value::as_str)
                                .map(ToOwned::to_owned)
                        })
                        .filter(|k| !k.is_empty())
                        .collect();
                    let existing_keys: Vec<String> = {
                        let mut stmt = tx.prepare("SELECT zotero_key FROM papers")?;
                        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
                        rows.filter_map(Result::ok).collect()
                    };
                    let has_org_memberships: bool = tx
                        .query_row(
                            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='org_memberships'",
                            [],
                            |_| Ok(true),
                        )
                        .unwrap_or(false);
                    let mut org_memberships_pruned = 0usize;
                    for old_key in existing_keys {
                        if !live_keys.contains(&old_key) {
                            tx.execute("DELETE FROM paper_assets WHERE paper_id = ?1", [&old_key])?;
                            tx.execute(
                                "DELETE FROM paper_aliases WHERE paper_id = ?1",
                                [&old_key],
                            )?;
                            tx.execute("DELETE FROM body_units WHERE paper_id = ?1", [&old_key])?;
                            tx.execute("DELETE FROM object_units WHERE paper_id = ?1", [&old_key])?;
                            tx.execute(
                                "DELETE FROM ocr_catalog WHERE zotero_key = ?1",
                                [&old_key],
                            )?;
                            if has_org_memberships {
                                org_memberships_pruned += tx.execute(
                                    "DELETE FROM org_memberships WHERE paper_key = ?1",
                                    [&old_key],
                                )?;
                            }
                            tx.execute("DELETE FROM papers WHERE zotero_key = ?1", [&old_key])?;
                            deleted_keys.push(old_key);
                        }
                    }
                    if has_org_memberships {
                        let mem_keys: Vec<String> = {
                            let mut stmt =
                                tx.prepare("SELECT DISTINCT paper_key FROM org_memberships")?;
                            let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
                            rows.filter_map(Result::ok).collect()
                        };
                        for mk in mem_keys {
                            if !live_keys.contains(&mk) {
                                org_memberships_pruned += tx.execute(
                                    "DELETE FROM org_memberships WHERE paper_key = ?1",
                                    [&mk],
                                )?;
                            }
                        }
                    }
                    if org_memberships_pruned > 0 {
                        org_pruned_any = true;
                    }
                }

                for entry in &target_items {
                    let k = str_field(entry, "zotero_key");
                    if k.is_empty() {
                        continue;
                    }
                    let (a, al, b, o, c) = upsert_paper_and_children(
                        &tx,
                        vault,
                        entry,
                        &ocr_root,
                        &now_iso,
                        &upgrade_manifest,
                    )?;
                    assets_indexed += a;
                    aliases_indexed += al;
                    body_units_indexed += b;
                    object_units_built += o;
                    ocr_catalog_indexed += c;
                    successful_keys.push(k);
                }

                rebuild_fts_indexes(&tx)?;

                tx.execute(
                    "INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?1)",
                    [CURRENT_SCHEMA_VERSION.to_string()],
                )?;
                tx.execute(
                    "INSERT OR REPLACE INTO meta (key, value) VALUES ('paperforge_version', ?1)",
                    [PF_VERSION],
                )?;
                if effective_full_build {
                    tx.execute(
                        "INSERT OR REPLACE INTO meta (key, value) VALUES ('last_full_build_at', ?1)",
                        [&now_iso],
                    )?;
                    tx.execute(
                        "INSERT OR REPLACE INTO meta (key, value) VALUES ('canonical_index_hash', ?1)",
                        [&canonical_hash],
                    )?;
                    tx.execute(
                        "INSERT OR REPLACE INTO meta (key, value) VALUES ('canonical_index_generated_at', ?1)",
                        [&generated_at],
                    )?;
                } else if !reconciled_updates.is_empty() {
                    // Keep canonical_index_hash fresh if DB was already aligned with pre-reconcile index.
                    let stored_hash: String = tx
                        .query_row(
                            "SELECT value FROM meta WHERE key = 'canonical_index_hash'",
                            [],
                            |r| r.get(0),
                        )
                        .unwrap_or_default();
                    if stored_hash == pre_reconcile_hash {
                        tx.execute(
                            "INSERT OR REPLACE INTO meta (key, value) VALUES ('canonical_index_hash', ?1)",
                            [&canonical_hash],
                        )?;
                    }
                }
                Ok(())
            })()
            .map_err(|e| {
                (
                    1,
                    pf_err(
                        "memory build",
                        "INTERNAL_ERROR",
                        &format!("Failed to populate paperforge.db: {e}"),
                        json!({ "db_path": db_path.to_string_lossy() }),
                        &[],
                    ),
                )
            })?;

            let total: i64 = tx
                .query_row("SELECT COUNT(*) FROM papers", [], |r| r.get(0))
                .unwrap_or(0);
            tx.commit().map_err(|e| {
                (
                    1,
                    pf_err(
                        "memory build",
                        "INTERNAL_ERROR",
                        &format!("Failed to commit paperforge.db transaction: {e}"),
                        json!({}),
                        &[],
                    ),
                )
            })?;
            Ok((total, org_pruned_any))
        },
    ) {
        Ok((total, org_pruned_any)) => {
            if org_pruned_any {
                let _ = crate::org_ops::write_org_snapshot(&conn, vault);
            }
            total
        }
        Err(err_resp) => return err_resp,
    };

    let (ann_reingested, mem_reingested, rlog_reingested, plog_reingested) =
        reingest_sidecars_into_db(&mut conn, vault, &engine, &target_items, effective_full_build);

    crate::db_pool::invalidate_db_path(&db_path);
    let key_refs: Vec<&str> = successful_keys.iter().map(String::as_str).collect();
    bump_vault_state_seq(vault, "memory.build", &key_refs);

    let mut data = json!({
        "db_path": db_path.to_string_lossy(),
        "papers_indexed": papers_total,
        "assets_indexed": assets_indexed,
        "aliases_indexed": aliases_indexed,
        "body_units_indexed": body_units_indexed,
        "body_units_built": body_units_indexed,
        "object_units_built": object_units_built,
        "ocr_catalog_indexed": ocr_catalog_indexed,
        "annotations_reingested": ann_reingested,
        "memory_facets_reingested": mem_reingested,
        "reading_log_reingested": rlog_reingested,
        "project_log_reingested": plog_reingested,
        "schema_version": CURRENT_SCHEMA_VERSION.to_string(),
        "hash_match": true,
        "successful_keys": successful_keys,
        "deleted": deleted_keys,
        "failed": [],
        "engine": "rust-native",
    });
    if let Some(qpath) = quarantined_corrupt_db {
        if let Some(m) = data.as_object_mut() {
            m.insert(
                "quarantined_corrupt_db".into(),
                json!(qpath.to_string_lossy()),
            );
        }
    }
    (0, pf_ok("memory build", data))
}

fn reingest_sidecars_into_db(
    conn: &mut Connection,
    vault: &Path,
    engine: &Path,
    items: &[Value],
    full_build: bool,
) -> (usize, usize, usize, usize) {
    let mut ann_cnt = 0usize;
    let mut mem_cnt = 0usize;
    let mut rlog_cnt = 0usize;
    let mut plog_cnt = 0usize;

    let Ok(tx) = conn.transaction() else {
        return (0, 0, 0, 0);
    };
    let has_table = |name: &str| {
        tx.prepare_cached("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1")
            .and_then(|mut st| st.query_row([name], |_| Ok(())))
            .is_ok()
    };
    let has_ann = has_table("paper_annotations");
    let has_mem = has_table("paper_memory_cards");
    let has_mem_hist = has_table("paper_memory_history");
    let has_rlog = has_table("reading_log");
    let has_plog = has_table("project_log");

    for entry in items {
        let key = str_field(entry, "zotero_key");
        if key.is_empty() {
            continue;
        }
        let paper_root_rel = str_field(entry, "paper_root");
        let ws_dir = if !paper_root_rel.is_empty() {
            let p = Path::new(&paper_root_rel);
            if p.is_absolute() {
                p.to_path_buf()
            } else {
                vault.join(paper_root_rel.replace('\\', "/"))
            }
        } else {
            continue;
        };
        if !ws_dir.is_dir() {
            continue;
        }

        // 1. Re-ingest <ws>/annotations.jsonl
        if has_ann && ws_dir.join("annotations.jsonl").is_file() {
            let active = crate::query_ops::replay_active_annotations(&ws_dir, "");
            if let Ok(mut del_st) = tx.prepare_cached("DELETE FROM paper_annotations WHERE paper_id = ?1") {
                let _ = del_st.execute([&key]);
            }
            if let Ok(mut ins_st) = tx.prepare_cached(
                "INSERT OR REPLACE INTO paper_annotations (
                    ann_id, paper_id, page, kind, color, intent, author, lens,
                    grounding_tier, exact_text, comment, section_path, block_id,
                    figure_id, rects_json, crop_asset_rel, embed_wikilink,
                    tags_json, style_json, pdf_sha256, created_at, updated_at
                ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22)",
            ) {
                for rec in active {
                    let ann_id = rec.get("ann_id").and_then(Value::as_str).unwrap_or("");
                    if ann_id.is_empty() {
                        continue;
                    }
                    let rects_json = serde_json::to_string(rec.get("rects").unwrap_or(&json!([])))
                        .unwrap_or_else(|_| "[]".to_string());
                    let tags_json = serde_json::to_string(rec.get("tags").unwrap_or(&json!([])))
                        .unwrap_or_else(|_| "[]".to_string());
                    let style_json = serde_json::to_string(rec.get("style").unwrap_or(&json!({})))
                        .unwrap_or_else(|_| "{}".to_string());
                    if ins_st
                        .execute(params![
                            ann_id,
                            key,
                            rec.get("page").and_then(Value::as_i64).unwrap_or(1),
                            rec.get("kind").and_then(Value::as_str).unwrap_or("highlight"),
                            rec.get("color").and_then(Value::as_str).unwrap_or("yellow"),
                            rec.get("intent").and_then(Value::as_str).unwrap_or("general"),
                            rec.get("author").and_then(Value::as_str).unwrap_or("user"),
                            rec.get("lens").and_then(Value::as_str).unwrap_or(""),
                            rec.get("grounding_tier").and_then(Value::as_str).unwrap_or("manual"),
                            rec.get("exact_text").and_then(Value::as_str).unwrap_or(""),
                            rec.get("comment").and_then(Value::as_str).unwrap_or(""),
                            rec.get("section_path").and_then(Value::as_str).unwrap_or(""),
                            rec.get("block_id").and_then(Value::as_str).unwrap_or(""),
                            rec.get("figure_id").and_then(Value::as_str).unwrap_or(""),
                            rects_json,
                            rec.get("crop_asset_rel").and_then(Value::as_str).unwrap_or(""),
                            rec.get("embed_wikilink").and_then(Value::as_str).unwrap_or(""),
                            tags_json,
                            style_json,
                            rec.get("pdf_sha256").and_then(Value::as_str).unwrap_or(""),
                            rec.get("created_at").and_then(Value::as_str).unwrap_or(""),
                            rec.get("updated_at").and_then(Value::as_str).unwrap_or(""),
                        ])
                        .is_ok()
                    {
                        ann_cnt += 1;
                    }
                }
            }
        }

        // 2. Re-ingest <ws>/ai/memory-card.json
        let card_path = ws_dir.join("ai").join("memory-card.json");
        if has_mem && card_path.is_file() {
            if let Ok(bytes) = fs::read(&card_path) {
                if let Ok(val) = serde_json::from_slice::<Value>(&bytes) {
                    if let Ok(mut del_st) = tx.prepare_cached(
                        "DELETE FROM paper_memory_cards WHERE zotero_key = ?1",
                    ) {
                        let _ = del_st.execute([&key]);
                    }
                    let facets: Vec<Value> = match val.get("facets") {
                        Some(Value::Array(arr)) => arr.clone(),
                        Some(Value::Object(obj)) => obj.values().cloned().collect(),
                        _ => Vec::new(),
                    };
                    if let Ok(mut ins_st) = tx.prepare_cached(
                        "INSERT OR REPLACE INTO paper_memory_cards (zotero_key, facet, content, revision, updated_at) \
                         VALUES (?1, ?2, ?3, ?4, ?5)",
                    ) {
                        for f in facets {
                            let slug = f.get("facet").and_then(Value::as_str).unwrap_or("").trim();
                            let content = f.get("content").and_then(Value::as_str).unwrap_or("").trim();
                            if slug.is_empty() || content.is_empty() {
                                continue;
                            }
                            let rev = f.get("revision").and_then(Value::as_i64).unwrap_or(1);
                            let upd = f.get("updated_at").and_then(Value::as_str).unwrap_or("");
                            if ins_st.execute(params![key, slug, content, rev, upd]).is_ok() {
                                mem_cnt += 1;
                            }
                        }
                    }
                    if has_mem_hist {
                        let existing_hist: i64 = tx
                            .prepare_cached(
                                "SELECT COUNT(*) FROM paper_memory_history WHERE zotero_key = ?1",
                            )
                            .and_then(|mut st| st.query_row([&key], |r| r.get(0)))
                            .unwrap_or(0);
                        if existing_hist == 0 {
                            if let Some(arr) = val.get("history").and_then(Value::as_array) {
                                if let Ok(mut h_st) = tx.prepare_cached(
                                    "INSERT INTO paper_memory_history (zotero_key, facet, content, revision, created_at) \
                                     VALUES (?1, ?2, ?3, ?4, ?5)",
                                ) {
                                    for h in arr {
                                        let slug = h.get("facet").and_then(Value::as_str).unwrap_or("").trim();
                                        let content = h.get("content").and_then(Value::as_str).unwrap_or("").trim();
                                        if slug.is_empty() || content.is_empty() {
                                            continue;
                                        }
                                        let rev = h.get("revision").and_then(Value::as_i64).unwrap_or(1);
                                        let created = h
                                            .get("created_at")
                                            .or_else(|| h.get("updated_at"))
                                            .and_then(Value::as_str)
                                            .unwrap_or("");
                                        let _ = h_st.execute(params![key, slug, content, rev, created]);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // 3. Re-ingest <engine>/logs/reading-log.jsonl and project-log.jsonl on full rebuild
    if full_build {
        let rlog_path = engine.join("logs").join("reading-log.jsonl");
        if has_rlog && rlog_path.is_file() {
            if let Ok(bytes) = fs::read(&rlog_path) {
                let raw = String::from_utf8_lossy(&bytes);
                if let (Ok(mut chk_st), Ok(mut ins_st)) = (
                    tx.prepare_cached("SELECT 1 FROM papers WHERE zotero_key = ?1 LIMIT 1"),
                    tx.prepare_cached(
                        "INSERT OR REPLACE INTO reading_log (
                            id, paper_id, project, section, excerpt, context, usage, note,
                            tags_json, created_at, agent, verified
                        ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
                    ),
                ) {
                    for line in raw.lines() {
                        let trimmed = line.trim();
                        if trimmed.is_empty() {
                            continue;
                        }
                        let Ok(rec) = serde_json::from_str::<Value>(trimmed) else {
                            continue;
                        };
                        let id = rec.get("id").and_then(Value::as_str).unwrap_or("");
                        let pid = rec.get("paper_id").and_then(Value::as_str).unwrap_or("");
                        if id.is_empty() || pid.is_empty() {
                            continue;
                        }
                        if chk_st.query_row([pid], |_| Ok(())).is_err() {
                            continue;
                        }
                        let tags_json = serde_json::to_string(rec.get("tags").unwrap_or(&json!([])))
                            .unwrap_or_else(|_| "[]".to_string());
                        let verified_int: i64 =
                            if rec.get("verified").and_then(Value::as_bool).unwrap_or(false) {
                                1
                            } else {
                                0
                            };
                        if ins_st
                            .execute(params![
                                id,
                                pid,
                                rec.get("project").and_then(Value::as_str).unwrap_or(""),
                                rec.get("section").and_then(Value::as_str).unwrap_or(""),
                                rec.get("excerpt").and_then(Value::as_str).unwrap_or(""),
                                rec.get("context").and_then(Value::as_str).unwrap_or(""),
                                rec.get("usage").and_then(Value::as_str).unwrap_or(""),
                                rec.get("note").and_then(Value::as_str).unwrap_or(""),
                                tags_json,
                                rec.get("created_at").and_then(Value::as_str).unwrap_or(""),
                                rec.get("agent").and_then(Value::as_str).unwrap_or(""),
                                verified_int,
                            ])
                            .is_ok()
                        {
                            rlog_cnt += 1;
                        }
                    }
                }
            }
        }

        let plog_path = engine.join("logs").join("project-log.jsonl");
        if has_plog && plog_path.is_file() {
            if let Ok(bytes) = fs::read(&plog_path) {
                let raw = String::from_utf8_lossy(&bytes);
                if let Ok(mut ins_st) = tx.prepare_cached(
                    "INSERT OR REPLACE INTO project_log (
                        id, project, date, type, title, decisions_json, detours_json,
                        reusable_json, todos_json, related_papers_json, tags_json, created_at, agent
                    ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
                ) {
                    for line in raw.lines() {
                        let trimmed = line.trim();
                        if trimmed.is_empty() {
                            continue;
                        }
                        let Ok(rec) = serde_json::from_str::<Value>(trimmed) else {
                            continue;
                        };
                        let id = rec.get("id").and_then(Value::as_str).unwrap_or("");
                        if id.is_empty() {
                            continue;
                        }
                        let enc = |k: &str| {
                            serde_json::to_string(rec.get(k).unwrap_or(&json!([])))
                                .unwrap_or_else(|_| "[]".to_string())
                        };
                        if ins_st
                            .execute(params![
                                id,
                                rec.get("project").and_then(Value::as_str).unwrap_or(""),
                                rec.get("date").and_then(Value::as_str).unwrap_or(""),
                                rec.get("type").and_then(Value::as_str).unwrap_or(""),
                                rec.get("title").and_then(Value::as_str).unwrap_or(""),
                                enc("decisions"),
                                enc("detours"),
                                enc("reusable"),
                                enc("todos"),
                                enc("related_papers"),
                                enc("tags"),
                                rec.get("created_at").and_then(Value::as_str).unwrap_or(""),
                                rec.get("agent").and_then(Value::as_str).unwrap_or(""),
                            ])
                            .is_ok()
                        {
                            plog_cnt += 1;
                        }
                    }
                }
            }
        }
    }

    if tx.commit().is_err() {
        return (0, 0, 0, 0);
    }
    (ann_cnt, mem_cnt, rlog_cnt, plog_cnt)
}

/// Execute native `memory status` on `vault`.
pub fn get_memory_status(vault: &Path) -> (i32, Value) {
    let engine = resolve_engine_dir(vault);
    let db_path = engine.join("indexes").join("paperforge.db");
    let db_exists = db_path.is_file();

    let (paper_count_index, index_hash) = match read_formal_library_envelope(vault) {
        Some((items, _, _)) => (items.len() as i64, compute_index_hash(&items)),
        None => (0, String::new()),
    };

    if !db_exists {
        return (
            0,
            pf_ok(
                "memory status",
                json!({
                    "db_exists": false,
                    "schema_ok": false,
                    "fresh": false,
                    "hash_match": false,
                    "count_match": false,
                    "paper_count_db": 0,
                    "paper_count_index": paper_count_index,
                    "needs_rebuild": true,
                    "last_full_build": "",
                    "schema_version": Value::Null,
                    "fts_ok": false,
                }),
            ),
        );
    }

    let Some(status) = crate::db_pool::with_readonly_db(&db_path, |conn| {
        let schema_ver = get_schema_version(conn);
        let schema_ok = schema_ver == CURRENT_SCHEMA_VERSION;
        let paper_count_db: i64 = if crate::db_pool::table_exists(&db_path, conn, "papers") {
            conn.prepare_cached("SELECT COUNT(*) FROM papers")
                .and_then(|mut st| st.query_row([], |r| r.get(0)))
                .unwrap_or(0)
        } else {
            0
        };
        let stored_hash: String = conn
            .prepare_cached("SELECT value FROM meta WHERE key = 'canonical_index_hash'")
            .and_then(|mut st| st.query_row([], |r| r.get(0)))
            .unwrap_or_default();
        let last_full_build: String = conn
            .prepare_cached(
                "SELECT value FROM meta WHERE key IN ('last_full_build_at', 'last_full_build') \
                 ORDER BY CASE key WHEN 'last_full_build_at' THEN 0 ELSE 1 END LIMIT 1",
            )
            .and_then(|mut st| st.query_row([], |r| r.get(0)))
            .unwrap_or_default();
        let fts_ok = conn
            .prepare_cached("SELECT zotero_key FROM paper_fts LIMIT 1")
            .and_then(|mut st| st.query_row([], |_| Ok(())))
            .is_ok()
            || crate::db_pool::table_exists(&db_path, conn, "paper_fts");
        let hash_match = !index_hash.is_empty() && stored_hash == index_hash;
        let count_match = paper_count_db == paper_count_index;
        let fresh = schema_ok && count_match && hash_match;
        json!({
            "db_exists": true,
            "schema_ok": schema_ok,
            "fresh": fresh,
            "hash_match": hash_match,
            "count_match": count_match,
            "paper_count_db": paper_count_db,
            "paper_count_index": paper_count_index,
            "needs_rebuild": !fresh,
            "last_full_build": last_full_build,
            "schema_version": if schema_ver > 0 { json!(schema_ver) } else { Value::Null },
            "fts_ok": fts_ok,
        })
    }) else {
        return (
            0,
            pf_ok(
                "memory status",
                json!({
                    "db_exists": true,
                    "schema_ok": false,
                    "fresh": false,
                    "hash_match": false,
                    "count_match": false,
                    "paper_count_db": 0,
                    "paper_count_index": paper_count_index,
                    "needs_rebuild": true,
                    "locked": true,
                    "last_full_build": "",
                    "schema_version": Value::Null,
                    "fts_ok": false,
                }),
            ),
        );
    };

    (0, pf_ok("memory status", status))
}

/// CLI fast-path for `paperforge memory build [--rebuild] [--json] [--key K...]` and
/// `paperforge memory status [--json]`.
/// Returns `None` for `--embed` so embedding handoff continues seamlessly; returns
/// `VALIDATION_ERROR` for unrecognized `memory` flags or subcommands.
pub fn try_handle_memory_cli(vault: &Path, argv: &[String]) -> Option<(i32, String, String)> {
    if argv.first().map(String::as_str) != Some("memory") {
        return None;
    }
    let wants_json = argv.iter().any(|a| a == "--json");
    let Some(sub) = argv.get(1).map(String::as_str) else {
        let err = pf_err(
            "memory",
            "VALIDATION_ERROR",
            "Missing `memory` subcommand (expected `build` or `status`).",
            json!({ "supported": ["build", "status"] }),
            &[],
        );
        return if wants_json {
            Some((2, format!("{err}\n"), String::new()))
        } else {
            Some((
                2,
                String::new(),
                "Error: missing `memory` subcommand (expected `build` or `status`).\n".to_string(),
            ))
        };
    };
    match sub {
        "build" => {
            let mut json_out = false;
            let mut keys: Vec<String> = Vec::new();
            let mut i = 2;
            while i < argv.len() {
                let arg = argv[i].as_str();
                match arg {
                    "--json" => json_out = true,
                    "--rebuild" => {}
                    "--embed" => return None,
                    "--key" => {
                        let Some(k) = argv.get(i + 1).map(|s| s.trim()) else {
                            let err = pf_err(
                                "memory build",
                                "VALIDATION_ERROR",
                                "`--key` requires a paper key argument",
                                json!({ "flag": "--key" }),
                                &[],
                            );
                            return if wants_json {
                                Some((2, format!("{err}\n"), String::new()))
                            } else {
                                Some((
                                    2,
                                    String::new(),
                                    "Error: `--key` requires a paper key argument\n".to_string(),
                                ))
                            };
                        };
                        if !k.is_empty() {
                            keys.push(k.to_string());
                        }
                        i += 1;
                    }
                    s if s.starts_with("--key=") => {
                        let k = s.strip_prefix("--key=").unwrap_or("").trim();
                        if !k.is_empty() {
                            keys.push(k.to_string());
                        }
                    }
                    other => {
                        let err = pf_err(
                            "memory build",
                            "VALIDATION_ERROR",
                            &format!("Unknown argument for `memory build`: {other}"),
                            json!({ "argument": other }),
                            &[],
                        );
                        return if wants_json {
                            Some((2, format!("{err}\n"), String::new()))
                        } else {
                            Some((
                                2,
                                String::new(),
                                format!("Error: unknown argument for `memory build`: {other}\n"),
                            ))
                        };
                    }
                }
                i += 1;
            }
            let keys_opt = if keys.is_empty() {
                None
            } else {
                Some(keys.as_slice())
            };
            let (rc, payload) = build_memory_db(vault, keys_opt);
            if json_out {
                Some((rc, format!("{payload}\n"), String::new()))
            } else if rc == 0 {
                Some((
                    0,
                    format!("Memory built: {}\n", payload["data"]),
                    String::new(),
                ))
            } else {
                let msg = payload["error"]["message"]
                    .as_str()
                    .unwrap_or("memory build failed");
                Some((rc, String::new(), format!("Error: {msg}\n")))
            }
        }
        "status" => {
            let mut json_out = false;
            for arg in &argv[2..] {
                if arg == "--json" {
                    json_out = true;
                } else {
                    let err = pf_err(
                        "memory status",
                        "VALIDATION_ERROR",
                        &format!("Unknown argument for `memory status`: {arg}"),
                        json!({ "argument": arg }),
                        &[],
                    );
                    return if wants_json {
                        Some((2, format!("{err}\n"), String::new()))
                    } else {
                        Some((
                            2,
                            String::new(),
                            format!("Error: unknown argument for `memory status`: {arg}\n"),
                        ))
                    };
                }
            }
            let (rc, payload) = get_memory_status(vault);
            if json_out {
                Some((rc, format!("{payload}\n"), String::new()))
            } else {
                Some((
                    rc,
                    format!("Memory status: {}\n", payload["data"]),
                    String::new(),
                ))
            }
        }
        other => {
            let err = pf_err(
                "memory",
                "VALIDATION_ERROR",
                &format!("Unknown `memory` subcommand: {other}"),
                json!({ "subcommand": other, "supported": ["build", "status"] }),
                &[],
            );
            if wants_json {
                Some((2, format!("{err}\n"), String::new()))
            } else {
                Some((
                    2,
                    String::new(),
                    format!("Error: unknown `memory` subcommand: {other}\n"),
                ))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::query_ops::try_handle_search_cli;

    fn make_temp_vault(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "pf-index-ops-{label}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(dir.join(".paperforge").join("indexes")).unwrap();
        fs::write(
            dir.join("paperforge.json"),
            serde_json::to_string_pretty(&json!({
                "schema_version": 2,
                "vault_config": {
                    "system_dir": ".paperforge",
                    "resources_dir": "Resources",
                    "literature_dir": "Literature"
                }
            }))
            .unwrap(),
        )
        .unwrap();
        dir
    }

    #[test]
    fn memory_build_indexes_library_and_ocr_bundles_then_search_finds_them() {
        let vault = make_temp_vault("build-and-search");
        let idx_path = vault
            .join(".paperforge")
            .join("indexes")
            .join("formal-library.json");
        let envelope = json!({
            "schema_version": "2",
            "generated_at": "2026-12-21T00:00:00+00:00",
            "paper_count": 1,
            "items": [
                {
                    "zotero_key": "IDX001",
                    "citation_key": "smith2026",
                    "title": "Deep Radiomics for Glioblastoma Survival",
                    "year": "2026",
                    "doi": "10.1000/test.idx001",
                    "journal": "Radiology AI",
                    "first_author": "Alice Smith",
                    "authors": ["Alice Smith", "Bob Jones"],
                    "abstract": "Transformer radiomics predicts survival with AUC 0.91.",
                    "domain": "Neuro",
                    "collection_path": "Neuro/Glioma",
                    "collections": ["Neuro/Glioma"],
                    "has_pdf": true,
                    "do_ocr": true,
                    "analyze": false,
                    "ocr_status": "done",
                    "deep_reading_status": "pending",
                    "note_path": "Resources/Literature/Neuro/IDX001 - Deep/IDX001 - Deep.md",
                    "main_note_path": "Resources/Literature/Neuro/IDX001 - Deep/IDX001 - Deep.md",
                    "ai_path": "Resources/Literature/Neuro/IDX001 - Deep/ai/"
                }
            ]
        });
        fs::write(&idx_path, serde_json::to_string_pretty(&envelope).unwrap()).unwrap();

        // Seed OCR derived/ bundle (takes priority over structure/ and root)
        let derived = vault
            .join(".paperforge")
            .join("ocr")
            .join("IDX001")
            .join("derived");
        fs::create_dir_all(&derived).unwrap();
        let blocks = [
            json!({"block_id": "b1", "page": 1, "role": "text", "text": "Validation cohort achieved sensitivity 94.2%.", "section_path": "Results"}),
            json!({"block_id": "b2", "page": 5, "role": "reference_item", "text": "Excluded citation line.", "section_path": "References"}),
        ];
        fs::write(
            derived.join("blocks.structured.jsonl"),
            blocks
                .iter()
                .map(|b| serde_json::to_string(b).unwrap())
                .collect::<Vec<_>>()
                .join("\n"),
        )
        .unwrap();
        fs::write(
            derived.join("figure_inventory.json"),
            serde_json::to_string(&json!({
                "matched_figures": [
                    {"figure_id": "figure_001", "label": "Fig 1", "page": 2, "caption_text": "Kaplan-Meier survival curve."}
                ]
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(derived.join("fulltext.md"), "# Deep Radiomics\n").unwrap();

        let (rc, out, err) = try_handle_memory_cli(
            &vault,
            &["memory".into(), "build".into(), "--json".into()],
        )
        .expect("memory build handled natively");
        assert_eq!(rc, 0, "stderr={err} stdout={out}");
        let resp: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(resp["ok"], true);
        assert_eq!(resp["command"], "memory build");
        assert_eq!(resp["data"]["papers_indexed"], 1);
        assert_eq!(resp["data"]["body_units_indexed"], 1);
        assert_eq!(resp["data"]["object_units_built"], 1);
        assert_eq!(resp["data"]["ocr_catalog_indexed"], 1);

        // Search immediately finds the indexed paper via FTS5.
        let (src, sout, _) = try_handle_search_cli(
            &vault,
            &["search".into(), "Glioblastoma".into(), "--json".into()],
            false,
        )
        .expect("search handled natively");
        assert_eq!(src, 0);
        let sresp: Value = serde_json::from_str(&sout).unwrap();
        assert_eq!(sresp["ok"], true);
        assert_eq!(sresp["data"]["count"], 1);
        assert_eq!(sresp["data"]["matches"][0]["zotero_key"], "IDX001");
        assert_eq!(sresp["data"]["matches"][0]["fulltext_available"], true);

        // Status reports fresh and FTS ok.
        let (strc, stout, _) = try_handle_memory_cli(
            &vault,
            &["memory".into(), "status".into(), "--json".into()],
        )
        .expect("memory status handled natively");
        assert_eq!(strc, 0);
        let stresp: Value = serde_json::from_str(&stout).unwrap();
        assert_eq!(stresp["data"]["fresh"], true);
        assert_eq!(stresp["data"]["schema_version"], 7);
        assert_eq!(stresp["data"]["fts_ok"], true);

        // Exotic --embed flag falls through cleanly to Python.
        assert!(try_handle_memory_cli(
            &vault,
            &["memory".into(), "build".into(), "--embed".into(), "--json".into()],
        )
        .is_none());

        // Scoped unknown key exits 2 with ACTION_SCOPE_INVALID.
        let (urc, uout, _) = try_handle_memory_cli(
            &vault,
            &[
                "memory".into(),
                "build".into(),
                "--key".into(),
                "MISSING".into(),
                "--json".into(),
            ],
        )
        .unwrap();
        assert_eq!(urc, 2);
        let uresp: Value = serde_json::from_str(&uout).unwrap();
        assert_eq!(uresp["error"]["code"], "ACTION_SCOPE_INVALID");

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn refresh_papers_preserves_pdf_assets_and_easyscholar_columns_and_migrates_old_db() {
        let vault = make_temp_vault("pdf-assets-and-easyscholar");
        let ext_dir = std::env::temp_dir().join(format!(
            "pf-ext-pdf-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        fs::create_dir_all(&ext_dir).unwrap();
        let ext_pdf = ext_dir.join("external_paper.pdf");
        fs::write(&ext_pdf, b"%PDF-1.4\n").unwrap();

        let ws_dir = vault
            .join("Resources")
            .join("Literature")
            .join("Ortho")
            .join("ES000001 - Bioactive");
        fs::create_dir_all(ws_dir.join("ai")).unwrap();
        let note_file = ws_dir.join("ES000001.md");
        fs::write(&note_file, "# Bioactive\n").unwrap();

        let rel_pdf = vault.join("Attachments").join("vault_paper.pdf");
        fs::create_dir_all(rel_pdf.parent().unwrap()).unwrap();
        fs::write(&rel_pdf, b"%PDF-1.4\n").unwrap();

        // Pre-seed an older v7 DB missing impact_factor_source & journal_partition
        // to prove additive ALTER TABLE migration succeeds cleanly.
        let db_path = vault
            .join(".paperforge")
            .join("indexes")
            .join("paperforge.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 INSERT INTO meta (key, value) VALUES ('schema_version', '7');
                 CREATE TABLE papers (
                     zotero_key TEXT PRIMARY KEY,
                     citation_key TEXT NOT NULL DEFAULT '',
                     title TEXT NOT NULL,
                     year TEXT, doi TEXT, pmid TEXT, journal TEXT,
                     first_author TEXT, authors_json TEXT, abstract TEXT,
                     domain TEXT, collection_path TEXT, collections_json TEXT,
                     has_pdf INTEGER NOT NULL DEFAULT 0,
                     do_ocr INTEGER, analyze INTEGER,
                     ocr_status TEXT, deep_reading_status TEXT, ocr_job_id TEXT,
                     impact_factor REAL, lifecycle TEXT, maturity_level INTEGER,
                     maturity_name TEXT, next_step TEXT, pdf_path TEXT,
                     note_path TEXT, main_note_path TEXT, paper_root TEXT,
                     fulltext_path TEXT, ocr_md_path TEXT, ocr_json_path TEXT,
                     ai_path TEXT, deep_reading_md_path TEXT, updated_at TEXT
                 );",
            )
            .unwrap();
        }

        let items = vec![
            json!({
                "zotero_key": "ES000001",
                "citation_key": "bio2026",
                "title": "Bioactive Materials Scaffold",
                "year": "2026",
                "journal": "Bioactive Materials",
                "domain": "Ortho",
                "has_pdf": true,
                "impact_factor": "23.6",
                "impact_factor_source": "jcr",
                "journal_partition": "Q1 · 医学1区",
                "pdf_path": ext_pdf.to_string_lossy().replace('\\', "/"),
                "note_path": "Resources/Literature/Ortho/ES000001 - Bioactive/ES000001.md",
                "main_note_path": "Resources/Literature/Ortho/ES000001 - Bioactive/ES000001.md",
                "ai_path": "Resources/Literature/Ortho/ES000001 - Bioactive/ai/"
            }),
            json!({
                "zotero_key": "ES000002",
                "citation_key": "vault2026",
                "title": "Vault Relative Wikilink PDF",
                "year": "2026",
                "journal": "Nature",
                "domain": "Ortho",
                "has_pdf": true,
                "impact_factor": 50.5,
                "impact_factor_source": "jcr",
                "journal_partition": "Q1 · 综合性期刊1区",
                "pdf_path": "[[Attachments/vault_paper.pdf|vault_paper.pdf]]",
                "note_path": "Resources/Literature/Ortho/ES000001 - Bioactive/ES000001.md",
                "main_note_path": "Resources/Literature/Ortho/ES000001 - Bioactive/ES000001.md",
                "ai_path": "Resources/Literature/Ortho/ES000001 - Bioactive/ai/"
            }),
        ];

        let updated = refresh_papers_in_db(&vault, &items).expect("refresh_papers_in_db succeeds");
        assert_eq!(updated, 2);

        let conn = Connection::open(&db_path).unwrap();
        let (if_val, if_src, partition): (f64, String, String) = conn
            .query_row(
                "SELECT impact_factor, impact_factor_source, journal_partition FROM papers WHERE zotero_key = 'ES000001'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert!((if_val - 23.6).abs() < 1e-6);
        assert_eq!(if_src, "jcr");
        assert_eq!(partition, "Q1 · 医学1区");

        for key in ["ES000001", "ES000002"] {
            let pdf_exists: i64 = conn
                .query_row(
                    "SELECT exists_on_disk FROM paper_assets WHERE paper_id = ?1 AND asset_type = 'pdf'",
                    [key],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(pdf_exists, 1, "pdf exists_on_disk for {key}");

            let formal_exists: i64 = conn
                .query_row(
                    "SELECT exists_on_disk FROM paper_assets WHERE paper_id = ?1 AND asset_type = 'formal_note'",
                    [key],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(formal_exists, 1, "formal_note exists_on_disk for {key}");

            let ai_exists: i64 = conn
                .query_row(
                    "SELECT exists_on_disk FROM paper_assets WHERE paper_id = ?1 AND asset_type = 'ai_dir'",
                    [key],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(ai_exists, 1, "ai_dir exists_on_disk for {key}");
        }

        let stripped_pdf_path: String = conn
            .query_row(
                "SELECT path FROM paper_assets WHERE paper_id = 'ES000002' AND asset_type = 'pdf'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(stripped_pdf_path, "Attachments/vault_paper.pdf");

        let _ = fs::remove_dir_all(&vault);
        let _ = fs::remove_dir_all(&ext_dir);
    }

    #[test]
    fn build_memory_db_reconciles_ocr_status_populates_plan_facts_and_makes_upgrade_plan_complete() {
        let vault = make_temp_vault("ocr-reconcile-plan");
        let idx_path = vault
            .join(".paperforge")
            .join("indexes")
            .join("formal-library.json");
        let envelope = json!({
            "schema_version": "2",
            "generated_at": "2026-12-26T00:00:00Z",
            "paper_count": 1,
            "items": [{
                "zotero_key": "OCR001",
                "citation_key": "lin2026",
                "title": "Single-Cell Biomarker Discovery",
                "year": "2026",
                "has_pdf": true,
                "pdf_path": "Attachments/lin2026.pdf",
                "ocr_status": "pending",
                "deep_reading_status": "pending"
            }]
        });
        fs::write(&idx_path, serde_json::to_string_pretty(&envelope).unwrap()).unwrap();

        // First full build while OCR is still pending
        let (rc0, _) = build_memory_db(&vault, None);
        assert_eq!(rc0, 0);

        // Simulate native OCR completing and writing meta.json + raw + derived + exports
        let ocr_dir = vault.join(".paperforge").join("ocr").join("OCR001");
        fs::create_dir_all(ocr_dir.join("raw")).unwrap();
        fs::create_dir_all(ocr_dir.join("derived")).unwrap();
        fs::create_dir_all(ocr_dir.join("exports")).unwrap();
        fs::write(
            ocr_dir.join("meta.json"),
            r#"{"zotero_key":"OCR001","provider":"native_pdf","ocr_status":"done"}"#,
        )
        .unwrap();
        fs::write(ocr_dir.join("raw").join("raw_document.json"), r#"{"pages":[]}"#).unwrap();
        fs::write(
            ocr_dir.join("derived").join("blocks.structured.jsonl"),
            r#"{"block_id":"b1","page":1,"role":"text","text":"Single-cell biomarker signature predicts response with 96% specificity.","section_path":"Results"}"#,
        )
        .unwrap();
        fs::write(ocr_dir.join("exports").join("fulltext.md"), "# Single-Cell Biomarker\n").unwrap();
        fs::write(
            ocr_dir.join("exports").join("structure-tree.json"),
            r#"{"nodes":[{"id":"sec1","title":"Results"}]}"#,
        )
        .unwrap();

        // Scoped memory build (same call native OCR makes!)
        let (rc1, resp1) = build_memory_db(&vault, Some(&["OCR001".to_string()]));
        assert_eq!(rc1, 0, "{resp1}");

        // 1. papers.ocr_status reconciled to "done" AND formal-library.json updated
        let db_path = vault
            .join(".paperforge")
            .join("indexes")
            .join("paperforge.db");
        let conn = Connection::open(&db_path).unwrap();
        let db_status: String = conn
            .query_row(
                "SELECT ocr_status FROM papers WHERE zotero_key = 'OCR001'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(db_status, "done");

        let idx_after: Value =
            serde_json::from_str(&fs::read_to_string(&idx_path).unwrap()).unwrap();
        assert_eq!(idx_after["items"][0]["ocr_status"], "done");
        assert_eq!(
            idx_after["items"][0]["fulltext_path"],
            ".paperforge/ocr/OCR001/exports/fulltext.md"
        );

        // 2. ocr_catalog carries valid plan_facts_json (with matching locator_hash) & stage_versions_json
        let (pf_json, sv_json, salvage): (String, String, String) = conn
            .query_row(
                "SELECT plan_facts_json, stage_versions_json, salvage_action FROM ocr_catalog WHERE zotero_key = 'OCR001'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert!(!pf_json.is_empty());
        let pf_val: Value = serde_json::from_str(&pf_json).unwrap();
        assert_eq!(
            pf_val["locator_hash"],
            sha256_hex(b"Attachments/lin2026.pdf")
        );
        assert_eq!(salvage, "current");
        let sv_val: Value = serde_json::from_str(&sv_json).unwrap();
        assert!(sv_val.as_object().is_some_and(|m| !m.is_empty()));

        // 3. ocr-upgrades evaluates plan_complete == true (NOT catalog_refresh_pending!)
        let manifest = crate::ocr_upgrade_eval::load_engine_upgrade_manifest(Some(&vault));
        let report =
            crate::ocr_upgrade_eval::evaluate_vault_ocr_upgrades(&vault, Some(&conn), &manifest);
        assert!(report.plan_complete, "report={report:?}");
        assert!(!report.catalog_refresh_needed, "report={report:?}");

        // 4. Native BM25 retrieve immediately returns hit without false projection_stale
        let ret = crate::board_ops::try_retrieve_bm25_native(
            &vault,
            "biomarker",
            5,
            None,
            None,
            None,
            true,
        )
        .expect("retrieve handled")
        .expect("retrieve ok");
        assert_eq!(ret["count"], 1, "{ret}");
        assert_eq!(ret["matches"][0]["paper_id"], "OCR001");

        // 5. memory status stays fresh after scoped OCR reconciliation
        let (_, st) = get_memory_status(&vault);
        assert_eq!(st["data"]["fresh"], true, "{st}");
        assert_eq!(st["data"]["hash_match"], true, "{st}");

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn memory_build_self_heals_corrupt_db_restores_org_snapshot_and_validates_cli_flags() {
        let vault = make_temp_vault("corrupt-self-heal");
        let idx_path = vault
            .join(".paperforge")
            .join("indexes")
            .join("formal-library.json");
        fs::write(
            &idx_path,
            serde_json::to_string_pretty(&json!({
                "schema_version": "2",
                "generated_at": "2026-12-26T00:00:00Z",
                "paper_count": 1,
                "items": [{
                    "zotero_key": "HEAL01",
                    "citation_key": "heal2026",
                    "title": "Resilient Index Architecture",
                    "year": "2026",
                    "has_pdf": false
                }]
            }))
            .unwrap(),
        )
        .unwrap();

        // Build clean DB + create an organizer folder so org-snapshot.json exists.
        let (rc0, _) = build_memory_db(&vault, None);
        assert_eq!(rc0, 0);
        let created = crate::org_ops::handle_org_folder_create(
            &vault,
            &json!({ "name": "SurvivesCorruptDB" }),
        );
        assert_eq!(created["ok"], true, "{created}");
        let fid = created["data"]["folder"]["id"].as_str().unwrap().to_string();
        let assigned = crate::org_ops::handle_org_assign(
            &vault,
            &json!({ "folder_id": fid, "add_keys": ["HEAL01"] }),
        );
        assert_eq!(assigned["ok"], true, "{assigned}");

        // Corrupt paperforge.db and plant stale -wal / -shm sidecars.
        let db_path = vault
            .join(".paperforge")
            .join("indexes")
            .join("paperforge.db");
        fs::write(&db_path, b"this is definitely not a sqlite database file!").unwrap();
        let wal_path = PathBuf::from(format!("{}-wal", db_path.to_string_lossy()));
        let shm_path = PathBuf::from(format!("{}-shm", db_path.to_string_lossy()));
        fs::write(&wal_path, b"stale wal").unwrap();
        fs::write(&shm_path, b"stale shm").unwrap();

        // `memory build --rebuild --json` must self-heal, quarantine corrupt file, and restore org snapshot!
        let (rc, out, err) = try_handle_memory_cli(
            &vault,
            &[
                "memory".into(),
                "build".into(),
                "--rebuild".into(),
                "--json".into(),
            ],
        )
        .expect("memory build --rebuild handled");
        assert_eq!(rc, 0, "stderr={err} stdout={out}");
        let resp: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(resp["ok"], true, "{resp}");
        assert_eq!(resp["data"]["papers_indexed"], 1);
        let qpath = resp["data"]["quarantined_corrupt_db"]
            .as_str()
            .expect("quarantined_corrupt_db must be reported");
        assert!(Path::new(qpath).is_file());

        // Org folder & membership must be losslessly restored!
        let tree = crate::org_ops::handle_org_tree(&vault);
        assert_eq!(tree["ok"], true, "{tree}");
        assert_eq!(tree["data"]["folders"][0]["name"], "SurvivesCorruptDB");
        assert_eq!(tree["data"]["memberships"]["HEAL01"][0], json!(fid));

        // Unknown flags and subcommands return VALIDATION_ERROR (rc=2) instead of None
        let (rc_bad_flag, out_bad_flag, _) = try_handle_memory_cli(
            &vault,
            &[
                "memory".into(),
                "build".into(),
                "--bogus-flag".into(),
                "--json".into(),
            ],
        )
        .expect("unknown flag returns VALIDATION_ERROR");
        assert_eq!(rc_bad_flag, 2);
        let bad_flag_json: Value = serde_json::from_str(&out_bad_flag).unwrap();
        assert_eq!(bad_flag_json["error"]["code"], "VALIDATION_ERROR");

        let (rc_bad_sub, out_bad_sub, _) = try_handle_memory_cli(
            &vault,
            &["memory".into(), "unknown-sub".into(), "--json".into()],
        )
        .expect("unknown subcommand returns VALIDATION_ERROR");
        assert_eq!(rc_bad_sub, 2);
        let bad_sub_json: Value = serde_json::from_str(&out_bad_sub).unwrap();
        assert_eq!(bad_sub_json["error"]["code"], "VALIDATION_ERROR");

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn refresh_papers_in_db_full_prunes_deleted_annotated_paper_without_fk_failure() {
        let vault = std::env::temp_dir().join(format!(
            "pf_fk_prune_test_{}_{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        fs::create_dir_all(vault.join(".paperforge").join("indexes")).unwrap();
        fs::write(
            vault.join("paperforge.json"),
            r#"{"schema_version":2,"vault_config":{"system_dir":".paperforge"}}"#,
        )
        .unwrap();

        let p_del = json!({
            "zotero_key": "DELANN01",
            "title": "Deleted Annotated Paper",
            "year": "2024",
            "domain": "AI"
        });
        let p_keep = json!({
            "zotero_key": "KEEP0001",
            "title": "Surviving Paper",
            "year": "2025",
            "domain": "AI"
        });

        let (n, pruned) = refresh_papers_in_db_full(
            &vault,
            &[p_del.clone(), p_keep.clone()],
            true,
            "2026-01-01T00:00:00Z",
        )
        .expect("initial full refresh must succeed");
        assert_eq!(n, 2);
        assert!(pruned.is_empty());

        // Insert child rows in all FK-constrained Tier-0 tables referencing DELANN01.
        let db_path = vault
            .join(".paperforge")
            .join("indexes")
            .join("paperforge.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
            conn.execute(
                "INSERT INTO paper_annotations (ann_id, paper_id, page, created_at, updated_at)
                 VALUES ('ann1', 'DELANN01', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO paper_memory_cards (zotero_key, facet, content, revision, updated_at)
                 VALUES ('DELANN01', 'methods', 'RCT', 1, '2026-01-01T00:00:00Z')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO reading_log (id, paper_id, section, excerpt, usage, created_at)
                 VALUES ('rl1', 'DELANN01', 'Results', 'p < 0.01', 'citation', '2026-01-01T00:00:00Z')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO paper_events (paper_id, event_type, payload_json)
                 VALUES ('DELANN01', 'annotated', '{}')",
                [],
            )
            .unwrap();
        }

        // Now prune DELANN01 via refresh_papers_in_db_full -> must NOT fail with FOREIGN KEY constraint failed!
        let (n2, pruned2) = refresh_papers_in_db_full(
            &vault,
            &[p_keep.clone()],
            true,
            "2026-01-02T00:00:00Z",
        )
        .expect("refresh_papers_in_db_full must prune deleted annotated paper without FK error");
        assert_eq!(n2, 1);
        assert_eq!(pruned2, vec!["DELANN01".to_string()]);

        // Verify DELANN01 was removed from papers while Tier-0 child records remain preserved
        let conn = Connection::open(&db_path).unwrap();
        let papers_cnt: i64 = conn
            .query_row("SELECT COUNT(*) FROM papers", [], |r| r.get(0))
            .unwrap();
        assert_eq!(papers_cnt, 1);
        let ann_cnt: i64 = conn
            .query_row("SELECT COUNT(*) FROM paper_annotations WHERE paper_id = 'DELANN01'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(ann_cnt, 1);

        // Also test build_memory_db pruning an annotated paper!
        let p_del2 = json!({
            "zotero_key": "DELANN02",
            "title": "Second Deleted Annotated Paper",
            "year": "2024",
            "domain": "AI"
        });
        refresh_papers_in_db_full(&vault, &[p_keep.clone(), p_del2], true, "2026-01-03T00:00:00Z")
            .unwrap();
        conn.execute(
            "INSERT INTO paper_annotations (ann_id, paper_id, page, created_at, updated_at)
             VALUES ('ann2', 'DELANN02', 2, '2026-01-03T00:00:00Z', '2026-01-03T00:00:00Z')",
            [],
        )
        .unwrap();
        drop(conn);

        let formal = json!({
            "schema_version": "2",
            "generated_at": "2026-01-04T00:00:00Z",
            "items": [p_keep]
        });
        fs::write(
            vault.join(".paperforge").join("indexes").join("formal-library.json"),
            serde_json::to_vec_pretty(&formal).unwrap(),
        )
        .unwrap();
        let (rc, resp) = build_memory_db(&vault, None);
        assert_eq!(rc, 0, "build_memory_db failed: {resp}");
        assert_eq!(resp["ok"], true);

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn refresh_papers_in_db_full_prunes_orphan_org_memberships_and_updates_snapshot() {
        let vault = make_temp_vault("prune-orphan-org-memberships");
        let p_keep = json!({
            "zotero_key": "KEEP0001",
            "title": "Kept Paper",
            "year": "2026",
            "domain": "Med"
        });
        let p_del = json!({
            "zotero_key": "DEL00001",
            "title": "Deleted Paper",
            "year": "2025",
            "domain": "Med"
        });
        refresh_papers_in_db_full(&vault, &[p_keep.clone(), p_del], true, "2026-01-01T00:00:00Z")
            .unwrap();

        let created = crate::org_ops::handle_org_folder_create(&vault, &json!({ "name": "Cohort" }));
        assert_eq!(created["ok"], true, "{created}");
        let fid = created["data"]["folder"]["id"].as_str().unwrap().to_string();
        let assigned = crate::org_ops::handle_org_assign(
            &vault,
            &json!({ "folder_id": fid, "add_keys": ["KEEP0001", "DEL00001"] }),
        );
        assert_eq!(assigned["ok"], true, "{assigned}");
        assert_eq!(assigned["data"]["tree"]["folders"][0]["count"], 2);

        // Prune DEL00001 from papers -> its org_memberships row must be deleted too!
        let (_updated, pruned) =
            refresh_papers_in_db_full(&vault, &[p_keep], true, "2026-01-02T00:00:00Z").unwrap();
        assert_eq!(pruned, vec!["DEL00001".to_string()]);

        let db_path = vault.join(".paperforge").join("indexes").join("paperforge.db");
        let conn = Connection::open(&db_path).unwrap();
        let orphan_rows: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM org_memberships WHERE paper_key = 'DEL00001'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(orphan_rows, 0, "orphan org_memberships row must be deleted");

        let tree = crate::org_ops::handle_org_tree(&vault);
        assert_eq!(tree["data"]["folders"][0]["count"], 1);
        assert!(tree["data"]["memberships"].get("DEL00001").is_none());
        assert!(tree["data"]["memberships"].get("KEEP0001").is_some());

        // Snapshot must also no longer contain DEL00001
        let snap_raw = fs::read_to_string(
            vault.join(".paperforge").join("config").join("org-snapshot.json"),
        )
        .unwrap();
        assert!(
            !snap_raw.contains("DEL00001"),
            "org-snapshot.json should be refreshed without pruned orphan key"
        );

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn reingest_sidecars_clears_ghost_annotations_and_memory_cards_when_emptied() {
        let vault = std::env::temp_dir().join(format!("pf-reingest-empty-{}", std::process::id()));
        let _ = fs::remove_dir_all(&vault);
        let ws = vault.join("Resources").join("Literature").join("P1");
        fs::create_dir_all(ws.join("ai")).unwrap();
        let idx_dir = vault.join(".paperforge").join("indexes");
        fs::create_dir_all(&idx_dir).unwrap();
        let db_path = idx_dir.join("paperforge.db");
        let mut conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE paper_annotations (
                ann_id TEXT PRIMARY KEY, paper_id TEXT, page INTEGER, kind TEXT, color TEXT,
                intent TEXT, author TEXT, lens TEXT, grounding_tier TEXT, exact_text TEXT,
                comment TEXT, section_path TEXT, block_id TEXT, figure_id TEXT, rects_json TEXT,
                crop_asset_rel TEXT, embed_wikilink TEXT, tags_json TEXT, style_json TEXT,
                pdf_sha256 TEXT, created_at TEXT, updated_at TEXT
            );
            CREATE TABLE paper_memory_cards (
                zotero_key TEXT, facet TEXT, content TEXT, revision INTEGER, updated_at TEXT,
                PRIMARY KEY (zotero_key, facet)
            );
            INSERT INTO paper_annotations (ann_id, paper_id, page) VALUES ('a1', 'P1', 1);
            INSERT INTO paper_memory_cards VALUES ('P1', 'summary', 'old ghost', 1, '');",
        )
        .unwrap();

        // Sidecar files exist but contain 0 active items (e.g. after deleting all items)
        fs::write(ws.join("annotations.jsonl"), "").unwrap();
        fs::write(ws.join("ai").join("memory-card.json"), r#"{"facets":[]}"#).unwrap();

        let items = vec![json!({
            "zotero_key": "P1",
            "paper_root": "Resources/Literature/P1"
        })];
        let (ann_cnt, mem_cnt, _, _) =
            reingest_sidecars_into_db(&mut conn, &vault, &vault.join(".paperforge"), &items, false);
        assert_eq!(ann_cnt, 0);
        assert_eq!(mem_cnt, 0);
        let rem_ann: i64 = conn
            .query_row("SELECT COUNT(*) FROM paper_annotations WHERE paper_id='P1'", [], |r| r.get(0))
            .unwrap();
        let rem_mem: i64 = conn
            .query_row("SELECT COUNT(*) FROM paper_memory_cards WHERE zotero_key='P1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(rem_ann, 0, "ghost annotation row must be deleted");
        assert_eq!(rem_mem, 0, "ghost memory card row must be deleted");
        drop(conn);
        let _ = fs::remove_dir_all(&vault);
    }
}
