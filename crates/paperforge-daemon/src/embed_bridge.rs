//! Warm `--stdio` NDJSON bridge to standalone `paperforge-embed`.
//!
//! Strictly separate from [`crate::sdk_bridge::SdkBridge`], which remains
//! OCR-only (`["ocr"]`). Construction spawns zero subprocesses and performs
//! zero filesystem probing; the warm `paperforge-embed serve --stdio` child
//! starts lazily on the first `native.embed.{search,index,relations}` call,
//! respawns cleanly on EOF/crash, and terminates cleanly on shutdown/drop.

use crate::config_ops::{pf_err, pf_ok};
use crate::platform::{
    attach_child_to_job, configure_worker_command, kill_process_tree, MutexRecoverExt,
};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

fn sibling_embed_binary_names() -> &'static [&'static str] {
    if cfg!(windows) {
        &["paperforge-embed.exe", "paperforge-embed"]
    } else {
        &["paperforge-embed"]
    }
}

fn is_existing_executable(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path)
            .map(|m| m.permissions().mode() & 0o111 != 0)
            .unwrap_or(false)
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// Pure resolver implementing `paperforge-embed` lookup priority:
/// 1. `PAPERFORGE_EMBED_BIN` env var (non-empty and points to an existing executable)
/// 2. Sibling `paperforge-embed(.exe)` next to `current_exe`
/// 3. `None` (caller falls back to existing Python paths without error).
fn resolve_embed_binary_with(
    env_embed_bin: Option<&str>,
    current_exe: Option<&Path>,
) -> Option<PathBuf> {
    if let Some(raw) = env_embed_bin.map(str::trim).filter(|s| !s.is_empty()) {
        let candidate = PathBuf::from(raw);
        if is_existing_executable(&candidate) {
            return Some(candidate);
        }
    }
    if let Some(exe_dir) = current_exe.and_then(Path::parent) {
        for name in sibling_embed_binary_names() {
            let candidate = exe_dir.join(name);
            if is_existing_executable(&candidate) {
                return Some(candidate);
            }
        }
    }
    None
}

/// Resolve the standalone `paperforge-embed` binary using the live environment.
pub fn resolve_embed_binary() -> Option<PathBuf> {
    let env_bin = std::env::var("PAPERFORGE_EMBED_BIN").ok();
    let current_exe = std::env::current_exe().ok();
    resolve_embed_binary_with(env_bin.as_deref(), current_exe.as_deref())
}

/// Return the dedicated vector database path (`<engine_dir>/indexes/embed.db`).
/// Never returns `paperforge.db`.
pub fn resolve_embed_db_path(vault: &Path) -> PathBuf {
    crate::query_ops::resolve_engine_dir(vault)
        .join("indexes")
        .join("embed.db")
}

/// Canonical read-only snapshot of standalone `<engine_dir>/indexes/embed.db`.
///
/// Single source of truth for vector coverage across `supervisor`, `health_ops`,
/// `probe_ops`, `brief`, `board_ops`, `query_ops`, `vault_world`, and `storage_ops`.
/// Callers fall back to legacy `paperforge.db::vec_*_meta` tables ONLY when
/// `has_vectors()` is `false`.
#[derive(Debug, Clone, Default)]
pub struct EmbedDbSnapshot {
    /// True when `embed.db` exists on disk and contains a `units` table.
    pub present: bool,
    /// Size of `embed.db` on disk in bytes (0 when absent).
    pub size_bytes: u64,
    /// Total valid embedded units (`unit_id <> '' AND doc_id <> '' AND vector IS NOT NULL AND dim > 0`).
    pub total_units: i64,
    /// Valid body units (`lower(kind) != 'object'`).
    pub body_units: i64,
    /// Valid object units (`lower(kind) == 'object'`).
    pub object_units: i64,
    /// Distinct `doc_id`s with at least one valid embedded unit (including Day-1 meta_abstract).
    pub doc_ids: HashSet<String>,
    /// Distinct `doc_id`s with at least one real OCR full-text/object vector unit
    /// (`unit_id` not ending in `:meta_abstract`).
    pub ocr_doc_ids: HashSet<String>,
    /// Per-`doc_id` valid body unit counts.
    pub body_counts_by_doc: HashMap<String, i64>,
    /// Per-`doc_id` valid OCR body unit counts (excludes `%:meta_abstract` placeholders).
    pub ocr_body_counts_by_doc: HashMap<String, i64>,
    /// Per-`doc_id` valid object unit counts.
    pub object_counts_by_doc: HashMap<String, i64>,
    /// Metadata from `index_meta` (if present).
    pub provider: String,
    pub model: String,
    pub embed_identity: String,
    pub dimension: i64,
}

impl EmbedDbSnapshot {
    /// True when standalone `embed.db` holds at least one valid vector unit.
    pub fn has_vectors(&self) -> bool {
        self.total_units > 0
    }

    /// Number of distinct papers (`doc_id`s) with at least one valid vector unit.
    pub fn paper_count(&self) -> i64 {
        self.doc_ids.len() as i64
    }

    /// Combined `(body + object)` valid unit count for a single paper.
    pub fn paper_unit_count(&self, paper_id: &str) -> i64 {
        self.body_counts_by_doc.get(paper_id).copied().unwrap_or(0)
            + self
                .object_counts_by_doc
                .get(paper_id)
                .copied()
                .unwrap_or(0)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct EmbedDbCacheKey {
    db_mtime: u64,
    db_len: u64,
    db_change_counter: u32,
    wal_mtime: u64,
    wal_len: u64,
    wal_sig: [u8; 32],
}

fn read_header_bytes_32(path: &Path) -> [u8; 32] {
    use std::io::Read;
    let mut buf = [0u8; 32];
    if let Ok(mut f) = std::fs::File::open(path) {
        let _ = f.read(&mut buf);
    }
    buf
}

fn embed_db_cache_key(embed_db_path: &Path) -> Option<(u64, EmbedDbCacheKey)> {
    let meta = std::fs::metadata(embed_db_path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let db_len = meta.len();
    let db_mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let hdr = if db_len >= 28 {
        read_header_bytes_32(embed_db_path)
    } else {
        [0u8; 32]
    };
    let db_change_counter = u32::from_be_bytes([hdr[24], hdr[25], hdr[26], hdr[27]]);

    let mut wal_os = embed_db_path.as_os_str().to_os_string();
    wal_os.push("-wal");
    let wal_path = PathBuf::from(wal_os);
    let (wal_mtime, wal_len, wal_sig) = match std::fs::metadata(&wal_path) {
        Ok(wm) if wm.is_file() => {
            let wm_ns = wm
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_nanos() as u64)
                .unwrap_or(0);
            let wl = wm.len();
            let ws = if wl >= 32 {
                read_header_bytes_32(&wal_path)
            } else {
                [0u8; 32]
            };
            (wm_ns, wl, ws)
        }
        _ => (0, 0, [0u8; 32]),
    };

    Some((
        db_len,
        EmbedDbCacheKey {
            db_mtime,
            db_len,
            db_change_counter,
            wal_mtime,
            wal_len,
            wal_sig,
        },
    ))
}

const EMBED_DB_SNAPSHOT_CACHE_CAP: usize = 64;

fn embed_db_snapshot_cache(
) -> &'static Mutex<HashMap<PathBuf, (EmbedDbCacheKey, Arc<EmbedDbSnapshot>)>> {
    static CACHE: std::sync::OnceLock<
        Mutex<HashMap<PathBuf, (EmbedDbCacheKey, Arc<EmbedDbSnapshot>)>>,
    > = std::sync::OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Read the canonical `EmbedDbSnapshot` for `vault` (`<engine_dir>/indexes/embed.db`).
pub fn read_embed_db_coverage(vault: &Path) -> EmbedDbSnapshot {
    read_embed_db_coverage_from_path(&resolve_embed_db_path(vault))
}

/// Read the canonical `EmbedDbSnapshot` from an explicit `embed.db` path (read-only),
/// returning a shared `Arc` cached by `(db_mtime, db_len, db_change_counter, wal_mtime, wal_len, wal_sig)`.
pub fn read_embed_db_coverage_arc_from_path(embed_db_path: &Path) -> Arc<EmbedDbSnapshot> {
    let Some((size_bytes, key)) = embed_db_cache_key(embed_db_path) else {
        if let Ok(mut g) = embed_db_snapshot_cache().lock() {
            g.remove(embed_db_path);
        }
        return Arc::new(EmbedDbSnapshot::default());
    };
    if let Ok(g) = embed_db_snapshot_cache().lock() {
        if let Some((cached_key, cached_snap)) = g.get(embed_db_path) {
            if cached_key == &key {
                return Arc::clone(cached_snap);
            }
        }
    }
    let snap = Arc::new(read_embed_db_coverage_uncached(embed_db_path, size_bytes));
    if let Ok(mut g) = embed_db_snapshot_cache().lock() {
        if g.len() >= EMBED_DB_SNAPSHOT_CACHE_CAP && !g.contains_key(embed_db_path) {
            g.clear();
        }
        g.insert(embed_db_path.to_path_buf(), (key, Arc::clone(&snap)));
    }
    snap
}

/// Read the canonical `EmbedDbSnapshot` from an explicit `embed.db` path (read-only).
pub fn read_embed_db_coverage_from_path(embed_db_path: &Path) -> EmbedDbSnapshot {
    (*read_embed_db_coverage_arc_from_path(embed_db_path)).clone()
}

fn read_embed_db_coverage_uncached(embed_db_path: &Path, size_bytes: u64) -> EmbedDbSnapshot {
    let mut snap = EmbedDbSnapshot::default();
    snap.size_bytes = size_bytes;
    let Some(conn) = crate::query_ops::open_readonly_db(embed_db_path) else {
        return snap;
    };
    if crate::query_ops::table_exists(&conn, "index_meta") {
        if let Ok(mut st) = conn.prepare("SELECT key, value FROM index_meta") {
            if let Ok(rows) =
                st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            {
                for (k, v) in rows.flatten() {
                    let trimmed = v.trim();
                    match k.as_str() {
                        "provider" => snap.provider = trimmed.to_string(),
                        "model" => snap.model = trimmed.to_string(),
                        "embed_identity" => snap.embed_identity = trimmed.to_string(),
                        "dimension" => {
                            if let Ok(d) = trimmed.parse::<i64>() {
                                snap.dimension = d.max(0);
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
    }
    if !crate::query_ops::table_exists(&conn, "units") {
        return snap;
    }
    snap.present = true;
    let sql = "SELECT doc_id, lower(COALESCE(kind, 'body')), \
                      COUNT(DISTINCT unit_id), \
                      COUNT(DISTINCT CASE WHEN unit_id NOT LIKE '%:meta_abstract' THEN unit_id END) \
               FROM units \
               WHERE unit_id <> '' AND doc_id <> '' AND vector IS NOT NULL AND dim > 0 \
               GROUP BY doc_id, lower(COALESCE(kind, 'body'))";
    if let Ok(mut st) = conn.prepare(sql) {
        if let Ok(rows) = st.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1).unwrap_or_default(),
                r.get::<_, i64>(2).unwrap_or(0),
                r.get::<_, i64>(3).unwrap_or(0),
            ))
        }) {
            for (doc_id, kind, cnt, ocr_cnt) in rows.flatten() {
                if cnt <= 0 || doc_id.trim().is_empty() {
                    continue;
                }
                snap.doc_ids.insert(doc_id.clone());
                if ocr_cnt > 0 {
                    snap.ocr_doc_ids.insert(doc_id.clone());
                }
                snap.total_units += cnt;
                if kind == "object" {
                    snap.object_units += cnt;
                    *snap.object_counts_by_doc.entry(doc_id).or_insert(0) += cnt;
                } else {
                    snap.body_units += cnt;
                    *snap.body_counts_by_doc.entry(doc_id.clone()).or_insert(0) += cnt;
                    if ocr_cnt > 0 {
                        *snap.ocr_body_counts_by_doc.entry(doc_id).or_insert(0) += ocr_cnt;
                    }
                }
            }
        }
    }
    snap
}

/// Read-only per-paper `(body_units, object_units)` counts from `embed.db`.
pub fn read_embed_db_unit_counts_for_paper(embed_db_path: &Path, paper_key: &str) -> (i64, i64) {
    if paper_key.trim().is_empty() || !embed_db_path.is_file() {
        return (0, 0);
    }
    let Some(conn) = crate::query_ops::open_readonly_db(embed_db_path) else {
        return (0, 0);
    };
    if !crate::query_ops::table_exists(&conn, "units") {
        return (0, 0);
    }
    let mut body = 0i64;
    let mut obj = 0i64;
    let sql = "SELECT lower(COALESCE(kind, 'body')), COUNT(DISTINCT unit_id) \
               FROM units \
               WHERE doc_id = ?1 AND unit_id <> '' AND vector IS NOT NULL AND dim > 0 \
               GROUP BY lower(COALESCE(kind, 'body'))";
    if let Ok(mut st) = conn.prepare(sql) {
        if let Ok(rows) = st.query_map([paper_key], |r| {
            Ok((
                r.get::<_, String>(0).unwrap_or_default(),
                r.get::<_, i64>(1).unwrap_or(0),
            ))
        }) {
            for (kind, cnt) in rows.flatten() {
                if kind == "object" {
                    obj += cnt;
                } else {
                    body += cnt;
                }
            }
        }
    }
    (body, obj)
}

/// Load existing valid `unit_id`s from `embed.db` so incremental sync skips already-embedded units.
pub fn load_existing_embed_unit_ids(embed_db_path: &Path) -> (HashSet<String>, String) {
    let mut ids = HashSet::new();
    let mut provider = String::new();
    if !embed_db_path.is_file() {
        return (ids, provider);
    }
    let Some(conn) = crate::query_ops::open_readonly_db(embed_db_path) else {
        return (ids, provider);
    };
    if crate::query_ops::table_exists(&conn, "index_meta") {
        if let Ok(p) = conn.query_row::<String, _, _>(
            "SELECT value FROM index_meta WHERE key = 'provider'",
            [],
            |r| r.get(0),
        ) {
            provider = p.trim().to_string();
        }
    }
    if !crate::query_ops::table_exists(&conn, "units") {
        return (ids, provider);
    }
    if let Ok(mut st) = conn
        .prepare("SELECT unit_id FROM units WHERE unit_id <> '' AND vector IS NOT NULL AND dim > 0")
    {
        if let Ok(rows) = st.query_map([], |r| r.get::<_, String>(0)) {
            for uid in rows.flatten() {
                if !uid.is_empty() {
                    ids.insert(uid);
                }
            }
        }
    }
    (ids, provider)
}

/// Canonical `source_kind` for pre-OCR Day-1 Title+Abstract vector units.
pub const METADATA_ABSTRACT_SOURCE_KIND: &str = "metadata_abstract";
/// Canonical `unit_id` suffix for pre-OCR Day-1 Title+Abstract vector units (`<KEY>:meta_abstract`).
pub const METADATA_ABSTRACT_UNIT_SUFFIX: &str = ":meta_abstract";

/// Canonical synthetic `unit_id` for pre-OCR Title+Abstract vector chunks.
pub fn metadata_abstract_unit_id(zotero_key: &str) -> String {
    format!("{zotero_key}{METADATA_ABSTRACT_UNIT_SUFFIX}")
}

/// Return `true` when `unit_id` identifies a pre-OCR `:meta_abstract` chunk.
pub fn is_metadata_abstract_unit_id(unit_id: &str) -> bool {
    unit_id.ends_with(METADATA_ABSTRACT_UNIT_SUFFIX)
}

/// Build clean `Title + Authors + Journal + Abstract` text for Day-1 local ONNX search,
/// matching `paperforge/embedding/builder.py::format_metadata_abstract_text`.
pub fn format_metadata_abstract_text(entry: &Value) -> String {
    let mut parts: Vec<String> = Vec::new();
    let str_field = |k: &str| {
        entry
            .get(k)
            .and_then(|v| match v {
                Value::String(s) => Some(s.trim().to_string()),
                Value::Number(n) => Some(n.to_string()),
                _ => None,
            })
            .filter(|s| !s.is_empty())
    };

    if let Some(title) = str_field("title") {
        parts.push(format!("Title: {title}"));
    }

    let mut authors: Vec<String> = Vec::new();
    if let Some(arr) = entry.get("authors").and_then(Value::as_array) {
        for a in arr {
            if let Some(s) = a.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                authors.push(s.to_string());
            }
        }
    } else if let Some(raw_str) = entry
        .get("authors")
        .or_else(|| entry.get("authors_json"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(raw_str) {
            for a in arr {
                if let Some(s) = a.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                    authors.push(s.to_string());
                }
            }
        } else {
            authors.push(raw_str.to_string());
        }
    }
    if authors.is_empty() {
        if let Some(fa) = str_field("first_author") {
            authors.push(fa);
        }
    }
    if !authors.is_empty() {
        let joined = authors
            .iter()
            .take(8)
            .cloned()
            .collect::<Vec<_>>()
            .join(", ");
        parts.push(format!("Authors: {joined}"));
    }

    let journal = str_field("journal");
    let year = str_field("year");
    match (journal, year) {
        (Some(j), Some(y)) => parts.push(format!("Journal: {j} ({y})")),
        (Some(j), None) => parts.push(format!("Journal: {j}")),
        (None, Some(y)) => parts.push(format!("Year: {y}")),
        (None, None) => {}
    }

    if let Some(abs) = str_field("abstract") {
        parts.push(format!("Abstract: {abs}"));
    }

    parts.join("\n").trim().to_string()
}

/// Remove superseded `<KEY>:meta_abstract` placeholder rows from `embed.db` for papers
/// that now have real OCR `body` or `object` vector units persisted in `embed.db`.
/// Fail-soft: returns the count of deleted rows (0 if DB is absent/locked/unmodified).
pub fn prune_superseded_meta_abstract_units(
    embed_db_path: &Path,
    ocr_paper_ids: &HashSet<String>,
) -> usize {
    if ocr_paper_ids.is_empty() || !embed_db_path.is_file() {
        return 0;
    }
    let Ok(mut conn) = rusqlite::Connection::open(embed_db_path) else {
        return 0;
    };
    let _ = conn.busy_timeout(std::time::Duration::from_millis(5_000));
    if !crate::query_ops::table_exists(&conn, "units") {
        return 0;
    }
    let Ok(tx) = conn.transaction() else {
        return 0;
    };
    let mut removed = 0usize;
    for paper_id in ocr_paper_ids {
        let pid = paper_id.trim();
        if pid.is_empty() {
            continue;
        }
        let meta_uid = metadata_abstract_unit_id(pid);
        let has_real_ocr: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM units \
                 WHERE doc_id = ?1 AND unit_id <> ?2 AND unit_id <> '' \
                   AND vector IS NOT NULL AND dim > 0",
                rusqlite::params![pid, meta_uid],
                |r| r.get(0),
            )
            .unwrap_or(0);
        if has_real_ocr > 0 {
            if let Ok(n) = tx.execute(
                "DELETE FROM units WHERE doc_id = ?1 AND unit_id = ?2",
                rusqlite::params![pid, meta_uid],
            ) {
                removed = removed.saturating_add(n);
            }
        }
    }
    if removed > 0 && tx.commit().is_err() {
        return 0;
    }
    removed
}

fn query_ocr_paper_ids_in_pf_db(conn: &rusqlite::Connection) -> HashSet<String> {
    let mut out = HashSet::new();
    for table in ["body_units", "object_units"] {
        if !crate::query_ops::table_exists(conn, table) {
            continue;
        }
        let sql = format!("SELECT DISTINCT paper_id FROM {table} WHERE indexable != 0");
        if let Ok(mut stmt) = conn.prepare(&sql) {
            if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) {
                for pid in rows.flatten() {
                    let t = pid.trim();
                    if !t.is_empty() {
                        out.insert(t.to_string());
                    }
                }
            }
        }
    }
    out
}

