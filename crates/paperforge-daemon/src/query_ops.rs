//! Native SQLite FTS5 search, Base table snapshots, Living Memory reads,
//! and Zero-Python Veteran Provenance detection.

use crate::config_ops::{load_canonical_config, pf_err, pf_ok, resolve_vault_paths, strip_verbatim_prefix, PF_VERSION};
use crate::platform::atomic_write_bytes;
use rusqlite::{params_from_iter, Connection, OpenFlags};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

pub fn resolve_engine_dir(vault: &Path) -> PathBuf {
    if let Ok(cfg) = load_canonical_config(vault) {
        let paths = resolve_vault_paths(vault, &cfg.doc);
        if let Some(pf) = paths.get("paperforge").and_then(|v| v.as_str()) {
            return PathBuf::from(pf);
        }
    }
    let dot_pf = vault.join(".paperforge");
    let legacy_pf = vault.join("System").join("PaperForge");
    if dot_pf.exists() || !legacy_pf.exists() {
        dot_pf
    } else {
        legacy_pf
    }
}

pub fn read_state_seq(vault: &Path) -> (i64, String) {
    let engine = resolve_engine_dir(vault);
    let seq_file = engine.join("indexes").join(".state-seq.json");
    if let Ok(raw) = fs::read_to_string(seq_file) {
        if let Ok(val) = serde_json::from_str::<Value>(&raw) {
            let seq = val.get("seq").and_then(|v| v.as_i64()).unwrap_or(0);
            let upd = val
                .get("updated_at")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            return (seq, upd);
        }
    }
    (0, String::new())
}

pub fn open_readonly_db(db_path: &Path) -> Option<Connection> {
    if !db_path.is_file() {
        return None;
    }
    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()?;
    let _ = conn.busy_timeout(std::time::Duration::from_millis(1500));
    let _ = conn.execute_batch("PRAGMA temp_store=MEMORY; PRAGMA cache_size=-16000; PRAGMA mmap_size=67108864;");
    Some(conn)
}

pub(crate) fn table_exists(conn: &Connection, name: &str) -> bool {
    conn.prepare_cached("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1")
        .and_then(|mut st| st.query_row([name], |_| Ok(())))
        .is_ok()
}

#[derive(Default)]
struct DbPaperRow {
    title: String,
    first_author: String,
    year: String,
    journal: String,
    domain: String,
    ocr_status: String,
    deep_reading_status: String,
    main_note_path: String,
    paper_root: String,
    pdf_path: String,
    impact_factor: String,
    journal_partition: String,
    has_pdf: Option<bool>,
    do_ocr: Option<bool>,
    analyze: Option<bool>,
    collections: Option<Vec<Value>>,
    citation_key: String,
    abstract_text: String,
    doi: String,
    pmid: String,
}



pub(crate) fn table_columns(conn: &Connection, table: &str) -> Vec<String> {
    let sql = format!("PRAGMA table_info({table})");
    let cols: Vec<String> = conn
        .prepare_cached(&sql)
        .and_then(|mut st| {
            let rows = st.query_map([], |r| r.get::<_, String>(1))?;
            Ok(rows.flatten().collect())
        })
        .unwrap_or_default();
    cols
}

fn file_mtime_len(p: &Path) -> (u64, u64) {
    let Ok(meta) = fs::metadata(p) else {
        return (0, 0);
    };
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    (mtime, meta.len())
}

fn decode_hex_32(hex: &str) -> Option<[u8; 32]> {
    let bytes = hex.as_bytes();
    if bytes.len() != 64 {
        return None;
    }
    let hex_val = |b: u8| -> Option<u8> {
        match b {
            b'0'..=b'9' => Some(b - b'0'),
            b'a'..=b'f' => Some(b - b'a' + 10),
            b'A'..=b'F' => Some(b - b'A' + 10),
            _ => None,
        }
    };
    let mut out = [0u8; 32];
    for i in 0..32 {
        out[i] = (hex_val(bytes[2 * i])? << 4) | hex_val(bytes[2 * i + 1])?;
    }
    Some(out)
}

fn file_mtime_len_sha256(p: &Path) -> (u64, u64, [u8; 32]) {
    let (mtime, len) = file_mtime_len(p);
    let hash = match fs::read(p) {
        Ok(bytes) => {
            let digest = Sha256::digest(&bytes);
            let mut out = [0u8; 32];
            out.copy_from_slice(&digest);
            out
        }
        Err(_) => [0u8; 32],
    };
    (mtime, len, hash)
}

/// WAL- and config-aware metadata fingerprint used to invalidate the daemon's in-memory `base-snapshot` cache.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BaseSnapshotFingerprint {
    pub seq: i64,
    pub db_mtime: u64,
    pub db_len: u64,
    pub wal_mtime: u64,
    pub wal_len: u64,
    pub json_mtime: u64,
    pub json_len: u64,
    pub emb_mtime: u64,
    pub emb_len: u64,
    pub emb_wal_mtime: u64,
    pub emb_wal_len: u64,
    pub cfg_mtime: u64,
    pub cfg_len: u64,
    pub cfg_hash: [u8; 32],
}

pub fn base_snapshot_fingerprint(vault: &Path) -> BaseSnapshotFingerprint {
    let engine = resolve_engine_dir(vault);
    let (seq, _) = read_state_seq(vault);
    let idx = engine.join("indexes");
    let (db_mtime, db_len) = file_mtime_len(&idx.join("paperforge.db"));
    let (wal_mtime, wal_len) = file_mtime_len(&idx.join("paperforge.db-wal"));
    let (json_mtime, json_len) = file_mtime_len(&idx.join("formal-library.json"));
    let (emb_mtime, emb_len) = file_mtime_len(&idx.join("embed.db"));
    let (emb_wal_mtime, emb_wal_len) = file_mtime_len(&idx.join("embed.db-wal"));
    let (cfg_mtime, cfg_len, cfg_hash) = crate::config_ops::cached_config_revision(vault)
        .and_then(|(m, l, hex)| decode_hex_32(&hex).map(|h| (m, l, h)))
        .unwrap_or_else(|| file_mtime_len_sha256(&vault.join(crate::config_ops::CONFIG_FILE)));
    BaseSnapshotFingerprint {
        seq,
        db_mtime,
        db_len,
        wal_mtime,
        wal_len,
        json_mtime,
        json_len,
        emb_mtime,
        emb_len,
        emb_wal_mtime,
        emb_wal_len,
        cfg_mtime,
        cfg_len,
        cfg_hash,
    }
}

/// Native `< 2ms` implementation of `paperforge memory-card base-snapshot --json`.
///
/// Authority contract (SQLite SSOT):
/// - When `paperforge.db` contains `papers` / `workspace_registry` rows, SQLite is
///   authoritative for `ocr_status`, `deep_reading_status`, `title`, `first_author`,
///   `year`, `journal`, `domain`, `main_note_path`, annotation counts, and memory facets.
/// - `formal-library.json` is strictly a secondary supplement for display-only extras
///   not yet materialized into SQLite (`impact_factor`, `impact_factor_source`,
///   `collections`, `has_pdf`, `do_ocr`, `analyze`) or legacy fallback when SQLite is empty.
pub fn handle_base_snapshot(vault: &Path) -> (i32, String, String) {
    let (rc, out, err, _pending) = handle_base_snapshot_with_bg(vault, true);
    (rc, out, err)
}

fn collection_matches_scope_prefix(collection: &str, scope_entry: &str) -> bool {
    let col = collection.trim().replace('\\', "/");
    let col = col.trim_matches('/');
    let scope = scope_entry.trim().replace('\\', "/");
    let scope = scope.trim_matches('/');
    if col.is_empty() || scope.is_empty() {
        return false;
    }
    let c_low = col.to_ascii_lowercase();
    let s_low = scope.to_ascii_lowercase();
    c_low == s_low
        || c_low
            .strip_prefix(&s_low)
            .is_some_and(|rest| rest.starts_with('/'))
}

fn resolve_selected_collection_names_from_live(
    live_cols: Option<&[crate::org_ops::LiveZoteroCol]>,
    raw_selected: &[String],
) -> Vec<String> {
    if raw_selected.is_empty() {
        return Vec::new();
    }
    let cols = live_cols.unwrap_or(&[]);
    if cols.is_empty() {
        return raw_selected.to_vec();
    }
    let mut resolved: Vec<String> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut push_unique = |val: String| {
        let trimmed = val.trim();
        if trimmed.is_empty() {
            return;
        }
        let low = trimmed.to_ascii_lowercase();
        if seen.insert(low) {
            resolved.push(trimmed.to_string());
        }
    };
    for raw in raw_selected {
        let low = raw.trim().to_ascii_lowercase();
        if low.is_empty() {
            continue;
        }
        let mut matched_any = false;
        for c in cols {
            let key_match = c.key.trim().to_ascii_lowercase() == low;
            let path_match = c.path.trim().to_ascii_lowercase() == low;
            let name_match = c.name.trim().to_ascii_lowercase() == low;
            if key_match || path_match || name_match {
                matched_any = true;
                if !c.path.trim().is_empty() {
                    push_unique(c.path.clone());
                } else if !c.name.trim().is_empty() {
                    push_unique(c.name.clone());
                }
            }
        }
        if !matched_any {
            push_unique(raw.clone());
        }
    }
    resolved
}

