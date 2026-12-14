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
    conn.query_row(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1",
        [name],
        |_| Ok(()),
    )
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
}

fn table_columns_cache_key(
    conn: &Connection,
    table: &str,
) -> Option<(String, i64, String, String)> {
    let main_path = {
        let mut stmt = conn.prepare("PRAGMA database_list").ok()?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(1)?, r.get::<_, String>(2)?)))
            .ok()?;
        let mut found = None;
        for row in rows.flatten() {
            if row.0 == "main" {
                found = Some(row.1);
                break;
            }
        }
        found?
    };
    // Skip caching for :memory: DBs (empty main path) so unit tests never collide.
    if main_path.is_empty() {
        return None;
    }
    let schema_version: i64 = conn
        .query_row("PRAGMA schema_version", [], |r| r.get(0))
        .ok()?;
    // Include the table's CREATE SQL: a replacement DB at the same path can
    // share schema_version yet have different columns (alter updates sql too).
    let table_sql: String = conn
        .query_row(
            "SELECT sql FROM sqlite_master WHERE name=?1 AND type IN ('table','view')",
            [table],
            |r| r.get(0),
        )
        .ok()?;
    if table_sql.is_empty() {
        return None;
    }
    Some((main_path, schema_version, table.to_string(), table_sql))
}


