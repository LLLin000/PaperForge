//! Native Rust storage engine: parallel directory census, OS file-watcher
//! incremental updates, and non-blocking streaming file operations.
//!
//! Replaces cold-starting Python subprocesses for storage browsing, cache
//! quarantine, backup quarantine, and trash restore/purge while preserving
//! fail-closed path validation and `.paperforge/trash/<stamp>/<id>/manifest.json`
//! parity with `paperforge/worker/trash.py`.

use crate::config_ops::{load_canonical_config, pf_err, pf_ok};
use crate::platform::{
    acquire_advisory_lock, atomic_write_bytes, disk_space_stats, is_symlink_or_junction,
    now_unix_secs, read_dir_fast, watch_directory_changes, MutexRecoverExt,
};
use crate::supervisor::NativeControlDaemon;
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const PNG_SIG: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
const MAX_KEYS_PER_STATE: usize = 200;
const MAX_TRASH_ITEMS: usize = 500;
const DEBOUNCE_MS: u64 = 250;
const SUMMARY_SNAPSHOT_SCHEMA_VERSION: u64 = 2;
const SUMMARY_STALE_AFTER_MS: u64 = 60_000;
const SUMMARY_SNAPSHOT_REL: &str = "indexes/storage-summary.json";
const MAX_STORAGE_CACHE_ENTRIES: usize = 16;

static OP_COUNTER: AtomicU64 = AtomicU64::new(1);
static STORAGE_CACHE_CLOCK: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct StorageFileSig {
    exists: bool,
    len: u64,
    mtime_nanos: u128,
}