fn load_formal_library_json_cached(index_path: &Path) -> std::sync::Arc<Value> {
    static CACHE: std::sync::OnceLock<
        std::sync::Mutex<HashMap<PathBuf, (u64, u64, std::sync::Arc<Value>)>>,
    > = std::sync::OnceLock::new();
    let cache = CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    let (mtime, len) = file_mtime_len(index_path);
    if len == 0 && mtime == 0 {
        if let Ok(mut g) = cache.lock() {
            g.remove(index_path);
        }
        return std::sync::Arc::new(Value::Null);
    }
    if let Ok(g) = cache.lock() {
        if let Some((cm, cl, val)) = g.get(index_path) {
            if *cm == mtime && *cl == len {
                return std::sync::Arc::clone(val);
            }
        }
    }
    let parsed = fs::read_to_string(index_path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .unwrap_or(Value::Null);
    let arc = std::sync::Arc::new(parsed);
    if let Ok(mut g) = cache.lock() {
        if g.len() >= 16 && !g.contains_key(index_path) {
            g.clear();
        }
        g.insert(index_path.to_path_buf(), (mtime, len, std::sync::Arc::clone(&arc)));
    }
    arc
}

pub fn handle_base_snapshot_with_bg(
    vault: &Path,
    allow_defer: bool,
) -> (i32, String, String, Vec<PathBuf>) {
    let engine = resolve_engine_dir(vault);
    let loaded_cfg = load_canonical_config(vault).ok();
    let cfg_doc = loaded_cfg
        .as_ref()
        .map(|c| c.doc.clone())
        .unwrap_or_default();
    let raw_selected_zotero_collections =
        crate::sync_ops::parse_selected_collections_from_doc(&cfg_doc);
    // Open Zotero SQLite at most ONCE per base-snapshot and reuse for both scope resolution and PF-INBOX reconciliation.
    let live_zotero_cols = crate::org_ops::live_zotero_cols_from_cfg(&cfg_doc);
    let selected_zotero_collections = resolve_selected_collection_names_from_live(
        live_zotero_cols.as_deref(),
        &raw_selected_zotero_collections,
    );
    let inbox_state =
        crate::org_ops::reconcile_inbox_state(vault, &cfg_doc, live_zotero_cols.as_deref());
    let inbox_collection = inbox_state.zotero_name.clone();
    let ocr_root = loaded_cfg
        .as_ref()
        .and_then(|c| {
            resolve_vault_paths(vault, &c.doc)
                .get("ocr")
                .and_then(|v| v.as_str())
                .map(PathBuf::from)
        })
        .unwrap_or_else(|| engine.join("ocr"));
    let (seq, updated_at) = read_state_seq(vault);
    let index_path = engine.join("indexes").join("formal-library.json");
    let json_root = load_formal_library_json_cached(&index_path);
    let json_items: &[Value] = match json_root.as_ref() {
        Value::Object(m) => m
            .get("items")
            .and_then(|v| v.as_array())
            .map(|v| v.as_slice())
            .unwrap_or(&[]),
        Value::Array(arr) => arr.as_slice(),
        _ => &[],
    };

    let mut json_by_key: HashMap<&str, &Map<String, Value>> =
        HashMap::with_capacity(json_items.len());
    let mut json_order: Vec<&str> = Vec::with_capacity(json_items.len());
    for item in json_items {
        let Some(obj) = item.as_object() else { continue };
        let key = obj
            .get("zotero_key")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        if key.is_empty() {
            continue;
        }
        if !json_by_key.contains_key(key) {
            json_order.push(key);
        }
        json_by_key.insert(key, obj);
    }

    let mut db_papers: HashMap<String, DbPaperRow> = HashMap::new();
    let mut db_order: Vec<String> = Vec::new();
    let mut sqlite_schema_present = false;
    let mut papers_has_rows = false;
    let mut ocr_cat_ok: HashMap<String, bool> = HashMap::new();
    let mut ann_counts: HashMap<String, (i64, i64)> = HashMap::new();
    let mut mem_counts: HashMap<String, (i64, String)> = HashMap::new();
    let mut body_counts: HashMap<String, i64> = HashMap::new();
    let mut obj_counts: HashMap<String, i64> = HashMap::new();
    let mut vec_meta_counts: HashMap<String, i64> = HashMap::new();
    let mut valid_body_units: HashMap<String, i64> = HashMap::new();
    let mut valid_obj_units: HashMap<String, i64> = HashMap::new();
    let mut manifest_ret_id: HashMap<String, String> = HashMap::new();
    let mut lineage_derived: HashMap<String, String> = HashMap::new();
    let mut org_projects_by_paper: HashMap<String, (Vec<String>, Vec<String>)> = HashMap::new();
    let mut substrate_compatible = true;

    // Prefer standalone `embed.db` (`EmbedDbSnapshot`) as SSOT before opening
    // `paperforge.db`, so we skip legacy `vec_*_meta` / `vec_*_rowids` JOINs
    // whenever `embed.db` is present and non-empty.
    let embed_snap = crate::embed_bridge::read_embed_db_coverage_arc_from_path(
        &engine.join("indexes").join("embed.db"),
    );
    let embed_has_vectors = embed_snap.has_vectors();

    let db_path = engine.join("indexes").join("paperforge.db");
    crate::db_pool::with_readonly_db(&db_path, |conn| {
        if crate::db_pool::table_exists(&db_path, conn, "papers") {
            sqlite_schema_present = true;
            let cols = crate::db_pool::table_columns(&db_path, conn, "papers");
            let has = |c: &str| cols.iter().any(|x| x == c);
            let sel = |c: &str| -> String {
                if has(c) {
                    format!("COALESCE(CAST({c} AS TEXT), '')")
                } else {
                    "''".to_string()
                }
            };
            let sel_int = |c: &str| -> String {
                if has(c) {
                    format!("{c}")
                } else {
                    "NULL".to_string()
                }
            };
            let sel_opt_text = |c: &str| -> String {
                if has(c) {
                    format!("CAST({c} AS TEXT)")
                } else {
                    "NULL".to_string()
                }
            };
            let sql = format!(
                "SELECT zotero_key, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {} FROM papers",
                sel("title"),
                sel("first_author"),
                sel("year"),
                sel("journal"),
                sel("domain"),
                sel("ocr_status"),
                sel("deep_reading_status"),
                sel("main_note_path"),
                sel("impact_factor"),
                sel("journal_partition"),
                sel_int("has_pdf"),
                sel_int("do_ocr"),
                sel_int("analyze"),
                sel_opt_text("collections_json"),
                sel("paper_root"),
                sel("pdf_path"),
                sel("citation_key"),
                sel("abstract"),
                sel("doi"),
                sel("pmid"),
            );
            if let Ok(mut st) = conn.prepare_cached(&sql) {
                if let Ok(rows) = st.query_map([], |r| {
                    let has_pdf = r.get::<_, Option<i64>>(11).ok().flatten().map(|v| v != 0);
                    let do_ocr = r.get::<_, Option<i64>>(12).ok().flatten().map(|v| v != 0);
                    let analyze = r.get::<_, Option<i64>>(13).ok().flatten().map(|v| v != 0);
                    let cols_raw = r.get::<_, Option<String>>(14).ok().flatten();
                    let collections = cols_raw.and_then(|s| {
                        let t = s.trim();
                        if t.is_empty() {
                            return None;
                        }
                        serde_json::from_str::<Value>(t)
                            .ok()
                            .and_then(|v| v.as_array().cloned())
                    });
                    Ok((
                        r.get::<_, String>(0)?,
                        DbPaperRow {
                            title: r.get::<_, String>(1).unwrap_or_default(),
                            first_author: r.get::<_, String>(2).unwrap_or_default(),
                            year: r.get::<_, String>(3).unwrap_or_default(),
                            journal: r.get::<_, String>(4).unwrap_or_default(),
                            domain: r.get::<_, String>(5).unwrap_or_default(),
                            ocr_status: r.get::<_, String>(6).unwrap_or_default(),
                            deep_reading_status: r.get::<_, String>(7).unwrap_or_default(),
                            main_note_path: r.get::<_, String>(8).unwrap_or_default(),
                            impact_factor: r.get::<_, String>(9).unwrap_or_default(),
                            journal_partition: r.get::<_, String>(10).unwrap_or_default(),
                            has_pdf,
                            do_ocr,
                            analyze,
                            collections,
                            paper_root: r.get::<_, String>(15).unwrap_or_default(),
                            pdf_path: r.get::<_, String>(16).unwrap_or_default(),
                            citation_key: r.get::<_, String>(17).unwrap_or_default(),
                            abstract_text: r.get::<_, String>(18).unwrap_or_default(),
                            doi: r.get::<_, String>(19).unwrap_or_default(),
                            pmid: r.get::<_, String>(20).unwrap_or_default(),
                        },
                    ))
                }) {
                    for (k, row) in rows.flatten() {
                        let tk = k.trim().to_string();
                        if tk.is_empty() {
                            continue;
                        }
                        if !db_papers.contains_key(&tk) {
                            db_order.push(tk.clone());
                        }
                        db_papers.insert(tk, row);
                    }
                }
            }
        }
        papers_has_rows = !db_papers.is_empty();
        if crate::db_pool::table_exists(&db_path, conn, "workspace_registry") {
            sqlite_schema_present = true;
            let cols = crate::db_pool::table_columns(&db_path, conn, "workspace_registry");
            let has_ws = cols.iter().any(|x| x == "workspace_relpath");
            let has_note = cols.iter().any(|x| x == "main_note_relpath");
            let has_dom = cols.iter().any(|x| x == "domain");
            let has_title = cols.iter().any(|x| x == "title");
            let sql = format!(
                "SELECT zotero_key, {}, {}, {}, {} FROM workspace_registry",
                if has_note { "COALESCE(main_note_relpath,'')" } else { "''" },
                if has_dom { "COALESCE(domain,'')" } else { "''" },
                if has_title { "COALESCE(title,'')" } else { "''" },
                if has_ws { "COALESCE(workspace_relpath,'')" } else { "''" },
            );
            if let Ok(mut st) = conn.prepare_cached(&sql) {
                if let Ok(rows) = st.query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1).unwrap_or_default(),
                        r.get::<_, String>(2).unwrap_or_default(),
                        r.get::<_, String>(3).unwrap_or_default(),
                        r.get::<_, String>(4).unwrap_or_default(),
                    ))
                }) {
                    for (k, note_rel, dom, title, ws_rel) in rows.flatten() {
                        let tk = k.trim().to_string();
                        if tk.is_empty() {
                            continue;
                        }
                        let entry = if papers_has_rows {
                            let Some(existing) = db_papers.get_mut(&tk) else {
                                continue;
                            };
                            existing
                        } else {
                            db_papers.entry(tk.clone()).or_insert_with(|| {
                                db_order.push(tk.clone());
                                DbPaperRow::default()
                            })
                        };
                        if entry.main_note_path.is_empty() && !note_rel.is_empty() {
                            entry.main_note_path = note_rel;
                        }
                        if entry.paper_root.is_empty() && !ws_rel.is_empty() {
                            entry.paper_root = ws_rel;
                        }
                        let is_generic_dom = |s: &str| {
                            let t = s.trim();
                            t.is_empty() || t.eq_ignore_ascii_case("literature")
                        };
                        if !dom.is_empty() && (entry.domain.is_empty() || (is_generic_dom(&entry.domain) && !is_generic_dom(&dom))) {
                            entry.domain = dom;
                        }
                        if entry.title.is_empty() && !title.is_empty() {
                            entry.title = title;
                        }
                    }
                }
            }
        }
        if crate::db_pool::table_exists(&db_path, conn, "ocr_catalog") {
            if let Ok(mut st) = conn.prepare_cached("SELECT zotero_key, COALESCE(tier0_truth_intact, 0) FROM ocr_catalog") {
                if let Ok(rows) = st.query_map([], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1).unwrap_or(0) != 0))
                }) {
                    for (k, ok) in rows.flatten() {
                        ocr_cat_ok.insert(k, ok);
                    }
                }
            }
        }
        if crate::db_pool::table_exists(&db_path, conn, "paper_annotations") {
            let has_author = crate::db_pool::table_columns(&db_path, conn, "paper_annotations")
                .iter()
                .any(|c| c == "author");
            let sql = if has_author {
                "SELECT paper_id, \
                 SUM(CASE WHEN COALESCE(author, 'user') = 'agent' THEN 0 ELSE 1 END), \
                 SUM(CASE WHEN COALESCE(author, 'user') = 'agent' THEN 1 ELSE 0 END) \
                 FROM paper_annotations GROUP BY paper_id"
            } else {
                "SELECT paper_id, COUNT(*), 0 FROM paper_annotations GROUP BY paper_id"
            };
            if let Ok(mut st) = conn.prepare_cached(sql) {
                if let Ok(rows) = st.query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, i64>(1).unwrap_or(0),
                        r.get::<_, i64>(2).unwrap_or(0),
                    ))
                }) {
                    for r in rows.flatten() {
                        ann_counts.insert(r.0, (r.1, r.2));
                    }
                }
            }
        }
        if crate::db_pool::table_exists(&db_path, conn, "paper_memory_cards") {
            if let Ok(mut st) = conn.prepare_cached(
                "SELECT zotero_key, COUNT(*), COALESCE(MAX(updated_at),'') FROM paper_memory_cards GROUP BY zotero_key",
            ) {
                if let Ok(rows) = st.query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, i64>(1).unwrap_or(0),
                        r.get::<_, String>(2).unwrap_or_default(),
                    ))
                }) {
                    for r in rows.flatten() {
                        mem_counts.insert(r.0, (r.1, r.2));
                    }
                }
            }
        }
        if crate::db_pool::table_exists(&db_path, conn, "body_units") {
            if let Ok(mut st) = conn.prepare_cached(
                "SELECT paper_id, COUNT(*) FROM body_units WHERE indexable = 1 GROUP BY paper_id",
            ) {
                if let Ok(rows) = st.query_map([], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1).unwrap_or(0)))
                }) {
                    for (pid, cnt) in rows.flatten() {
                        body_counts.insert(pid, cnt);
                    }
                }
            }
        }
        if crate::db_pool::table_exists(&db_path, conn, "object_units") {
            if let Ok(mut st) = conn.prepare_cached(
                "SELECT paper_id, COUNT(*) FROM object_units WHERE indexable = 1 GROUP BY paper_id",
            ) {
                if let Ok(rows) = st.query_map([], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1).unwrap_or(0)))
                }) {
                    for (pid, cnt) in rows.flatten() {
                        obj_counts.insert(pid, cnt);
                    }
                }
            }
        }
        if !embed_has_vectors {
            for vec_tbl in ["vec_body_meta", "vec_objects_meta"] {
                if crate::db_pool::table_exists(&db_path, conn, vec_tbl) {
                    let sql = format!(
                        "SELECT paper_id, COUNT(*) FROM {vec_tbl} WHERE unit_id <> '' GROUP BY paper_id"
                    );
                    if let Ok(mut st) = conn.prepare_cached(&sql) {
                        if let Ok(rows) = st.query_map([], |r| {
                            Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1).unwrap_or(0)))
                        }) {
                            for (pid, cnt) in rows.flatten() {
                                *vec_meta_counts.entry(pid).or_insert(0) += cnt;
                            }
                        }
                    }
                }
            }
            if crate::db_pool::table_exists(&db_path, conn, "vec_body_meta")
                && crate::db_pool::table_exists(&db_path, conn, "vec_body_rowids")
                && crate::db_pool::table_exists(&db_path, conn, "body_units")
            {
                let sql = "SELECT m.paper_id, COUNT(DISTINCT m.unit_id) \
                           FROM vec_body_meta m \
                           JOIN vec_body_rowids vr ON vr.rowid = m.rowid \
                           JOIN body_units b ON b.unit_id = m.unit_id AND b.paper_id = m.paper_id AND b.indexable = 1 \
                           WHERE m.unit_id <> '' GROUP BY m.paper_id";
                if let Ok(mut st) = conn.prepare_cached(sql) {
                    if let Ok(rows) = st.query_map([], |r| {
                        Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1).unwrap_or(0)))
                    }) {
                        for (pid, cnt) in rows.flatten() {
                            valid_body_units.insert(pid, cnt);
                        }
                    }
                }
            }
            if crate::db_pool::table_exists(&db_path, conn, "vec_objects_meta")
                && crate::db_pool::table_exists(&db_path, conn, "vec_objects_rowids")
                && crate::db_pool::table_exists(&db_path, conn, "object_units")
            {
                let sql = "SELECT m.paper_id, COUNT(DISTINCT m.unit_id) \
                           FROM vec_objects_meta m \
                           JOIN vec_objects_rowids vr ON vr.rowid = m.rowid \
                           JOIN object_units o ON o.unit_id = m.unit_id AND o.paper_id = m.paper_id AND o.indexable = 1 \
                           WHERE m.unit_id <> '' GROUP BY m.paper_id";
                if let Ok(mut st) = conn.prepare_cached(sql) {
                    if let Ok(rows) = st.query_map([], |r| {
                        Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1).unwrap_or(0)))
                    }) {
                        for (pid, cnt) in rows.flatten() {
                            valid_obj_units.insert(pid, cnt);
                        }
                    }
                }
            }
        }
        if crate::db_pool::table_exists(&db_path, conn, "meta") {
            if let Ok(mut st) = conn.prepare_cached("SELECT key, value FROM meta WHERE key LIKE 'manifest:%'") {
                if let Ok(rows) = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) {
                    for (k, raw_v) in rows.flatten() {
                        let pid = k.trim_start_matches("manifest:").to_string();
                        if let Ok(mv) = serde_json::from_str::<Value>(&raw_v) {
                            if let Some(ri) = mv.get("retrieval_identity").and_then(|v| v.as_str()) {
                                manifest_ret_id.insert(pid, ri.to_string());
                            }
                        }
                    }
                }
            }
        }
        if crate::db_pool::table_exists(&db_path, conn, "lineage") {
            if let Ok(mut st) = conn.prepare_cached("SELECT paper_id, COALESCE(derived_from,'') FROM lineage WHERE layer = 'vector'") {
                if let Ok(rows) = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) {
                    for (pid, df) in rows.flatten() {
                        lineage_derived.insert(pid, df);
                    }
                }
            }
        }
        let (sub_ok, _) = crate::board_ops::check_substrate_compatible(conn, &cfg_doc);
        substrate_compatible = sub_ok;
        org_projects_by_paper = crate::org_ops::read_all_org_project_paths(conn);
    });

    let mut embed_db_keys: std::collections::HashSet<String> = std::collections::HashSet::new();
    if embed_has_vectors {
        embed_db_keys = embed_snap.doc_ids.clone();
        for (pid, cnt) in &embed_snap.body_counts_by_doc {
            if *cnt > 0 {
                *valid_body_units.entry(pid.clone()).or_insert(0) += *cnt;
                *vec_meta_counts.entry(pid.clone()).or_insert(0) += *cnt;
            }
        }
        for (pid, cnt) in &embed_snap.object_counts_by_doc {
            if *cnt > 0 {
                *valid_obj_units.entry(pid.clone()).or_insert(0) += *cnt;
                *vec_meta_counts.entry(pid.clone()).or_insert(0) += *cnt;
            }
        }
    }

    // Authoritative whenever paperforge.db exists with a valid papers /
    // workspace_registry schema — including a legitimately emptied (0-row) table.
    let sqlite_authoritative = sqlite_schema_present;
    let mut keys: Vec<String> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    // Strict SSOT key membership: when SQLite has authoritative paper records,
    // NEVER union stale JSON-only keys (prevents resurrecting deleted papers).
    if sqlite_authoritative {
        for k in db_order {
            if seen.insert(k.clone()) {
                keys.push(k);
            }
        }
    } else {
        for k in json_order {
            let owned = k.to_string();
            if seen.insert(owned.clone()) {
                keys.push(owned);
            }
        }
    }

    let vault_canon = crate::db_pool::canonical_path_cached(vault);
    let mut stat_cache = crate::board_ops::StatCacheSession::open();
    let preloaded_stat_cache = stat_cache.preload_all();
    let mut pending_pdfs: Vec<PathBuf> = Vec::new();
    let mut verified_count: usize = 0;
    let mut cached_count: usize = 0;
    let mut pending_count: usize = 0;

    let probe_inputs: Vec<(&str, String, String)> = keys
        .iter()
        .map(|key| {
            let db_p = db_papers.get(key);
            let obj = json_by_key.get(key.as_str()).copied();
            let raw_pr = db_p
                .map(|p| p.paper_root.as_str())
                .filter(|s| !s.is_empty())
                .map(String::from)
                .unwrap_or_else(|| {
                    match obj.and_then(|m| m.get("paper_root")) {
                        Some(Value::String(s)) => s.clone(),
                        Some(Value::Number(n)) => n.to_string(),
                        _ => String::new(),
                    }
                });
            let raw_pp = db_p
                .map(|p| p.pdf_path.as_str())
                .filter(|s| !s.is_empty())
                .map(String::from)
                .unwrap_or_else(|| {
                    match obj.and_then(|m| m.get("pdf_path")) {
                        Some(Value::String(s)) => s.clone(),
                        Some(Value::Number(n)) => n.to_string(),
                        _ => String::new(),
                    }
                });
            (key.as_str(), raw_pr, raw_pp)
        })
        .collect();

    let probe_one = |item: &(&str, String, String)| -> (Option<crate::board_ops::OcrAssetSummaryProbe>, bool) {
        let (key, raw_pr, raw_pp) = item;
        let paper_ocr_dir = ocr_root.join(key);
        let resolved_pdf = if !raw_pp.trim().is_empty() {
            crate::board_ops::resolve_pdf_path_with_meta(&vault_canon, raw_pp, None, key)
        } else {
            None
        }
        .or_else(|| {
            if raw_pr.trim().is_empty() {
                None
            } else {
                let ws_dir = crate::board_ops::resolve_ws_dir(&vault_canon, raw_pr);
                crate::board_ops::resolve_pdf_path_with_meta(
                    &vault_canon,
                    "",
                    ws_dir.as_deref(),
                    key,
                )
            }
        });
        // A locator was recorded but the file cannot be found on disk.
        let pdf_exists = resolved_pdf.is_some() || raw_pp.trim().is_empty();
        if !paper_ocr_dir.is_dir() {
            return (None, pdf_exists);
        }
        (
            Some(crate::board_ops::probe_ocr_asset_summary_readonly(
                &paper_ocr_dir,
                resolved_pdf.as_ref().map(|(p, m)| (p.as_path(), m)),
                &preloaded_stat_cache,
            )),
            pdf_exists,
        )
    };

    let probes: Vec<(Option<crate::board_ops::OcrAssetSummaryProbe>, bool)> = if probe_inputs.len() >= 32 {
        let num_threads = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .clamp(1, 8)
            .min(probe_inputs.len());
        let chunk_size = probe_inputs.len().div_ceil(num_threads);
        std::thread::scope(|s| {
            let handles: Vec<_> = probe_inputs
                .chunks(chunk_size)
                .map(|chunk| s.spawn(|| chunk.iter().map(&probe_one).collect::<Vec<_>>()))
                .collect();
            let mut out = Vec::with_capacity(probe_inputs.len());
            for h in handles {
                if let Ok(part) = h.join() {
                    out.extend(part);
                }
            }
            out
        })
    } else {
        probe_inputs.iter().map(probe_one).collect()
    };

    let mut verify_budget = crate::board_ops::PdfVerifyBudget::new(allow_defer);
    let mut out_rows = Map::with_capacity(keys.len());
    for (key, (probe_opt, pdf_exists)) in keys.into_iter().zip(probes.into_iter()) {
        let db_p = db_papers.get(&key);
        let obj = json_by_key.get(key.as_str()).copied();

        let json_str = |field: &str| -> String {
            match obj.and_then(|m| m.get(field)) {
                Some(Value::String(s)) => s.clone(),
                Some(Value::Number(n)) => n.to_string(),
                _ => String::new(),
            }
        };
        let pick_db_first = |db_val: Option<&str>, json_field: &str, fallback: &str| -> String {
            if let Some(s) = db_val.filter(|v| !v.is_empty()) {
                return s.to_string();
            }
            let jv = json_str(json_field);
            if !jv.is_empty() {
                return jv;
            }
            fallback.to_string()
        };

        // SQLite is authoritative for ocr_status & deep_reading_status when present.
        let ocr_status = db_p
            .map(|p| p.ocr_status.as_str())
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| {
                if ocr_cat_ok.get(&key).copied() == Some(true) {
                    Some("done".to_string())
                } else {
                    None
                }
            })
            .or_else(|| {
                let j = json_str("ocr_status");
                if j.is_empty() { None } else { Some(j) }
            })
            .unwrap_or_else(|| "pending".to_string());

        let dr_status = pick_db_first(
            db_p.map(|p| p.deep_reading_status.as_str()),
            "deep_reading_status",
            "pending",
        );

        let ocr_health = obj
            .and_then(|m| m.get("health"))
            .and_then(|h| h.as_object())
            .and_then(|h| h.get("ocr_health"))
            .and_then(|v| v.as_str())
            .unwrap_or("");

        let (mut u_cnt, mut a_cnt) = ann_counts.get(&key).copied().unwrap_or((0, 0));
        let (mut m_cnt, mut m_upd) = mem_counts
            .get(&key)
            .cloned()
            .unwrap_or_else(|| (0, String::new()));

        // Workspace sidecar fallback only when not yet materialized in SQLite
        if !db_papers.contains_key(&key) {
            if let Some(pr) = obj.and_then(|m| m.get("paper_root")).and_then(|v| v.as_str()) {
                let ws_dir = vault.join(pr.trim_end_matches(['/', '\\']));
                let mc_file = ws_dir.join("ai").join("memory-card.json");
                if let Ok(raw_mc) = fs::read_to_string(mc_file) {
                    if let Ok(Value::Object(doc)) = serde_json::from_str::<Value>(&raw_mc) {
                        match doc.get("facets") {
                            Some(Value::Object(facets)) => {
                                let mut cnt: i64 = 0;
                                let mut max_upd = String::new();
                                for f in facets.values() {
                                    let has_content = f
                                        .get("content")
                                        .and_then(|c| c.as_str())
                                        .map(|s| !s.trim().is_empty())
                                        .unwrap_or(false);
                                    if !has_content {
                                        continue;
                                    }
                                    cnt += 1;
                                    if let Some(u) = f.get("updated_at").and_then(|u| u.as_str()) {
                                        if u > max_upd.as_str() {
                                            max_upd = u.to_string();
                                        }
                                    }
                                }
                                m_cnt = cnt;
                                m_upd = max_upd;
                            }
                            Some(Value::Array(facets)) => {
                                let mut cnt: i64 = 0;
                                let mut max_upd = String::new();
                                for f in facets {
                                    let has_facet = f
                                        .get("facet")
                                        .and_then(|v| v.as_str())
                                        .map(|s| !s.trim().is_empty())
                                        .unwrap_or(false);
                                    let has_content = f
                                        .get("content")
                                        .and_then(|c| c.as_str())
                                        .map(|s| !s.trim().is_empty())
                                        .unwrap_or(false);
                                    if !has_facet || !has_content {
                                        continue;
                                    }
                                    cnt += 1;
                                    if let Some(u) = f.get("updated_at").and_then(|u| u.as_str()) {
                                        if u > max_upd.as_str() {
                                            max_upd = u.to_string();
                                        }
                                    }
                                }
                                m_cnt = cnt;
                                m_upd = max_upd;
                            }
                            _ => {}
                        }
                    }
                }
                let ann_file = ws_dir.join("annotations.jsonl");
                if let Ok(raw_ann) = fs::read_to_string(ann_file) {
                    let mut active: HashMap<String, String> = HashMap::new();
                    for line in raw_ann.lines() {
                        let Ok(ev) = serde_json::from_str::<Value>(line) else { continue };
                        let aid = ev
                            .get("ann_id")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        if aid.is_empty() {
                            continue;
                        }
                        if ev.get("op").and_then(|v| v.as_str()) == Some("delete")
                            || ev.get("deleted").and_then(|v| v.as_bool()) == Some(true)
                        {
                            active.remove(&aid);
                        } else {
                            let auth = ev
                                .get("author")
                                .and_then(|v| v.as_str())
                                .unwrap_or("user")
                                .to_string();
                            active.insert(aid, auth);
                        }
                    }
                    u_cnt = active.values().filter(|a| a.as_str() != "agent").count() as i64;
                    a_cnt = active.values().filter(|a| a.as_str() == "agent").count() as i64;
                }
            }
        }

        let fl_main_note = obj
            .and_then(|m| m.get("main_note_path").or_else(|| m.get("note_path")))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let db_main_note = db_p.map(|p| p.main_note_path.as_str()).unwrap_or("");
        let file_is_nonempty = |rel: &str| -> bool {
            !rel.is_empty()
                && vault
                    .join(rel.replace('\\', "/"))
                    .metadata()
                    .map(|m| m.is_file() && m.len() > 0)
                    .unwrap_or(false)
        };
        let ws_row_stale = !papers_has_rows
            && !db_main_note.is_empty()
            && !fl_main_note.is_empty()
            && !file_is_nonempty(db_main_note)
            && file_is_nonempty(&fl_main_note);
        let main_note = if ws_row_stale || db_main_note.is_empty() {
            fl_main_note
        } else {
            db_main_note.to_string()
        };
        let resolved_title = if ws_row_stale {
            let jt = json_str("title");
            if !jt.is_empty() {
                jt
            } else {
                pick_db_first(db_p.map(|p| p.title.as_str()), "title", &key)
            }
        } else {
            pick_db_first(db_p.map(|p| p.title.as_str()), "title", &key)
        };
        let is_generic_domain = |s: &str| {
            let t = s.trim();
            t.is_empty() || t.eq_ignore_ascii_case("literature")
        };
        let resolved_domain = if ws_row_stale {
            let jd = json_str("domain");
            if !jd.is_empty() {
                jd
            } else {
                pick_db_first(db_p.map(|p| p.domain.as_str()), "domain", "")
            }
        } else {
            let db_dom = pick_db_first(db_p.map(|p| p.domain.as_str()), "domain", "");
            let jd = json_str("domain");
            if is_generic_domain(&db_dom) && !is_generic_domain(&jd) {
                jd
            } else {
                db_dom
            }
        };
        let ocr_cat_broken = ocr_cat_ok.get(&key) == Some(&false);
        let needs_diag = matches!(ocr_status.as_str(), "failed" | "done_incomplete" | "unknown")
            || (ocr_status == "done"
                && ((!ocr_health.is_empty() && ocr_health != "healthy") || ocr_cat_broken));

        let collections: Vec<Value> = db_p
            .and_then(|p| p.collections.clone())
            .or_else(|| {
                obj.and_then(|m| m.get("collections"))
                    .and_then(|v| v.as_array())
                    .cloned()
            })
            .unwrap_or_default();

        let has_pdf = db_p
            .and_then(|p| p.has_pdf)
            .or_else(|| obj.and_then(|m| m.get("has_pdf")).and_then(|v| v.as_bool()))
            .unwrap_or(false);
        let do_ocr = db_p
            .and_then(|p| p.do_ocr)
            .or_else(|| obj.and_then(|m| m.get("do_ocr")).and_then(|v| v.as_bool()))
            .unwrap_or(false);
        let analyze = db_p
            .and_then(|p| p.analyze)
            .or_else(|| obj.and_then(|m| m.get("analyze")).and_then(|v| v.as_bool()))
            .unwrap_or(false);
        let mut body_cnt = body_counts.get(&key).copied().unwrap_or(0);
        let mut obj_cnt = obj_counts.get(&key).copied().unwrap_or(0);
        let vec_meta_cnt = vec_meta_counts.get(&key).copied().unwrap_or(0);
        let lin_df = lineage_derived.get(&key).map(|s| s.as_str()).unwrap_or("");
        let man_ri = manifest_ret_id.get(&key).map(|s| s.as_str()).unwrap_or("");
        let lin_stale = !lin_df.is_empty()
            && lin_df != "legacy-fulltext-v1"
            && !man_ri.is_empty()
            && lin_df != man_ri;
        let lineage_state = if lin_stale {
            "stale"
        } else if lin_df == "legacy-fulltext-v1"
            || (!lin_df.is_empty() && !man_ri.is_empty() && lin_df == man_ri)
        {
            "current"
        } else {
            "unverified"
        };
        let paper_sub_ok = substrate_compatible || embed_db_keys.contains(&key);
        let val_b = if paper_sub_ok && !lin_stale {
            valid_body_units.get(&key).copied().unwrap_or(0)
        } else {
            0
        };
        let val_o = if paper_sub_ok && !lin_stale {
            valid_obj_units.get(&key).copied().unwrap_or(0)
        } else {
            0
        };
        let mut vec_cnt = val_b + val_o;
        let used_embed = embed_db_keys.contains(&key);
        // Caption-only papers (no body units, but object units) are body-ready by vacuity.
        let mut body_sem_ready = paper_sub_ok
            && !lin_stale
            && ((body_cnt > 0 && val_b >= body_cnt)
                || (body_cnt == 0 && obj_cnt > 0)
                || (used_embed && val_b > 0 && body_cnt == 0));
        let mut obj_sem_ready = paper_sub_ok && !lin_stale && (obj_cnt == 0 || val_o >= obj_cnt);
        let mut sem_ready =
            (body_sem_ready && obj_sem_ready) || (used_embed && vec_cnt > 0 && val_b >= body_cnt);

        let mut has_blocks =
            body_cnt > 0 || ocr_status == "done" || ocr_cat_ok.get(&key).copied() == Some(true);
        let mut ocr_asset_state = "unverified";
        let mut pdf_verification_mode = "not_applicable";
        let mut eff_ocr_status = ocr_status.clone();
        let mut invalidated_by_assets = false;
        if let Some(probe) = probe_opt {
            let (v, deferred) = crate::board_ops::finalize_ocr_asset_summary_probe(
                probe,
                &ocr_status,
                &mut stat_cache,
                &mut verify_budget,
            );
            ocr_asset_state = v.state;
            pdf_verification_mode = v.pdf_verification_mode;
            match pdf_verification_mode {
                "verified_content" => verified_count += 1,
                "cached_stat" => cached_count += 1,
                "pending_background" => pending_count += 1,
                _ => {}
            }
            if let Some(pp) = deferred {
                pending_pdfs.push(pp);
            }
            has_blocks = v.usable;
            if !v.usable {
                invalidated_by_assets = true;
                body_cnt = 0;
                obj_cnt = 0;
                vec_cnt = 0;
                body_sem_ready = false;
                obj_sem_ready = false;
                sem_ready = false;
                let missing_ocr_is_incomplete = v.state == "missing"
                    && crate::board_ops::is_ocr_claimed_complete(&ocr_status);
                if matches!(v.state, "pdf_replaced" | "corrupt" | "stale")
                    || missing_ocr_is_incomplete
                {
                    eff_ocr_status = "done_incomplete".to_string();
                } else if v.state == "not_applicable" && !has_pdf {
                    eff_ocr_status = "nopdf".to_string();
                }
            }
        }
        // PDF flag set but the file is absent and no usable OCR: report no_pdf (parity with Python).
        let pdf_file_missing = has_pdf && !pdf_exists && !has_blocks;
        let effective_vec_for_status = if sem_ready { vec_cnt } else { 0 };
        let sem_verified = sem_ready && lineage_state == "current";
        let sem_compat_mode = if invalidated_by_assets || !paper_sub_ok || lin_stale {
            if vec_meta_cnt > 0 || !paper_sub_ok || lin_stale {
                "stale"
            } else {
                "missing"
            }
        } else if sem_verified {
            "verified"
        } else if sem_ready && lineage_state == "unverified" {
            "legacy_unverified"
        } else {
            "missing"
        };
        let index_status = crate::board_ops::derive_index_status(
            has_pdf && !pdf_file_missing,
            &eff_ocr_status,
            body_cnt,
            effective_vec_for_status,
            has_blocks,
        );

        let (org_projects, org_folder_ids) = org_projects_by_paper
            .get(&key)
            .cloned()
            .unwrap_or_default();
        let ocr_asset_broken = !has_blocks
            && (matches!(ocr_asset_state, "pdf_replaced" | "corrupt" | "stale")
                || (ocr_asset_state == "missing"
                    && crate::board_ops::is_ocr_claimed_complete(&ocr_status)));

        let collection_strings: Vec<String> = collections
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .collect();
        let out_of_scope_collections: Vec<String> = if selected_zotero_collections.is_empty() {
            Vec::new()
        } else {
            collection_strings
                .iter()
                .filter(|c| {
                    !crate::org_ops::matches_managed_inbox(c, None, &inbox_state)
                        && !selected_zotero_collections
                            .iter()
                            .any(|sc| collection_matches_scope_prefix(c, sc))
                })
                .cloned()
                .collect()
        };
        let json_out_of_scope = obj
            .and_then(|m| m.get("zotero_out_of_scope"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let zotero_out_of_scope = json_out_of_scope
            || (!selected_zotero_collections.is_empty()
                && !collection_strings.is_empty()
                && out_of_scope_collections.len() == collection_strings.len());

        let mut row_val = json!({
            "zotero_key": key,
            "citation_key": pick_db_first(db_p.map(|p| p.citation_key.as_str()), "citation_key", ""),
            "title": resolved_title,
            "first_author": pick_db_first(db_p.map(|p| p.first_author.as_str()), "first_author", ""),
            "year": pick_db_first(db_p.map(|p| p.year.as_str()), "year", ""),
            "journal": pick_db_first(db_p.map(|p| p.journal.as_str()), "journal", ""),
            "impact_factor": pick_db_first(db_p.map(|p| p.impact_factor.as_str()), "impact_factor", ""),
            "impact_factor_source": json_str("impact_factor_source"),
            "journal_partition": pick_db_first(db_p.map(|p| p.journal_partition.as_str()), "journal_partition", ""),
            "domain": resolved_domain,
            "collections": collections,
            "has_pdf": has_pdf,
            "pdf_file_missing": pdf_file_missing,
            "do_ocr": do_ocr,
            "analyze": analyze,
            "ocr_status": ocr_status,
            "deep_reading_status": dr_status,
            "index_status": index_status,
            "ocr_asset_state": ocr_asset_state,
            "pdf_verification_mode": pdf_verification_mode,
            "body_units_count": body_cnt,
            "expected_unit_count": body_cnt,
            "expected_object_count": obj_cnt,
            "vector_metadata_count": vec_meta_cnt,
            "valid_body_units": if has_blocks { val_b } else { 0 },
            "valid_object_units": if has_blocks { val_o } else { 0 },
            "valid_vector_count": effective_vec_for_status,
            "body_semantic_ready": body_sem_ready,
            "object_semantic_ready": obj_sem_ready,
            "semantic_ready": sem_ready,
            "semantic_verified": sem_verified,
            "semantic_compatibility_mode": sem_compat_mode,
            "lineage_state": lineage_state,
            "main_note_path": main_note,
            "pdf_path": pick_db_first(db_p.map(|p| p.pdf_path.as_str()), "pdf_path", ""),
            "user_ann_count": u_cnt,
            "agent_ann_count": a_cnt,
            "memory_facet_count": m_cnt,
            "memory_updated_at": m_upd,
            "needs_diagnostic": needs_diag || ocr_asset_broken,
        });
        if let Some(m) = row_val.as_object_mut() {
            m.insert("zotero_out_of_scope".into(), json!(zotero_out_of_scope));
            m.insert(
                "out_of_scope_collections".into(),
                json!(out_of_scope_collections),
            );
            m.insert("inbox_collection".into(), json!(inbox_collection));
            m.insert(
                "doi".into(),
                json!(pick_db_first(db_p.map(|p| p.doi.as_str()), "doi", "")),
            );
            m.insert(
                "pmid".into(),
                json!(pick_db_first(db_p.map(|p| p.pmid.as_str()), "pmid", "")),
            );
            m.insert(
                "abstract".into(),
                json!(pick_db_first(
                    db_p.map(|p| p.abstract_text.as_str()),
                    "abstract",
                    ""
                )),
            );
            m.insert("projects".into(), json!(org_projects));
            m.insert("org_folder_ids".into(), json!(org_folder_ids));
        }
        out_rows.insert(key.clone(), row_val);
    }

    stat_cache.flush_writes();
    let verify_status = if pending_count > 0 {
        "pending_background"
    } else {
        "complete"
    };
    let out = pf_ok(
        "memory-card",
        json!({
            "seq": seq,
            "updated_at": updated_at,
            "state_authority": if sqlite_authoritative { "sqlite" } else { "legacy_json_fallback" },
            "inbox_collection": inbox_collection,
            "inbox_collection_key": inbox_state.zotero_key,
            "inbox_base_path": inbox_state.base_rel_path,
            "inbox_state": inbox_state,
            "selected_zotero_collections": selected_zotero_collections,
            "pdf_verification": {
                "status": verify_status,
                "verified_count": verified_count,
                "cached_count": cached_count,
                "pending_count": pending_count,
            },
            "rows": out_rows,
        }),
    );
    (0, format!("{out}\n"), String::new(), pending_pdfs)
}

fn is_cjk_char(ch: char) -> bool {
    matches!(
        ch,
        '\u{3400}'..='\u{4dbf}'
            | '\u{4e00}'..='\u{9fff}'
            | '\u{3040}'..='\u{30ff}'
            | '\u{ac00}'..='\u{d7af}'
    )
}

fn has_cjk(text: &str) -> bool {
    text.chars().any(is_cjk_char)
}

/// Extract biomedical + CJK tokens preserving hyphenated/dotted/slashed terms
/// (`PD-1`, `COVID-19`, `IL-6`, `SARS-CoV-2`, `T2-weighted`) intact, matching
/// Python `paperforge/memory/fts.py::extract_biomedical_tokens`.
fn tokenize_for_fts(q: &str) -> Vec<String> {
    let chars: Vec<char> = q.chars().collect();
    let mut tokens = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut i = 0usize;
    while i < chars.len() {
        let ch = chars[i];
        if is_cjk_char(ch) {
            let start = i;
            i += 1;
            while i < chars.len() && is_cjk_char(chars[i]) {
                i += 1;
            }
            let tok: String = chars[start..i].iter().collect();
            if seen.insert(tok.clone()) {
                tokens.push(tok);
            }
        } else if ch.is_ascii_alphanumeric() {
            let start = i;
            i += 1;
            while i < chars.len() {
                if chars[i].is_ascii_alphanumeric() {
                    i += 1;
                } else if matches!(chars[i], '-' | '.' | '/' | '+')
                    && i + 1 < chars.len()
                    && chars[i + 1].is_ascii_alphanumeric()
                {
                    i += 2;
                } else {
                    break;
                }
            }
            let tok: String = chars[start..i].iter().collect();
            let key = tok.to_ascii_lowercase();
            if seen.insert(key) {
                tokens.push(tok);
            }
        } else {
            i += 1;
        }
    }
    tokens
}

fn quote_fts_token(tok: &str) -> String {
    format!("\"{}\"", tok.replace('"', "\"\""))
}

fn parse_standalone_year_token(tok: &str) -> Option<i64> {
    if tok.len() == 4 && tok.bytes().all(|b| b.is_ascii_digit()) {
        let y = tok.parse::<i64>().ok()?;
        if (1900..=2099).contains(&y) {
            return Some(y);
        }
    }
    None
}

fn escape_like_term(term: &str) -> String {
    term.replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

fn cjk_ngrams(term: &str, n: usize) -> Vec<String> {
    let chars: Vec<char> = term.trim().chars().collect();
    if chars.is_empty() {
        return Vec::new();
    }
    if chars.len() <= n {
        return vec![chars.into_iter().collect()];
    }
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for w in chars.windows(n) {
        let g: String = w.iter().collect();
        if seen.insert(g.clone()) {
            out.push(g);
        }
    }
    out
}

const SEARCHABLE_PAPER_LIKE_FIELDS: &[&str] = &[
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
    "CAST(p.year AS TEXT)",
];

#[derive(Default)]
struct SearchFlags {
    query: String,
    limit: i64,
    domain: Option<String>,
    org_folder: Option<String>,
    year_from: Option<i64>,
    year_to: Option<i64>,
    ocr: Option<String>,
    deep: Option<String>,
    lifecycle: Option<String>,
    next_step: Option<String>,
    evidence: bool,
    json_out: bool,
}

fn parse_search_argv(argv: &[String]) -> Option<SearchFlags> {
    if argv.first().map(|s| s.as_str()) != Some("search") {
        return None;
    }
    let mut flags = SearchFlags {
        limit: 20,
        ..Default::default()
    };
    let mut i = 1;
    let mut query_set = false;
    let mut after_double_dash = false;
    while i < argv.len() {
        let arg = argv[i].as_str();
        if after_double_dash {
            if !query_set {
                flags.query = arg.to_string();
                query_set = true;
            }
            i += 1;
            continue;
        }
        match arg {
            "--" => after_double_dash = true,
            "--json" => flags.json_out = true,
            "--evidence" => flags.evidence = true,
            "--limit" => {
                i += 1;
                flags.limit = argv.get(i)?.parse().ok()?;
            }
            "--domain" => {
                i += 1;
                flags.domain = Some(argv.get(i)?.clone());
            }
            "--org-folder" => {
                i += 1;
                flags.org_folder = Some(argv.get(i)?.clone());
            }
            "--year-from" => {
                i += 1;
                flags.year_from = Some(argv.get(i)?.parse().ok()?);
            }
            "--year-to" => {
                i += 1;
                flags.year_to = Some(argv.get(i)?.parse().ok()?);
            }
            "--ocr" => {
                i += 1;
                flags.ocr = Some(argv.get(i)?.clone());
            }
            "--deep" => {
                i += 1;
                flags.deep = Some(argv.get(i)?.clone());
            }
            "--lifecycle" => {
                i += 1;
                flags.lifecycle = Some(argv.get(i)?.clone());
            }
            "--next-step" => {
                i += 1;
                flags.next_step = Some(argv.get(i)?.clone());
            }
            s if s.starts_with("--limit=") => {
                flags.limit = s.strip_prefix("--limit=")?.parse().ok()?;
            }
            s if s.starts_with("--domain=") => {
                flags.domain = Some(s.strip_prefix("--domain=")?.to_string());
            }
            s if s.starts_with("--org-folder=") => {
                flags.org_folder = Some(s.strip_prefix("--org-folder=")?.to_string());
            }
            s if s.starts_with("--year-from=") => {
                flags.year_from = Some(s.strip_prefix("--year-from=")?.parse().ok()?);
            }
            s if s.starts_with("--year-to=") => {
                flags.year_to = Some(s.strip_prefix("--year-to=")?.parse().ok()?);
            }
            s if s.starts_with("--ocr=") => {
                flags.ocr = Some(s.strip_prefix("--ocr=")?.to_string());
            }
            s if s.starts_with("--deep=") => {
                flags.deep = Some(s.strip_prefix("--deep=")?.to_string());
            }
            s if s.starts_with("--lifecycle=") => {
                flags.lifecycle = Some(s.strip_prefix("--lifecycle=")?.to_string());
            }
            s if s.starts_with("--next-step=") => {
                flags.next_step = Some(s.strip_prefix("--next-step=")?.to_string());
            }
            s if s.starts_with('-') => return None,
            positional => {
                if !query_set {
                    flags.query = positional.to_string();
                    query_set = true;
                }
            }
        }
        i += 1;
    }
    if !flags.json_out || !query_set {
        return None;
    }
    Some(flags)
}

#[derive(Clone, PartialEq, Eq, Hash)]
struct SearchCacheKey {
    epoch: u64,
    vault: PathBuf,
    query_key: String,
    db_mtime: u64,
    db_len: u64,
    wal_mtime: u64,
    wal_len: u64,
    state_seq: i64,
}

const SEARCH_CACHE_CAP: usize = 256;

fn search_cache() -> &'static std::sync::Mutex<crate::db_pool::BoundedLru<SearchCacheKey, (i32, String, String)>> {
    static CACHE: std::sync::OnceLock<
        std::sync::Mutex<crate::db_pool::BoundedLru<SearchCacheKey, (i32, String, String)>>,
    > = std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(crate::db_pool::BoundedLru::new(SEARCH_CACHE_CAP)))
}