fn load_embed_db_meta_abstract_state(
    embed_db_path: &Path,
) -> (HashSet<String>, HashMap<String, Option<String>>) {
    let mut ocr_docs = HashSet::new();
    let mut meta_units: HashMap<String, Option<String>> = HashMap::new();
    if !embed_db_path.is_file() {
        return (ocr_docs, meta_units);
    }
    let Some(conn) = crate::query_ops::open_readonly_db(embed_db_path) else {
        return (ocr_docs, meta_units);
    };
    if !crate::query_ops::table_exists(&conn, "units") {
        return (ocr_docs, meta_units);
    }
    let cols: HashSet<String> = crate::query_ops::table_columns(&conn, "units")
        .into_iter()
        .collect();
    let has_text = cols.contains("text");
    let sql = if has_text {
        "SELECT unit_id, doc_id, text FROM units WHERE unit_id <> '' AND doc_id <> '' AND vector IS NOT NULL AND dim > 0"
    } else {
        "SELECT unit_id, doc_id, NULL FROM units WHERE unit_id <> '' AND doc_id <> '' AND vector IS NOT NULL AND dim > 0"
    };
    if let Ok(mut stmt) = conn.prepare(sql) {
        if let Ok(rows) = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0).unwrap_or_default(),
                r.get::<_, String>(1).unwrap_or_default(),
                r.get::<_, Option<String>>(2).unwrap_or(None),
            ))
        }) {
            for (uid, doc_id, text_opt) in rows.flatten() {
                if uid.is_empty() || doc_id.is_empty() {
                    continue;
                }
                if is_metadata_abstract_unit_id(&uid) {
                    meta_units.insert(uid, text_opt);
                } else {
                    ocr_docs.insert(doc_id);
                }
            }
        }
    }
    (ocr_docs, meta_units)
}

fn default_models_dir() -> Option<PathBuf> {
    if let Ok(root) = std::env::var("PAPERFORGE_MODELS_DIR") {
        let trimmed = root.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if p.is_dir() {
                return Some(p);
            }
        }
    }
    let home = std::env::var("PAPERFORGE_HOME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var("HOME")
                .or_else(|_| std::env::var("USERPROFILE"))
                .ok()
                .filter(|s| !s.trim().is_empty())
                .map(|h| PathBuf::from(h).join(".paperforge"))
        })?;
    let models = home.join("models");
    models.is_dir().then_some(models)
}

fn resolve_default_model_dir_with(
    env_embed_model_dir: Option<&str>,
    env_fast_embed_dir: Option<&str>,
    models_root: Option<&Path>,
) -> Option<PathBuf> {
    for raw in [env_embed_model_dir, env_fast_embed_dir] {
        if let Some(s) = raw.map(str::trim).filter(|s| !s.is_empty()) {
            let p = PathBuf::from(s);
            if p.is_dir() {
                return Some(p);
            }
        }
    }
    let root = models_root?;
    if !root.is_dir() {
        return None;
    }
    let potion = root.join("potion-multilingual-128M");
    if potion.is_dir() {
        return Some(potion);
    }
    if root.join("tokenizer.json").is_file() {
        return Some(root.to_path_buf());
    }
    let has_subdir = std::fs::read_dir(root)
        .ok()
        .into_iter()
        .flatten()
        .flatten()
        .any(|ent| ent.path().is_dir());
    has_subdir.then(|| root.to_path_buf())
}

/// Resolve the default local embedding model directory.
/// Priority:
/// 1. `PAPERFORGE_EMBED_MODEL_DIR`
/// 2. `PAPERFORGE_FAST_EMBED_DIR`
/// 3. `<models_root>/potion-multilingual-128M` (or `<models_root>` if it contains a model dir)
pub fn resolve_default_model_dir() -> Option<PathBuf> {
    let env_embed = std::env::var("PAPERFORGE_EMBED_MODEL_DIR").ok();
    let env_fast = std::env::var("PAPERFORGE_FAST_EMBED_DIR").ok();
    let root = default_models_dir();
    resolve_default_model_dir_with(env_embed.as_deref(), env_fast.as_deref(), root.as_deref())
}

/// Resolve the default `paperforge-embed` provider string for a given `model_dir`.
///
/// Without an explicit `"provider": "model2vec"`, `paperforge-embed` silently falls
/// back to the hash stub (`pf-hash-256`) even when `potion-multilingual-128M` is
/// installed on disk.
pub fn resolve_default_embed_provider(model_dir: Option<&Path>) -> Option<&'static str> {
    let md = model_dir?;
    if !md.is_dir() {
        return None;
    }
    if md.join("embeddings.fp16.npy").is_file() || md.join("model.safetensors").is_file() {
        Some("model2vec")
    } else {
        None
    }
}

/// Verify that a local embedding model directory contains actual model weights on disk.
/// Prevents false-green `available: true` status when only the binary exists (GAP-SET-02).
pub fn has_model_files_on_disk(model_dir: &Path) -> bool {
    if !model_dir.is_dir() {
        return false;
    }
    if model_dir.join("embeddings.fp16.npy").is_file()
        || model_dir.join("model.safetensors").is_file()
    {
        return true;
    }
    if let Ok(rd) = std::fs::read_dir(model_dir) {
        for ent in rd.flatten() {
            let p = ent.path();
            if p.is_file()
                && p.extension()
                    .and_then(|e| e.to_str())
                    .is_some_and(|e| e.eq_ignore_ascii_case("onnx"))
            {
                return true;
            }
            if p.is_dir()
                && (p.join("embeddings.fp16.npy").is_file()
                    || p.join("model.safetensors").is_file()
                    || p.join("model.onnx").is_file())
            {
                return true;
            }
        }
    }
    false
}

fn is_missing_or_empty_str(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => true,
        Some(Value::String(s)) => s.trim().is_empty(),
        _ => false,
    }
}

#[derive(Debug, Clone, Default)]
pub struct VaultEmbedRuntimeConfig {
    pub is_cloud_openai: bool,
    pub base_url: Option<String>,
    pub model: Option<String>,
    pub api_key: Option<String>,
    pub is_keyless_local_http: bool,
}

fn is_loopback_http_url(url: &str) -> bool {
    let low = url.trim().to_ascii_lowercase();
    low.contains("://127.0.0.1") || low.contains("://localhost") || low.contains("://[::1]")
}

/// Resolve whether `vault` is configured for cloud OpenAI-compatible embedding
/// (`vector_db_provider_type == "openai_sdk"` with a non-local `vector_db_api_base`)
/// or local offline `model2vec`.
pub fn resolve_vault_embed_runtime_config(vault: &Path) -> VaultEmbedRuntimeConfig {
    let Ok(cfg) = crate::config_ops::load_canonical_config(vault) else {
        return VaultEmbedRuntimeConfig::default();
    };
    let doc = &cfg.doc;
    let ptype = doc
        .get("vector_db_provider_type")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let local_enabled = doc
        .get("local_embedding_enabled")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let api_base = doc
        .get("vector_db_api_base")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let api_model = doc
        .get("vector_db_api_model")
        .or_else(|| doc.get("vector_db_model"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let emb_profile = doc
        .get("embedding_profile")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("default");

    let is_local_url = api_base
        .as_deref()
        .is_some_and(|b| b.to_ascii_lowercase().starts_with("local://"));
    let explicit_local =
        ptype == "onnx_local" || is_local_url || (ptype.is_empty() && local_enabled);
    if explicit_local {
        return VaultEmbedRuntimeConfig::default();
    }

    let api_key = crate::auth_ops::read_secret_with_fallback("embedding", Some(emb_profile))
        .or_else(|| {
            std::env::var("PAPERFORGE_EMBED_API_KEY")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        });
    let is_keyless_local_http = api_base.as_deref().is_some_and(is_loopback_http_url);
    let is_cloud_ptype = matches!(
        ptype.as_str(),
        "openai_sdk" | "openai" | "siliconflow" | "custom" | "ollama"
    );
    let wants_cloud = is_cloud_ptype && (api_base.is_some() || api_key.is_some());
    if !wants_cloud {
        return VaultEmbedRuntimeConfig::default();
    }

    VaultEmbedRuntimeConfig {
        is_cloud_openai: true,
        base_url: api_base,
        model: api_model,
        api_key,
        is_keyless_local_http,
    }
}

fn inject_default_db_and_model(
    body: &mut Map<String, Value>,
    params: &Value,
    inject_model: bool,
) -> Option<String> {
    let vault_path_opt = params
        .get("vault")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    if is_missing_or_empty_str(body.get("db")) {
        if let Some(ref vp) = vault_path_opt {
            let db_path = resolve_embed_db_path(vp);
            body.insert(
                "db".to_string(),
                Value::String(db_path.to_string_lossy().into_owned()),
            );
        }
    }
    let mut resolved_api_key: Option<String> = None;
    if inject_model {
        if let Some(ref vp) = vault_path_opt {
            let cloud_cfg = resolve_vault_embed_runtime_config(vp);
            let explicit_openai = body
                .get("provider")
                .and_then(Value::as_str)
                .map(|s| s.trim().eq_ignore_ascii_case("openai"))
                .unwrap_or(false);
            if cloud_cfg.is_cloud_openai
                && (is_missing_or_empty_str(body.get("provider")) || explicit_openai)
            {
                if is_missing_or_empty_str(body.get("provider")) {
                    body.insert("provider".to_string(), Value::String("openai".to_string()));
                }
                if is_missing_or_empty_str(body.get("base_url")) {
                    if let Some(ref bu) = cloud_cfg.base_url {
                        body.insert("base_url".to_string(), Value::String(bu.clone()));
                    }
                }
                if is_missing_or_empty_str(body.get("model")) {
                    if let Some(ref m) = cloud_cfg.model {
                        body.insert("model".to_string(), Value::String(m.clone()));
                    }
                }
                resolved_api_key = cloud_cfg.api_key;
                return resolved_api_key;
            }
        }
    }
    if inject_model && is_missing_or_empty_str(body.get("model_dir")) {
        if let Some(md) = resolve_default_model_dir() {
            body.insert(
                "model_dir".to_string(),
                Value::String(md.to_string_lossy().into_owned()),
            );
        }
    }
    if inject_model && is_missing_or_empty_str(body.get("provider")) {
        let md_opt = body
            .get("model_dir")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        if let Some(provider) = resolve_default_embed_provider(md_opt.as_deref()) {
            body.insert("provider".to_string(), Value::String(provider.to_string()));
        }
    }
    resolved_api_key
}

/// Query `paper_id`s whose `lineage(layer='vector').derived_from` lags behind
/// `meta['manifest:' || paper_id].retrieval_identity`.
fn query_stale_vector_paper_ids(conn: &rusqlite::Connection) -> HashSet<String> {
    let mut stale = HashSet::new();
    if !crate::query_ops::table_exists(conn, "papers")
        || !crate::query_ops::table_exists(conn, "meta")
        || !crate::query_ops::table_exists(conn, "lineage")
    {
        return stale;
    }
    let sql = "SELECT DISTINCT p.zotero_key
               FROM papers p
               JOIN meta m ON m.key = 'manifest:' || p.zotero_key
               JOIN lineage l ON l.paper_id = p.zotero_key AND l.layer = 'vector'
               WHERE p.ocr_status = 'done'
                 AND json_valid(m.value) = 1
                 AND json_extract(m.value, '$.retrieval_identity') IS NOT NULL
                 AND json_extract(m.value, '$.retrieval_identity') <> ''
                 AND COALESCE(l.derived_from, '') <> json_extract(m.value, '$.retrieval_identity')";
    if let Ok(mut stmt) = conn.prepare(sql) {
        if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) {
            for pid in rows.flatten() {
                if !pid.trim().is_empty() {
                    stale.insert(pid);
                }
            }
        }
    }
    stale
}

/// Count how many `eligible_ids` are completely covered by real OCR vector units
/// in `embed_snap` (excluding `:meta_abstract` placeholder rows and rejecting
/// object-only papers when `paperforge.db::body_units` expects body vectors).
pub(crate) fn count_covered_embed_papers(
    conn: &rusqlite::Connection,
    embed_snap: &EmbedDbSnapshot,
    eligible_ids: &HashSet<String>,
) -> i64 {
    if !embed_snap.has_vectors() || eligible_ids.is_empty() {
        return 0;
    }
    let has_body_table = crate::query_ops::table_exists(conn, "body_units");
    let has_obj_table = crate::query_ops::table_exists(conn, "object_units");
    let mut expected_body: HashMap<String, i64> = HashMap::new();
    let mut expected_obj: HashMap<String, i64> = HashMap::new();
    if has_body_table {
        let body_cols = crate::query_ops::table_columns(conn, "body_units");
        let sql = if body_cols.iter().any(|c| c == "unit_text") {
            "SELECT paper_id, COUNT(*) FROM body_units \
             WHERE indexable = 1 AND trim(COALESCE(unit_text, '')) <> '' \
             GROUP BY paper_id"
        } else {
            "SELECT paper_id, COUNT(*) FROM body_units WHERE indexable = 1 GROUP BY paper_id"
        };
        if let Ok(mut stmt) = conn.prepare(sql) {
            if let Ok(rows) =
                stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))
            {
                for (pid, cnt) in rows.flatten() {
                    if cnt > 0 {
                        expected_body.insert(pid, cnt);
                    }
                }
            }
        }
    }
    if has_obj_table {
        let obj_cols = crate::query_ops::table_columns(conn, "object_units");
        let has_obj_text = obj_cols.iter().any(|c| c == "object_label")
            && obj_cols.iter().any(|c| c == "caption_text")
            && obj_cols.iter().any(|c| c == "nearby_body_text");
        let sql = if has_obj_text {
            "SELECT paper_id, COUNT(*) FROM object_units \
             WHERE indexable = 1 \
               AND (trim(COALESCE(object_label, '')) <> '' \
                    OR trim(COALESCE(caption_text, '')) <> '' \
                    OR trim(COALESCE(nearby_body_text, '')) <> '') \
             GROUP BY paper_id"
        } else {
            "SELECT paper_id, COUNT(*) FROM object_units WHERE indexable = 1 GROUP BY paper_id"
        };
        if let Ok(mut stmt) = conn.prepare(sql) {
            if let Ok(rows) =
                stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))
            {
                for (pid, cnt) in rows.flatten() {
                    if cnt > 0 {
                        expected_obj.insert(pid, cnt);
                    }
                }
            }
        }
    }
    let has_any_expected_units = !expected_body.is_empty() || !expected_obj.is_empty();
    eligible_ids
        .iter()
        .filter(|pid| {
            if !has_any_expected_units {
                return embed_snap.ocr_doc_ids.contains(*pid);
            }
            let exp_b = expected_body.get(*pid).copied().unwrap_or(0);
            let exp_o = expected_obj.get(*pid).copied().unwrap_or(0);
            let act_b = embed_snap
                .ocr_body_counts_by_doc
                .get(*pid)
                .copied()
                .unwrap_or(0);
            let act_o = embed_snap
                .object_counts_by_doc
                .get(*pid)
                .copied()
                .unwrap_or(0);
            (exp_b == 0 || act_b >= exp_b) && (exp_o == 0 || act_o >= exp_o) && (act_b + act_o > 0)
        })
        .count() as i64
}