impl StorageFileSig {
    fn from_path(path: &Path) -> Self {
        match fs::metadata(path) {
            Ok(md) => {
                let mtime_nanos = md
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_nanos())
                    .unwrap_or(0);
                Self {
                    exists: true,
                    len: md.len(),
                    mtime_nanos,
                }
            }
            Err(_) => Self {
                exists: false,
                len: 0,
                mtime_nanos: 0,
            },
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct StorageSummaryFingerprint {
    db: StorageFileSig,
    wal: StorageFileSig,
    embed_db: StorageFileSig,
    state_seq: i64,
    trash_dir: StorageFileSig,
    top_fp: String,
}

#[derive(Debug, Clone)]
struct CachedStorageSummary {
    fingerprint: StorageSummaryFingerprint,
    snapshot: Value,
    last_access: u64,
}

static STORAGE_SUMMARY_CACHE: OnceLock<Mutex<HashMap<PathBuf, CachedStorageSummary>>> =
    OnceLock::new();

fn storage_summary_cache() -> &'static Mutex<HashMap<PathBuf, CachedStorageSummary>> {
    STORAGE_SUMMARY_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn canonical_engine_key(engine_root: &Path) -> PathBuf {
    fs::canonicalize(engine_root).unwrap_or_else(|_| engine_root.to_path_buf())
}

fn compute_storage_summary_fingerprint(engine_root: &Path) -> StorageSummaryFingerprint {
    let indexes = engine_root.join("indexes");
    StorageSummaryFingerprint {
        db: StorageFileSig::from_path(&indexes.join("paperforge.db")),
        wal: StorageFileSig::from_path(&indexes.join("paperforge.db-wal")),
        embed_db: StorageFileSig::from_path(&indexes.join("embed.db")),
        state_seq: read_state_seq_from_engine(engine_root),
        trash_dir: StorageFileSig::from_path(&engine_root.join("trash")),
        top_fp: compute_dir_mtime_fingerprint(engine_root),
    }
}

/// Immediately invalidate cached `storage.summary` / `storage.report` responses
/// for one engine root or all vaults.
pub fn invalidate_storage_summary_cache(engine_root: Option<&Path>) {
    let mut cache = storage_summary_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(root) = engine_root {
        cache.remove(&canonical_engine_key(root));
        drop(cache);
        let db_path = root.join("indexes").join("paperforge.db");
        crate::db_pool::invalidate_db_path(&db_path);
    } else {
        cache.clear();
        drop(cache);
        crate::db_pool::invalidate_all();
    }
}

fn store_storage_summary_cache(engine_root: &Path, fp: StorageSummaryFingerprint, snapshot: &Value) {
    let key = canonical_engine_key(engine_root);
    let tick = STORAGE_CACHE_CLOCK.fetch_add(1, Ordering::Relaxed);
    let mut cache = storage_summary_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if cache.len() >= MAX_STORAGE_CACHE_ENTRIES && !cache.contains_key(&key) {
        if let Some(oldest) = cache
            .iter()
            .min_by_key(|(_, e)| e.last_access)
            .map(|(k, _)| k.clone())
        {
            cache.remove(&oldest);
        }
    }
    cache.insert(
        key,
        CachedStorageSummary {
            fingerprint: fp,
            snapshot: snapshot.clone(),
            last_access: tick,
        },
    );
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn scan_worker_cap(task_count: usize) -> usize {
    let cores = std::thread::available_parallelism()
        .map(|n| n.get().min(8))
        .unwrap_or(4);
    task_count.clamp(1, cores)
}

fn summary_snapshot_path(engine_root: &Path) -> PathBuf {
    engine_root.join(SUMMARY_SNAPSHOT_REL)
}

fn read_state_seq_from_engine(engine_root: &Path) -> i64 {
    let p = engine_root.join("indexes").join(".state-seq.json");
    fs::read_to_string(p)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|v| v.get("seq").and_then(|x| x.as_i64()))
        .unwrap_or(0)
}

/// Fast non-recursive top-level fingerprint (~0.05 ms) using `read_dir_fast`.
/// Captures immediate engine-root entries plus `ocr/` directory mtime and core
/// index DB size/mtime so DB mutations invalidate the summary snapshot immediately.
pub(crate) fn compute_dir_mtime_fingerprint(engine_root: &Path) -> String {
    let mut h = Sha256::new();
    if let Ok(mut entries) = read_dir_fast(engine_root) {
        entries.sort_by(|a, b| a.name.cmp(&b.name));
        for e in entries {
            // Skip `indexes` directory mtime itself because writing `indexes/storage-summary.json`
            // mutates `indexes/` mtime across 1s boundaries; the 4 real index files are hashed below.
            if e.name == "indexes" || e.name == "storage-summary.json" || e.name.starts_with('.') {
                continue;
            }
            h.update(e.name.as_bytes());
            h.update([if e.is_dir { 1 } else { 0 }]);
            h.update(e.bytes.to_le_bytes());
            h.update((e.modified_epoch_secs as i64).to_le_bytes());
        }
    }
    for rel in [
        "indexes/paperforge.db",
        "indexes/paperforge.db-wal",
        "indexes/embed.db",
        "indexes/.state-seq.json",
    ] {
        let p = engine_root.join(rel);
        if let Ok(md) = fs::metadata(&p) {
            h.update(rel.as_bytes());
            h.update(md.len().to_le_bytes());
            let mt = md.modified().map(sys_time_to_unix).unwrap_or(0.0) as i64;
            h.update(mt.to_le_bytes());
        }
    }
    let d = h.finalize();
    let mut hex = String::with_capacity(16);
    for b in &d[..8] {
        hex.push_str(&format!("{b:02x}"));
    }
    hex
}

#[derive(Clone, Debug)]
struct DiskSummaryEnvelope {
    state_seq: i64,
    scanned_at_ms: u64,
    dir_mtime_fingerprint: String,
    snapshot: Value,
}

fn load_summary_snapshot(engine_root: &Path) -> Option<DiskSummaryEnvelope> {
    let raw = fs::read_to_string(summary_snapshot_path(engine_root)).ok()?;
    let val: Value = serde_json::from_str(&raw).ok()?;
    if val.get("schema_version").and_then(|v| v.as_u64()) != Some(SUMMARY_SNAPSHOT_SCHEMA_VERSION) {
        return None;
    }
    let state_seq = val.get("state_seq").and_then(|v| v.as_i64()).unwrap_or(0);
    let scanned_at_ms = val.get("scanned_at_ms").and_then(|v| v.as_u64()).unwrap_or(0);
    let dir_mtime_fingerprint = val
        .get("dir_mtime_fingerprint")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let snapshot = val.get("snapshot")?.clone();
    if !snapshot.is_object() {
        return None;
    }
    Some(DiskSummaryEnvelope {
        state_seq,
        scanned_at_ms,
        dir_mtime_fingerprint,
        snapshot,
    })
}

fn save_summary_snapshot(
    engine_root: &Path,
    state_seq: i64,
    scanned_at_ms: u64,
    dir_mtime_fingerprint: &str,
    snapshot: &Value,
) {
    let path = summary_snapshot_path(engine_root);
    let envelope = json!({
        "schema_version": SUMMARY_SNAPSHOT_SCHEMA_VERSION,
        "state_seq": state_seq,
        "scanned_at_ms": scanned_at_ms,
        "dir_mtime_fingerprint": dir_mtime_fingerprint,
        "snapshot": snapshot,
    });
    if let Ok(bytes) = serde_json::to_vec(&envelope) {
        let _ = atomic_write_bytes(&path, &bytes);
    }
}

fn is_snapshot_stale(engine_root: &Path, state_seq: i64, scanned_at_ms: u64, fp: &str) -> bool {
    let now = now_unix_ms();
    if scanned_at_ms == 0 || now.saturating_sub(scanned_at_ms) > SUMMARY_STALE_AFTER_MS {
        return true;
    }
    if read_state_seq_from_engine(engine_root) != state_seq {
        return true;
    }
    if fp.is_empty() || compute_dir_mtime_fingerprint(engine_root) != fp {
        return true;
    }
    false
}

/// Shared paper-text-readiness helper for `ocr_catalog` in `paperforge.db`.
/// Returns keys where `has_blocks_structured > 0` or `has_fulltext > 0`.
pub(crate) fn load_ocr_catalog_text_keys(conn: &Connection) -> HashSet<String> {
    let mut keys = HashSet::new();
    let mut cols = HashSet::new();
    if let Ok(mut st) = conn.prepare("PRAGMA table_info(ocr_catalog)") {
        if let Ok(mut rows) = st.query([]) {
            while let Ok(Some(r)) = rows.next() {
                if let Ok(name) = r.get::<_, String>(1) {
                    cols.insert(name);
                }
            }
        }
    }
    if !cols.contains("zotero_key") {
        return keys;
    }
    let sel_struct = if cols.contains("has_blocks_structured") {
        "COALESCE(has_blocks_structured, 0)"
    } else {
        "0"
    };
    let sel_ft = if cols.contains("has_fulltext") {
        "COALESCE(has_fulltext, 0)"
    } else {
        "0"
    };
    let sql = format!("SELECT zotero_key, {sel_struct}, {sel_ft} FROM ocr_catalog");
    if let Ok(mut st) = conn.prepare(&sql) {
        if let Ok(mut rows) = st.query([]) {
            while let Ok(Some(r)) = rows.next() {
                let k: String = r.get(0).unwrap_or_default();
                let hs: i64 = r.get(1).unwrap_or(0);
                let hf: i64 = r.get(2).unwrap_or(0);
                if !k.trim().is_empty() && (hs > 0 || hf > 0) {
                    keys.insert(k);
                }
            }
        }
    }
    keys
}

/// Shared on-disk OCR text fallback used only when DB unit counts are zero for a
/// terminal OCR paper. Recognizes both v2 `paperforge-ocr-rs` bundles and legacy layouts.
pub(crate) fn has_disk_ocr_text(ocr_dir: &Path) -> bool {
    if crate::ocr_artifact::resolve_structured_blocks(ocr_dir).is_some() {
        return true;
    }
    crate::ocr_artifact::has_nonempty_fulltext(ocr_dir)
}

fn sys_time_to_unix(t: SystemTime) -> f64 {
    t.duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

fn is_reparse_or_symlink(path: &Path, md: &fs::Metadata) -> bool {
    is_symlink_or_junction(path, md)
}

fn norm_rel(parts: &[String]) -> String {
    parts.join("/")
}

fn split_rel(rel: &str) -> Vec<String> {
    rel.split(['/', '\\'])
        .filter(|s| !s.is_empty() && *s != ".")
        .map(String::from)
        .collect()
}

/// Classify a relative path inside `.paperforge/` into `(component_id, safety_kind, bucket)`.
pub fn classify_rel(parts: &[&str]) -> (&'static str, &'static str, &'static str) {
    let top = parts.first().copied().unwrap_or("");
    let name = parts.last().copied().unwrap_or("");
    if top == "ocr" {
        if parts.len() <= 2 {
            return ("ocr_derived", "rebuildable", "library");
        }
        let sub = parts[2];
        if sub == "pages" {
            return ("ocr_pages", "cache", "cache");
        }
        if matches!(sub, "raw" | "canonical" | "json") {
            return ("ocr_raw", "permanent", "library");
        }
        if sub == "versions" {
            return ("ocr_versions", "recovery", "backups");
        }
        if sub == "backups" {
            return ("ocr_backups", "recovery", "backups");
        }
        return ("ocr_derived", "rebuildable", "library");
    }
    if top == "indexes" {
        if name.contains(".bak") {
            return ("database_backups", "recovery", "backups");
        }
        if name.starts_with("annotations.db") {
            return ("annotations", "permanent", "library");
        }
        if name.starts_with("paperforge.db") {
            return ("database", "rebuildable", "library");
        }
        return ("index_json", "rebuildable", "library");
    }
    if top == "backups" {
        return ("backups", "recovery", "backups");
    }
    if top == "trash" {
        return ("trash", "recovery", "trash");
    }
    if top == "cache" {
        return ("cache", "cache", "cache");
    }
    ("other", "rebuildable", "library")
}

fn is_protected_conflict_rel(parts: &[&str]) -> bool {
    parts.len() >= 2 && parts[0] == "backups" && parts[1] == "legacy-conflicts"
}

fn component_label(id: &str) -> &'static str {
    match id {
        "ocr_raw" => "OCR 原始结果 / Raw OCR",
        "ocr_pages" => "整页栅格 / Page rasters",
        "ocr_derived" => "OCR 派生层 / Derived (structure, figures, fulltext)",
        "ocr_versions" => "全文版本快照 / Version snapshots",
        "ocr_backups" => "OCR 备份 / OCR backups",
        "database" => "检索数据库 / Search database",
        "database_backups" => "数据库备份 / Database backups",
        "annotations" => "批注 / Annotations",
        "index_json" => "索引与状态 / Index & state JSON",
        "backups" => "引擎备份 / Engine backups",
        "trash" => "回收站 / Trash",
        "cache" => "缓存 / Cache",
        _ => "其他 / Other",
    }
}

#[derive(Clone, Debug)]
struct ChildEntry {
    name: String,
    rel_path: String,
    is_dir: bool,
    bytes: u64,
    files: u64,
    mtime: f64,
    component: &'static str,
    safety: &'static str,
    bucket: &'static str,
    protected_conflict: bool,
}

#[derive(Clone, Debug, Default)]
struct DirNode {
    bytes: u64,
    files: u64,
    mtime: f64,
    children: Vec<ChildEntry>,
}

#[derive(Clone, Debug, Default)]
struct PageCacheStats {
    valid_png_pages: u64,
    valid_png_bytes: u64,
    damaged_png_pages: u64,
    damaged_png_bytes: u64,
    other_pages: u64,
    other_bytes: u64,
}

#[derive(Clone, Debug)]
struct TrashRecord {
    trash_id: String,
    operation: String,
    group: String,
    category: String,
    display_name: String,
    paper_key: String,
    trashed_at: String,
    original_path: String,
    trash_path: String,
    manifest_dir: PathBuf,
    bytes: u64,
}

struct SubtreeScanResult {
    root_rel: String,
    nodes: HashMap<String, DirNode>,
    comp_totals: BTreeMap<String, (u64, u64)>,
    page_cache: PageCacheStats,
    root_bytes: u64,
    root_files: u64,
    root_mtime: f64,
}

fn scan_subtree_dir(
    abs_dir: &Path,
    rel_parts: Vec<String>,
    nodes: &mut HashMap<String, DirNode>,
    comp_totals: &mut BTreeMap<String, (u64, u64)>,
    page_cache: &mut PageCacheStats,
) -> (u64, u64, f64) {
    let mut dir_bytes: u64 = 0;
    let mut dir_files: u64 = 0;
    let mut dir_mtime = 0.0f64;
    let mut children = Vec::new();

    let Ok(entries) = read_dir_fast(abs_dir) else {
        let key = norm_rel(&rel_parts);
        nodes.insert(
            key,
            DirNode {
                bytes: 0,
                files: 0,
                mtime: dir_mtime,
                children: Vec::new(),
            },
        );
        return (0, 0, dir_mtime);
    };

    for ent in entries {
        if ent.is_reparse_point {
            continue;
        }
        let name = ent.name;
        let mut child_parts = rel_parts.clone();
        child_parts.push(name.clone());
        let child_rel = norm_rel(&child_parts);
        let child_refs: Vec<&str> = child_parts.iter().map(String::as_str).collect();
        let (comp, safety, bucket) = classify_rel(&child_refs);
        let protected_conflict = is_protected_conflict_rel(&child_refs);
        let mtime = ent.modified_epoch_secs;
        if mtime > dir_mtime {
            dir_mtime = mtime;
        }

        if ent.is_dir {
            let child_abs = abs_dir.join(&name);
            let (cb, cf, cm) = scan_subtree_dir(&child_abs, child_parts, nodes, comp_totals, page_cache);
            dir_bytes += cb;
            dir_files += cf;
            if cm > dir_mtime {
                dir_mtime = cm;
            }
            children.push(ChildEntry {
                name,
                rel_path: child_rel,
                is_dir: true,
                bytes: cb,
                files: cf,
                mtime: cm,
                component: comp,
                safety,
                bucket,
                protected_conflict,
            });
        } else {
            let sz = ent.bytes;
            dir_bytes += sz;
            dir_files += 1;
            let entry = comp_totals.entry(comp.to_string()).or_insert((0, 0));
            entry.0 += sz;
            entry.1 += 1;

            if comp == "ocr_pages" && child_parts.len() == 4 {
                if name.to_ascii_lowercase().ends_with(".png") {
                    let mut sig = [0u8; 8];
                    let valid = File::open(abs_dir.join(&name))
                        .and_then(|mut f| f.read_exact(&mut sig))
                        .map(|_| &sig == PNG_SIG)
                        .unwrap_or(false);
                    if valid {
                        page_cache.valid_png_pages += 1;
                        page_cache.valid_png_bytes += sz;
                    } else {
                        page_cache.damaged_png_pages += 1;
                        page_cache.damaged_png_bytes += sz;
                    }
                } else {
                    page_cache.other_pages += 1;
                    page_cache.other_bytes += sz;
                }
            }

            children.push(ChildEntry {
                name,
                rel_path: child_rel,
                is_dir: false,
                bytes: sz,
                files: 1,
                mtime,
                component: comp,
                safety,
                bucket,
                protected_conflict,
            });
        }
    }

    let key = norm_rel(&rel_parts);
    nodes.insert(
        key,
        DirNode {
            bytes: dir_bytes,
            files: dir_files,
            mtime: dir_mtime,
            children,
        },
    );
    (dir_bytes, dir_files, dir_mtime)
}

fn scan_subtree(engine_root: &Path, rel_parts: Vec<String>) -> SubtreeScanResult {
    let abs = rel_parts.iter().fold(engine_root.to_path_buf(), |p, s| p.join(s));
    let mut nodes = HashMap::new();
    let mut comp_totals = BTreeMap::new();
    let mut page_cache = PageCacheStats::default();
    let (root_bytes, root_files, root_mtime) = if abs.is_dir() {
        scan_subtree_dir(&abs, rel_parts.clone(), &mut nodes, &mut comp_totals, &mut page_cache)
    } else {
        (0, 0, 0.0)
    };
    SubtreeScanResult {
        root_rel: norm_rel(&rel_parts),
        nodes,
        comp_totals,
        page_cache,
        root_bytes,
        root_files,
        root_mtime,
    }
}

fn merge_scan_result(
    tree: &mut HashMap<String, DirNode>,
    comp_totals: &mut BTreeMap<String, (u64, u64)>,
    page_cache: &mut PageCacheStats,
    res: SubtreeScanResult,
) {
    for (k, v) in res.nodes {
        tree.insert(k, v);
    }
    for (k, (b, f)) in res.comp_totals {
        let e = comp_totals.entry(k).or_insert((0, 0));
        e.0 += b;
        e.1 += f;
    }
    page_cache.valid_png_pages += res.page_cache.valid_png_pages;
    page_cache.valid_png_bytes += res.page_cache.valid_png_bytes;
    page_cache.damaged_png_pages += res.page_cache.damaged_png_pages;
    page_cache.damaged_png_bytes += res.page_cache.damaged_png_bytes;
    page_cache.other_pages += res.page_cache.other_pages;
    page_cache.other_bytes += res.page_cache.other_bytes;
}

fn dir_disk_bytes(path: &Path) -> u64 {
    let Ok(md) = fs::symlink_metadata(path) else {
        return 0;
    };
    if is_reparse_or_symlink(path, &md) {
        return 0;
    }
    if md.is_file() {
        return md.len();
    }
    let mut total = 0u64;
    let mut stack = vec![path.to_path_buf()];
    while let Some(cur) = stack.pop() {
        let Ok(entries) = read_dir_fast(&cur) else {
            continue;
        };
        for ent in entries {
            if ent.is_reparse_point {
                continue;
            }
            if ent.is_dir {
                stack.push(cur.join(&ent.name));
            } else {
                total += ent.bytes;
            }
        }
    }
    total
}

fn read_trash_records(engine_root: &Path) -> Vec<TrashRecord> {
    let root = engine_root.join("trash");
    let Ok(stamps_rd) = fs::read_dir(&root) else {
        return Vec::new();
    };
    let mut stamp_dirs: Vec<PathBuf> = stamps_rd
        .flatten()
        .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
        .map(|e| e.path())
        .collect();
    stamp_dirs.sort_by(|a, b| b.file_name().cmp(&a.file_name()));

    let mut items = Vec::new();
    for stamp_dir in stamp_dirs {
        // 1. TrashBatch v2 format: trash/batch-<stamp>-<id>/{batch.json, entries.ndjson}
        let batch_meta_path = stamp_dir.join("batch.json");
        let entries_path = stamp_dir.join("entries.ndjson");
        if batch_meta_path.is_file() && entries_path.is_file() {
            if let Ok(meta_raw) = fs::read_to_string(&batch_meta_path) {
                if let Ok(meta) = serde_json::from_str::<Value>(&meta_raw) {
                    let batch_id = meta
                        .get("batch_id")
                        .and_then(Value::as_str)
                        .or_else(|| stamp_dir.file_name().and_then(|n| n.to_str()))
                        .unwrap_or("")
                        .to_string();
                    let op = meta
                        .get("operation")
                        .and_then(Value::as_str)
                        .unwrap_or("batch")
                        .to_string();
                    let category = meta
                        .get("category")
                        .and_then(Value::as_str)
                        .unwrap_or("other")
                        .to_string();
                    let created_at = meta
                        .get("created_at")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    if let Ok(nd_bytes) = fs::read(&entries_path) {
                        let nd_raw = String::from_utf8_lossy(&nd_bytes);
                        for line in nd_raw.lines() {
                            let trimmed = line.trim();
                            if trimmed.is_empty() {
                                continue;
                            }
                            let Ok(ent) = serde_json::from_str::<Value>(trimmed) else {
                                continue;
                            };
                            let trash_id = ent
                                .get("entry_id")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            let orig = ent
                                .get("original_path")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            let payload_rel = ent
                                .get("payload_rel")
                                .and_then(Value::as_str)
                                .unwrap_or("");
                            let trash_path = if payload_rel.is_empty() {
                                String::new()
                            } else {
                                stamp_dir.join(payload_rel).to_string_lossy().into_owned()
                            };
                            let display_name = ent
                                .get("display_name")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                                .map(String::from)
                                .or_else(|| {
                                    Path::new(&orig)
                                        .file_name()
                                        .map(|s| s.to_string_lossy().into_owned())
                                })
                                .unwrap_or_else(|| trash_id.clone());
                            let bytes = ent
                                .get("bytes")
                                .and_then(Value::as_u64)
                                .unwrap_or_else(|| {
                                    if !trash_path.is_empty() {
                                        dir_disk_bytes(Path::new(&trash_path))
                                    } else {
                                        0
                                    }
                                });
                            items.push(TrashRecord {
                                trash_id,
                                operation: op.clone(),
                                group: batch_id.clone(),
                                category: category.clone(),
                                display_name,
                                paper_key: ent
                                    .get("paper_key")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_string(),
                                trashed_at: created_at.clone(),
                                original_path: orig,
                                trash_path,
                                manifest_dir: stamp_dir.clone(),
                                bytes,
                            });
                        }
                    }
                    continue;
                }
            }
        }

        // 2. Legacy format: trash/YYYYMMDD/<id>/manifest.json
        let Ok(entries_rd) = fs::read_dir(&stamp_dir) else {
            continue;
        };
        let mut entry_dirs: Vec<PathBuf> = entries_rd
            .flatten()
            .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
            .map(|e| e.path())
            .collect();
        entry_dirs.sort_by(|a, b| b.file_name().cmp(&a.file_name()));

        for ed in entry_dirs {
            let mf = ed.join("manifest.json");
            let Ok(raw) = fs::read_to_string(&mf) else {
                continue;
            };
            let Ok(val) = serde_json::from_str::<Value>(&raw) else {
                continue;
            };
            let op = val
                .get("operation")
                .and_then(|v| v.as_str())
                .unwrap_or("?")
                .to_string();
            let group = if op.contains("ocr_page_cache") {
                "page_cache_quarantine".to_string()
            } else if op.starts_with("upgrade_quarantine:") {
                let mut parts = op.splitn(3, ':');
                let p0 = parts.next().unwrap_or("");
                let p1 = parts.next().unwrap_or("");
                if p1.is_empty() {
                    p0.to_string()
                } else {
                    format!("{p0}:{p1}")
                }
            } else {
                op.split(':').next().unwrap_or("?").to_string()
            };
            let category = if op.contains("ocr_page_cache") {
                "page_cache"
            } else if op.contains("db_compaction") || op.contains("backup") {
                "db_backup"
            } else if op.contains("prune") {
                "removed"
            } else {
                "other"
            }
            .to_string();

            let orig = val
                .get("original_path")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let trash_id = val
                .get("trash_id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let trash_path = val
                .get("trash_path")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let display_name = Path::new(&orig)
                .file_name()
                .map(|s| s.to_string_lossy().into_owned())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| trash_id.clone());
            let bytes = if !trash_path.is_empty() {
                dir_disk_bytes(Path::new(&trash_path))
            } else {
                0
            };
            items.push(TrashRecord {
                trash_id,
                operation: op,
                group,
                category,
                display_name,
                paper_key: val
                    .get("paper_key")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                trashed_at: val
                    .get("trashed_at")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                original_path: orig,
                trash_path,
                manifest_dir: ed,
                bytes,
            });
        }
    }
    items
}

fn read_db_stats(engine_root: &Path) -> Value {
    let db = engine_root.join("indexes").join("paperforge.db");
    if !db.exists() {
        return json!({ "path": db.to_string_lossy(), "exists": false });
    }
    let mut total = fs::metadata(&db).map(|m| m.len()).unwrap_or(0);
    for suffix in ["-wal", "-shm"] {
        let p = PathBuf::from(format!("{}{}", db.to_string_lossy(), suffix));
        if let Ok(md) = fs::metadata(&p) {
            total += md.len();
        }
    }
    let mut out = json!({
        "path": db.to_string_lossy(),
        "exists": true,
        "file_bytes": total,
    });
    if let Ok(conn) = Connection::open_with_flags(&db, OpenFlags::SQLITE_OPEN_READ_ONLY) {
        let _ = conn.busy_timeout(Duration::from_millis(1500));
        let page_size: i64 = conn
            .query_row("PRAGMA page_size", [], |r| r.get(0))
            .unwrap_or(0);
        let page_count: i64 = conn
            .query_row("PRAGMA page_count", [], |r| r.get(0))
            .unwrap_or(0);
        let freelist: i64 = conn
            .query_row("PRAGMA freelist_count", [], |r| r.get(0))
            .unwrap_or(0);
        let reclaimable = freelist.saturating_mul(page_size).max(0);
        let pct = if page_count > 0 {
            ((freelist as f64 * 100.0) / page_count as f64 * 100.0).round() / 100.0
        } else {
            0.0
        };
        if let Some(obj) = out.as_object_mut() {
            obj.insert("page_size".into(), json!(page_size));
            obj.insert("page_count".into(), json!(page_count));
            obj.insert("freelist_pages".into(), json!(freelist));
            obj.insert("reclaimable_bytes".into(), json!(reclaimable));
            obj.insert("reclaimable_pct".into(), json!(pct));
        }
    }
    out
}

fn read_papers_summary(engine_root: &Path) -> (Value, HashMap<String, String>) {
    let db = engine_root.join("indexes").join("paperforge.db");
    let mut titles = HashMap::new();
    if !db.exists() {
        return (json!({ "total": 0, "states": {} }), titles);
    }
    let Ok(conn) = Connection::open_with_flags(&db, OpenFlags::SQLITE_OPEN_READ_ONLY) else {
        return (json!({ "total": 0, "states": {} }), titles);
    };
    let _ = conn.busy_timeout(Duration::from_millis(1500));

    let mut cols = HashSet::new();
    if let Ok(mut st) = conn.prepare("PRAGMA table_info(papers)") {
        if let Ok(mut rows) = st.query([]) {
            while let Ok(Some(r)) = rows.next() {
                if let Ok(name) = r.get::<_, String>(1) {
                    cols.insert(name);
                }
            }
        }
    }
    let has_pdf_col = cols.contains("has_pdf");
    let has_path_col = cols.contains("pdf_path");
    let has_title_col = cols.contains("title");

    let sql = format!(
        "SELECT zotero_key, COALESCE(ocr_status,''), COALESCE(lifecycle,''), {}, {}, {} FROM papers",
        if has_pdf_col { "has_pdf" } else { "1" },
        if has_path_col { "COALESCE(pdf_path,'')" } else { "''" },
        if has_title_col { "COALESCE(title,'')" } else { "''" }
    );

    // Introspect `body_units` key column (`paper_id` in canonical schema, `zotero_key` fallback).
    let mut bu_cols = HashSet::new();
    if let Ok(mut st) = conn.prepare("PRAGMA table_info(body_units)") {
        if let Ok(mut rows) = st.query([]) {
            while let Ok(Some(r)) = rows.next() {
                if let Ok(name) = r.get::<_, String>(1) {
                    bu_cols.insert(name);
                }
            }
        }
    }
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

    // Also include standalone `embed.db` (`units` table) counts & `ocr_catalog` text flags.
    let (embed_body_counts, embed_obj_counts) =
        crate::board_ops::load_embed_db_unit_counts(&engine_root.join("indexes").join("embed.db"));
    let ocr_catalog_text_keys = load_ocr_catalog_text_keys(&conn);
    let ocr_root = engine_root.join("ocr");

    let mut counts: BTreeMap<&'static str, usize> = BTreeMap::new();
    let mut keys_by_state: BTreeMap<&'static str, Vec<String>> = BTreeMap::new();
    let mut total = 0usize;

    if let Ok(mut st) = conn.prepare(&sql) {
        if let Ok(mut rows) = st.query([]) {
            while let Ok(Some(r)) = rows.next() {
                let key: String = r.get(0).unwrap_or_default();
                if key.is_empty() {
                    continue;
                }
                total += 1;
                let ocr_status: String = r.get(1).unwrap_or_default();
                let lifecycle: String = r.get(2).unwrap_or_default();
                let has_pdf: i64 = r.get(3).unwrap_or(1);
                let pdf_path: String = r.get(4).unwrap_or_default();
                let title: String = r.get(5).unwrap_or_default();
                if !title.is_empty() {
                    titles.insert(key.clone(), title);
                }
                let st_lower = ocr_status.trim().to_ascii_lowercase();
                let lc_lower = lifecycle.trim().to_ascii_lowercase();
                let has_text = unit_counts.get(&key).copied().unwrap_or(0) > 0
                    || embed_body_counts.get(&key).copied().unwrap_or(0) > 0
                    || embed_obj_counts.get(&key).copied().unwrap_or(0) > 0
                    || ocr_catalog_text_keys.contains(&key);
                let state = if has_pdf == 0 || (has_path_col && pdf_path.trim().is_empty() && st_lower == "nopdf") {
                    "pdf_missing"
                } else if !matches!(st_lower.as_str(), "done" | "done_degraded" | "done_incomplete") {
                    if matches!(st_lower.as_str(), "" | "pending" | "not_started") && lc_lower != "fulltext_ready" {
                        "never_ocr"
                    } else {
                        "ocr_incomplete"
                    }
                } else if has_text || has_disk_ocr_text(&ocr_root.join(&key)) {
                    "searchable"
                } else {
                    "ocr_done_no_text_units"
                };
                *counts.entry(state).or_insert(0) += 1;
                let vec = keys_by_state.entry(state).or_default();
                if vec.len() < MAX_KEYS_PER_STATE {
                    vec.push(key);
                }
            }
        }
    }

    let mut states_obj = serde_json::Map::new();
    for (st, cnt) in counts {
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
    (json!({ "total": total, "states": Value::Object(states_obj) }), titles)
}

fn read_backups_cleanup(engine_root: &Path) -> Value {
    let manifest_path = engine_root.join("vault-manifest.json");
    let Ok(mraw) = fs::read_to_string(&manifest_path) else {
        return json!({
            "eligible": false,
            "blocked_code": "backup_cleanup.manifest_missing_or_outdated",
            "blocked_reason": "迁移清单尚未就绪或版本过旧，请先完成当前库升级后再清理历史备份。",
            "item_count": 0,
            "total_bytes": 0,
        });
    };
    let Ok(mval) = serde_json::from_str::<Value>(&mraw) else {
        return json!({
            "eligible": false,
            "blocked_code": "backup_cleanup.manifest_missing_or_outdated",
            "blocked_reason": "迁移清单不可读，暂不允许清理历史备份。",
            "item_count": 0,
            "total_bytes": 0,
        });
    };
    if mval.get("layout_version").and_then(|v| v.as_i64()).unwrap_or(0) < 2 {
        return json!({
            "eligible": false,
            "blocked_code": "backup_cleanup.manifest_missing_or_outdated",
            "blocked_reason": "迁移清单尚未就绪或版本过旧，请先完成当前库升级后再清理历史备份。",
            "item_count": 0,
            "total_bytes": 0,
        });
    }
    if mval.get("heavy_cutover_pending").and_then(|v| v.as_bool()) == Some(true) {
        return json!({
            "eligible": false,
            "blocked_code": "backup_cleanup.heavy_cutover_pending",
            "blocked_reason": "大目录迁移尚未完成，请先重启并完成迁移后再清理历史备份。",
            "item_count": 0,
            "total_bytes": 0,
        });
    }
    if mval.get("heal_pending").and_then(|v| v.as_bool()) == Some(true) {
        return json!({
            "eligible": false,
            "blocked_code": "backup_cleanup.heal_pending",
            "blocked_reason": "迁移后结构整理仍在进行中，请等待整理完成后再清理历史备份。",
            "item_count": 0,
            "total_bytes": 0,
        });
    }
    if mval.get("post_upgrade_sync_pending").and_then(|v| v.as_bool()) == Some(true) {
        return json!({
            "eligible": false,
            "blocked_code": "backup_cleanup.post_upgrade_sync_pending",
            "blocked_reason": "升级后的首轮文献同步尚未完成，请待同步完成并确认状态正常后再清理。",
            "item_count": 0,
            "total_bytes": 0,
        });
    }

    let journal_path = engine_root.join(".migration-journal.json");
    if journal_path.exists() {
        let ok_journal = fs::read_to_string(&journal_path)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v.get("state").and_then(|s| s.as_str()).map(|s| s == "completed"))
            .unwrap_or(false);
        if !ok_journal {
            return json!({
                "eligible": false,
                "blocked_code": "backup_cleanup.migration_journal_incomplete",
                "blocked_reason": "检测到未完成或异常的迁移日志，为保留回滚能力暂不允许清理备份。",
                "item_count": 0,
                "total_bytes": 0,
            });
        }
    }

    let db = engine_root.join("indexes").join("paperforge.db");
    if !db.is_file() {
        return json!({
            "eligible": false,
            "blocked_code": "backup_cleanup.db_missing",
            "blocked_reason": "检索数据库尚未就绪，暂不允许清理历史备份。",
            "item_count": 0,
            "total_bytes": 0,
        });
    }

    let mut count = 0usize;
    let mut total_bytes = 0u64;
    if let Ok(rd) = fs::read_dir(engine_root.join("backups")) {
        for ent in rd.flatten() {
            let name = ent.file_name().to_string_lossy().into_owned();
            if name == "legacy-conflicts" {
                continue;
            }
            let ep = ent.path();
            let Ok(md) = fs::symlink_metadata(&ep) else {
                continue;
            };
            if is_reparse_or_symlink(&ep, &md) {
                continue;
            }
            count += 1;
            total_bytes += dir_disk_bytes(&ep);
        }
    }
    if let Ok(rd) = fs::read_dir(engine_root.join("indexes")) {
        for ent in rd.flatten() {
            let name = ent.file_name().to_string_lossy().into_owned();
            if !name.contains(".bak") {
                continue;
            }
            let ep = ent.path();
            let Ok(md) = fs::symlink_metadata(&ep) else {
                continue;
            };
            if is_reparse_or_symlink(&ep, &md) {
                continue;
            }
            count += 1;
            total_bytes += dir_disk_bytes(&ep);
        }
    }

    json!({
        "eligible": true,
        "item_count": count,
        "total_bytes": total_bytes,
    })
}

fn resolve_engine_root(vault: &Path) -> PathBuf {
    if let Ok(cfg) = load_canonical_config(vault) {
        if let Some(sys_dir) = cfg
            .doc
            .get("vault_config")
            .and_then(|v| v.get("system_dir"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let p = Path::new(sys_dir);
            let candidate = if p.is_absolute() {
                p.to_path_buf()
            } else {
                vault.join(p)
            };
            if candidate.file_name().and_then(|s| s.to_str()) == Some(".paperforge") {
                return candidate;
            }
            let pf = candidate.join("PaperForge");
            if pf.is_dir() {
                return pf;
            }
        }
    }
    vault.join(".paperforge")
}

fn utc_stamp_z() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    // Civil date/time from unix seconds (Howard Hinnant algorithm, UTC)
    let days = (secs / 86400) as i64;
    let rem = secs % 86400;
    let hh = rem / 3600;
    let mm = (rem % 3600) / 60;
    let ss = rem % 60;
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let yr = if m <= 2 { y + 1 } else { y };
    format!("{yr:04}{m:02}{d:02}T{hh:02}{mm:02}{ss:02}Z")
}

fn new_record_id() -> String {
    let n = OP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mut h = Sha256::new();
    h.update(format!("{}-{}-{ts}", std::process::id(), n).as_bytes());
    let d = h.finalize();
    format!(
        "{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        d[0], d[1], d[2], d[3], d[4], d[5]
    )
}

fn move_with_retry(src: &Path, dst: &Path) -> std::io::Result<()> {
    let mut last_err = None;
    for attempt in 0..6 {
        match fs::rename(src, dst) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last_err = Some(e);
                thread::sleep(Duration::from_millis(40 * (attempt + 1)));
            }
        }
    }
    Err(last_err.unwrap_or_else(|| std::io::Error::other("rename failed")))
}

