//! `VaultWorld`: Single Source of Truth in Rust memory uniting `FsArena`,
//! `TrashIndex`, SQLite delta sync (`body_units.paper_id`, `papers`, `ocr_catalog`,
//! `vec_*`), `literature_dir` live PDF checks, and `ActivityRuntime`.

use crate::activity_runtime::{
    ActivityProgress, ActivityRuntime, ActivityStatus, ExecutorKind, ResourceScope, SubsystemKind,
};
use crate::config_ops::{load_canonical_config, resolve_vault_paths};
use crate::fs_arena::{
    is_os_junk_name, is_reparse_or_symlink, split_rel, sys_time_to_unix, ComponentId,
    EchoSuppressor, FsArena, PaperStorageStats,
};
use crate::platform::{disk_space_stats, watch_directory_changes, MutexRecoverExt};
use crate::supervisor::NativeControlDaemon;
use crate::trash_engine::{
    dir_disk_bytes, quarantine_into_batch, restore_entries, PurgeTarget, TrashEntryItem,
    TrashIndex,
};
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

const MAX_VAULTS: usize = 4;
const MAX_KEYS_PER_STATE: usize = 200;
const DEBOUNCE_MS: u64 = 250;

#[derive(Clone, Debug)]
pub struct PaperStateRecord {
    pub key: String,
    pub title: String,
    pub pdf_status: &'static str, // "present" | "missing"
    pub ocr_state: &'static str,  // "searchable" | "ocr_done_no_text_units" | "never_ocr" | "ocr_incomplete" | "pdf_missing"
    pub embed_status: &'static str, // "indexed" | "pending" | "not_ready"
    pub text_units: i64,
    pub storage: PaperStorageStats,
}

#[derive(Clone, Debug, Default)]
pub struct DbStats {
    pub size_bytes: u64,
    pub freelist_pages: u64,
    pub reclaimable_bytes: u64,
    pub pct_reclaimable: f64,
    pub wal_mtime: f64,
    pub state_seq: i64,
}

fn backups_cleanup_blocked_reason(engine_root: &Path, barrier: Option<&str>) -> Option<&'static str> {
    if barrier.is_some() {
        return Some("barrier_active");
    }
    let journal = engine_root.join(".migration-journal.json");
    if journal.is_file() {
        if let Ok(raw) = fs::read_to_string(&journal) {
            if let Ok(jv) = serde_json::from_str::<Value>(&raw) {
                if jv.get("state").and_then(Value::as_str) == Some("in_progress") {
                    return Some("migration_in_progress");
                }
            }
        }
    }
    let manifest = engine_root.join("vault-manifest.json");
    if manifest.is_file() {
        if let Ok(raw) = fs::read_to_string(&manifest) {
            if let Ok(mv) = serde_json::from_str::<Value>(&raw) {
                if mv.get("heal_pending").and_then(Value::as_bool) == Some(true)
                    || mv.get("heavy_cutover_pending").and_then(Value::as_bool) == Some(true)
                    || mv.get("post_upgrade_sync_pending").and_then(Value::as_bool) == Some(true)
                {
                    return Some("upgrade_incomplete");
                }
            }
        }
    }
    if !engine_root.join("indexes").join("paperforge.db").is_file() {
        return Some("database_missing");
    }
    None
}

#[derive(Clone, Debug, Default)]
pub struct BackupsCleanupSummary {
    pub count: usize,
    pub bytes: u64,
    pub protected_conflicts_bytes: u64,
    pub protected_conflicts_count: usize,
    pub versions_bytes: u64,
}

pub struct VaultWorldState {
    pub vault_path: PathBuf,
    pub engine_root: PathBuf,
    pub literature_dir: Option<PathBuf>,
    pub vault_key: String,
    pub arena: FsArena,
    pub trash: TrashIndex,
    pub suppressor: Arc<EchoSuppressor>,
    pub db_stats: DbStats,
    pub backups: BackupsCleanupSummary,
    pub papers: BTreeMap<String, PaperStateRecord>,
    pub paper_titles: HashMap<String, String>,
    pub disk_available: Option<u64>,
    pub disk_total: Option<u64>,
    pub revision: u64,
    pub scanning: bool,
    pub watcher_active: bool,
    pub watcher_stop: Option<Arc<AtomicBool>>,
    pub last_access: Instant,
}

impl VaultWorldState {
    fn new(vault_path: PathBuf, engine_root: PathBuf, literature_dir: Option<PathBuf>, vkey: String) -> Self {
        Self {
            vault_path,
            engine_root,
            literature_dir,
            vault_key: vkey,
            arena: FsArena::empty(),
            trash: TrashIndex::default(),
            suppressor: EchoSuppressor::new(),
            db_stats: DbStats::default(),
            backups: BackupsCleanupSummary::default(),
            papers: BTreeMap::new(),
            paper_titles: HashMap::new(),
            disk_available: None,
            disk_total: None,
            revision: 1,
            scanning: false,
            watcher_active: false,
            watcher_stop: None,
            last_access: Instant::now(),
        }
    }

    pub fn recompute_paper_storage_from_arena(&mut self) {
        for (k, rec) in &mut self.papers {
            rec.storage = self.arena.agg.by_paper.get(k).cloned().unwrap_or_default();
        }
    }

    pub fn recompute_backups_from_arena(&mut self) {
        let mut count = 0usize;
        let mut bytes = 0u64;
        let mut prot_count = 0usize;
        let mut prot_bytes = 0u64;
        for (name, _rel, _is_dir, b, _f, prot) in self.arena.dir_children_snapshot("backups") {
            if is_os_junk_name(&name) {
                continue;
            }
            if prot || name == "legacy-conflicts" {
                prot_count += 1;
                prot_bytes += b;
            } else {
                count += 1;
                bytes += b;
            }
        }
        // Include database_backups (.bak files under indexes/)
        let (db_bak_b, db_bak_f) = self
            .arena
            .agg
            .by_component
            .get(ComponentId::DatabaseBackups.as_str())
            .copied()
            .unwrap_or((0, 0));
        count += db_bak_f as usize;
        bytes += db_bak_b;

        let versions_bytes = self
            .arena
            .agg
            .by_component
            .get(ComponentId::OcrVersions.as_str())
            .map(|x| x.0)
            .unwrap_or(0);

        self.backups = BackupsCleanupSummary {
            count,
            bytes,
            protected_conflicts_bytes: prot_bytes,
            protected_conflicts_count: prot_count,
            versions_bytes,
        };
    }