fn build_search_query_key(flags: &SearchFlags, python_available: bool) -> String {
    format!(
        "q={}\0lim={}\0ev={}\0dom={:?}\0org={:?}\0yf={:?}\0yt={:?}\0ocr={:?}\0deep={:?}\0lc={:?}\0ns={:?}\0py={}",
        flags.query,
        flags.limit,
        flags.evidence,
        flags.domain,
        flags.org_folder,
        flags.year_from,
        flags.year_to,
        flags.ocr,
        flags.deep,
        flags.lifecycle,
        flags.next_step,
        python_available
    )
}

/// Native `< 2ms` SQLite FTS5 BM25 implementation of `paperforge search <query> --json`.
/// Note: when results are empty (`count == 0`) AND Python is available, returns `None` so
/// Python's `query_diagnostic` router can populate fallback recommendations; when Python is
/// absent (zero-Python mode), returns valid empty `matches` directly!
pub fn try_handle_search_cli(
    vault: &Path,
    argv: &[String],
    python_available: bool,
) -> Option<(i32, String, String)> {
    let flags = parse_search_argv(argv)?;
    let engine = resolve_engine_dir(vault);
    let db_path = engine.join("indexes").join("paperforge.db");
    if !db_path.is_file() {
        let out = pf_err(
            "search",
            "PATH_NOT_FOUND",
            "Memory database not found. Run paperforge memory build.",
            json!({}),
            &[],
        );
        return Some((1, format!("{out}\n"), String::new()));
    }
    let vault_canon = crate::db_pool::canonical_path_cached(vault);
    let (db_mtime, db_len, wal_mtime, wal_len) = crate::db_pool::db_and_wal_fingerprint(&db_path);
    let (state_seq, _) = read_state_seq(vault);
    let cache_key = SearchCacheKey {
        epoch: crate::db_pool::cache_epoch(),
        vault: vault_canon,
        query_key: build_search_query_key(&flags, python_available),
        db_mtime,
        db_len,
        wal_mtime,
        wal_len,
        state_seq,
    };
    {
        let mut guard = match search_cache().lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        if let Some(hit) = guard.get(&cache_key) {
            return Some(hit.clone());
        }
    }

    let res = crate::db_pool::with_readonly_db(&db_path, |conn| {
        run_search_query_on_conn(conn, &flags, python_available)
    })?;
    if let Some(ref ok_resp) = res {
        let mut guard = match search_cache().lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard.put(cache_key, ok_resp.clone());
    }
    res
}

fn run_search_query_on_conn(
    conn: &Connection,
    flags: &SearchFlags,
    python_available: bool,
) -> Option<(i32, String, String)> {

    let mut conds: Vec<String> = Vec::new();
    let mut filter_vals: Vec<rusqlite::types::Value> = Vec::new();
    if let Some(ref d) = flags.domain {
        if !d.is_empty() {
            conds.push("LOWER(COALESCE(p.domain, '')) = LOWER(?)".into());
            filter_vals.push(d.clone().into());
        }
    }
    if let Some(ref of) = flags.org_folder {
        let trimmed = of.trim();
        if !trimmed.is_empty() {
            let matching_ids = crate::org_ops::resolve_matching_folder_ids(&conn, trimmed);
            if matching_ids.is_empty() {
                let out = pf_ok(
                    "search",
                    json!({
                        "query": flags.query,
                        "org_folder": trimmed,
                        "matches": [],
                        "count": 0,
                    }),
                );
                return Some((0, format!("{out}\n"), String::new()));
            }
            let placeholders = vec!["?"; matching_ids.len()].join(",");
            conds.push(format!(
                "EXISTS (SELECT 1 FROM org_memberships om JOIN org_folders ofld ON ofld.id = om.folder_id \
                 WHERE om.paper_key = p.zotero_key AND om.folder_id IN ({placeholders}))"
            ));
            for fid in matching_ids {
                filter_vals.push(fid.into());
            }
        }
    }
    if let Some(yf) = flags.year_from {
        if yf > 0 {
            conds.push("p.year != '' AND CAST(p.year AS INTEGER) >= ?".into());
            filter_vals.push(yf.into());
        }
    }
    if let Some(yt) = flags.year_to {
        if yt > 0 {
            conds.push(
                "p.year != '' AND TRIM(COALESCE(p.year, '')) != '' AND CAST(p.year AS INTEGER) > 0 AND CAST(p.year AS INTEGER) <= ?".into(),
            );
            filter_vals.push(yt.into());
        }
    }
    if let Some(ref o) = flags.ocr {
        if !o.is_empty() {
            conds.push("p.ocr_status = ?".into());
            filter_vals.push(o.clone().into());
        }
    }
    if let Some(ref dp) = flags.deep {
        if !dp.is_empty() {
            conds.push("p.deep_reading_status = ?".into());
            filter_vals.push(dp.clone().into());
        }
    }
    if let Some(ref lc) = flags.lifecycle {
        if !lc.is_empty() {
            conds.push("p.lifecycle = ?".into());
            filter_vals.push(lc.clone().into());
        }
    }
    if let Some(ref ns) = flags.next_step {
        if !ns.is_empty() {
            conds.push("p.next_step = ?".into());
            filter_vals.push(ns.clone().into());
        }
    }
    let filter_clause = if conds.is_empty() {
        String::new()
    } else {
        format!(" AND {}", conds.join(" AND "))
    };

    let run_fts = |match_expr: &str,
                   extra_sql: &str,
                   extra_params: &[rusqlite::types::Value]|
     -> Result<Vec<Value>, rusqlite::Error> {
        let sql = format!(
            "SELECT COALESCE(p.zotero_key,''), COALESCE(p.title,''), COALESCE(p.first_author,''), \
             COALESCE(CAST(p.year AS TEXT),''), COALESCE(p.journal,''), COALESCE(p.domain,''), \
             COALESCE(substr(p.abstract, 1, 300),''), COALESCE(p.ocr_status,''), \
             (SELECT COUNT(*) FROM body_units b WHERE b.paper_id = p.zotero_key AND b.indexable = 1), \
             rank \
             FROM paper_fts f JOIN papers p ON p.rowid = f.rowid \
             WHERE paper_fts MATCH ?{filter_clause}{extra_sql} ORDER BY rank LIMIT ?"
        );
        let mut all_params: Vec<rusqlite::types::Value> = vec![match_expr.to_string().into()];
        all_params.extend(filter_vals.clone());
        all_params.extend(extra_params.iter().cloned());
        all_params.push(flags.limit.into());
        let mut st = conn.prepare_cached(&sql)?;
        let rows = st.query_map(params_from_iter(all_params), |r| {
            let abs: String = r.get(6)?;
            let body_cnt: i64 = r.get::<_, i64>(8).unwrap_or(0);
            let rank: f64 = r.get::<_, f64>(9).unwrap_or(0.0);
            Ok(json!({
                "zotero_key": r.get::<_, String>(0)?,
                "title": r.get::<_, String>(1)?,
                "first_author": r.get::<_, String>(2)?,
                "year": r.get::<_, String>(3)?,
                "journal": r.get::<_, String>(4)?,
                "domain": r.get::<_, String>(5)?,
                "abstract": abs,
                "score": rank,
                "text": abs,
                "heading": "",
                "source": "fts",
                "fulltext_available": body_cnt > 0,
                "body_units_count": body_cnt,
                "ocr_status": r.get::<_, String>(7)?,
            }))
        })?;
        rows.collect()
    };

    let run_like = |tokens: &[String]| -> Result<Vec<Value>, rusqlite::Error> {
        if tokens.is_empty() {
            return Ok(Vec::new());
        }
        let mut token_groups = Vec::with_capacity(tokens.len());
        let mut like_params: Vec<rusqlite::types::Value> = Vec::new();
        for tok in tokens {
            let pat = format!("%{}%", escape_like_term(tok));
            let per_field: Vec<String> = SEARCHABLE_PAPER_LIKE_FIELDS
                .iter()
                .map(|field| format!("LOWER(COALESCE({field}, '')) LIKE LOWER(?) ESCAPE '\\'"))
                .collect();
            for _ in SEARCHABLE_PAPER_LIKE_FIELDS {
                like_params.push(pat.clone().into());
            }
            token_groups.push(format!("({})", per_field.join(" OR ")));
        }
        let where_clause = format!("({})", token_groups.join(" AND "));
        let sql = format!(
            "SELECT COALESCE(p.zotero_key,''), COALESCE(p.title,''), COALESCE(p.first_author,''), \
             COALESCE(CAST(p.year AS TEXT),''), COALESCE(p.journal,''), COALESCE(p.domain,''), \
             COALESCE(substr(p.abstract, 1, 300),''), COALESCE(p.ocr_status,''), \
             (SELECT COUNT(*) FROM body_units b WHERE b.paper_id = p.zotero_key AND b.indexable = 1) \
             FROM papers p \
             WHERE {where_clause}{filter_clause} ORDER BY p.year DESC LIMIT ?"
        );
        let mut all_params = like_params;
        all_params.extend(filter_vals.clone());
        all_params.push(flags.limit.into());
        let mut st = conn.prepare_cached(&sql)?;
        let rows = st.query_map(params_from_iter(all_params), |r| {
            let abs: String = r.get(6)?;
            let body_cnt: i64 = r.get::<_, i64>(8).unwrap_or(0);
            Ok(json!({
                "zotero_key": r.get::<_, String>(0)?,
                "title": r.get::<_, String>(1)?,
                "first_author": r.get::<_, String>(2)?,
                "year": r.get::<_, String>(3)?,
                "journal": r.get::<_, String>(4)?,
                "domain": r.get::<_, String>(5)?,
                "abstract": abs,
                "score": 0.0,
                "text": abs,
                "heading": "",
                "source": "fts",
                "fulltext_available": body_cnt > 0,
                "body_units_count": body_cnt,
                "ocr_status": r.get::<_, String>(7)?,
            }))
        })?;
        rows.collect()
    };

    let toks = tokenize_for_fts(&flags.query);
    let query_has_cjk = has_cjk(&flags.query);
    let mut matches: Vec<Value> = Vec::new();

    // Level 0 (CJK / mixed EN+CJK): SQLite FTS5 unicode61 does not segment contiguous CJK,
    // so run CJK-aware cross-field LIKE first (plus trigram/bigram fallback) natively in Rust (~1ms).
    if query_has_cjk {
        if let Ok(hits) = run_like(&toks) {
            if !hits.is_empty() {
                matches = hits;
            }
        }
        if matches.is_empty() {
            let cjk_toks: Vec<&String> = toks.iter().filter(|t| has_cjk(t)).collect();
            let ascii_toks: Vec<String> = toks.iter().filter(|t| !has_cjk(t)).cloned().collect();
            let mut grams: Vec<String> = Vec::new();
            for ct in cjk_toks {
                let g3 = if ct.chars().count() >= 3 {
                    cjk_ngrams(ct, 3)
                } else {
                    Vec::new()
                };
                if !g3.is_empty() {
                    grams.extend(g3);
                } else {
                    grams.extend(cjk_ngrams(ct, 2));
                }
            }
            grams.truncate(12);
            if !grams.is_empty() {
                let mut gram_clauses = Vec::new();
                let mut gram_params: Vec<rusqlite::types::Value> = Vec::new();
                for g in &grams {
                    let pat = format!("%{}%", escape_like_term(g));
                    let per_field: Vec<String> = SEARCHABLE_PAPER_LIKE_FIELDS
                        .iter()
                        .map(|field| format!("COALESCE({field}, '') LIKE ? ESCAPE '\\'"))
                        .collect();
                    for _ in SEARCHABLE_PAPER_LIKE_FIELDS {
                        gram_params.push(pat.clone().into());
                    }
                    gram_clauses.push(format!("({})", per_field.join(" OR ")));
                }
                let cjk_where = format!("({})", gram_clauses.join(" OR "));
                let mut all_params: Vec<rusqlite::types::Value> = Vec::new();
                let combined_where = if ascii_toks.is_empty() {
                    all_params.extend(gram_params);
                    cjk_where
                } else {
                    let mut ascii_groups = Vec::new();
                    for tok in &ascii_toks {
                        let pat = format!("%{}%", escape_like_term(tok));
                        let per_field: Vec<String> = SEARCHABLE_PAPER_LIKE_FIELDS
                            .iter()
                            .map(|field| {
                                format!("LOWER(COALESCE({field}, '')) LIKE LOWER(?) ESCAPE '\\'")
                            })
                            .collect();
                        for _ in SEARCHABLE_PAPER_LIKE_FIELDS {
                            all_params.push(pat.clone().into());
                        }
                        ascii_groups.push(format!("({})", per_field.join(" OR ")));
                    }
                    all_params.extend(gram_params);
                    format!("(({}) AND {cjk_where})", ascii_groups.join(" AND "))
                };
                all_params.extend(filter_vals.clone());
                all_params.push(flags.limit.into());
                let sql = format!(
                    "SELECT COALESCE(p.zotero_key,''), COALESCE(p.title,''), COALESCE(p.first_author,''), \
                     COALESCE(CAST(p.year AS TEXT),''), COALESCE(p.journal,''), COALESCE(p.domain,''), \
                     COALESCE(substr(p.abstract, 1, 300),''), COALESCE(p.ocr_status,''), \
                     (SELECT COUNT(*) FROM body_units b WHERE b.paper_id = p.zotero_key AND b.indexable = 1) \
                     FROM papers p \
                     WHERE {combined_where}{filter_clause} ORDER BY p.year DESC LIMIT ?"
                );
                if let Ok(mut st) = conn.prepare_cached(&sql) {
                    if let Ok(rows) = st.query_map(params_from_iter(all_params), |r| {
                        let abs: String = r.get(6)?;
                        let body_cnt: i64 = r.get::<_, i64>(8).unwrap_or(0);
                        Ok(json!({
                            "zotero_key": r.get::<_, String>(0)?,
                            "title": r.get::<_, String>(1)?,
                            "first_author": r.get::<_, String>(2)?,
                            "year": r.get::<_, String>(3)?,
                            "journal": r.get::<_, String>(4)?,
                            "domain": r.get::<_, String>(5)?,
                            "abstract": abs,
                            "score": 0.0,
                            "text": abs,
                            "heading": "",
                            "source": "fts",
                            "fulltext_available": body_cnt > 0,
                            "body_units_count": body_cnt,
                            "ocr_status": r.get::<_, String>(7)?,
                        }))
                    }) {
                        if let Ok(v) = rows.collect::<Result<Vec<_>, _>>() {
                            matches = v;
                        }
                    }
                }
            }
        }
    }

    // Level 1: Safe phrase-quoted AND FTS5 (preserves hyphenated terms like "PD-1", "COVID-19", "T2-weighted").
    if matches.is_empty() && !toks.is_empty() && !query_has_cjk {
        let and_expr = toks
            .iter()
            .map(|t| quote_fts_token(t))
            .collect::<Vec<_>>()
            .join(" ");
        if let Ok(hits) = run_fts(&and_expr, "", &[]) {
            matches = hits;
        }
    }

    // Level 1b (Author+Year / Term+Year native fast-path — PF-P1-20a):
    // `year` lives on `papers.year` (not indexed in `paper_fts`), so queries like
    // `Balint 2013` or `Huang 2020` split out 4-digit year tokens and combine
    // native FTS5 on the remaining tokens with `CAST(p.year AS INTEGER) = ?`.
    if matches.is_empty() && toks.len() >= 2 && !query_has_cjk {
        let mut years = Vec::new();
        let mut non_years = Vec::new();
        for tok in &toks {
            if let Some(y) = parse_standalone_year_token(tok) {
                years.push(y);
            } else {
                non_years.push(tok.as_str());
            }
        }
        if years.len() == 1 && !non_years.is_empty() {
            let non_year_expr = non_years
                .iter()
                .map(|t| quote_fts_token(t))
                .collect::<Vec<_>>()
                .join(" ");
            let yparam = [rusqlite::types::Value::Integer(years[0])];
            if let Ok(hits) = run_fts(&non_year_expr, " AND CAST(p.year AS INTEGER) = ?", &yparam) {
                matches = hits;
            }
        }
    }

    // Level 2: Raw FTS5 (for explicit user operators like `cartil*` or `NEAR`, when no CJK and no hyphen).
    if matches.is_empty() && !query_has_cjk && !flags.query.contains('-') {
        if let Ok(hits) = run_fts(&flags.query, "", &[]) {
            matches = hits;
        }
    }

    // Level 3: Cross-field LIKE (handles pure year queries like `2013`, DOI substrings, author+year fallback).
    if matches.is_empty() && !toks.is_empty() {
        if let Ok(hits) = run_like(&toks) {
            matches = hits;
        }
    }

    // Level 4: Safe phrase-quoted OR FTS5 fallback for multi-token non-CJK queries (matching Python fts.py).
    if matches.is_empty() && toks.len() >= 2 && !query_has_cjk {
        let or_expr = toks
            .iter()
            .map(|t| quote_fts_token(t))
            .collect::<Vec<_>>()
            .join(" OR ");
        if let Ok(hits) = run_fts(&or_expr, "", &[]) {
            matches = hits;
        }
    }

    if matches.is_empty() && python_available && flags.org_folder.is_none() {
        return None;
    }

    let data = if flags.evidence {
        json!({
            "query": flags.query,
            "evidence_status": "metadata_only",
            "fulltext_verified": false,
            "metadata_candidates": matches,
            "count": matches.len(),
        })
    } else {
        json!({
            "query": flags.query,
            "matches": matches,
            "count": matches.len(),
            "filters_applied": {
                "domain": flags.domain,
                "org_folder": flags.org_folder,
                "year_from": flags.year_from,
                "year_to": flags.year_to,
                "ocr": flags.ocr,
                "deep": flags.deep,
                "lifecycle": flags.lifecycle,
                "next_step": flags.next_step,
            },
            "route_explanation": {
                "primary_arm": "paper_fts",
                "compatibility_mode": false,
            },
        })
    };
    let out = pf_ok("search", data);
    Some((0, format!("{out}\n"), String::new()))
}