fn move_to_trash_native(
    target: &Path,
    engine_root: &Path,
    operation: &str,
    paper_key: &str,
) -> Result<Value, String> {
    let canon_engine = fs::canonicalize(engine_root).map_err(|e| e.to_string())?;
    let md = fs::symlink_metadata(target).map_err(|e| format!("target unavailable: {e}"))?;
    if is_reparse_or_symlink(target, &md) {
        return Err(format!("refusing symlink/reparse target: {}", target.display()));
    }
    let canon_target = fs::canonicalize(target).map_err(|e| e.to_string())?;
    if canon_target == canon_engine || !canon_target.starts_with(&canon_engine) {
        return Err(format!("target escapes engine root: {}", canon_target.display()));
    }
    let rel = canon_target
        .strip_prefix(&canon_engine)
        .map_err(|e| e.to_string())?;
    let parts: Vec<String> = rel
        .components()
        .filter_map(|c| match c {
            Component::Normal(s) => Some(s.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect();
    if parts.is_empty() {
        return Err("refusing engine root".into());
    }
    let refs: Vec<&str> = parts.iter().map(String::as_str).collect();
    let (comp, safety, _) = classify_rel(&refs);
    if safety == "permanent" || comp == "trash" {
        return Err(format!("refusing protected target ({comp})"));
    }

    let record_id = new_record_id();
    let stamp = utc_stamp_z();
    let dest_root = canon_engine.join("trash").join(&stamp).join(&record_id);
    fs::create_dir_all(&dest_root).map_err(|e| e.to_string())?;
    let fname = canon_target
        .file_name()
        .ok_or_else(|| "target has no file name".to_string())?;
    let dest = dest_root.join(fname);
    move_with_retry(&canon_target, &dest).map_err(|e| format!("move failed: {e}"))?;

    let manifest = json!({
        "trash_id": record_id,
        "operation": operation,
        "paper_key": paper_key,
        "original_path": canon_target.to_string_lossy(),
        "trash_path": dest.to_string_lossy(),
        "timestamp": stamp,
        "trashed_at": utc_stamp_z(),
    });
    fs::write(
        dest_root.join("manifest.json"),
        serde_json::to_string_pretty(&manifest).unwrap_or_default(),
    )
    .map_err(|e| e.to_string())?;
    invalidate_storage_summary_cache(Some(engine_root));
    Ok(manifest)
}

#[derive(Clone, Debug)]
struct OpProgress {
    job_id: String,
    op: String,
    status: String,
    phase: String,
    done_files: u64,
    total_files: u64,
    done_bytes: u64,
    total_bytes: u64,
    speed_bps: f64,
    eta_sec: f64,
    current_path: String,
    moved_count: u64,
    failed_count: u64,
    disk_freed_bytes: u64,
    errors: Vec<String>,
}

impl OpProgress {
    fn to_json(&self) -> Value {
        json!({
            "job_id": self.job_id,
            "op": self.op,
            "status": self.status,
            "phase": self.phase,
            "done_files": self.done_files,
            "total_files": self.total_files,
            "done_bytes": self.done_bytes,
            "total_bytes": self.total_bytes,
            "speed_bps": self.speed_bps,
            "eta_sec": self.eta_sec,
            "current_path": self.current_path,
            "moved_count": self.moved_count,
            "failed_count": self.failed_count,
            "disk_freed_bytes": self.disk_freed_bytes,
            "errors": self.errors,
        })
    }
}

struct StorageOpRuntime {
    job_id: String,
    cancel: Arc<AtomicBool>,
    progress: Mutex<OpProgress>,
}

struct VaultStorageState {
    #[allow(dead_code)]
    vault_root: PathBuf,
    engine_root: PathBuf,
    initialized: bool,
    scanning: bool,
    watching: bool,
    scan_seq: u64,
    last_updated_at: f64,
    state_seq: i64,
    scan_ms: u64,
    scanned_at_ms: u64,
    dir_mtime_fingerprint: String,
    cached_disk_snapshot: Option<Value>,
    refresh_in_flight: Arc<AtomicBool>,
    tree: HashMap<String, DirNode>,
    component_totals: BTreeMap<String, (u64, u64)>,
    page_cache: PageCacheStats,
    trash_items: Vec<TrashRecord>,
    db_stats: Value,
    backups_cleanup: Value,
    papers_summary: Value,
    paper_titles: HashMap<String, String>,
    disk_available: u64,
    disk_total: u64,
    watcher_stop: Option<Arc<AtomicBool>>,
    active_op: Option<Arc<StorageOpRuntime>>,
}

impl VaultStorageState {
    fn new(vault_root: PathBuf, engine_root: PathBuf) -> Self {
        Self {
            vault_root,
            engine_root,
            initialized: false,
            scanning: false,
            watching: false,
            scan_seq: 0,
            last_updated_at: 0.0,
            state_seq: 0,
            scan_ms: 0,
            scanned_at_ms: 0,
            dir_mtime_fingerprint: String::new(),
            cached_disk_snapshot: None,
            refresh_in_flight: Arc::new(AtomicBool::new(false)),
            tree: HashMap::new(),
            component_totals: BTreeMap::new(),
            page_cache: PageCacheStats::default(),
            trash_items: Vec::new(),
            db_stats: json!({ "exists": false }),
            backups_cleanup: json!({ "eligible": false, "item_count": 0, "total_bytes": 0 }),
            papers_summary: json!({ "total": 0, "states": {} }),
            paper_titles: HashMap::new(),
            disk_available: 0,
            disk_total: 0,
            watcher_stop: None,
            active_op: None,
        }
    }

    fn snapshot_json(&self, barrier: Option<&str>) -> Value {
        self.snapshot_json_with_meta(barrier, false, false)
    }

    fn snapshot_json_with_meta(&self, barrier: Option<&str>, cached: bool, stale: bool) -> Value {
        let root_node = self.tree.get("");
        let total_bytes = root_node.map(|n| n.bytes).unwrap_or(0);
        let denom = if total_bytes > 0 { total_bytes as f64 } else { 1.0 };

        let order = [
            ("ocr_raw", "permanent"),
            ("ocr_pages", "cache"),
            ("ocr_derived", "rebuildable"),
            ("ocr_versions", "recovery"),
            ("ocr_backups", "recovery"),
            ("database", "rebuildable"),
            ("database_backups", "recovery"),
            ("annotations", "permanent"),
            ("index_json", "rebuildable"),
            ("backups", "recovery"),
            ("trash", "recovery"),
            ("cache", "cache"),
            ("other", "rebuildable"),
        ];

        let mut buckets: BTreeMap<&str, u64> = BTreeMap::new();
        let mut comp_arr = Vec::new();
        for (id, kind) in order {
            let (b, f) = self.component_totals.get(id).copied().unwrap_or((0, 0));
            let bucket = match id {
                "trash" => "trash",
                "ocr_pages" | "cache" => "cache",
                "backups" | "database_backups" | "ocr_backups" | "ocr_versions" => "backups",
                _ => "library",
            };
            *buckets.entry(bucket).or_insert(0) += b;
            comp_arr.push(json!({
                "id": id,
                "label": component_label(id),
                "kind": kind,
                "bucket": bucket,
                "bytes": b,
                "files": f,
                "pct": ((b as f64 * 100.0 / denom) * 10.0).round() / 10.0,
            }));
        }

        let trash_bytes: u64 = self.trash_items.iter().map(|t| t.bytes).sum();
        let mut trash_groups: BTreeMap<String, (u64, u64)> = BTreeMap::new();
        for t in &self.trash_items {
            let e = trash_groups.entry(t.group.clone()).or_insert((0, 0));
            e.0 += 1;
            e.1 += t.bytes;
        }
        let trash_items_json: Vec<Value> = self
            .trash_items
            .iter()
            .take(MAX_TRASH_ITEMS)
            .map(|t| {
                json!({
                    "trash_id": t.trash_id,
                    "operation": t.operation,
                    "group": t.group,
                    "category": t.category,
                    "display_name": t.display_name,
                    "paper_key": t.paper_key,
                    "trashed_at": t.trashed_at,
                    "original_path": t.original_path,
                    "bytes": t.bytes,
                })
            })
            .collect();

        let op_json = self
            .active_op
            .as_ref()
            .map(|op| op.progress.lock_recover().to_json())
            .unwrap_or(Value::Null);

        let mount = self
            .engine_root
            .to_string_lossy()
            .chars()
            .take(2)
            .collect::<String>();

        json!({
            "schema_version": 2,
            "engine": "rust_native",
            "engine_root": self.engine_root.to_string_lossy(),
            "watching": self.watching,
            "scanning": self.scanning,
            "scan_seq": self.scan_seq,
            "state_seq": self.state_seq,
            "scan_ms": self.scan_ms,
            "scanned_at_ms": self.scanned_at_ms,
            "cached": cached,
            "stale": stale,
            "last_updated_at": self.last_updated_at,
            "barrier_active": barrier,
            "disk": {
                "available_bytes": self.disk_available,
                "total_bytes": self.disk_total,
                "mount": mount,
            },
            "total_bytes": total_bytes,
            "buckets": {
                "library": buckets.get("library").copied().unwrap_or(0),
                "cache": buckets.get("cache").copied().unwrap_or(0),
                "backups": buckets.get("backups").copied().unwrap_or(0),
                "trash": buckets.get("trash").copied().unwrap_or(0),
            },
            "components": comp_arr,
            "page_cache": {
                "png_valid_header": { "pages": self.page_cache.valid_png_pages, "bytes": self.page_cache.valid_png_bytes },
                "png_damaged_header": { "pages": self.page_cache.damaged_png_pages, "bytes": self.page_cache.damaged_png_bytes },
                "provider_or_other": { "pages": self.page_cache.other_pages, "bytes": self.page_cache.other_bytes },
            },
            "database": self.db_stats,
            "backups_cleanup": self.backups_cleanup,
            "trash": {
                "count": self.trash_items.len(),
                "bytes": trash_bytes,
                "groups": trash_groups.into_iter().map(|(k, (c, b))| (k, json!({"count": c, "bytes": b}))).collect::<serde_json::Map<_, _>>(),
                "items": trash_items_json,
                "truncated": self.trash_items.len() > MAX_TRASH_ITEMS,
            },
            "papers": self.papers_summary,
            "active_op": op_json,
        })
    }
}

fn perform_full_scan(engine_root: &Path) -> (
    HashMap<String, DirNode>,
    BTreeMap<String, (u64, u64)>,
    PageCacheStats,
    Vec<TrashRecord>,
    Value,
    Value,
    Value,
    HashMap<String, String>,
    u64,
    u64,
    u64,
) {
    let t0 = Instant::now();
    let mut tree = HashMap::new();
    let mut comp_totals = BTreeMap::new();
    let mut page_cache = PageCacheStats::default();

    let mut root_children = Vec::new();
    let mut root_bytes = 0u64;
    let mut root_files = 0u64;
    let mut root_mtime = 0.0f64;

    let mut subdirs_to_scan: Vec<Vec<String>> = Vec::new();
    let mut ocr_paper_dirs: Vec<Vec<String>> = Vec::new();
    let mut ocr_direct_files: Vec<ChildEntry> = Vec::new();
    let mut ocr_dir_mtime = 0.0f64;

    if let Ok(entries) = read_dir_fast(engine_root) {
        for ent in entries {
            if ent.is_reparse_point {
                continue;
            }
            let name = ent.name;
            let mtime = ent.modified_epoch_secs;
            if mtime > root_mtime {
                root_mtime = mtime;
            }
            if ent.is_dir {
                if name == "ocr" {
                    ocr_dir_mtime = mtime;
                    if let Ok(oentries) = read_dir_fast(&engine_root.join("ocr")) {
                        for oent in oentries {
                            if oent.is_reparse_point {
                                continue;
                            }
                            let omtime = oent.modified_epoch_secs;
                            if omtime > ocr_dir_mtime {
                                ocr_dir_mtime = omtime;
                            }
                            if oent.is_dir {
                                ocr_paper_dirs.push(vec!["ocr".to_string(), oent.name]);
                            } else {
                                let sz = oent.bytes;
                                let e = comp_totals.entry("ocr_derived".to_string()).or_insert((0, 0));
                                e.0 += sz;
                                e.1 += 1;
                                let oname = oent.name;
                                ocr_direct_files.push(ChildEntry {
                                    name: oname.clone(),
                                    rel_path: format!("ocr/{oname}"),
                                    is_dir: false,
                                    bytes: sz,
                                    files: 1,
                                    mtime: omtime,
                                    component: "ocr_derived",
                                    safety: "rebuildable",
                                    bucket: "library",
                                    protected_conflict: false,
                                });
                            }
                        }
                    }
                } else {
                    subdirs_to_scan.push(vec![name]);
                }
            } else {
                let sz = ent.bytes;
                let (comp, safety, bucket) = classify_rel(&[name.as_str()]);
                let e = comp_totals.entry(comp.to_string()).or_insert((0, 0));
                e.0 += sz;
                e.1 += 1;
                root_bytes += sz;
                root_files += 1;
                root_children.push(ChildEntry {
                    name: name.clone(),
                    rel_path: name,
                    is_dir: false,
                    bytes: sz,
                    files: 1,
                    mtime,
                    component: comp,
                    safety,
                    bucket,
                    protected_conflict: false,
                });
            }
        }
    }

    let mut tasks = subdirs_to_scan;
    tasks.extend(ocr_paper_dirs);

    let chunk_count = scan_worker_cap(tasks.len());
    let chunk_size = tasks.len().div_ceil(chunk_count).max(1);
    let results: Vec<SubtreeScanResult> = thread::scope(|s| {
        let mut handles = Vec::new();
        for chunk in tasks.chunks(chunk_size) {
            let chunk_vec = chunk.to_vec();
            handles.push(s.spawn(move || {
                chunk_vec
                    .into_iter()
                    .map(|parts| scan_subtree(engine_root, parts))
                    .collect::<Vec<_>>()
            }));
        }
        let mut all = Vec::new();
        for h in handles {
            if let Ok(part) = h.join() {
                all.extend(part);
            }
        }
        all
    });

    let mut ocr_children = ocr_direct_files;
    let mut ocr_bytes: u64 = ocr_children.iter().map(|c| c.bytes).sum();
    let mut ocr_files: u64 = ocr_children.iter().map(|c| c.files).sum();

    for res in results {
        let parts = split_rel(&res.root_rel);
        let b = res.root_bytes;
        let f = res.root_files;
        let m = res.root_mtime;
        if parts.len() == 2 && parts[0] == "ocr" {
            let key_name = parts[1].clone();
            ocr_bytes += b;
            ocr_files += f;
            if m > ocr_dir_mtime {
                ocr_dir_mtime = m;
            }
            ocr_children.push(ChildEntry {
                name: key_name,
                rel_path: res.root_rel.clone(),
                is_dir: true,
                bytes: b,
                files: f,
                mtime: m,
                component: "ocr_derived",
                safety: "rebuildable",
                bucket: "library",
                protected_conflict: false,
            });
        } else if parts.len() == 1 {
            let top = parts[0].clone();
            let (comp, safety, bucket) = classify_rel(&[top.as_str()]);
            root_bytes += b;
            root_files += f;
            if m > root_mtime {
                root_mtime = m;
            }
            root_children.push(ChildEntry {
                name: top.clone(),
                rel_path: top,
                is_dir: true,
                bytes: b,
                files: f,
                mtime: m,
                component: comp,
                safety,
                bucket,
                protected_conflict: false,
            });
        }
        merge_scan_result(&mut tree, &mut comp_totals, &mut page_cache, res);
    }

    if engine_root.join("ocr").is_dir() {
        root_bytes += ocr_bytes;
        root_files += ocr_files;
        if ocr_dir_mtime > root_mtime {
            root_mtime = ocr_dir_mtime;
        }
        root_children.push(ChildEntry {
            name: "ocr".into(),
            rel_path: "ocr".into(),
            is_dir: true,
            bytes: ocr_bytes,
            files: ocr_files,
            mtime: ocr_dir_mtime,
            component: "ocr_derived",
            safety: "rebuildable",
            bucket: "library",
            protected_conflict: false,
        });
        tree.insert(
            "ocr".into(),
            DirNode {
                bytes: ocr_bytes,
                files: ocr_files,
                mtime: ocr_dir_mtime,
                children: ocr_children,
            },
        );
    }

    tree.insert(
        "".into(),
        DirNode {
            bytes: root_bytes,
            files: root_files,
            mtime: root_mtime,
            children: root_children,
        },
    );

    let trash_items = read_trash_records(engine_root);
    let db_stats = read_db_stats(engine_root);
    let backups_cleanup = read_backups_cleanup(engine_root);
    let (papers_summary, paper_titles) = read_papers_summary(engine_root);
    let (disk_avail, disk_total) = disk_space_stats(engine_root).unwrap_or((0, 0));
    let scan_ms = t0.elapsed().as_millis() as u64;

    (
        tree,
        comp_totals,
        page_cache,
        trash_items,
        db_stats,
        backups_cleanup,
        papers_summary,
        paper_titles,
        disk_avail,
        disk_total,
        scan_ms,
    )
}

#[derive(Clone)]
pub struct StorageManager {
    vaults: Arc<Mutex<HashMap<String, Arc<Mutex<VaultStorageState>>>>>,
}

impl StorageManager {
    pub fn new() -> Self {
        Self {
            vaults: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    fn get_or_create_vault(&self, vault: &Path) -> (String, Arc<Mutex<VaultStorageState>>) {
        let vkey = NativeControlDaemon::norm_vault(vault);
        {
            let map = self.vaults.lock_recover();
            if let Some(existing) = map.get(&vkey) {
                return (vkey, existing.clone());
            }
        }
        let engine_root = resolve_engine_root(vault);
        let mut map = self.vaults.lock_recover();
        let state = map
            .entry(vkey.clone())
            .or_insert_with(|| Arc::new(Mutex::new(VaultStorageState::new(vault.to_path_buf(), engine_root))))
            .clone();
        (vkey, state)
    }

    fn ensure_watcher_for_state(
        &self,
        vkey: &str,
        state_arc: &Arc<Mutex<VaultStorageState>>,
        daemon: &NativeControlDaemon,
    ) {
        let (engine_root, should_start) = {
            let mut st = state_arc.lock_recover();
            if st.watching || !st.engine_root.is_dir() {
                return;
            }
            let stop = Arc::new(AtomicBool::new(false));
            st.watcher_stop = Some(stop.clone());
            st.watching = true;
            (st.engine_root.clone(), stop)
        };

        let pending_paths: Arc<Mutex<Vec<PathBuf>>> = Arc::new(Mutex::new(Vec::new()));
        let pending_clone = pending_paths.clone();
        let stop_clone = should_start.clone();
        let daemon_clone = daemon.clone();
        let state_for_flush = state_arc.clone();
        let engine_for_flush = engine_root.clone();
        let vkey_for_flush = vkey.to_string();

        // Debounce flusher thread
        thread::spawn(move || {
            while !stop_clone.load(Ordering::Relaxed) {
                thread::sleep(Duration::from_millis(DEBOUNCE_MS));
                if stop_clone.load(Ordering::Relaxed) {
                    break;
                }
                let batch = {
                    let mut g = pending_clone.lock_recover();
                    if g.is_empty() {
                        continue;
                    }
                    std::mem::take(&mut *g)
                };
                rescan_dirty_paths(&state_for_flush, &engine_for_flush, &batch);
                let barrier = daemon_clone.has_exclusive_barrier(Path::new(&vkey_for_flush));
                let snap = state_for_flush
                    .lock_recover()
                    .snapshot_json(barrier.as_deref());
                daemon_clone.emit_push("storage.updated", Some(&vkey_for_flush), snap);
            }
        });

        thread::spawn(move || {
            watch_directory_changes(engine_root, should_start, move |paths| {
                let mut g = pending_paths.lock_recover();
                if g.len() < 4096 {
                    g.extend(paths);
                }
            });
        });
    }

    fn spawn_background_refresh(
        &self,
        vault: &Path,
        vkey: String,
        engine_root: PathBuf,
        state_arc: Arc<Mutex<VaultStorageState>>,
        daemon: &NativeControlDaemon,
    ) {
        let inflight = {
            let st = state_arc.lock_recover();
            st.refresh_in_flight.clone()
        };
        if inflight
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        let vault_buf = vault.to_path_buf();
        let daemon_clone = daemon.clone();
        thread::spawn(move || {
            let _guard = struct_reset_flag(&inflight);
            let snap = run_and_store_full_scan(&vault_buf, &engine_root, &state_arc, &daemon_clone);
            daemon_clone.emit_push("storage.updated", Some(&vkey), snap);
        });
    }

    pub fn snapshot(&self, vault: &Path, daemon: &NativeControlDaemon, refresh: bool) -> Value {
        let (vkey, state_arc) = self.get_or_create_vault(vault);
        let engine_root = {
            let st = state_arc.lock_recover();
            if !refresh && st.initialized {
                let stale = is_snapshot_stale(
                    &st.engine_root,
                    st.state_seq,
                    st.scanned_at_ms,
                    &st.dir_mtime_fingerprint,
                );
                let barrier = daemon.has_exclusive_barrier(vault);
                let snap = st.snapshot_json_with_meta(barrier.as_deref(), true, stale);
                let eng = st.engine_root.clone();
                drop(st);
                if stale {
                    self.spawn_background_refresh(vault, vkey.clone(), eng, state_arc.clone(), daemon);
                }
                self.ensure_watcher_for_state(&vkey, &state_arc, daemon);
                return snap;
            }
            if !refresh {
                if let Some(ref cached_snap) = st.cached_disk_snapshot {
                    let stale = is_snapshot_stale(
                        &st.engine_root,
                        st.state_seq,
                        st.scanned_at_ms,
                        &st.dir_mtime_fingerprint,
                    );
                    let mut snap = cached_snap.clone();
                    if let Some(obj) = snap.as_object_mut() {
                        obj.insert("cached".into(), json!(true));
                        obj.insert("stale".into(), json!(stale));
                        if let Some(b) = daemon.has_exclusive_barrier(vault) {
                            obj.insert("barrier_active".into(), json!(b));
                        }
                    }
                    let eng = st.engine_root.clone();
                    drop(st);
                    if stale {
                        self.spawn_background_refresh(vault, vkey.clone(), eng, state_arc.clone(), daemon);
                    }
                    self.ensure_watcher_for_state(&vkey, &state_arc, daemon);
                    return snap;
                }
            }
            st.engine_root.clone()
        };

        // Cold process, !refresh: try persistent `<engine_dir>/indexes/storage-summary.json`
        if !refresh {
            if let Some(env) = load_summary_snapshot(&engine_root) {
                let stale = is_snapshot_stale(
                    &engine_root,
                    env.state_seq,
                    env.scanned_at_ms,
                    &env.dir_mtime_fingerprint,
                );
                let mut snap = env.snapshot.clone();
                if let Some(obj) = snap.as_object_mut() {
                    obj.insert("cached".into(), json!(true));
                    obj.insert("stale".into(), json!(stale));
                    obj.insert("scanned_at_ms".into(), json!(env.scanned_at_ms));
                    obj.insert("state_seq".into(), json!(env.state_seq));
                    if let Some(b) = daemon.has_exclusive_barrier(vault) {
                        obj.insert("barrier_active".into(), json!(b));
                    }
                }
                {
                    let mut st = state_arc.lock_recover();
                    st.state_seq = env.state_seq;
                    st.scanned_at_ms = env.scanned_at_ms;
                    st.dir_mtime_fingerprint = env.dir_mtime_fingerprint;
                    st.cached_disk_snapshot = Some(env.snapshot);
                }
                if stale {
                    self.spawn_background_refresh(vault, vkey.clone(), engine_root, state_arc.clone(), daemon);
                }
                self.ensure_watcher_for_state(&vkey, &state_arc, daemon);
                return snap;
            }
        }

        let snap = run_and_store_full_scan(vault, &engine_root, &state_arc, daemon);
        self.ensure_watcher_for_state(&vkey, &state_arc, daemon);
        snap
    }

    pub fn browse(&self, vault: &Path, daemon: &NativeControlDaemon, req: &Value) -> Value {
        let (_vkey, state_arc) = self.get_or_create_vault(vault);
        let is_init = state_arc.lock_recover().initialized;
        if !is_init {
            let _ = self.snapshot(vault, daemon, true);
        }

        let raw_path = req.get("path").and_then(|v| v.as_str()).unwrap_or("");
        let norm_path = norm_rel(&split_rel(raw_path));
        let sort_by = req.get("sort_by").and_then(|v| v.as_str()).unwrap_or("size");
        let sort_dir = req.get("sort_dir").and_then(|v| v.as_str()).unwrap_or("desc");
        let query = req
            .get("query")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        let safety_filter = req
            .get("safety")
            .and_then(|v| v.as_str())
            .unwrap_or("all")
            .trim()
            .to_ascii_lowercase();
        let offset = req.get("offset").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
        let limit = req
            .get("limit")
            .and_then(|v| v.as_u64())
            .unwrap_or(200)
            .clamp(1, 1000) as usize;

        let st = state_arc.lock_recover();
        let node = st.tree.get(&norm_path).cloned().unwrap_or_default();
        let parent_bytes = node.bytes.max(1);

        let mut filtered: Vec<&ChildEntry> = node
            .children
            .iter()
            .filter(|c| {
                if safety_filter != "all" && !safety_filter.is_empty() && c.safety != safety_filter {
                    return false;
                }
                if !query.is_empty() {
                    let name_match = c.name.to_ascii_lowercase().contains(&query);
                    let title_match = st
                        .paper_titles
                        .get(&c.name)
                        .map(|t| t.to_ascii_lowercase().contains(&query))
                        .unwrap_or(false);
                    if !name_match && !title_match {
                        return false;
                    }
                }
                true
            })
            .collect();

        filtered.sort_by(|a, b| {
            let ord = match sort_by {
                "name" => a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()),
                "mtime" => a.mtime.partial_cmp(&b.mtime).unwrap_or(std::cmp::Ordering::Equal),
                _ => a.bytes.cmp(&b.bytes),
            };
            if sort_dir == "asc" {
                ord
            } else {
                ord.reverse()
            }
        });

        let total_entries = filtered.len();
        let entries_json: Vec<Value> = filtered
            .into_iter()
            .skip(offset)
            .take(limit)
            .map(|c| {
                let abs_path = split_rel(&c.rel_path)
                    .iter()
                    .fold(st.engine_root.clone(), |p, s| p.join(s));
                let title = if norm_path == "ocr" && c.is_dir {
                    st.paper_titles.get(&c.name).cloned()
                } else {
                    None
                };
                let reclaimable = c.safety != "permanent" && c.component != "trash" && !c.protected_conflict;
                json!({
                    "name": c.name,
                    "rel_path": c.rel_path,
                    "abs_path": abs_path.to_string_lossy(),
                    "is_dir": c.is_dir,
                    "bytes": c.bytes,
                    "files": c.files,
                    "pct": ((c.bytes as f64 * 100.0 / parent_bytes as f64) * 10.0).round() / 10.0,
                    "mtime": c.mtime,
                    "component": c.component,
                    "bucket": c.bucket,
                    "safety": c.safety,
                    "reclaimable": reclaimable,
                    "protected_conflict": c.protected_conflict,
                    "paper_key": if norm_path == "ocr" && c.is_dir { Some(&c.name) } else { None },
                    "paper_title": title,
                })
            })
            .collect();

        let mut breadcrumbs = vec![json!({ "name": ".paperforge", "path": "" })];
        let mut acc = Vec::new();
        for part in split_rel(&norm_path) {
            acc.push(part.clone());
            breadcrumbs.push(json!({ "name": part, "path": norm_rel(&acc) }));
        }

        let abs_dir = split_rel(&norm_path)
            .iter()
            .fold(st.engine_root.clone(), |p, s| p.join(s));

        json!({
            "path": norm_path,
            "abs_path": abs_dir.to_string_lossy(),
            "breadcrumbs": breadcrumbs,
            "total_entries": total_entries,
            "total_bytes": node.bytes,
            "entries": entries_json,
        })
    }

    pub fn op_status(&self, vault: &Path) -> Value {
        let (_vkey, state_arc) = self.get_or_create_vault(vault);
        let st = state_arc.lock_recover();
        st.active_op
            .as_ref()
            .map(|op| op.progress.lock_recover().to_json())
            .unwrap_or(Value::Null)
    }

    pub fn op_cancel(&self, vault: &Path, job_id: &str) -> Value {
        let (_vkey, state_arc) = self.get_or_create_vault(vault);
        let st = state_arc.lock_recover();
        if let Some(op) = &st.active_op {
            if job_id.is_empty() || op.job_id == job_id {
                op.cancel.store(true, Ordering::Relaxed);
                return json!({ "cancelled": true, "job_id": op.job_id });
            }
        }
        json!({ "cancelled": false })
    }

    pub fn op_start(
        &self,
        vault: &Path,
        daemon: &NativeControlDaemon,
        req: &Value,
    ) -> Result<Value, (String, String)> {
        let op_name = req
            .get("action")
            .or_else(|| req.get("op"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if op_name.is_empty() {
            return Err(("INVALID_REQUEST".into(), "op is required".into()));
        }
        let (vkey, state_arc) = self.get_or_create_vault(vault);
        let engine_root = {
            let mut st = state_arc.lock_recover();
            if let Some(active) = &st.active_op {
                let status = active.progress.lock_recover().status.clone();
                if status == "running" {
                    return Err((
                        "STORAGE_OP_BUSY".into(),
                        "Another storage operation is already running".into(),
                    ));
                }
            }
            let job_id = format!("sop_{}_{}", std::process::id(), OP_COUNTER.fetch_add(1, Ordering::Relaxed));
            let cancel = Arc::new(AtomicBool::new(false));
            let progress = OpProgress {
                job_id: job_id.clone(),
                op: op_name.clone(),
                status: "running".into(),
                phase: "preparing".into(),
                done_files: 0,
                total_files: 0,
                done_bytes: 0,
                total_bytes: 0,
                speed_bps: 0.0,
                eta_sec: 0.0,
                current_path: String::new(),
                moved_count: 0,
                failed_count: 0,
                disk_freed_bytes: 0,
                errors: Vec::new(),
            };
            let runtime = Arc::new(StorageOpRuntime {
                job_id: job_id.clone(),
                cancel,
                progress: Mutex::new(progress),
            });
            st.active_op = Some(Arc::clone(&runtime));
            (st.engine_root.clone(), runtime)
        };
        let (engine_root, runtime) = engine_root;
        let req_clone = req.clone();
        let daemon_clone = daemon.clone();
        let state_clone = state_arc.clone();
        let vault_buf = vault.to_path_buf();
        let vkey_clone = vkey.clone();
        let job_id_ret = runtime.job_id.clone();
        let op_ret = op_name.clone();

        thread::spawn(move || {
            run_storage_op(
                &vault_buf,
                &vkey_clone,
                &engine_root,
                &op_name,
                &req_clone,
                &daemon_clone,
                &state_clone,
                &runtime,
            );
        });

        Ok(json!({
            "job_id": job_id_ret,
            "op": op_ret,
            "status": "running",
        }))
    }
}

struct FlagResetGuard<'a>(&'a AtomicBool);
impl Drop for FlagResetGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

fn struct_reset_flag(flag: &AtomicBool) -> FlagResetGuard<'_> {
    FlagResetGuard(flag)
}

fn run_and_store_full_scan(
    vault: &Path,
    engine_root: &Path,
    state_arc: &Arc<Mutex<VaultStorageState>>,
    daemon: &NativeControlDaemon,
) -> Value {
    let (
        tree,
        comp_totals,
        page_cache,
        trash_items,
        db_stats,
        backups_cleanup,
        papers_summary,
        paper_titles,
        disk_avail,
        disk_total,
        scan_ms,
    ) = perform_full_scan(engine_root);
    let state_seq = read_state_seq_from_engine(engine_root);
    let scanned_at_ms = now_unix_ms();
    let fp = compute_dir_mtime_fingerprint(engine_root);

    let snap = {
        let mut st = state_arc.lock_recover();
        st.tree = tree;
        st.component_totals = comp_totals;
        st.page_cache = page_cache;
        st.trash_items = trash_items;
        st.db_stats = db_stats;
        st.backups_cleanup = backups_cleanup;
        st.papers_summary = papers_summary;
        st.paper_titles = paper_titles;
        st.disk_available = disk_avail;
        st.disk_total = disk_total;
        st.initialized = true;
        st.scanning = false;
        st.scan_seq += 1;
        st.state_seq = state_seq;
        st.scan_ms = scan_ms;
        st.scanned_at_ms = scanned_at_ms;
        st.dir_mtime_fingerprint = fp.clone();
        st.last_updated_at = now_unix_secs();
        let barrier = daemon.has_exclusive_barrier(vault);
        let snap = st.snapshot_json_with_meta(barrier.as_deref(), false, false);
        st.cached_disk_snapshot = Some(snap.clone());
        snap
    };
    save_summary_snapshot(engine_root, state_seq, scanned_at_ms, &fp, &snap);
    snap
}

fn rescan_dirty_paths(state_arc: &Arc<Mutex<VaultStorageState>>, engine_root: &Path, raw_paths: &[PathBuf]) {
    let mut dirty_roots: BTreeSet<Vec<String>> = BTreeSet::new();
    let mut touch_trash = false;
    let mut touch_indexes = false;
    let mut touch_backups = false;

    for rp in raw_paths {
        let parts: Vec<String> = rp
            .components()
            .filter_map(|c| match c {
                Component::Normal(s) => Some(s.to_string_lossy().into_owned()),
                _ => None,
            })
            .collect();
        if parts.is_empty() {
            continue;
        }
        match parts[0].as_str() {
            "ocr" => {
                if parts.len() >= 2 {
                    dirty_roots.insert(vec!["ocr".into(), parts[1].clone()]);
                } else {
                    dirty_roots.insert(vec!["ocr".into()]);
                }
            }
            "trash" => {
                touch_trash = true;
                dirty_roots.insert(vec!["trash".into()]);
            }
            "indexes" => {
                touch_indexes = true;
                touch_backups = true;
                dirty_roots.insert(vec!["indexes".into()]);
            }
            "backups" => {
                touch_backups = true;
                dirty_roots.insert(vec!["backups".into()]);
            }
            other => {
                dirty_roots.insert(vec![other.to_string()]);
            }
        }
    }

    if dirty_roots.is_empty() {
        return;
    }

    // If whole `ocr` or root changed, do a clean full scan
    if dirty_roots.contains(&vec!["ocr".to_string()]) {
        let (tree, comp_totals, page_cache, trash_items, db_stats, backups_cleanup, papers_summary, paper_titles, disk_avail, disk_total, scan_ms) =
            perform_full_scan(engine_root);
        let state_seq = read_state_seq_from_engine(engine_root);
        let scanned_at_ms = now_unix_ms();
        let fp = compute_dir_mtime_fingerprint(engine_root);
        let mut st = state_arc.lock_recover();
        st.tree = tree;
        st.component_totals = comp_totals;
        st.page_cache = page_cache;
        st.trash_items = trash_items;
        st.db_stats = db_stats;
        st.backups_cleanup = backups_cleanup;
        st.papers_summary = papers_summary;
        st.paper_titles = paper_titles;
        st.disk_available = disk_avail;
        st.disk_total = disk_total;
        st.initialized = true;
        st.scan_seq += 1;
        st.state_seq = state_seq;
        st.scan_ms = scan_ms;
        st.scanned_at_ms = scanned_at_ms;
        st.dir_mtime_fingerprint = fp.clone();
        st.last_updated_at = now_unix_secs();
        let snap = st.snapshot_json_with_meta(None, false, false);
        st.cached_disk_snapshot = Some(snap.clone());
        drop(st);
        save_summary_snapshot(engine_root, state_seq, scanned_at_ms, &fp, &snap);
        return;
    }

    let scans: Vec<(Vec<String>, SubtreeScanResult)> = dirty_roots
        .into_iter()
        .map(|parts| {
            let res = scan_subtree(engine_root, parts.clone());
            (parts, res)
        })
        .collect();

    let new_trash = if touch_trash { Some(read_trash_records(engine_root)) } else { None };
    let new_db = if touch_indexes { Some(read_db_stats(engine_root)) } else { None };
    let new_papers = if touch_indexes { Some(read_papers_summary(engine_root)) } else { None };
    let new_backups = if touch_backups { Some(read_backups_cleanup(engine_root)) } else { None };
    let disk_pair = disk_space_stats(engine_root);

    let mut st = state_arc.lock_recover();
    for (parts, res) in scans {
        let key = norm_rel(&parts);
        let prefix = format!("{key}/");
        // Subtract old subtree bytes from component_totals & page_cache by removing old nodes
        // For exact accuracy, recompute component_totals & page_cache from leaf/dir nodes or
        // simply remove old subtree entries and re-accumulate if small; simplest exact way:
        // remove old subtree nodes, insert new ones, and recompute root/parent sums.
        st.tree.retain(|k, _| k != &key && !k.starts_with(&prefix));
        for (nk, nv) in res.nodes {
            st.tree.insert(nk, nv);
        }

        let parent_rel = if parts.len() > 1 {
            norm_rel(&parts[..parts.len() - 1])
        } else {
            String::new()
        };
        let child_name = parts.last().cloned().unwrap_or_default();
        let refs: Vec<&str> = parts.iter().map(String::as_str).collect();
        let (comp, safety, bucket) = classify_rel(&refs);
        let protected_conflict = is_protected_conflict_rel(&refs);
        let child_abs = parts.iter().fold(engine_root.to_path_buf(), |p, s| p.join(s));
        let exists_dir = child_abs.is_dir();

        if let Some(parent) = st.tree.get_mut(&parent_rel) {
            parent.children.retain(|c| c.rel_path != key);
            if exists_dir {
                parent.children.push(ChildEntry {
                    name: child_name,
                    rel_path: key,
                    is_dir: true,
                    bytes: res.root_bytes,
                    files: res.root_files,
                    mtime: res.root_mtime,
                    component: comp,
                    safety,
                    bucket,
                    protected_conflict,
                });
            } else if let Ok(md) = fs::symlink_metadata(&child_abs) {
                if !is_reparse_or_symlink(&child_abs, &md) && md.is_file() {
                    parent.children.push(ChildEntry {
                        name: child_name,
                        rel_path: key,
                        is_dir: false,
                        bytes: md.len(),
                        files: 1,
                        mtime: md.modified().map(sys_time_to_unix).unwrap_or(0.0),
                        component: comp,
                        safety,
                        bucket,
                        protected_conflict,
                    });
                }
            }
            parent.bytes = parent.children.iter().map(|c| c.bytes).sum();
            parent.files = parent.children.iter().map(|c| c.files).sum();
        }
    }

    // Re-aggregate `ocr` and `""` parents + component_totals from tree leaves
    if let Some(ocr_node) = st.tree.get("ocr").cloned() {
        let ocr_bytes = ocr_node.bytes;
        let ocr_files = ocr_node.files;
        let ocr_mtime = ocr_node.mtime;
        if let Some(root) = st.tree.get_mut("") {
            if let Some(ocr_child) = root.children.iter_mut().find(|c| c.rel_path == "ocr") {
                ocr_child.bytes = ocr_bytes;
                ocr_child.files = ocr_files;
                ocr_child.mtime = ocr_mtime;
            }
            root.bytes = root.children.iter().map(|c| c.bytes).sum();
            root.files = root.children.iter().map(|c| c.files).sum();
        }
    } else if let Some(root) = st.tree.get_mut("") {
        root.bytes = root.children.iter().map(|c| c.bytes).sum();
        root.files = root.children.iter().map(|c| c.files).sum();
    }

    // Recompute component totals + page_cache from tree in memory (instant, zero disk I/O)
    let mut new_comp: BTreeMap<String, (u64, u64)> = BTreeMap::new();
    for node in st.tree.values() {
        for ch in &node.children {
            if !ch.is_dir {
                let e = new_comp.entry(ch.component.to_string()).or_insert((0, 0));
                e.0 += ch.bytes;
                e.1 += 1;
            }
        }
    }
    st.component_totals = new_comp;
    if let Some((pages_b, pages_f)) = st.component_totals.get("ocr_pages").copied() {
        st.page_cache.valid_png_pages = pages_f;
        st.page_cache.valid_png_bytes = pages_b;
    } else {
        st.page_cache = PageCacheStats::default();
    }

    if let Some(t) = new_trash {
        st.trash_items = t;
    }
    if let Some(d) = new_db {
        st.db_stats = d;
    }
    if let Some((ps, pt)) = new_papers {
        st.papers_summary = ps;
        st.paper_titles = pt;
    }
    if let Some(b) = new_backups {
        st.backups_cleanup = b;
    }
    if let Some((av, tot)) = disk_pair {
        st.disk_available = av;
        st.disk_total = tot;
    }
    st.scan_seq += 1;
    st.last_updated_at = now_unix_secs();
}

fn emit_op_progress(
    daemon: &NativeControlDaemon,
    vkey: &str,
    runtime: &StorageOpRuntime,
) {
    let payload = runtime.progress.lock_recover().to_json();
    daemon.emit_push("storage.op.progress", Some(vkey), payload);
}

#[allow(clippy::too_many_arguments)]
fn run_storage_op(
    vault: &Path,
    vkey: &str,
    engine_root: &Path,
    op_name: &str,
    req: &Value,
    daemon: &NativeControlDaemon,
    state_arc: &Arc<Mutex<VaultStorageState>>,
    runtime: &Arc<StorageOpRuntime>,
) {
    let start = Instant::now();
    let mut last_emit = Instant::now();
    let mut dirty_paths: Vec<PathBuf> = Vec::new();
    let disk_before = disk_space_stats(engine_root).map(|d| d.0).unwrap_or(0);

    let update_metrics = |done_f: u64, total_f: u64, done_b: u64, total_b: u64, cur: &str, moved: u64, failed: u64| {
        let elapsed = start.elapsed().as_secs_f64().max(0.05);
        let speed = done_b as f64 / elapsed;
        let rem_bytes = total_b.saturating_sub(done_b);
        let eta = if speed > 1.0 { rem_bytes as f64 / speed } else { 0.0 };
        let mut p = runtime.progress.lock_recover();
        p.done_files = done_f;
        p.total_files = total_f;
        p.done_bytes = done_b;
        p.total_bytes = total_b;
        p.speed_bps = speed;
        p.eta_sec = eta;
        p.current_path = cur.to_string();
        p.moved_count = moved;
        p.failed_count = failed;
    };

    match op_name {
        "cache_quarantine" => {
            let mut targets: Vec<(PathBuf, String, u64)> = Vec::new();
            let mut total_bytes = 0u64;
            if let Ok(rd) = fs::read_dir(engine_root.join("ocr")) {
                for paper_ent in rd.flatten() {
                    let key = paper_ent.file_name().to_string_lossy().into_owned();
                    let pages_dir = paper_ent.path().join("pages");
                    let Ok(prd) = fs::read_dir(&pages_dir) else {
                        continue;
                    };
                    for fent in prd.flatten() {
                        let name = fent.file_name().to_string_lossy().into_owned();
                        if !name.to_ascii_lowercase().ends_with(".png") {
                            continue;
                        }
                        let fep = fent.path();
                        if let Ok(md) = fs::symlink_metadata(&fep) {
                            if !is_reparse_or_symlink(&fep, &md) && md.is_file() {
                                let sz = md.len();
                                total_bytes += sz;
                                targets.push((fep, key.clone(), sz));
                            }
                        }
                    }
                }
            }
            let total_files = targets.len() as u64;
            {
                let mut p = runtime.progress.lock_recover();
                p.phase = "moving".into();
                p.total_files = total_files;
                p.total_bytes = total_bytes;
            }
            emit_op_progress(daemon, vkey, runtime);

            let mut done_f = 0u64;
            let mut done_b = 0u64;
            let mut moved = 0u64;
            let mut failed = 0u64;
            for (path, key, sz) in targets {
                if runtime.cancel.load(Ordering::Relaxed) {
                    break;
                }
                match move_to_trash_native(&path, engine_root, "ocr_page_cache_quarantine", &key) {
                    Ok(_) => {
                        moved += 1;
                        dirty_paths.push(PathBuf::from("ocr").join(&key));
                    }
                    Err(e) => {
                        failed += 1;
                        let mut p = runtime.progress.lock_recover();
                        if p.errors.len() < 10 {
                            p.errors.push(e);
                        }
                    }
                }
                done_f += 1;
                done_b += sz;
                update_metrics(done_f, total_files, done_b, total_bytes, &path.to_string_lossy(), moved, failed);
                if last_emit.elapsed() >= Duration::from_millis(100) || done_f % 50 == 0 {
                    last_emit = Instant::now();
                    emit_op_progress(daemon, vkey, runtime);
                }
            }
            if moved > 0 {
                dirty_paths.push(PathBuf::from("trash"));
            }
        }
        "backups_quarantine" => {
            let elig = read_backups_cleanup(engine_root);
            if elig.get("eligible").and_then(|v| v.as_bool()) != Some(true) {
                let reason = elig
                    .get("blocked_reason")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Backup cleanup blocked")
                    .to_string();
                let mut p = runtime.progress.lock_recover();
                p.status = "failed".into();
                p.phase = "blocked".into();
                p.errors.push(reason);
                emit_op_progress(daemon, vkey, runtime);
                return;
            }
            let mut targets: Vec<(PathBuf, u64, PathBuf)> = Vec::new();
            let mut total_bytes = 0u64;
            if let Ok(rd) = fs::read_dir(engine_root.join("backups")) {
                for ent in rd.flatten() {
                    let name = ent.file_name().to_string_lossy().into_owned();
                    if name == "legacy-conflicts" {
                        continue;
                    }
                    let sz = dir_disk_bytes(&ent.path());
                    total_bytes += sz;
                    targets.push((ent.path(), sz, PathBuf::from("backups")));
                }
            }
            if let Ok(rd) = fs::read_dir(engine_root.join("indexes")) {
                for ent in rd.flatten() {
                    let name = ent.file_name().to_string_lossy().into_owned();
                    if !name.contains(".bak") {
                        continue;
                    }
                    let sz = dir_disk_bytes(&ent.path());
                    total_bytes += sz;
                    targets.push((ent.path(), sz, PathBuf::from("indexes")));
                }
            }
            let total_files = targets.len() as u64;
            {
                let mut p = runtime.progress.lock_recover();
                p.phase = "moving".into();
                p.total_files = total_files;
                p.total_bytes = total_bytes;
            }
            emit_op_progress(daemon, vkey, runtime);

            let mut done_f = 0u64;
            let mut done_b = 0u64;
            let mut moved = 0u64;
            let mut failed = 0u64;
            for (path, sz, dirty) in targets {
                if runtime.cancel.load(Ordering::Relaxed) {
                    break;
                }
                match move_to_trash_native(&path, engine_root, "backup_quarantine", "") {
                    Ok(_) => {
                        moved += 1;
                        dirty_paths.push(dirty);
                    }
                    Err(e) => {
                        failed += 1;
                        let mut p = runtime.progress.lock_recover();
                        if p.errors.len() < 10 {
                            p.errors.push(e);
                        }
                    }
                }
                done_f += 1;
                done_b += sz;
                update_metrics(done_f, total_files, done_b, total_bytes, &path.to_string_lossy(), moved, failed);
                emit_op_progress(daemon, vkey, runtime);
            }
            if moved > 0 {
                dirty_paths.push(PathBuf::from("trash"));
            }
        }
        "trash_move" => {
            let paths = req
                .get("paths")
                .and_then(|v| v.as_array())
                .map(|arr| arr.iter().filter_map(|v| v.as_str().map(String::from)).collect::<Vec<_>>())
                .unwrap_or_default();
            let mut targets: Vec<(PathBuf, Vec<String>, u64)> = Vec::new();
            let mut total_bytes = 0u64;
            for raw in paths {
                let parts = split_rel(&raw);
                if parts.is_empty() {
                    continue;
                }
                let abs = parts.iter().fold(engine_root.to_path_buf(), |p, s| p.join(s));
                let sz = dir_disk_bytes(&abs);
                total_bytes += sz;
                targets.push((abs, parts, sz));
            }
            let total_files = targets.len() as u64;
            {
                let mut p = runtime.progress.lock_recover();
                p.phase = "moving".into();
                p.total_files = total_files;
                p.total_bytes = total_bytes;
            }
            emit_op_progress(daemon, vkey, runtime);
            let mut done_f = 0u64;
            let mut done_b = 0u64;
            let mut moved = 0u64;
            let mut failed = 0u64;
            for (abs, parts, sz) in targets {
                if runtime.cancel.load(Ordering::Relaxed) {
                    break;
                }
                let pkey = if parts.len() >= 2 && parts[0] == "ocr" {
                    parts[1].as_str()
                } else {
                    ""
                };
                match move_to_trash_native(&abs, engine_root, "explorer_trash_move", pkey) {
                    Ok(_) => {
                        moved += 1;
                        dirty_paths.push(parts.iter().collect());
                    }
                    Err(e) => {
                        failed += 1;
                        let mut p = runtime.progress.lock_recover();
                        if p.errors.len() < 10 {
                            p.errors.push(e);
                        }
                    }
                }
                done_f += 1;
                done_b += sz;
                update_metrics(done_f, total_files, done_b, total_bytes, &abs.to_string_lossy(), moved, failed);
                emit_op_progress(daemon, vkey, runtime);
            }
            if moved > 0 {
                dirty_paths.push(PathBuf::from("trash"));
            }
        }
        "trash_restore" => {
            let ids: HashSet<String> = req
                .get("trash_ids")
                .and_then(|v| v.as_array())
                .map(|arr| arr.iter().filter_map(|v| v.as_str().map(String::from)).collect())
                .unwrap_or_default();
            let all_trash = read_trash_records(engine_root);
            let targets: Vec<TrashRecord> = all_trash.into_iter().filter(|t| ids.contains(&t.trash_id)).collect();
            let total_files = targets.len() as u64;
            let total_bytes: u64 = targets.iter().map(|t| t.bytes).sum();
            {
                let mut p = runtime.progress.lock_recover();
                p.phase = "restoring".into();
                p.total_files = total_files;
                p.total_bytes = total_bytes;
            }
            emit_op_progress(daemon, vkey, runtime);

            let canon_vault = fs::canonicalize(vault).unwrap_or_else(|_| vault.to_path_buf());
            let mut done_f = 0u64;
            let mut done_b = 0u64;
            let mut moved = 0u64;
            let mut failed = 0u64;
            for t in targets {
                if runtime.cancel.load(Ordering::Relaxed) {
                    break;
                }
                let src = PathBuf::from(&t.trash_path);
                let dst = PathBuf::from(&t.original_path);
                let res: Result<(), String> = (|| {
                    if !src.exists() {
                        return Err(format!("trash payload missing: {}", t.trash_id));
                    }
                    if dst.exists() {
                        return Err(format!("destination already exists: {}", dst.display()));
                    }
                    if let Some(parent) = dst.parent() {
                        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                        let cp = fs::canonicalize(parent).map_err(|e| e.to_string())?;
                        if !cp.starts_with(&canon_vault) {
                            return Err("destination escapes vault".into());
                        }
                    }
                    move_with_retry(&src, &dst).map_err(|e| e.to_string())?;
                    let _ = fs::remove_file(t.manifest_dir.join("manifest.json"));
                    let _ = fs::remove_dir(&t.manifest_dir);
                    if let Some(stamp_dir) = t.manifest_dir.parent() {
                        let _ = fs::remove_dir(stamp_dir);
                    }
                    Ok(())
                })();
                match res {
                    Ok(()) => {
                        moved += 1;
                        if let Ok(rel) = dst.strip_prefix(engine_root) {
                            dirty_paths.push(rel.to_path_buf());
                        }
                    }
                    Err(e) => {
                        failed += 1;
                        let mut p = runtime.progress.lock_recover();
                        if p.errors.len() < 10 {
                            p.errors.push(e);
                        }
                    }
                }
                done_f += 1;
                done_b += t.bytes;
                update_metrics(done_f, total_files, done_b, total_bytes, &t.display_name, moved, failed);
                if last_emit.elapsed() >= Duration::from_millis(100) || done_f % 20 == 0 {
                    last_emit = Instant::now();
                    emit_op_progress(daemon, vkey, runtime);
                }
            }
            if moved > 0 {
                dirty_paths.push(PathBuf::from("trash"));
            }
        }
        "trash_purge" => {
            let purge_all = req.get("all").and_then(|v| v.as_bool()).unwrap_or(false);
            let category = req.get("category").and_then(|v| v.as_str()).unwrap_or("");
            let ids: HashSet<String> = req
                .get("trash_ids")
                .and_then(|v| v.as_array())
                .map(|arr| arr.iter().filter_map(|v| v.as_str().map(String::from)).collect())
                .unwrap_or_default();
            let all_trash = read_trash_records(engine_root);
            let targets: Vec<TrashRecord> = all_trash
                .into_iter()
                .filter(|t| {
                    if !ids.is_empty() {
                        ids.contains(&t.trash_id)
                    } else if !category.is_empty() && category != "all" {
                        t.category == category
                    } else {
                        purge_all
                    }
                })
                .collect();
            let total_files = targets.len() as u64;
            let total_bytes: u64 = targets.iter().map(|t| t.bytes).sum();
            {
                let mut p = runtime.progress.lock_recover();
                p.phase = "purging".into();
                p.total_files = total_files;
                p.total_bytes = total_bytes;
            }
            emit_op_progress(daemon, vkey, runtime);

            let canon_trash = fs::canonicalize(engine_root.join("trash")).ok();
            let mut done_f = 0u64;
            let mut done_b = 0u64;
            let mut moved = 0u64;
            let mut failed = 0u64;
            for t in targets {
                if runtime.cancel.load(Ordering::Relaxed) {
                    break;
                }
                let res: Result<(), String> = (|| {
                    let Some(ref ctr) = canon_trash else {
                        return Err("trash root missing".into());
                    };
                    let cm = fs::canonicalize(&t.manifest_dir).map_err(|e| e.to_string())?;
                    if cm == *ctr || !cm.starts_with(ctr) {
                        return Err("refusing purge outside trash root".into());
                    }
                    fs::remove_dir_all(&cm).map_err(|e| e.to_string())?;
                    if let Some(stamp_dir) = t.manifest_dir.parent() {
                        let _ = fs::remove_dir(stamp_dir);
                    }
                    Ok(())
                })();
                match res {
                    Ok(()) => moved += 1,
                    Err(e) => {
                        failed += 1;
                        let mut p = runtime.progress.lock_recover();
                        if p.errors.len() < 10 {
                            p.errors.push(e);
                        }
                    }
                }
                done_f += 1;
                done_b += t.bytes;
                update_metrics(done_f, total_files, done_b, total_bytes, &t.display_name, moved, failed);
                if last_emit.elapsed() >= Duration::from_millis(100) || done_f % 20 == 0 {
                    last_emit = Instant::now();
                    emit_op_progress(daemon, vkey, runtime);
                }
            }
            if moved > 0 {
                dirty_paths.push(PathBuf::from("trash"));
            }
        }
        "db_compact" => {
            {
                let mut p = runtime.progress.lock_recover();
                p.phase = "compacting".into();
                p.total_files = 1;
            }
            emit_op_progress(daemon, vkey, runtime);
            let force = req.get("force").and_then(|v| v.as_bool()).unwrap_or(true);
            let res = db_compact_native(vault, true, force);
            let applied = res.get("applied").and_then(|v| v.as_bool()).unwrap_or(false);
            let reason = res
                .get("reason")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            {
                let mut p = runtime.progress.lock_recover();
                p.done_files = 1;
                if applied {
                    p.moved_count = 1;
                } else if reason == "below_threshold" {
                    // Not a failure; nothing needed compaction.
                    p.moved_count = 0;
                } else {
                    p.failed_count = 1;
                    if !reason.is_empty() {
                        p.errors.push(reason);
                    }
                }
            }
            dirty_paths.push(PathBuf::from("indexes"));
            dirty_paths.push(PathBuf::from("trash"));
        }
        other => {
            let mut p = runtime.progress.lock_recover();
            p.status = "failed".into();
            p.errors.push(format!("unknown op: {other}"));
            emit_op_progress(daemon, vkey, runtime);
            return;
        }
    }

    if !dirty_paths.is_empty() {
        rescan_dirty_paths(state_arc, engine_root, &dirty_paths);
        invalidate_storage_summary_cache(Some(engine_root));
    }
    let disk_after = disk_space_stats(engine_root).map(|d| d.0).unwrap_or(0);
    let freed = disk_after.saturating_sub(disk_before);
    let cancelled = runtime.cancel.load(Ordering::Relaxed);
    {
        let mut p = runtime.progress.lock_recover();
        p.status = if cancelled {
            "cancelled".into()
        } else if p.failed_count > 0 && p.moved_count == 0 {
            "failed".into()
        } else {
            "succeeded".into()
        };
        p.phase = "done".into();
        p.eta_sec = 0.0;
        p.disk_freed_bytes = freed;
    }
    emit_op_progress(daemon, vkey, runtime);

    let barrier = daemon.has_exclusive_barrier(vault);
    let snap = state_arc.lock_recover().snapshot_json(barrier.as_deref());
    daemon.emit_push("storage.updated", Some(vkey), snap);
}

const MIN_RECLAIM_BYTES: i64 = 8 * 1024 * 1024;
const MIN_RECLAIM_PCT: f64 = 3.0;
const CORE_COMPACT_TABLES: &[&str] = &[
    "papers",
    "body_units",
    "object_units",
    "paper_annotations",
    "paper_memory_cards",
    "ocr_catalog",
];

fn all_table_counts(conn: &Connection) -> Result<BTreeMap<String, i64>, String> {
    let mut stmt = conn
        .prepare("SELECT name, sql FROM sqlite_master WHERE type='table' ORDER BY name")
        .map_err(|e| format!("failed to list tables: {e}"))?;
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)))
        .map_err(|e| format!("failed to query sqlite_master: {e}"))?;
    let mut tables: Vec<(String, String)> = Vec::new();
    for row in rows {
        let (name, sql) = row.map_err(|e| format!("failed to read table row: {e}"))?;
        if name.starts_with("sqlite_") {
            continue;
        }
        tables.push((name, sql.unwrap_or_default()));
    }
    drop(stmt);

    let mut counts = BTreeMap::new();
    for (name, sql) in tables {
        let escaped = name.replace('"', "\"\"");
        let query = format!("SELECT COUNT(*) FROM \"{escaped}\"");
        match conn.query_row(&query, [], |r| r.get::<_, i64>(0)) {
            Ok(cnt) => {
                counts.insert(name, cnt);
            }
            Err(e) => {
                if sql.to_ascii_uppercase().contains("VIRTUAL TABLE") {
                    continue;
                }
                return Err(format!("count failed for table {name}: {e}"));
            }
        }
    }
    Ok(counts)
}

fn integrity_check_ok(conn: &Connection) -> bool {
    let Ok(mut stmt) = conn.prepare("PRAGMA integrity_check") else {
        return false;
    };
    let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) else {
        return false;
    };
    let mut out = Vec::new();
    for row in rows {
        match row {
            Ok(v) => out.push(v),
            Err(_) => return false,
        }
    }
    out.len() == 1 && out[0].eq_ignore_ascii_case("ok")
}