/// Synchronize `paperforge.db::lineage(layer='vector')` and `build_state` after a
/// successful `paperforge-embed` run so subsequent restarts see `stale_papers == 0`
/// and `pending_papers == 0` instead of re-triggering auto-embed forever.
pub fn sync_paperforge_embed_state_after_run(
    vault: &Path,
    embed_snap: &EmbedDbSnapshot,
) -> Result<usize, String> {
    if !embed_snap.has_vectors() {
        return Ok(0);
    }
    let pf_db = crate::query_ops::resolve_engine_dir(vault)
        .join("indexes")
        .join("paperforge.db");
    if !pf_db.is_file() {
        return Ok(0);
    }
    let mut conn = rusqlite::Connection::open(&pf_db).map_err(|e| {
        format!(
            "Failed to open {} for lineage writeback: {e}",
            pf_db.display()
        )
    })?;
    let _ = conn.busy_timeout(std::time::Duration::from_millis(5000));

    let now_iso: String = conn
        .query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now')", [], |r| {
            r.get(0)
        })
        .unwrap_or_default();

    let mut updated_lineage = 0usize;
    let has_lineage = crate::query_ops::table_exists(&conn, "lineage");
    let has_meta = crate::query_ops::table_exists(&conn, "meta");
    let has_build_state = crate::query_ops::table_exists(&conn, "build_state");

    let tx = conn
        .transaction()
        .map_err(|e| format!("Failed to start writeback transaction: {e}"))?;

    if has_lineage && has_meta {
        let cols: HashSet<String> = crate::query_ops::table_columns(&tx, "lineage")
            .into_iter()
            .collect();
        if cols.contains("paper_id") && cols.contains("layer") && cols.contains("derived_from") {
            let mut manifests: Vec<(String, String)> = Vec::new();
            if let Ok(mut stmt) = tx.prepare(
                "SELECT substr(key, 10), json_extract(value, '$.retrieval_identity')
                 FROM meta
                 WHERE key LIKE 'manifest:%'
                   AND json_valid(value) = 1
                   AND json_extract(value, '$.retrieval_identity') IS NOT NULL
                   AND json_extract(value, '$.retrieval_identity') <> ''",
            ) {
                if let Ok(rows) =
                    stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                {
                    for (pid, rid) in rows.flatten() {
                        if embed_snap.doc_ids.contains(&pid) && !rid.trim().is_empty() {
                            manifests.push((pid, rid));
                        }
                    }
                }
            }

            let has_identity = cols.contains("identity");
            let has_emb_id = cols.contains("embedding_identity");
            let has_updated = cols.contains("updated_at");
            let emb_id = if !embed_snap.embed_identity.is_empty() {
                embed_snap.embed_identity.as_str()
            } else if !embed_snap.provider.is_empty() || !embed_snap.model.is_empty() {
                // Fallback when embed_identity row is absent.
                embed_snap.model.as_str()
            } else {
                "embed.db"
            };

            let mut ins_cols = vec!["paper_id", "layer", "derived_from"];
            let mut ins_vals = vec!["?1".to_string(), "'vector'".to_string(), "?2".to_string()];
            let mut upd_sets = vec!["derived_from = excluded.derived_from"];
            let mut next_idx = 3usize;
            if has_identity {
                ins_cols.push("identity");
                ins_vals.push(format!("?{next_idx}"));
                upd_sets.push("identity = excluded.identity");
                next_idx += 1;
            }
            if has_emb_id {
                ins_cols.push("embedding_identity");
                ins_vals.push(format!("?{next_idx}"));
                upd_sets.push("embedding_identity = excluded.embedding_identity");
                next_idx += 1;
            }
            if has_updated {
                ins_cols.push("updated_at");
                ins_vals.push(format!("?{next_idx}"));
                upd_sets.push("updated_at = excluded.updated_at");
            }
            let ins_cols_sql = ins_cols.join(", ");
            let ins_vals_sql = ins_vals.join(", ");
            let upsert_sql = format!(
                "INSERT INTO lineage ({ins_cols_sql}) VALUES ({ins_vals_sql}) \
                 ON CONFLICT(paper_id, layer) DO UPDATE SET {}",
                upd_sets.join(", ")
            );
            let ins_sql = format!("INSERT INTO lineage ({ins_cols_sql}) VALUES ({ins_vals_sql})");
            let fallback_del_ins = has_identity || has_emb_id || has_updated;
            for (pid, rid) in manifests {
                let mut bound: Vec<rusqlite::types::Value> = vec![
                    rusqlite::types::Value::Text(pid.clone()),
                    rusqlite::types::Value::Text(rid.clone()),
                ];
                if has_identity {
                    bound.push(rusqlite::types::Value::Text(emb_id.to_string()));
                }
                if has_emb_id {
                    bound.push(rusqlite::types::Value::Text(emb_id.to_string()));
                }
                if has_updated {
                    bound.push(rusqlite::types::Value::Text(now_iso.clone()));
                }
                let res = tx.execute(&upsert_sql, rusqlite::params_from_iter(bound.iter()));
                match res {
                    Ok(_) => updated_lineage += 1,
                    Err(_) if fallback_del_ins => {
                        // Legacy tables without PRIMARY KEY (paper_id, layer): delete then insert.
                        let _ = tx.execute(
                            "DELETE FROM lineage WHERE paper_id = ?1 AND layer = 'vector'",
                            rusqlite::params![pid],
                        );
                        if tx
                            .execute(&ins_sql, rusqlite::params_from_iter(bound.iter()))
                            .is_ok()
                        {
                            updated_lineage += 1;
                        }
                    }
                    Err(_) => {}
                }
            }
        }
    }

    if has_build_state {
        let bs_cols: HashSet<String> = crate::query_ops::table_columns(&tx, "build_state")
            .into_iter()
            .collect();
        let has_bs_updated = bs_cols.contains("updated_at");
        let has_papers_table = crate::query_ops::table_exists(&tx, "papers");
        let (bs_status, cur_str, total_str) = if has_papers_table {
            let eligible_ids =
                crate::supervisor::NativeControlDaemon::query_eligible_embed_paper_ids(&tx);
            if eligible_ids.is_empty() {
                let total = embed_snap.paper_count().to_string();
                ("completed", total.clone(), total)
            } else {
                let covered = count_covered_embed_papers(&tx, embed_snap, &eligible_ids);
                let total = eligible_ids.len() as i64;
                let status = if covered >= total {
                    "completed"
                } else {
                    "partial"
                };
                (status, covered.to_string(), total.to_string())
            }
        } else {
            let total = embed_snap.paper_count().to_string();
            ("completed", total.clone(), total)
        };
        let endpoint = if embed_snap.provider.eq_ignore_ascii_case("model2vec")
            || embed_snap.model.to_ascii_lowercase().contains("potion")
        {
            "local://onnx/potion-multilingual-128M".to_string()
        } else if !embed_snap.embed_identity.is_empty() {
            embed_snap.embed_identity.clone()
        } else {
            "local://onnx/potion-multilingual-128M".to_string()
        };
        let model_val = if !embed_snap.model.is_empty() {
            embed_snap.model.clone()
        } else {
            "minishlab/potion-multilingual-128M".to_string()
        };
        let entries = [
            ("status", bs_status),
            ("current", cur_str.as_str()),
            ("total", total_str.as_str()),
            ("model", model_val.as_str()),
            ("vector_provider_endpoint", endpoint.as_str()),
            ("finished_at", now_iso.as_str()),
            ("last_update", now_iso.as_str()),
        ];
        for (k, v) in entries {
            if has_bs_updated {
                let _ = tx.execute(
                    "INSERT INTO build_state (key, value, updated_at) VALUES (?1, ?2, ?3) \
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                    rusqlite::params![k, v, now_iso],
                );
            } else {
                let _ = tx.execute(
                    "INSERT INTO build_state (key, value) VALUES (?1, ?2) \
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    rusqlite::params![k, v],
                );
            }
        }
    }

    tx.commit()
        .map_err(|e| format!("Failed to commit embed state writeback: {e}"))?;
    Ok(updated_lineage)
}

fn extract_first_page(raw_json: &str) -> i64 {
    let Ok(val) = serde_json::from_str::<Value>(raw_json) else {
        return raw_json.trim().parse::<i64>().unwrap_or(1).max(1);
    };
    match val {
        Value::Number(n) => n.as_i64().unwrap_or(1).max(1),
        Value::Array(arr) => arr
            .first()
            .and_then(|item| match item {
                Value::Number(n) => n.as_i64(),
                Value::Object(obj) => obj.get("page").and_then(Value::as_i64),
                Value::String(s) => s.trim().parse::<i64>().ok(),
                _ => None,
            })
            .unwrap_or(1)
            .max(1),
        _ => 1,
    }
}

fn extract_first_block_id(raw_json: &str) -> String {
    let Ok(val) = serde_json::from_str::<Value>(raw_json) else {
        return raw_json.trim().to_string();
    };
    match val {
        Value::String(s) => s,
        Value::Array(arr) => arr
            .first()
            .and_then(|item| match item {
                Value::String(s) => Some(s.clone()),
                Value::Number(n) => Some(n.to_string()),
                Value::Object(obj) => obj
                    .get("block_id")
                    .or_else(|| obj.get("id"))
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                _ => None,
            })
            .unwrap_or_default(),
        _ => String::new(),
    }
}

struct PaperMetaRow {
    title: String,
    year: String,
    first_author: String,
    journal: String,
    domain: String,
}

const EMBED_BATCH_SIZE: usize = 256;

fn embed_rpc_timeout() -> std::time::Duration {
    let ms = std::env::var("PF_EMBED_RPC_TIMEOUT_MS")
        .ok()
        .and_then(|s| s.trim().parse::<u64>().ok())
        .filter(|&v| v > 0)
        .unwrap_or(30_000);
    std::time::Duration::from_millis(ms)
}

struct WarmEmbedProcess {
    child: Child,
    stdin: ChildStdin,
    line_rx: std::sync::mpsc::Receiver<Result<String, String>>,
    program: PathBuf,
    extra_args: Vec<String>,
    api_key: Option<String>,
    pid: u32,
}