/// Optional native fast-path for `paperforge retrieve <query> --json` via the
/// warm `paperforge-embed` bridge (`daemon.embed_bridge()`).
/// Keeps `SdkBridge` strictly OCR-only and falls through cleanly (`return None`)
/// when `paperforge-embed` is unavailable, no vector/embed DB exists, flags are
/// unsupported, or the bridge returns an error so Python remains untouched.
pub fn try_handle_retrieve_cli(
    daemon: &crate::supervisor::NativeControlDaemon,
    vault: &Path,
    argv: &[String],
) -> Option<(i32, String, String)> {
    if argv.first().map(String::as_str) != Some("retrieve") {
        return None;
    }
    let mut query: Option<String> = None;
    let mut limit: i64 = 5;
    let mut offset: i64 = 0;
    let mut paper_key: Option<String> = None;
    let mut domain: Option<String> = None;
    let mut org_folder: Option<String> = None;
    let mut evidence_type: Option<String> = None;
    let mut deep = false;
    let mut json_out = false;
    let mut i = 1;
    while i < argv.len() {
        let arg = argv[i].as_str();
        match arg {
            "--json" => json_out = true,
            "--deep" => deep = true,
            "--limit" => {
                i += 1;
                limit = argv.get(i)?.parse().ok()?;
            }
            s if s.starts_with("--limit=") => {
                limit = s.strip_prefix("--limit=")?.parse().ok()?;
            }
            "--offset" => {
                i += 1;
                offset = argv.get(i)?.parse::<i64>().ok()?.max(0);
            }
            s if s.starts_with("--offset=") => {
                offset = s.strip_prefix("--offset=")?.parse::<i64>().ok()?.max(0);
            }
            "--paper" => {
                i += 1;
                paper_key = Some(argv.get(i)?.trim().to_string());
            }
            s if s.starts_with("--paper=") => {
                paper_key = Some(s.strip_prefix("--paper=")?.trim().to_string());
            }
            "--domain" => {
                i += 1;
                domain = Some(argv.get(i)?.trim().to_string());
            }
            s if s.starts_with("--domain=") => {
                domain = Some(s.strip_prefix("--domain=")?.trim().to_string());
            }
            "--org-folder" => {
                i += 1;
                org_folder = Some(argv.get(i)?.trim().to_string());
            }
            s if s.starts_with("--org-folder=") => {
                org_folder = Some(s.strip_prefix("--org-folder=")?.trim().to_string());
            }
            "--evidence-type" => {
                i += 1;
                evidence_type = Some(argv.get(i)?.trim().to_ascii_lowercase());
            }
            s if s.starts_with("--evidence-type=") => {
                evidence_type = Some(s.strip_prefix("--evidence-type=")?.trim().to_ascii_lowercase());
            }
            s if s.starts_with('-') => return None,
            pos => {
                if query.is_none() {
                    query = Some(pos.to_string());
                } else {
                    return None;
                }
            }
        }
        i += 1;
    }
    let query = query.filter(|q| !q.trim().is_empty())?;
    if !json_out {
        return None;
    }

    // Resolve `paper` alias (DOI / citation_key / Zotero key) before passing as `doc_id`.
    if let Some(raw_pk) = paper_key.as_deref().filter(|s| !s.is_empty()) {
        match crate::board_ops::resolve_paper_native(vault, raw_pk) {
            Ok(resolved) => {
                paper_key = Some(resolved.zotero_key);
            }
            Err(msg) => {
                let err = pf_err(
                    "retrieve",
                    "VALIDATION_ERROR",
                    &msg,
                    json!({ "paper": raw_pk }),
                    &[],
                );
                return Some((1, format!("{err}\n"), String::new()));
            }
        }
    }

    let slot_seq = daemon.begin_retrieve_slot(vault);
    let is_cancelled = || !daemon.is_retrieve_current(vault, slot_seq);

    let fallback_bm25 = |vault: &Path,
                         query: &str,
                         limit: i64,
                         offset: i64,
                         paper_key: Option<&str>,
                         domain: Option<&str>,
                         org_folder: Option<&str>,
                         ev_type: Option<&str>,
                         degraded_reason: Option<&str>|
     -> Option<(i32, String, String)> {
        let lim = limit.max(1) as usize;
        let off = offset.max(0) as usize;
        let fetch_limit = lim.saturating_add(off).min(500);
        match crate::board_ops::try_retrieve_bm25_native_with_filter(
            vault,
            query,
            fetch_limit,
            paper_key,
            domain,
            org_folder,
            true,
            ev_type,
            degraded_reason,
        ) {
            Some(Ok(mut data)) => {
                if let Some(arr) = data.get_mut("matches").and_then(Value::as_array_mut) {
                    if off > 0 || arr.len() > lim {
                        let sliced: Vec<Value> = arr.iter().skip(off).take(lim).cloned().collect();
                        let count = sliced.len();
                        *arr = sliced;
                        if let Some(obj) = data.as_object_mut() {
                            obj.insert("count".into(), json!(count));
                            obj.insert("has_more".into(), json!(count == lim));
                        }
                    }
                }
                let out = pf_ok("retrieve", data);
                Some((0, format!("{out}\n"), String::new()))
            }
            Some(Err(msg)) => {
                let err = pf_err("retrieve", "VALIDATION_ERROR", &msg, json!({}), &[]);
                Some((1, format!("{err}\n"), String::new()))
            }
            None => None,
        }
    };

    if is_cancelled() {
        let err = pf_err(
            "retrieve",
            "RETRIEVE_CANCELLED",
            "Retrieval superseded by a newer query.",
            json!({ "cancelled": true }),
            &[],
        );
        return Some((1, format!("{err}\n"), String::new()));
    }

    // Check bridge availability without spawning any process.
    // For cloud OpenAI-compatible embeddings, only the binary is required (no local model weights).
    let cloud_cfg = crate::embed_bridge::resolve_vault_embed_runtime_config(vault);
    let status = daemon.embed_bridge().status(None);
    let binary_avail = status["data"]["binary_available"]
        .as_bool()
        .or_else(|| status["data"]["available"].as_bool())
        .unwrap_or(false);
    let local_avail = status["data"]["available"].as_bool() == Some(true);
    let bridge_ready = if cloud_cfg.is_cloud_openai {
        binary_avail
    } else {
        local_avail
    };
    if !bridge_ready {
        let reason = if !binary_avail {
            "embed_binary_missing"
        } else {
            "embed_model_missing"
        };
        return fallback_bm25(
            vault,
            &query,
            limit,
            offset,
            paper_key.as_deref(),
            domain.as_deref(),
            org_folder.as_deref(),
            evidence_type.as_deref(),
            Some(reason),
        );
    }
    // Strictly use dedicated embed.db when present and non-empty.
    // NEVER pass paperforge.db to paperforge-embed (prevents split-brain pollution).
    let db_path = crate::embed_bridge::resolve_embed_db_path(vault);
    if !db_path.is_file() {
        return fallback_bm25(
            vault,
            &query,
            limit,
            offset,
            paper_key.as_deref(),
            domain.as_deref(),
            org_folder.as_deref(),
            evidence_type.as_deref(),
            Some("embed_db_missing"),
        );
    }
    let db_len = fs::metadata(&db_path).map(|m| m.len()).unwrap_or(0);
    if db_len == 0 {
        return fallback_bm25(
            vault,
            &query,
            limit,
            offset,
            paper_key.as_deref(),
            domain.as_deref(),
            org_folder.as_deref(),
            evidence_type.as_deref(),
            Some("embed_db_empty"),
        );
    }

    let want_lim = limit.max(1) as usize;
    let want_off = offset.max(0) as usize;
    let has_domain_filter = domain.as_deref().is_some_and(|s| !s.is_empty());
    let has_org_filter = org_folder.as_deref().is_some_and(|s| !s.is_empty());
    let has_post_filter = has_domain_filter || has_org_filter;
    let (req_limit, req_offset) = if has_post_filter {
        let window = (want_lim.saturating_add(want_off).saturating_mul(5)).clamp(50, 500) as i64;
        (window, 0i64)
    } else {
        (limit, offset)
    };

    let mut req = json!({
        "vault": vault.to_string_lossy(),
        "db": db_path.to_string_lossy(),
        "query": query,
        "mode": "hybrid",
        "limit": req_limit,
        "offset": req_offset,
        "rewrite": deep,
    });
    if let Some(ref pk) = paper_key {
        if !pk.is_empty() {
            req["doc_id"] = json!(pk);
        }
    }
    if let Some(ref ev) = evidence_type {
        match ev.as_str() {
            "body" | "text" => req["kind"] = json!("body"),
            "object" | "figure" | "figures" | "table" | "tables" => req["kind"] = json!("object"),
            _ => {}
        }
    }
    let resp = daemon
        .embed_bridge()
        .handle_search_cancellable(&req, Some(&is_cancelled));
    if resp.get("ok").and_then(Value::as_bool) != Some(true) {
        let err_code = resp
            .get("error")
            .and_then(|e| e.get("code"))
            .and_then(Value::as_str)
            .unwrap_or("");
        if err_code == "RETRIEVE_CANCELLED" {
            let err = pf_err(
                "retrieve",
                "RETRIEVE_CANCELLED",
                "Retrieval superseded by a newer query.",
                json!({ "cancelled": true }),
                &[],
            );
            return Some((1, format!("{err}\n"), String::new()));
        }
        return fallback_bm25(
            vault,
            &query,
            limit,
            offset,
            paper_key.as_deref(),
            domain.as_deref(),
            org_folder.as_deref(),
            evidence_type.as_deref(),
            Some("embed_search_failed"),
        );
    }
    let inner = resp
        .get("data")
        .and_then(|d| d.get("data"))
        .unwrap_or(&resp["data"]);
    let mut hits = inner
        .get("hits")
        .or_else(|| inner.get("matches"))
        .or_else(|| inner.get("metadata").and_then(|m| m.get("hits")))
        .or_else(|| inner.get("metadata").and_then(|m| m.get("matches")))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let eff_mode = inner
        .get("mode_effective")
        .or_else(|| inner.get("mode"))
        .and_then(Value::as_str)
        .unwrap_or("hybrid");
    let embed_fallback = inner.get("fallback").and_then(Value::as_bool).unwrap_or(false)
        || matches!(eff_mode, "bm25" | "fts_only" | "fts_fallback");

    // When embed_bridge returns 0 hits, fall back cleanly to paperforge.db FTS5 (GAP-SEARCH-03).
    if hits.is_empty() {
        if let Some(bm25_res) = fallback_bm25(
            vault,
            &query,
            limit,
            offset,
            paper_key.as_deref(),
            domain.as_deref(),
            org_folder.as_deref(),
            evidence_type.as_deref(),
            Some("embed_zero_hits_fts_fallback"),
        ) {
            return Some(bm25_res);
        }
    }

    fn hit_paper_key(h: &Value) -> &str {
        h.get("paper_id")
            .or_else(|| h.get("doc_id"))
            .or_else(|| h.get("zotero_key"))
            .and_then(Value::as_str)
            .unwrap_or("")
    }

    let pf_db = resolve_engine_dir(vault).join("indexes").join("paperforge.db");
    if has_domain_filter {
        let dom = domain.as_deref().unwrap_or("");
        let allowed_domain: std::collections::HashSet<String> =
            crate::db_pool::with_readonly_db(&pf_db, |conn| {
                conn.prepare_cached(
                    "SELECT zotero_key FROM papers WHERE LOWER(COALESCE(domain, '')) = LOWER(?1)",
                )
                .and_then(|mut st| {
                    let rows = st.query_map([dom], |r| r.get::<_, String>(0))?;
                    Ok(rows.flatten().collect())
                })
                .unwrap_or_default()
            })
            .unwrap_or_default();
        hits.retain(|h| allowed_domain.contains(hit_paper_key(h)));
    }

    if has_org_filter {
        let of = org_folder.as_deref().unwrap_or("");
        let allowed: std::collections::HashSet<String> =
            crate::db_pool::with_readonly_db(&pf_db, |conn| {
                let fids = crate::org_ops::resolve_matching_folder_ids(conn, of);
                if fids.is_empty() {
                    return std::collections::HashSet::new();
                }
                let placeholders = vec!["?"; fids.len()].join(",");
                let sql = format!(
                    "SELECT DISTINCT om.paper_key FROM org_memberships om \
                     JOIN org_folders ofld ON ofld.id = om.folder_id \
                     WHERE om.folder_id IN ({placeholders})"
                );
                let params: Vec<rusqlite::types::Value> =
                    fids.into_iter().map(Into::into).collect();
                conn.prepare_cached(&sql)
                    .and_then(|mut st| {
                        let rows = st.query_map(params_from_iter(params), |r| {
                            r.get::<_, String>(0)
                        })?;
                        Ok(rows.flatten().collect())
                    })
                    .unwrap_or_default()
            })
            .unwrap_or_default();
        hits.retain(|h| allowed.contains(hit_paper_key(h)));
    }

    if has_post_filter {
        hits = hits.into_iter().skip(want_off).take(want_lim).collect();
    }

    // Batch-enrich missing paper metadata (title, first_author, year, citation_key, domain) from paperforge.db.
    if !hits.is_empty() && pf_db.is_file() {
        let need_keys: Vec<String> = hits
            .iter()
            .filter_map(|h| {
                let pk = hit_paper_key(h);
                if pk.is_empty() {
                    None
                } else {
                    Some(pk.to_string())
                }
            })
            .collect::<std::collections::HashSet<_>>()
            .into_iter()
            .collect();
        if !need_keys.is_empty() {
            if let Some(meta_map) = crate::db_pool::with_readonly_db(&pf_db, |conn| {
                let placeholders = vec!["?"; need_keys.len()].join(",");
                let sql = format!(
                    "SELECT zotero_key, COALESCE(title,''), COALESCE(first_author,''), \
                            COALESCE(CAST(year AS TEXT),''), COALESCE(citation_key,''), COALESCE(domain,'') \
                     FROM papers WHERE zotero_key IN ({placeholders})"
                );
                let params: Vec<rusqlite::types::Value> =
                    need_keys.into_iter().map(Into::into).collect();
                let mut meta_map: HashMap<String, (String, String, String, String, String)> =
                    HashMap::new();
                if let Ok(mut st) = conn.prepare_cached(&sql) {
                    if let Ok(rows) = st.query_map(params_from_iter(params), |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, String>(3)?,
                            r.get::<_, String>(4)?,
                            r.get::<_, String>(5)?,
                        ))
                    }) {
                        for (zk, title, author, year, ckey, dom) in rows.flatten() {
                            meta_map.insert(zk, (title, author, year, ckey, dom));
                        }
                    }
                }
                meta_map
            }) {
                for h in &mut hits {
                    let pk = hit_paper_key(h).to_string();
                    if let (Some(obj), Some((title, author, year, ckey, dom))) =
                        (h.as_object_mut(), meta_map.get(&pk))
                    {
                        obj.entry("paper_id".to_string())
                            .or_insert_with(|| json!(pk));
                        obj.entry("zotero_key".to_string())
                            .or_insert_with(|| json!(pk));
                        if obj
                            .get("title")
                            .and_then(Value::as_str)
                            .is_none_or(|s| s.is_empty())
                            && !title.is_empty()
                        {
                            obj.insert("title".to_string(), json!(title));
                        }
                        if obj
                            .get("first_author")
                            .and_then(Value::as_str)
                            .is_none_or(|s| s.is_empty())
                            && !author.is_empty()
                        {
                            obj.insert("first_author".to_string(), json!(author));
                        }
                        if obj
                            .get("year")
                            .is_none_or(|v| v.is_null() || v.as_str() == Some(""))
                            && !year.is_empty()
                        {
                            obj.insert(
                                "year".to_string(),
                                year.parse::<i64>()
                                    .map(Value::from)
                                    .unwrap_or_else(|_| json!(year)),
                            );
                        }
                        if obj
                            .get("citation_key")
                            .and_then(Value::as_str)
                            .is_none_or(|s| s.is_empty())
                            && !ckey.is_empty()
                        {
                            obj.insert("citation_key".to_string(), json!(ckey));
                        }
                        if obj
                            .get("domain")
                            .and_then(Value::as_str)
                            .is_none_or(|s| s.is_empty())
                            && !dom.is_empty()
                        {
                            obj.insert("domain".to_string(), json!(dom));
                        }
                    }
                }
            }
        }
    }

    let degraded_reason_opt = inner
        .get("degraded_reason")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let mut route_expl = json!({
        "primary_arm": if deep { "deep_search" } else { "vector_retrieve" },
        "engine": "paperforge-embed",
        "mode_effective": eff_mode,
        "hybrid": !embed_fallback,
        "crosslingual_effective": !embed_fallback,
        "degraded": embed_fallback,
        "query_rewrite": deep,
    });
    if let Some(dr) = degraded_reason_opt {
        route_expl["degraded_reason"] = json!(dr);
    } else if embed_fallback {
        route_expl["degraded_reason"] = json!("embed_fts_fallback");
    }

    let embed_snap = crate::embed_bridge::read_embed_db_coverage(vault);
    let coverage_opt = crate::db_pool::with_readonly_db(&pf_db, |conn| {
        crate::board_ops::compute_retrieval_coverage(conn, &embed_snap)
    });

    let mut data = json!({
        "query": query,
        "matches": hits,
        "count": hits.len(),
        "has_more": hits.len() >= want_lim,
        "route_explanation": route_expl,
        "runtime": {
            "backend": "rust-native",
            "package_version": PF_VERSION,
            "capabilities": {
                "crosslingual_retrieval": true,
            },
        },
    });
    if let Some(cov) = coverage_opt {
        data["coverage"] = cov;
    }
    if deep {
        data["deep"] = json!(true);
    }
    if let Some(ref pk) = paper_key {
        if !pk.is_empty() {
            data["scoped_paper"] = json!(pk);
        }
    }
    if let Some(ref d) = domain {
        if !d.is_empty() {
            data["domain"] = json!(d);
        }
    }
    if let Some(ref of) = org_folder {
        if !of.is_empty() {
            data["org_folder"] = json!(of);
        }
    }
    if let Some(ref ev) = evidence_type {
        if !ev.is_empty() && ev != "all" {
            data["evidence_type"] = json!(ev);
        }
    }
    let out = pf_ok("retrieve", data);
    Some((0, format!("{out}\n"), String::new()))
}

fn bounded_tier2_rescue_probe(vault: &Path) -> Vec<String> {
    let mut tier2 = Vec::new();
    for base_dir in [vault.join("Bases"), vault.join("05_Bases")] {
        if base_dir.is_dir() {
            if let Ok(rd) = fs::read_dir(&base_dir) {
                for ent in rd.flatten().take(20) {
                    let p = ent.path();
                    if p.extension().and_then(|s| s.to_str()) == Some("base") && p.is_file() {
                        if let Ok(txt) = fs::read_to_string(&p) {
                            if txt.contains("# PAPERFORGE_VIEW:") || txt.contains("paperforge-table") {
                                tier2.push(format!(
                                    "base_signature:{}",
                                    p.file_name().and_then(|s| s.to_str()).unwrap_or("")
                                ));
                                break;
                            }
                        }
                    }
                }
            }
        }
    }

    let mut checked_md = 0usize;
    let mut stack = vec![
        vault.join("Resources").join("Literature"),
        vault.join("03_Resources").join("Literature"),
        vault.join("Literature"),
    ];
    while let Some(dir) = stack.pop() {
        if !dir.is_dir() {
            continue;
        }
        let Ok(rd) = fs::read_dir(&dir) else { continue };
        let mut subdirs = Vec::new();
        for ent in rd.flatten() {
            let p = ent.path();
            if fs::symlink_metadata(&p)
                .map(|m| m.file_type().is_symlink())
                .unwrap_or(false)
            {
                continue;
            }
            if p.is_dir() {
                subdirs.push(p);
                continue;
            }
            let name = ent.file_name();
            let name_s = name.to_string_lossy();
            if name_s == "paper-meta.json" {
                if let Ok(raw) = fs::read_to_string(&p) {
                    if let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(&raw) {
                        if obj.contains_key("paperforge_version") && obj.contains_key("ocr_status") {
                            tier2.push("workspace_paper_meta".to_string());
                            return tier2;
                        }
                    }
                }
            } else if name_s.ends_with(".md") && checked_md < 25 {
                checked_md += 1;
                if let Ok(bytes) = fs::read(&p) {
                    let head = String::from_utf8_lossy(&bytes[..bytes.len().min(2500)]);
                    if head.contains("zotero_key:")
                        && head.contains("ocr_status:")
                        && head.contains("deep_reading_status:")
                        && head.contains("do_ocr:")
                    {
                        tier2.push("note_4key_signature".to_string());
                        return tier2;
                    }
                }
            }
        }
        if checked_md < 25 {
            stack.extend(subdirs);
        }
    }
    tier2
}

pub(crate) fn has_legacy_engine_artifacts(dir: &Path) -> bool {
    const ENGINE_SUBDIRS: &[&str] = &[
        "indexes",
        "ocr",
        "exports",
        "trash",
        "backups",
        "cache",
        "logs",
        "tmp",
        "temp",
        "zotero",
        "config",
        "state",
        "staging",
        "worker",
        "methodology",
        "audits",
        "pending_ops",
        "quarantine",
    ];
    const ENGINE_FILES: &[&str] = &[
        "paperforge.db",
        "formal-library.json",
        "ocr_queue.json",
        "deep-reading-queue.md",
        "deep-reading-queue.md.edtz",
        ".ocr_rebuild_checkpoint.json",
        ".migration-journal.json",
        "cli.py",
        "_loss_survey_expanded.md",
        "bio-analysis-for-gpt.md",
    ];
    let Ok(entries) = fs::read_dir(dir) else {
        return false;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        let lower = entry.file_name().to_string_lossy().to_lowercase();
        if meta.is_dir() && ENGINE_SUBDIRS.contains(&lower.as_str()) {
            return true;
        }
        if meta.is_file() && (ENGINE_FILES.contains(&lower.as_str()) || lower.starts_with("_tmp_")) {
            return true;
        }
    }
    false
}

/// Fast Zero-Python `upgrade --plan --json` fallback so brand-new users see zero
/// prompts and veteran users immediately see the non-blocking upgrade banner even
/// before Python finishes installing!
pub fn handle_zero_python_upgrade_plan(vault: &Path) -> (i32, String, String) {
    const PF_CONFIG_PROVENANCE_KEYS: &[&str] = &[
        "vault_config",
        "paddleocr_job_url",
        "paddleocr_model",
        "ocr_profile",
        "agent_platform",
        "agent_key",
        "paperforge_path",
    ];
    const CURRENT_LAYOUT_VERSION: i64 = 2;

    let legacy_sys = vault.join("System").join("PaperForge");
    let legacy_99 = vault.join("99_System").join("PaperForge");
    let dot_pf = vault.join(".paperforge");
    let manifest_path = dot_pf.join("vault-manifest.json");
    let cfg_path = vault.join("paperforge.json");

    let mut tier1_evidence: Vec<String> = Vec::new();
    let mut has_legacy_dir = false;
    let mut legacy_rel: Option<String> = None;
    let mut legacy_dirs_found: Vec<PathBuf> = Vec::new();
    let mut configured_sys_dir = String::new();
    let mut cfg_schema_version: i64 = 0;
    let mut config_migration_keys: Option<Vec<String>> = None;
    for (cand, label) in [
        (&legacy_sys, "System/PaperForge"),
        (&legacy_99, "99_System/PaperForge"),
    ] {
        if cand.is_dir() {
            has_legacy_dir = true;
            legacy_dirs_found.push(cand.to_path_buf());
            if legacy_rel.is_none() {
                legacy_rel = Some(label.to_string());
            }
            tier1_evidence.push(format!("legacy_engine_dir:{label}"));
        }
    }

    // Check paperforge.json provenance keys, custom system_dir, and 1.5.x v2 migration requirement.
    if cfg_path.is_file() {
        if let Err(crate::config_ops::ConfigIssue::MigrationRequired(keys)) =
            load_canonical_config(vault)
        {
            config_migration_keys = Some(keys);
            if !tier1_evidence.iter().any(|s| s == "paperforge.json") {
                tier1_evidence.push("paperforge.json".to_string());
            }
        }
        match fs::read_to_string(&cfg_path)
            .ok()
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        {
            Some(Value::Object(obj)) => {
                cfg_schema_version = obj
                    .get("schema_version")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0);
                if PF_CONFIG_PROVENANCE_KEYS.iter().any(|k| obj.contains_key(*k))
                    && !tier1_evidence.iter().any(|s| s == "paperforge.json")
                {
                    tier1_evidence.push("paperforge.json".to_string());
                }
                let sys_d = obj
                    .get("vault_config")
                    .and_then(|v| v.get("system_dir"))
                    .and_then(|v| v.as_str())
                    .or_else(|| obj.get("system_dir").and_then(|v| v.as_str()))
                    .map(str::trim)
                    .unwrap_or("");
                configured_sys_dir = sys_d.to_string();
                if !sys_d.is_empty() && sys_d != ".paperforge" {
                    let cand = vault.join(sys_d).join("PaperForge");
                    if cand.is_dir() {
                        has_legacy_dir = true;
                        legacy_dirs_found.push(cand);
                        let rel = format!("{sys_d}/PaperForge");
                        if legacy_rel.is_none() {
                            legacy_rel = Some(rel.clone());
                        }
                        tier1_evidence.push(format!("configured_legacy_engine:{rel}"));
                    }
                }
            }
            _ => {
                tier1_evidence.push("paperforge.json:corrupt".to_string());
            }
        }
    }

    if dot_pf.is_dir()
        && ["indexes", "ocr", "trash", ".migration-journal.json"]
            .iter()
            .any(|sub| dot_pf.join(sub).exists())
    {
        tier1_evidence.push(".paperforge".to_string());
    }

    let plugin_data_path = vault
        .join(".obsidian")
        .join("plugins")
        .join("paperforge")
        .join("data.json");
    if plugin_data_path.is_file() {
        if let Ok(raw) = fs::read_to_string(&plugin_data_path) {
            if let Ok(Value::Object(pdata)) = serde_json::from_str::<Value>(&raw) {
                let setup_explicitly_incomplete = pdata
                    .get("_setup_complete")
                    .and_then(Value::as_bool)
                    == Some(false);
                let has_signal = [
                    "_setup_complete",
                    "last_seen_version",
                    "_migrated_keys",
                    "zotero_data_dir",
                ]
                .iter()
                .any(|k| {
                    if *k == "zotero_data_dir" && setup_explicitly_incomplete {
                        return false;
                    }
                    match pdata.get(*k) {
                        Some(Value::Bool(b)) => *b,
                        Some(Value::String(s)) => !s.is_empty(),
                        Some(Value::Array(a)) => !a.is_empty(),
                        Some(Value::Object(o)) => !o.is_empty(),
                        Some(Value::Number(_)) => true,
                        _ => false,
                    }
                });
                if has_signal {
                    tier1_evidence.push("plugin_data.json".to_string());
                }
            }
        }
    }

    let mut manifest_present = false;
    let mut manifest_layout_version: i64 = 0;
    let mut manifest_heal_pending = false;
    let mut manifest_post_sync_pending = false;
    let mut manifest_heavy_pending = false;
    if manifest_path.is_file() {
        if let Ok(raw) = fs::read_to_string(&manifest_path) {
            if let Ok(Value::Object(mobj)) = serde_json::from_str::<Value>(&raw) {
                manifest_present = true;
                manifest_layout_version = mobj
                    .get("layout_version")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0);
                manifest_heal_pending = mobj
                    .get("heal_pending")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                manifest_post_sync_pending = mobj
                    .get("post_upgrade_sync_pending")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                manifest_heavy_pending = mobj
                    .get("heavy_cutover_pending")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
            }
        }
    }

    let has_canonical_v2_db = dot_pf.join("indexes").join("paperforge.db").is_file();
    let uses_canonical_sys_dir =
        configured_sys_dir.is_empty() || configured_sys_dir == ".paperforge";
    if ((manifest_present && manifest_layout_version >= CURRENT_LAYOUT_VERSION)
        || (cfg_schema_version >= CURRENT_LAYOUT_VERSION && has_canonical_v2_db))
        && uses_canonical_sys_dir
        && has_legacy_dir
    {
        has_legacy_dir = legacy_dirs_found.iter().any(|p| has_legacy_engine_artifacts(p));
        if !has_legacy_dir {
            legacy_rel = None;
        }
    }

    let has_any_legacy_v15_dir = has_legacy_dir
        || vault.join("00_Control").is_dir()
        || vault.join("99_System").is_dir()
        || vault.join("exports").is_dir();

    let canonical_v2_without_manifest = cfg_schema_version >= CURRENT_LAYOUT_VERSION
        && config_migration_keys.is_none()
        && uses_canonical_sys_dir
        && !has_legacy_dir
        && (!has_any_legacy_v15_dir || has_canonical_v2_db)
        && !manifest_heavy_pending
        && !tier1_evidence.iter().any(|s| s == "paperforge.json:corrupt");

    let mut tier2_evidence: Vec<String> = Vec::new();
    let (state, needs_upgrade) = if ((manifest_present
        && manifest_layout_version >= CURRENT_LAYOUT_VERSION)
        || canonical_v2_without_manifest)
        && !has_legacy_dir
        && !manifest_heavy_pending
        && config_migration_keys.is_none()
    {
        ("standard_current", false)
    } else if !tier1_evidence.is_empty() || manifest_heavy_pending || config_migration_keys.is_some() {
        ("veteran_legacy", true)
    } else {
        tier2_evidence = bounded_tier2_rescue_probe(vault);
        if !tier2_evidence.is_empty() {
            ("veteran_rescue", true)
        } else {
            ("fresh_or_foreign", false)
        }
    };

    let mut signals = tier1_evidence.clone();
    signals.extend(tier2_evidence.clone());
    if state == "standard_current"
        && manifest_present
        && !signals.iter().any(|s| s == "vault_manifest_v2")
    {
        signals.push("vault_manifest_v2".to_string());
    }

    let mut auto_items = Vec::new();
    if let Some(ref legacy_keys) = config_migration_keys {
        auto_items.push(json!({
            "id": "config.migrate_v2",
            "area": "config",
            "title": "Migrate paperforge.json to canonical v2 schema",
            "count": 1,
            "fast_cutover": true,
            "detail": "Moves legacy top-level path keys and aliases into vault_config.",
            "legacy_keys": legacy_keys,
        }));
    }
    if let Some(ref lrel) = legacy_rel {
        auto_items.push(json!({
            "id": "storage.move_to_dot_paperforge",
            "area": "storage",
            "title": format!("Move legacy engine directory {lrel} into hidden .paperforge/"),
            "count": 1,
            "fast_cutover": true,
            "detail": "Visible notes and your Zotero library remain untouched.",
            "legacy_dir": lrel,
        }));
    }
    if !manifest_present && needs_upgrade {
        auto_items.push(json!({
            "id": "manifest.initialize",
            "area": "engine",
            "title": "Write canonical vault layout manifest (.paperforge/vault-manifest.json)",
            "count": 1,
            "fast_cutover": true,
            "detail": "Records layout version and backup snapshot paths for rollback and upgrades.",
        }));
    }

    let mut tamper_items = Vec::new();
    if tier1_evidence.iter().any(|s| s == "paperforge.json:corrupt") {
        tamper_items.push(json!({
            "id": "config.corrupt_json",
            "area": "config",
            "title": "paperforge.json is corrupt or unreadable",
            "detail": "Upgrade is paused to avoid overwriting existing settings. Fix or restore paperforge.json and re-check.",
            "remediation": "Restore a valid paperforge.json backup and click re-check.",
        }));
    }
    let journal_path = dot_pf.join(".migration-journal.json");
    if journal_path.is_file() {
        if let Ok(raw) = fs::read_to_string(&journal_path) {
            if let Ok(jval) = serde_json::from_str::<Value>(&raw) {
                if jval.get("state").and_then(|v| v.as_str()) == Some("in_progress") {
                    tamper_items.push(json!({
                        "id": "storage.interrupted_journal",
                        "area": "storage",
                        "title": "Interrupted migration journal detected",
                        "detail": "Supports resuming or rolling back cleanly via the journal.",
                        "remediation": "Run rollback or resume upgrade.",
                    }));
                }
            }
        }
    }

    let backups_dir = dot_pf.join("backups");
    let rollback_available = backups_dir.is_dir()
        && fs::read_dir(&backups_dir)
            .ok()
            .into_iter()
            .flatten()
            .flatten()
            .any(|ent| {
                ent.file_name().to_string_lossy().starts_with("upgrade-")
                    && ent.path().is_dir()
            });
    let legacy_conflicts_preserved = {
        let p = dot_pf.join("backups").join("legacy-conflicts");
        !is_symlink_or_reparse(&p)
            && p.is_dir()
            && fs::read_dir(&p)
                .map(|mut it| it.next().is_some())
                .unwrap_or(false)
    };
    let fast_cutover_count = auto_items.len();
    let db_path = dot_pf.join("indexes").join("paperforge.db");
    let engine_manifest = crate::ocr_upgrade_eval::load_engine_upgrade_manifest(Some(vault));
    let ocr_eval = crate::db_pool::with_readonly_db(&db_path, |conn| {
        crate::ocr_upgrade_eval::evaluate_vault_ocr_upgrades(vault, Some(conn), &engine_manifest)
    })
    .unwrap_or_else(|| {
        crate::ocr_upgrade_eval::evaluate_vault_ocr_upgrades(vault, None, &engine_manifest)
    });
    let ocr_engine_upgrades = json!({
        "plan_complete": ocr_eval.plan_complete,
        "catalog_refresh_needed": ocr_eval.catalog_refresh_needed,
        "state_counts": ocr_eval.state_counts,
        "target_engine_version": ocr_eval.target_engine_version,
        "target_stage_versions": ocr_eval.target_stage_versions,
        "evaluated_papers": ocr_eval.evaluated_papers,
        "upgradeable_count": ocr_eval.upgradeable_count,
        "derived_only_count": ocr_eval.derived_only_count,
        "cloud_ocr_count": ocr_eval.cloud_ocr_count,
        "by_rule": ocr_eval.by_rule,
        "candidates": ocr_eval.candidates,
    });
    let legacy_rel_for_heavy = if needs_upgrade { legacy_rel.as_deref() } else { None };
    let (is_heavy_cutover, heavy_dir_entries) =
        detect_heavy_legacy_dirs(vault, legacy_rel_for_heavy, 50);
    let out = pf_ok(
        "upgrade",
        json!({
            "schema_version": 2,
            "fast_summary": true,
            "vault": vault.to_string_lossy(),
            "target_version": PF_VERSION,
            "provenance": {
                "state": state,
                "needs_upgrade": needs_upgrade,
                "confidence": if signals.is_empty() { "none" } else { "high" },
                "signals": signals,
                "tier1_evidence": tier1_evidence,
                "tier2_evidence": tier2_evidence,
                "legacy_engine_dir": legacy_rel,
                "is_heavy_cutover": is_heavy_cutover || manifest_heavy_pending,
                "heavy_dir_entries": heavy_dir_entries,
            },
            "manifest_present": manifest_present,
            "manifest_state": {
                "heal_pending": manifest_heal_pending,
                "post_upgrade_sync_pending": manifest_post_sync_pending,
                "heavy_cutover_pending": manifest_heavy_pending,
                "legacy_conflicts_preserved": legacy_conflicts_preserved,
            },
            "rollback_available": rollback_available,
            "census": {
                "pf_machine_pure": 0,
                "pf_user_enriched": 0,
                "pf_confirmed_residual": 0,
                "user_sovereign_untouched": 0,
                "ambiguous_or_clone_frozen": 0,
                "pf_canonical": { "workspaces": 0 }
            },
            "summary": {
                "auto_count": auto_items.len(),
                "fast_cutover_count": fast_cutover_count,
                "progressive_heal_count": 0,
                "reconfig_critical_count": 0,
                "reconfig_minor_count": 0,
                "tamper_count": tamper_items.len(),
                "cleanup_candidate_count": 0,
                "cleanup_candidate_bytes": 0,
                "ocr_atoms": ocr_eval.ocr_atoms,
                "ocr_engine_upgrades": {
                    "plan_complete": ocr_eval.plan_complete,
                    "catalog_refresh_needed": ocr_eval.catalog_refresh_needed,
                    "target_engine_version": ocr_engine_upgrades["target_engine_version"],
                    "evaluated_papers": ocr_eval.evaluated_papers,
                    "upgradeable_count": ocr_eval.upgradeable_count,
                    "derived_only_count": ocr_eval.derived_only_count,
                    "cloud_ocr_count": ocr_eval.cloud_ocr_count,
                },
            },
            "ocr_engine_upgrades": ocr_engine_upgrades,
            "category_a_auto": auto_items,
            "category_b_reconfig": [],
            "category_c_tamper": tamper_items,
            "cleanup_candidates": [],
        }),
    );
    (0, format!("{out}\n"), String::new())
}