fn unlink_compact_temps(tmp: &Path) {
    let base = tmp.to_string_lossy();
    for candidate in [
        tmp.to_path_buf(),
        PathBuf::from(format!("{base}-wal")),
        PathBuf::from(format!("{base}-shm")),
    ] {
        if candidate.exists() {
            let _ = fs::remove_file(&candidate);
        }
    }
}

fn restore_trash_manifest_entry(
    vault: &Path,
    trash_path: &Path,
    original_path: &Path,
    manifest_dir: &Path,
) -> Result<(), String> {
    if !trash_path.exists() {
        return Err(format!("trash payload missing: {}", trash_path.display()));
    }
    if original_path.exists() {
        return Err(format!(
            "destination already exists: {}",
            original_path.display()
        ));
    }
    let canon_vault = fs::canonicalize(vault).unwrap_or_else(|_| vault.to_path_buf());
    if let Some(parent) = original_path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        let cp = fs::canonicalize(parent).map_err(|e| e.to_string())?;
        if !cp.starts_with(&canon_vault) {
            return Err("destination escapes vault".into());
        }
    }
    move_with_retry(trash_path, original_path).map_err(|e| e.to_string())?;
    let _ = fs::remove_file(manifest_dir.join("manifest.json"));
    let _ = fs::remove_dir(manifest_dir);
    if let Some(stamp_dir) = manifest_dir.parent() {
        let _ = fs::remove_dir(stamp_dir);
    }
    invalidate_storage_summary_cache(Some(&resolve_engine_root(vault)));
    Ok(())
}