    pub fn snapshot_json(&self, activity_rt: &ActivityRuntime, barrier: Option<&str>) -> Value {
        let total = self.arena.agg.total_bytes;
        let mut components_json = Vec::with_capacity(ComponentId::ALL.len());
        let mut buckets: BTreeMap<&str, u64> = BTreeMap::new();
        for cid in ComponentId::ALL {
            let (b, f) = self
                .arena
                .agg
                .by_component
                .get(cid.as_str())
                .copied()
                .unwrap_or((0, 0));
            *buckets.entry(cid.bucket()).or_insert(0) += b;
            let pct = if total > 0 {
                ((b as f64 / total as f64) * 1000.0).round() / 10.0
            } else {
                0.0
            };
            components_json.push(json!({
                "id": cid.as_str(),
                "label": cid.label(),
                "bytes": b,
                "files": f,
                "pct": pct,
                "kind": cid.safety().as_str(),
            }));
        }

        // Paper states summary + sample keys (bounded)
        let mut counts: BTreeMap<&'static str, usize> = BTreeMap::new();
        let mut keys_by_state: BTreeMap<&'static str, Vec<String>> = BTreeMap::new();
        let mut embed_indexed = 0usize;
        let mut embed_pending = 0usize;
        for (k, p) in &self.papers {
            *counts.entry(p.ocr_state).or_insert(0) += 1;
            let vec = keys_by_state.entry(p.ocr_state).or_default();
            if vec.len() < MAX_KEYS_PER_STATE {
                vec.push(k.clone());
            }
            match p.embed_status {
                "indexed" => embed_indexed += 1,
                "pending" => embed_pending += 1,
                _ => {}
            }
        }
        let mut states_obj = serde_json::Map::new();
        let mut ocr_done_cnt = 0usize;
        let mut ocr_pending_cnt = 0usize;
        let mut missing_pdf_cnt = 0usize;
        let mut searchable_cnt = 0usize;
        for (st, cnt) in counts {
            match st {
                "searchable" | "ready" => {
                    ocr_done_cnt += cnt;
                    searchable_cnt += cnt;
                }
                "ocr_done_no_text_units" | "no_body_units" => {
                    ocr_done_cnt += cnt;
                }
                "never_ocr" | "ocr_missing" => {
                    ocr_pending_cnt += cnt;
                }
                "pdf_missing" => {
                    missing_pdf_cnt += cnt;
                }
                _ => {}
            }
            let keys = keys_by_state.remove(st).unwrap_or_default();
            states_obj.insert(
                st.to_string(),
                json!({
                    "count": cnt,
                    "keys": keys,
                    "truncated": cnt > MAX_KEYS_PER_STATE,
                }),
            );
        }

        let pc = &self.arena.agg.page_cache;
        let active_op = activity_rt.active_storage_op_json(Some(&self.vault_key));
        let act_list = activity_rt.list_json(Some(&self.vault_key));
        let active_activities = act_list
            .get("active")
            .cloned()
            .unwrap_or_else(|| json!([]));

        let backups_block = backups_cleanup_blocked_reason(&self.engine_root, barrier);
        json!({
            "vault": self.vault_key,
            "vault_path": self.vault_path.to_string_lossy(),
            "engine": "rust_native",
            "engine_dir": self.engine_root.to_string_lossy(),
            "revision": self.revision,
            "scanning": self.scanning,
            "scan_ms": self.arena.last_scan_ms,
            "total_bytes": total,
            "total_files": self.arena.agg.total_files,
            "disk_free_bytes": self.disk_available,
            "disk_total_bytes": self.disk_total,
            "watcher_active": self.watcher_active,
            "barrier_active": barrier,
            "buckets": {
                "library_bytes": buckets.get("library").copied().unwrap_or(0),
                "cache_bytes": buckets.get("cache").copied().unwrap_or(0),
                "backups_bytes": buckets.get("backups").copied().unwrap_or(0),
                "trash_bytes": buckets.get("trash").copied().unwrap_or(0),
            },
            "components": components_json,
            "page_cache": {
                "png_valid_header": { "pages": pc.valid_png_pages, "bytes": pc.valid_png_bytes },
                "png_damaged_header": { "pages": pc.damaged_png_pages, "bytes": pc.damaged_png_bytes },
                "provider_or_other": { "pages": pc.other_pages, "bytes": pc.other_bytes },
                "reclaimable_pages": pc.valid_png_pages + pc.damaged_png_pages,
                "reclaimable_bytes": pc.valid_png_bytes + pc.damaged_png_bytes,
                "total_pages": pc.total_pages(),
                "total_bytes": pc.total_bytes(),
            },
            "database": {
                "size_bytes": self.db_stats.size_bytes,
                "freelist_pages": self.db_stats.freelist_pages,
                "reclaimable_bytes": self.db_stats.reclaimable_bytes,
                "pct_reclaimable": self.db_stats.pct_reclaimable,
            },
            "backups_cleanup": {
                "eligible": backups_block.is_none(),
                "item_count": self.backups.count,
                "total_bytes": self.backups.bytes,
                "count": self.backups.count,
                "bytes": self.backups.bytes,
                "blocked_reason": backups_block.unwrap_or(""),
                "protected_conflicts_count": self.backups.protected_conflicts_count,
                "protected_conflicts_bytes": self.backups.protected_conflicts_bytes,
                "versions_bytes": self.backups.versions_bytes,
            },
            "papers": {
                "total": self.papers.len(),
                "states": Value::Object(states_obj),
                "embed_indexed": embed_indexed,
                "embed_pending": embed_pending,
            },
            "trash": self.trash.summary_json(),
            "active_op": active_op,
            "pipeline_summary": {
                "total_papers": self.papers.len(),
                "ocr_done": ocr_done_cnt,
                "ocr_pending": ocr_pending_cnt,
                "missing_pdf": missing_pdf_cnt,
                "searchable": searchable_cnt,
                "embed_indexed": embed_indexed,
                "embed_pending": embed_pending,
                "active_activities": active_activities,
            },
            "native_engine": true,
            "native_engine_v2": true,
        })
    }

    pub fn papers_window_json(
        &self,
        offset: usize,
        limit: usize,
        state_filter: &str,
        query: &str,
        sort_by: &str,
        sort_dir: &str,
    ) -> Value {
        let q = query.trim().to_ascii_lowercase();
        let sf = state_filter.trim().to_ascii_lowercase();
        let mut list: Vec<&PaperStateRecord> = self
            .papers
            .values()
            .filter(|p| {
                if !sf.is_empty() && sf != "all" && p.ocr_state != sf {
                    return false;
                }
                if !q.is_empty()
                    && !p.key.to_ascii_lowercase().contains(&q)
                    && !p.title.to_ascii_lowercase().contains(&q)
                {
                    return false;
                }
                true
            })
            .collect();

        let desc = sort_dir != "asc";
        list.sort_by(|a, b| {
            let ord = match sort_by {
                "key" => a.key.cmp(&b.key),
                "title" => a.title.to_ascii_lowercase().cmp(&b.title.to_ascii_lowercase()),
                "cache" => a
                    .storage
                    .cache_bytes
                    .cmp(&b.storage.cache_bytes),
                _ => {
                    let ta = a.storage.permanent_bytes
                        + a.storage.rebuildable_bytes
                        + a.storage.cache_bytes
                        + a.storage.recovery_bytes;
                    let tb = b.storage.permanent_bytes
                        + b.storage.rebuildable_bytes
                        + b.storage.cache_bytes
                        + b.storage.recovery_bytes;
                    ta.cmp(&tb)
                }
            };
            if desc { ord.reverse() } else { ord }
        });

        let total = list.len();
        let page_limit = limit.clamp(1, 500);
        let items: Vec<Value> = list
            .into_iter()
            .skip(offset)
            .take(page_limit)
            .map(|p| {
                let total_bytes = p.storage.permanent_bytes
                    + p.storage.rebuildable_bytes
                    + p.storage.cache_bytes
                    + p.storage.recovery_bytes;
                json!({
                    "key": p.key,
                    "title": p.title,
                    "pdf_status": p.pdf_status,
                    "ocr_state": p.ocr_state,
                    "embed_status": p.embed_status,
                    "text_units": p.text_units,
                    "total_bytes": total_bytes,
                    "cache_bytes": p.storage.cache_bytes,
                    "permanent_bytes": p.storage.permanent_bytes,
                    "rebuildable_bytes": p.storage.rebuildable_bytes,
                    "recovery_bytes": p.storage.recovery_bytes,
                })
            })
            .collect();

        json!({
            "total": total,
            "offset": offset,
            "limit": page_limit,
            "revision": self.revision,
            "items": items,
        })
    }
}

fn resolve_engine_and_lit(vault: &Path) -> (PathBuf, Option<PathBuf>) {
    if let Ok(cfg) = load_canonical_config(vault) {
        let paths = resolve_vault_paths(vault, &cfg.doc);
        let engine = paths
            .get("paperforge")
            .and_then(|v| v.as_str())
            .map(PathBuf::from)
            .unwrap_or_else(|| vault.join(".paperforge"));
        let lit = paths
            .get("literature_dir")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from);
        return (engine, lit);
    }
    let dot_pf = vault.join(".paperforge");
    let eng = if dot_pf.exists() || !vault.join("System").join("PaperForge").exists() {
        dot_pf
    } else {
        vault.join("System").join("PaperForge")
    };
    (eng, None)
}

fn table_cols(conn: &Connection, table: &str) -> HashSet<String> {
    let mut cols = HashSet::new();
    let sql = format!("PRAGMA table_info({table})");
    if let Ok(mut st) = conn.prepare(&sql) {
        if let Ok(mut rows) = st.query([]) {
            while let Ok(Some(r)) = rows.next() {
                if let Ok(c) = r.get::<_, String>(1) {
                    cols.insert(c);
                }
            }
        }
    }
    cols
}