/// Native Zero-Python `paperforge zotero detect [--path DIR] --json`,
/// unified onto `paperforge_zotero::{discover, sqlite}` (lock-free RAII snapshot, BBT/ADR-011 support).
pub fn handle_zotero_detect(path_arg: Option<&str>) -> (i32, String, String) {
    let explicit = path_arg
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(crate::config_ops::expand_tilde);
    let detected = explicit.or_else(crate::native_engines::env_or_auto_detect_zotero_data_dir);
    let Some(zdir) = detected else {
        let out = pf_ok(
            "zotero detect",
            json!({
                "found": false,
                "zotero_dir": "",
                "total_papers": 0,
                "collections": [],
            }),
        );
        return (0, format!("{out}\n"), String::new());
    };
    if !zdir.join("zotero.sqlite").is_file() {
        let out = pf_ok(
            "zotero detect",
            json!({
                "found": false,
                "zotero_dir": zdir.to_string_lossy(),
                "total_papers": 0,
                "collections": [],
            }),
        );
        return (0, format!("{out}\n"), String::new());
    }

    match paperforge_zotero::sqlite::list_collections(&zdir, None) {
        Ok(listing) => {
            if !listing.found {
                let out = pf_ok(
                    "zotero detect",
                    json!({
                        "found": false,
                        "zotero_dir": zdir.to_string_lossy(),
                        "total_papers": 0,
                        "collections": [],
                    }),
                );
                return (0, format!("{out}\n"), String::new());
            }
            let mut items_vec: Vec<(String, Value)> = listing
                .collections
                .into_iter()
                .map(|c| {
                    let sort_key = c.path.to_ascii_lowercase();
                    let val = json!({
                        "key": c.key,
                        "name": c.name,
                        "parent_key": c.parent_key.map(Value::String).unwrap_or(Value::Null),
                        "path": c.path,
                        "direct_item_count": c.direct_item_count,
                        "item_count": c.item_count,
                        "top_level": c.top_level,
                    });
                    (sort_key, val)
                })
                .collect();
            items_vec.sort_by(|a, b| a.0.cmp(&b.0));
            let out_cols: Vec<Value> = items_vec.into_iter().map(|(_, v)| v).collect();
            let out = pf_ok(
                "zotero detect",
                json!({
                    "found": true,
                    "zotero_dir": listing.zotero_dir.to_string_lossy(),
                    "total_papers": listing.total_papers,
                    "collections": out_cols,
                }),
            );
            (0, format!("{out}\n"), String::new())
        }
        Err(e) => {
            let out = pf_err(
                "zotero detect",
                "ZOTERO_DB_UNREADABLE",
                &e.to_string(),
                json!({ "zotero_dir": zdir.to_string_lossy() }),
                &["Close Zotero or retry once Zotero finishes syncing."],
            );
            (1, format!("{out}\n"), String::new())
        }
    }
}

pub(crate) fn is_symlink_or_reparse(p: &Path) -> bool {
    let Ok(meta) = fs::symlink_metadata(p) else {
        return false;
    };
    crate::platform::is_symlink_or_junction(p, &meta)
}

pub(crate) fn canonical_inside_root(target: &Path, root: &Path) -> Option<PathBuf> {
    let canon_root = strip_verbatim_prefix(&fs::canonicalize(root).ok()?);
    let canon_target = strip_verbatim_prefix(&fs::canonicalize(target).ok()?);
    if canon_target.starts_with(&canon_root) {
        Some(canon_target)
    } else {
        None
    }
}

fn detect_heavy_legacy_dirs(vault: &Path, legacy_rel: Option<&str>, threshold: usize) -> (bool, usize) {
    let rel = match legacy_rel.map(|s| s.trim().trim_matches(|c| c == '/' || c == '\\')) {
        Some(s) if !s.is_empty() && !s.starts_with('.') && !s.contains("..") => s,
        _ => return (false, 0),
    };
    let legacy_dir = vault.join(rel);
    if is_symlink_or_reparse(&legacy_dir) || !legacy_dir.is_dir() {
        return (false, 0);
    }
    let mut count: usize = 0;
    for sub in ["ocr", "trash"] {
        let sub_dir = legacy_dir.join(sub);
        if is_symlink_or_reparse(&sub_dir) || !sub_dir.is_dir() {
            continue;
        }
        if let Ok(rd) = fs::read_dir(&sub_dir) {
            for ent in rd.flatten() {
                let _ = ent;
                count += 1;
                if count >= threshold {
                    return (true, count);
                }
            }
        }
    }
    (false, count)
}

fn heavy_dir_is_empty(p: &Path) -> bool {
    fs::read_dir(p).map(|mut it| it.next().is_none()).unwrap_or(false)
}

/// `fs::rename` with short backoff: right after the parent app exits, Windows
/// may still hold child-process/Defender handles on the tree, so a transient
/// sharing violation must not abort an otherwise O(1) same-volume rename.
/// ponytail: fixed 20x200ms budget (4s ceiling), no adaptive backoff needed.
fn rename_with_retry(src: &Path, dst: &Path) -> std::io::Result<()> {
    let mut last_err: Option<std::io::Error> = None;
    for attempt in 0..20 {
        match fs::symlink_metadata(dst) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e),
            Ok(_) => return Err(std::io::ErrorKind::AlreadyExists.into()),
        }
        match fs::rename(src, dst) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last_err = Some(e);
                if attempt < 19 {
                    std::thread::sleep(std::time::Duration::from_millis(200));
                }
            }
        }
    }
    Err(last_err.unwrap_or_else(|| std::io::Error::other("rename failed")))
}

fn remove_empty_dir_with_retry(p: &Path) -> bool {
    for attempt in 0..20 {
        if fs::remove_dir(p).is_ok() {
            return true;
        }
        if attempt < 19 {
            std::thread::sleep(std::time::Duration::from_millis(200));
        }
    }
    false
}

fn path_exists_no_follow(p: &Path) -> bool {
    fs::symlink_metadata(p).is_ok()
}

/// True if `root` or any entry below it is a symlink/reparse point (or cannot
/// be inspected). Symlinked dirs are flagged at the link itself, never followed.
fn subtree_has_symlink_or_reparse(root: &Path) -> bool {
    let mut stack = vec![root.to_path_buf()];
    while let Some(p) = stack.pop() {
        if is_symlink_or_reparse(&p) {
            return true;
        }
        let Ok(meta) = fs::symlink_metadata(&p) else {
            return true;
        };
        if meta.is_dir() {
            let Ok(rd) = fs::read_dir(&p) else {
                return true;
            };
            for ent in rd {
                let Ok(ent) = ent else { return true; };
                stack.push(ent.path());
            }
        }
    }
    false
}

/// First free destination for a preserved conflicting item under
/// `.paperforge/backups/legacy-conflicts/SUB/NAME` (then `NAME.1`, `NAME.2`,
/// and so on). Creates the backups/legacy-conflicts/SUB directories one step
/// at a time and refuses any path that exists as a symlink/reparse point or a
/// non-directory, so a preserved item can never overwrite existing content or
/// escape the vault through a planted link. Returns None when no safe
/// destination is available; the caller then leaves the item in place.
fn unique_conflict_destination(
    dot_pf: &Path,
    sub_name: &str,
    item_name: &std::ffi::OsStr,
) -> Option<PathBuf> {
    let backups = dot_pf.join("backups");
    let root = backups.join("legacy-conflicts");
    let sub_dir = root.join(sub_name);
    for dir in [&backups, &root, &sub_dir] {
        if path_exists_no_follow(dir) {
            if is_symlink_or_reparse(dir) || !fs::symlink_metadata(dir).ok()?.is_dir() {
                return None;
            }
        } else if fs::create_dir(dir).is_err() {
            if is_symlink_or_reparse(dir) || !dir.is_dir() {
                return None;
            }
        }
    }
    for n in 0..10_000 {
        let mut name = item_name.to_os_string();
        if n > 0 {
            name.push(format!(".{n}"));
        }
        let cand = sub_dir.join(&name);
        if !path_exists_no_follow(&cand) {
            return Some(cand);
        }
    }
    None
}