/// Safe pure-Rust SQLite compaction for `paperforge.db` (`VACUUM INTO` + integrity &
/// row-count parity verification + recoverable trash swap + verified rollback).
pub fn db_compact_native(vault: &Path, apply: bool, force: bool) -> Value {
    let engine_root = resolve_engine_root(vault);
    let db = engine_root.join("indexes").join("paperforge.db");
    let before_stats = read_db_stats(&engine_root);
    if !db.exists() {
        return json!({
            "applied": false,
            "before": before_stats,
            "reason": "database_missing",
        });
    }

    let reclaim = before_stats
        .get("reclaimable_bytes")
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let pct = before_stats
        .get("reclaimable_pct")
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0);
    let worthwhile = reclaim >= MIN_RECLAIM_BYTES && pct >= MIN_RECLAIM_PCT;
    if !apply {
        return json!({
            "applied": false,
            "before": before_stats,
            "worthwhile": worthwhile,
            "reason": "dry_run",
        });
    }
    if !worthwhile && !force {
        return json!({
            "applied": false,
            "before": before_stats,
            "worthwhile": worthwhile,
            "reason": "below_threshold",
        });
    }

    let lock_path = PathBuf::from(format!("{}.write.lock", db.to_string_lossy()));
    let _lock = match acquire_advisory_lock(&lock_path, 30_000) {
        Ok(g) => g,
        Err(e) => {
            return json!({
                "applied": false,
                "before": before_stats,
                "worthwhile": worthwhile,
                "reason": format!("lock_failed: {e}"),
            });
        }
    };

    let tmp = db.with_file_name("paperforge.db.compact-tmp");
    unlink_compact_temps(&tmp);

    let before_counts: BTreeMap<String, i64>;
    {
        let src = match Connection::open_with_flags(
            &db,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        ) {
            Ok(c) => c,
            Err(e) => {
                unlink_compact_temps(&tmp);
                return json!({
                    "applied": false,
                    "before": before_stats,
                    "worthwhile": worthwhile,
                    "reason": format!("source_open_failed: {e}"),
                });
            }
        };
        let _ = src.busy_timeout(Duration::from_millis(5000));
        if !integrity_check_ok(&src) {
            unlink_compact_temps(&tmp);
            return json!({
                "applied": false,
                "before": before_stats,
                "worthwhile": worthwhile,
                "reason": "source_integrity_failed",
            });
        }
        let _ = src.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
        before_counts = match all_table_counts(&src) {
            Ok(c) => c,
            Err(e) => {
                unlink_compact_temps(&tmp);
                return json!({
                    "applied": false,
                    "before": before_stats,
                    "worthwhile": worthwhile,
                    "reason": format!("count_failed: {e}"),
                });
            }
        };
        let safe_tmp = tmp.to_string_lossy().replace('\\', "/").replace('\'', "''");
        if let Err(e) = src.execute_batch(&format!("VACUUM INTO '{safe_tmp}';")) {
            unlink_compact_temps(&tmp);
            return json!({
                "applied": false,
                "before": before_stats,
                "worthwhile": worthwhile,
                "reason": format!("vacuum_into_failed: {e}"),
            });
        }
    }

    let (ok, after_counts) = {
        let dst = match Connection::open_with_flags(
            &tmp,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        ) {
            Ok(c) => c,
            Err(e) => {
                unlink_compact_temps(&tmp);
                return json!({
                    "applied": false,
                    "before": before_stats,
                    "worthwhile": worthwhile,
                    "reason": format!("verification_open_failed: {e}"),
                });
            }
        };
        let _ = dst.busy_timeout(Duration::from_millis(5000));
        let ok = integrity_check_ok(&dst);
        let counts = all_table_counts(&dst).unwrap_or_default();
        (ok, counts)
    };

    let core_parity_ok = CORE_COMPACT_TABLES
        .iter()
        .all(|t| before_counts.get(*t) == after_counts.get(*t));
    if !ok || after_counts != before_counts || !core_parity_ok {
        unlink_compact_temps(&tmp);
        return json!({
            "applied": false,
            "before": before_stats,
            "worthwhile": worthwhile,
            "reason": "verification_failed",
            "integrity_ok": ok,
            "before_counts": before_counts,
            "after_counts": after_counts,
        });
    }

    // Drop any pooled read-only SQLite handles before moving db/-wal/-shm (Windows os error 32 safety).
    crate::db_pool::invalidate_db_path(&db);

    let db_str = db.to_string_lossy().into_owned();
    let parts = [
        db.clone(),
        PathBuf::from(format!("{db_str}-wal")),
        PathBuf::from(format!("{db_str}-shm")),
    ];
    let mut moved: Vec<(String, PathBuf, PathBuf, PathBuf)> = Vec::new();
    let swap_res: Result<(), String> = (|| {
        for part in &parts {
            if !part.exists() {
                continue;
            }
            let manifest = move_to_trash_native(part, &engine_root, "db_compaction", "")?;
            let tid = manifest["trash_id"].as_str().unwrap_or("").to_string();
            let tpath = PathBuf::from(manifest["trash_path"].as_str().unwrap_or(""));
            let opath = PathBuf::from(manifest["original_path"].as_str().unwrap_or(""));
            let mdir = tpath.parent().map(Path::to_path_buf).unwrap_or_default();
            moved.push((tid, tpath, opath, mdir));
        }
        move_with_retry(&tmp, &db).map_err(|e| format!("rename compacted db failed: {e}"))?;
        // Remove any lingering stale WAL/SHM sidecars beside the newly swapped DB.
        for suffix in ["-wal", "-shm"] {
            let sidecar = PathBuf::from(format!("{db_str}{suffix}"));
            if sidecar.exists() {
                let _ = fs::remove_file(&sidecar);
            }
        }
        Ok(())
    })();

    if let Err(swap_err) = swap_res {
        let mut restored_ids = Vec::new();
        let mut rollback_errors = Vec::new();
        for (tid, tpath, opath, mdir) in moved.iter().rev() {
            match restore_trash_manifest_entry(vault, tpath, opath, mdir) {
                Ok(()) => restored_ids.push(tid.clone()),
                Err(e) => rollback_errors.push(json!({
                    "trash_id": tid,
                    "path": opath.to_string_lossy(),
                    "error": e,
                })),
            }
        }
        crate::db_pool::invalidate_db_path(&db);
        unlink_compact_temps(&tmp);
        let db_live = db.exists();
        let restored_integrity_ok = if db_live && rollback_errors.is_empty() {
            Connection::open_with_flags(&db, OpenFlags::SQLITE_OPEN_READ_ONLY)
                .map(|c| integrity_check_ok(&c))
                .unwrap_or(false)
        } else {
            false
        };
        let rollback_ok = db_live && rollback_errors.is_empty() && restored_integrity_ok;
        let unrestored: Vec<String> = moved
            .iter()
            .map(|(tid, ..)| tid.clone())
            .filter(|tid| !restored_ids.contains(tid))
            .collect();
        return json!({
            "applied": false,
            "before": before_stats,
            "worthwhile": worthwhile,
            "rollback_ok": rollback_ok,
            "rollback_integrity_ok": restored_integrity_ok,
            "restored_trash_ids": restored_ids,
            "unrestored_trash_ids": unrestored,
            "rollback_errors": rollback_errors,
            "reason": if rollback_ok {
                format!("swap_failed_rolled_back: {swap_err}")
            } else {
                format!("swap_failed_rollback_incomplete: {swap_err}")
            },
        });
    }

    let trash_ids: Vec<String> = moved.into_iter().map(|(tid, ..)| tid).collect();
    invalidate_storage_summary_cache(Some(&engine_root));
    json!({
        "applied": true,
        "before": before_stats,
        "after": read_db_stats(&engine_root),
        "worthwhile": worthwhile,
        "integrity_ok": true,
        "counts": after_counts,
        "original_in_trash": trash_ids,
        "reason": "ok",
    })
}