impl WarmEmbedProcess {
    fn spawn(program: &Path, extra_args: &[String], api_key: Option<&str>) -> Result<Self, String> {
        let mut cmd = Command::new(program);
        cmd.args(extra_args)
            .args(["serve", "--stdio"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        if let Some(k) = api_key.map(str::trim).filter(|s| !s.is_empty()) {
            cmd.env("PAPERFORGE_EMBED_API_KEY", k);
        } else {
            cmd.env_remove("PAPERFORGE_EMBED_API_KEY");
        }
        configure_worker_command(&mut cmd);

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn {} serve --stdio: {e}", program.display()))?;
        attach_child_to_job(&child);
        let pid = child.id();
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "Failed to capture stdin for paperforge-embed".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "Failed to capture stdout for paperforge-embed".to_string())?;
        let (tx, rx) = std::sync::mpsc::channel::<Result<String, String>>();
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            loop {
                let mut line = String::new();
                match reader.read_line(&mut line) {
                    Ok(0) => {
                        let _ = tx.send(Err("embed stdio closed (EOF)".to_string()));
                        break;
                    }
                    Ok(_) => {
                        if tx.send(Ok(line)).is_err() {
                            break;
                        }
                    }
                    Err(e) => {
                        let _ = tx.send(Err(format!("embed stdio read failed: {e}")));
                        break;
                    }
                }
            }
        });
        Ok(Self {
            child,
            stdin,
            line_rx: rx,
            program: program.to_path_buf(),
            extra_args: extra_args.to_vec(),
            api_key: api_key
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned),
            pid,
        })
    }

    fn is_alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    fn send_and_recv(&mut self, req: &Value) -> Result<Value, String> {
        let mut line = serde_json::to_string(req)
            .map_err(|e| format!("Failed to serialize embed request: {e}"))?;
        line.push('\n');
        self.stdin
            .write_all(line.as_bytes())
            .and_then(|()| self.stdin.flush())
            .map_err(|e| format!("embed stdio write failed: {e}"))?;

        let timeout = embed_rpc_timeout();
        let resp_line = match self.line_rx.recv_timeout(timeout) {
            Ok(Ok(s)) => s,
            Ok(Err(e)) => return Err(e),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                kill_process_tree(&mut self.child);
                return Err(format!(
                    "embed stdio timed out after {}ms",
                    timeout.as_millis()
                ));
            }
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                return Err("embed stdio closed (EOF)".to_string());
            }
        };
        serde_json::from_str::<Value>(resp_line.trim())
            .map_err(|e| format!("Invalid embed NDJSON response: {e}"))
    }

    fn terminate(&mut self) {
        let _ = self
            .stdin
            .write_all(b"{\"id\":\"shutdown\",\"op\":\"shutdown\"}\n");
        let _ = self.stdin.flush();
        for _ in 0..10 {
            if matches!(self.child.try_wait(), Ok(Some(_)) | Err(_)) {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        kill_process_tree(&mut self.child);
    }
}

impl Drop for WarmEmbedProcess {
    fn drop(&mut self) {
        self.terminate();
    }
}

struct BridgeConfig {
    explicit_cmd: Option<(PathBuf, Vec<String>)>,
}

/// Thread-safe handle to a lazy warm `paperforge-embed serve --stdio` process.
#[derive(Clone)]
pub struct EmbedBridge {
    config: Arc<BridgeConfig>,
    proc: Arc<Mutex<Option<WarmEmbedProcess>>>,
    seq: Arc<AtomicU64>,
}

impl EmbedBridge {
    /// Construct a managed bridge that resolves `PAPERFORGE_EMBED_BIN` or sibling
    /// `paperforge-embed(.exe)` lazily. Performs zero I/O or process spawning on init.
    pub fn new_managed() -> Self {
        Self {
            config: Arc::new(BridgeConfig { explicit_cmd: None }),
            proc: Arc::new(Mutex::new(None)),
            seq: Arc::new(AtomicU64::new(1)),
        }
    }

    /// Construct a bridge pinned to an explicit command + prefix args (useful for tests).
    #[cfg(test)]
    pub fn with_command(program: PathBuf, extra_args: Vec<String>) -> Self {
        Self {
            config: Arc::new(BridgeConfig {
                explicit_cmd: Some((program, extra_args)),
            }),
            proc: Arc::new(Mutex::new(None)),
            seq: Arc::new(AtomicU64::new(1)),
        }
    }

    fn resolve_command(&self) -> Option<(PathBuf, Vec<String>)> {
        if let Some(ref explicit) = self.config.explicit_cmd {
            return Some(explicit.clone());
        }
        resolve_embed_binary().map(|p| (p, Vec::new()))
    }

    fn next_id(&self, op: &str) -> String {
        let n = self.seq.fetch_add(1, Ordering::Relaxed);
        format!("emb-{op}-{n}")
    }

    /// Return `native.embed.status` payload without spawning any subprocess.
    pub fn status(&self, req_model_dir: Option<&str>) -> Value {
        let resolved = self.resolve_command();
        let (running, pid, active_program) = {
            let mut g = self.proc.lock_recover();
            match g.as_mut() {
                Some(p) => {
                    if p.is_alive() {
                        (true, Some(p.pid), Some(p.program.clone()))
                    } else {
                        *g = None;
                        (false, None, None)
                    }
                }
                None => (false, None, None),
            }
        };
        let binary_available = resolved.is_some();
        let program = resolved
            .as_ref()
            .map(|(p, _)| p.to_string_lossy().into_owned())
            .or_else(|| active_program.map(|p| p.to_string_lossy().into_owned()));
        let model_dir_path = req_model_dir
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .or_else(resolve_default_model_dir);
        let model_ready = model_dir_path
            .as_deref()
            .is_some_and(has_model_files_on_disk);
        let model_dir = model_dir_path.map(|p| p.to_string_lossy().into_owned());
        let available = binary_available && model_ready;

        pf_ok(
            "native.embed.status",
            json!({
                "available": available,
                "binary_available": binary_available,
                "model_ready": model_ready,
                "model_files_present": model_ready,
                "program": program,
                "running": running,
                "pid": pid,
                "model_dir": model_dir,
            }),
        )
    }

    /// Forward an NDJSON request to the warm `paperforge-embed serve --stdio` child.
    /// Automatically respawns once if the child crashed or returned EOF.
    pub fn call(&self, op: &str, body: Map<String, Value>) -> Value {
        self.call_with_api_key(op, body, None)
    }

    pub fn call_with_api_key(
        &self,
        op: &str,
        body: Map<String, Value>,
        api_key: Option<&str>,
    ) -> Value {
        self.call_with_api_key_cancel(op, body, api_key, None)
    }

    pub fn call_with_api_key_cancel(
        &self,
        op: &str,
        mut body: Map<String, Value>,
        api_key: Option<&str>,
        is_cancelled: Option<&dyn Fn() -> bool>,
    ) -> Value {
        let cmd_name = format!("native.embed.{op}");
        if is_cancelled.is_some_and(|f| f()) {
            return pf_err(
                &cmd_name,
                "RETRIEVE_CANCELLED",
                "Embedding request cancelled before dispatch.",
                json!({ "cancelled": true }),
                &[],
            );
        }
        let Some((program, extra_args)) = self.resolve_command() else {
            return pf_err(
                &cmd_name,
                "EMBED_NOT_AVAILABLE",
                "Standalone paperforge-embed binary not found (set PAPERFORGE_EMBED_BIN or place sibling binary next to paperforge-daemon).",
                json!({ "available": false }),
                &["Install or repair the standalone paperforge-embed companion binary via Settings -> Local Embedding (or set PAPERFORGE_EMBED_BIN)."],
            );
        };

        let req_id = self.next_id(op);
        body.insert("id".to_string(), Value::String(req_id));
        body.insert("op".to_string(), Value::String(op.to_string()));
        let req_val = Value::Object(body);
        let norm_key = api_key.map(str::trim).filter(|s| !s.is_empty());

        let mut last_err = String::new();
        for attempt in 0..2 {
            if is_cancelled.is_some_and(|f| f()) {
                return pf_err(
                    &cmd_name,
                    "RETRIEVE_CANCELLED",
                    "Embedding request cancelled.",
                    json!({ "cancelled": true }),
                    &[],
                );
            }
            let mut g = self.proc.lock_recover();
            if is_cancelled.is_some_and(|f| f()) {
                return pf_err(
                    &cmd_name,
                    "RETRIEVE_CANCELLED",
                    "Embedding request cancelled while waiting for embed worker.",
                    json!({ "cancelled": true }),
                    &[],
                );
            }
            let needs_spawn = match g.as_mut() {
                Some(p) => {
                    !p.is_alive()
                        || p.program != program
                        || p.extra_args != extra_args
                        || p.api_key.as_deref() != norm_key
                }
                None => true,
            };
            if needs_spawn {
                *g = None;
                match WarmEmbedProcess::spawn(&program, &extra_args, norm_key) {
                    Ok(p) => *g = Some(p),
                    Err(e) => {
                        return pf_err(
                            &cmd_name,
                            "EMBED_SPAWN_FAILED",
                            &e,
                            json!({ "program": program.to_string_lossy() }),
                            &[],
                        );
                    }
                }
            }
            let proc = g.as_mut().expect("warm embed process spawned");
            match proc.send_and_recv(&req_val) {
                Ok(resp) => {
                    if is_cancelled.is_some_and(|f| f()) {
                        return pf_err(
                            &cmd_name,
                            "RETRIEVE_CANCELLED",
                            "Embedding request superseded by a newer query.",
                            json!({ "cancelled": true }),
                            &[],
                        );
                    }
                    let is_err = resp.get("status").and_then(Value::as_str) == Some("failed")
                        || resp.get("ok").and_then(Value::as_bool) == Some(false);
                    if is_err {
                        let code = resp
                            .get("error")
                            .and_then(|e| e.get("code"))
                            .and_then(Value::as_str)
                            .unwrap_or("EMBED_ERROR")
                            .to_string();
                        let msg = resp
                            .get("error")
                            .and_then(|e| e.get("message"))
                            .and_then(Value::as_str)
                            .unwrap_or("paperforge-embed returned failure")
                            .to_string();
                        return pf_err(&cmd_name, &code, &msg, resp, &[]);
                    }
                    return pf_ok(&cmd_name, resp);
                }
                Err(e) => {
                    last_err = e;
                    // Tear down broken child before retrying once.
                    if let Some(mut dead) = g.take() {
                        kill_process_tree(&mut dead.child);
                    }
                    if attempt == 1 {
                        break;
                    }
                }
            }
        }

        pf_err(
            &cmd_name,
            "EMBED_IPC_FAILED",
            &format!("paperforge-embed stdio failed after respawn: {last_err}"),
            json!({ "program": program.to_string_lossy() }),
            &[],
        )
    }

    /// Gracefully stop the warm child process if running.
    pub fn shutdown(&self) {
        let taken = self.proc.lock_recover().take();
        drop(taken);
    }

    /// Handle `native.embed.status`.
    pub fn handle_status(&self, params: &Value) -> Value {
        let model_dir = params.get("model_dir").and_then(Value::as_str);
        self.status(model_dir)
    }

    /// Handle `native.embed.search`.
    pub fn handle_search(&self, params: &Value) -> Value {
        self.handle_search_cancellable(params, None)
    }

    /// Handle `native.embed.search` with an optional cooperative cancellation predicate.
    pub fn handle_search_cancellable(
        &self,
        params: &Value,
        is_cancelled: Option<&dyn Fn() -> bool>,
    ) -> Value {
        let mut body = Map::new();
        for key in [
            "db",
            "query",
            "mode",
            "doc_id",
            "kind",
            "model_dir",
            "model",
            "provider",
            "base_url",
            "dim",
            "offset",
            "max_per_doc",
            "rewrite",
            "rerank",
        ] {
            if let Some(v) = params.get(key).filter(|v| !v.is_null()) {
                body.insert(key.to_string(), v.clone());
            }
        }
        if let Some(limit) = params
            .get("limit")
            .or_else(|| params.get("top_k"))
            .filter(|v| !v.is_null())
        {
            body.insert("limit".to_string(), limit.clone());
        }
        let api_key = inject_default_db_and_model(&mut body, params, true);
        self.call_with_api_key_cancel("search", body, api_key.as_deref(), is_cancelled)
    }

    /// Handle `native.embed.index`.
    pub fn handle_index(&self, params: &Value) -> Value {
        let mut body = Map::new();
        for key in [
            "db",
            "units",
            "model_dir",
            "model",
            "provider",
            "base_url",
            "dim",
            "batch_size",
        ] {
            if let Some(v) = params.get(key).filter(|v| !v.is_null()) {
                body.insert(key.to_string(), v.clone());
            }
        }
        if let Some(input) = params
            .get("input")
            .or_else(|| params.get("units_file"))
            .filter(|v| !v.is_null())
        {
            body.insert("input".to_string(), input.clone());
        }
        let api_key = inject_default_db_and_model(&mut body, params, true);
        self.call_with_api_key("index", body, api_key.as_deref())
    }

    /// Handle `native.embed.relations`.
    pub fn handle_relations(&self, params: &Value) -> Value {
        let mut body = Map::new();
        for key in ["db", "doc_id"] {
            if let Some(v) = params.get(key).filter(|v| !v.is_null()) {
                body.insert(key.to_string(), v.clone());
            }
        }
        if let Some(limit) = params
            .get("limit")
            .or_else(|| params.get("top_k"))
            .filter(|v| !v.is_null())
        {
            body.insert("limit".to_string(), limit.clone());
        }
        let _ = inject_default_db_and_model(&mut body, params, false);
        self.call("relations", body)
    }

    /// Stream indexable `body_units` and `object_units` from `paperforge.db`
    /// (read-only, bounded 256-unit batches) into the dedicated `embed.db` via
    /// the warm `paperforge-embed serve --stdio` bridge.
    ///
    /// Incremental by default (`force_rebuild = false`): skips every `unit_id`
    /// already stored with a valid vector in `embed.db`, returning immediately
    /// without spawning batches when 0 units are pending.
    ///
    /// Never writes to or passes `paperforge.db` to `paperforge-embed`.
    pub fn sync_vault_units_to_embed_db(
        &self,
        vault: &Path,
        keys: Option<&[String]>,
        on_progress: impl FnMut(usize, usize, &str),
    ) -> Result<Value, String> {
        self.sync_vault_units_to_embed_db_with_options(vault, keys, false, on_progress)
    }

    /// Stream indexable `body_units` and `object_units` into `embed.db` with explicit
    /// `force_rebuild` control (`false` = incremental skip of existing `unit_id`s;
    /// `true` = re-embed all matching units).
    pub fn sync_vault_units_to_embed_db_with_options(
        &self,
        vault: &Path,
        keys: Option<&[String]>,
        force_rebuild: bool,
        mut on_progress: impl FnMut(usize, usize, &str),
    ) -> Result<Value, String> {
        let pf_db = crate::query_ops::resolve_engine_dir(vault)
            .join("indexes")
            .join("paperforge.db");
        if !pf_db.is_file() {
            return Err(format!("paperforge.db not found at {}", pf_db.display()));
        }
        let conn = crate::query_ops::open_readonly_db(&pf_db)
            .ok_or_else(|| format!("Failed to open read-only {}", pf_db.display()))?;

        let embed_db = crate::config_ops::strip_verbatim_prefix(&resolve_embed_db_path(vault));
        if let Some(parent) = embed_db.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let embed_db_str = embed_db.to_string_lossy().into_owned();
        let cloud_cfg = resolve_vault_embed_runtime_config(vault);
        if cloud_cfg.is_cloud_openai
            && !cloud_cfg.is_keyless_local_http
            && cloud_cfg.api_key.is_none()
        {
            return Err(
                "Cloud embedding API key not configured. Configure it in Settings → Smart Retrieval or enable Local Offline Embedding."
                    .to_string(),
            );
        }
        let model_dir_opt = if cloud_cfg.is_cloud_openai {
            None
        } else {
            resolve_default_model_dir()
        };
        let resolved_provider = if cloud_cfg.is_cloud_openai {
            Some("openai")
        } else {
            resolve_default_embed_provider(model_dir_opt.as_deref())
        };

        let (raw_existing_ids, existing_provider) = if force_rebuild {
            (HashSet::new(), String::new())
        } else {
            load_existing_embed_unit_ids(&embed_db)
        };
        // One-time auto-upgrade: if embed.db was previously mis-indexed with the hash stub
        // while a real model2vec directory (potion-multilingual-128M) is installed, rebuild once.
        let auto_upgrade_from_hash = !force_rebuild
            && existing_provider.eq_ignore_ascii_case("hash")
            && resolved_provider == Some("model2vec");
        let effective_force = force_rebuild || auto_upgrade_from_hash;
        let existing_unit_ids = if effective_force {
            HashSet::new()
        } else {
            raw_existing_ids
        };
        let stale_paper_ids = if effective_force {
            HashSet::new()
        } else {
            query_stale_vector_paper_ids(&conn)
        };
        let stale_papers_reembedded = stale_paper_ids.len();

        let key_filter: Option<HashSet<String>> = keys.and_then(|ks| {
            let set: HashSet<String> = ks
                .iter()
                .map(|k| k.trim().to_string())
                .filter(|k| !k.is_empty())
                .collect();
            (!set.is_empty()).then_some(set)
        });

        let has_papers = crate::query_ops::table_exists(&conn, "papers");
        let has_body = crate::query_ops::table_exists(&conn, "body_units");
        let has_objects = crate::query_ops::table_exists(&conn, "object_units");

        let mut papers_meta: HashMap<String, PaperMetaRow> = HashMap::new();
        if has_papers {
            let mut stmt = conn
                .prepare(
                    "SELECT zotero_key, title, year, first_author, journal, domain FROM papers",
                )
                .map_err(|e| format!("Failed to prepare papers query: {e}"))?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0).unwrap_or_default(),
                        PaperMetaRow {
                            title: r
                                .get::<_, Option<String>>(1)
                                .unwrap_or(None)
                                .unwrap_or_default(),
                            year: r
                                .get::<_, Option<String>>(2)
                                .unwrap_or(None)
                                .unwrap_or_default(),
                            first_author: r
                                .get::<_, Option<String>>(3)
                                .unwrap_or(None)
                                .unwrap_or_default(),
                            journal: r
                                .get::<_, Option<String>>(4)
                                .unwrap_or(None)
                                .unwrap_or_default(),
                            domain: r
                                .get::<_, Option<String>>(5)
                                .unwrap_or(None)
                                .unwrap_or_default(),
                        },
                    ))
                })
                .map_err(|e| format!("Failed to query papers: {e}"))?;
            for row in rows.flatten() {
                if let Some(ref f) = key_filter {
                    if !f.contains(&row.0) {
                        continue;
                    }
                }
                papers_meta.insert(row.0, row.1);
            }
        }

        let make_metadata = |paper_id: &str, page: i64| -> Value {
            if let Some(m) = papers_meta.get(paper_id) {
                json!({
                    "title": m.title,
                    "year": m.year,
                    "first_author": m.first_author,
                    "journal": m.journal,
                    "domain": m.domain,
                    "paper_id": paper_id,
                    "page": page,
                })
            } else {
                json!({
                    "title": "",
                    "year": "",
                    "first_author": "",
                    "journal": "",
                    "domain": "",
                    "paper_id": paper_id,
                    "page": page,
                })
            }
        };

        // Group BOTH `body_units` and `object_units` by `paper_id` so every `index`
        // request to `paperforge-embed` sends a complete document (its full-doc
        // replacement semantics delete any prior unit_id absent from the batch!).
        let mut units_by_paper: BTreeMap<String, Vec<(String, Value)>> = BTreeMap::new();
        if has_body {
            let mut stmt = conn
                .prepare(
                    "SELECT unit_id, paper_id, section_path, unit_text, page_span_json, block_span_json FROM body_units WHERE indexable != 0",
                )
                .map_err(|e| format!("Failed to prepare body_units query: {e}"))?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0).unwrap_or_default(),
                        r.get::<_, String>(1).unwrap_or_default(),
                        r.get::<_, String>(2).unwrap_or_default(),
                        r.get::<_, String>(3).unwrap_or_default(),
                        r.get::<_, String>(4).unwrap_or_default(),
                        r.get::<_, String>(5).unwrap_or_default(),
                    ))
                })
                .map_err(|e| format!("Failed to query body_units: {e}"))?;
            for row in rows.flatten() {
                let (unit_id, paper_id, section_path, text, page_span, block_span) = row;
                if let Some(ref f) = key_filter {
                    if !f.contains(&paper_id) {
                        continue;
                    }
                }
                if text.trim().is_empty() {
                    continue;
                }
                let page = extract_first_page(&page_span);
                let block_id = extract_first_block_id(&block_span);
                let meta = make_metadata(&paper_id, page);
                let obj = json!({
                    "doc_id": paper_id,
                    "unit_id": unit_id,
                    "kind": "body",
                    "section_path": section_path,
                    "page": page,
                    "block_id": block_id,
                    "text": text,
                    "metadata": meta,
                });
                units_by_paper
                    .entry(paper_id)
                    .or_default()
                    .push((unit_id, obj));
            }
        }

        if has_objects {
            let mut stmt = conn
                .prepare(
                    "SELECT unit_id, paper_id, section_path, object_label, caption_text, nearby_body_text, page_span_json, block_span_json FROM object_units WHERE indexable != 0",
                )
                .map_err(|e| format!("Failed to prepare object_units query: {e}"))?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0).unwrap_or_default(),
                        r.get::<_, String>(1).unwrap_or_default(),
                        r.get::<_, String>(2).unwrap_or_default(),
                        r.get::<_, String>(3).unwrap_or_default(),
                        r.get::<_, String>(4).unwrap_or_default(),
                        r.get::<_, String>(5).unwrap_or_default(),
                        r.get::<_, String>(6).unwrap_or_default(),
                        r.get::<_, String>(7).unwrap_or_default(),
                    ))
                })
                .map_err(|e| format!("Failed to query object_units: {e}"))?;
            for row in rows.flatten() {
                let (
                    unit_id,
                    paper_id,
                    section_path,
                    object_label,
                    caption_text,
                    nearby_body_text,
                    page_span,
                    block_span,
                ) = row;
                if let Some(ref f) = key_filter {
                    if !f.contains(&paper_id) {
                        continue;
                    }
                }
                let mut text = if !object_label.trim().is_empty() && !caption_text.trim().is_empty()
                {
                    format!("{}: {}", object_label.trim(), caption_text.trim())
                } else if !caption_text.trim().is_empty() {
                    caption_text.trim().to_string()
                } else {
                    object_label.trim().to_string()
                };
                if !nearby_body_text.trim().is_empty() {
                    if !text.is_empty() {
                        text.push('\n');
                    }
                    text.push_str(nearby_body_text.trim());
                }
                if text.trim().is_empty() {
                    continue;
                }
                let page = extract_first_page(&page_span);
                let block_id = extract_first_block_id(&block_span);
                let meta = make_metadata(&paper_id, page);
                let obj = json!({
                    "doc_id": paper_id,
                    "unit_id": unit_id,
                    "kind": "object",
                    "section_path": section_path,
                    "page": page,
                    "block_id": block_id,
                    "text": text,
                    "metadata": meta,
                });
                units_by_paper
                    .entry(paper_id)
                    .or_default()
                    .push((unit_id, obj));
            }
        }

        let mut skipped_units = 0usize;
        let mut pending_papers: Vec<(String, Vec<Value>)> = Vec::new();
        let mut total_units = 0usize;
        for (paper_id, pairs) in units_by_paper {
            let needs_paper = effective_force
                || stale_paper_ids.contains(&paper_id)
                || pairs
                    .iter()
                    .any(|(uid, _)| !existing_unit_ids.contains(uid));
            if !needs_paper {
                skipped_units = skipped_units.saturating_add(pairs.len());
                continue;
            }
            total_units = total_units.saturating_add(pairs.len());
            let values: Vec<Value> = pairs.into_iter().map(|(_, v)| v).collect();
            pending_papers.push((paper_id, values));
        }

        // Fast-path: nothing pending — still prune any leftover :meta_abstract for OCR'd papers
        // and sync lineage/build_state so restarts stay no-op.
        if total_units == 0 {
            let ocr_papers = query_ocr_paper_ids_in_pf_db(&conn);
            let filtered_ocr: HashSet<String> = match key_filter {
                Some(ref f) => ocr_papers.into_iter().filter(|k| f.contains(k)).collect(),
                None => ocr_papers,
            };
            drop(conn);
            let pruned_meta = prune_superseded_meta_abstract_units(&embed_db, &filtered_ocr);
            let after_snap = read_embed_db_coverage_from_path(&embed_db);
            let lineage_updated =
                sync_paperforge_embed_state_after_run(vault, &after_snap).unwrap_or(0);
            on_progress(0, 0, "");
            return Ok(json!({
                "indexed_units": 0,
                "skipped_units": skipped_units,
                "pending_units": 0,
                "indexed_papers": 0,
                "stale_papers_reembedded": stale_papers_reembedded,
                "pruned_meta_abstract_units": pruned_meta,
                "lineage_updated": lineage_updated,
                "auto_upgraded_from_hash": auto_upgrade_from_hash,
                "db_path": embed_db_str,
                "provider": if !existing_provider.is_empty() { existing_provider.as_str() } else { "skipped" },
                "incremental": !effective_force,
                "force_rebuild": effective_force,
            }));
        }

        let mut batch: Vec<Value> = Vec::with_capacity(EMBED_BATCH_SIZE);
        let mut indexed_units = 0usize;
        let mut indexed_papers: HashSet<String> = HashSet::new();
        let mut provider = String::new();
        let mut last_paper_id = String::new();

        let flush = |batch_buf: &mut Vec<Value>,
                     indexed_units_ref: &mut usize,
                     provider_ref: &mut String,
                     item_id: &str,
                     cb: &mut dyn FnMut(usize, usize, &str)|
         -> Result<(), String> {
            if batch_buf.is_empty() {
                return Ok(());
            }
            let count = batch_buf.len();
            let mut req = Map::new();
            req.insert("db".to_string(), Value::String(embed_db_str.clone()));
            req.insert(
                "vault".to_string(),
                Value::String(vault.to_string_lossy().into_owned()),
            );
            req.insert("units".to_string(), Value::Array(std::mem::take(batch_buf)));
            if cloud_cfg.is_cloud_openai {
                req.insert("provider".to_string(), Value::String("openai".to_string()));
                if let Some(ref bu) = cloud_cfg.base_url {
                    req.insert("base_url".to_string(), Value::String(bu.clone()));
                }
                if let Some(ref m) = cloud_cfg.model {
                    req.insert("model".to_string(), Value::String(m.clone()));
                }
            } else {
                if let Some(ref md) = model_dir_opt {
                    req.insert(
                        "model_dir".to_string(),
                        Value::String(md.to_string_lossy().into_owned()),
                    );
                }
                if let Some(p) = resolved_provider {
                    req.insert("provider".to_string(), Value::String(p.to_string()));
                }
            }
            let resp = self.handle_index(&Value::Object(req));
            if resp.get("ok").and_then(Value::as_bool) != Some(true) {
                let msg = resp
                    .get("error")
                    .and_then(|e| e.get("message"))
                    .and_then(Value::as_str)
                    .unwrap_or("paperforge-embed index batch failed");
                return Err(msg.to_string());
            }
            if provider_ref.is_empty() {
                if let Some(p) = resp
                    .get("data")
                    .and_then(|d| {
                        d.get("data")
                            .and_then(|dd| dd.get("provider"))
                            .or_else(|| d.get("provider"))
                    })
                    .and_then(Value::as_str)
                {
                    *provider_ref = p.to_string();
                }
            }
            *indexed_units_ref = indexed_units_ref.saturating_add(count);
            cb(
                *indexed_units_ref,
                total_units.max(*indexed_units_ref),
                item_id,
            );
            Ok(())
        };

        // Flush ONLY at paper boundaries so no doc_id is ever split across two requests.
        for (paper_id, units) in pending_papers {
            indexed_papers.insert(paper_id.clone());
            last_paper_id = paper_id;
            batch.extend(units);
            if batch.len() >= EMBED_BATCH_SIZE {
                flush(
                    &mut batch,
                    &mut indexed_units,
                    &mut provider,
                    &last_paper_id,
                    &mut on_progress,
                )?;
            }
        }

        flush(
            &mut batch,
            &mut indexed_units,
            &mut provider,
            &last_paper_id,
            &mut on_progress,
        )?;
        if indexed_units == 0 {
            on_progress(0, 0, "");
        }
        let mut papers_to_prune = query_ocr_paper_ids_in_pf_db(&conn);
        papers_to_prune.extend(indexed_papers.iter().cloned());
        if let Some(ref f) = key_filter {
            papers_to_prune.retain(|k| f.contains(k));
        }
        drop(conn);
        let pruned_meta = prune_superseded_meta_abstract_units(&embed_db, &papers_to_prune);
        let after_snap = read_embed_db_coverage_from_path(&embed_db);
        let lineage_updated =
            sync_paperforge_embed_state_after_run(vault, &after_snap).unwrap_or(0);

        Ok(json!({
            "indexed_units": indexed_units,
            "skipped_units": skipped_units,
            "pending_units": total_units,
            "indexed_papers": indexed_papers.len(),
            "stale_papers_reembedded": stale_papers_reembedded,
            "pruned_meta_abstract_units": pruned_meta,
            "lineage_updated": lineage_updated,
            "auto_upgraded_from_hash": auto_upgrade_from_hash,
            "db_path": embed_db_str,
            "provider": if !provider.is_empty() {
                provider.as_str()
            } else if !existing_provider.is_empty() {
                existing_provider.as_str()
            } else {
                "unknown"
            },
            "incremental": !effective_force,
            "force_rebuild": effective_force,
        }))
    }

    /// Fail-soft Day-1 local ONNX `:meta_abstract` embedding hook for `sync`.
    ///
    /// Runs ONLY when:
    /// 1. `vector_db_provider_type == "onnx_local"` (respecting `VECTOR_DB_PROVIDER_TYPE` env override),
    /// 2. The local `potion-multilingual-128M` / model2vec model directory is installed on disk, AND
    /// 3. The standalone `paperforge-embed` binary is available.
    ///
    /// Embeds `Title + Authors + Journal + Abstract` as `<KEY>:meta_abstract`
    /// (`source_kind = "metadata_abstract"`) into `embed.db` for papers that do
    /// not yet have full OCR `body_units`/`object_units`. Skips cleanly on cloud
    /// providers or missing model/binary, and never fails `sync`.
    pub fn sync_embed_metadata_abstracts_local(
        &self,
        vault: &Path,
        cfg_doc: &Value,
        items: &[Value],
    ) -> Value {
        let provider_type = std::env::var("VECTOR_DB_PROVIDER_TYPE")
            .ok()
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .or_else(|| {
                cfg_doc
                    .get("vector_db_provider_type")
                    .and_then(Value::as_str)
                    .map(|s| s.trim().to_ascii_lowercase())
                    .filter(|s| !s.is_empty())
            })
            .unwrap_or_default();
        if provider_type != "onnx_local" {
            return json!({
                "skipped": true,
                "reason": "not_onnx_local",
                "embedded": 0,
                "reused": 0,
                "skipped_ocr": 0,
            });
        }

        if self.resolve_command().is_none() {
            return json!({
                "skipped": true,
                "reason": "embed_binary_missing",
                "embedded": 0,
                "reused": 0,
                "skipped_ocr": 0,
            });
        }

        let model_dir_opt = resolve_default_model_dir();
        let resolved_provider = resolve_default_embed_provider(model_dir_opt.as_deref());
        let (Some(model_dir), Some(embed_provider)) = (model_dir_opt, resolved_provider) else {
            return json!({
                "skipped": true,
                "reason": "model_not_ready",
                "embedded": 0,
                "reused": 0,
                "skipped_ocr": 0,
            });
        };

        if items.is_empty() {
            return json!({
                "skipped": true,
                "reason": "no_items",
                "embedded": 0,
                "reused": 0,
                "skipped_ocr": 0,
            });
        }

        let pf_db = crate::query_ops::resolve_engine_dir(vault)
            .join("indexes")
            .join("paperforge.db");
        let ocr_pf_papers: HashSet<String> = crate::query_ops::open_readonly_db(&pf_db)
            .map(|c| query_ocr_paper_ids_in_pf_db(&c))
            .unwrap_or_default();

        let embed_db = resolve_embed_db_path(vault);
        if let Some(parent) = embed_db.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let (ocr_embed_docs, existing_meta_units) = load_embed_db_meta_abstract_state(&embed_db);

        let mut pending: Vec<Value> = Vec::new();
        let mut reused = 0usize;
        let mut skipped_ocr = 0usize;

        for entry in items {
            let Some(key) = entry
                .get("zotero_key")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            if ocr_pf_papers.contains(key) || ocr_embed_docs.contains(key) {
                skipped_ocr = skipped_ocr.saturating_add(1);
                continue;
            }
            let text = format_metadata_abstract_text(entry);
            if text.is_empty() {
                continue;
            }
            let uid = metadata_abstract_unit_id(key);
            if let Some(stored_text_opt) = existing_meta_units.get(&uid) {
                let unchanged = match stored_text_opt {
                    Some(stored) => stored == &text,
                    None => true,
                };
                if unchanged {
                    reused = reused.saturating_add(1);
                    continue;
                }
            }
            let s = |k: &str| {
                entry
                    .get(k)
                    .and_then(|v| match v {
                        Value::String(st) => Some(st.trim().to_string()),
                        Value::Number(n) => Some(n.to_string()),
                        _ => None,
                    })
                    .unwrap_or_default()
            };
            pending.push(json!({
                "doc_id": key,
                "unit_id": uid,
                "kind": "body",
                "section_path": "Title & Abstract",
                "page": 1,
                "block_id": "",
                "text": text,
                "metadata": {
                    "title": s("title"),
                    "year": s("year"),
                    "first_author": s("first_author"),
                    "journal": s("journal"),
                    "domain": s("domain"),
                    "paper_id": key,
                    "page": 1,
                    "unit_id": metadata_abstract_unit_id(key),
                    "unit_kind": METADATA_ABSTRACT_SOURCE_KIND,
                    "source_kind": METADATA_ABSTRACT_SOURCE_KIND,
                },
            }));
        }

        if pending.is_empty() {
            return json!({
                "skipped": false,
                "embedded": 0,
                "reused": reused,
                "skipped_ocr": skipped_ocr,
            });
        }

        let embed_db_str = embed_db.to_string_lossy().into_owned();
        let model_dir_str = model_dir.to_string_lossy().into_owned();
        let mut embedded = 0usize;

        for chunk in pending.chunks(EMBED_BATCH_SIZE) {
            let mut req = Map::new();
            req.insert("db".to_string(), Value::String(embed_db_str.clone()));
            req.insert("units".to_string(), Value::Array(chunk.to_vec()));
            req.insert(
                "model_dir".to_string(),
                Value::String(model_dir_str.clone()),
            );
            req.insert(
                "provider".to_string(),
                Value::String(embed_provider.to_string()),
            );
            let resp = self.handle_index(&Value::Object(req));
            if resp.get("ok").and_then(Value::as_bool) != Some(true) {
                let reason = resp
                    .get("error")
                    .and_then(|e| e.get("message"))
                    .and_then(Value::as_str)
                    .unwrap_or("embed_failed");
                return json!({
                    "skipped": true,
                    "reason": reason,
                    "embedded": embedded,
                    "reused": reused,
                    "skipped_ocr": skipped_ocr,
                });
            }
            embedded = embedded.saturating_add(chunk.len());
        }

        let after_snap = read_embed_db_coverage_from_path(&embed_db);
        let _ = sync_paperforge_embed_state_after_run(vault, &after_snap);

        json!({
            "skipped": false,
            "embedded": embedded,
            "reused": reused,
            "skipped_ocr": skipped_ocr,
            "db_path": embed_db_str,
        })
    }
}