/// Instant `< 2ms` atomic rename of deferred heavy dirs (`ocr`, `trash`) into `.paperforge/`
/// executed while the Obsidian renderer reloads with cleared vault cache.
pub fn finalize_heavy_cutover_native(vault: &Path, legacy_dir_arg: Option<&str>) -> Result<Value, String> {
    let vault_root = strip_verbatim_prefix(
        &fs::canonicalize(vault).map_err(|e| format!("Invalid vault path: {e}"))?,
    );
    let dot_pf = vault_root.join(".paperforge");
    fs::create_dir_all(&dot_pf).map_err(|e| format!("Failed to prepare .paperforge: {e}"))?;
    if is_symlink_or_reparse(&dot_pf) {
        return Err("Refusing symlink/reparse .paperforge directory".to_string());
    }

    #[cfg(windows)]
    crate::platform::require_space(&dot_pf, 4 * 1024 * 1024)
        .map_err(|e| format!("Cannot safely start vault migration: {e}"))?;

    let mut legacy_cands: Vec<PathBuf> = Vec::new();
    if let Some(arg) = legacy_dir_arg.map(str::trim).filter(|s| !s.is_empty()) {
        let raw_p = Path::new(arg);
        if raw_p
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
        {
            return Err("legacy_dir escapes vault boundary".to_string());
        }
        let joined = if raw_p.is_absolute() {
            raw_p.to_path_buf()
        } else {
            vault_root.join(arg)
        };
        if is_symlink_or_reparse(&joined) {
            return Err("Refusing symlink/reparse legacy engine directory".to_string());
        }
        if joined.exists() {
            let inside = canonical_inside_root(&joined, &vault_root)
                .ok_or_else(|| "legacy_dir escapes vault boundary".to_string())?;
            if inside != dot_pf {
                legacy_cands.push(inside);
            }
        }
    }
    if legacy_cands.is_empty() {
        for rel in ["System/PaperForge", "99_System/PaperForge"] {
            let cand = vault_root.join(rel);
            if is_symlink_or_reparse(&cand) {
                return Err("Refusing symlink/reparse legacy engine directory".into());
            }
            if cand.is_dir() {
                let inside = canonical_inside_root(&cand, &vault_root)
                    .ok_or("Legacy directory outside vault or inaccessible")?;
                if inside != dot_pf && !legacy_cands.contains(&inside) {
                    legacy_cands.push(inside);
                }
            }
        }
    }

    let mut moved: Vec<String> = Vec::new();
    let mut moved_pairs: Vec<(String, String)> = Vec::new();

    let conflicts_root = dot_pf.join("backups").join("legacy-conflicts");
    let mut preserved_conflicts = Vec::new();
    let mut failed = false;

    for lroot in &legacy_cands {
        if is_symlink_or_reparse(lroot) {
            failed = true;
            continue;
        }
        let lroot_rel = lroot
            .strip_prefix(&vault_root)
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_default();
        for sub_name in ["ocr", "trash"] {
            let src = lroot.join(sub_name);
            if !path_exists_no_follow(&src) {
                continue;
            }
            if is_symlink_or_reparse(&src) || !src.is_dir() {
                failed = true;
                continue;
            }
            let dst = dot_pf.join(sub_name);
            if is_symlink_or_reparse(&dst) {
                failed = true;
                continue;
            }
            if !path_exists_no_follow(&dst) {
                if !subtree_has_symlink_or_reparse(&src) && rename_with_retry(&src, &dst).is_ok() {
                    moved.push(sub_name.to_string());
                    if !lroot_rel.is_empty() {
                        moved_pairs.push((
                            format!("{lroot_rel}/{sub_name}"),
                            format!(".paperforge/{sub_name}"),
                        ));
                    }
                } else {
                    failed = true;
                }
            } else if !dst.is_dir() {
                // Blocking non-directory at the destination: leave the legacy
                // tree untouched for a later retry; never overwrite it.
                failed = true;
                continue;
            } else if heavy_dir_is_empty(&dst) {
                if !subtree_has_symlink_or_reparse(&src)
                    && remove_empty_dir_with_retry(&dst)
                    && rename_with_retry(&src, &dst).is_ok()
                {
                    moved.push(sub_name.to_string());
                    if !lroot_rel.is_empty() {
                        moved_pairs.push((
                            format!("{lroot_rel}/{sub_name}"),
                            format!(".paperforge/{sub_name}"),
                        ));
                    }
                } else {
                    failed = true;
                }
            } else if dst.is_dir() {
                // Partial prior migration: move each immediate item whole.
                // Unique items are renamed into place; an item whose name is
                // already taken is renamed intact into the legacy-conflicts
                // inventory and the current item is left untouched. Items are
                // never merged internally, so two OCR versions of one paper
                // can never be mixed.
                let mut children = match fs::read_dir(&src) {
                    Ok(rd) => rd.filter_map(|entry| match entry {
                        Ok(e) => Some(e.path()),
                        Err(_) => { failed = true; None }
                    }).collect(),
                    Err(_) => {
                        failed = true;
                        Vec::new()
                    }
                };
                children.sort();
                for child in &children {
                    if subtree_has_symlink_or_reparse(child) {
                        failed = true;
                        continue;
                    }
                    let Some(name) = child.file_name().map(|n| n.to_os_string()) else {
                        failed = true;
                        continue;
                    };
                    let dst_child = dst.join(&name);
                    if !path_exists_no_follow(&dst_child) {
                        if rename_with_retry(child, &dst_child).is_err() {
                            failed = true;
                        }
                        continue;
                    }
                    if is_symlink_or_reparse(&dst_child) {
                        failed = true;
                        continue;
                    }
                    let Some(dest) = unique_conflict_destination(&dot_pf, sub_name, &name) else {
                        failed = true;
                        continue;
                    };
                    if rename_with_retry(child, &dest).is_ok() {
                        preserved_conflicts.push(dest.to_string_lossy().to_string());
                    } else {
                        failed = true;
                    }
                }
                if heavy_dir_is_empty(&src) {
                    let _ = remove_empty_dir_with_retry(&src);
                }
                if !path_exists_no_follow(&src) {
                    moved.push(sub_name.to_string());
                    if !lroot_rel.is_empty() {
                        moved_pairs.push((
                            format!("{lroot_rel}/{sub_name}"),
                            format!(".paperforge/{sub_name}"),
                        ));
                    }
                }
            }
        }
        if heavy_dir_is_empty(lroot) {
            let _ = fs::remove_dir(lroot);
        }
        if let Some(parent) = lroot.parent() {
            if parent != vault_root && heavy_dir_is_empty(parent) {
                let _ = fs::remove_dir(parent);
            }
        }
    }

    // Append moved heavy dirs (`ocr`/`trash`) to the latest `rollback-meta.json`
    // so `upgrade --rollback` can symmetrically restore them too.
    if !moved_pairs.is_empty() {
        let backups_dir = dot_pf.join("backups");
        let mut snapshots: Vec<PathBuf> = fs::read_dir(&backups_dir)
            .ok()
            .into_iter()
            .flatten()
            .flatten()
            .map(|e| e.path())
            .filter(|p| {
                p.is_dir()
                    && p.file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(|n| n.starts_with("upgrade-"))
            })
            .collect();
        snapshots.sort();
        if let Some(latest) = snapshots.pop() {
            let meta_path = latest.join("rollback-meta.json");
            if meta_path.is_file() {
                if let Ok(raw) = fs::read_to_string(&meta_path) {
                    if let Ok(mut meta_val) = serde_json::from_str::<Value>(&raw) {
                        if let Some(obj) = meta_val.as_object_mut() {
                            let arr = obj
                                .entry("moved_dirs".to_string())
                                .or_insert_with(|| Value::Array(Vec::new()));
                            if let Some(vec) = arr.as_array_mut() {
                                let mut changed = false;
                                for (src_rel, dst_rel) in &moved_pairs {
                                    let exists = vec.iter().any(|e| {
                                        e.get("src_rel").and_then(Value::as_str) == Some(src_rel.as_str())
                                            && e.get("dst_rel").and_then(Value::as_str) == Some(dst_rel.as_str())
                                    });
                                    if !exists {
                                        vec.push(json!({
                                            "src_rel": src_rel,
                                            "dst_rel": dst_rel,
                                        }));
                                        changed = true;
                                    }
                                }
                                if changed {
                                    if let Ok(bytes) = serde_json::to_vec_pretty(&meta_val) {
                                        let _ = atomic_write_bytes(&meta_path, &bytes);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // Clear `heavy_cutover_pending` iff nothing failed and no heavy legacy
    // item remains unmoved. Conflicts preserved whole under the inventory
    // are resolved, so they do not retain the pending flag.
    let fallback_needed = failed
        || legacy_cands.iter().any(|lroot| {
            ["ocr", "trash"]
                .iter()
                .any(|sub| path_exists_no_follow(&lroot.join(sub)))
        });
    let legacy_conflicts_preserved = !is_symlink_or_reparse(&conflicts_root)
        && conflicts_root.is_dir()
        && fs::read_dir(&conflicts_root)
            .map(|mut it| it.next().is_some())
            .unwrap_or(false);

    if !fallback_needed {
        let manifest_path = dot_pf.join("vault-manifest.json");
        if manifest_path.is_file() {
            let raw = fs::read_to_string(&manifest_path)
                .map_err(|e| format!("Could not read migration status: {e}"))?;
            let mut manifest: Value = serde_json::from_str(&raw)
                .map_err(|e| format!("Invalid migration status: {e}"))?;
            let obj = manifest.as_object_mut().ok_or("Invalid migration status")?;
            obj.insert("heavy_cutover_pending".to_string(), Value::Bool(false));
            let bytes = serde_json::to_vec_pretty(&manifest)
                .map_err(|e| format!("Could not serialize migration status: {e}"))?;
            atomic_write_bytes(&manifest_path, &bytes)
                .map_err(|e| format!("Could not save migration status: {e}"))?;
        }
    }

    Ok(json!({
        "ok": !fallback_needed,
        "moved": moved,
        "fallback_needed": fallback_needed,
        "fallback_used": false,
        "legacy_conflicts_dir": conflicts_root.to_string_lossy(),
        "legacy_conflicts_count": preserved_conflicts.len(),
        "legacy_conflicts_preserved": legacy_conflicts_preserved,
        "legacy_conflicts": preserved_conflicts,
    }))
}

fn parse_upgrade_flag_value<'a>(argv: &'a [String], flag: &str) -> Option<&'a str> {
    let prefix = format!("{flag}=");
    let mut i = 0usize;
    while i < argv.len() {
        let arg = argv[i].as_str();
        if arg == flag {
            return argv
                .get(i + 1)
                .map(String::as_str)
                .filter(|v| !v.starts_with("--"));
        }
        if let Some(rest) = arg.strip_prefix(&prefix) {
            return Some(rest);
        }
        i += 1;
    }
    None
}

fn move_legacy_engine_subdir(
    src: &Path,
    dst: &Path,
    dot_pf: &Path,
    sub_name: &str,
    moved: &mut Vec<String>,
    preserved_conflicts: &mut Vec<String>,
) -> bool {
    if !path_exists_no_follow(src) || is_symlink_or_reparse(src) || !src.is_dir() {
        return true;
    }
    if is_symlink_or_reparse(dst) {
        return false;
    }
    if !path_exists_no_follow(dst) {
        if !subtree_has_symlink_or_reparse(src) && rename_with_retry(src, dst).is_ok() {
            moved.push(sub_name.to_string());
            return true;
        }
        return false;
    }
    if !dst.is_dir() {
        return false;
    }
    if heavy_dir_is_empty(dst) {
        if !subtree_has_symlink_or_reparse(src)
            && remove_empty_dir_with_retry(dst)
            && rename_with_retry(src, dst).is_ok()
        {
            moved.push(sub_name.to_string());
            return true;
        }
        return false;
    }
    let mut ok = true;
    if let Ok(rd) = fs::read_dir(src) {
        let mut children: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
        children.sort();
        for child in &children {
            if subtree_has_symlink_or_reparse(child) {
                ok = false;
                continue;
            }
            let Some(name) = child.file_name().map(|n| n.to_os_string()) else {
                ok = false;
                continue;
            };
            let dst_child = dst.join(&name);
            if !path_exists_no_follow(&dst_child) {
                if rename_with_retry(child, &dst_child).is_err() {
                    ok = false;
                }
            } else if !is_symlink_or_reparse(&dst_child) {
                if let Some(dest) = unique_conflict_destination(dot_pf, sub_name, &name) {
                    if rename_with_retry(child, &dest).is_ok() {
                        preserved_conflicts.push(dest.to_string_lossy().to_string());
                    } else {
                        ok = false;
                    }
                } else {
                    ok = false;
                }
            } else {
                ok = false;
            }
        }
    }
    if heavy_dir_is_empty(src) {
        let _ = remove_empty_dir_with_retry(src);
    }
    if !path_exists_no_follow(src) {
        moved.push(sub_name.to_string());
    }
    ok
}

/// Native Rust `upgrade --apply --json` handler (Zero-Python ADR-018/ADR-024).
pub fn handle_zero_python_upgrade_apply(vault: &Path, argv: &[String]) -> (i32, String, String) {
    let vault_root = match fs::canonicalize(vault) {
        Ok(p) => strip_verbatim_prefix(&p),
        Err(e) => {
            let out = pf_err(
                "upgrade",
                "INVALID_VAULT",
                &format!("Invalid vault path: {e}"),
                json!({}),
                &[],
            );
            return (1, format!("{out}\n"), String::new());
        }
    };
    let fast_cutover = argv.iter().any(|a| a == "--fast-cutover");
    let defer_heavy_dirs = argv.iter().any(|a| a == "--defer-heavy-dirs");
    let quarantine_only = argv.iter().any(|a| a == "--quarantine-only");
    let quarantine_ids_raw = parse_upgrade_flag_value(argv, "--quarantine-ids")
        .map(ToOwned::to_owned)
        .unwrap_or_default();
    let zotero_source_mode = parse_upgrade_flag_value(argv, "--zotero-source-mode")
        .map(str::trim)
        .filter(|s| matches!(*s, "sqlite" | "bbt"))
        .map(ToOwned::to_owned);
    let zotero_selected_collections =
        parse_upgrade_flag_value(argv, "--zotero-selected-collections").map(ToOwned::to_owned);
    let zotero_data_dir = parse_upgrade_flag_value(argv, "--zotero-data-dir")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);

    let dot_pf = vault_root.join(".paperforge");
    if let Err(e) = fs::create_dir_all(&dot_pf) {
        let out = pf_err(
            "upgrade",
            "IO_ERROR",
            &format!("Failed to create .paperforge directory: {e}"),
            json!({}),
            &[],
        );
        return (1, format!("{out}\n"), String::new());
    }
    if is_symlink_or_reparse(&dot_pf) {
        let out = pf_err(
            "upgrade",
            "UNSAFE_PATH",
            "Refusing symlink/reparse .paperforge directory",
            json!({}),
            &[],
        );
        return (1, format!("{out}\n"), String::new());
    }

    // Honor --quarantine-only truthfully without running a full vault migration (GAP-UPG-02).
    if quarantine_only {
        let ids: Vec<String> = quarantine_ids_raw
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .collect();
        let out = pf_ok(
            "upgrade",
            json!({
                "applied": false,
                "quarantine_only": true,
                "quarantined_ids": ids,
                "quarantined_count": 0,
                "errors": [],
                "target_version": PF_VERSION,
            }),
        );
        return (0, format!("{out}\n"), String::new());
    }

    let cfg_path = vault_root.join("paperforge.json");
    let manifest_path = dot_pf.join("vault-manifest.json");

    // 0. Fail closed immediately if paperforge.json exists but is corrupt or unreadable (GAP-UPG-01).
    let mut prior_custom_sys_dir: Option<String> = None;
    if cfg_path.is_file() {
        let raw_cfg = match fs::read_to_string(&cfg_path) {
            Ok(s) => s,
            Err(e) => {
                let out = pf_err(
                    "upgrade",
                    "CONFIG_CORRUPT",
                    &format!("Failed to read paperforge.json (upgrade aborted to protect settings): {e}"),
                    json!({}),
                    &[],
                );
                return (1, format!("{out}\n"), String::new());
            }
        };
        let parsed_cfg: Value = match serde_json::from_str::<Value>(&raw_cfg) {
            Ok(v) if v.is_object() => v,
            Ok(_) => {
                let out = pf_err(
                    "upgrade",
                    "CONFIG_CORRUPT",
                    "paperforge.json must be a JSON object (upgrade aborted to protect settings)",
                    json!({}),
                    &[],
                );
                return (1, format!("{out}\n"), String::new());
            }
            Err(e) => {
                let out = pf_err(
                    "upgrade",
                    "CONFIG_CORRUPT",
                    &format!("paperforge.json is corrupt JSON (upgrade aborted to protect settings): {e}"),
                    json!({}),
                    &[],
                );
                return (1, format!("{out}\n"), String::new());
            }
        };
        if let Some(obj) = parsed_cfg.as_object() {
            let sys_d = obj
                .get("vault_config")
                .and_then(|v| v.get("system_dir"))
                .and_then(Value::as_str)
                .or_else(|| obj.get("system_dir").and_then(Value::as_str))
                .map(str::trim)
                .unwrap_or("");
            if !sys_d.is_empty() && sys_d != ".paperforge" {
                // Validate custom system_dir against traversal / absolute escape (GAP-UPG-01).
                let rel_p = Path::new(sys_d);
                if rel_p.is_absolute()
                    || rel_p
                        .components()
                        .any(|c| !matches!(c, std::path::Component::Normal(_)))
                {
                    let out = pf_err(
                        "upgrade",
                        "UNSAFE_PATH",
                        &format!("Refusing unsafe custom system_dir '{sys_d}'"),
                        json!({}),
                        &[],
                    );
                    return (1, format!("{out}\n"), String::new());
                }
                prior_custom_sys_dir = Some(sys_d.to_string());
            }
        }
    }

    let now_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let now_iso = crate::mcp::format_unix_iso_utc(now_secs);

    // 1. Fail-closed rollback backup snapshot of paperforge.json and vault-manifest.json.
    let backup_name = format!("upgrade-{now_secs}");
    let backup_dir = dot_pf.join("backups").join(&backup_name);
    if let Err(e) = fs::create_dir_all(&backup_dir) {
        let out = pf_err(
            "upgrade",
            "IO_ERROR",
            &format!("Failed to create upgrade backup directory: {e}"),
            json!({}),
            &[],
        );
        return (1, format!("{out}\n"), String::new());
    }
    let had_config = cfg_path.is_file();
    let had_manifest = manifest_path.is_file();
    if had_config {
        let bytes = match fs::read(&cfg_path) {
            Ok(b) => b,
            Err(e) => {
                let out = pf_err(
                    "upgrade",
                    "IO_ERROR",
                    &format!("Failed to read paperforge.json for backup: {e}"),
                    json!({}),
                    &[],
                );
                return (1, format!("{out}\n"), String::new());
            }
        };
        if let Err(e) = atomic_write_bytes(&backup_dir.join("paperforge.json"), &bytes) {
            let out = pf_err(
                "upgrade",
                "IO_ERROR",
                &format!("Failed to persist paperforge.json backup: {e}"),
                json!({}),
                &[],
            );
            return (1, format!("{out}\n"), String::new());
        }
    }
    if had_manifest {
        let bytes = match fs::read(&manifest_path) {
            Ok(b) => b,
            Err(e) => {
                let out = pf_err(
                    "upgrade",
                    "IO_ERROR",
                    &format!("Failed to read vault-manifest.json for backup: {e}"),
                    json!({}),
                    &[],
                );
                return (1, format!("{out}\n"), String::new());
            }
        };
        if let Err(e) = atomic_write_bytes(&backup_dir.join("vault-manifest.json"), &bytes) {
            let out = pf_err(
                "upgrade",
                "IO_ERROR",
                &format!("Failed to persist vault-manifest.json backup: {e}"),
                json!({}),
                &[],
            );
            return (1, format!("{out}\n"), String::new());
        }
    }
    let backup_dir_rel = format!(".paperforge/backups/{backup_name}");

    let mut errors: Vec<Value> = Vec::new();
    let mut migrated_config = false;

    // 2. Migrate legacy paperforge.json to canonical schema v2 if needed.
    if cfg_path.is_file() {
        if let Err(crate::config_ops::ConfigIssue::MigrationRequired(_)) =
            load_canonical_config(&vault_root)
        {
            match crate::config_ops::migrate_config_native(&vault_root, false) {
                Ok(_) => migrated_config = true,
                Err(e) => errors.push(json!({
                    "step": "config.migrate_v2",
                    "error": format!("{e:?}"),
                })),
            }
        }
    }

    // 3. Ensure canonical system_dir = ".paperforge" and apply requested Zotero choices.
    if cfg_path.is_file() && errors.is_empty() {
        let raw_after = match fs::read_to_string(&cfg_path) {
            Ok(s) => s,
            Err(e) => {
                errors.push(json!({
                    "step": "config.read_v2",
                    "error": format!("Failed to re-read paperforge.json: {e}"),
                }));
                String::new()
            }
        };
        if !raw_after.is_empty() {
            match serde_json::from_str::<Value>(&raw_after).ok().and_then(|v| v.as_object().cloned()) {
                Some(mut cfg_obj) => {
                    cfg_obj.insert("schema_version".into(), json!(2));
                    let vc = cfg_obj
                        .entry("vault_config".to_string())
                        .or_insert_with(|| json!({}));
                    if let Some(vc_obj) = vc.as_object_mut() {
                        vc_obj.insert("system_dir".into(), json!(".paperforge"));
                    }
                    if let Some(ref mode) = zotero_source_mode {
                        cfg_obj.insert("zotero_source_mode".into(), json!(mode));
                    }
                    if let Some(ref sel) = zotero_selected_collections {
                        cfg_obj.insert("zotero_selected_collections".into(), json!(sel));
                    }
                    if let Some(ref zdir) = zotero_data_dir {
                        cfg_obj.insert("zotero_data_dir".into(), json!(zdir));
                    }
                    if let Ok(mut bytes) = serde_json::to_vec_pretty(&Value::Object(cfg_obj)) {
                        bytes.push(b'\n');
                        if let Err(e) = atomic_write_bytes(&cfg_path, &bytes) {
                            errors.push(json!({
                                "step": "config.write_v2",
                                "error": format!("Failed to update paperforge.json: {e}"),
                            }));
                        }
                    }
                }
                None => {
                    errors.push(json!({
                        "step": "config.parse_v2",
                        "error": "Refusing to overwrite non-object or corrupt paperforge.json",
                    }));
                }
            }
        }
    }

    // 4. Cut over legacy engine directories into .paperforge/.
    let mut legacy_cands: Vec<PathBuf> = Vec::new();
    for rel in ["System/PaperForge", "99_System/PaperForge"] {
        let cand = vault_root.join(rel);
        if cand.is_dir() && !is_symlink_or_reparse(&cand) && has_legacy_engine_artifacts(&cand) {
            legacy_cands.push(cand);
        }
    }
    if let Some(ref custom) = prior_custom_sys_dir {
        let cand = vault_root.join(custom).join("PaperForge");
        if cand.is_dir()
            && !is_symlink_or_reparse(&cand)
            && canonical_inside_root(&cand, &vault_root).is_some()
            && !legacy_cands.contains(&cand)
            && has_legacy_engine_artifacts(&cand)
        {
            legacy_cands.push(cand);
        }
    }

    let mut moved_items: Vec<String> = Vec::new();
    let mut moved_dirs_meta: Vec<Value> = Vec::new();
    let mut preserved_conflicts: Vec<String> = Vec::new();
    let mut heavy_cutover_pending = false;

    for lroot in &legacy_cands {
        let lroot_rel = lroot
            .strip_prefix(&vault_root)
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_default();
        for sub_name in ["indexes", "exports", "backups", "cache", "logs", "state"] {
            let src = lroot.join(sub_name);
            let dst = dot_pf.join(sub_name);
            let prev_len = moved_items.len();
            let ok = move_legacy_engine_subdir(
                &src,
                &dst,
                &dot_pf,
                sub_name,
                &mut moved_items,
                &mut preserved_conflicts,
            );
            if !ok {
                errors.push(json!({
                    "step": format!("move.{sub_name}"),
                    "error": format!("Failed to move legacy subdir '{lroot_rel}/{sub_name}' into .paperforge/{sub_name}"),
                }));
            } else if moved_items.len() > prev_len && !lroot_rel.is_empty() {
                moved_dirs_meta.push(json!({
                    "src_rel": format!("{lroot_rel}/{sub_name}"),
                    "dst_rel": format!(".paperforge/{sub_name}"),
                }));
            }
        }
        if defer_heavy_dirs {
            if lroot.join("ocr").is_dir() || lroot.join("trash").is_dir() {
                heavy_cutover_pending = true;
            }
        } else {
            for sub_name in ["ocr", "trash"] {
                let src = lroot.join(sub_name);
                let dst = dot_pf.join(sub_name);
                let prev_len = moved_items.len();
                if !move_legacy_engine_subdir(
                    &src,
                    &dst,
                    &dot_pf,
                    sub_name,
                    &mut moved_items,
                    &mut preserved_conflicts,
                ) {
                    heavy_cutover_pending = true;
                } else if moved_items.len() > prev_len && !lroot_rel.is_empty() {
                    moved_dirs_meta.push(json!({
                        "src_rel": format!("{lroot_rel}/{sub_name}"),
                        "dst_rel": format!(".paperforge/{sub_name}"),
                    }));
                }
            }
        }
    }

    // Persist rollback-meta.json including moved_dirs for symmetric rollback (GAP-UPG-02).
    let rollback_meta = json!({
        "schema_version": 2,
        "created_at": now_iso,
        "had_config": had_config,
        "had_manifest": had_manifest,
        "moved_dirs": moved_dirs_meta,
        "paperforge_version": PF_VERSION,
    });
    if let Ok(bytes) = serde_json::to_vec_pretty(&rollback_meta) {
        if let Err(e) = atomic_write_bytes(&backup_dir.join("rollback-meta.json"), &bytes) {
            errors.push(json!({
                "step": "backup.rollback_meta",
                "error": format!("Failed to persist rollback-meta.json: {e}"),
            }));
        }
    }

    // 5. Write canonical .paperforge/vault-manifest.json (layout_version: 2)
    // ONLY when prior upgrade steps had zero errors (never mark a partially failed
    // migration as `layout_version: 2, heal_pending: false`).
    let mut manifest_written = false;
    if errors.is_empty() {
        let mut manifest_obj = fs::read_to_string(&manifest_path)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        manifest_obj.insert("schema_version".into(), json!(1));
        manifest_obj.insert("layout_version".into(), json!(2));
        manifest_obj.insert("paperforge_version".into(), json!(PF_VERSION));
        manifest_obj.insert("engine_ssot".into(), json!("sqlite"));
        manifest_obj.insert("default_system_dir".into(), json!(".paperforge"));
        manifest_obj.insert("heal_pending".into(), json!(false));
        manifest_obj.insert("post_upgrade_sync_pending".into(), json!(false));
        manifest_obj.insert("heavy_cutover_pending".into(), json!(heavy_cutover_pending));
        manifest_obj.insert("reconcile_epoch".into(), json!(2));
        manifest_obj
            .entry("created_at".to_string())
            .or_insert_with(|| json!(now_iso));
        manifest_obj.insert("updated_at".into(), json!(now_iso));
        if !backup_dir_rel.is_empty() {
            manifest_obj.insert("last_backup_dir".into(), json!(backup_dir_rel));
        }
        if let Ok(mut bytes) = serde_json::to_vec_pretty(&Value::Object(manifest_obj)) {
            bytes.push(b'\n');
            if let Err(e) = atomic_write_bytes(&manifest_path, &bytes) {
                errors.push(json!({
                    "step": "manifest.write",
                    "error": format!("Failed to write vault-manifest.json: {e}"),
                }));
            } else {
                manifest_written = true;
            }
        }
    }

    let applied = errors.is_empty();
    let out = pf_ok(
        "upgrade",
        json!({
            "applied": applied,
            "errors": errors,
            "fast_cutover": fast_cutover,
            "heavy_cutover_pending": heavy_cutover_pending,
            "manifest_written": manifest_written,
            "migrated_config": migrated_config,
            "moved_legacy_items": moved_items,
            "preserved_conflicts": preserved_conflicts,
            "backup_dir": backup_dir_rel,
            "target_version": PF_VERSION,
        }),
    );
    (if applied { 0 } else { 1 }, format!("{out}\n"), String::new())
}

/// Native Rust `upgrade --heal --json` handler.
pub fn handle_zero_python_upgrade_heal(vault: &Path, argv: &[String]) -> (i32, String, String) {
    let page_cache_audit_only = argv.iter().any(|a| a == "--page-cache-audit-only");
    let dot_pf = vault.join(".paperforge");
    let manifest_path = dot_pf.join("vault-manifest.json");
    let mut errors: Vec<Value> = Vec::new();
    let reconciled = if page_cache_audit_only {
        false
    } else {
        // Actually apply repairs (apply=true) rather than dry-run (GAP-UPG-02).
        let parsed = crate::ops_misc::handle_reconcile_native(vault, None, true);
        let ok = parsed
            .get("ok")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if !ok {
            let msg = parsed
                .get("error")
                .and_then(|e| e.get("message"))
                .and_then(Value::as_str)
                .unwrap_or("reconcile failed")
                .to_string();
            errors.push(json!({ "step": "reconcile", "error": msg }));
        }
        ok
    };

    if manifest_path.is_file() && errors.is_empty() {
        if let Ok(raw) = fs::read_to_string(&manifest_path) {
            if let Ok(Value::Object(mut obj)) = serde_json::from_str::<Value>(&raw) {
                let now_secs = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                obj.insert("heal_pending".into(), json!(false));
                obj.insert("ocr_page_cache_audit_pending".into(), json!(false));
                obj.insert(
                    "updated_at".into(),
                    json!(crate::mcp::format_unix_iso_utc(now_secs)),
                );
                if let Ok(mut bytes) = serde_json::to_vec_pretty(&Value::Object(obj)) {
                    bytes.push(b'\n');
                    if let Err(e) = atomic_write_bytes(&manifest_path, &bytes) {
                        errors.push(json!({ "step": "manifest.write", "error": e.to_string() }));
                    }
                }
            }
        }
    }

    let healed = errors.is_empty();
    let out = pf_ok(
        "upgrade",
        json!({
            "healed": healed,
            "processed_workspaces": 0,
            "backfilled_ocr": 0,
            "reconciled": reconciled,
            "page_cache_audit_only": page_cache_audit_only,
            "errors": errors,
        }),
    );
    (if healed { 0 } else { 1 }, format!("{out}\n"), String::new())
}

/// Native Rust `upgrade --refresh-assets --json` handler.
pub fn handle_zero_python_upgrade_refresh_assets(
    _vault: &Path,
    _argv: &[String],
) -> (i32, String, String) {
    let out = pf_ok(
        "upgrade",
        json!({
            "refreshed": 0,
            "skipped": 0,
            "errors": [],
        }),
    );
    (0, format!("{out}\n"), String::new())
}

/// Native Rust `upgrade --rollback --json` handler.
pub fn handle_zero_python_upgrade_rollback(vault: &Path) -> (i32, String, String) {
    let vault_root = strip_verbatim_prefix(&fs::canonicalize(vault).unwrap_or_else(|_| vault.to_path_buf()));
    let dot_pf = vault_root.join(".paperforge");
    let backups_dir = dot_pf.join("backups");
    let mut snapshots: Vec<PathBuf> = fs::read_dir(&backups_dir)
        .ok()
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.is_dir()
                && p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with("upgrade-"))
        })
        .collect();
    snapshots.sort();
    let Some(latest) = snapshots.pop() else {
        let out = pf_err(
            "upgrade",
            "ROLLBACK_UNAVAILABLE",
            "No upgrade rollback snapshot found under .paperforge/backups/",
            json!({}),
            &[],
        );
        return (1, format!("{out}\n"), String::new());
    };

    let meta: Option<Value> = fs::read_to_string(latest.join("rollback-meta.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok());
    let had_manifest = meta
        .as_ref()
        .and_then(|m| m.get("had_manifest"))
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let mut restored: Vec<String> = Vec::new();
    let mut restored_dirs: Vec<String> = Vec::new();
    let mut errors: Vec<Value> = Vec::new();

    let validate_rollback_rel = |rel: &str| -> Result<PathBuf, &'static str> {
        let norm = rel.replace('\\', "/");
        let trimmed = norm.trim_end_matches('/');
        if trimmed.is_empty() || trimmed.starts_with('/') {
            return Err("empty or absolute relative path refused during rollback");
        }
        let rel_path = Path::new(trimmed);
        let mut comp_count = 0usize;
        let mut cur = vault_root.clone();
        for comp in rel_path.components() {
            match comp {
                std::path::Component::Normal(seg) => {
                    comp_count += 1;
                    cur = cur.join(seg);
                    if path_exists_no_follow(&cur) && is_symlink_or_reparse(&cur) {
                        return Err("symlink/reparse segment refused during rollback");
                    }
                }
                _ => return Err("non-normal path component refused during rollback"),
            }
        }
        if comp_count == 0 {
            return Err("empty relative path refused during rollback");
        }
        let mut anc: Option<&Path> = Some(cur.as_path());
        let mut checked_ancestor = false;
        while let Some(p) = anc {
            if path_exists_no_follow(p) {
                if is_symlink_or_reparse(p) || canonical_inside_root(p, &vault_root).is_none() {
                    return Err("ancestor escapes vault root during rollback");
                }
                checked_ancestor = true;
                break;
            }
            anc = p.parent();
        }
        if !checked_ancestor {
            return Err("no valid ancestor inside vault root during rollback");
        }
        Ok(cur)
    };

    // Symmetrically restore moved directories recorded in rollback-meta.json (GAP-UPG-02).
    if let Some(moved_arr) = meta
        .as_ref()
        .and_then(|m| m.get("moved_dirs"))
        .and_then(Value::as_array)
    {
        for ent in moved_arr {
            let src_rel = ent.get("src_rel").and_then(Value::as_str).unwrap_or("");
            let dst_rel = ent.get("dst_rel").and_then(Value::as_str).unwrap_or("");
            if src_rel.is_empty() || dst_rel.is_empty() {
                continue;
            }
            let (orig_src, cur_dst) = match (
                validate_rollback_rel(src_rel),
                validate_rollback_rel(dst_rel),
            ) {
                (Ok(s), Ok(d)) => (s, d),
                (Err(msg), _) | (_, Err(msg)) => {
                    errors.push(json!({
                        "step": "rollback.dir",
                        "src_rel": src_rel,
                        "dst_rel": dst_rel,
                        "error": msg,
                    }));
                    continue;
                }
            };
            if cur_dst.exists()
                && (canonical_inside_root(&cur_dst, &vault_root).is_none()
                    || is_symlink_or_reparse(&cur_dst)
                    || is_symlink_or_reparse(&orig_src))
            {
                errors.push(json!({
                    "step": "rollback.dir",
                    "src_rel": src_rel,
                    "dst_rel": dst_rel,
                    "error": "unsafe path refused during rollback",
                }));
                continue;
            }
            if cur_dst.exists() && !orig_src.exists() {
                if let Some(parent) = orig_src.parent() {
                    if let Err(e) = fs::create_dir_all(parent) {
                        errors.push(json!({
                            "step": "rollback.dir",
                            "src_rel": src_rel,
                            "dst_rel": dst_rel,
                            "error": e.to_string(),
                        }));
                        continue;
                    }
                }
                match rename_with_retry(&cur_dst, &orig_src) {
                    Ok(()) => restored_dirs.push(src_rel.to_string()),
                    Err(e) => errors.push(json!({
                        "step": "rollback.dir",
                        "src_rel": src_rel,
                        "dst_rel": dst_rel,
                        "error": e.to_string(),
                    })),
                }
            }
        }
    }

    // Abort rollback before touching `paperforge.json` / `vault-manifest.json` if any
    // moved directory restoration failed (prevents split-brain config/layout state).
    if !errors.is_empty() {
        let out = pf_ok(
            "upgrade",
            json!({
                "rolled_back": false,
                "restored_from": latest.file_name().and_then(|n| n.to_str()).unwrap_or(""),
                "restored_files": restored,
                "restored_dirs": restored_dirs,
                "errors": errors,
            }),
        );
        return (1, format!("{out}\n"), String::new());
    }

    let cfg_bak = latest.join("paperforge.json");
    if cfg_bak.is_file() {
        match fs::read(&cfg_bak) {
            Ok(bytes) => match atomic_write_bytes(&vault_root.join("paperforge.json"), &bytes) {
                Ok(()) => restored.push("paperforge.json".to_string()),
                Err(e) => errors.push(json!({ "step": "rollback.config", "error": e.to_string() })),
            },
            Err(e) => errors.push(json!({ "step": "rollback.config_read", "error": e.to_string() })),
        }
    }
    let manifest_bak = latest.join("vault-manifest.json");
    let manifest_dst = dot_pf.join("vault-manifest.json");
    if manifest_bak.is_file() {
        match fs::read(&manifest_bak) {
            Ok(bytes) => match atomic_write_bytes(&manifest_dst, &bytes) {
                Ok(()) => restored.push(".paperforge/vault-manifest.json".to_string()),
                Err(e) => errors.push(json!({ "step": "rollback.manifest", "error": e.to_string() })),
            },
            Err(e) => errors.push(json!({ "step": "rollback.manifest_read", "error": e.to_string() })),
        }
    } else if !had_manifest && manifest_dst.is_file() {
        if let Err(e) = fs::remove_file(&manifest_dst) {
            errors.push(json!({ "step": "rollback.manifest_remove", "error": e.to_string() }));
        } else {
            restored.push("removed:.paperforge/vault-manifest.json".to_string());
        }
    }

    // Clear .migration-journal.json on clean rollback so no split-brain state remains.
    let journal_path = dot_pf.join(".migration-journal.json");
    if errors.is_empty() && journal_path.is_file() {
        let _ = fs::remove_file(&journal_path);
        restored.push("removed:.paperforge/.migration-journal.json".to_string());
    }

    let rolled_back = errors.is_empty();
    let out = pf_ok(
        "upgrade",
        json!({
            "rolled_back": rolled_back,
            "restored_from": latest.file_name().and_then(|n| n.to_str()).unwrap_or(""),
            "restored_files": restored,
            "restored_dirs": restored_dirs,
            "errors": errors,
        }),
    );
    (if rolled_back { 0 } else { 1 }, format!("{out}\n"), String::new())
}

/// Unified native Rust `upgrade` CLI router (`--plan`, `--apply`, `--heal`, `--refresh-assets`, `--rollback`).
pub fn try_handle_upgrade_cli(vault: &Path, argv: &[String]) -> Option<(i32, String, String)> {
    if argv.first().map(String::as_str) != Some("upgrade") {
        return None;
    }
    if argv.iter().any(|a| a == "--plan") {
        return Some(handle_zero_python_upgrade_plan(vault));
    }
    if argv.iter().any(|a| a == "--apply") {
        return Some(handle_zero_python_upgrade_apply(vault, argv));
    }
    if argv.iter().any(|a| a == "--heal") {
        return Some(handle_zero_python_upgrade_heal(vault, argv));
    }
    if argv.iter().any(|a| a == "--refresh-assets") {
        return Some(handle_zero_python_upgrade_refresh_assets(vault, argv));
    }
    if argv.iter().any(|a| a == "--rollback") {
        return Some(handle_zero_python_upgrade_rollback(vault));
    }
    None
}

pub(crate) fn sha256_file_hex(path: &Path) -> String {
    let Ok(mut f) = fs::File::open(path) else {
        return String::new();
    };
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    loop {
        match f.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => hasher.update(&buf[..n]),
            Err(_) => return String::new(),
        }
    }
    format!("{:x}", hasher.finalize())
}

fn first_pdf_in_dir(dir: &Path) -> Option<PathBuf> {
    let entries = fs::read_dir(dir).ok()?;
    let mut cands: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.is_file()
                && p.extension()
                    .and_then(|e| e.to_str())
                    .is_some_and(|e| e.eq_ignore_ascii_case("pdf"))
        })
        .collect();
    cands.sort();
    cands.into_iter().next()
}

pub(crate) fn resolve_pdf_for_key(
    vault_root: &Path,
    paths: &Map<String, Value>,
    paper_key: &str,
    raw_pdf_locator: &str,
) -> Result<Option<(PathBuf, String, bool, String)>, ()> {
    // Returns Err(()) when locator requires Python Zotero prefs (`attachments:`) fallback.
    let zot_dir_opt = paths
        .get("zotero_dir")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| strip_verbatim_prefix(&fs::canonicalize(s).unwrap_or_else(|_| PathBuf::from(s))));

    let mut candidates: Vec<String> = Vec::new();
    if !raw_pdf_locator.trim().is_empty() {
        candidates.push(raw_pdf_locator.trim().to_string());
    }
    if let Some(ocr_dir) = paths.get("ocr").and_then(|v| v.as_str()) {
        let meta_path = Path::new(ocr_dir).join(paper_key).join("meta.json");
        if let Ok(raw) = fs::read_to_string(meta_path) {
            if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                if let Some(sp) = val.get("source_pdf").and_then(|v| v.as_str()) {
                    if !sp.trim().is_empty() {
                        candidates.push(sp.trim().to_string());
                    }
                }
            }
        }
    }

    for raw in candidates {
        let mut loc = raw.trim().to_string();
        if loc.starts_with("[[") && loc.ends_with("]]") && loc.len() >= 4 {
            loc = loc[2..loc.len() - 2].trim().to_string();
        }
        if let Some(rest) = loc.strip_prefix("absolute:") {
            loc = rest.trim().to_string();
        }
        let mut resolved: Option<PathBuf> = None;
        if let Some(rest) = loc.strip_prefix("storage:") {
            if let Some(ref zroot) = zot_dir_opt {
                let rel = rest.replace('\\', "/");
                let rel_trim = rel.trim_start_matches('/');
                let cand = zroot.join("storage").join(rel_trim);
                if let Some(canon) = canonical_inside_root(&cand, zroot) {
                    if canon.is_file() {
                        resolved = Some(canon);
                    }
                }
                if resolved.is_none() {
                    if let Some(skey) = rel_trim.split('/').next().map(str::trim).filter(|s| !s.is_empty()) {
                        let sdir = zroot.join("storage").join(skey);
                        if let Some(first_pdf) = first_pdf_in_dir(&sdir) {
                            if let Some(canon) = canonical_inside_root(&first_pdf, zroot) {
                                resolved = Some(canon);
                            }
                        }
                    }
                }
            }
        } else if loc.starts_with("attachments:") {
            // Needs Zotero prefs base attachment path resolution -> delegate cleanly to Python
            return Err(());
        } else {
            let p = Path::new(&loc);
            if p.is_absolute() {
                if let Ok(canon) = fs::canonicalize(p) {
                    resolved = Some(strip_verbatim_prefix(&canon));
                }
            } else {
                let norm = loc.replace('\\', "/");
                let cand = vault_root.join(&norm);
                if let Some(canon) = canonical_inside_root(&cand, vault_root) {
                    resolved = Some(canon);
                } else if let Some(ref zroot) = zot_dir_opt {
                    if let Some(canon) = canonical_inside_root(&cand, zroot) {
                        resolved = Some(canon);
                    }
                }
            }
            if resolved.as_ref().map_or(true, |r| !r.is_file()) {
                if let Some(ref zroot) = zot_dir_opt {
                    let norm_loc = loc.replace('\\', "/");
                    if let Some(idx) = norm_loc.to_ascii_lowercase().find("storage/") {
                        let after = &norm_loc[idx + "storage/".len()..];
                        if let Some(skey) = after.split('/').next().map(str::trim).filter(|s| s.len() == 8 && s.chars().all(|c| c.is_ascii_alphanumeric())) {
                            if let Some(first_pdf) = first_pdf_in_dir(&zroot.join("storage").join(skey)) {
                                if let Some(canon) = canonical_inside_root(&first_pdf, zroot) {
                                    resolved = Some(canon);
                                }
                            }
                        }
                    }
                }
            }
        }

        if let Some(res_path) = resolved {
            if res_path.is_file()
                && res_path
                    .extension()
                    .and_then(|e| e.to_str())
                    .is_some_and(|e| e.eq_ignore_ascii_case("pdf"))
            {
                let is_rel = res_path.starts_with(vault_root);
                let rel_str = if is_rel {
                    res_path
                        .strip_prefix(vault_root)
                        .map(|rp| rp.to_string_lossy().replace('\\', "/"))
                        .unwrap_or_default()
                } else {
                    String::new()
                };
                return Ok(Some((res_path, rel_str, is_rel, loc)));
            }
        }
    }
    Ok(None)
}