fn read_db_and_papers(
    vault: &Path,
    engine_root: &Path,
    lit_dir: Option<&Path>,
    arena: &FsArena,
) -> (DbStats, BTreeMap<String, PaperStateRecord>, HashMap<String, String>) {
    let db_path = engine_root.join("indexes").join("paperforge.db");
    let mut db_stats = DbStats::default();
    if let Ok(md) = fs::metadata(&db_path) {
        db_stats.size_bytes = md.len();
    }
    if let Ok(wmd) = fs::metadata(engine_root.join("indexes").join("paperforge.db-wal")) {
        db_stats.wal_mtime = wmd.modified().map(sys_time_to_unix).unwrap_or(0.0);
    }
    if let Ok(raw) = fs::read_to_string(engine_root.join("indexes").join(".state-seq.json")) {
        if let Ok(v) = serde_json::from_str::<Value>(&raw) {
            db_stats.state_seq = v.get("seq").and_then(|x| x.as_i64()).unwrap_or(0);
        }
    }

    let mut papers = BTreeMap::new();
    let mut titles = HashMap::new();
    if !db_path.is_file() {
        return (db_stats, papers, titles);
    }

    let Ok(conn) = Connection::open_with_flags(
        &db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) else {
        return (db_stats, papers, titles);
    };
    let _ = conn.busy_timeout(Duration::from_millis(1200));

    let freelist: u64 = conn
        .query_row("PRAGMA freelist_count", [], |r| r.get::<_, i64>(0))
        .unwrap_or(0)
        .max(0) as u64;
    let page_size: u64 = conn
        .query_row("PRAGMA page_size", [], |r| r.get::<_, i64>(0))
        .unwrap_or(4096)
        .max(512) as u64;
    db_stats.freelist_pages = freelist;
    db_stats.reclaimable_bytes = freelist.saturating_mul(page_size);
    db_stats.pct_reclaimable = if db_stats.size_bytes > 0 {
        ((db_stats.reclaimable_bytes as f64 / db_stats.size_bytes as f64) * 1000.0).round() / 10.0
    } else {
        0.0
    };

    let pcols = table_cols(&conn, "papers");
    if pcols.is_empty() {
        return (db_stats, papers, titles);
    }

    // Introspect body_units key column (`paper_id` in canonical schema, `zotero_key` fallback)
    let bu_cols = table_cols(&conn, "body_units");
    let mut unit_counts: HashMap<String, i64> = HashMap::new();
    let bu_key_col = if bu_cols.contains("paper_id") {
        Some("paper_id")
    } else if bu_cols.contains("zotero_key") {
        Some("zotero_key")
    } else {
        None
    };
    if let Some(kcol) = bu_key_col {
        let q = format!("SELECT {kcol}, COUNT(*) FROM body_units GROUP BY {kcol}");
        if let Ok(mut st) = conn.prepare(&q) {
            if let Ok(mut rows) = st.query([]) {
                while let Ok(Some(r)) = rows.next() {
                    if let (Ok(k), Ok(c)) = (r.get::<_, String>(0), r.get::<_, i64>(1)) {
                        unit_counts.insert(k, c);
                    }
                }
            }
        }
    }

    // Embedding status coverage: standalone `embed.db` SSOT with legacy
    // `paperforge.db::vec_*_meta` fallback ONLY when `embed.db` is absent/empty.
    let embed_db_path = engine_root.join("indexes").join("embed.db");
    let embed_snap = crate::embed_bridge::read_embed_db_coverage_from_path(&embed_db_path);
    let mut embedded_keys: HashSet<String> = HashSet::new();
    if embed_snap.has_vectors() {
        embedded_keys = embed_snap.doc_ids.clone();
    } else {
        for tbl in ["vec_body_meta", "vec_objects_meta", "vec_fulltext_meta"] {
            let ecols = table_cols(&conn, tbl);
            let ek = if ecols.contains("paper_id") {
                Some("paper_id")
            } else if ecols.contains("zotero_key") {
                Some("zotero_key")
            } else {
                None
            };
            if let Some(c) = ek {
                let filter = if ecols.contains("unit_id") {
                    " WHERE unit_id <> ''"
                } else {
                    ""
                };
                let q = format!("SELECT DISTINCT {c} FROM {tbl}{filter}");
                if let Ok(mut st) = conn.prepare(&q) {
                    if let Ok(mut rows) = st.query([]) {
                        while let Ok(Some(r)) = rows.next() {
                            if let Ok(k) = r.get::<_, String>(0) {
                                if !k.trim().is_empty() {
                                    embedded_keys.insert(k);
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    let ocr_catalog_text_keys = crate::storage_ops::load_ocr_catalog_text_keys(&conn);

    let sel_ocr = if pcols.contains("ocr_status") { "ocr_status" } else { "''" };
    let sel_life = if pcols.contains("lifecycle") { "lifecycle" } else { "''" };
    let sel_has_pdf = if pcols.contains("has_pdf") { "COALESCE(has_pdf, 1)" } else { "1" };
    let sel_pdf_path = if pcols.contains("pdf_path") { "COALESCE(pdf_path, '')" } else { "''" };
    let sel_title = if pcols.contains("title") { "COALESCE(title, '')" } else { "''" };
    let sql = format!(
        "SELECT zotero_key, {sel_ocr}, {sel_life}, {sel_has_pdf}, {sel_pdf_path}, {sel_title} FROM papers"
    );

    let ocr_root = engine_root.join("ocr");
    if let Ok(mut st) = conn.prepare(&sql) {
        if let Ok(mut rows) = st.query([]) {
            while let Ok(Some(r)) = rows.next() {
                let key: String = r.get(0).unwrap_or_default();
                if key.is_empty() {
                    continue;
                }
                let db_ocr: String = r.get(1).unwrap_or_default();
                let db_life: String = r.get(2).unwrap_or_default();
                let has_pdf: i64 = r.get(3).unwrap_or(1);
                let pdf_path: String = r.get(4).unwrap_or_default();
                let title: String = r.get(5).unwrap_or_default();
                if !title.is_empty() {
                    titles.insert(key.clone(), title.clone());
                }

                // Inspect meta.json if present on disk (matches storage_report.py parity)
                let meta_path = ocr_root.join(&key).join("meta.json");
                let mut meta_status: Option<String> = None;
                if let Ok(raw) = fs::read_to_string(&meta_path) {
                    if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                        if let Some(ms) = val.get("ocr_status").and_then(|v| v.as_str()) {
                            let s = ms.trim().to_ascii_lowercase();
                            if !s.is_empty() {
                                meta_status = Some(s);
                            }
                        }
                    }
                }

                let eff_ocr = meta_status
                    .as_deref()
                    .unwrap_or_else(|| db_ocr.trim())
                    .to_ascii_lowercase();
                let lc_lower = db_life.trim().to_ascii_lowercase();
                let body_units = unit_counts.get(&key).copied().unwrap_or(0);
                let embed_units = embed_snap.paper_unit_count(&key);
                let units = body_units.max(embed_units);
                let has_catalog_text = ocr_catalog_text_keys.contains(&key);

                // Live PDF existence check for non-OCR papers when pdf_path is set
                let pdf_exists = if has_pdf == 0 || lc_lower == "no_pdf" || eff_ocr == "nopdf" {
                    false
                } else if !pdf_path.trim().is_empty() && meta_status.is_none() {
                    let p = Path::new(pdf_path.trim());
                    if p.is_absolute() {
                        p.is_file()
                    } else if vault.join(p).is_file() {
                        true
                    } else if let Some(ld) = lit_dir {
                        ld.join(p).is_file()
                    } else {
                        true
                    }
                } else {
                    true
                };

                let is_terminal = matches!(
                    eff_ocr.as_str(),
                    "done" | "done_degraded" | "done_incomplete"
                );
                let ocr_state = if is_terminal {
                    if units > 0
                        || has_catalog_text
                        || crate::storage_ops::has_disk_ocr_text(&ocr_root.join(&key))
                    {
                        "searchable"
                    } else {
                        "ocr_done_no_text_units"
                    }
                } else if meta_status.is_some()
                    || (!matches!(eff_ocr.as_str(), "" | "pending" | "not_started") && pdf_exists)
                {
                    "ocr_incomplete"
                } else if !pdf_exists {
                    "pdf_missing"
                } else {
                    "never_ocr"
                };

                let embed_status = if units <= 0 && !has_catalog_text {
                    "not_ready"
                } else if embedded_keys.contains(&key) {
                    "indexed"
                } else {
                    "pending"
                };

                let storage = arena.agg.by_paper.get(&key).cloned().unwrap_or_default();
                papers.insert(
                    key.clone(),
                    PaperStateRecord {
                        key,
                        title,
                        pdf_status: if pdf_exists { "present" } else { "missing" },
                        ocr_state,
                        embed_status,
                        text_units: units,
                        storage,
                    },
                );
            }
        }
    }

    (db_stats, papers, titles)
}

pub struct VaultWorldManager {
    pub activity_runtime: Arc<ActivityRuntime>,
    vaults: Mutex<HashMap<String, Arc<Mutex<VaultWorldState>>>>,
}

impl VaultWorldManager {
    pub fn new(activity_runtime: Arc<ActivityRuntime>) -> Self {
        Self {
            activity_runtime,
            vaults: Mutex::new(HashMap::new()),
        }
    }

    pub fn shutdown_all(&self) {
        self.activity_runtime.cancel_all();
        let vaults = self.vaults.lock_recover();
        for st_arc in vaults.values() {
            if let Ok(mut st) = st_arc.lock() {
                if let Some(ref stop) = st.watcher_stop {
                    stop.store(true, Ordering::Relaxed);
                }
                st.watcher_active = false;
            }
        }
    }

    fn get_or_create(&self, vault: &Path) -> Arc<Mutex<VaultWorldState>> {
        let (engine_root, lit_dir) = resolve_engine_and_lit(vault);
        let vkey = vault.to_string_lossy().into_owned();
        let mut map = self.vaults.lock_recover();
        if let Some(existing) = map.get(&vkey) {
            return existing.clone();
        }
        if map.len() >= MAX_VAULTS {
            let oldest_key = map
                .iter()
                .min_by_key(|(_, st)| st.lock().map(|g| g.last_access).unwrap_or_else(|_| Instant::now()))
                .map(|(k, _)| k.clone());
            if let Some(ok) = oldest_key {
                if let Some(old) = map.remove(&ok) {
                    if let Ok(g) = old.lock() {
                        if let Some(ref stop) = g.watcher_stop {
                            stop.store(true, Ordering::Relaxed);
                        }
                    }
                }
            }
        }
        let st = Arc::new(Mutex::new(VaultWorldState::new(
            vault.to_path_buf(),
            engine_root,
            lit_dir,
            vkey.clone(),
        )));
        map.insert(vkey, st.clone());
        st
    }

    fn ensure_watcher(
        &self,
        st_arc: &Arc<Mutex<VaultWorldState>>,
        daemon: &NativeControlDaemon,
    ) {
        let (should_start, engine_root, lit_dir, vkey, suppressor) = {
            let mut st = st_arc.lock_recover();
            if st.watcher_active || !st.engine_root.is_dir() {
                return;
            }
            let stop = Arc::new(AtomicBool::new(false));
            st.watcher_stop = Some(stop.clone());
            st.watcher_active = true;
            (
                Some(stop),
                st.engine_root.clone(),
                st.literature_dir.clone(),
                st.vault_key.clone(),
                st.suppressor.clone(),
            )
        };
        let Some(stop) = should_start else { return };

        let (tx, rx) = std::sync::mpsc::channel::<(bool, Vec<PathBuf>)>();
        let stop_eng = stop.clone();
        let tx_eng = tx.clone();
        let watch_eng = engine_root.clone();
        thread::spawn(move || {
            watch_directory_changes(watch_eng, stop_eng, move |paths| {
                let _ = tx_eng.send((false, paths));
            });
        });

        // Watch literature_dir too if configured & distinct so live PDF additions/deletions update PaperStateRecord
        if let Some(ld) = lit_dir.filter(|p| p.is_dir() && *p != engine_root && !p.starts_with(&engine_root)) {
            let stop_lit = stop.clone();
            let tx_lit = tx.clone();
            thread::spawn(move || {
                watch_directory_changes(ld, stop_lit, move |paths| {
                    let _ = tx_lit.send((true, paths));
                });
            });
        }
        drop(tx);

        let st_weak = Arc::downgrade(st_arc);
        let d_clone = daemon.clone();
        let art_clone = self.activity_runtime.clone();
        thread::spawn(move || {
            while !stop.load(Ordering::Relaxed) {
                let first = match rx.recv_timeout(Duration::from_millis(500)) {
                    Ok(item) => item,
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                };
                let mut batches = vec![first];
                let deadline = Instant::now() + Duration::from_millis(DEBOUNCE_MS);
                while Instant::now() < deadline {
                    match rx.recv_timeout(Duration::from_millis(50)) {
                        Ok(more) => batches.push(more),
                        Err(_) => break,
                    }
                }
                if stop.load(Ordering::Relaxed) {
                    break;
                }
                let Some(st_strong) = st_weak.upgrade() else {
                    break;
                };

                let mut overflow = false;
                let mut lit_dirty = false;
                let mut db_dirty = false;
                let mut trash_dirty = false;
                let mut dirty_subtrees: BTreeSet<String> = BTreeSet::new();

                for (is_lit, paths) in batches {
                    for p in paths {
                        let s = p.to_string_lossy().replace('\\', "/");
                        if s == "__OVERFLOW__" {
                            overflow = true;
                            continue;
                        }
                        if is_lit {
                            if s.to_ascii_lowercase().ends_with(".pdf") || s == "." {
                                lit_dirty = true;
                            }
                            continue;
                        }
                        if suppressor.should_ignore_rel(&s) {
                            continue;
                        }
                        if s.starts_with("indexes/.state-seq")
                            || s.starts_with("indexes/paperforge.db")
                        {
                            db_dirty = true;
                        }
                        if s == "trash" || s.starts_with("trash/") {
                            trash_dirty = true;
                        }
                        let parts = split_rel(&s);
                        if let Some(top) = parts.first() {
                            if top == "ocr" && parts.len() >= 2 {
                                dirty_subtrees.insert(format!("ocr/{}", parts[1]));
                            } else if top != "cache" {
                                dirty_subtrees.insert(top.clone());
                            }
                        }
                    }
                }

                if overflow {
                    // Coalesce burst into 1s rate-limited reconcile
                    thread::sleep(Duration::from_millis(500));
                    while rx.try_recv().is_ok() {}
                    dirty_subtrees.insert("ocr".to_string());
                    dirty_subtrees.insert("backups".to_string());
                    trash_dirty = true;
                    db_dirty = true;
                    lit_dirty = true;
                }

                if dirty_subtrees.is_empty() && !trash_dirty && !db_dirty && !lit_dirty {
                    continue;
                }

                let (vault_p, eng_p, lit_p) = {
                    let st = st_strong.lock_recover();
                    (st.vault_path.clone(), st.engine_root.clone(), st.literature_dir.clone())
                };

                // Do expensive I/O outside state lock
                let new_trash = if trash_dirty {
                    Some(TrashIndex::scan(&eng_p))
                } else {
                    None
                };
                let disk = disk_space_stats(&eng_p);

                {
                    let mut st = st_strong.lock_recover();
                    for sub in &dirty_subtrees {
                        if sub == "ocr" && overflow {
                            st.arena = FsArena::scan_full(&eng_p);
                            break;
                        }
                        st.arena.rescan_subtree(&eng_p, sub);
                    }
                    if let Some(nt) = new_trash {
                        st.trash = nt;
                    }
                    if let Some((av, tot)) = disk {
                        st.disk_available = Some(av);
                        st.disk_total = Some(tot);
                    }
                    st.recompute_backups_from_arena();
                    st.recompute_paper_storage_from_arena();
                    if db_dirty || lit_dirty {
                        let (db, papers, titles) =
                            read_db_and_papers(&vault_p, &eng_p, lit_p.as_deref(), &st.arena);
                        st.db_stats = db;
                        st.papers = papers;
                        st.paper_titles = titles;
                    }
                    st.revision += 1;
                    let barrier = d_clone.has_exclusive_barrier(&vault_p);
                    let snap = st.snapshot_json(&art_clone, barrier.as_deref());
                    drop(st);
                    d_clone.emit_push("storage.updated", Some(&vkey), snap.clone());
                    d_clone.emit_push("vault.delta", Some(&vkey), snap);
                }
            }
        });
    }

    pub fn snapshot(&self, vault: &Path, refresh: bool, daemon: &NativeControlDaemon) -> Value {
        let st_arc = self.get_or_create(vault);
        let barrier = daemon.has_exclusive_barrier(vault);

        // Fast path: already populated in memory & refresh not requested
        {
            let mut st = st_arc.lock_recover();
            st.last_access = Instant::now();
            if !refresh && !st.arena.nodes.is_empty() && (st.arena.agg.total_files > 0 || !st.arena.is_checkpoint_only) {
                if st.revision > 0 && st.watcher_active {
                    return st.snapshot_json(&self.activity_runtime, barrier.as_deref());
                }
            }
        }

        let (vault_p, eng_p, lit_p, vkey) = {
            let st = st_arc.lock_recover();
            (
                st.vault_path.clone(),
                st.engine_root.clone(),
                st.literature_dir.clone(),
                st.vault_key.clone(),
            )
        };

        // Checkpoint fast-open when !refresh
        if !refresh {
            if let Some(cp_arena) = FsArena::load_checkpoint(&eng_p) {
                self.ensure_watcher(&st_arc, daemon);
                let trash = TrashIndex::load_checkpoint(&eng_p).unwrap_or_default();
                let (db, papers, titles) =
                    read_db_and_papers(&vault_p, &eng_p, lit_p.as_deref(), &cp_arena);
                let disk = disk_space_stats(&eng_p);
                let snap = {
                    let mut st = st_arc.lock_recover();
                    st.arena = cp_arena;
                    st.trash = trash;
                    st.db_stats = db;
                    st.papers = papers;
                    st.paper_titles = titles;
                    if let Some((av, tot)) = disk {
                        st.disk_available = Some(av);
                        st.disk_total = Some(tot);
                    }
                    st.scanning = true;
                    st.recompute_backups_from_arena();
                    st.revision += 1;
                    st.snapshot_json(&self.activity_runtime, barrier.as_deref())
                };

                // Background reconcile to replace checkpoint with exact live Arena & TrashIndex
                let st_bg = st_arc.clone();
                let d_bg = daemon.clone();
                let art_bg = self.activity_runtime.clone();
                thread::spawn(move || {
                    let full = FsArena::scan_full(&eng_p);
                    full.save_checkpoint(&eng_p);
                    let trash = TrashIndex::scan(&eng_p);
                    trash.save_checkpoint(&eng_p);
                    let (db, papers, titles) =
                        read_db_and_papers(&vault_p, &eng_p, lit_p.as_deref(), &full);
                    let disk = disk_space_stats(&eng_p);
                    let mut st = st_bg.lock_recover();
                    st.arena = full;
                    st.trash = trash;
                    st.db_stats = db;
                    st.papers = papers;
                    st.paper_titles = titles;
                    if let Some((av, tot)) = disk {
                        st.disk_available = Some(av);
                        st.disk_total = Some(tot);
                    }
                    st.scanning = false;
                    st.recompute_backups_from_arena();
                    st.revision += 1;
                    let b = d_bg.has_exclusive_barrier(&vault_p);
                    let updated = st.snapshot_json(&art_bg, b.as_deref());
                    drop(st);
                    d_bg.emit_push("storage.updated", Some(&vkey), updated.clone());
                    d_bg.emit_push("vault.delta", Some(&vkey), updated);
                });

                return snap;
            }
        }

        // Synchronous full scan (cold first run or explicit refresh)
        self.ensure_watcher(&st_arc, daemon);
        let arena = FsArena::scan_full(&eng_p);
        arena.save_checkpoint(&eng_p);
        let trash = TrashIndex::scan(&eng_p);
        trash.save_checkpoint(&eng_p);
        let (db, papers, titles) = read_db_and_papers(&vault_p, &eng_p, lit_p.as_deref(), &arena);
        let disk = disk_space_stats(&eng_p);
        let snap = {
            let mut st = st_arc.lock_recover();
            st.arena = arena;
            st.trash = trash;
            st.db_stats = db;
            st.papers = papers;
            st.paper_titles = titles;
            if let Some((av, tot)) = disk {
                st.disk_available = Some(av);
                st.disk_total = Some(tot);
            }
            st.scanning = false;
            st.recompute_backups_from_arena();
            st.revision += 1;
            st.snapshot_json(&self.activity_runtime, barrier.as_deref())
        };
        snap
    }

    /// Rescan `TrashIndex` immediately so `storage.snapshot(refresh: false)`
    /// never returns a stale Trash list after `health.apply`, while pushing
    /// checkpoint persistence, DB/arena recomputation, and push notifications
    /// onto a background thread so `health.apply` returns sub-second.
    pub fn refresh_trash_and_emit(&self, daemon: &NativeControlDaemon, vault: &Path) {
        let vkey = vault.to_string_lossy().into_owned();
        let st_opt = {
            let map = self.vaults.lock_recover();
            map.get(&vkey).cloned()
        };
        let eng_p = resolve_engine_and_lit(vault).0;
        let new_trash = TrashIndex::scan(&eng_p);
        let Some(st_arc) = st_opt else {
            thread::spawn(move || {
                new_trash.save_checkpoint(&eng_p);
            });
            return;
        };
        {
            let mut st = st_arc.lock_recover();
            st.trash = new_trash.clone();
            st.revision += 1;
        }
        let d_bg = daemon.clone();
        let art_bg = self.activity_runtime.clone();
        thread::spawn(move || {
            new_trash.save_checkpoint(&eng_p);
            let (vault_p, lit_p) = {
                let st = st_arc.lock_recover();
                (st.vault_path.clone(), st.literature_dir.clone())
            };
            let disk = disk_space_stats(&eng_p);
            let snap = {
                let mut st = st_arc.lock_recover();
                if let Some((av, tot)) = disk {
                    st.disk_available = Some(av);
                    st.disk_total = Some(tot);
                }
                let (db, papers, titles) =
                    read_db_and_papers(&vault_p, &eng_p, lit_p.as_deref(), &st.arena);
                st.db_stats = db;
                st.papers = papers;
                st.paper_titles = titles;
                st.recompute_backups_from_arena();
                st.recompute_paper_storage_from_arena();
                st.revision += 1;
                let b = d_bg.has_exclusive_barrier(&vault_p);
                st.snapshot_json(&art_bg, b.as_deref())
            };
            d_bg.emit_push("storage.updated", Some(&vkey), snap.clone());
            d_bg.emit_push("vault.delta", Some(&vkey), snap);
        });
    }

    pub fn browse(&self, vault: &Path, req: &Value, daemon: &NativeControlDaemon) -> Value {
        let st_arc = self.get_or_create(vault);
        {
            let st = st_arc.lock_recover();
            if st.arena.is_checkpoint_only && req.get("path").and_then(|v| v.as_str()).unwrap_or("") != "" {
                drop(st);
                let _ = self.snapshot(vault, true, daemon);
            } else if st.arena.nodes.len() <= 1 && !st.engine_root.join("indexes").exists() {
                drop(st);
                let _ = self.snapshot(vault, false, daemon);
            }
        }
        let path = req.get("path").and_then(|v| v.as_str()).unwrap_or("");
        let sort_by = req.get("sort_by").and_then(|v| v.as_str()).unwrap_or("size");
        let sort_dir = req.get("sort_dir").and_then(|v| v.as_str()).unwrap_or("desc");
        let query = req.get("query").and_then(|v| v.as_str()).unwrap_or("");
        let safety = req.get("safety").and_then(|v| v.as_str()).unwrap_or("all");
        let offset = req.get("offset").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
        let limit = req.get("limit").and_then(|v| v.as_u64()).unwrap_or(200) as usize;

        let mut st = st_arc.lock_recover();
        st.last_access = Instant::now();
        if st.arena.nodes.len() <= 1 {
            drop(st);
            let _ = self.snapshot(vault, false, daemon);
            st = st_arc.lock_recover();
        }
        st.arena
            .browse(path, sort_by, sort_dir, query, safety, offset, limit, &st.paper_titles)
    }

    pub fn trash_items(&self, vault: &Path, req: &Value, daemon: &NativeControlDaemon) -> Value {
        let st_arc = self.get_or_create(vault);
        {
            let st = st_arc.lock_recover();
            if st.revision == 1 && st.trash.total_items == 0 {
                drop(st);
                let _ = self.snapshot(vault, false, daemon);
            }
        }
        let group_id = req.get("group_id").and_then(|v| v.as_str()).unwrap_or("");
        let query = req.get("query").and_then(|v| v.as_str()).unwrap_or("");
        let offset = req.get("offset").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
        let limit = req.get("limit").and_then(|v| v.as_u64()).unwrap_or(100) as usize;

        let mut st = st_arc.lock_recover();
        st.last_access = Instant::now();
        st.trash.list_group_items(group_id, query, offset, limit)
    }

    pub fn papers_window(&self, vault: &Path, req: &Value, daemon: &NativeControlDaemon) -> Value {
        let st_arc = self.get_or_create(vault);
        {
            let st = st_arc.lock_recover();
            if st.papers.is_empty() {
                drop(st);
                let _ = self.snapshot(vault, false, daemon);
            }
        }
        let offset = req.get("offset").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
        let limit = req.get("limit").and_then(|v| v.as_u64()).unwrap_or(100) as usize;
        let state_filter = req.get("state").and_then(|v| v.as_str()).unwrap_or("all");
        let query = req.get("query").and_then(|v| v.as_str()).unwrap_or("");
        let sort_by = req.get("sort_by").and_then(|v| v.as_str()).unwrap_or("size");
        let sort_dir = req.get("sort_dir").and_then(|v| v.as_str()).unwrap_or("desc");

        let mut st = st_arc.lock_recover();
        st.last_access = Instant::now();
        st.papers_window_json(offset, limit, state_filter, query, sort_by, sort_dir)
    }

    pub fn op_start(&self, vault: &Path, req: &Value, daemon: &NativeControlDaemon) -> Value {
        let st_arc = self.get_or_create(vault);
        let op = req
            .get("action")
            .or_else(|| req.get("op"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        let (vkey, eng_p, lit_p, suppressor) = {
            let st = st_arc.lock_recover();
            (
                st.vault_key.clone(),
                st.engine_root.clone(),
                st.literature_dir.clone(),
                st.suppressor.clone(),
            )
        };

        let scopes = match op.as_str() {
            "db_compact" => vec![
                ResourceScope::Subsystem(SubsystemKind::DatabaseWrite),
                ResourceScope::Subsystem(SubsystemKind::StorageTrash),
            ],
            "cache_quarantine" | "backups_quarantine" | "trash_move" | "trash_restore"
            | "trash_purge" => vec![ResourceScope::Subsystem(SubsystemKind::StorageTrash)],
            _ => {
                return json!({
                    "ok": false,
                    "error": format!("Unsupported storage operation: {op}"),
                });
            }
        };

        let cancellable = op != "db_compact";
        let rec = match self.activity_runtime.start_activity(
            "storage",
            &op,
            &vkey,
            ExecutorKind::RustNative,
            scopes,
            cancellable,
        ) {
            Ok(r) => r,
            Err((cid, cop)) => {
                return json!({
                    "ok": false,
                    "busy": true,
                    "active_job_id": cid,
                    "error": format!("已有后台操作正在进行（{cop}），请稍候或先取消。"),
                });
            }
        };

        let req_clone = req.clone();
        let st_bg = st_arc.clone();
        let d_bg = daemon.clone();
        let art_bg = self.activity_runtime.clone();
        let vault_bg = vault.to_path_buf();
        let op_bg = op.clone();
        let job_id = rec.lock_recover().id.clone();

        thread::spawn(move || {
            let t0 = Instant::now();
            let cancel = rec.lock_recover().cancel.clone();

            let emit_prog = |done_f: u64,
                             tot_f: u64,
                             done_b: u64,
                             tot_b: u64,
                             cur: &str,
                             mv: u64,
                             fl: u64,
                             freed: u64,
                             errs: Vec<String>| {
                let elapsed = t0.elapsed().as_secs_f64().max(0.05);
                let speed = (done_b as f64 / elapsed) as u64;
                let eta = if speed > 0 && tot_b > done_b {
                    (tot_b - done_b) as f64 / speed as f64
                } else {
                    0.0
                };
                let payload = art_bg.update_progress(
                    &rec,
                    ActivityProgress {
                        done_files: done_f,
                        total_files: tot_f,
                        done_bytes: done_b,
                        total_bytes: tot_b,
                        speed_bps: speed,
                        eta_sec: eta,
                        current_path: cur.to_string(),
                        moved_count: mv,
                        failed_count: fl,
                        disk_freed_bytes: freed,
                        errors: errs,
                    },
                );
                d_bg.emit_push("storage.op.progress", Some(&vkey), payload.clone());
                d_bg.emit_push("activity.progress", Some(&vkey), payload);
            };

            let mut moved_total = 0u64;
            let mut failed_total = 0u64;
            let mut freed_total = 0u64;
            let mut errs_total: Vec<String> = Vec::new();
            let suppress_prefix: &str;

            match op_bg.as_str() {
                "cache_quarantine" => {
                    suppress_prefix = "ocr";
                    suppressor.begin_bulk(suppress_prefix);
                    let mut targets: Vec<(PathBuf, String, u64, String)> = Vec::new();
                    let ocr_root = eng_p.join("ocr");
                    if let Ok(rd) = fs::read_dir(&ocr_root) {
                        for ent in rd.flatten() {
                            if !ent.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                                continue;
                            }
                            let pkey = ent.file_name().to_string_lossy().into_owned();
                            let pages_dir = ent.path().join("pages");
                            if let Ok(prd) = fs::read_dir(&pages_dir) {
                                for pf in prd.flatten() {
                                    let p = pf.path();
                                    let fname = pf.file_name().to_string_lossy().into_owned();
                                    if !fname.to_ascii_lowercase().ends_with(".png") {
                                        continue;
                                    }
                                    if let Ok(md) = fs::symlink_metadata(&p) {
                                        if md.is_file() && !is_reparse_or_symlink(&p, &md) {
                                            let rel = format!("ocr/{pkey}/pages/{fname}");
                                            targets.push((p, pkey.clone(), md.len(), rel));
                                        }
                                    }
                                }
                            }
                        }
                    }
                    let q_in: Vec<(PathBuf, String, u64)> =
                        targets.iter().map(|(p, k, b, _)| (p.clone(), k.clone(), *b)).collect();
                    let (mv, fl, errs, _) = quarantine_into_batch(
                        &eng_p,
                        q_in,
                        "ocr_page_cache_quarantine",
                        "page_cache",
                        "页面缓存清理",
                        &cancel,
                        |df, tf, db, tb, cur, m, f| {
                            emit_prog(df, tf, db, tb, cur, m, f, 0, Vec::new());
                        },
                    );
                    moved_total = mv;
                    failed_total = fl;
                    errs_total = errs;
                    let moved_rels: Vec<String> = targets
                        .into_iter()
                        .filter(|(p, _, _, _)| !p.exists())
                        .map(|x| x.3)
                        .collect();
                    if !moved_rels.is_empty() {
                        let mut st = st_bg.lock_recover();
                        st.arena.remove_rel_paths_in_place(&moved_rels);
                        st.arena.rescan_subtree(&eng_p, "trash");
                    }
                    suppressor.end_bulk(suppress_prefix);
                }
                "backups_quarantine" => {
                    let barrier = d_bg.has_exclusive_barrier(&vault_bg);
                    if let Some(reason) = backups_cleanup_blocked_reason(&eng_p, barrier.as_deref()) {
                        failed_total = 1;
                        errs_total.push(format!("backups_cleanup_blocked:{reason}"));
                    } else {
                        suppress_prefix = "backups";
                        suppressor.begin_bulk(suppress_prefix);
                        let mut targets: Vec<(PathBuf, String, u64, String)> = Vec::new();
                        let bdir = eng_p.join("backups");
                        if let Ok(rd) = fs::read_dir(&bdir) {
                            for ent in rd.flatten() {
                                let name = ent.file_name().to_string_lossy().into_owned();
                                if is_os_junk_name(&name)
                                    || name.eq_ignore_ascii_case("legacy-conflicts")
                                {
                                    continue;
                                }
                                let p = ent.path();
                                if let Ok(md) = fs::symlink_metadata(&p) {
                                    if !is_reparse_or_symlink(&p, &md) {
                                        let sz = dir_disk_bytes(&p);
                                        targets.push((p, String::new(), sz, format!("backups/{name}")));
                                    }
                                }
                            }
                        }
                        // Also include database backups (`indexes/*.bak`) matching recompute_backups_from_arena
                        let idx_dir = eng_p.join("indexes");
                        if let Ok(ird) = fs::read_dir(&idx_dir) {
                            for ent in ird.flatten() {
                                let name = ent.file_name().to_string_lossy().into_owned();
                                if !name.contains(".bak") || is_os_junk_name(&name) {
                                    continue;
                                }
                                let p = ent.path();
                                if let Ok(md) = fs::symlink_metadata(&p) {
                                    if !is_reparse_or_symlink(&p, &md) {
                                        let sz = dir_disk_bytes(&p);
                                        targets.push((p, String::new(), sz, format!("indexes/{name}")));
                                    }
                                }
                            }
                        }
                        let q_in: Vec<(PathBuf, String, u64)> =
                            targets.iter().map(|(p, k, b, _)| (p.clone(), k.clone(), *b)).collect();
                        let (mv, fl, errs, _) = quarantine_into_batch(
                            &eng_p,
                            q_in,
                            "backups_quarantine",
                            "backups",
                            "历史备份清理",
                            &cancel,
                            |df, tf, db, tb, cur, m, f| {
                                emit_prog(df, tf, db, tb, cur, m, f, 0, Vec::new());
                            },
                        );
                        moved_total = mv;
                        failed_total = fl;
                        errs_total = errs;
                        let moved_rels: Vec<String> = targets
                            .into_iter()
                            .filter(|(p, _, _, _)| !p.exists())
                            .map(|x| x.3)
                            .collect();
                        if !moved_rels.is_empty() {
                            let mut st = st_bg.lock_recover();
                            st.arena.remove_rel_paths_in_place(&moved_rels);
                            st.arena.rescan_subtree(&eng_p, "trash");
                        }
                        suppressor.end_bulk(suppress_prefix);
                    }
                }
                "trash_move" => {
                    let raw_paths: Vec<String> = req_clone
                        .get("paths")
                        .and_then(|v| v.as_array())
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|v| v.as_str().map(String::from))
                                .collect()
                        })
                        .unwrap_or_default();
                    let is_protected_engine_rel = |parts: &[String]| -> bool {
                        if parts.is_empty() {
                            return true;
                        }
                        let lower: Vec<String> =
                            parts.iter().map(|p| p.to_ascii_lowercase()).collect();
                        let top = lower[0].as_str();
                        let last = lower.last().map(String::as_str).unwrap_or("");
                        let is_protected_parent = lower.len() == 1
                            && matches!(
                                top,
                                "indexes" | "ocr" | "backups" | "trash" | "logs" | "state"
                            );
                        let is_protected_paper_dir = top == "ocr" && lower.len() == 2;
                        top == "trash"
                            || is_protected_parent
                            || is_protected_paper_dir
                            || (lower.len() == 1 && top == "vault-manifest.json")
                            || (top == "backups"
                                && lower.get(1).map(String::as_str) == Some("legacy-conflicts"))
                            || (top == "ocr"
                                && lower
                                    .get(2)
                                    .map(|s| matches!(s.as_str(), "raw" | "canonical" | "json"))
                                    .unwrap_or(false))
                            || (top == "indexes"
                                && (last.starts_with("annotations.db")
                                    || (last.starts_with("paperforge.db")
                                        && !last.contains(".bak"))
                                    || (last.starts_with("embed.db") && !last.contains(".bak"))
                                    || last == "formal-library.json"))
                    };
                    let canon_eng = fs::canonicalize(&eng_p).ok();
                    let mut targets: Vec<(PathBuf, String, u64, String)> = Vec::new();
                    let mut pre_failed: u64 = 0;
                    let mut pre_errs: Vec<String> = Vec::new();
                    for rp in raw_paths {
                        let parts = split_rel(&rp);
                        if parts.is_empty() {
                            pre_failed += 1;
                            if pre_errs.len() < 10 {
                                pre_errs.push(format!("UNSAFE_PATH: empty path refused: {rp}"));
                            }
                            continue;
                        }
                        if is_protected_engine_rel(&parts) {
                            pre_failed += 1;
                            if pre_errs.len() < 10 {
                                pre_errs.push(format!(
                                    "UNSAFE_PATH: protected engine path refused: {rp}"
                                ));
                            }
                            continue;
                        }
                        let mut safe_ok = true;
                        let mut abs = eng_p.clone();
                        for part in &parts {
                            if Path::new(part)
                                .components()
                                .any(|c| !matches!(c, Component::Normal(_)))
                            {
                                safe_ok = false;
                                break;
                            }
                            abs = abs.join(part);
                            if let Ok(md) = fs::symlink_metadata(&abs) {
                                if is_reparse_or_symlink(&abs, &md) {
                                    safe_ok = false;
                                    break;
                                }
                            }
                        }
                        if !safe_ok {
                            pre_failed += 1;
                            if pre_errs.len() < 10 {
                                pre_errs.push(format!(
                                    "UNSAFE_PATH: symlink/reparse or invalid segment refused: {rp}"
                                ));
                            }
                            continue;
                        }
                        match (&canon_eng, fs::canonicalize(&abs)) {
                            (Some(ce), Ok(ca)) if ca != *ce && ca.starts_with(ce) => {
                                let Ok(rel_canon) = ca.strip_prefix(ce) else {
                                    pre_failed += 1;
                                    if pre_errs.len() < 10 {
                                        pre_errs.push(format!(
                                            "UNSAFE_PATH: failed to resolve relative path: {rp}"
                                        ));
                                    }
                                    continue;
                                };
                                let canon_parts: Vec<String> = rel_canon
                                    .components()
                                    .filter_map(|c| match c {
                                        Component::Normal(os) => {
                                            Some(os.to_string_lossy().into_owned())
                                        }
                                        _ => None,
                                    })
                                    .collect();
                                if canon_parts.is_empty() || is_protected_engine_rel(&canon_parts) {
                                    pre_failed += 1;
                                    if pre_errs.len() < 10 {
                                        pre_errs.push(format!(
                                            "UNSAFE_PATH: canonical target is protected: {rp}"
                                        ));
                                    }
                                    continue;
                                }
                                let top_lower = canon_parts[0].to_ascii_lowercase();
                                let pkey = if top_lower == "ocr" {
                                    canon_parts.get(1).cloned().unwrap_or_default()
                                } else {
                                    String::new()
                                };
                                let sz = dir_disk_bytes(&ca);
                                targets.push((ca, pkey, sz, canon_parts.join("/")));
                            }
                            _ => {
                                pre_failed += 1;
                                if pre_errs.len() < 10 {
                                    pre_errs.push(format!(
                                        "UNSAFE_PATH: path escapes engine root or does not exist: {rp}"
                                    ));
                                }
                            }
                        }
                    }
                    let q_in: Vec<(PathBuf, String, u64)> =
                        targets.iter().map(|(p, k, b, _)| (p.clone(), k.clone(), *b)).collect();
                    let (mv, fl, errs, _) = quarantine_into_batch(
                        &eng_p,
                        q_in,
                        "explorer_quarantine",
                        "other",
                        "资源管理器移入清理",
                        &cancel,
                        |df, tf, db, tb, cur, m, f| {
                            emit_prog(df, tf, db, tb, cur, m, f, 0, Vec::new());
                        },
                    );
                    moved_total = mv;
                    failed_total = fl + pre_failed;
                    errs_total = pre_errs;
                    for e in errs {
                        if errs_total.len() < 10 {
                            errs_total.push(e);
                        }
                    }
                    let moved_rels: Vec<String> = targets
                        .into_iter()
                        .filter(|(p, _, _, _)| !p.exists())
                        .map(|x| x.3)
                        .collect();
                    if !moved_rels.is_empty() {
                        let mut st = st_bg.lock_recover();
                        st.arena.remove_rel_paths_in_place(&moved_rels);
                        st.arena.rescan_subtree(&eng_p, "trash");
                    }
                }
                "trash_restore" => {
                    let group_id = req_clone.get("group_id").and_then(|v| v.as_str()).unwrap_or("");
                    let cat = req_clone.get("category").and_then(|v| v.as_str()).unwrap_or("");
                    let ids: HashSet<String> = req_clone
                        .get("trash_ids")
                        .and_then(|v| v.as_array())
                        .map(|arr| arr.iter().filter_map(|v| v.as_str().map(String::from)).collect())
                        .unwrap_or_default();
                    let collect_restore_items = |trash: &TrashIndex| -> Vec<TrashEntryItem> {
                        trash
                            .groups
                            .iter()
                            .flat_map(|g| g.items.iter())
                            .filter(|it| {
                                if !ids.is_empty() {
                                    ids.contains(&it.trash_id)
                                } else if !group_id.is_empty() {
                                    it.group_id == group_id
                                } else if !cat.is_empty() && cat != "all" {
                                    it.category == cat
                                } else {
                                    false
                                }
                            })
                            .cloned()
                            .collect()
                    };
                    let (mut items, was_scanning) = {
                        let st = st_bg.lock_recover();
                        (collect_restore_items(&st.trash), st.scanning)
                    };
                    if was_scanning || items.is_empty() {
                        let fresh = TrashIndex::scan(&eng_p);
                        items = collect_restore_items(&fresh);
                        let mut st = st_bg.lock_recover();
                        st.trash = fresh;
                    }
                    suppressor.begin_bulk("trash");
                    let (mv, fl, errs) = restore_entries(&eng_p, items, &cancel, |df, tf, db, tb, cur, m, f| {
                        emit_prog(df, tf, db, tb, cur, m, f, 0, Vec::new());
                    });
                    suppressor.end_bulk("trash");
                    moved_total = mv;
                    failed_total = fl;
                    errs_total = errs;
                    let mut st = st_bg.lock_recover();
                    st.arena = FsArena::scan_full(&eng_p);
                }
                "trash_purge" => {
                    let purge_all = req_clone.get("all").and_then(|v| v.as_bool()).unwrap_or(false);
                    let group_id = req_clone.get("group_id").and_then(|v| v.as_str()).unwrap_or("");
                    let cat = req_clone.get("category").and_then(|v| v.as_str()).unwrap_or("");
                    let ids: HashSet<String> = req_clone
                        .get("trash_ids")
                        .and_then(|v| v.as_array())
                        .map(|arr| arr.iter().filter_map(|v| v.as_str().map(String::from)).collect())
                        .unwrap_or_default();

                    let collect_purge_targets =
                        |trash: &TrashIndex| -> (Vec<PurgeTarget>, HashMap<String, HashSet<String>>) {
                            let mut out = Vec::new();
                            let mut bentries: HashMap<String, HashSet<String>> = HashMap::new();
                            for g in &trash.groups {
                                let match_group = purge_all
                                    || (!group_id.is_empty() && g.group_id == group_id)
                                    || (!cat.is_empty() && cat != "all" && g.category == cat);
                                if ids.is_empty() && match_group {
                                    if g.is_batch {
                                        if let Some(ref bdir) = g.batch_dir {
                                            out.push(PurgeTarget::BatchDir(
                                                bdir.clone(),
                                                g.total_bytes,
                                                g.display_name.clone(),
                                            ));
                                        }
                                    } else {
                                        for it in &g.items {
                                            if let Some(ref mdir) = it.manifest_dir {
                                                out.push(PurgeTarget::LegacyItem {
                                                    manifest_dir: mdir.clone(),
                                                    bytes: it.bytes,
                                                    label: it.display_name.clone(),
                                                });
                                            }
                                        }
                                    }
                                } else if !ids.is_empty() {
                                    for it in &g.items {
                                        if ids.contains(&it.trash_id) {
                                            if it.is_batch_entry {
                                                bentries
                                                    .entry(g.group_id.clone())
                                                    .or_default()
                                                    .insert(it.trash_id.clone());
                                            } else if let Some(ref mdir) = it.manifest_dir {
                                                out.push(PurgeTarget::LegacyItem {
                                                    manifest_dir: mdir.clone(),
                                                    bytes: it.bytes,
                                                    label: it.display_name.clone(),
                                                });
                                            }
                                        }
                                    }
                                }
                            }
                            (out, bentries)
                        };

                    let ((mut targets, mut batch_entries), was_scanning) = {
                        let st = st_bg.lock_recover();
                        (collect_purge_targets(&st.trash), st.scanning)
                    };
                    if was_scanning || (targets.is_empty() && batch_entries.is_empty()) {
                        let fresh = TrashIndex::scan(&eng_p);
                        let (t2, b2) = collect_purge_targets(&fresh);
                        targets = t2;
                        batch_entries = b2;
                        let mut st = st_bg.lock_recover();
                        st.trash = fresh;
                    }

                    suppressor.begin_bulk("trash");
                    let (mut mv, mut fl, mut freed, mut errs) =
                        crate::trash_engine::purge_targets_parallel(
                            &eng_p,
                            targets,
                            &cancel,
                            |df, tf, db, tb, cur, m, f| {
                                emit_prog(df, tf, db, tb, cur, m, f, 0, Vec::new());
                            },
                        );
                    for (bid, eids) in batch_entries {
                        let (bm, bf, bfreed, berrs) =
                            crate::trash_engine::purge_batch_entries(&eng_p, &bid, &eids);
                        mv += bm;
                        fl += bf;
                        freed += bfreed;
                        errs.extend(berrs);
                    }
                    suppressor.end_bulk("trash");
                    moved_total = mv;
                    failed_total = fl;
                    freed_total = freed;
                    errs_total = errs;
                    let mut st = st_bg.lock_recover();
                    st.arena.rescan_subtree(&eng_p, "trash");
                }
                "db_compact" => {
                    // Route through safe db_compact_native (write lock + VACUUM INTO + integrity/row-count parity + trash swap + rollback) (GAP-UPG-06).
                    emit_prog(0, 1, 0, 0, "paperforge.db", 0, 0, 0, Vec::new());
                    let force = req_clone
                        .get("force")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    let res = crate::storage_ops::db_compact_native(&vault_bg, true, force);
                    if res.get("applied").and_then(Value::as_bool) == Some(true) {
                        moved_total = 1;
                        let before_sz = res
                            .get("before")
                            .and_then(|b| b.get("size_bytes"))
                            .and_then(Value::as_u64)
                            .unwrap_or(0);
                        let after_sz = res
                            .get("after")
                            .and_then(|a| a.get("size_bytes"))
                            .and_then(Value::as_u64)
                            .unwrap_or(before_sz);
                        freed_total = before_sz.saturating_sub(after_sz);
                    } else {
                        let reason = res
                            .get("reason")
                            .and_then(Value::as_str)
                            .unwrap_or("compact_skipped");
                        if reason == "below_threshold" {
                            moved_total = 0;
                        } else {
                            failed_total = 1;
                            errs_total.push(reason.to_string());
                        }
                    }
                    let mut st = st_bg.lock_recover();
                    st.arena.rescan_subtree(&eng_p, "indexes");
                }
                _ => {}
            }

            // Refresh TrashIndex + DB + disk + save checkpoint + settle activity ONCE
            let new_trash = TrashIndex::scan(&eng_p);
            let disk = disk_space_stats(&eng_p);
            let final_status = if cancel.load(Ordering::Relaxed) {
                ActivityStatus::Cancelled
            } else if failed_total > 0 && moved_total == 0 {
                ActivityStatus::Failed
            } else {
                ActivityStatus::Succeeded
            };

            {
                let mut r = rec.lock_recover();
                r.progress.moved_count = moved_total;
                r.progress.failed_count = failed_total;
                r.progress.disk_freed_bytes = freed_total;
                r.progress.errors = errs_total;
                r.progress.done_files = r.progress.total_files.max(moved_total + failed_total);
                r.progress.done_bytes = r.progress.total_bytes;
            }
            let settled_payload = art_bg.finish_activity(&rec, final_status);

            let snap = {
                let mut st = st_bg.lock_recover();
                new_trash.save_checkpoint(&eng_p);
                st.trash = new_trash;
                if let Some((av, tot)) = disk {
                    st.disk_available = Some(av);
                    st.disk_total = Some(tot);
                }
                st.recompute_backups_from_arena();
                st.recompute_paper_storage_from_arena();
                let (db, papers, titles) =
                    read_db_and_papers(&vault_bg, &eng_p, lit_p.as_deref(), &st.arena);
                st.db_stats = db;
                st.papers = papers;
                st.paper_titles = titles;
                st.arena.save_checkpoint(&eng_p);
                st.revision += 1;
                let b = d_bg.has_exclusive_barrier(&vault_bg);
                st.snapshot_json(&art_bg, b.as_deref())
            };

            d_bg.emit_push("activity.settled", Some(&vkey), settled_payload.clone());
            d_bg.emit_push("storage.op.progress", Some(&vkey), settled_payload);
            d_bg.emit_push("storage.updated", Some(&vkey), snap.clone());
            d_bg.emit_push("vault.delta", Some(&vkey), snap);
        });

        json!({
            "ok": true,
            "job_id": job_id,
            "activity_id": job_id,
            "op": op,
            "status": "running",
        })
    }

    pub fn op_cancel(&self, vault: &Path, job_id: &str) -> Value {
        let vkey = vault.to_string_lossy();
        let cancelled = self.activity_runtime.cancel(job_id, Some(&vkey));
        json!({ "ok": true, "cancelled": cancelled })
    }

    pub fn op_status(&self, vault: &Path) -> Value {
        let vkey = vault.to_string_lossy();
        match self.activity_runtime.active_storage_op_json(Some(&vkey)) {
            Some(op) => json!({ "active": true, "op": op }),
            None => json!({ "active": false, "op": Value::Null }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn body_units_uses_paper_id_and_marks_searchable() {
        let dir = std::env::temp_dir().join(format!("pf-vw-db-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let idx_dir = dir.join(".paperforge").join("indexes");
        fs::create_dir_all(&idx_dir).unwrap();
        let db_path = idx_dir.join("paperforge.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE papers (zotero_key TEXT PRIMARY KEY, ocr_status TEXT, lifecycle TEXT, has_pdf INTEGER, pdf_path TEXT, title TEXT);
                 CREATE TABLE body_units (unit_id TEXT PRIMARY KEY, paper_id TEXT, text TEXT);
                 INSERT INTO papers VALUES ('K100', 'done', 'fulltext_ready', 1, '', 'Sample Rotator Cuff Study');
                 INSERT INTO body_units VALUES ('u1', 'K100', 'hello world');
                 INSERT INTO papers VALUES ('K200', 'done', 'fulltext_ready', 1, '', 'Empty OCR Study');",
            )
            .unwrap();
        }
        let arena = FsArena::scan_full(&dir.join(".paperforge"));
        let (_db, papers, titles) = read_db_and_papers(&dir, &dir.join(".paperforge"), None, &arena);
        assert_eq!(papers.get("K100").unwrap().ocr_state, "searchable");
        assert_eq!(papers.get("K100").unwrap().text_units, 1);
        assert_eq!(papers.get("K200").unwrap().ocr_state, "ocr_done_no_text_units");
        assert_eq!(titles.get("K100").unwrap(), "Sample Rotator Cuff Study");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn embed_db_units_mark_ocr_done_paper_searchable_in_vault_world() {
        let dir = std::env::temp_dir().join(format!("pf-vw-embed-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let idx_dir = dir.join(".paperforge").join("indexes");
        fs::create_dir_all(&idx_dir).unwrap();
        {
            let conn = Connection::open(idx_dir.join("paperforge.db")).unwrap();
            conn.execute_batch(
                "CREATE TABLE papers (zotero_key TEXT PRIMARY KEY, ocr_status TEXT, lifecycle TEXT, has_pdf INTEGER, pdf_path TEXT, title TEXT);
                 CREATE TABLE body_units (unit_id TEXT PRIMARY KEY, paper_id TEXT, text TEXT);
                 INSERT INTO papers VALUES ('K900', 'done', 'fulltext_ready', 1, '', 'Embed Only VW Study');",
            )
            .unwrap();
        }
        {
            let econn = Connection::open(idx_dir.join("embed.db")).unwrap();
            econn
                .execute_batch(
                    "CREATE TABLE units (unit_id TEXT PRIMARY KEY, doc_id TEXT, kind TEXT, dim INTEGER, vector BLOB);
                     INSERT INTO units VALUES ('u1', 'K900', 'body', 4, X'0102030405060708090A0B0C0D0E0F10');",
                )
                .unwrap();
        }
        let arena = FsArena::scan_full(&dir.join(".paperforge"));
        let (_db, papers, _titles) = read_db_and_papers(&dir, &dir.join(".paperforge"), None, &arena);
        let rec = papers.get("K900").unwrap();
        assert_eq!(rec.ocr_state, "searchable");
        assert_eq!(rec.embed_status, "indexed");
        assert_eq!(rec.text_units, 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn trash_move_blocks_case_insensitive_protected_paths_and_embed_db() {
        let dir = std::env::temp_dir().join(format!("pf-vw-protect-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let eng = dir.join(".paperforge");
        let idx = eng.join("indexes");
        fs::create_dir_all(&idx).unwrap();
        fs::write(idx.join("embed.db"), b"sqlite").unwrap();
        fs::write(idx.join("paperforge.db"), b"sqlite").unwrap();
        fs::create_dir_all(eng.join("backups").join("legacy-conflicts")).unwrap();

        let daemon = NativeControlDaemon::new(None, None);
        let art = daemon.activity_runtime().clone();
        let world = VaultWorldManager::new(art);
        let res = world.op_start(
            &dir,
            &json!({
                "action": "trash_move",
                "paths": [
                    "INDEXES/EMBED.DB",
                    "Indexes/PaperForge.db",
                    "Backups/Legacy-Conflicts",
                    "../escape.txt"
                ]
            }),
            &daemon,
        );
        assert_eq!(res["ok"], true, "{res}");
        // Wait briefly for the background op to settle
        let jid = res["job_id"].as_str().unwrap_or("").to_string();
        for _ in 0..80 {
            let snap = daemon.activity_runtime().list_json(None);
            let still_active = snap["active"]
                .as_array()
                .map(|a| a.iter().any(|x| x["id"].as_str() == Some(jid.as_str())))
                .unwrap_or(false);
            if !still_active {
                break;
            }
            thread::sleep(Duration::from_millis(25));
        }
        assert!(idx.join("embed.db").is_file(), "embed.db must remain protected");
        assert!(idx.join("paperforge.db").is_file(), "paperforge.db must remain protected");
        assert!(
            eng.join("backups").join("legacy-conflicts").is_dir(),
            "legacy-conflicts must remain protected"
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