/// One-shot fail-soft Day-1 local ONNX `:meta_abstract` embed hook for CLI `sync`.
/// Shuts down its temporary warm bridge before returning so no child process is leaked.
pub fn sync_embed_metadata_abstracts_local_fail_soft(
    vault: &Path,
    cfg_doc: &Value,
    items: &[Value],
) -> Value {
    let bridge = EmbedBridge::new_managed();
    let res = bridge.sync_embed_metadata_abstracts_local(vault, cfg_doc, items);
    bridge.shutdown();
    res
}

static BG_META_EMBED_RUNNING: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// Non-blocking Day-1 local ONNX `:meta_abstract` embed trigger for interactive `sync`.
///
/// Evaluates cheap preconditions synchronously (`not_onnx_local`, missing binary/model)
/// and spawns a single-flight background thread to embed pending abstracts without
/// blocking `sync` completion or the daemon IPC loop.
pub fn spawn_background_metadata_embed_fail_soft(
    vault: &Path,
    cfg_doc: &Value,
    items: Vec<Value>,
) -> Value {
    let provider_type = std::env::var("VECTOR_DB_PROVIDER_TYPE")
        .ok()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            cfg_doc
                .get("vector_db_provider_type")
                .and_then(Value::as_str)
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_default();
    if provider_type != "onnx_local" {
        return json!({
            "skipped": true,
            "reason": "not_onnx_local",
            "embedded": 0,
            "reused": 0,
            "skipped_ocr": 0,
        });
    }
    if items.is_empty() {
        return json!({
            "skipped": true,
            "reason": "no_items",
            "embedded": 0,
            "reused": 0,
            "skipped_ocr": 0,
        });
    }
    let probe_bridge = EmbedBridge::new_managed();
    if probe_bridge.resolve_command().is_none() {
        return json!({
            "skipped": true,
            "reason": "embed_binary_missing",
            "embedded": 0,
            "reused": 0,
            "skipped_ocr": 0,
        });
    }
    let model_dir_opt = resolve_default_model_dir();
    if model_dir_opt.is_none() || resolve_default_embed_provider(model_dir_opt.as_deref()).is_none()
    {
        return json!({
            "skipped": true,
            "reason": "local_model_missing",
            "embedded": 0,
            "reused": 0,
            "skipped_ocr": 0,
        });
    }

    if BG_META_EMBED_RUNNING
        .compare_exchange(
            false,
            true,
            std::sync::atomic::Ordering::SeqCst,
            std::sync::atomic::Ordering::SeqCst,
        )
        .is_err()
    {
        return json!({
            "skipped": false,
            "deferred": true,
            "reason": "background_already_running",
            "embedded": 0,
            "reused": 0,
            "skipped_ocr": 0,
        });
    }

    let vault_owned = vault.to_path_buf();
    let cfg_owned = cfg_doc.clone();
    std::thread::spawn(move || {
        struct ResetGuard;
        impl Drop for ResetGuard {
            fn drop(&mut self) {
                BG_META_EMBED_RUNNING.store(false, std::sync::atomic::Ordering::SeqCst);
            }
        }
        let _guard = ResetGuard;
        let _ = sync_embed_metadata_abstracts_local_fail_soft(&vault_owned, &cfg_owned, &items);
    });

    json!({
        "skipped": false,
        "deferred": true,
        "reason": "background_async",
        "embedded": 0,
        "reused": 0,
        "skipped_ocr": 0,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "pf-embed-bridge-{label}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn write_fake_exec(path: &Path) {
        fs::write(path, b"").expect("create fake binary");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = fs::metadata(path).unwrap().permissions();
            perms.set_mode(0o755);
            fs::set_permissions(path, perms).unwrap();
        }
    }

    fn find_python() -> Option<String> {
        for cand in ["python", "python3"] {
            if let Ok(out) = Command::new(cand).arg("--version").output() {
                if out.status.success() {
                    return Some(cand.to_string());
                }
            }
        }
        None
    }

    #[test]
    fn resolve_embed_binary_priority_env_sibling_absent() {
        let dir = make_temp_dir("resolve");
        let daemon_dir = dir.join("bin");
        fs::create_dir_all(&daemon_dir).unwrap();
        let fake_daemon = daemon_dir.join(if cfg!(windows) {
            "paperforge-daemon.exe"
        } else {
            "paperforge-daemon"
        });
        write_fake_exec(&fake_daemon);

        // Absent returns None.
        assert_eq!(resolve_embed_binary_with(None, Some(&fake_daemon)), None);
        assert_eq!(
            resolve_embed_binary_with(Some("/nonexistent/paperforge-embed"), Some(&fake_daemon)),
            None
        );

        // Sibling discovered when env unset.
        let sibling = daemon_dir.join(if cfg!(windows) {
            "paperforge-embed.exe"
        } else {
            "paperforge-embed"
        });
        write_fake_exec(&sibling);
        assert_eq!(
            resolve_embed_binary_with(None, Some(&fake_daemon)),
            Some(sibling.clone())
        );

        // PAPERFORGE_EMBED_BIN overrides sibling.
        let env_bin = dir.join(if cfg!(windows) {
            "override-embed.exe"
        } else {
            "override-embed"
        });
        write_fake_exec(&env_bin);
        assert_eq!(
            resolve_embed_binary_with(Some(&env_bin.to_string_lossy()), Some(&fake_daemon)),
            Some(env_bin)
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn status_reports_unavailable_without_error_when_binary_absent() {
        let bridge = EmbedBridge::with_command(
            PathBuf::from("/nonexistent/paperforge-embed-missing"),
            Vec::new(),
        );
        // Spawn fails cleanly with structured error (not panic).
        let search = bridge.handle_search(&json!({ "db": "x.db", "query": "test" }));
        assert_eq!(search["ok"], false);
        assert_eq!(search["error"]["code"], "EMBED_SPAWN_FAILED");

        // Managed status when explicitly pointing to missing binary via nonexistent path helper:
        let res = resolve_embed_binary_with(None, Some(Path::new("/nonexistent/bin/daemon")));
        assert!(res.is_none());
    }

    #[test]
    fn warm_stdio_roundtrip_reuses_pid_and_respawns_after_crash() {
        let _env_guard = crate::platform::env_test_lock();
        let Some(py) = find_python() else {
            eprintln!("skipping warm stdio mock test: python not found");
            return;
        };
        let dir = make_temp_dir("stdio");
        let script = dir.join("mock_embed.py");
        let body = r#"import json, os, sys
if sys.argv[1:3] != ["serve", "--stdio"]:
    sys.exit(2)
pid = os.getpid()
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    op = req.get("op")
    rid = req.get("id")
    if op == "shutdown":
        print(json.dumps({"id": rid, "status": "succeeded", "data": {"shutdown": True}}), flush=True)
        break
    if req.get("query") == "__crash__":
        sys.exit(1)
    if op == "search":
        print(json.dumps({
            "id": rid,
            "status": "succeeded",
            "data": {"pid": pid, "query": req.get("query"), "limit": req.get("limit"), "rewrite": req.get("rewrite"), "hits": []},
            "metrics": {"duration_us": 420}
        }), flush=True)
    elif op == "index":
        print(json.dumps({
            "id": rid,
            "status": "succeeded",
            "data": {"pid": pid, "db": req.get("db"), "input": req.get("input"), "units": req.get("units")},
            "metrics": {"docs_total": 1}
        }), flush=True)
    elif op == "relations":
        print(json.dumps({
            "id": rid,
            "status": "succeeded",
            "data": {"pid": pid, "doc_id": req.get("doc_id"), "limit": req.get("limit"), "relations": []},
            "metrics": {"relation_count": 0}
        }), flush=True)
    else:
        print(json.dumps({"id": rid, "status": "failed", "error": {"code": "unknown_op", "message": op}}), flush=True)
"#;
        fs::write(&script, body).unwrap();

        let bridge = EmbedBridge::with_command(
            PathBuf::from(py),
            vec![script.to_string_lossy().into_owned()],
        );

        let st0 = bridge.handle_status(&json!({ "model_dir": "/models" }));
        assert_eq!(st0["ok"], true);
        assert_eq!(st0["data"]["available"], false);
        assert_eq!(st0["data"]["binary_available"], true);
        assert_eq!(st0["data"]["model_ready"], false);
        assert_eq!(st0["data"]["running"], false);
        assert_eq!(st0["data"]["model_dir"], "/models");

        let real_model_dir = dir.join("model_weights");
        fs::create_dir_all(&real_model_dir).unwrap();
        fs::write(real_model_dir.join("embeddings.fp16.npy"), b"stub").unwrap();
        let st_ready =
            bridge.handle_status(&json!({ "model_dir": real_model_dir.to_string_lossy() }));
        assert_eq!(st_ready["ok"], true);
        assert_eq!(st_ready["data"]["available"], true);
        assert_eq!(st_ready["data"]["binary_available"], true);
        assert_eq!(st_ready["data"]["model_ready"], true);

        // Search #1 spawns warm process.
        let s1 = bridge.handle_search(&json!({
            "db": "idx.db",
            "query": "auc",
            "top_k": 5,
            "mode": "hybrid",
            "model_dir": "/models",
            "rewrite": true
        }));
        assert_eq!(s1["ok"], true, "s1={s1}");
        let pid1 = s1["data"]["data"]["pid"].as_i64().unwrap();
        assert_eq!(s1["data"]["data"]["limit"], 5);
        assert_eq!(s1["data"]["data"]["rewrite"], true);

        // Search #2 reuses exact same warm PID.
        let s2 = bridge.handle_search(&json!({
            "db": "idx.db",
            "query": "sensitivity",
            "top_k": 8
        }));
        assert_eq!(s2["ok"], true);
        assert_eq!(s2["data"]["data"]["pid"].as_i64().unwrap(), pid1);

        // Index & relations reuse same warm PID.
        let idx = bridge.handle_index(&json!({
            "db": "idx.db",
            "units_file": "units.jsonl",
            "model_dir": "/models"
        }));
        assert_eq!(idx["ok"], true);
        assert_eq!(idx["data"]["data"]["pid"].as_i64().unwrap(), pid1);
        assert_eq!(idx["data"]["data"]["input"], "units.jsonl");

        let rel = bridge.handle_relations(&json!({
            "db": "idx.db",
            "doc_id": "DOC1",
            "top_k": 3
        }));
        assert_eq!(rel["ok"], true);
        assert_eq!(rel["data"]["data"]["pid"].as_i64().unwrap(), pid1);
        assert_eq!(rel["data"]["data"]["limit"], 3);

        // Simulated crash (__crash__) triggers clean respawn with a new PID.
        let crashed = bridge.handle_search(&json!({
            "db": "idx.db",
            "query": "__crash__"
        }));
        assert_eq!(crashed["ok"], false);
        assert_eq!(crashed["error"]["code"], "EMBED_IPC_FAILED");

        let s3 = bridge.handle_search(&json!({
            "db": "idx.db",
            "query": "recovered"
        }));
        assert_eq!(s3["ok"], true, "s3={s3}");
        let pid2 = s3["data"]["data"]["pid"].as_i64().unwrap();
        assert_ne!(pid2, pid1, "expected fresh PID after respawn");

        bridge.shutdown();
        let st1 = bridge.handle_status(&json!({}));
        assert_eq!(st1["data"]["running"], false);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolve_embed_db_path_never_points_at_paperforge_db() {
        let dir = make_temp_dir("dbpath");
        let p = resolve_embed_db_path(&dir);
        assert_eq!(p.file_name().and_then(|s| s.to_str()), Some("embed.db"));
        assert_ne!(
            p.file_name().and_then(|s| s.to_str()),
            Some("paperforge.db")
        );
        assert_eq!(
            p.parent()
                .and_then(|d| d.file_name())
                .and_then(|s| s.to_str()),
            Some("indexes")
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolve_default_model_dir_prefers_env_then_potion_then_root() {
        let dir = make_temp_dir("modeldir");
        let env_dir = dir.join("env-model");
        let fast_dir = dir.join("fast-model");
        let root = dir.join("models");
        let potion = root.join("potion-multilingual-128M");
        let other = root.join("other-model");
        fs::create_dir_all(&env_dir).unwrap();
        fs::create_dir_all(&fast_dir).unwrap();
        fs::create_dir_all(&other).unwrap();

        // Root with a subdir falls back to root when potion absent.
        assert_eq!(
            resolve_default_model_dir_with(None, None, Some(&root)),
            Some(root.clone())
        );
        // Potion subdir preferred when present.
        fs::create_dir_all(&potion).unwrap();
        assert_eq!(
            resolve_default_model_dir_with(None, None, Some(&root)),
            Some(potion.clone())
        );
        // PAPERFORGE_FAST_EMBED_DIR overrides root.
        assert_eq!(
            resolve_default_model_dir_with(None, Some(&fast_dir.to_string_lossy()), Some(&root)),
            Some(fast_dir.clone())
        );
        // PAPERFORGE_EMBED_MODEL_DIR has highest priority.
        assert_eq!(
            resolve_default_model_dir_with(
                Some(&env_dir.to_string_lossy()),
                Some(&fast_dir.to_string_lossy()),
                Some(&root),
            ),
            Some(env_dir)
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sync_vault_units_streams_bounded_batches_to_embed_db() {
        let _env_guard = crate::platform::env_test_lock();
        let Some(py) = find_python() else {
            eprintln!("skipping sync_vault_units test: python not found");
            return;
        };
        let dir = make_temp_dir("syncunits");
        let indexes = dir.join(".paperforge").join("indexes");
        fs::create_dir_all(&indexes).unwrap();
        let pf_db = indexes.join("paperforge.db");
        let conn = rusqlite::Connection::open(&pf_db).unwrap();
        conn.execute_batch(
            "CREATE TABLE papers (
                zotero_key TEXT PRIMARY KEY,
                title TEXT,
                year TEXT,
                first_author TEXT,
                journal TEXT,
                domain TEXT
            );
            CREATE TABLE body_units (
                unit_id TEXT PRIMARY KEY,
                paper_id TEXT,
                section_path TEXT,
                unit_text TEXT,
                page_span_json TEXT,
                block_span_json TEXT,
                indexable INTEGER
            );
            CREATE TABLE object_units (
                unit_id TEXT PRIMARY KEY,
                paper_id TEXT,
                section_path TEXT,
                object_label TEXT,
                caption_text TEXT,
                nearby_body_text TEXT,
                page_span_json TEXT,
                block_span_json TEXT,
                indexable INTEGER
            );
            INSERT INTO papers VALUES ('P1','Sample Title','2025','Lin','Radiology','MedicalAI');
            INSERT INTO body_units VALUES ('P1:b0','P1','Methods','Text body alpha','[2,3]','[\"blk_7\",\"blk_8\"]',1);
            INSERT INTO body_units VALUES ('P1:b1','P1','Methods','Skip me','[4]','[\"blk_9\"]',0);
            INSERT INTO object_units VALUES ('P1:o0','P1','Results','Figure 1','ROC curve','','[5]','[\"obj_1\"]',1);",
        )
        .unwrap();
        drop(conn);

        let script = dir.join("mock_embed_sync.py");
        let body = r#"import json, sys
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    op = req.get("op")
    rid = req.get("id")
    if op == "shutdown":
        print(json.dumps({"id": rid, "status": "succeeded", "data": {"shutdown": True}}), flush=True)
        break
    if op == "index":
        assert not str(req.get("db", "")).endswith("paperforge.db"), f"bad db: {req.get('db')}"
        units_list = req.get("units") or []
        print(json.dumps({
            "id": rid,
            "status": "succeeded",
            "data": {"db": req.get("db"), "count": len(units_list), "provider": "mock-hash", "first": units_list[0] if units_list else None}
        }), flush=True)
    elif op == "search":
        print(json.dumps({
            "id": rid,
            "status": "succeeded",
            "data": {"db": req.get("db"), "hits": []}
        }), flush=True)
    else:
        print(json.dumps({"id": rid, "status": "failed", "error": {"code": "bad_op", "message": str(op)}}), flush=True)
"#;
        fs::write(&script, body).unwrap();
        let bridge = EmbedBridge::with_command(
            PathBuf::from(py),
            vec![script.to_string_lossy().into_owned()],
        );

        let mut progress_calls = Vec::new();
        let res = bridge
            .sync_vault_units_to_embed_db(&dir, None, |cur, tot, pid| {
                progress_calls.push((cur, tot, pid.to_string()));
            })
            .expect("sync_vault_units_to_embed_db should succeed");
        assert_eq!(res["indexed_units"], 2);
        assert_eq!(res["indexed_papers"], 1);
        assert_eq!(res["provider"], "mock-hash");
        assert!(res["db_path"].as_str().unwrap().ends_with("embed.db"));
        assert!(!res["db_path"].as_str().unwrap().ends_with("paperforge.db"));
        assert_eq!(progress_calls, vec![(2, 2, "P1".to_string())]);

        // handle_search auto-injects embed.db when vault is supplied without db.
        let s = bridge.handle_search(&json!({ "vault": dir.to_string_lossy(), "query": "roc" }));
        assert_eq!(s["ok"], true, "s={s}");
        assert!(s["data"]["data"]["db"]
            .as_str()
            .unwrap()
            .ends_with("embed.db"));

        bridge.shutdown();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_embed_db_coverage_reads_counts_and_index_meta_ignoring_invalid_rows() {
        let dir = make_temp_dir("coverage");
        let embed_db = dir.join("embed.db");
        let conn = rusqlite::Connection::open(&embed_db).unwrap();
        conn.execute_batch(
            "CREATE TABLE index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
             CREATE TABLE units (
                 unit_id TEXT PRIMARY KEY,
                 doc_id TEXT NOT NULL,
                 kind TEXT NOT NULL,
                 vector BLOB,
                 dim INTEGER NOT NULL DEFAULT 0
             );
             INSERT INTO index_meta VALUES ('provider', 'hash');
             INSERT INTO index_meta VALUES ('model', 'pf-hash-256');
             INSERT INTO index_meta VALUES ('embed_identity', 'hash:pf-hash-256');
             INSERT INTO index_meta VALUES ('dimension', '256');
             INSERT INTO units VALUES ('P1:b0', 'P1', 'body', X'01020304', 256);
             INSERT INTO units VALUES ('P1:b1', 'P1', 'body', X'01020304', 256);
             INSERT INTO units VALUES ('P1:o0', 'P1', 'object', X'01020304', 256);
             INSERT INTO units VALUES ('P2:b0', 'P2', 'body', X'01020304', 256);
             INSERT INTO units VALUES ('P2:bad1', 'P2', 'body', NULL, 256);
             INSERT INTO units VALUES ('P2:bad2', 'P2', 'body', X'01020304', 0);",
        )
        .unwrap();
        drop(conn);

        let snap = read_embed_db_coverage_from_path(&embed_db);
        assert!(snap.present);
        assert!(snap.has_vectors());
        assert_eq!(snap.total_units, 4);
        assert_eq!(snap.body_units, 3);
        assert_eq!(snap.object_units, 1);
        assert_eq!(snap.paper_count(), 2);
        assert_eq!(snap.paper_unit_count("P1"), 3);
        assert_eq!(snap.paper_unit_count("P2"), 1);
        assert_eq!(snap.provider, "hash");
        assert_eq!(snap.model, "pf-hash-256");
        assert_eq!(snap.embed_identity, "hash:pf-hash-256");
        assert_eq!(snap.dimension, 256);
        assert_eq!(read_embed_db_unit_counts_for_paper(&embed_db, "P1"), (2, 1));
        assert_eq!(read_embed_db_unit_counts_for_paper(&embed_db, "P2"), (1, 0));

        // Second call hits cache and returns the same Arc instance.
        let arc1 = read_embed_db_coverage_arc_from_path(&embed_db);
        let arc2 = read_embed_db_coverage_arc_from_path(&embed_db);
        assert!(Arc::ptr_eq(&arc1, &arc2));

        // Write a new valid unit -> SQLite change counter / mtime invalidates cache immediately.
        let conn = rusqlite::Connection::open(&embed_db).unwrap();
        conn.execute(
            "INSERT INTO units VALUES ('P3:b1', 'P3', 'body', X'01020304', 256)",
            [],
        )
        .unwrap();
        drop(conn);
        let arc3 = read_embed_db_coverage_arc_from_path(&embed_db);
        assert!(!Arc::ptr_eq(&arc1, &arc3));
        assert_eq!(arc3.total_units, 5);
        assert_eq!(arc3.paper_count(), 3);

        // Removing embed.db clears the cache entry immediately.
        let _ = fs::remove_file(&embed_db);
        let arc4 = read_embed_db_coverage_arc_from_path(&embed_db);
        assert!(!arc4.has_vectors());
        assert_eq!(arc4.total_units, 0);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sync_vault_units_incremental_skips_existing_and_force_rebuilds_all() {
        let _env_guard = crate::platform::env_test_lock();
        let Some(py) = find_python() else {
            eprintln!("skipping incremental sync test: python not found");
            return;
        };
        let dir = make_temp_dir("incsync");
        let indexes = dir.join(".paperforge").join("indexes");
        fs::create_dir_all(&indexes).unwrap();
        let pf_db = indexes.join("paperforge.db");
        let conn = rusqlite::Connection::open(&pf_db).unwrap();
        conn.execute_batch(
            "CREATE TABLE papers (
                zotero_key TEXT PRIMARY KEY,
                title TEXT,
                year TEXT,
                first_author TEXT,
                journal TEXT,
                domain TEXT
            );
            CREATE TABLE body_units (
                unit_id TEXT PRIMARY KEY,
                paper_id TEXT,
                section_path TEXT,
                unit_text TEXT,
                page_span_json TEXT,
                block_span_json TEXT,
                indexable INTEGER
            );
            CREATE TABLE object_units (
                unit_id TEXT PRIMARY KEY,
                paper_id TEXT,
                section_path TEXT,
                object_label TEXT,
                caption_text TEXT,
                nearby_body_text TEXT,
                page_span_json TEXT,
                block_span_json TEXT,
                indexable INTEGER
            );
            INSERT INTO papers VALUES ('P1','Sample','2025','Lin','Radiology','AI');
            INSERT INTO body_units VALUES ('P1:b0','P1','Methods','Already embedded','[1]','[\"b0\"]',1);
            INSERT INTO body_units VALUES ('P1:b1','P1','Methods','Skip non-indexable','[2]','[\"b1\"]',0);
            INSERT INTO object_units VALUES ('P1:o0','P1','Results','Figure 1','New figure','','[3]','[\"o0\"]',1);",
        )
        .unwrap();
        drop(conn);

        // Pre-populate embed.db with P1:b0 only.
        let embed_db = indexes.join("embed.db");
        let econn = rusqlite::Connection::open(&embed_db).unwrap();
        econn
            .execute_batch(
                "CREATE TABLE index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 CREATE TABLE units (
                     unit_id TEXT PRIMARY KEY,
                     doc_id TEXT NOT NULL,
                     kind TEXT NOT NULL,
                     vector BLOB,
                     dim INTEGER NOT NULL DEFAULT 0
                 );
                 INSERT INTO index_meta VALUES ('provider', 'potion');
                 INSERT INTO units VALUES ('P1:b0', 'P1', 'body', X'01020304', 256);",
            )
            .unwrap();
        drop(econn);

        let log_path = dir.join("sent_units.jsonl");
        let script = dir.join("mock_inc_embed.py");
        let body = format!(
            r#"import json, sys
log_file = r"{}"
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    op = req.get("op")
    rid = req.get("id")
    if op == "shutdown":
        print(json.dumps({{"id": rid, "status": "succeeded", "data": {{"shutdown": True}}}}), flush=True)
        break
    if op == "index":
        units_list = req.get("units") or []
        with open(log_file, "a", encoding="utf-8") as f:
            for u in units_list:
                f.write(u.get("unit_id", "") + "\n")
        print(json.dumps({{
            "id": rid,
            "status": "succeeded",
            "data": {{"count": len(units_list), "provider": "potion"}}
        }}), flush=True)
"#,
            log_path.to_string_lossy()
        );
        fs::write(&script, body).unwrap();
        let bridge = EmbedBridge::with_command(
            PathBuf::from(py),
            vec![script.to_string_lossy().into_owned()],
        );

        // 1. Incremental sync MUST send the full document (both P1:b0 and P1:o0) because
        // paperforge-embed uses full-doc replacement semantics per doc_id!
        let r1 = bridge
            .sync_vault_units_to_embed_db(&dir, None, |_, _, _| {})
            .expect("incremental sync should succeed");
        assert_eq!(r1["indexed_units"], 2);
        assert_eq!(r1["skipped_units"], 0);
        assert_eq!(r1["pending_units"], 2);
        assert_eq!(r1["incremental"], true);
        assert_eq!(r1["force_rebuild"], false);
        let sent1: Vec<String> = fs::read_to_string(&log_path)
            .unwrap()
            .lines()
            .map(String::from)
            .collect();
        assert_eq!(sent1, vec!["P1:b0".to_string(), "P1:o0".to_string()]);

        // 2. After P1:o0 is persisted, incremental sync returns immediately with 0 pending & 0 batches.
        let econn = rusqlite::Connection::open(&embed_db).unwrap();
        econn
            .execute(
                "INSERT INTO units VALUES ('P1:o0', 'P1', 'object', X'01020304', 256)",
                [],
            )
            .unwrap();
        drop(econn);
        let _ = fs::remove_file(&log_path);

        let r2 = bridge
            .sync_vault_units_to_embed_db(&dir, None, |_, _, _| {})
            .expect("no-op incremental sync should succeed");
        assert_eq!(r2["indexed_units"], 0);
        assert_eq!(r2["skipped_units"], 2);
        assert_eq!(r2["pending_units"], 0);
        assert_eq!(r2["provider"], "potion");
        assert!(
            !log_path.exists(),
            "should not invoke embed batch when 0 pending"
        );

        // 3. Explicit force_rebuild=true sends ALL indexable units again.
        let r3 = bridge
            .sync_vault_units_to_embed_db_with_options(&dir, None, true, |_, _, _| {})
            .expect("force rebuild should succeed");
        assert_eq!(r3["indexed_units"], 2);
        assert_eq!(r3["skipped_units"], 0);
        assert_eq!(r3["force_rebuild"], true);
        let sent3: Vec<String> = fs::read_to_string(&log_path)
            .unwrap()
            .lines()
            .map(String::from)
            .collect();
        assert_eq!(sent3, vec!["P1:b0".to_string(), "P1:o0".to_string()]);

        bridge.shutdown();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sync_vault_units_keeps_body_and_object_units_atomic_per_doc() {
        let _env_guard = crate::platform::env_test_lock();
        let Some(py) = find_python() else {
            eprintln!("skipping atomic doc sync test: python not found");
            return;
        };
        let dir = make_temp_dir("atomicdoc");
        let indexes = dir.join(".paperforge").join("indexes");
        fs::create_dir_all(&indexes).unwrap();
        let pf_db = indexes.join("paperforge.db");
        let conn = rusqlite::Connection::open(&pf_db).unwrap();
        conn.execute_batch(
            "CREATE TABLE papers (
                zotero_key TEXT PRIMARY KEY,
                title TEXT,
                year TEXT,
                first_author TEXT,
                journal TEXT,
                domain TEXT
            );
            CREATE TABLE body_units (
                unit_id TEXT PRIMARY KEY,
                paper_id TEXT,
                section_path TEXT,
                unit_text TEXT,
                page_span_json TEXT,
                block_span_json TEXT,
                indexable INTEGER
            );
            CREATE TABLE object_units (
                unit_id TEXT PRIMARY KEY,
                paper_id TEXT,
                section_path TEXT,
                object_label TEXT,
                caption_text TEXT,
                nearby_body_text TEXT,
                page_span_json TEXT,
                block_span_json TEXT,
                indexable INTEGER
            );
            INSERT INTO papers VALUES ('P1','Alpha','2025','Lin','Radiology','AI');
            INSERT INTO papers VALUES ('P2','Beta','2025','Chen','Nature','Bio');
            INSERT INTO body_units VALUES ('P1:b0','P1','Intro','Body P1','[1]','[\"b0\"]',1);
            INSERT INTO object_units VALUES ('P1:o0','P1','Results','Fig 1','Obj P1','','[2]','[\"o0\"]',1);",
        )
        .unwrap();
        // Give P2 > EMBED_BATCH_SIZE body units + 1 object unit to force a batch boundary test.
        for i in 0..270 {
            conn.execute(
                "INSERT INTO body_units VALUES (?1,'P2','Body',?2,'[1]','[\"b\"]',1)",
                rusqlite::params![format!("P2:b{i}"), format!("chunk {i}")],
            )
            .unwrap();
        }
        conn.execute(
            "INSERT INTO object_units VALUES ('P2:o0','P2','Results','Fig 1','Obj P2','','[5]','[\"o0\"]',1)",
            [],
        )
        .unwrap();
        drop(conn);

        // Pre-populate embed.db with ONLY P1:o0 (simulating the broken object-only state).
        let embed_db = indexes.join("embed.db");
        let econn = rusqlite::Connection::open(&embed_db).unwrap();
        econn
            .execute_batch(
                "CREATE TABLE index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 CREATE TABLE units (
                     unit_id TEXT PRIMARY KEY,
                     doc_id TEXT NOT NULL,
                     kind TEXT NOT NULL,
                     vector BLOB,
                     dim INTEGER NOT NULL DEFAULT 0
                 );
                 INSERT INTO index_meta VALUES ('provider', 'model2vec');
                 INSERT INTO units VALUES ('P1:o0', 'P1', 'object', X'01020304', 256);",
            )
            .unwrap();
        drop(econn);

        // Mock embed server with TRUE full-doc replacement semantics:
        // for each doc_id present in an index batch, DELETE every prior unit_id not in that batch!
        let script = dir.join("mock_replace_embed.py");
        let body = r#"import json, sqlite3, sys
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    op = req.get("op")
    rid = req.get("id")
    if op == "shutdown":
        print(json.dumps({"id": rid, "status": "succeeded", "data": {"shutdown": True}}), flush=True)
        break
    if op == "index":
        units_list = req.get("units") or []
        by_doc = {}
        for u in units_list:
            by_doc.setdefault(u["doc_id"], []).append(u)
        c = sqlite3.connect(req["db"])
        for doc_id, dus in by_doc.items():
            keep = {u["unit_id"] for u in dus}
            existing = [r[0] for r in c.execute("SELECT unit_id FROM units WHERE doc_id = ?", (doc_id,)).fetchall()]
            for uid in existing:
                if uid not in keep:
                    c.execute("DELETE FROM units WHERE unit_id = ?", (uid,))
            for u in dus:
                c.execute(
                    "INSERT OR REPLACE INTO units(unit_id, doc_id, kind, vector, dim) VALUES(?, ?, ?, X'01020304', 256)",
                    (u["unit_id"], u["doc_id"], u.get("kind", "body")),
                )
        c.commit()
        c.close()
        print(json.dumps({
            "id": rid,
            "status": "succeeded",
            "data": {"count": len(units_list), "provider": "model2vec"}
        }), flush=True)
"#;
        fs::write(&script, body).unwrap();
        let bridge = EmbedBridge::with_command(
            PathBuf::from(py),
            vec![script.to_string_lossy().into_owned()],
        );

        let res = bridge
            .sync_vault_units_to_embed_db(&dir, None, |_, _, _| {})
            .expect("atomic sync should succeed");
        assert_eq!(res["indexed_papers"], 2);
        bridge.shutdown();

        // Verify BOTH body and object units survived for P1 AND P2!
        let snap = read_embed_db_coverage_from_path(&embed_db);
        assert_eq!(snap.ocr_body_counts_by_doc.get("P1").copied(), Some(1));
        assert_eq!(snap.object_counts_by_doc.get("P1").copied(), Some(1));
        assert_eq!(snap.ocr_body_counts_by_doc.get("P2").copied(), Some(270));
        assert_eq!(snap.object_counts_by_doc.get("P2").copied(), Some(1));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolve_default_embed_provider_and_auto_upgrade_from_hash() {
        let _env_guard = crate::platform::env_test_lock();
        let Some(py) = find_python() else {
            eprintln!("skipping auto-upgrade test: python not found");
            return;
        };
        let dir = make_temp_dir("autoupgrade");
        let mdir = dir.join("potion-multilingual-128M");
        fs::create_dir_all(&mdir).unwrap();
        assert_eq!(resolve_default_embed_provider(Some(&mdir)), None);
        fs::write(mdir.join("embeddings.fp16.npy"), b"ok").unwrap();
        assert_eq!(
            resolve_default_embed_provider(Some(&mdir)),
            Some("model2vec")
        );

        let indexes = dir.join(".paperforge").join("indexes");
        fs::create_dir_all(&indexes).unwrap();
        let pf_db = indexes.join("paperforge.db");
        let conn = rusqlite::Connection::open(&pf_db).unwrap();
        conn.execute_batch(
            "CREATE TABLE papers (zotero_key TEXT PRIMARY KEY, title TEXT, year TEXT, first_author TEXT, journal TEXT, domain TEXT);
             CREATE TABLE body_units (unit_id TEXT PRIMARY KEY, paper_id TEXT, section_path TEXT, unit_text TEXT, page_span_json TEXT, block_span_json TEXT, indexable INTEGER);
             INSERT INTO papers VALUES ('P1','T','2025','A','J','D');
             INSERT INTO body_units VALUES ('P1:b0','P1','Intro','Hello world','[1]','[\"b0\"]',1);",
        )
        .unwrap();
        drop(conn);

        // Pre-populate embed.db with stale hash provider.
        let embed_db = indexes.join("embed.db");
        let econn = rusqlite::Connection::open(&embed_db).unwrap();
        econn
            .execute_batch(
                "CREATE TABLE index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 CREATE TABLE units (unit_id TEXT PRIMARY KEY, doc_id TEXT NOT NULL, kind TEXT NOT NULL, vector BLOB, dim INTEGER NOT NULL DEFAULT 0);
                 INSERT INTO index_meta VALUES ('provider', 'hash');
                 INSERT INTO index_meta VALUES ('model', 'pf-hash-256');
                 INSERT INTO units VALUES ('P1:b0', 'P1', 'body', X'01020304', 256);",
            )
            .unwrap();
        drop(econn);

        let old_md = std::env::var_os("PAPERFORGE_EMBED_MODEL_DIR");
        std::env::set_var("PAPERFORGE_EMBED_MODEL_DIR", &mdir);

        let seen_provider = dir.join("provider.txt");
        let script = dir.join("mock_upgrade.py");
        let body = format!(
            r#"import json, sqlite3, sys
out_file = r"{}"
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    op = req.get("op")
    rid = req.get("id")
    if op == "shutdown":
        print(json.dumps({{"id": rid, "status": "succeeded", "data": {{"shutdown": True}}}}), flush=True)
        break
    if op == "index":
        prov = req.get("provider", "")
        with open(out_file, "w", encoding="utf-8") as f:
            f.write(str(prov))
        db = req.get("db")
        c = sqlite3.connect(db)
        c.execute("INSERT OR REPLACE INTO index_meta VALUES ('provider', ?)", (prov,))
        c.execute("INSERT OR REPLACE INTO index_meta VALUES ('model', 'potion-multilingual-128M')")
        c.execute("INSERT OR REPLACE INTO index_meta VALUES ('embed_identity', 'model2vec:potion-multilingual-128M')")
        c.commit()
        c.close()
        print(json.dumps({{"id": rid, "status": "succeeded", "data": {{"count": len(req.get("units") or []), "provider": prov}}}}), flush=True)
"#,
            seen_provider.to_string_lossy()
        );
        fs::write(&script, body).unwrap();
        let bridge = EmbedBridge::with_command(
            PathBuf::from(py),
            vec![script.to_string_lossy().into_owned()],
        );

        // First run auto-upgrades from hash -> model2vec and injects provider="model2vec".
        let r1 = bridge
            .sync_vault_units_to_embed_db(&dir, None, |_, _, _| {})
            .expect("auto-upgrade should succeed");
        assert_eq!(r1["auto_upgraded_from_hash"], true, "r1={r1}");
        assert_eq!(r1["indexed_units"], 1, "r1={r1}");
        assert_eq!(r1["provider"], "model2vec", "r1={r1}");
        assert_eq!(fs::read_to_string(&seen_provider).unwrap(), "model2vec");

        // Second run sees provider="model2vec" and skips everything (strict no-op).
        let _ = fs::remove_file(&seen_provider);
        let r2 = bridge
            .sync_vault_units_to_embed_db(&dir, None, |_, _, _| {})
            .expect("second run should be strict no-op");
        assert_eq!(r2["auto_upgraded_from_hash"], false, "r2={r2}");
        assert_eq!(r2["indexed_units"], 0, "r2={r2}");
        assert_eq!(r2["skipped_units"], 1, "r2={r2}");
        assert!(
            !seen_provider.exists(),
            "must not re-invoke embed after upgrade"
        );

        bridge.shutdown();
        if let Some(v) = old_md {
            std::env::set_var("PAPERFORGE_EMBED_MODEL_DIR", v);
        } else {
            std::env::remove_var("PAPERFORGE_EMBED_MODEL_DIR");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn format_metadata_abstract_text_builds_canonical_fields() {
        let txt = format_metadata_abstract_text(&json!({
            "title": "Electrical Stimulation for Cartilage Repair",
            "authors": ["Wei Lin", "Jane Doe"],
            "journal": "Bioactive Materials",
            "year": "2025",
            "abstract": "Pulsed electrical stimulation enhances chondrogenesis."
        }));
        assert_eq!(
            txt,
            "Title: Electrical Stimulation for Cartilage Repair\n\
             Authors: Wei Lin, Jane Doe\n\
             Journal: Bioactive Materials (2025)\n\
             Abstract: Pulsed electrical stimulation enhances chondrogenesis."
        );
        assert_eq!(
            metadata_abstract_unit_id("KEY00001"),
            "KEY00001:meta_abstract"
        );
        assert!(is_metadata_abstract_unit_id("KEY00001:meta_abstract"));
        assert!(!is_metadata_abstract_unit_id("KEY00001:b0"));
    }

    #[test]
    fn sync_embed_metadata_abstracts_skips_cloud_provider_and_missing_model() {
        let _env_guard = crate::platform::env_test_lock();
        let dir = make_temp_dir("meta-skip");
        let old_vt = std::env::var_os("VECTOR_DB_PROVIDER_TYPE");
        let old_md = std::env::var_os("PAPERFORGE_EMBED_MODEL_DIR");
        let old_fd = std::env::var_os("PAPERFORGE_FAST_EMBED_DIR");
        let old_mdir = std::env::var_os("PAPERFORGE_MODELS_DIR");
        let old_home = std::env::var_os("PAPERFORGE_HOME");
        std::env::remove_var("VECTOR_DB_PROVIDER_TYPE");
        std::env::set_var("PAPERFORGE_EMBED_MODEL_DIR", dir.join("missing-model"));
        std::env::remove_var("PAPERFORGE_FAST_EMBED_DIR");
        let empty_models = dir.join("empty-models");
        fs::create_dir_all(&empty_models).unwrap();
        std::env::set_var("PAPERFORGE_MODELS_DIR", &empty_models);
        std::env::set_var("PAPERFORGE_HOME", dir.join("empty-home"));

        let dummy_bin =
            std::env::current_exe().unwrap_or_else(|_| PathBuf::from("paperforge-daemon"));
        let bridge = EmbedBridge::with_command(dummy_bin, Vec::new());
        let items = vec![json!({
            "zotero_key": "P1",
            "title": "Cloud Paper",
            "abstract": "Should skip on cloud provider."
        })];

        // 1. Cloud provider -> skipped cleanly
        let r_cloud = bridge.sync_embed_metadata_abstracts_local(
            &dir,
            &json!({ "vector_db_provider_type": "openai_sdk" }),
            &items,
        );
        assert_eq!(r_cloud["skipped"], true);
        assert_eq!(r_cloud["reason"], "not_onnx_local");
        assert_eq!(r_cloud["embedded"], 0);

        // 2. onnx_local with missing model weights -> skipped cleanly
        let r_nomodel = bridge.sync_embed_metadata_abstracts_local(
            &dir,
            &json!({ "vector_db_provider_type": "onnx_local" }),
            &items,
        );
        assert_eq!(r_nomodel["skipped"], true);
        assert_eq!(r_nomodel["reason"], "model_not_ready");
        assert_eq!(r_nomodel["embedded"], 0);

        // Restore env
        for (k, v) in [
            ("VECTOR_DB_PROVIDER_TYPE", old_vt),
            ("PAPERFORGE_EMBED_MODEL_DIR", old_md),
            ("PAPERFORGE_FAST_EMBED_DIR", old_fd),
            ("PAPERFORGE_MODELS_DIR", old_mdir),
            ("PAPERFORGE_HOME", old_home),
        ] {
            if let Some(val) = v {
                std::env::set_var(k, val);
            } else {
                std::env::remove_var(k);
            }
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn day1_meta_abstract_embeds_reuses_skips_ocr_and_prunes_on_full_ocr_embed() {
        let _env_guard = crate::platform::env_test_lock();
        let Some(py) = find_python() else {
            eprintln!("skipping day1 meta_abstract test: python not found");
            return;
        };
        let dir = make_temp_dir("meta-lifecycle");
        let mdir = dir.join("potion-multilingual-128M");
        fs::create_dir_all(&mdir).unwrap();
        fs::write(mdir.join("embeddings.fp16.npy"), b"ok").unwrap();

        let indexes = dir.join(".paperforge").join("indexes");
        fs::create_dir_all(&indexes).unwrap();
        let pf_db = indexes.join("paperforge.db");
        let conn = rusqlite::Connection::open(&pf_db).unwrap();
        conn.execute_batch(
            "CREATE TABLE papers (zotero_key TEXT PRIMARY KEY, title TEXT, year TEXT, first_author TEXT, journal TEXT, domain TEXT);
             CREATE TABLE body_units (unit_id TEXT PRIMARY KEY, paper_id TEXT, section_path TEXT, unit_text TEXT, page_span_json TEXT, block_span_json TEXT, indexable INTEGER);
             CREATE TABLE object_units (unit_id TEXT PRIMARY KEY, paper_id TEXT, section_path TEXT, object_label TEXT, caption_text TEXT, nearby_body_text TEXT, page_span_json TEXT, block_span_json TEXT, indexable INTEGER);
             INSERT INTO papers VALUES ('P_NEW','Hydrogel Cartilage','2025','Lin','Biomaterials','Ortho');
             INSERT INTO papers VALUES ('P_KEEP','Piezoelectric Scaffold','2025','Chen','Nature','Ortho');
             INSERT INTO papers VALUES ('P_OCR','Already OCR Paper','2024','Smith','Science','Ortho');
             INSERT INTO body_units VALUES ('P_OCR:b0','P_OCR','Intro','Full OCR body text','[1]','[\"b0\"]',1);",
        )
        .unwrap();
        drop(conn);

        let old_vt = std::env::var_os("VECTOR_DB_PROVIDER_TYPE");
        let old_md = std::env::var_os("PAPERFORGE_EMBED_MODEL_DIR");
        std::env::remove_var("VECTOR_DB_PROVIDER_TYPE");
        std::env::set_var("PAPERFORGE_EMBED_MODEL_DIR", &mdir);

        let sent_log = dir.join("sent.jsonl");
        let script = dir.join("mock_meta_embed.py");
        let body = format!(
            r#"import json, sqlite3, sys
log_path = r"{}"
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    op = req.get("op")
    rid = req.get("id")
    if op == "shutdown":
        print(json.dumps({{"id": rid, "status": "succeeded", "data": {{"shutdown": True}}}}), flush=True)
        break
    if op == "index":
        db = req.get("db")
        units_list = req.get("units") or []
        c = sqlite3.connect(db)
        c.execute("CREATE TABLE IF NOT EXISTS index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
        c.execute("CREATE TABLE IF NOT EXISTS units (unit_id TEXT PRIMARY KEY, doc_id TEXT NOT NULL, kind TEXT NOT NULL, text TEXT, vector BLOB, dim INTEGER NOT NULL DEFAULT 0)")
        c.execute("INSERT OR REPLACE INTO index_meta VALUES ('provider', ?)", (req.get("provider", "model2vec"),))
        c.execute("INSERT OR REPLACE INTO index_meta VALUES ('model', 'potion-multilingual-128M')")
        with open(log_path, "a", encoding="utf-8") as f:
            for u in units_list:
                f.write(json.dumps(u) + "\n")
                c.execute(
                    "INSERT OR REPLACE INTO units (unit_id, doc_id, kind, text, vector, dim) VALUES (?, ?, ?, ?, ?, ?)",
                    (u["unit_id"], u["doc_id"], u.get("kind", "body"), u.get("text", ""), b"\x01\x02\x03\x04", 256),
                )
        c.commit()
        c.close()
        print(json.dumps({{"id": rid, "status": "succeeded", "data": {{"count": len(units_list), "provider": "model2vec"}}}}), flush=True)
"#,
            sent_log.to_string_lossy()
        );
        fs::write(&script, body).unwrap();
        let bridge = EmbedBridge::with_command(
            PathBuf::from(py),
            vec![script.to_string_lossy().into_owned()],
        );

        let items = vec![
            json!({
                "zotero_key": "P_NEW",
                "title": "Hydrogel Cartilage",
                "authors": ["Lin Wei"],
                "journal": "Biomaterials",
                "year": "2025",
                "abstract": "Electrically conductive hydrogel for cartilage repair."
            }),
            json!({
                "zotero_key": "P_KEEP",
                "title": "Piezoelectric Scaffold",
                "authors": ["Chen Ming"],
                "journal": "Nature",
                "year": "2025",
                "abstract": "Piezoelectric nanofibers regenerate osteochondral tissue."
            }),
            json!({
                "zotero_key": "P_OCR",
                "title": "Already OCR Paper",
                "abstract": "Should be skipped because OCR body_units exist."
            }),
        ];
        let cfg = json!({ "vector_db_provider_type": "onnx_local" });

        // 1. Day-1 sync embeds P_NEW:meta_abstract & P_KEEP:meta_abstract, skips P_OCR!
        let r1 = bridge.sync_embed_metadata_abstracts_local(&dir, &cfg, &items);
        assert_eq!(r1["skipped"], false, "r1={r1}");
        assert_eq!(r1["embedded"], 2, "r1={r1}");
        assert_eq!(r1["reused"], 0, "r1={r1}");
        assert_eq!(r1["skipped_ocr"], 1, "r1={r1}");

        let logged: Vec<Value> = fs::read_to_string(&sent_log)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(logged.len(), 2);
        assert_eq!(logged[0]["unit_id"], "P_NEW:meta_abstract");
        assert_eq!(logged[0]["metadata"]["source_kind"], "metadata_abstract");
        assert_eq!(logged[1]["unit_id"], "P_KEEP:meta_abstract");

        // 2. Second Day-1 sync reuses both unchanged :meta_abstract units (0 new embeds)
        let _ = fs::remove_file(&sent_log);
        let r2 = bridge.sync_embed_metadata_abstracts_local(&dir, &cfg, &items);
        assert_eq!(r2["skipped"], false, "r2={r2}");
        assert_eq!(r2["embedded"], 0, "r2={r2}");
        assert_eq!(r2["reused"], 2, "r2={r2}");
        assert_eq!(r2["skipped_ocr"], 1, "r2={r2}");
        assert!(
            !sent_log.exists(),
            "repeat sync must not re-embed unchanged meta_abstract"
        );

        // 3. Now OCR completes for P_NEW: add real body_units to paperforge.db and run full OCR embed!
        {
            let c = rusqlite::Connection::open(&pf_db).unwrap();
            c.execute(
                "INSERT INTO body_units VALUES ('P_NEW:b0','P_NEW','Results','Real OCR body chunk','[2]','[\"b1\"]',1)",
                [],
            )
            .unwrap();
        }
        let r3 = bridge
            .sync_vault_units_to_embed_db(&dir, None, |_, _, _| {})
            .expect("full OCR embed should succeed");
        assert_eq!(r3["pruned_meta_abstract_units"], 1, "r3={r3}");

        // Verify embed.db: P_NEW:meta_abstract was pruned and replaced by P_NEW:b0,
        // while P_KEEP:meta_abstract (still awaiting OCR) survives!
        let embed_db = resolve_embed_db_path(&dir);
        let econn = rusqlite::Connection::open(&embed_db).unwrap();
        let mut stmt = econn
            .prepare("SELECT unit_id FROM units ORDER BY unit_id")
            .unwrap();
        let unit_ids: Vec<String> = stmt
            .query_map([], |r| r.get(0))
            .unwrap()
            .flatten()
            .collect();
        assert!(
            unit_ids.contains(&"P_NEW:b0".to_string()),
            "unit_ids={unit_ids:?}"
        );
        assert!(
            !unit_ids.contains(&"P_NEW:meta_abstract".to_string()),
            "P_NEW:meta_abstract must be replaced when OCR chunks arrive: {unit_ids:?}"
        );
        assert!(
            unit_ids.contains(&"P_KEEP:meta_abstract".to_string()),
            "P_KEEP:meta_abstract must remain until P_KEEP is OCR'd: {unit_ids:?}"
        );

        bridge.shutdown();
        if let Some(v) = old_vt {
            std::env::set_var("VECTOR_DB_PROVIDER_TYPE", v);
        } else {
            std::env::remove_var("VECTOR_DB_PROVIDER_TYPE");
        }
        if let Some(v) = old_md {
            std::env::set_var("PAPERFORGE_EMBED_MODEL_DIR", v);
        } else {
            std::env::remove_var("PAPERFORGE_EMBED_MODEL_DIR");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sync_paperforge_embed_state_handles_legacy_lineage_without_updated_at() {
        let dir = std::env::temp_dir().join(format!(
            "pf_legacy_lineage_{}_{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let idx = dir.join(".paperforge").join("indexes");
        fs::create_dir_all(&idx).unwrap();
        fs::write(
            dir.join("paperforge.json"),
            r#"{"schema_version":2,"vault_config":{"system_dir":".paperforge"}}"#,
        )
        .unwrap();
        let pf_db = idx.join("paperforge.db");
        {
            let conn = rusqlite::Connection::open(&pf_db).unwrap();
            conn.execute_batch(
                "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
                 CREATE TABLE lineage (
                     paper_id TEXT NOT NULL,
                     layer TEXT NOT NULL,
                     identity TEXT NOT NULL,
                     derived_from TEXT,
                     PRIMARY KEY (paper_id, layer)
                 );
                 INSERT INTO meta VALUES ('manifest:LEG01', '{\"retrieval_identity\":\"rid_v1\"}');",
            )
            .unwrap();
        }

        let mut doc_ids = std::collections::HashSet::new();
        doc_ids.insert("LEG01".to_string());
        let snap = EmbedDbSnapshot {
            present: true,
            total_units: 3,
            doc_ids,
            provider: "onnx_local".into(),
            model: "potion".into(),
            embed_identity: "local-potion".into(),
            ..EmbedDbSnapshot::default()
        };
        let updated = sync_paperforge_embed_state_after_run(&dir, &snap)
            .expect("legacy 3-placeholder lineage table must succeed");
        assert_eq!(updated, 1);

        let conn = rusqlite::Connection::open(&pf_db).unwrap();
        let (ident, derived): (String, String) = conn
            .query_row(
                "SELECT identity, derived_from FROM lineage WHERE paper_id = 'LEG01' AND layer = 'vector'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(ident, "local-potion");
        assert_eq!(derived, "rid_v1");

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn warm_embed_process_send_and_recv_enforces_hard_timeout() {
        use std::os::unix::fs::PermissionsExt;

        let _g = crate::platform::env_test_lock();
        let old_timeout = std::env::var_os("PF_EMBED_RPC_TIMEOUT_MS");
        std::env::set_var("PF_EMBED_RPC_TIMEOUT_MS", "250");

        let dir = make_temp_dir("stalled_embed");
        let fake_embed = dir.join("paperforge-embed");
        fs::write(&fake_embed, "#!/bin/sh\nsleep 30\n").unwrap();
        let mut perms = fs::metadata(&fake_embed).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&fake_embed, perms).unwrap();

        let mut proc =
            WarmEmbedProcess::spawn(&fake_embed, &[], None).expect("spawn stalled embed");
        let started = std::time::Instant::now();
        let err = proc
            .send_and_recv(&json!({"id": "1", "op": "health"}))
            .expect_err("stalled embed must time out cleanly");
        let elapsed = started.elapsed();
        assert!(err.contains("timed out"), "unexpected error: {err}");
        assert!(
            elapsed < std::time::Duration::from_secs(3),
            "embed read did not respect timeout: elapsed={elapsed:?}"
        );

        if let Some(v) = old_timeout {
            std::env::set_var("PF_EMBED_RPC_TIMEOUT_MS", v);
        } else {
            std::env::remove_var("PF_EMBED_RPC_TIMEOUT_MS");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn inject_default_db_and_model_preserves_cloud_api_key_when_provider_already_openai() {
        let _g = crate::platform::env_test_lock();
        let dir = make_temp_dir("cloud_embed_key_inject");
        let keyring_path = dir.join("keyring.json");
        fs::write(
            &keyring_path,
            r#"{"paperforge:embedding:default":"sk-test-cloud-embed-999"}"#,
        )
        .unwrap();
        fs::write(
            dir.join("paperforge.json"),
            serde_json::to_string_pretty(&json!({
                "schema_version": 2,
                "vault_config": { "system_dir": ".paperforge" },
                "vector_db_provider_type": "openai_sdk",
                "local_embedding_enabled": false,
                "vector_db_api_base": "http://127.0.0.1:9999/v1",
                "vector_db_api_model": "text-embedding-3-small"
            }))
            .unwrap(),
        )
        .unwrap();
        let old_kr = std::env::var_os("PAPERFORGE_TEST_KEYRING_FILE");
        std::env::set_var("PAPERFORGE_TEST_KEYRING_FILE", &keyring_path);

        let mut body = Map::new();
        body.insert("provider".to_string(), Value::String("openai".to_string()));
        let params = json!({ "vault": dir.to_string_lossy() });
        let key = inject_default_db_and_model(&mut body, &params, true);

        if let Some(v) = old_kr {
            std::env::set_var("PAPERFORGE_TEST_KEYRING_FILE", v);
        } else {
            std::env::remove_var("PAPERFORGE_TEST_KEYRING_FILE");
        }
        let _ = fs::remove_dir_all(&dir);

        assert_eq!(key.as_deref(), Some("sk-test-cloud-embed-999"));
        assert_eq!(
            body.get("base_url").and_then(Value::as_str),
            Some("http://127.0.0.1:9999/v1")
        );
    }
}