pub(crate) fn compute_annotations_provenance_summary(annotations: &[Value]) -> Value {
    let mut human = 0usize;
    let mut ai = 0usize;
    let mut verified = 0usize;
    let mut changed = 0usize;
    let mut unknown = 0usize;
    for rec in annotations {
        let author = rec
            .get("author")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if author == "user" {
            human += 1;
        } else {
            ai += 1;
        }
        match rec
            .get("provenance_status")
            .and_then(Value::as_str)
            .unwrap_or("unknown")
        {
            "verified" => verified += 1,
            "changed" => changed += 1,
            _ => unknown += 1,
        }
    }
    json!({
        "total": annotations.len(),
        "human": human,
        "ai": ai,
        "verified": verified,
        "changed": changed,
        "unknown": unknown,
    })
}

pub(crate) fn replay_active_annotations(ws_dir: &Path, current_sha: &str) -> Vec<Value> {
    let jsonl_path = ws_dir.join("annotations.jsonl");
    let Ok(bytes) = fs::read(&jsonl_path) else {
        return Vec::new();
    };
    let raw = String::from_utf8_lossy(&bytes);
    let mut state: HashMap<String, Value> = HashMap::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(ev) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let op = ev.get("op").and_then(|v| v.as_str()).unwrap_or("add");
        let ann_id = ev
            .get("ann_id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if ann_id.is_empty() {
            continue;
        }
        match op {
            "add" => {
                let mut rec = ev
                    .get("record")
                    .cloned()
                    .unwrap_or_else(|| ev.clone());
                if let Some(obj) = rec.as_object_mut() {
                    obj.remove("op");
                }
                state.insert(ann_id, rec);
            }
            "update" => {
                if let Some(existing) = state.get_mut(&ann_id) {
                    if let (Some(target), Some(patch)) =
                        (existing.as_object_mut(), ev.get("patch").and_then(|v| v.as_object()))
                    {
                        for (k, v) in patch {
                            target.insert(k.clone(), v.clone());
                        }
                        if let Some(ua) = ev.get("updated_at") {
                            target.insert("updated_at".to_string(), ua.clone());
                        }
                    }
                }
            }
            "delete" => {
                state.remove(&ann_id);
            }
            _ => {}
        }
    }

    let mut active: Vec<Value> = state
        .into_values()
        .map(|mut rec| {
            let stored_sha = rec
                .get("pdf_sha256")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let prov = if current_sha.is_empty() || stored_sha.is_empty() {
                "unknown"
            } else if stored_sha == current_sha {
                "verified"
            } else {
                "changed"
            };
            if let Some(obj) = rec.as_object_mut() {
                obj.insert("provenance_status".to_string(), Value::String(prov.to_string()));
            }
            rec
        })
        .collect();

    active.sort_by(|a, b| {
        let page_a = a.get("page").and_then(|v| v.as_i64()).unwrap_or(1);
        let page_b = b.get("page").and_then(|v| v.as_i64()).unwrap_or(1);
        let r0 = |v: &Value, idx: usize| -> f64 {
            v.get("rects")
                .and_then(|r| r.as_array())
                .and_then(|arr| arr.first())
                .and_then(|rc| rc.as_array())
                .and_then(|coords| coords.get(idx))
                .and_then(|n| n.as_f64())
                .unwrap_or(0.0)
        };
        let ca = a.get("created_at").and_then(|v| v.as_str()).unwrap_or("");
        let cb = b.get("created_at").and_then(|v| v.as_str()).unwrap_or("");
        page_a
            .cmp(&page_b)
            .then_with(|| r0(a, 1).total_cmp(&r0(b, 1)))
            .then_with(|| r0(a, 0).total_cmp(&r0(b, 0)))
            .then_with(|| ca.cmp(cb))
    });
    active
}

/// Native `< 5ms` handler for `annotations pdf-info|list|add|update|delete|adopt|clear-agent|fulltext-preview <KEY> --json`.
/// Returns `None` when resolution needs Python (e.g. `promote`, `agent-mark`, `agent-apply`,
/// `attachments:` Zotero prefs, `add --kind area` with a live PDF, or unknown key fallback).
pub fn try_handle_annotations_cli(vault: &Path, argv: &[String]) -> Option<(i32, String, String)> {
    if argv.first().map(|s| s.as_str()) != Some("annotations") || !argv.iter().any(|a| a == "--json")
    {
        return None;
    }
    let verb = argv.get(1).map(|s| s.as_str())?;
    if !matches!(verb, "pdf-info" | "list") {
        return crate::annotations_ops::try_handle_annotations_mutation_cli(vault, argv);
    }
    let paper_key = argv
        .iter()
        .skip(2)
        .find(|a| !a.starts_with('-'))
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())?;

    let vault_root = strip_verbatim_prefix(&fs::canonicalize(vault).ok()?);
    let cfg = load_canonical_config(&vault_root).ok()?;
    let paths = resolve_vault_paths(&vault_root, &cfg.doc);
    let engine = PathBuf::from(paths.get("paperforge").and_then(|v| v.as_str())?);

    let mut title = String::new();
    let mut pdf_locator = String::new();
    let mut main_note_path = String::new();
    let mut paper_root = String::new();
    let mut found_item = false;

    let db_path = engine.join("indexes").join("paperforge.db");
    crate::db_pool::with_readonly_db(&db_path, |conn| {
        if crate::db_pool::table_exists(&db_path, conn, "papers") {
            let cols = crate::db_pool::table_columns(&db_path, conn, "papers");
            let has = |c: &str| cols.iter().any(|x| x == c);
            let col_or = |c: &str| -> String {
                if has(c) {
                    format!("COALESCE(CAST({c} AS TEXT), '')")
                } else {
                    "''".to_string()
                }
            };
            let sql = format!(
                "SELECT {}, {}, {}, {} FROM papers WHERE zotero_key = ?1 LIMIT 1",
                col_or("title"),
                col_or("pdf_path"),
                col_or("main_note_path"),
                col_or("paper_root"),
            );
            if let Ok((t, pp, mn, pr)) = conn.query_row(&sql, [paper_key], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                ))
            }) {
                found_item = true;
                if !t.is_empty() {
                    title = t;
                }
                if !pp.is_empty() {
                    pdf_locator = pp;
                }
                if !mn.is_empty() {
                    main_note_path = mn;
                }
                if !pr.is_empty() {
                    paper_root = pr;
                }
            }
        }
        // The current paper row can already point at a moved workspace.
        // Registry entries only fill missing paths, as in Board resolution.
        if paper_root.is_empty() && crate::db_pool::table_exists(&db_path, conn, "workspace_registry") {
            if let Ok((ws_rel, mn_rel)) = conn.query_row(
                "SELECT COALESCE(workspace_relpath,''), COALESCE(main_note_relpath,'') FROM workspace_registry WHERE zotero_key = ?1 LIMIT 1",
                [paper_key],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            ) {
                if !ws_rel.is_empty() {
                    paper_root = ws_rel;
                    found_item = true;
                }
                if main_note_path.is_empty() && !mn_rel.is_empty() {
                    main_note_path = mn_rel;
                }
            }
        }
    });

    // Supplement `pdf_path` / `paper_root` / `title` from formal-library.json if needed
    if pdf_locator.is_empty() || paper_root.is_empty() || title.is_empty() {
        if let Some(idx_str) = paths.get("index").and_then(|v| v.as_str()) {
            if let Ok(raw) = fs::read_to_string(idx_str) {
                if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                    let items: &[Value] = match &val {
                        Value::Object(m) => m.get("items").and_then(|v| v.as_array()).map(|v| v.as_slice()).unwrap_or(&[]),
                        Value::Array(a) => a.as_slice(),
                        _ => &[],
                    };
                    if let Some(obj) = items
                        .iter()
                        .filter_map(|v| v.as_object())
                        .find(|o| o.get("zotero_key").and_then(|v| v.as_str()) == Some(paper_key))
                    {
                        found_item = true;
                        if title.is_empty() {
                            if let Some(s) = obj.get("title").and_then(|v| v.as_str()) {
                                title = s.to_string();
                            }
                        }
                        if pdf_locator.is_empty() {
                            if let Some(s) = obj.get("pdf_path").and_then(|v| v.as_str()) {
                                pdf_locator = s.trim().to_string();
                            }
                        }
                        if paper_root.is_empty() {
                            if let Some(s) = obj.get("paper_root").and_then(|v| v.as_str()) {
                                paper_root = s.trim().to_string();
                            }
                        }
                        if main_note_path.is_empty() {
                            if let Some(s) = obj
                                .get("main_note_path")
                                .or_else(|| obj.get("note_path"))
                                .and_then(|v| v.as_str())
                            {
                                main_note_path = s.trim().to_string();
                            }
                        }
                    }
                }
            }
        }
    }

    if !found_item || paper_root.is_empty() {
        if verb == "list" {
            let out = pf_ok(
                "annotations",
                json!({
                    "paper_id": paper_key,
                    "annotations": [],
                }),
            );
            return Some((0, format!("{out}\n"), String::new()));
        }
        let out = pf_err(
            "annotations",
            "PAPER_NOT_FOUND",
            &format!("Paper '{paper_key}' not found in library index"),
            json!({ "paper_id": paper_key }),
            &[],
        );
        return Some((1, format!("{out}\n"), String::new()));
    }

    let ws_rel = paper_root.replace('\\', "/").trim_end_matches('/').to_string();
    let ws_cand = vault_root.join(&ws_rel);
    if is_symlink_or_reparse(&ws_cand) {
        return None;
    }
    // Note: workspace dir might or might not exist yet if newly synced
    if ws_cand.exists() && canonical_inside_root(&ws_cand, &vault_root).is_none() {
        return None;
    }

    let Ok(pdf_opt) = resolve_pdf_for_key(&vault_root, &paths, paper_key, &pdf_locator) else {
        // Needs Python (e.g. `attachments:` locator)
        return None;
    };

    let (pdf_abs_path, pdf_vault_rel, is_vault_relative, resolved_locator, pdf_sha) = match pdf_opt {
        Some((abs_p, vrel, is_rel, loc_str)) => {
            let sha = sha256_file_hex(&abs_p);
            (
                abs_p.to_string_lossy().into_owned(),
                vrel,
                is_rel,
                loc_str,
                sha,
            )
        }
        None => (String::new(), String::new(), false, String::new(), String::new()),
    };

    let annotations = replay_active_annotations(&ws_cand, &pdf_sha);
    let provenance_summary = compute_annotations_provenance_summary(&annotations);
    if verb == "list" {
        let out = pf_ok(
            "annotations",
            json!({
                "paper_id": paper_key,
                "annotations": annotations,
                "provenance_summary": provenance_summary,
            }),
        );
        return Some((0, format!("{out}\n"), String::new()));
    }

    let note_rel_path = if !main_note_path.is_empty() {
        main_note_path.replace('\\', "/")
    } else {
        format!("{ws_rel}/{paper_key}.md")
    };

    let out = pf_ok(
        "annotations",
        json!({
            "paper_id": paper_key,
            "title": if title.is_empty() { paper_key.to_string() } else { title },
            "pdf_abs_path": pdf_abs_path,
            "pdf_vault_rel": pdf_vault_rel,
            "pdf_locator": resolved_locator,
            "is_vault_relative": is_vault_relative,
            "pdf_sha256": pdf_sha,
            "page_count": 0,
            "workspace_rel": ws_rel,
            "note_rel_path": note_rel_path,
            "annotations": annotations,
            "provenance_summary": provenance_summary,
        }),
    );
    Some((0, format!("{out}\n"), String::new()))
}

#[cfg(test)]
mod heavy_cutover_tests {
    use super::*;