pub(crate) fn table_columns(conn: &Connection, table: &str) -> Vec<String> {
    static CACHE: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<(String, i64, String, String), Vec<String>>>,
    > = std::sync::OnceLock::new();
    let cache = || CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    let key = table_columns_cache_key(conn, table);
    if let Some(k) = &key {
        if let Ok(map) = cache().lock() {
            if let Some(cols) = map.get(k) {
                return cols.clone();
            }
        }
    }
    let sql = format!("PRAGMA table_info({table})");
    let cols: Vec<String> = conn
        .prepare(&sql)
        .and_then(|mut st| {
            let rows = st.query_map([], |r| r.get::<_, String>(1))?;
            Ok(rows.flatten().collect())
        })
        .unwrap_or_default();
    if let Some(k) = key {
        if let Ok(mut map) = cache().lock() {
            // ponytail: bounded at 64 entries; clear-all eviction, upgrade to LRU if churn matters.
            if map.len() >= 64 {
                map.clear();
            }
            map.insert(k, cols.clone());
        }
    }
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

/// WAL-aware metadata fingerprint used to invalidate the daemon's in-memory `base-snapshot` cache.
pub fn base_snapshot_fingerprint(vault: &Path) -> (i64, u64, u64, u64, u64, u64, u64) {
    let engine = resolve_engine_dir(vault);
    let (seq, _) = read_state_seq(vault);
    let idx = engine.join("indexes");
    let (db_mtime, db_len) = file_mtime_len(&idx.join("paperforge.db"));
    let (wal_mtime, wal_len) = file_mtime_len(&idx.join("paperforge.db-wal"));
    let (json_mtime, json_len) = file_mtime_len(&idx.join("formal-library.json"));
    (seq, db_mtime, db_len, wal_mtime, wal_len, json_mtime, json_len)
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
    let json_root: Value = if let Ok(raw) = fs::read_to_string(&index_path) {
        serde_json::from_str::<Value>(&raw).unwrap_or(Value::Null)
    } else {
        Value::Null
    };
    let json_items: &[Value] = match &json_root {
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
    let mut substrate_compatible = true;

    let db_path = engine.join("indexes").join("paperforge.db");
    if let Some(conn) = open_readonly_db(&db_path) {
        if table_exists(&conn, "papers") {
            sqlite_schema_present = true;
            let cols = table_columns(&conn, "papers");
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
                "SELECT zotero_key, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {} FROM papers",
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
            );
            if let Ok(mut st) = conn.prepare(&sql) {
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
        if table_exists(&conn, "workspace_registry") {
            sqlite_schema_present = true;
            let cols = table_columns(&conn, "workspace_registry");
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
            if let Ok(mut st) = conn.prepare(&sql) {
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
        if table_exists(&conn, "ocr_catalog") {
            if let Ok(mut st) = conn.prepare("SELECT zotero_key, COALESCE(tier0_truth_intact, 0) FROM ocr_catalog") {
                if let Ok(rows) = st.query_map([], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1).unwrap_or(0) != 0))
                }) {
                    for (k, ok) in rows.flatten() {
                        ocr_cat_ok.insert(k, ok);
                    }
                }
            }
        }
        if table_exists(&conn, "paper_annotations") {
            let has_author = table_columns(&conn, "paper_annotations")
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
            if let Ok(mut st) = conn.prepare(sql) {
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
        if table_exists(&conn, "paper_memory_cards") {
            if let Ok(mut st) = conn.prepare(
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
        if table_exists(&conn, "body_units") {
            if let Ok(mut st) = conn.prepare(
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
        if table_exists(&conn, "object_units") {
            if let Ok(mut st) = conn.prepare(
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
        for vec_tbl in ["vec_body_meta", "vec_objects_meta"] {
            if table_exists(&conn, vec_tbl) {
                let sql = format!(
                    "SELECT paper_id, COUNT(*) FROM {vec_tbl} WHERE unit_id <> '' GROUP BY paper_id"
                );
                if let Ok(mut st) = conn.prepare(&sql) {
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
        if table_exists(&conn, "vec_body_meta")
            && table_exists(&conn, "vec_body_rowids")
            && table_exists(&conn, "body_units")
        {
            let sql = "SELECT m.paper_id, COUNT(DISTINCT m.unit_id) \
                       FROM vec_body_meta m \
                       JOIN vec_body_rowids vr ON vr.rowid = m.rowid \
                       JOIN body_units b ON b.unit_id = m.unit_id AND b.paper_id = m.paper_id AND b.indexable = 1 \
                       WHERE m.unit_id <> '' GROUP BY m.paper_id";
            if let Ok(mut st) = conn.prepare(sql) {
                if let Ok(rows) = st.query_map([], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1).unwrap_or(0)))
                }) {
                    for (pid, cnt) in rows.flatten() {
                        valid_body_units.insert(pid, cnt);
                    }
                }
            }
        }
        if table_exists(&conn, "vec_objects_meta")
            && table_exists(&conn, "vec_objects_rowids")
            && table_exists(&conn, "object_units")
        {
            let sql = "SELECT m.paper_id, COUNT(DISTINCT m.unit_id) \
                       FROM vec_objects_meta m \
                       JOIN vec_objects_rowids vr ON vr.rowid = m.rowid \
                       JOIN object_units o ON o.unit_id = m.unit_id AND o.paper_id = m.paper_id AND o.indexable = 1 \
                       WHERE m.unit_id <> '' GROUP BY m.paper_id";
            if let Ok(mut st) = conn.prepare(sql) {
                if let Ok(rows) = st.query_map([], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1).unwrap_or(0)))
                }) {
                    for (pid, cnt) in rows.flatten() {
                        valid_obj_units.insert(pid, cnt);
                    }
                }
            }
        }
        if table_exists(&conn, "meta") {
            if let Ok(mut st) = conn.prepare("SELECT key, value FROM meta WHERE key LIKE 'manifest:%'") {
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
        if table_exists(&conn, "lineage") {
            if let Ok(mut st) = conn.prepare("SELECT paper_id, COALESCE(derived_from,'') FROM lineage WHERE layer = 'vector'") {
                if let Ok(rows) = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) {
                    for (pid, df) in rows.flatten() {
                        lineage_derived.insert(pid, df);
                    }
                }
            }
        }
        let (sub_ok, _) = crate::board_ops::check_substrate_compatible(&conn, &cfg_doc);
        substrate_compatible = sub_ok;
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

    let vault_canon = strip_verbatim_prefix(&fs::canonicalize(vault).unwrap_or_else(|_| vault.to_path_buf()));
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
        let val_b = if substrate_compatible && !lin_stale {
            valid_body_units.get(&key).copied().unwrap_or(0)
        } else {
            0
        };
        let val_o = if substrate_compatible && !lin_stale {
            valid_obj_units.get(&key).copied().unwrap_or(0)
        } else {
            0
        };
        let mut vec_cnt = val_b + val_o;
        // Caption-only papers (no body units, but object units) are body-ready by vacuity.
        let mut body_sem_ready = substrate_compatible
            && !lin_stale
            && ((body_cnt > 0 && val_b >= body_cnt) || (body_cnt == 0 && obj_cnt > 0));
        let mut obj_sem_ready = substrate_compatible && !lin_stale && (obj_cnt == 0 || val_o >= obj_cnt);
        let mut sem_ready = body_sem_ready && obj_sem_ready;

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
                if matches!(v.state, "pdf_replaced" | "corrupt" | "stale" | "missing") {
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
        let sem_compat_mode = if invalidated_by_assets || !substrate_compatible || lin_stale {
            if vec_meta_cnt > 0 || !substrate_compatible || lin_stale {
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

        out_rows.insert(
            key.clone(),
            json!({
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
                "user_ann_count": u_cnt,
                "agent_ann_count": a_cnt,
                "memory_facet_count": m_cnt,
                "memory_updated_at": m_upd,
                "needs_diagnostic": needs_diag || (!has_blocks && matches!(ocr_asset_state, "pdf_replaced" | "corrupt" | "stale" | "missing")),
            }),
        );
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

fn tokenize_for_fts(q: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut cur = String::new();
    for ch in q.chars() {
        let is_word = ch.is_alphanumeric() || ch == '_' || ('\u{4e00}'..='\u{9fff}').contains(&ch);
        if is_word {
            cur.push(ch);
        } else if !cur.is_empty() {
            tokens.push(std::mem::take(&mut cur));
        }
    }
    if !cur.is_empty() {
        tokens.push(cur);
    }
    tokens
}

#[derive(Default)]
struct SearchFlags {
    query: String,
    limit: i64,
    domain: Option<String>,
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
    let conn = open_readonly_db(&db_path)?;

    let mut conds = Vec::new();
    let mut filter_vals: Vec<rusqlite::types::Value> = Vec::new();
    if let Some(ref d) = flags.domain {
        if !d.is_empty() {
            conds.push("p.domain = ?");
            filter_vals.push(d.clone().into());
        }
    }
    if let Some(yf) = flags.year_from {
        if yf > 0 {
            conds.push("CAST(p.year AS INTEGER) >= ?");
            filter_vals.push(yf.into());
        }
    }
    if let Some(yt) = flags.year_to {
        if yt > 0 {
            conds.push("CAST(p.year AS INTEGER) <= ?");
            filter_vals.push(yt.into());
        }
    }
    if let Some(ref o) = flags.ocr {
        if !o.is_empty() {
            conds.push("p.ocr_status = ?");
            filter_vals.push(o.clone().into());
        }
    }
    if let Some(ref dp) = flags.deep {
        if !dp.is_empty() {
            conds.push("p.deep_reading_status = ?");
            filter_vals.push(dp.clone().into());
        }
    }
    if let Some(ref lc) = flags.lifecycle {
        if !lc.is_empty() {
            conds.push("p.lifecycle = ?");
            filter_vals.push(lc.clone().into());
        }
    }
    if let Some(ref ns) = flags.next_step {
        if !ns.is_empty() {
            conds.push("p.next_step = ?");
            filter_vals.push(ns.clone().into());
        }
    }
    let filter_clause = if conds.is_empty() {
        String::new()
    } else {
        format!(" AND {}", conds.join(" AND "))
    };

    let run_fts = |match_expr: &str| -> Result<Vec<Value>, rusqlite::Error> {
        let sql = format!(
            "SELECT COALESCE(p.zotero_key,''), COALESCE(p.title,''), COALESCE(p.first_author,''), \
             COALESCE(CAST(p.year AS TEXT),''), COALESCE(p.journal,''), COALESCE(p.domain,''), \
             COALESCE(substr(p.abstract, 1, 300),''), COALESCE(p.ocr_status,''), \
             (SELECT COUNT(*) FROM body_units b WHERE b.paper_id = p.zotero_key AND b.indexable = 1), \
             rank \
             FROM paper_fts f JOIN papers p ON p.rowid = f.rowid \
             WHERE paper_fts MATCH ?{filter_clause} ORDER BY rank LIMIT ?"
        );
        let mut all_params: Vec<rusqlite::types::Value> = vec![match_expr.to_string().into()];
        all_params.extend(filter_vals.clone());
        all_params.push(flags.limit.into());
        let mut st = conn.prepare(&sql)?;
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

    let mut results = run_fts(&flags.query).ok();
    if results.is_none() {
        let toks = tokenize_for_fts(&flags.query);
        if !toks.is_empty() {
            let quoted = toks
                .iter()
                .map(|t| format!("\"{t}\""))
                .collect::<Vec<_>>()
                .join(" OR ");
            results = run_fts(&quoted).ok();
        }
    }
    let matches = results.unwrap_or_default();
    if matches.is_empty() && python_available {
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

fn has_legacy_engine_artifacts(dir: &Path) -> bool {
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

    // Check paperforge.json provenance keys and custom system_dir
    if cfg_path.is_file() {
        match fs::read_to_string(&cfg_path)
            .ok()
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        {
            Some(Value::Object(obj)) => {
                if PF_CONFIG_PROVENANCE_KEYS.iter().any(|k| obj.contains_key(*k)) {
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
                let has_signal = [
                    "_setup_complete",
                    "last_seen_version",
                    "_migrated_keys",
                    "zotero_data_dir",
                ]
                .iter()
                .any(|k| match pdata.get(*k) {
                    Some(Value::Bool(b)) => *b,
                    Some(Value::String(s)) => !s.is_empty(),
                    Some(Value::Array(a)) => !a.is_empty(),
                    Some(Value::Object(o)) => !o.is_empty(),
                    Some(Value::Number(_)) => true,
                    _ => false,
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

    if manifest_present
        && manifest_layout_version >= CURRENT_LAYOUT_VERSION
        && configured_sys_dir == ".paperforge"
        && has_legacy_dir
    {
        has_legacy_dir = legacy_dirs_found.iter().any(|p| has_legacy_engine_artifacts(p));
    }

    let mut tier2_evidence: Vec<String> = Vec::new();
    let (state, needs_upgrade) = if manifest_present
        && manifest_layout_version >= CURRENT_LAYOUT_VERSION
        && !has_legacy_dir
        && !manifest_heavy_pending
    {
        ("standard_current", false)
    } else if !tier1_evidence.is_empty() || manifest_heavy_pending {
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
    if state == "standard_current" && !signals.iter().any(|s| s == "vault_manifest_v2") {
        signals.push("vault_manifest_v2".to_string());
    }

    let mut auto_items = Vec::new();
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
    let conn_opt = open_readonly_db(&db_path);
    let engine_manifest = crate::ocr_upgrade_eval::load_engine_upgrade_manifest(Some(vault));
    let ocr_eval = crate::ocr_upgrade_eval::evaluate_vault_ocr_upgrades(
        vault,
        conn_opt.as_ref(),
        &engine_manifest,
    );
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

fn parse_zotero_prefs_data_dir(prefs_path: &Path) -> Option<PathBuf> {
    let raw = fs::read_to_string(prefs_path).ok()?;
    for line in raw.lines() {
        let trimmed = line.trim();
        if !trimmed.contains("\"extensions.zotero.dataDir\"") {
            continue;
        }
        if let Some(after_key) = trimmed.split("\"extensions.zotero.dataDir\"").nth(1) {
            if let Some(first_q) = after_key.find('"') {
                let rest = &after_key[first_q + 1..];
                if let Some(end_q) = rest.rfind('"') {
                    let val = rest[..end_q].replace("\\\\", "\\").replace("\\\"", "\"");
                    let p = PathBuf::from(val.trim());
                    if p.join("zotero.sqlite").is_file() {
                        return Some(p);
                    }
                }
            }
        }
    }
    None
}

fn auto_detect_zotero_dir() -> Option<PathBuf> {
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .map(PathBuf::from)
        .ok();
    let mut profile_roots: Vec<PathBuf> = Vec::new();
    if cfg!(windows) {
        if let Ok(appdata) = std::env::var("APPDATA") {
            profile_roots.push(PathBuf::from(appdata).join("Zotero").join("Zotero"));
        }
    } else if cfg!(target_os = "macos") {
        if let Some(ref h) = home {
            profile_roots.push(h.join("Library").join("Application Support").join("Zotero"));
        }
    } else if let Some(ref h) = home {
        profile_roots.push(h.join(".zotero").join("zotero"));
        profile_roots.push(h.join(".var/app/org.zotero.Zotero/.zotero/zotero"));
        profile_roots.push(h.join("snap/zotero-snap/common/.zotero/zotero"));
    }

    for root in profile_roots {
        let ini = root.join("profiles.ini");
        let Ok(txt) = fs::read_to_string(&ini) else { continue };
        let mut is_rel = true;
        let mut cur_path: Option<String> = None;
        for line in txt.lines().chain(std::iter::once("[END]")) {
            let t = line.trim();
            if t.starts_with('[') {
                if let Some(p) = cur_path.take() {
                    let prof_dir = if is_rel { root.join(&p) } else { PathBuf::from(&p) };
                    if let Some(hit) = parse_zotero_prefs_data_dir(&prof_dir.join("prefs.js")) {
                        return Some(hit);
                    }
                }
                is_rel = true;
            } else if let Some(v) = t.strip_prefix("IsRelative=") {
                is_rel = v.trim() != "0";
            } else if let Some(v) = t.strip_prefix("Path=") {
                cur_path = Some(v.trim().to_string());
            }
        }
    }

    if let Some(ref h) = home {
        for cand in [
            h.join("Zotero"),
            h.join(".var/app/org.zotero.Zotero/Zotero"),
            h.join("snap/zotero-snap/common/Zotero"),
        ] {
            if cand.join("zotero.sqlite").is_file() {
                return Some(cand);
            }
        }
    }
    None
}

fn try_snapshot_zotero_in_parent(
    src_db: &Path,
    zdir: &Path,
    parent_dir: &Path,
) -> Result<(PathBuf, PathBuf), String> {
    let tmp_dir = parent_dir.join(format!(
        "pf_zot_rust_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    if let Err(e) = fs::create_dir_all(&tmp_dir) {
        return Err(format!("Failed to prepare temporary snapshot directory: {e}"));
    }
    let snap_db = tmp_dir.join("zotero.sqlite");
    let mut snap_ok = false;
    let mut last_err = String::new();

    // Primary path: SQLite Online Backup API from read-only source connection
    if let Some(src_conn) = open_readonly_db(src_db) {
        match Connection::open(&snap_db) {
            Ok(mut dst_conn) => {
                match rusqlite::backup::Backup::new(&src_conn, &mut dst_conn)
                    .and_then(|b| b.run_to_completion(100, std::time::Duration::from_millis(10), None))
                {
                    Ok(()) => {
                        snap_ok = true;
                    }
                    Err(e) => {
                        last_err = format!("SQLite online backup failed: {e}");
                    }
                }
            }
            Err(e) => {
                last_err = format!("Failed to open snapshot destination: {e}");
            }
        }
    }

    // Fallback path: double-checked file copy (e.g. if read-only open blocked on WAL without -shm)
    if !snap_ok {
        let stat_sig = |dir: &Path| -> Vec<(String, u64, u128)> {
            ["", "-wal", "-shm"]
                .iter()
                .filter_map(|suf| {
                    let p = dir.join(format!("zotero.sqlite{suf}"));
                    let m = fs::metadata(&p).ok()?;
                    let mt = m
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                        .map(|d| d.as_nanos())
                        .unwrap_or(0);
                    Some(((*suf).to_string(), m.len(), mt))
                })
                .collect()
        };
        for _attempt in 0..3 {
            let before = stat_sig(zdir);
            let mut copy_ok = true;
            for suf in ["", "-wal", "-shm"] {
                let src = zdir.join(format!("zotero.sqlite{suf}"));
                let dst = tmp_dir.join(format!("zotero.sqlite{suf}"));
                if src.is_file() {
                    if let Err(e) = fs::copy(&src, &dst) {
                        last_err = format!("Failed to copy zotero.sqlite{suf}: {e}");
                        copy_ok = false;
                        break;
                    }
                } else {
                    let _ = fs::remove_file(&dst);
                }
            }
            let after = stat_sig(zdir);
            if copy_ok && before == after {
                if let Some(check_conn) = open_readonly_db(&snap_db) {
                    let qc = check_conn
                        .query_row("PRAGMA quick_check", [], |r| r.get::<_, String>(0))
                        .unwrap_or_default();
                    if qc.eq_ignore_ascii_case("ok") {
                        snap_ok = true;
                        break;
                    }
                    last_err = format!("Snapshot integrity check failed: {qc}");
                }
            }
            std::thread::sleep(std::time::Duration::from_millis(40));
        }
    }

    if !snap_ok {
        let _ = fs::remove_dir_all(&tmp_dir);
        let msg = if last_err.is_empty() {
            "Unable to read a consistent snapshot of zotero.sqlite".to_string()
        } else {
            last_err
        };
        return Err(msg);
    }
    Ok((tmp_dir, snap_db))
}

/// Native Zero-Python `paperforge zotero detect [--path DIR] --json`.
pub fn handle_zotero_detect(path_arg: Option<&str>) -> (i32, String, String) {
    let explicit = path_arg
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| crate::config_ops::expand_tilde(s));
    let detected = explicit.or_else(auto_detect_zotero_dir);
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
    let src_db = zdir.join("zotero.sqlite");
    if !src_db.is_file() {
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

    // Transactionally consistent read-only snapshot using SQLite Online Backup API
    // (safe while Zotero desktop is open and writing to WAL; never writes to zotero.sqlite).
    // If system temp lacks space or fails (e.g. full C: drive), retry once on zdir.parent().
    let mut temp_parents = vec![std::env::temp_dir()];
    if let Some(parent) = zdir.parent() {
        if parent != zdir && parent.is_dir() && !temp_parents.iter().any(|p| p == parent) {
            temp_parents.push(parent.to_path_buf());
        }
    }
    let mut snap_res: Option<(PathBuf, PathBuf)> = None;
    let mut last_err = String::new();
    for parent in &temp_parents {
        match try_snapshot_zotero_in_parent(&src_db, &zdir, parent) {
            Ok(pair) => {
                snap_res = Some(pair);
                break;
            }
            Err(e) => {
                last_err = e;
            }
        }
    }
    let Some((tmp_dir, snap_db)) = snap_res else {
        let out = pf_err(
            "zotero detect",
            "ZOTERO_DB_UNREADABLE",
            &last_err,
            json!({ "zotero_dir": zdir.to_string_lossy() }),
            &["Close Zotero or retry once Zotero finishes syncing."],
        );
        return (1, format!("{out}\n"), String::new());
    };

    let Some(conn) = open_readonly_db(&snap_db) else {
        let _ = fs::remove_dir_all(&tmp_dir);
        let out = pf_err(
            "zotero detect",
            "ZOTERO_DB_UNREADABLE",
            "Failed to open copied zotero.sqlite snapshot",
            json!({ "zotero_dir": zdir.to_string_lossy() }),
            &[],
        );
        return (1, format!("{out}\n"), String::new());
    };

    let total_papers: i64 = match conn.query_row(
        "SELECT COUNT(*) FROM items i JOIN itemTypes it ON i.itemTypeID = it.itemTypeID \
         WHERE i.itemID NOT IN (SELECT itemID FROM deletedItems) \
         AND it.typeName NOT IN ('attachment','note','annotation')",
        [],
        |r| r.get(0),
    ) {
        Ok(cnt) => cnt,
        Err(e) => {
            drop(conn);
            let _ = fs::remove_dir_all(&tmp_dir);
            let out = pf_err(
                "zotero detect",
                "ZOTERO_DB_UNREADABLE",
                &format!("Failed to query Zotero items table: {e}"),
                json!({ "zotero_dir": zdir.to_string_lossy() }),
                &[],
            );
            return (1, format!("{out}\n"), String::new());
        }
    };

    let out_cols: Vec<Value>;
    {

        struct ColMeta {
            key: String,
            name: String,
            parent_id: Option<i64>,
        }
        let mut cols: HashMap<i64, ColMeta> = HashMap::new();
        if let Ok(mut st) = conn.prepare(
            "SELECT collectionID, key, collectionName, parentCollectionID FROM collections",
        ) {
            if let Ok(rows) = st.query_map([], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<i64>>(3)?,
                ))
            }) {
                for (cid, key, name, pid) in rows.flatten() {
                    cols.insert(
                        cid,
                        ColMeta {
                            key,
                            name,
                            parent_id: pid,
                        },
                    );
                }
            }
        }

        let mut direct: HashMap<i64, std::collections::HashSet<i64>> = HashMap::new();
        if let Ok(mut st) = conn.prepare(
            "SELECT ci.collectionID, ci.itemID FROM collectionItems ci \
             JOIN items i ON ci.itemID = i.itemID \
             JOIN itemTypes it ON i.itemTypeID = it.itemTypeID \
             WHERE i.itemID NOT IN (SELECT itemID FROM deletedItems) \
             AND it.typeName NOT IN ('attachment','note','annotation')",
        ) {
            if let Ok(rows) = st.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))) {
                for (cid, iid) in rows.flatten() {
                    direct.entry(cid).or_default().insert(iid);
                }
            }
        }

        let mut children_map: HashMap<i64, Vec<i64>> = HashMap::new();
        for (&cid, meta) in &cols {
            if let Some(pid) = meta.parent_id {
                children_map.entry(pid).or_default().push(cid);
            }
        }

        fn build_path(
            cid: i64,
            cols: &HashMap<i64, ColMeta>,
            depth: usize,
        ) -> String {
            if depth > 32 {
                return String::new();
            }
            let Some(m) = cols.get(&cid) else { return String::new() };
            if let Some(pid) = m.parent_id {
                if cols.contains_key(&pid) {
                    let pp = build_path(pid, cols, depth + 1);
                    if !pp.is_empty() {
                        return format!("{pp}/{}", m.name);
                    }
                }
            }
            m.name.clone()
        }

        fn subtree_count(
            cid: i64,
            direct: &HashMap<i64, std::collections::HashSet<i64>>,
            children_map: &HashMap<i64, Vec<i64>>,
            acc: &mut std::collections::HashSet<i64>,
            visited: &mut std::collections::HashSet<i64>,
        ) {
            if !visited.insert(cid) {
                return;
            }
            if let Some(s) = direct.get(&cid) {
                acc.extend(s);
            }
            if let Some(kids) = children_map.get(&cid) {
                for &k in kids {
                    subtree_count(k, direct, children_map, acc, visited);
                }
            }
        }

        let mut items_vec: Vec<(String, Value)> = Vec::new();
        for (&cid, meta) in &cols {
            let path = build_path(cid, &cols, 0);
            let direct_cnt = direct.get(&cid).map(|s| s.len()).unwrap_or(0);
            let mut sub_set = std::collections::HashSet::new();
            let mut visited = std::collections::HashSet::new();
            subtree_count(cid, &direct, &children_map, &mut sub_set, &mut visited);
            let parent_key = meta
                .parent_id
                .and_then(|pid| cols.get(&pid))
                .map(|pm| Value::String(pm.key.clone()))
                .unwrap_or(Value::Null);
            let top_level = meta.parent_id.map(|pid| !cols.contains_key(&pid)).unwrap_or(true);
            items_vec.push((
                path.to_ascii_lowercase(),
                json!({
                    "key": meta.key,
                    "name": meta.name,
                    "parent_key": parent_key,
                    "path": path,
                    "direct_item_count": direct_cnt,
                    "item_count": sub_set.len(),
                    "top_level": top_level,
                }),
            ));
        }
        items_vec.sort_by(|a, b| a.0.cmp(&b.0));
        out_cols = items_vec.into_iter().map(|(_, v)| v).collect();
    }
    drop(conn);

    let _ = fs::remove_dir_all(&tmp_dir);
    let out = pf_ok(
        "zotero detect",
        json!({
            "found": true,
            "zotero_dir": zdir.to_string_lossy(),
            "total_papers": total_papers,
            "collections": out_cols,
        }),
    );
    (0, format!("{out}\n"), String::new())
}

fn is_symlink_or_reparse(p: &Path) -> bool {
    let Ok(meta) = fs::symlink_metadata(p) else {
        return false;
    };
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return true;
        }
    }
    false
}

fn canonical_inside_root(target: &Path, root: &Path) -> Option<PathBuf> {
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
    Err(last_err.expect("at least one rename attempt"))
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

    let conflicts_root = dot_pf.join("backups").join("legacy-conflicts");
    let mut preserved_conflicts = Vec::new();
    let mut failed = false;

    for lroot in &legacy_cands {
        if is_symlink_or_reparse(lroot) {
            failed = true;
            continue;
        }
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

fn sha256_file_hex(path: &Path) -> String {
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

fn resolve_pdf_for_key(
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

pub(crate) fn replay_active_annotations(ws_dir: &Path, current_sha: &str) -> Vec<Value> {
    let jsonl_path = ws_dir.join("annotations.jsonl");
    let Ok(raw) = fs::read_to_string(jsonl_path) else {
        return Vec::new();
    };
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

/// Native `< 5ms` handler for `annotations pdf-info <KEY> --json` and `annotations list <KEY> --json`.
/// Returns `None` when resolution needs Python (e.g. `attachments:` Zotero prefs or unknown key fallback).
pub fn try_handle_annotations_cli(vault: &Path, argv: &[String]) -> Option<(i32, String, String)> {
    if argv.first().map(|s| s.as_str()) != Some("annotations") || !argv.iter().any(|a| a == "--json")
    {
        return None;
    }
    let verb = argv.get(1).map(|s| s.as_str())?;
    if !matches!(verb, "pdf-info" | "list") {
        return None;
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
    if let Some(conn) = open_readonly_db(&db_path) {
        if table_exists(&conn, "papers") {
            let cols = table_columns(&conn, "papers");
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
        if paper_root.is_empty() && table_exists(&conn, "workspace_registry") {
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
    }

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
        return None;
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
    if verb == "list" {
        let out = pf_ok(
            "annotations",
            json!({
                "paper_id": paper_key,
                "annotations": annotations,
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
mod table_columns_cache_tests {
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
}