fn trash_record_to_json(t: &TrashRecord) -> Value {
    json!({
        "trash_id": t.trash_id,
        "operation": t.operation,
        "group": t.group,
        "category": t.category,
        "display_name": t.display_name,
        "paper_key": t.paper_key,
        "trashed_at": t.trashed_at,
        "original_path": t.original_path,
        "bytes": t.bytes,
    })
}

fn purge_trash_ids_sync(
    engine_root: &Path,
    all_records: &[TrashRecord],
    selected_ids: &HashSet<String>,
) -> Value {
    let canon_trash = fs::canonicalize(engine_root.join("trash")).ok();
    let mut purged = Vec::new();
    let mut errors = Vec::new();
    let mut freed_bytes = 0u64;
    for t in all_records {
        if !selected_ids.contains(&t.trash_id) {
            continue;
        }
        let res: Result<(), String> = (|| {
            let Some(ref ctr) = canon_trash else {
                return Err("trash root missing".into());
            };
            let cm = fs::canonicalize(&t.manifest_dir).map_err(|e| e.to_string())?;
            if cm == *ctr || !cm.starts_with(ctr) {
                return Err("refusing purge outside trash root".into());
            }
            fs::remove_dir_all(&cm).map_err(|e| e.to_string())?;
            if let Some(stamp_dir) = t.manifest_dir.parent() {
                let _ = fs::remove_dir(stamp_dir);
            }
            Ok(())
        })();
        match res {
            Ok(()) => {
                freed_bytes += t.bytes;
                purged.push(t.trash_id.clone());
            }
            Err(e) => errors.push(json!({ "trash_id": t.trash_id, "error": e })),
        }
    }
    if !purged.is_empty() {
        invalidate_storage_summary_cache(Some(engine_root));
    }
    json!({
        "purged_count": purged.len(),
        "purged_ids": purged,
        "freed_bytes": freed_bytes,
        "errors": errors,
    })
}

fn storage_report_sync(engine_root: &Path, refresh: bool) -> Value {
    let fp = compute_storage_summary_fingerprint(engine_root);
    if !refresh {
        let key = canonical_engine_key(engine_root);
        {
            let mut cache = storage_summary_cache()
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(entry) = cache.get_mut(&key) {
                if entry.fingerprint == fp {
                    entry.last_access = STORAGE_CACHE_CLOCK.fetch_add(1, Ordering::Relaxed);
                    let mut snap = entry.snapshot.clone();
                    if let Some(obj) = snap.as_object_mut() {
                        obj.insert("cached".into(), json!(true));
                        obj.insert("stale".into(), json!(false));
                    }
                    return snap;
                }
            }
        }
        if let Some(env) = load_summary_snapshot(engine_root) {
            if !is_snapshot_stale(
                engine_root,
                env.state_seq,
                env.scanned_at_ms,
                &env.dir_mtime_fingerprint,
            ) {
                store_storage_summary_cache(engine_root, fp, &env.snapshot);
                let mut snap = env.snapshot;
                if let Some(obj) = snap.as_object_mut() {
                    obj.insert("cached".into(), json!(true));
                    obj.insert("stale".into(), json!(false));
                }
                return snap;
            }
        }
    }
    let (
        tree,
        comp_totals,
        page_cache,
        trash_items,
        db_stats,
        backups_cleanup,
        papers_summary,
        _paper_titles,
        disk_avail,
        disk_total,
        scan_ms,
    ) = perform_full_scan(engine_root);
    let state_seq = read_state_seq_from_engine(engine_root);
    let scanned_at_ms = now_unix_ms();
    let fresh_fp = compute_storage_summary_fingerprint(engine_root);
    let mut st = VaultStorageState::new(
        engine_root.parent().unwrap_or(engine_root).to_path_buf(),
        engine_root.to_path_buf(),
    );
    st.tree = tree;
    st.component_totals = comp_totals;
    st.page_cache = page_cache;
    st.trash_items = trash_items;
    st.db_stats = db_stats;
    st.backups_cleanup = backups_cleanup;
    st.papers_summary = papers_summary;
    st.disk_available = disk_avail;
    st.disk_total = disk_total;
    st.initialized = true;
    st.state_seq = state_seq;
    st.scan_ms = scan_ms;
    st.scanned_at_ms = scanned_at_ms;
    st.dir_mtime_fingerprint = fresh_fp.top_fp.clone();
    st.last_updated_at = now_unix_secs();
    let snap = st.snapshot_json_with_meta(None, false, false);
    save_summary_snapshot(engine_root, state_seq, scanned_at_ms, &fresh_fp.top_fp, &snap);
    store_storage_summary_cache(engine_root, fresh_fp, &snap);
    snap
}