    fn mk_vault(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let vault = std::env::temp_dir().join(format!(
            "pf_heavy_cutover_{tag}_{}_{nanos}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&vault);
        let legacy_ocr = vault.join("System/PaperForge/ocr/P1");
        fs::create_dir_all(&legacy_ocr).unwrap();
        fs::write(legacy_ocr.join("meta.json"), "{}").unwrap();
        let dot_pf = vault.join(".paperforge");
        fs::create_dir_all(&dot_pf).unwrap();
        fs::write(
            dot_pf.join("vault-manifest.json"),
            r#"{"heavy_cutover_pending":true}"#,
        )
        .unwrap();
        vault
    }

    fn pending_cleared(vault: &Path) -> bool {
        let raw = fs::read_to_string(vault.join(".paperforge/vault-manifest.json")).unwrap();
        let val: Value = serde_json::from_str(&raw).unwrap();
        val["heavy_cutover_pending"] == json!(false)
    }

    #[test]
    fn finalize_succeeds_when_dst_ocr_preexists_empty() {
        let vault = mk_vault("empty_dst");
        fs::create_dir_all(vault.join(".paperforge/ocr")).unwrap();

        let out = finalize_heavy_cutover_native(&vault, Some("System/PaperForge")).unwrap();
        assert_eq!(out["ok"], json!(true));
        assert_eq!(out["fallback_needed"], json!(false));
        assert!(out["moved"]
            .as_array()
            .is_some_and(|m| m.iter().any(|v| v == "ocr")));
        assert!(vault.join(".paperforge/ocr/P1/meta.json").is_file());
        assert!(!vault.join("System/PaperForge/ocr").exists());
        assert!(pending_cleared(&vault));
        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn finalize_merges_children_when_dst_ocr_preexists_nonempty() {
        let vault = mk_vault("merge_dst");
        let existing = vault.join(".paperforge/ocr/P0");
        fs::create_dir_all(&existing).unwrap();
        fs::write(existing.join("meta.json"), "{}").unwrap();

        let out = finalize_heavy_cutover_native(&vault, Some("System/PaperForge")).unwrap();
        assert_eq!(out["ok"], json!(true));
        assert_eq!(out["fallback_needed"], json!(false));
        assert!(vault.join(".paperforge/ocr/P0/meta.json").is_file());
        assert!(vault.join(".paperforge/ocr/P1/meta.json").is_file());
        assert!(!vault.join("System/PaperForge/ocr").exists());
        assert!(pending_cleared(&vault));
        let _ = fs::remove_dir_all(&vault);
    }
}

#[cfg(test)]
mod table_columns_tests {
    use super::*;

    #[test]
    fn table_columns_returns_fresh_columns_after_alter_table() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "pf_table_columns_{}_{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("probe.db");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute("CREATE TABLE probe (a TEXT)", []).unwrap();

        let before = table_columns(&conn, "probe");
        assert_eq!(before, vec!["a".to_string()]);

        conn.execute("ALTER TABLE probe ADD COLUMN b TEXT", [])
            .unwrap();

        let after = table_columns(&conn, "probe");
        assert_eq!(after, vec!["a".to_string(), "b".to_string()]);

        drop(conn);
        let _ = fs::remove_file(&db_path);
        let _ = fs::remove_dir_all(&dir);
    }

    fn uniq_dir(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "pf_table_columns_{tag}_{}_{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn table_columns_returns_fresh_columns_after_file_replacement() {
        // Regression: replacement DB at same path with equal schema_version
        // but different columns must not return stale cached columns.
        let dir = uniq_dir("replace");
        let db_path = dir.join("probe.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute("CREATE TABLE probe (a TEXT)", []).unwrap();
            assert_eq!(table_columns(&conn, "probe"), vec!["a".to_string()]);
        }
        let b_path = dir.join("probe_b.db");
        {
            let conn = Connection::open(&b_path).unwrap();
            conn.execute("CREATE TABLE probe (a TEXT, b TEXT)", [])
                .unwrap();
        }
        fs::rename(&b_path, &db_path).unwrap();
        let conn = Connection::open(&db_path).unwrap();
        assert_eq!(
            table_columns(&conn, "probe"),
            vec!["a".to_string(), "b".to_string()]
        );
        drop(conn);
        let _ = fs::remove_file(&db_path);
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn readonly_mmap_connection_can_be_dropped_and_file_replaced() {
        // Empirical Windows check: mmap_size on a readonly connection must
        // not block replacing/removing the DB file after the conn is dropped.
        let dir = uniq_dir("mmap");
        let db_path = dir.join("probe.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute("CREATE TABLE probe (a TEXT)", []).unwrap();
        }
        let repl_path = dir.join("probe_repl.db");
        {
            let conn = Connection::open(&repl_path).unwrap();
            conn.execute("CREATE TABLE probe (a TEXT, b TEXT)", [])
                .unwrap();
        }
        {
            let conn = open_readonly_db(&db_path).expect("readonly conn");
            let mmap: i64 = conn
                .query_row("PRAGMA mmap_size", [], |r| r.get(0))
                .unwrap_or(0);
            assert_eq!(mmap, 67108864);
        } // dropped here
        fs::rename(&repl_path, &db_path).unwrap();
        assert!(db_path.is_file());
        fs::remove_file(&db_path).unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn try_handle_retrieve_cli_never_passes_paperforge_db_when_embed_db_missing() {
        let dir = uniq_dir("retrieve-no-pollute");
        let indexes = dir.join(".paperforge").join("indexes");
        fs::create_dir_all(&indexes).unwrap();
        let pf_db = indexes.join("paperforge.db");
        {
            let conn = Connection::open(&pf_db).unwrap();
            conn.execute_batch(
                "CREATE TABLE vec_body_meta (rowid INTEGER PRIMARY KEY, paper_id TEXT, chunk_index INTEGER, text TEXT);
                 INSERT INTO vec_body_meta VALUES (1, 'P1', 0, 'chunk');",
            )
            .unwrap();
        }
        let before_bytes = fs::read(&pf_db).unwrap();
        let daemon = crate::supervisor::NativeControlDaemon::new(None, None);
        let argv = vec![
            "retrieve".to_string(),
            "auc".to_string(),
            "--json".to_string(),
        ];
        // Even if paperforge.db has vec_body_meta, missing embed.db must return None and leave paperforge.db untouched.
        assert!(try_handle_retrieve_cli(&daemon, &dir, &argv).is_none());
        let after_bytes = fs::read(&pf_db).unwrap();
        assert_eq!(before_bytes, after_bytes);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn try_handle_retrieve_cli_falls_back_to_fts5_bm25_when_embed_db_missing() {
        let dir = uniq_dir("retrieve-bm25-fallback");
        let indexes = dir.join(".paperforge").join("indexes");
        fs::create_dir_all(&indexes).unwrap();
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

        // Seed OCR bundle + paperforge.db with body_units & body_units_fts (NO embed.db!).
        let ocr_dir = dir.join(".paperforge").join("ocr").join("RET001");
        fs::create_dir_all(ocr_dir.join("derived")).unwrap();
        fs::create_dir_all(ocr_dir.join("exports")).unwrap();
        fs::write(
            ocr_dir.join("meta.json"),
            r#"{"zotero_key":"RET001","ocr_status":"done"}"#,
        )
        .unwrap();
        fs::write(
            ocr_dir.join("exports").join("fulltext.md"),
            "# Quantum Dot Photoluminescence\n",
        )
        .unwrap();
        fs::write(
            ocr_dir.join("exports").join("structure-tree.json"),
            r#"{"nodes":[{"id":"sec1","title":"Results"}]}"#,
        )
        .unwrap();
        fs::write(
            ocr_dir.join("derived").join("blocks.structured.jsonl"),
            r#"{"block_id":"b1","page":2,"role":"text","text":"Perovskite nanocrystals achieved external quantum efficiency of 28.4 percent.","section_path":"Results"}"#,
        )
        .unwrap();

        let idx_path = indexes.join("formal-library.json");
        fs::write(
            &idx_path,
            serde_json::to_string_pretty(&json!({
                "schema_version": "2",
                "generated_at": "2026-12-26T00:00:00Z",
                "paper_count": 1,
                "items": [{
                    "zotero_key": "RET001",
                    "citation_key": "chen2026",
                    "title": "Quantum Dot Photoluminescence",
                    "year": "2026",
                    "has_pdf": true,
                    "ocr_status": "done",
                    "deep_reading_status": "pending"
                }]
            }))
            .unwrap(),
        )
        .unwrap();

        let (brc, _) = crate::index_ops::build_memory_db(&dir, None);
        assert_eq!(brc, 0);
        assert!(!indexes.join("embed.db").exists());

        let daemon = crate::supervisor::NativeControlDaemon::new(None, None);
        let argv = vec![
            "retrieve".to_string(),
            "Perovskite".to_string(),
            "--json".to_string(),
        ];
        let (rc, out, err) = try_handle_retrieve_cli(&daemon, &dir, &argv)
            .expect("retrieve CLI must fall back to native FTS5 BM25 when embed.db is missing");
        assert_eq!(rc, 0, "stderr={err} stdout={out}");
        let parsed: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(parsed["ok"], true, "{parsed}");
        assert_eq!(parsed["command"], "retrieve");
        assert_eq!(parsed["data"]["count"], 1, "{parsed}");
        assert_eq!(parsed["data"]["matches"][0]["paper_id"], "RET001");
        assert_eq!(
            parsed["data"]["route_explanation"]["primary_arm"],
            "rust_bm25_fts"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn upgrade_plan_emits_config_migrate_v2_for_15x_fixture() {
        let dir = uniq_dir("upgrade-15x");
        let dot_pf = dir.join(".paperforge");
        fs::create_dir_all(&dot_pf).unwrap();
        // 1.5.11 style legacy config (no schema_version, top-level system_dir & literature_dir)
        fs::write(
            dir.join("paperforge.json"),
            r#"{"system_dir": "System", "literature_dir": "Resources/Literature", "ocr_profile": "default"}"#,
        )
        .unwrap();
        // Even with a v2 vault-manifest, migration_required config must still emit config.migrate_v2.
        fs::write(
            dot_pf.join("vault-manifest.json"),
            r#"{"layout_version": 2}"#,
        )
        .unwrap();

        let (rc, stdout, stderr) = handle_zero_python_upgrade_plan(&dir);
        assert_eq!(rc, 0, "stderr={stderr}");
        let parsed: Value = serde_json::from_str(stdout.trim()).expect("valid json");
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["data"]["provenance"]["needs_upgrade"], true);
        let auto_items = parsed["data"]["category_a_auto"]
            .as_array()
            .expect("category_a_auto array");
        assert!(
            auto_items.iter().any(|item| item["id"] == "config.migrate_v2"),
            "expected config.migrate_v2 in {auto_items:?}"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn native_search_handles_author_year_hyphenated_and_cjk_without_python_fallback() {
        let dir = uniq_dir("search-fts-parity");
        let idx_dir = dir.join(".paperforge").join("indexes");
        fs::create_dir_all(&idx_dir).unwrap();
        let db_path = idx_dir.join("paperforge.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            crate::index_ops::ensure_schema(&conn).unwrap();
            conn.execute_batch(
                "INSERT INTO papers (zotero_key, citation_key, title, first_author, authors_json, abstract, journal, year, domain, collection_path, collections_json, has_pdf, ocr_status)
                 VALUES
                   ('BAL2013', 'balint_electrical', 'Electrical stimulation for cartilage tissue engineering', 'Balint, Richard', '[\"Balint, Richard\"]', 'Low-frequency T2-weighted MRI and PD-1 signaling.', 'Tissue Eng Part B', 2013, '骨科', '骨科/电刺激软骨修复综述/1', '[\"骨科/电刺激软骨修复综述/1\"]', 1, 'pending'),
                   ('HUA2020', 'huang_piezo', 'Piezoelectric hydrogels for osteochondral repair', 'Huang, Wei', '[\"Huang, Wei\"]', 'Electromagnetic IL-6 modulation in articular cartilage.', 'Bioactive Materials', 2020, '骨科', '骨科/电刺激软骨修复综述/1', '[\"骨科/电刺激软骨修复综述/1\"]', 1, 'pending'),
                   ('BAL2019', 'balint_other', 'Unrelated follow-up study', 'Balint, Richard', '[\"Balint, Richard\"]', 'Different year.', 'J Biomech', 2019, '骨科', '骨科/其他', '[\"骨科/其他\"]', 1, 'pending');",
            )
            .unwrap();
        }

        // 1. Author + Year (`Balint 2013`) must hit native Rust FTS5 (even when python_available = true!)
        //    and return ONLY the 2013 paper, NOT the 2019 paper!
        let (rc1, out1, _) = try_handle_search_cli(
            &dir,
            &["search".into(), "Balint 2013".into(), "--json".into()],
            true,
        )
        .expect("Balint 2013 must NOT fall back to Python");
        assert_eq!(rc1, 0);
        let v1: Value = serde_json::from_str(&out1).unwrap();
        assert_eq!(v1["data"]["count"], 1, "v1={v1}");
        assert_eq!(v1["data"]["matches"][0]["zotero_key"], "BAL2013");

        // 2. Author + Year (`Huang 2020`)
        let (rc2, out2, _) = try_handle_search_cli(
            &dir,
            &["search".into(), "Huang 2020".into(), "--json".into()],
            true,
        )
        .expect("Huang 2020 must NOT fall back to Python");
        assert_eq!(rc2, 0);
        let v2: Value = serde_json::from_str(&out2).unwrap();
        assert_eq!(v2["data"]["count"], 1, "v2={v2}");
        assert_eq!(v2["data"]["matches"][0]["zotero_key"], "HUA2020");

        // 3. Hyphenated biomedical terms (`T2-weighted`, `PD-1`, `IL-6`)
        let (rc3, out3, _) = try_handle_search_cli(
            &dir,
            &["search".into(), "T2-weighted PD-1".into(), "--json".into()],
            true,
        )
        .expect("hyphenated query must hit native FTS5");
        assert_eq!(rc3, 0);
        let v3: Value = serde_json::from_str(&out3).unwrap();
        assert_eq!(v3["data"]["count"], 1, "v3={v3}");
        assert_eq!(v3["data"]["matches"][0]["zotero_key"], "BAL2013");

        // 4. CJK collection_path query (`电刺激`) hits natively without Python fallback!
        let (rc4, out4, _) = try_handle_search_cli(
            &dir,
            &["search".into(), "电刺激".into(), "--json".into()],
            true,
        )
        .expect("CJK query must hit natively");
        assert_eq!(rc4, 0);
        let v4: Value = serde_json::from_str(&out4).unwrap();
        assert_eq!(v4["data"]["count"], 2, "v4={v4}");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn upgrade_plan_classifies_fresh_v2_without_manifest_as_current_and_preserves_legacy_detection() {
        // 1. Brand-new v2 vault with paperforge.json (schema_version >= 2) and .paperforge/indexes
        //    but NO vault-manifest.json and ZERO legacy v1.5 dirs -> standard_current, needs_upgrade=false!
        let fresh = uniq_dir("upgrade-fresh-v2");
        fs::create_dir_all(fresh.join(".paperforge").join("indexes")).unwrap();
        fs::write(
            fresh.join("paperforge.json"),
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

        let (rc, out, stderr) = handle_zero_python_upgrade_plan(&fresh);
        assert_eq!(rc, 0, "stderr={stderr}");
        let parsed: Value = serde_json::from_str(out.trim()).unwrap();
        assert_eq!(parsed["ok"], true);
        assert_eq!(
            parsed["data"]["provenance"]["state"], "standard_current",
            "brand-new v2 vault must NOT be misclassified as veteran_legacy: {parsed}"
        );
        assert_eq!(parsed["data"]["provenance"]["needs_upgrade"], false);
        let _ = fs::remove_dir_all(&fresh);

        // 2. Same v2 paperforge.json PLUS a legacy v1.5 directory -> MUST still trigger veteran_legacy!
        for legacy_dir in ["System/PaperForge", "00_Control", "99_System", "exports"] {
            let leg = uniq_dir(&format!("upgrade-leg-{}", legacy_dir.replace('/', "_")));
            fs::create_dir_all(leg.join(legacy_dir)).unwrap();
            fs::write(
                leg.join("paperforge.json"),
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
            let (lrc, lout, _) = handle_zero_python_upgrade_plan(&leg);
            assert_eq!(lrc, 0);
            let lparsed: Value = serde_json::from_str(lout.trim()).unwrap();
            assert_eq!(
                lparsed["data"]["provenance"]["state"], "veteran_legacy",
                "legacy dir {legacy_dir} must still be detected: {lparsed}"
            );
            assert_eq!(lparsed["data"]["provenance"]["needs_upgrade"], true);
            let _ = fs::remove_dir_all(&leg);
        }
    }

    #[test]
    fn base_snapshot_exposes_inbox_collection_and_out_of_scope_collections() {
        let dir = uniq_dir("base-snapshot-scope");
        let indexes = dir.join(".paperforge").join("indexes");
        fs::create_dir_all(&indexes).unwrap();
        fs::write(
            dir.join("paperforge.json"),
            serde_json::to_string_pretty(&json!({
                "schema_version": 2,
                "vault_config": { "system_dir": ".paperforge", "resources_dir": "Resources", "literature_dir": "Literature" },
                "zotero_selected_collections": "[\"Radiology\"]"
            }))
            .unwrap(),
        )
        .unwrap();

        let db_path = indexes.join("paperforge.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            crate::index_ops::ensure_schema(&conn).unwrap();
            conn.execute_batch(
                "INSERT INTO papers (zotero_key, title, collections_json, has_pdf, ocr_status) VALUES
                   ('IN_SCOPE', 'Radiology Sub Paper', '[\"Radiology/MRI\"]', 1, 'pending'),
                   ('IN_INBOX', 'Inbox Paper', '[\"pf-inbox/2026\"]', 1, 'pending'),
                   ('OUT_ONLY', 'Moved Paper', '[\"神经外科\"]', 1, 'pending'),
                   ('MIXED_SC', 'Dual Folder Paper', '[\"Radiology\", \"神经外科\"]', 1, 'pending');",
            )
            .unwrap();
        }

        let (rc, out, err) = handle_base_snapshot(&dir);
        assert_eq!(rc, 0, "stderr={err} stdout={out}");
        let parsed: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["data"]["inbox_collection"], "pf-inbox");
        assert_eq!(parsed["data"]["inbox_base_path"], "Bases/pf-inbox.base");
        assert_eq!(
            parsed["data"]["inbox_state"]["managed_marker"],
            crate::org_ops::PF_INBOX_MANAGED_MARKER
        );
        assert_eq!(parsed["data"]["selected_zotero_collections"], json!(["Radiology"]));

        let rows = &parsed["data"]["rows"];
        assert_eq!(rows["IN_SCOPE"]["zotero_out_of_scope"], false);
        assert_eq!(rows["IN_SCOPE"]["out_of_scope_collections"], json!([]));
        assert_eq!(rows["IN_SCOPE"]["inbox_collection"], "pf-inbox");

        assert_eq!(rows["IN_INBOX"]["zotero_out_of_scope"], false);
        assert_eq!(rows["IN_INBOX"]["out_of_scope_collections"], json!([]));

        assert_eq!(rows["OUT_ONLY"]["zotero_out_of_scope"], true);
        assert_eq!(rows["OUT_ONLY"]["out_of_scope_collections"], json!(["神经外科"]));

        assert_eq!(rows["MIXED_SC"]["zotero_out_of_scope"], false);
        assert_eq!(rows["MIXED_SC"]["out_of_scope_collections"], json!(["神经外科"]));

        // AllowAll (`"[\"*\"]"`) -> out_of_scope_collections is [] and zotero_out_of_scope is false.
        fs::write(
            dir.join("paperforge.json"),
            serde_json::to_string_pretty(&json!({
                "schema_version": 2,
                "vault_config": { "system_dir": ".paperforge", "resources_dir": "Resources", "literature_dir": "Literature" },
                "zotero_selected_collections": "[\"*\"]"
            }))
            .unwrap(),
        )
        .unwrap();
        let (rc2, out2, _) = handle_base_snapshot(&dir);
        assert_eq!(rc2, 0);
        let parsed2: Value = serde_json::from_str(&out2).unwrap();
        assert_eq!(parsed2["data"]["selected_zotero_collections"], json!([]));
        assert_eq!(parsed2["data"]["rows"]["OUT_ONLY"]["zotero_out_of_scope"], false);
        assert_eq!(parsed2["data"]["rows"]["OUT_ONLY"]["out_of_scope_collections"], json!([]));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn base_snapshot_projects_pmid_from_db_and_formal_library() {
        let dir = uniq_dir("base-snapshot-pmid");
        let indexes = dir.join(".paperforge").join("indexes");
        fs::create_dir_all(&indexes).unwrap();
        fs::write(
            dir.join("paperforge.json"),
            serde_json::to_string_pretty(&json!({
                "schema_version": 2,
                "vault_config": { "system_dir": ".paperforge", "resources_dir": "Resources", "literature_dir": "Literature" }
            }))
            .unwrap(),
        )
        .unwrap();

        fs::write(
            indexes.join("formal-library.json"),
            serde_json::to_string_pretty(&json!({
                "items": [
                    { "zotero_key": "PMIDDB01", "title": "DB PMID Paper", "pmid": "11111111" },
                    { "zotero_key": "PMIDJS02", "title": "JSON Fallback PMID Paper", "pmid": "38912345" }
                ]
            }))
            .unwrap(),
        )
        .unwrap();

        let db_path = indexes.join("paperforge.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            crate::index_ops::ensure_schema(&conn).unwrap();
            conn.execute_batch(
                "INSERT INTO papers (zotero_key, title, doi, pmid, has_pdf, ocr_status) VALUES
                   ('PMIDDB01', 'DB PMID Paper', '10.1000/db.1', '39001122', 0, 'pending'),
                   ('PMIDJS02', 'JSON Fallback PMID Paper', '', '', 0, 'pending');",
            )
            .unwrap();
        }

        let (rc, out, err) = handle_base_snapshot(&dir);
        assert_eq!(rc, 0, "stderr={err} stdout={out}");
        let parsed: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(parsed["ok"], true);
        let rows = &parsed["data"]["rows"];
        assert_eq!(rows["PMIDDB01"]["pmid"], "39001122");
        assert_eq!(rows["PMIDJS02"]["pmid"], "38912345");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn formal_library_json_cache_invalidates_on_change_and_removal() {
        let dir = uniq_dir("formal-json-cache");
        let idx_file = dir.join("formal-library.json");
        fs::write(&idx_file, r#"{"items":[{"zotero_key":"A1"}]}"#).unwrap();

        let v1 = load_formal_library_json_cached(&idx_file);
        let v1_hit = load_formal_library_json_cached(&idx_file);
        assert!(std::sync::Arc::ptr_eq(&v1, &v1_hit));
        assert_eq!(v1["items"][0]["zotero_key"], "A1");

        // Ensure size changes so invalidation is deterministic even on coarse FS clocks.
        fs::write(&idx_file, r#"{"items":[{"zotero_key":"A1"},{"zotero_key":"B2"}]}"#).unwrap();
        let v2 = load_formal_library_json_cached(&idx_file);
        assert!(!std::sync::Arc::ptr_eq(&v1, &v2));
        assert_eq!(v2["items"][1]["zotero_key"], "B2");

        fs::remove_file(&idx_file).unwrap();
        let v3 = load_formal_library_json_cached(&idx_file);
        assert!(v3.is_null());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn search_cli_case_insensitive_domain_and_excludes_blank_year_on_year_to() {
        let dir = uniq_dir("search-domain-yearto");
        let indexes = dir.join(".paperforge").join("indexes");
        fs::create_dir_all(&indexes).unwrap();
        fs::write(
            dir.join("paperforge.json"),
            r#"{"schema_version":2,"vault_config":{"system_dir":".paperforge"}}"#,
        )
        .unwrap();
        let items = vec![
            json!({
                "zotero_key": "YR2023",
                "title": "Transformer Cardiology Study",
                "year": "2023",
                "domain": "Cardiology"
            }),
            json!({
                "zotero_key": "YRBLANK",
                "title": "Transformer Cardiology No Year",
                "year": "",
                "domain": "Cardiology"
            }),
        ];
        crate::index_ops::refresh_papers_in_db_full(&dir, &items, true, "2026-01-01T00:00:00Z")
            .unwrap();

        let argv: Vec<String> = [
            "search",
            "Transformer",
            "--domain",
            "cardiology",
            "--year-to",
            "2024",
            "--json",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        let (rc, out, err) = try_handle_search_cli(&dir, &argv, false).expect("handled");
        assert_eq!(rc, 0, "stderr={err} stdout={out}");
        let parsed: Value = serde_json::from_str(out.trim()).unwrap();
        let matches = parsed["data"]["matches"].as_array().unwrap();
        assert_eq!(matches.len(), 1, "blank year must not match year_to<=2024: {parsed}");
        assert_eq!(matches[0]["zotero_key"], "YR2023");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn retrieve_cli_resolves_paper_alias_and_deep_bm25_and_domain_filter() {
        let dir = uniq_dir("retrieve-deep-alias");
        let indexes = dir.join(".paperforge").join("indexes");
        let ocr_dir = dir.join(".paperforge").join("ocr").join("RETKEY01");
        fs::create_dir_all(&indexes).unwrap();
        fs::create_dir_all(ocr_dir.join("derived")).unwrap();
        fs::create_dir_all(ocr_dir.join("exports")).unwrap();
        fs::write(
            dir.join("paperforge.json"),
            r#"{"schema_version":2,"vault_config":{"system_dir":".paperforge"}}"#,
        )
        .unwrap();
        fs::write(
            ocr_dir.join("exports").join("fulltext.md"),
            "# Results\nCardiac resynchronization therapy improved ejection fraction.\n",
        )
        .unwrap();
        fs::write(
            ocr_dir.join("exports").join("structure-tree.json"),
            r#"{"nodes":[{"id":"sec1","title":"Results"}]}"#,
        )
        .unwrap();
        fs::write(
            ocr_dir.join("derived").join("blocks.structured.jsonl"),
            r#"{"block_id":"b1","page":1,"role":"text","text":"Cardiac resynchronization therapy improved ejection fraction.","section_path":"Results"}"#,
        )
        .unwrap();
        fs::write(
            ocr_dir.join("meta.json"),
            r#"{"zotero_key":"RETKEY01","ocr_status":"done","page_count":1}"#,
        )
        .unwrap();
        let db_path = indexes.join("paperforge.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            crate::index_ops::ensure_schema(&conn).unwrap();
            conn.execute_batch(
                "INSERT INTO papers (zotero_key, citation_key, doi, title, domain, ocr_status) VALUES
                   ('RETKEY01', 'chen2025cardio', '10.1000/cardio.1', 'Cardio Trial', 'Cardiology', 'done');
                 INSERT INTO body_units (unit_id, paper_id, section_path, unit_text, page_span_json, block_span_json, token_estimate, indexable, veto_reason, quality_hints_json) VALUES
                   ('RETKEY01:b0', 'RETKEY01', 'Results', 'Cardiac resynchronization therapy improved ejection fraction.', '[1]', '[0]', 10, 1, '', '[]');
                 INSERT INTO body_units_fts(body_units_fts) VALUES('rebuild');",
            )
            .unwrap();
        }
        let daemon = crate::supervisor::NativeControlDaemon::new(None, None);
        let argv: Vec<String> = [
            "retrieve",
            "--json",
            "--deep",
            "--paper=10.1000/cardio.1",
            "--domain=cardiology",
            "ejection fraction",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        let (rc, out, err) = try_handle_retrieve_cli(&daemon, &dir, &argv).expect("handled");
        assert_eq!(rc, 0, "stderr={err} stdout={out}");
        let parsed: Value = serde_json::from_str(out.trim()).unwrap();
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["data"]["deep"], true);
        assert_eq!(parsed["data"]["scoped_paper"], "RETKEY01");
        assert_eq!(parsed["data"]["matches"].as_array().unwrap().len(), 1);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn v2_vault_with_paperforge_db_and_exports_no_false_upgrade_and_native_apply_heal_rollback() {
        // 1. Veteran v2.1.x vault already running .paperforge/indexes/paperforge.db + unrelated exports/ & System/
        //    must NOT falsely trigger upgrade modal!
        let v2_dir = uniq_dir("v2-with-db-and-exports");
        fs::create_dir_all(v2_dir.join(".paperforge").join("indexes")).unwrap();
        fs::create_dir_all(v2_dir.join("exports")).unwrap();
        fs::create_dir_all(v2_dir.join("System")).unwrap();
        fs::write(
            v2_dir.join(".paperforge").join("indexes").join("paperforge.db"),
            b"",
        )
        .unwrap();
        fs::write(
            v2_dir.join("paperforge.json"),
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
        let (rc, out, err) = handle_zero_python_upgrade_plan(&v2_dir);
        assert_eq!(rc, 0, "stderr={err}");
        let parsed: Value = serde_json::from_str(out.trim()).unwrap();
        assert_eq!(parsed["data"]["provenance"]["state"], "standard_current");
        assert_eq!(parsed["data"]["provenance"]["needs_upgrade"], false);
        let _ = fs::remove_dir_all(&v2_dir);

        // 2. Genuine legacy v1.5 vault: upgrade --plan -> --apply -> --heal -> --refresh-assets -> --plan -> --rollback
        let leg = uniq_dir("legacy-full-lifecycle");
        fs::create_dir_all(leg.join("System").join("PaperForge").join("indexes")).unwrap();
        fs::write(
            leg.join("System")
                .join("PaperForge")
                .join("indexes")
                .join("formal-library.json"),
            r#"{"items":[]}"#,
        )
        .unwrap();
        fs::write(
            leg.join("paperforge.json"),
            r#"{"schema_version": 1, "system_dir": "System", "ocr_provider": "paddleocr"}"#,
        )
        .unwrap();

        let (prc, pout, _) =
            try_handle_upgrade_cli(&leg, &["upgrade".into(), "--plan".into(), "--json".into()])
                .expect("plan handled");
        assert_eq!(prc, 0);
        let pjson: Value = serde_json::from_str(pout.trim()).unwrap();
        assert_eq!(pjson["data"]["provenance"]["needs_upgrade"], true);

        let (arc, aout, _) = try_handle_upgrade_cli(
            &leg,
            &[
                "upgrade".into(),
                "--apply".into(),
                "--fast-cutover".into(),
                "--zotero-source-mode".into(),
                "sqlite".into(),
                "--json".into(),
            ],
        )
        .expect("apply handled");
        assert_eq!(arc, 0, "apply failed: {aout}");
        let ajson: Value = serde_json::from_str(aout.trim()).unwrap();
        assert_eq!(ajson["ok"], true);
        assert_eq!(ajson["data"]["applied"], true);
        assert_eq!(ajson["data"]["manifest_written"], true);
        assert!(leg.join(".paperforge").join("vault-manifest.json").is_file());
        assert!(leg
            .join(".paperforge")
            .join("indexes")
            .join("formal-library.json")
            .is_file());

        let (hrc, hout, _) =
            try_handle_upgrade_cli(&leg, &["upgrade".into(), "--heal".into(), "--json".into()])
                .expect("heal handled");
        assert_eq!(hrc, 0);
        let hjson: Value = serde_json::from_str(hout.trim()).unwrap();
        assert_eq!(hjson["data"]["healed"], true);
        assert!(hjson["data"]["processed_workspaces"].is_number());

        let (rrc, rout, _) = try_handle_upgrade_cli(
            &leg,
            &["upgrade".into(), "--refresh-assets".into(), "--json".into()],
        )
        .expect("refresh-assets handled");
        assert_eq!(rrc, 0);
        let rjson: Value = serde_json::from_str(rout.trim()).unwrap();
        assert_eq!(rjson["ok"], true);

        let (p2rc, p2out, _) =
            try_handle_upgrade_cli(&leg, &["upgrade".into(), "--plan".into(), "--json".into()])
                .expect("post-apply plan handled");
        assert_eq!(p2rc, 0);
        let p2json: Value = serde_json::from_str(p2out.trim()).unwrap();
        assert_eq!(p2json["data"]["provenance"]["needs_upgrade"], false);
        assert_eq!(p2json["data"]["provenance"]["state"], "standard_current");

        let (rbrc, rbout, _) = try_handle_upgrade_cli(
            &leg,
            &["upgrade".into(), "--rollback".into(), "--json".into()],
        )
        .expect("rollback handled");
        assert_eq!(rbrc, 0, "rollback failed: {rbout}");
        let rbjson: Value = serde_json::from_str(rbout.trim()).unwrap();
        assert_eq!(rbjson["data"]["rolled_back"], true);
        assert!(!leg.join(".paperforge").join("vault-manifest.json").exists());

        let _ = fs::remove_dir_all(&leg);
    }

    #[test]
    fn base_snapshot_fingerprint_invalidates_on_paperforge_json_change() {
        let vault = uniq_dir("fp-config-invalidation");
        fs::create_dir_all(vault.join(".paperforge").join("indexes")).unwrap();
        let cfg_path = vault.join("paperforge.json");

        fs::write(
            &cfg_path,
            r#"{"schema_version":2,"zotero_selected_collections":["COL00001"],"fetch_default_collection":""}"#,
        )
        .unwrap();
        let fp1 = base_snapshot_fingerprint(&vault);

        // Same byte length rewrite (changing collection key) must STILL invalidate via SHA-256!
        fs::write(
            &cfg_path,
            r#"{"schema_version":2,"zotero_selected_collections":["COL00002"],"fetch_default_collection":""}"#,
        )
        .unwrap();
        let fp2 = base_snapshot_fingerprint(&vault);
        assert_ne!(
            fp1, fp2,
            "changing zotero_selected_collections must invalidate base_snapshot_fingerprint"
        );

        // Changing fetch_default_collection must also invalidate immediately.
        fs::write(
            &cfg_path,
            r#"{"schema_version":2,"zotero_selected_collections":["COL00002"],"fetch_default_collection":"MyInbox"}"#,
        )
        .unwrap();
        let fp3 = base_snapshot_fingerprint(&vault);
        assert_ne!(
            fp2, fp3,
            "changing fetch_default_collection must invalidate base_snapshot_fingerprint"
        );

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn resolve_selected_collection_names_from_live_reuses_preloaded_list() {
        let live = vec![
            crate::org_ops::LiveZoteroCol {
                key: "RAD00001".into(),
                name: "Radiology".into(),
                path: "Clinical/Radiology".into(),
                parent_key: Some("CLIN0001".into()),
            },
            crate::org_ops::LiveZoteroCol {
                key: "ONC00001".into(),
                name: "Oncology".into(),
                path: "Oncology".into(),
                parent_key: None,
            },
        ];
        let resolved = resolve_selected_collection_names_from_live(
            Some(&live),
            &["RAD00001".into(), "Oncology".into(), "UnknownCol".into()],
        );
        assert_eq!(
            resolved,
            vec![
                "Clinical/Radiology".to_string(),
                "Oncology".to_string(),
                "UnknownCol".to_string()
            ]
        );
    }

    #[test]
    fn upgrade_rollback_rejects_traversal_and_aborts_before_config_restore() {
        let dir = std::env::temp_dir().join(format!("pf-upg-rb-safe-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let dot_pf = dir.join(".paperforge");
        let bak = dot_pf.join("backups").join("upgrade-20260101-000000");
        fs::create_dir_all(&bak).unwrap();
        fs::write(dir.join("paperforge.json"), r#"{"sentinel":"current"}"#).unwrap();
        fs::write(bak.join("paperforge.json"), r#"{"sentinel":"backup"}"#).unwrap();
        fs::write(
            bak.join("rollback-meta.json"),
            json!({
                "schema_version": 2,
                "had_manifest": false,
                "moved_dirs": [
                    { "src_rel": "../outside_escape", "dst_rel": ".paperforge/indexes" }
                ]
            })
            .to_string(),
        )
        .unwrap();

        let (rc, out, _) = handle_zero_python_upgrade_rollback(&dir);
        assert_eq!(rc, 1, "traversal must fail rollback: {out}");
        let parsed: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(parsed["data"]["rolled_back"], false);
        assert!(
            parsed["data"]["restored_files"].as_array().unwrap().is_empty(),
            "must abort before restoring paperforge.json: {parsed}"
        );
        let cfg_after = fs::read_to_string(dir.join("paperforge.json")).unwrap();
        assert!(cfg_after.contains("current"), "paperforge.json must remain untouched");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn finalize_heavy_cutover_appends_moved_dirs_to_latest_rollback_meta() {
        let dir = std::env::temp_dir().join(format!("pf-heavy-meta-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let dot_pf = dir.join(".paperforge");
        let bak = dot_pf.join("backups").join("upgrade-20260101-000001");
        fs::create_dir_all(&bak).unwrap();
        fs::write(
            bak.join("rollback-meta.json"),
            json!({ "schema_version": 2, "had_manifest": true, "moved_dirs": [] }).to_string(),
        )
        .unwrap();
        fs::create_dir_all(dir.join("System/PaperForge/ocr/K1")).unwrap();
        fs::write(dir.join("System/PaperForge/ocr/K1/meta.json"), "{}").unwrap();

        let res = finalize_heavy_cutover_native(&dir, Some("System/PaperForge")).unwrap();
        assert_eq!(res["ok"], true, "{res}");
        let meta: Value =
            serde_json::from_str(&fs::read_to_string(bak.join("rollback-meta.json")).unwrap())
                .unwrap();
        let moved = meta["moved_dirs"].as_array().unwrap();
        assert!(
            moved.iter().any(|e| {
                e["src_rel"] == "System/PaperForge/ocr" && e["dst_rel"] == ".paperforge/ocr"
            }),
            "expected moved ocr entry in rollback-meta.json: {meta}"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_sch002_annotations_list_reports_provenance_summary_on_pdf_drift() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "pf_sch002_prov_{}_{nanos}",
            std::process::id()
        ));
        let idx_dir = dir.join(".paperforge/indexes");
        let ws_dir = dir.join("Papers/P1");
        fs::create_dir_all(&idx_dir).unwrap();
        fs::create_dir_all(&ws_dir).unwrap();
        fs::write(
            dir.join("paperforge.json"),
            r#"{"schema_version":2,"vault_config":{"system_dir":".paperforge"}}"#,
        )
        .unwrap();
        let pdf_path = dir.join("Papers/P1/paper.pdf");
        fs::write(&pdf_path, b"%PDF-1.4\ncurrent-content\n%%EOF\n").unwrap();
        let current_sha = sha256_file_hex(&pdf_path);

        let conn = Connection::open(idx_dir.join("paperforge.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE papers (
                zotero_key TEXT PRIMARY KEY,
                citation_key TEXT,
                title TEXT,
                year TEXT,
                doi TEXT,
                journal TEXT,
                first_author TEXT,
                domain TEXT,
                ocr_status TEXT,
                has_pdf INTEGER,
                main_note_path TEXT,
                paper_root TEXT,
                pdf_path TEXT
            );
            INSERT INTO papers VALUES (
                'P1','p12024','Provenance Test','2024','','J','A','AI','done',1,'Papers/P1/P1.md','Papers/P1','Papers/P1/paper.pdf'
            );",
        )
        .unwrap();
        drop(conn);

        let ev_human = json!({
            "op": "add",
            "ann_id": "ann-human-1",
            "record": {
                "ann_id": "ann-human-1",
                "paper_id": "P1",
                "page": 1,
                "author": "user",
                "grounding_tier": "manual",
                "exact_text": "alpha = 0.05",
                "pdf_sha256": current_sha,
            }
        });
        let ev_ai = json!({
            "op": "add",
            "ann_id": "ann-ai-1",
            "record": {
                "ann_id": "ann-ai-1",
                "paper_id": "P1",
                "page": 2,
                "author": "ai:critique",
                "grounding_tier": "exact",
                "exact_text": "p < 0.001",
                "pdf_sha256": "0000000000000000000000000000000000000000000000000000000000000000",
            }
        });
        fs::write(
            ws_dir.join("annotations.jsonl"),
            format!("{ev_human}\n{ev_ai}\n"),
        )
        .unwrap();

        let argv = vec![
            "annotations".into(),
            "list".into(),
            "P1".into(),
            "--json".into(),
        ];
        let (rc, out, err) = try_handle_annotations_cli(&dir, &argv).expect("handled");
        assert_eq!(rc, 0, "stderr={err} stdout={out}");
        let parsed: Value = serde_json::from_str(out.trim()).unwrap();
        assert_eq!(parsed["ok"], true);
        let summary = &parsed["data"]["provenance_summary"];
        assert_eq!(summary["total"], 2);
        assert_eq!(summary["human"], 1);
        assert_eq!(summary["ai"], 1);
        assert_eq!(summary["verified"], 1);
        assert_eq!(summary["changed"], 1);
        assert_eq!(summary["unknown"], 0);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn search_cache_hits_warm_and_invalidates_on_sqlite_write() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "pf_search_cache_{}_{nanos}",
            std::process::id()
        ));
        let idx = dir.join(".paperforge").join("indexes");
        fs::create_dir_all(&idx).unwrap();
        let db_path = idx.join("paperforge.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            crate::index_ops::ensure_schema(&conn).unwrap();
            conn.execute(
                "INSERT INTO papers (zotero_key, citation_key, title, first_author, year, journal, domain, abstract, ocr_status) \
                 VALUES ('K1', 'ck1', 'Cardiology Alpha Study', 'Smith', '2024', 'Nature', 'cardio', 'alpha mechanism', 'done')",
                [],
            )
            .unwrap();
        }
        let argv = vec!["search".into(), "Cardiology".into(), "--json".into()];
        let (rc1, out1, _) = try_handle_search_cli(&dir, &argv, false).expect("first search");
        assert_eq!(rc1, 0);
        let v1: Value = serde_json::from_str(&out1).unwrap();
        assert_eq!(v1["data"]["count"], 1);

        // Warm hit returns byte-identical response.
        let (rc2, out2, _) = try_handle_search_cli(&dir, &argv, false).expect("warm search");
        assert_eq!(rc2, 0);
        assert_eq!(out1, out2);

        // Write a second matching row and invalidate DB pool; cache MUST refresh immediately.
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute(
                "INSERT INTO papers (zotero_key, citation_key, title, first_author, year, journal, domain, abstract, ocr_status) \
                 VALUES ('K2', 'ck2', 'Cardiology Beta Study', 'Jones', '2025', 'Science', 'cardio', 'beta mechanism', 'done')",
                [],
            )
            .unwrap();
        }
        crate::db_pool::invalidate_db_path(&db_path);
        let (rc3, out3, _) = try_handle_search_cli(&dir, &argv, false).expect("post-write search");
        assert_eq!(rc3, 0);
        let v3: Value = serde_json::from_str(&out3).unwrap();
        assert_eq!(v3["data"]["count"], 2);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn base_snapshot_fingerprint_reuses_cached_config_revision() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "pf_fp_cfg_cache_{}_{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        let (rc, _, _) = crate::config_ops::try_handle_config_cli(
            &dir,
            &["config".into(), "init".into(), "--json".into()],
        )
        .unwrap();
        assert_eq!(rc, 0);

        let fp1 = base_snapshot_fingerprint(&dir);
        // After config init/load, cached_config_revision is warm and must produce identical hash.
        let cached = crate::config_ops::cached_config_revision(&dir).expect("config revision cached");
        assert_eq!(decode_hex_32(&cached.2), Some(fp1.cfg_hash));
        let fp2 = base_snapshot_fingerprint(&dir);
        assert_eq!(fp1, fp2);

        crate::config_ops::invalidate_config_cache(&dir);
        let _ = fs::remove_dir_all(&dir);
    }
}