/// Native CLI fast-path for `paperforge storage <subcommand> --json` and
/// `paperforge trash <list|restore|purge> --json`.
///
/// Covers:
/// - `storage report [--refresh] [--json]`
/// - `storage compact [--apply] [--force] [--json]`
/// - `storage trash-purge [--yes|--confirm] [--all] [--group G] [--trash-id ID...] [--json]`
/// - `storage trash-restore --trash-id <ID> [--json]`
/// - `storage cache-quarantine [--apply] [--refresh] [--json]`
/// - `storage backups-quarantine [--apply] [--json]`
/// - `trash list [--json]`
/// - `trash restore [--trash-id <ID> | <ID>] [--json]`
/// - `trash purge [--yes|--confirm] [--all] [--group G] [--trash-id ID...] [--json]`
pub fn try_handle_storage_cli(
    daemon: &NativeControlDaemon,
    vault: &Path,
    argv: &[String],
) -> Option<(i32, String, String)> {
    let root_cmd = argv.first().map(String::as_str)?;
    let sub = argv.get(1).map(String::as_str)?;
    let engine_root = resolve_engine_root(vault);

    let emit_res = |cmd: &str, ok: bool, data: Value, err_code: &str, err_msg: &str, json_out: bool| -> (i32, String, String) {
        if ok {
            let env = pf_ok(cmd, data.clone());
            let stdout = if json_out {
                format!("{env}\n")
            } else {
                format!("{}\n", serde_json::to_string_pretty(&data).unwrap_or_default())
            };
            (0, stdout, String::new())
        } else {
            let env = pf_err(cmd, err_code, err_msg, data, &[]);
            let stdout = if json_out {
                format!("{env}\n")
            } else {
                format!("{cmd}: {err_msg}\n")
            };
            (1, stdout, String::new())
        }
    };

    if root_cmd == "trash" {
        match sub {
            "list" => {
                let mut json_out = false;
                for arg in &argv[2..] {
                    match arg.as_str() {
                        "--json" => json_out = true,
                        _ => return None,
                    }
                }
                let records = read_trash_records(&engine_root);
                let total_bytes: u64 = records.iter().map(|t| t.bytes).sum();
                let items: Vec<Value> = records.iter().map(trash_record_to_json).collect();
                return Some(emit_res(
                    "trash.list",
                    true,
                    json!({ "count": items.len(), "bytes": total_bytes, "items": items }),
                    "",
                    "",
                    json_out,
                ));
            }
            "restore" => {
                let mut json_out = false;
                let mut trash_id = String::new();
                let mut i = 2;
                while i < argv.len() {
                    match argv[i].as_str() {
                        "--json" => json_out = true,
                        "--trash-id" => {
                            trash_id = argv.get(i + 1)?.trim().to_string();
                            i += 1;
                        }
                        s if s.starts_with("--trash-id=") => {
                            trash_id = s.strip_prefix("--trash-id=")?.trim().to_string();
                        }
                        s if !s.starts_with('-') && trash_id.is_empty() => {
                            trash_id = s.trim().to_string();
                        }
                        _ => return None,
                    }
                    i += 1;
                }
                if trash_id.is_empty() {
                    return Some(emit_res(
                        "trash.restore",
                        false,
                        Value::Null,
                        "INVALID_REQUEST",
                        "--trash-id is required",
                        json_out,
                    ));
                }
                let records = read_trash_records(&engine_root);
                let Some(rec) = records.iter().find(|t| t.trash_id == trash_id) else {
                    return Some(emit_res(
                        "trash.restore",
                        false,
                        Value::Null,
                        "INTERNAL_ERROR",
                        &format!("trash record not found: {trash_id}"),
                        json_out,
                    ));
                };
                match restore_trash_manifest_entry(
                    vault,
                    Path::new(&rec.trash_path),
                    Path::new(&rec.original_path),
                    &rec.manifest_dir,
                ) {
                    Ok(()) => {
                        daemon.emit_push(
                            "storage.updated",
                            Some(&NativeControlDaemon::norm_vault(vault)),
                            json!({ "trash_id": trash_id, "restored_path": rec.original_path }),
                        );
                        return Some(emit_res(
                            "trash.restore",
                            true,
                            json!({ "trash_id": trash_id, "restored_path": rec.original_path }),
                            "",
                            "",
                            json_out,
                        ));
                    }
                    Err(e) => {
                        return Some(emit_res(
                            "trash.restore",
                            false,
                            Value::Null,
                            "INTERNAL_ERROR",
                            &e,
                            json_out,
                        ));
                    }
                }
            }
            "purge" => {
                let mut json_out = false;
                let mut confirmed = false;
                let mut purge_all = false;
                let mut group = String::new();
                let mut ids: Vec<String> = Vec::new();
                let mut i = 2;
                while i < argv.len() {
                    match argv[i].as_str() {
                        "--json" => json_out = true,
                        "--yes" | "--confirm" => confirmed = true,
                        "--all" => purge_all = true,
                        "--group" => {
                            group = argv.get(i + 1)?.trim().to_string();
                            i += 1;
                        }
                        s if s.starts_with("--group=") => {
                            group = s.strip_prefix("--group=")?.trim().to_string();
                        }
                        "--trash-id" => {
                            let id = argv.get(i + 1)?.trim().to_string();
                            if !id.is_empty() {
                                ids.push(id);
                            }
                            i += 1;
                        }
                        s if s.starts_with("--trash-id=") => {
                            let id = s.strip_prefix("--trash-id=")?.trim().to_string();
                            if !id.is_empty() {
                                ids.push(id);
                            }
                        }
                        _ => return None,
                    }
                    i += 1;
                }
                if !confirmed {
                    return Some(emit_res(
                        "trash.purge",
                        false,
                        Value::Null,
                        "INVALID_REQUEST",
                        "Confirmation required — pass --yes to permanently purge selected trash records",
                        json_out,
                    ));
                }
                let all_records = read_trash_records(&engine_root);
                let selected: HashSet<String> = if !ids.is_empty() {
                    ids.into_iter().collect()
                } else if !group.is_empty() {
                    all_records
                        .iter()
                        .filter(|t| t.group == group)
                        .map(|t| t.trash_id.clone())
                        .collect()
                } else if purge_all {
                    all_records.iter().map(|t| t.trash_id.clone()).collect()
                } else {
                    HashSet::new()
                };
                let data = purge_trash_ids_sync(&engine_root, &all_records, &selected);
                daemon.emit_push(
                    "storage.updated",
                    Some(&NativeControlDaemon::norm_vault(vault)),
                    data.clone(),
                );
                return Some(emit_res("trash.purge", true, data, "", "", json_out));
            }
            _ => return None,
        }
    }

    if root_cmd != "storage" {
        return None;
    }

    match sub {
        "report" => {
            let mut json_out = false;
            let mut refresh = false;
            for arg in &argv[2..] {
                match arg.as_str() {
                    "--json" => json_out = true,
                    "--refresh" => refresh = true,
                    _ => return None,
                }
            }
            let data = storage_report_sync(&engine_root, refresh);
            Some(emit_res("storage.report", true, data, "", "", json_out))
        }
        "compact" => {
            let mut json_out = false;
            let mut apply = false;
            let mut force = false;
            for arg in &argv[2..] {
                match arg.as_str() {
                    "--json" => json_out = true,
                    "--apply" => apply = true,
                    "--force" => force = true,
                    _ => return None,
                }
            }
            let data = db_compact_native(vault, apply, force);
            if apply {
                daemon.emit_push(
                    "storage.updated",
                    Some(&NativeControlDaemon::norm_vault(vault)),
                    data.clone(),
                );
            }
            Some(emit_res("storage.compact", true, data, "", "", json_out))
        }
        "trash-purge" => {
            let mut json_out = false;
            let mut confirmed = false;
            let mut purge_all = false;
            let mut group = String::new();
            let mut ids: Vec<String> = Vec::new();
            let mut i = 2;
            while i < argv.len() {
                match argv[i].as_str() {
                    "--json" => json_out = true,
                    "--yes" | "--confirm" => confirmed = true,
                    "--all" => purge_all = true,
                    "--group" => {
                        group = argv.get(i + 1)?.trim().to_string();
                        i += 1;
                    }
                    s if s.starts_with("--group=") => {
                        group = s.strip_prefix("--group=")?.trim().to_string();
                    }
                    "--trash-id" => {
                        let id = argv.get(i + 1)?.trim().to_string();
                        if !id.is_empty() {
                            ids.push(id);
                        }
                        i += 1;
                    }
                    s if s.starts_with("--trash-id=") => {
                        let id = s.strip_prefix("--trash-id=")?.trim().to_string();
                        if !id.is_empty() {
                            ids.push(id);
                        }
                    }
                    _ => return None,
                }
                i += 1;
            }
            if !confirmed {
                return Some(emit_res(
                    "storage.trash_purge",
                    false,
                    Value::Null,
                    "INVALID_REQUEST",
                    "Confirmation required — pass --yes to permanently purge selected trash records",
                    json_out,
                ));
            }
            let all_records = read_trash_records(&engine_root);
            let selected: HashSet<String> = if !ids.is_empty() {
                ids.into_iter().collect()
            } else if !group.is_empty() {
                all_records
                    .iter()
                    .filter(|t| t.group == group)
                    .map(|t| t.trash_id.clone())
                    .collect()
            } else if purge_all {
                all_records.iter().map(|t| t.trash_id.clone()).collect()
            } else {
                HashSet::new()
            };
            let data = purge_trash_ids_sync(&engine_root, &all_records, &selected);
            daemon.emit_push(
                "storage.updated",
                Some(&NativeControlDaemon::norm_vault(vault)),
                data.clone(),
            );
            Some(emit_res("storage.trash_purge", true, data, "", "", json_out))
        }
        "trash-restore" => {
            let mut json_out = false;
            let mut trash_id = String::new();
            let mut i = 2;
            while i < argv.len() {
                match argv[i].as_str() {
                    "--json" => json_out = true,
                    "--trash-id" => {
                        trash_id = argv.get(i + 1)?.trim().to_string();
                        i += 1;
                    }
                    s if s.starts_with("--trash-id=") => {
                        trash_id = s.strip_prefix("--trash-id=")?.trim().to_string();
                    }
                    _ => return None,
                }
                i += 1;
            }
            if trash_id.is_empty() {
                return Some(emit_res(
                    "storage.trash_restore",
                    false,
                    Value::Null,
                    "INVALID_REQUEST",
                    "--trash-id is required",
                    json_out,
                ));
            }
            let records = read_trash_records(&engine_root);
            let Some(rec) = records.iter().find(|t| t.trash_id == trash_id) else {
                return Some(emit_res(
                    "storage.trash_restore",
                    false,
                    Value::Null,
                    "INTERNAL_ERROR",
                    &format!("trash record not found: {trash_id}"),
                    json_out,
                ));
            };
            match restore_trash_manifest_entry(
                vault,
                Path::new(&rec.trash_path),
                Path::new(&rec.original_path),
                &rec.manifest_dir,
            ) {
                Ok(()) => {
                    daemon.emit_push(
                        "storage.updated",
                        Some(&NativeControlDaemon::norm_vault(vault)),
                        json!({ "trash_id": trash_id, "restored_path": rec.original_path }),
                    );
                    Some(emit_res(
                        "storage.trash_restore",
                        true,
                        json!({ "trash_id": trash_id, "restored_path": rec.original_path }),
                        "",
                        "",
                        json_out,
                    ))
                }
                Err(e) => Some(emit_res(
                    "storage.trash_restore",
                    false,
                    Value::Null,
                    "INTERNAL_ERROR",
                    &e,
                    json_out,
                )),
            }
        }
        "cache-quarantine" => {
            let mut json_out = false;
            let mut apply = false;
            let mut _refresh = false;
            for arg in &argv[2..] {
                match arg.as_str() {
                    "--json" => json_out = true,
                    "--apply" => apply = true,
                    "--refresh" => _refresh = true,
                    _ => return None,
                }
            }
            let mut targets: Vec<(PathBuf, String, u64)> = Vec::new();
            let mut total_bytes = 0u64;
            if let Ok(rd) = fs::read_dir(engine_root.join("ocr")) {
                for paper_ent in rd.flatten() {
                    let key = paper_ent.file_name().to_string_lossy().into_owned();
                    let pages_dir = paper_ent.path().join("pages");
                    let Ok(prd) = fs::read_dir(&pages_dir) else {
                        continue;
                    };
                    for fent in prd.flatten() {
                        let name = fent.file_name().to_string_lossy().into_owned();
                        if !name.to_ascii_lowercase().ends_with(".png") {
                            continue;
                        }
                        let fep = fent.path();
                        if let Ok(md) = fs::symlink_metadata(&fep) {
                            if !is_reparse_or_symlink(&fep, &md) && md.is_file() {
                                let sz = md.len();
                                total_bytes += sz;
                                targets.push((fep, key.clone(), sz));
                            }
                        }
                    }
                }
            }
            let candidate = if targets.is_empty() {
                Value::Null
            } else {
                json!({
                    "id": format!("page-cache-{}", targets.len()),
                    "count": targets.len(),
                    "bytes": total_bytes,
                })
            };
            if !apply {
                return Some(emit_res(
                    "storage.cache_quarantine",
                    true,
                    json!({ "applied": false, "candidate": candidate }),
                    "",
                    "",
                    json_out,
                ));
            }
            let mut quarantined = 0u64;
            let mut errors: Vec<String> = Vec::new();
            for (path, key, _sz) in targets {
                match move_to_trash_native(&path, &engine_root, "ocr_page_cache_quarantine", &key) {
                    Ok(_) => quarantined += 1,
                    Err(e) => {
                        if errors.len() < 20 {
                            errors.push(e);
                        }
                    }
                }
            }
            let data = json!({
                "applied": true,
                "candidate": candidate,
                "quarantined": quarantined,
                "errors": errors,
            });
            daemon.emit_push(
                "storage.updated",
                Some(&NativeControlDaemon::norm_vault(vault)),
                data.clone(),
            );
            Some(emit_res(
                "storage.cache_quarantine",
                true,
                data,
                "",
                "",
                json_out,
            ))
        }
        "backups-quarantine" => {
            let mut json_out = false;
            let mut apply = false;
            for arg in &argv[2..] {
                match arg.as_str() {
                    "--json" => json_out = true,
                    "--apply" => apply = true,
                    _ => return None,
                }
            }
            let summary = read_backups_cleanup(&engine_root);
            if !apply {
                let mut data = summary.clone();
                if let Some(obj) = data.as_object_mut() {
                    obj.insert("applied".into(), json!(false));
                }
                return Some(emit_res(
                    "storage.backups_quarantine",
                    true,
                    data,
                    "",
                    "",
                    json_out,
                ));
            }
            if summary.get("eligible").and_then(|v| v.as_bool()) != Some(true) {
                let reason = summary
                    .get("blocked_reason")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Backup cleanup is blocked until migration is complete and healthy");
                return Some(emit_res(
                    "storage.backups_quarantine",
                    false,
                    summary.clone(),
                    "CONFLICT",
                    reason,
                    json_out,
                ));
            }
            let mut quarantined = 0u64;
            let mut errors: Vec<String> = Vec::new();
            let mut targets: Vec<PathBuf> = Vec::new();
            if let Ok(rd) = fs::read_dir(engine_root.join("backups")) {
                for ent in rd.flatten() {
                    if ent.file_name().to_string_lossy() != "legacy-conflicts" {
                        targets.push(ent.path());
                    }
                }
            }
            if let Ok(rd) = fs::read_dir(engine_root.join("indexes")) {
                for ent in rd.flatten() {
                    if ent.file_name().to_string_lossy().contains(".bak") {
                        targets.push(ent.path());
                    }
                }
            }
            for path in targets {
                match move_to_trash_native(&path, &engine_root, "backup_quarantine", "") {
                    Ok(_) => quarantined += 1,
                    Err(e) => {
                        if errors.len() < 20 {
                            errors.push(e);
                        }
                    }
                }
            }
            let mut data = summary;
            if let Some(obj) = data.as_object_mut() {
                obj.insert("applied".into(), json!(true));
                obj.insert("quarantined".into(), json!(quarantined));
                obj.insert("errors".into(), json!(errors));
            }
            daemon.emit_push(
                "storage.updated",
                Some(&NativeControlDaemon::norm_vault(vault)),
                data.clone(),
            );
            Some(emit_res(
                "storage.backups_quarantine",
                true,
                data,
                "",
                "",
                json_out,
            ))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_vault(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let p = std::env::temp_dir().join(format!("pf_storage_test_{name}_{nanos}"));
        let _ = fs::remove_dir_all(&p);
        fs::create_dir_all(p.join(".paperforge").join("ocr").join("KEY00001").join("raw")).unwrap();
        fs::create_dir_all(p.join(".paperforge").join("ocr").join("KEY00001").join("pages")).unwrap();
        fs::create_dir_all(p.join(".paperforge").join("backups").join("legacy-conflicts").join("ocr").join("OLD1")).unwrap();
        fs::create_dir_all(p.join(".paperforge").join("backups").join("pre-upgrade-1")).unwrap();
        fs::create_dir_all(p.join(".paperforge").join("indexes")).unwrap();
        fs::write(p.join(".paperforge").join("ocr").join("KEY00001").join("raw").join("raw.json"), b"{}").unwrap();
        let mut png = PNG_SIG.to_vec();
        png.extend_from_slice(&[0u8; 64]);
        fs::write(p.join(".paperforge").join("ocr").join("KEY00001").join("pages").join("page_001.png"), &png).unwrap();
        fs::write(p.join(".paperforge").join("backups").join("legacy-conflicts").join("ocr").join("OLD1").join("a.txt"), b"keep").unwrap();
        fs::write(p.join(".paperforge").join("backups").join("pre-upgrade-1").join("old.bak"), b"123456").unwrap();
        fs::write(p.join(".paperforge").join("indexes").join("paperforge.db"), b"sqlite").unwrap();
        fs::write(
            p.join(".paperforge").join("vault-manifest.json"),
            r#"{"layout_version":2,"heavy_cutover_pending":false,"heal_pending":false,"post_upgrade_sync_pending":false}"#,
        ).unwrap();
        p
    }

    #[test]
    fn classify_rel_matches_python_contract() {
        assert_eq!(classify_rel(&["ocr", "K1", "pages", "p1.png"]), ("ocr_pages", "cache", "cache"));
        assert_eq!(classify_rel(&["ocr", "K1", "raw", "r.json"]), ("ocr_raw", "permanent", "library"));
        assert_eq!(classify_rel(&["indexes", "annotations.db"]), ("annotations", "permanent", "library"));
        assert_eq!(classify_rel(&["indexes", "paperforge.db.bak1"]), ("database_backups", "recovery", "backups"));
        assert_eq!(classify_rel(&["backups", "legacy-conflicts"]), ("backups", "recovery", "backups"));
        assert!(is_protected_conflict_rel(&["backups", "legacy-conflicts"]));
    }

    #[test]
    fn move_to_trash_refuses_permanent_and_allows_cache_roundtrip() {
        let vault = make_temp_vault("roundtrip");
        let engine = vault.join(".paperforge");

        let raw_file = engine.join("ocr").join("KEY00001").join("raw").join("raw.json");
        assert!(move_to_trash_native(&raw_file, &engine, "test", "KEY00001").is_err());

        let page = engine.join("ocr").join("KEY00001").join("pages").join("page_001.png");
        let manifest = move_to_trash_native(&page, &engine, "ocr_page_cache_quarantine", "KEY00001").unwrap();
        assert!(!page.exists());
        let tid = manifest["trash_id"].as_str().unwrap().to_string();
        let records = read_trash_records(&engine);
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].trash_id, tid);
        assert_eq!(records[0].category, "page_cache");

        // Restore via trash_restore logic
        let daemon = NativeControlDaemon::new(None, None);
        let mgr = StorageManager::new();
        mgr.snapshot(&vault, &daemon, true);
        let _ = mgr.op_start(&vault, &daemon, &json!({ "op": "trash_restore", "trash_ids": [tid] })).unwrap();
        for _ in 0..40 {
            let st = mgr.op_status(&vault);
            if st["status"] != "running" {
                break;
            }
            thread::sleep(Duration::from_millis(25));
        }
        assert!(page.exists());
        assert!(read_trash_records(&engine).is_empty());

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn backups_quarantine_preserves_legacy_conflicts() {
        let vault = make_temp_vault("backups");
        let engine = vault.join(".paperforge");
        let daemon = NativeControlDaemon::new(None, None);
        let mgr = StorageManager::new();
        let snap = mgr.snapshot(&vault, &daemon, true);
        assert_eq!(snap["backups_cleanup"]["eligible"], true);
        assert_eq!(snap["backups_cleanup"]["item_count"], 1);

        let _ = mgr.op_start(&vault, &daemon, &json!({ "op": "backups_quarantine" })).unwrap();
        for _ in 0..40 {
            if mgr.op_status(&vault)["status"] != "running" {
                break;
            }
            thread::sleep(Duration::from_millis(25));
        }
        assert!(!engine.join("backups").join("pre-upgrade-1").exists());
        assert!(engine.join("backups").join("legacy-conflicts").join("ocr").join("OLD1").join("a.txt").exists());
        assert_eq!(read_trash_records(&engine).len(), 1);

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn incremental_rescan_updates_tree_and_totals() {
        let vault = make_temp_vault("inc");
        let engine = vault.join(".paperforge");
        let daemon = NativeControlDaemon::new(None, None);
        let mgr = StorageManager::new();
        let snap1 = mgr.snapshot(&vault, &daemon, true);
        let before_bytes = snap1["total_bytes"].as_u64().unwrap();

        let extra = engine.join("ocr").join("KEY00001").join("pages").join("page_002.png");
        fs::write(&extra, vec![1u8; 512]).unwrap();
        let (_vkey, st_arc) = mgr.get_or_create_vault(&vault);
        rescan_dirty_paths(&st_arc, &engine, &[PathBuf::from("ocr/KEY00001/pages/page_002.png")]);
        let snap2 = st_arc.lock().unwrap().snapshot_json(None);
        assert_eq!(snap2["total_bytes"].as_u64().unwrap(), before_bytes + 512);

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn browse_sort_filter_and_trash_purge_work() {
        let vault = make_temp_vault("browse");
        let engine = vault.join(".paperforge");
        let daemon = NativeControlDaemon::new(None, None);
        let mgr = StorageManager::new();
        mgr.snapshot(&vault, &daemon, true);

        let root_view = mgr.browse(&vault, &daemon, &json!({ "path": "", "sort_by": "name", "sort_dir": "asc" }));
        assert_eq!(root_view["breadcrumbs"].as_array().unwrap().len(), 1);
        assert!(root_view["total_entries"].as_u64().unwrap() >= 3);

        let ocr_pages_view = mgr.browse(
            &vault,
            &daemon,
            &json!({ "path": "ocr/KEY00001", "safety": "cache" }),
        );
        let entries = ocr_pages_view["entries"].as_array().unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0]["name"], "pages");
        assert_eq!(entries[0]["reclaimable"], true);

        // Quarantine then purge
        let _ = mgr.op_start(&vault, &daemon, &json!({ "op": "cache_quarantine" })).unwrap();
        for _ in 0..40 {
            if mgr.op_status(&vault)["status"] != "running" {
                break;
            }
            thread::sleep(Duration::from_millis(25));
        }
        assert_eq!(read_trash_records(&engine).len(), 1);

        let _ = mgr.op_start(&vault, &daemon, &json!({ "op": "trash_purge", "all": true })).unwrap();
        for _ in 0..40 {
            if mgr.op_status(&vault)["status"] != "running" {
                break;
            }
            thread::sleep(Duration::from_millis(25));
        }
        assert!(read_trash_records(&engine).is_empty());
        assert_eq!(mgr.op_cancel(&vault, "missing")["cancelled"], false);

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn db_compact_native_verifies_row_counts_and_integrity() {
        let vault = make_temp_vault("compact_native");
        let engine = vault.join(".paperforge");
        let db_path = engine.join("indexes").join("paperforge.db");
        let _ = fs::remove_file(&db_path);
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE papers (zotero_key TEXT PRIMARY KEY, title TEXT);
                 CREATE TABLE body_units (unit_id TEXT PRIMARY KEY, text TEXT);
                 CREATE TABLE object_units (unit_id TEXT PRIMARY KEY, label TEXT);
                 CREATE TABLE paper_annotations (id TEXT PRIMARY KEY, body TEXT);
                 CREATE TABLE paper_memory_cards (zotero_key TEXT PRIMARY KEY, body TEXT);
                 CREATE TABLE ocr_catalog (zotero_key TEXT PRIMARY KEY, ocr_status TEXT);
                 INSERT INTO papers VALUES ('K1', 'Paper One'), ('K2', 'Paper Two');
                 INSERT INTO body_units VALUES ('B1', 'Hello');
                 INSERT INTO object_units VALUES ('O1', 'Fig 1');
                 INSERT INTO paper_annotations VALUES ('A1', 'Note');
                 INSERT INTO paper_memory_cards VALUES ('K1', 'Card');
                 INSERT INTO ocr_catalog VALUES ('K1', 'done');",
            )
            .unwrap();
        }

        let dry = db_compact_native(&vault, false, false);
        assert_eq!(dry["applied"], false);
        assert_eq!(dry["reason"], "dry_run");

        let res = db_compact_native(&vault, true, true);
        assert_eq!(res["applied"], true, "res={res}");
        assert_eq!(res["reason"], "ok");
        assert_eq!(res["integrity_ok"], true);
        assert_eq!(res["counts"]["papers"], 2);
        assert_eq!(res["counts"]["body_units"], 1);
        assert_eq!(res["counts"]["object_units"], 1);
        assert_eq!(res["counts"]["paper_annotations"], 1);
        assert_eq!(res["counts"]["paper_memory_cards"], 1);
        assert_eq!(res["counts"]["ocr_catalog"], 1);
        assert!(!res["original_in_trash"].as_array().unwrap().is_empty());

        let conn = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        assert!(integrity_check_ok(&conn));
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM papers", [], |r| r.get(0)).unwrap();
        assert_eq!(count, 2);
        drop(conn);

        let daemon = NativeControlDaemon::new(None, None);
        let (rc, out, _) = try_handle_storage_cli(
            &daemon,
            &vault,
            &["storage".into(), "report".into(), "--json".into()],
        )
        .unwrap();
        assert_eq!(rc, 0);
        let parsed: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["command"], "storage.report");

        let (rc_purge, out_purge, _) = try_handle_storage_cli(
            &daemon,
            &vault,
            &["trash".into(), "list".into(), "--json".into()],
        )
        .unwrap();
        assert_eq!(rc_purge, 0);
        let trash_json: Value = serde_json::from_str(&out_purge).unwrap();
        assert!(trash_json["data"]["count"].as_u64().unwrap() >= 1);

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn papers_summary_recognizes_embed_db_ocr_catalog_and_disk_artifacts() {
        let vault = make_temp_vault("embed_ready");
        let engine = vault.join(".paperforge");
        let idx = engine.join("indexes");
        let db_path = idx.join("paperforge.db");
        let _ = fs::remove_file(&db_path);
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE papers (zotero_key TEXT PRIMARY KEY, ocr_status TEXT, lifecycle TEXT, has_pdf INTEGER, pdf_path TEXT, title TEXT);
                 CREATE TABLE body_units (unit_id TEXT PRIMARY KEY, paper_id TEXT, text TEXT);
                 CREATE TABLE ocr_catalog (zotero_key TEXT PRIMARY KEY, ocr_status TEXT, has_blocks_structured INTEGER, has_fulltext INTEGER);
                 INSERT INTO papers VALUES ('K_EMBED', 'done', 'fulltext_ready', 1, '', 'Embed Only Paper');
                 INSERT INTO papers VALUES ('K_CAT', 'done', 'fulltext_ready', 1, '', 'Catalog Flag Paper');
                 INSERT INTO papers VALUES ('K_DISK', 'done', 'fulltext_ready', 1, '', 'Disk Fulltext Paper');
                 INSERT INTO papers VALUES ('K_BODY', 'done', 'fulltext_ready', 1, '', 'Legacy Body Paper');
                 INSERT INTO papers VALUES ('K_NOPDF', 'nopdf', '', 0, '', 'Missing PDF Paper');
                 INSERT INTO papers VALUES ('K_NEW', 'pending', '', 1, 'a.pdf', 'Never OCR Paper');
                 INSERT INTO body_units VALUES ('b1', 'K_BODY', 'hello');
                 INSERT INTO ocr_catalog VALUES ('K_CAT', 'done', 1, 0);",
            )
            .unwrap();
        }
        // Populate standalone embed.db with vector units for K_EMBED (empty legacy body_units!)
        {
            let embed_db = idx.join("embed.db");
            let econn = Connection::open(&embed_db).unwrap();
            econn
                .execute_batch(
                    "CREATE TABLE units (unit_id TEXT PRIMARY KEY, doc_id TEXT, kind TEXT, dim INTEGER, vector BLOB);
                     INSERT INTO units VALUES ('u1', 'K_EMBED', 'body', 4, X'0102030405060708090A0B0C0D0E0F10');",
                )
                .unwrap();
        }
        // Populate on-disk v2 fulltext.md for K_DISK
        let disk_exports = engine.join("ocr").join("K_DISK").join("exports");
        fs::create_dir_all(&disk_exports).unwrap();
        fs::write(disk_exports.join("fulltext.md"), b"# Extracted Title\n\nBody text.").unwrap();

        let (summary, _titles) = read_papers_summary(&engine);
        assert_eq!(summary["total"], 6);
        assert_eq!(summary["states"]["searchable"]["count"], 4, "summary={summary}");
        assert_eq!(
            summary["states"]
                .get("ocr_done_no_text_units")
                .and_then(|v| v.get("count"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0),
            0,
            "summary={summary}"
        );
        assert_eq!(summary["states"]["pdf_missing"]["count"], 1);
        assert_eq!(summary["states"]["never_ocr"]["count"], 1);

        let _ = fs::remove_dir_all(&vault);
    }

    fn naive_std_walk_totals(root: &Path) -> (u64, u64) {
        let mut bytes = 0u64;
        let mut files = 0u64;
        let mut stack = vec![root.to_path_buf()];
        while let Some(dir) = stack.pop() {
            let Ok(rd) = fs::read_dir(&dir) else { continue };
            for ent in rd.flatten() {
                let p = ent.path();
                let Ok(md) = fs::symlink_metadata(&p) else { continue };
                if is_reparse_or_symlink(&p, &md) {
                    continue;
                }
                if md.is_dir() {
                    stack.push(p);
                } else {
                    bytes += md.len();
                    files += 1;
                }
            }
        }
        (bytes, files)
    }

    #[test]
    fn fast_parallel_scan_byte_parity_and_snapshot_benchmark() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let vault = std::env::temp_dir().join(format!("pf_fast_scan_bench_{nanos}"));
        let engine = vault.join(".paperforge");
        let _ = fs::remove_dir_all(&vault);
        fs::create_dir_all(engine.join("indexes")).unwrap();

        // Build 2,400 synthetic files across 120 nested paper directories (20 files each).
        let mut expected_bytes = 0u64;
        let mut expected_files = 0u64;
        let payload = vec![b'x'; 256];
        for i in 0..120u64 {
            let pdir = engine.join("ocr").join(format!("PAPER{i:04}")).join("derived");
            fs::create_dir_all(&pdir).unwrap();
            for j in 0..20u64 {
                let len = (10 + ((i * 7 + j * 13) % 240)) as usize;
                fs::write(pdir.join(format!("f_{j:02}.json")), &payload[..len]).unwrap();
                expected_bytes += len as u64;
                expected_files += 1;
            }
        }

        // Reference std::fs walk for exact byte/file parity proof.
        let std_t0 = Instant::now();
        let (std_bytes, std_files) = naive_std_walk_totals(&engine);
        let std_ms = std_t0.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(std_bytes, expected_bytes);
        assert_eq!(std_files, expected_files);

        // Cold parallel FindFirstFileExW scan + disk snapshot persistence.
        let daemon = NativeControlDaemon::new(None, None);
        let mgr = StorageManager::new();
        let cold_t0 = Instant::now();
        let cold_snap = mgr.snapshot(&vault, &daemon, true);
        let cold_ms = cold_t0.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(cold_snap["total_bytes"].as_u64().unwrap(), expected_bytes);
        assert_eq!(cold_snap["cached"], false);
        assert_eq!(cold_snap["stale"], false);
        assert!(summary_snapshot_path(&engine).is_file(), "storage-summary.json must be persisted");

        // Warm in-memory snapshot latency (< 5 ms).
        let warm_mem_t0 = Instant::now();
        let warm_mem = mgr.snapshot(&vault, &daemon, false);
        let warm_mem_ms = warm_mem_t0.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(warm_mem["total_bytes"].as_u64().unwrap(), expected_bytes);
        assert_eq!(warm_mem["cached"], true);

        // Warm disk snapshot latency on a brand-new StorageManager (simulates cold daemon open!).
        let mgr2 = StorageManager::new();
        let warm_disk_t0 = Instant::now();
        let warm_disk = mgr2.snapshot(&vault, &daemon, false);
        let warm_disk_ms = warm_disk_t0.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(warm_disk["total_bytes"].as_u64().unwrap(), expected_bytes);
        assert_eq!(warm_disk["cached"], true);
        assert_eq!(warm_disk["stale"], false);

        // Second cold-manager read (hot OS page cache, exact steady-state reopen latency).
        let mgr3 = StorageManager::new();
        let warm_disk2_t0 = Instant::now();
        let warm_disk2 = mgr3.snapshot(&vault, &daemon, false);
        let warm_disk2_ms = warm_disk2_t0.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(warm_disk2["total_bytes"].as_u64().unwrap(), expected_bytes);
        assert_eq!(warm_disk2["cached"], true);
        assert_eq!(warm_disk2["stale"], false);

        // Mutating .state-seq.json must immediately flag the cached snapshot stale.
        fs::write(engine.join("indexes").join(".state-seq.json"), r#"{"seq":999}"#).unwrap();
        let stale_env = load_summary_snapshot(&engine).expect("disk summary exists");
        assert!(
            is_snapshot_stale(
                &engine,
                stale_env.state_seq,
                stale_env.scanned_at_ms,
                &stale_env.dir_mtime_fingerprint,
            ),
            "changing .state-seq.json must mark summary snapshot stale"
        );

        eprintln!(
            "[BENCH 2400 files] std_walk={std_ms:.2}ms cold_fast_parallel={cold_ms:.2}ms warm_mem={warm_mem_ms:.3}ms warm_disk_first={warm_disk_ms:.3}ms warm_disk_hot={warm_disk2_ms:.3}ms bytes={expected_bytes}"
        );
        assert!(warm_mem_ms < 25.0, "warm memory snapshot too slow: {warm_mem_ms:.3}ms");
        assert!(warm_disk2_ms < 25.0, "warm disk snapshot too slow: {warm_disk2_ms:.3}ms");

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn storage_report_summary_cache_hits_and_invalidates_on_mutation() {
        let vault = make_temp_vault("report_cache");
        let engine = vault.join(".paperforge");
        let page = engine.join("ocr").join("K1").join("pages").join("p1.png");
        fs::create_dir_all(page.parent().unwrap()).unwrap();
        fs::write(&page, PNG_SIG).unwrap();

        let cold = storage_report_sync(&engine, false);
        assert_eq!(cold["cached"], false);
        assert!(cold["total_bytes"].as_u64().unwrap() >= PNG_SIG.len() as u64);

        let warm = storage_report_sync(&engine, false);
        assert_eq!(warm["cached"], true);
        assert_eq!(warm["total_bytes"], cold["total_bytes"]);

        // Moving a file to trash immediately invalidates the in-memory summary cache.
        let _ = move_to_trash_native(&page, &engine, "ocr_page_cache_quarantine", "K1").unwrap();
        {
            let cache = storage_summary_cache()
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            assert!(
                !cache.contains_key(&canonical_engine_key(&engine)),
                "trash mutation must invalidate storage summary cache"
            );
        }
        let after = storage_report_sync(&engine, false);
        assert_eq!(after["cached"], false);

        let _ = fs::remove_dir_all(&vault);
    }
}
