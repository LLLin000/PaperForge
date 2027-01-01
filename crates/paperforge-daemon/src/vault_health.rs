//! State-driven Vault Health & Graded Self-Healing Engine (`FS-2026-008C`).
//!
//! Replaces brittle version-gated upgrade prompts with objective physical
//! invariant checks across 6 families (16 checks):
//! - Layout & Config: `layout.legacy_engine_dir`, `layout.interrupted_migration`,
//!   `config.schema_or_secrets`, `bases.broken_indentation`
//! - Workspace & Notes: `workspace.nested_same_name_dir`,
//!   `workspace.coexisting_legacy_note`, `workspace.orphan_legacy_note_name`,
//!   `workspace.domain_mode_drift`
//! - Index & Vector: `index.db_integrity_or_drift`, `index.db_bloat`,
//!   `embed.incomplete_or_hash_stub`
//! - OCR & Attachments: `ocr.duplicate_pdf_sha256`, `ocr.real_pdf_conflict`,
//!   `ocr.bundle_upgrade_available`
//! - Orphans & Storage: `storage.orphan_papers`
//! - AI Extension Drift: `agent.skill_or_mcp_drift`
//!
//! Safety guarantees:
//! - Tier 0: Pure derived-state self-healing (never modifies user `.md` notes).
//! - Tier 1: One-click low-risk repair or lossless rename.
//! - Tier 2: Archive-only into recoverable `.paperforge/trash/` `TrashBatch`
//!   behind a strict zero-loss content diff gate + `confirm_tier2: true`.
//! - Tier 3: Manual review only (never auto-modified).

use crate::config_ops::{
    load_canonical_config, pf_err, pf_ok, resolve_vault_paths, strip_verbatim_prefix,
};
use crate::embed_bridge::read_embed_db_coverage;
use crate::fs_arena::is_reparse_or_symlink;
use crate::index_ops::{build_memory_db, read_formal_library_envelope};
use crate::mcp::{
    bump_vault_state_seq, check_skill_drift_fast, format_unix_iso_utc, handle_skill_sync_all,
};
use crate::ocr_conflicts_ops::list_ocr_conflicts;
use crate::ocr_upgrade_eval::handle_ocr_upgrades_native;
use crate::ops_misc::handle_reconcile_native;
use crate::platform::{acquire_advisory_lock, atomic_write_bytes};
use crate::query_ops::{open_readonly_db, resolve_engine_dir, table_exists};
use crate::supervisor::NativeControlDaemon;
use crate::sync_ops::heal_broken_paperforge_bases_in_vault;
use crate::trash_engine::{dir_disk_bytes, quarantine_into_batch};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

static SCAN_COUNTER: AtomicU64 = AtomicU64::new(1);
static HEALTH_CACHE_CLOCK: AtomicU64 = AtomicU64::new(1);
const MAX_HEALTH_CACHE_ENTRIES: usize = 16;
const PARALLEL_DIFF_THRESHOLD: usize = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FileSig {
    exists: bool,
    is_dir: bool,
    len: u64,
    mtime_nanos: u128,
}

impl FileSig {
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
                    is_dir: md.is_dir(),
                    len: md.len(),
                    mtime_nanos,
                }
            }
            Err(_) => Self {
                exists: false,
                is_dir: false,
                len: 0,
                mtime_nanos: 0,
            },
        }
    }

    fn update_hasher(&self, h: &mut Sha256) {
        h.update([u8::from(self.exists), u8::from(self.is_dir)]);
        h.update(self.len.to_le_bytes());
        h.update(self.mtime_nanos.to_le_bytes());
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct HealthScanFingerprint {
    config: FileSig,
    db: FileSig,
    wal: FileSig,
    embed_db: FileSig,
    formal_lib: FileSig,
    state_seq: i64,
    dismissals: FileSig,
    journal: FileSig,
    manifest: FileSig,
    legacy_engine_dirs: [FileSig; 3],
    lit_dir: FileSig,
    lit_dirty_epoch: Option<u64>,
    lit_children_hash: [u8; 32],
    bases_dir: FileSig,
    bases_children_hash: [u8; 32],
    skill_dir: FileSig,
    skill_children_hash: [u8; 32],
    backups_dir: FileSig,
    trash_dir: FileSig,
}

#[derive(Debug, Clone)]
struct CachedHealthScan {
    fingerprint: HealthScanFingerprint,
    value: Value,
    last_access: u64,
}

#[cfg(windows)]
struct LitWatcherHandle {
    lit_dir: PathBuf,
    dirty_epoch: Arc<AtomicU64>,
    stop: Arc<AtomicBool>,
    last_access: u64,
}

#[cfg(windows)]
const MAX_LIT_WATCHERS: usize = 16;
#[cfg(windows)]
static LIT_WATCHER_CLOCK: AtomicU64 = AtomicU64::new(1);

#[cfg(windows)]
fn lit_watchers() -> &'static Mutex<HashMap<PathBuf, LitWatcherHandle>> {
    static MAP: OnceLock<Mutex<HashMap<PathBuf, LitWatcherHandle>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

#[cfg(windows)]
fn ensure_lit_watcher(vault_key: &Path, lit_dir: &Path) -> Option<u64> {
    if !lit_dir.is_dir() {
        return None;
    }
    let lit_canon = crate::db_pool::canonical_path_cached(lit_dir);
    let mut map = lit_watchers().lock().unwrap_or_else(|e| e.into_inner());
    let tick = LIT_WATCHER_CLOCK.fetch_add(1, Ordering::Relaxed);
    if let Some(handle) = map.get_mut(vault_key) {
        if handle.lit_dir == lit_canon {
            handle.last_access = tick;
            return Some(handle.dirty_epoch.load(Ordering::Acquire));
        }
        handle.stop.store(true, Ordering::Release);
        map.remove(vault_key);
    }
    if map.len() >= MAX_LIT_WATCHERS {
        if let Some(oldest_key) = map
            .iter()
            .min_by_key(|(_, h)| h.last_access)
            .map(|(k, _)| k.clone())
        {
            if let Some(old) = map.remove(&oldest_key) {
                old.stop.store(true, Ordering::Release);
            }
        }
    }
    let dirty_epoch = Arc::new(AtomicU64::new(1));
    let stop = Arc::new(AtomicBool::new(false));
    let epoch_bg = Arc::clone(&dirty_epoch);
    let stop_bg = Arc::clone(&stop);
    let watch_dir = lit_canon.clone();
    let spawned = std::thread::Builder::new()
        .name("pf-vh-watch".to_string())
        .spawn(move || {
            crate::platform::watch_directory_changes(watch_dir, stop_bg, move |_| {
                epoch_bg.fetch_add(1, Ordering::AcqRel);
            });
        });
    if spawned.is_err() {
        return None;
    }
    let cur = dirty_epoch.load(Ordering::Acquire);
    map.insert(
        vault_key.to_path_buf(),
        LitWatcherHandle {
            lit_dir: lit_canon,
            dirty_epoch,
            stop,
            last_access: tick,
        },
    );
    Some(cur)
}

#[cfg(not(windows))]
fn ensure_lit_watcher(_vault_key: &Path, _lit_dir: &Path) -> Option<u64> {
    // Non-Windows `platform::watch_directory_changes` is shallow polling, not a recursive
    // kernel watcher; fall back to synchronous `hash_lit_dir_fingerprint` so nested edits
    // and immediate file creates/deletes always invalidate the cache deterministically.
    None
}

static HEALTH_SCAN_CACHE: OnceLock<Mutex<HashMap<(PathBuf, String, String), CachedHealthScan>>> =
    OnceLock::new();

fn health_scan_cache() -> &'static Mutex<HashMap<(PathBuf, String, String), CachedHealthScan>> {
    HEALTH_SCAN_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn canonical_vault_key(vault: &Path) -> PathBuf {
    crate::db_pool::canonical_path_cached(vault)
}

fn categories_cache_key(categories: Option<&HashSet<String>>) -> String {
    match categories {
        None => "*".to_string(),
        Some(set) => {
            let mut v: Vec<&str> = set.iter().map(String::as_str).collect();
            v.sort_unstable();
            v.join(",")
        }
    }
}

fn hash_dir_entries_fast(dir: &Path, filter_ext: Option<&str>) -> [u8; 32] {
    let mut h = Sha256::new();
    let Ok(mut entries) = crate::platform::read_dir_fast(dir) else {
        h.update([0u8]);
        return h.finalize().into();
    };
    entries.sort_by(|a, b| a.name.cmp(&b.name));
    for e in entries {
        if let Some(ext) = filter_ext {
            if !e.is_dir
                && !Path::new(&e.name)
                    .extension()
                    .and_then(|x| x.to_str())
                    .is_some_and(|x| x.eq_ignore_ascii_case(ext))
            {
                continue;
            }
        }
        h.update(e.name.as_bytes());
        h.update([u8::from(e.is_dir), u8::from(e.is_reparse_point)]);
        h.update(e.bytes.to_le_bytes());
        h.update(e.modified_epoch_secs.to_bits().to_le_bytes());
    }
    h.finalize().into()
}

fn hash_lit_dir_fingerprint(lit_dir: &Path, deep: bool) -> [u8; 32] {
    let mut h = Sha256::new();
    let Ok(mut top) = crate::platform::read_dir_fast(lit_dir) else {
        h.update([0u8]);
        return h.finalize().into();
    };
    top.sort_by(|a, b| a.name.cmp(&b.name));
    for e in top {
        h.update(e.name.as_bytes());
        h.update([u8::from(e.is_dir), u8::from(e.is_reparse_point)]);
        h.update(e.bytes.to_le_bytes());
        h.update(e.modified_epoch_secs.to_bits().to_le_bytes());
        if !e.is_dir || e.is_reparse_point {
            continue;
        }
        let child_path = lit_dir.join(&e.name);
        if is_same_dir_name(lit_dir, &e.name) {
            // Nested duplicate dir (e.g. Resources/Literature/Literature): hash its exact children
            // and for deep scans, hash each nested child folder's direct entries too.
            h.update(b"NESTED:");
            if let Ok(mut nch) = crate::platform::read_dir_fast(&child_path) {
                nch.sort_by(|a, b| a.name.cmp(&b.name));
                for ne in nch {
                    h.update(ne.name.as_bytes());
                    h.update([u8::from(ne.is_dir), u8::from(ne.is_reparse_point)]);
                    h.update(ne.bytes.to_le_bytes());
                    h.update(ne.modified_epoch_secs.to_bits().to_le_bytes());
                    if deep && ne.is_dir && !ne.is_reparse_point {
                        let nested_sub = child_path.join(&ne.name);
                        h.update(hash_dir_entries_fast(&nested_sub, None));
                    }
                }
            }
            continue;
        }
        // Always include direct child directory signature; for `deep`, also include
        // workspace-level file stats so editing a `.md` inside any paper folder invalidates cache.
        if deep {
            if extract_zotero_key_from_dir(&e.name).is_some() {
                h.update(hash_dir_entries_fast(&child_path, None));
            } else if let Ok(mut sub) = crate::platform::read_dir_fast(&child_path) {
                sub.sort_by(|a, b| a.name.cmp(&b.name));
                for se in sub {
                    h.update(se.name.as_bytes());
                    h.update([u8::from(se.is_dir), u8::from(se.is_reparse_point)]);
                    h.update(se.bytes.to_le_bytes());
                    h.update(se.modified_epoch_secs.to_bits().to_le_bytes());
                    if se.is_dir && !se.is_reparse_point && extract_zotero_key_from_dir(&se.name).is_some() {
                        let ws_path = child_path.join(&se.name);
                        h.update(hash_dir_entries_fast(&ws_path, None));
                    }
                }
            }
        }
    }
    h.finalize().into()
}

fn compute_health_scan_fingerprint(
    vault: &Path,
    vault_key: &Path,
    engine_root: &Path,
    lit_dir: &Path,
    deep: bool,
) -> HealthScanFingerprint {
    let indexes = engine_root.join("indexes");
    let bases_dir = vault.join("Bases");
    let skill_dir = vault.join(".agents").join("skills").join("paperforge");
    let bases_children_hash: [u8; 32] = {
        let mut h = Sha256::new();
        if let Ok(mut entries) = crate::platform::read_dir_fast(&bases_dir) {
            entries.sort_by(|a, b| a.name.cmp(&b.name));
            for e in entries {
                if !e.is_dir
                    && Path::new(&e.name)
                        .extension()
                        .and_then(|x| x.to_str())
                        .is_some_and(|x| x.eq_ignore_ascii_case("base"))
                {
                    h.update(e.name.as_bytes());
                    FileSig::from_path(&bases_dir.join(&e.name)).update_hasher(&mut h);
                }
            }
        }
        h.finalize().into()
    };
    let skill_children_hash: [u8; 32] = {
        let mut h = Sha256::new();
        if let Ok(mut entries) = crate::platform::read_dir_fast(&skill_dir) {
            entries.sort_by(|a, b| a.name.cmp(&b.name));
            for e in entries {
                h.update(e.name.as_bytes());
                FileSig::from_path(&skill_dir.join(&e.name)).update_hasher(&mut h);
            }
        }
        h.finalize().into()
    };
    // Use OS-native directory watcher epoch on `lit_dir` so warm `deep` scans
    // skip walking 1,000+ workspace directories (O(1) FileSig check instead).
    let lit_dirty_epoch = ensure_lit_watcher(vault_key, lit_dir);
    let lit_children_hash = if lit_dirty_epoch.is_some() {
        [0u8; 32]
    } else {
        hash_lit_dir_fingerprint(lit_dir, deep)
    };
    HealthScanFingerprint {
        config: FileSig::from_path(&vault.join("paperforge.json")),
        db: FileSig::from_path(&indexes.join("paperforge.db")),
        wal: FileSig::from_path(&indexes.join("paperforge.db-wal")),
        embed_db: FileSig::from_path(&indexes.join("embed.db")),
        formal_lib: FileSig::from_path(&indexes.join("formal-library.json")),
        state_seq: read_state_seq(engine_root),
        dismissals: FileSig::from_path(&engine_root.join(DISMISSALS_REL)),
        journal: FileSig::from_path(&engine_root.join(".migration-journal.json")),
        manifest: FileSig::from_path(&engine_root.join("vault-manifest.json")),
        legacy_engine_dirs: [
            FileSig::from_path(&vault.join("System").join("PaperForge")),
            FileSig::from_path(&vault.join("00_System").join("PaperForge")),
            FileSig::from_path(&vault.join("99_System").join("PaperForge")),
        ],
        lit_dir: FileSig::from_path(lit_dir),
        lit_dirty_epoch,
        lit_children_hash,
        bases_dir: FileSig::from_path(&bases_dir),
        bases_children_hash,
        skill_dir: FileSig::from_path(&skill_dir),
        skill_children_hash,
        backups_dir: FileSig::from_path(&engine_root.join("backups")),
        trash_dir: FileSig::from_path(&engine_root.join("trash")),
    }
}

/// Immediately invalidate cached vault health scans (fast & deep) for one vault or all vaults.
pub fn invalidate_vault_health_cache(vault: Option<&Path>) {
    let mut cache = health_scan_cache().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(v) = vault {
        let key = canonical_vault_key(v);
        cache.retain(|(vp, _, _), _| vp != &key);
        drop(cache);
        #[cfg(windows)]
        if let Some(h) = lit_watchers()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&key)
        {
            h.dirty_epoch.fetch_add(1, Ordering::AcqRel);
        }
        let _ = &key;
        let db_path = resolve_engine_dir(v).join("indexes").join("paperforge.db");
        crate::db_pool::invalidate_db_path(&db_path);
    } else {
        cache.clear();
        drop(cache);
        #[cfg(windows)]
        for h in lit_watchers()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
        {
            h.dirty_epoch.fetch_add(1, Ordering::AcqRel);
        }
        crate::db_pool::invalidate_all();
    }
}

fn mark_cached_flag(mut val: Value, cached: bool, elapsed_ms: f64) -> Value {
    if let Some(data) = val.get_mut("data").and_then(Value::as_object_mut) {
        data.insert("cached".to_string(), json!(cached));
        data.insert("elapsed_ms".to_string(), json!((elapsed_ms * 10.0).round() / 10.0));
    }
    val
}

fn diff_note_files_fast(legacy_path: &Path, canon_path: &Path) -> Result<NoteDiffResult, ()> {
    let leg_len = fs::metadata(legacy_path).map_err(|_| ())?.len();
    let canon_len = fs::metadata(canon_path).map_err(|_| ())?.len();
    if leg_len == 0 && canon_len == 0 {
        return Ok(NoteDiffResult {
            has_unique_content: false,
            unique_lines: Vec::new(),
        });
    }
    if leg_len == canon_len {
        let leg_bytes = fs::read(legacy_path).map_err(|_| ())?;
        let canon_bytes = fs::read(canon_path).map_err(|_| ())?;
        if leg_bytes == canon_bytes && std::str::from_utf8(&leg_bytes).is_ok() {
            return Ok(NoteDiffResult {
                has_unique_content: false,
                unique_lines: Vec::new(),
            });
        }
        let leg_txt = String::from_utf8(leg_bytes).map_err(|_| ())?;
        let canon_txt = String::from_utf8(canon_bytes).map_err(|_| ())?;
        return Ok(check_legacy_note_unique_content(&leg_txt, &canon_txt));
    }
    let leg_txt = fs::read_to_string(legacy_path).map_err(|_| ())?;
    let canon_txt = fs::read_to_string(canon_path).map_err(|_| ())?;
    Ok(check_legacy_note_unique_content(&leg_txt, &canon_txt))
}

fn diff_legacy_against_loaded_canonical(
    legacy_path: &Path,
    canon_bytes: &[u8],
    canon_txt: &str,
) -> Result<NoteDiffResult, ()> {
    let leg_len = fs::metadata(legacy_path).map_err(|_| ())?.len();
    if leg_len == 0 && canon_bytes.is_empty() {
        return Ok(NoteDiffResult {
            has_unique_content: false,
            unique_lines: Vec::new(),
        });
    }
    if leg_len == canon_bytes.len() as u64 {
        let leg_bytes = fs::read(legacy_path).map_err(|_| ())?;
        if leg_bytes == canon_bytes {
            return Ok(NoteDiffResult {
                has_unique_content: false,
                unique_lines: Vec::new(),
            });
        }
        let leg_txt = String::from_utf8(leg_bytes).map_err(|_| ())?;
        return Ok(check_legacy_note_unique_content(&leg_txt, canon_txt));
    }
    let leg_txt = fs::read_to_string(legacy_path).map_err(|_| ())?;
    Ok(check_legacy_note_unique_content(&leg_txt, canon_txt))
}

fn parallel_worker_count(len: usize) -> usize {
    if len < PARALLEL_DIFF_THRESHOLD {
        return 1;
    }
    std::thread::available_parallelism()
        .map(|n| n.get().min(8))
        .unwrap_or(4)
        .min(len)
        .max(1)
}

const DISMISSALS_REL: &str = "config/health-dismissals.json";
const AUDIT_LOG_REL: &str = "logs/health-audit.jsonl";
const MAX_AUDIT_LINES: usize = 500;
const DB_BLOAT_MIN_BYTES: u64 = 8 * 1024 * 1024;
const DB_BLOAT_MIN_RATIO: f64 = 0.03;

fn now_utc_iso() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or(Duration::ZERO)
        .as_secs();
    format_unix_iso_utc(secs)
}

fn sha256_hex_short(input: &str) -> String {
    let mut h = Sha256::new();
    h.update(input.as_bytes());
    let out = h.finalize();
    hex_encode(&out[..8])
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut s, "{b:02x}");
    }
    s
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct HealthFinding {
    pub finding_id: String,
    pub check_id: String,
    pub category: String,
    pub tier: u8,
    pub title_zh: String,
    pub title_en: String,
    pub summary_zh: String,
    pub summary_en: String,
    pub affected_count: usize,
    pub reclaimable_bytes: u64,
    pub safety_evidence: Value,
    pub samples: Vec<String>,
    pub action_kind: String,
    pub reversible: bool,
    pub barrier_required: bool,
    pub dismissed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocker: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HealthAuditEvent {
    pub event_id: String,
    pub timestamp: String,
    pub action: String,
    pub check_id: String,
    pub finding_id: String,
    pub tier: u8,
    pub affected_count: usize,
    pub status: String,
    pub summary: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trash_batch_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rollback_kind: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct DismissalsDoc {
    #[serde(default)]
    entries: BTreeMap<String, DismissalEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct DismissalEntry {
    scope: String,
    dismissed_at: String,
    #[serde(default)]
    reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NoteDiffResult {
    pub has_unique_content: bool,
    pub unique_lines: Vec<String>,
}

/// Strip UTF-8 BOM, normalize CRLF->LF, drop YAML frontmatter and known
/// machine-generated metadata/template lines so only human/content lines remain.
pub fn extract_comparable_body_lines(raw: &str) -> Vec<String> {
    let text = raw.strip_prefix('\u{feff}').unwrap_or(raw).replace("\r\n", "\n");
    let after_fm = if let Some(rest) = text.strip_prefix("---\n") {
        if let Some(pos) = rest.find("\n---\n") {
            &rest[pos + 5..]
        } else if let Some(pos) = rest.find("\n---") {
            let tail = &rest[pos + 4..];
            if tail.is_empty() || tail.starts_with('\n') {
                tail.trim_start_matches('\n')
            } else {
                text.as_str()
            }
        } else {
            text.as_str()
        }
    } else {
        text.as_str()
    };

    let mut lines = Vec::new();
    for line in after_fm.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed == "---" || trimmed == "***" {
            continue;
        }
        if is_machine_template_line(trimmed) {
            continue;
        }
        // Collapse internal ASCII whitespace for stable comparison.
        let collapsed = trimmed.split_whitespace().collect::<Vec<_>>().join(" ");
        if !collapsed.is_empty() {
            lines.push(collapsed);
        }
    }
    lines
}

fn is_machine_template_line(trimmed: &str) -> bool {
    // Strip optional leading bullet markers (`- `, `* `) when checking template labels.
    let label = trimmed
        .strip_prefix("- ")
        .or_else(|| trimmed.strip_prefix("* "))
        .unwrap_or(trimmed);
    const TEMPLATE_PREFIXES: &[&str] = &[
        "Zotero Key:",
        "Collection:",
        "Collections:",
        "作者：",
        "作者:",
        "年份：",
        "年份:",
        "发表年份：",
        "发表年份:",
        "期刊：",
        "期刊:",
        "DOI：",
        "DOI:",
        "影响因子：",
        "影响因子:",
        "分区：",
        "分区:",
        "标签：",
        "标签:",
        "领域：",
        "领域:",
        "PDF：",
        "PDF:",
    ];
    TEMPLATE_PREFIXES.iter().any(|p| label.starts_with(p))
}

fn normalize_h1_title(line: &str) -> Option<String> {
    let body = line.strip_prefix("# ")?;
    if body.starts_with('#') {
        return None;
    }
    let norm = body
        .trim()
        .trim_end_matches([':', '.'])
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    if norm.is_empty() {
        None
    } else {
        Some(norm)
    }
}

/// Zero-loss content diff gate: checks whether `legacy_md` contains ANY
/// non-empty normalized content line absent from `canonical_md`.
///
/// Safety rules:
/// - Fail-closed when `canonical_md` has zero comparable body lines while
///   `legacy_md` is non-empty (prevents archiving against a blank/corrupt note).
/// - Allows case-insensitive equivalence ONLY for H1 `# <Title>` lines
///   (Zotero Title-Case vs Sentence-Case). Edited H1 words, `##` headings,
///   bullets, callouts, code, math, CJK, or emoji differences MUST escalate.
pub fn check_legacy_note_unique_content(legacy_md: &str, canonical_md: &str) -> NoteDiffResult {
    let legacy_lines = extract_comparable_body_lines(legacy_md);
    let canon_lines = extract_comparable_body_lines(canonical_md);
    if canon_lines.is_empty() && !legacy_lines.is_empty() {
        return NoteDiffResult {
            has_unique_content: true,
            unique_lines: vec!["canonical note body is empty".to_string()],
        };
    }
    let canon_set: HashSet<String> = canon_lines.iter().cloned().collect();
    let canon_h1_set: HashSet<String> = canon_lines
        .iter()
        .filter_map(|l| normalize_h1_title(l))
        .collect();
    let mut unique_lines = Vec::new();
    let mut seen = HashSet::new();
    for line in legacy_lines {
        if canon_set.contains(&line) {
            continue;
        }
        if let Some(h1_norm) = normalize_h1_title(&line) {
            if canon_h1_set.contains(&h1_norm) {
                continue;
            }
        }
        if seen.insert(line.clone()) {
            unique_lines.push(line);
        }
    }
    NoteDiffResult {
        has_unique_content: !unique_lines.is_empty(),
        unique_lines,
    }
}

fn resolve_lit_dir(vault: &Path) -> PathBuf {
    if let Ok(cfg) = load_canonical_config(vault) {
        let paths = resolve_vault_paths(vault, &cfg.doc);
        if let Some(p) = paths.get("literature_dir").and_then(Value::as_str) {
            let trimmed = p.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed);
            }
        }
    }
    vault.join("Resources").join("Literature")
}

fn is_same_dir_name(parent: &Path, name: &str) -> bool {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return false;
    }
    parent
        .file_name()
        .and_then(|n| n.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some_and(|base| base.eq_ignore_ascii_case(trimmed))
}

fn extract_zotero_key_from_dir(dir_name: &str) -> Option<String> {
    let candidate = dir_name
        .split_once(" - ")
        .map(|(k, _)| k.trim())
        .unwrap_or_else(|| dir_name.trim());
    if candidate.len() == 8 && candidate.bytes().all(|b| b.is_ascii_alphanumeric()) {
        Some(candidate.to_ascii_uppercase())
    } else {
        None
    }
}

fn is_canonical_workspace_child(ws: &Path, vault: &Path) -> bool {
    let Ok(md) = fs::symlink_metadata(ws) else {
        return false;
    };
    if is_reparse_or_symlink(ws, &md) {
        return false;
    }
    let Ok(canon_v) = fs::canonicalize(vault) else {
        return false;
    };
    let Ok(canon_ws) = fs::canonicalize(ws) else {
        return false;
    };
    canon_ws != canon_v && canon_ws.starts_with(&canon_v)
}

fn make_finding_id(check_id: &str, fingerprint_parts: &[String]) -> String {
    let mut joined = String::from(check_id);
    joined.push('|');
    let mut sorted = fingerprint_parts.to_vec();
    sorted.sort();
    for p in sorted {
        joined.push_str(&p);
        joined.push('\n');
    }
    format!("hf_{}", sha256_hex_short(&joined))
}

fn load_dismissals(engine_root: &Path) -> DismissalsDoc {
    let p = engine_root.join(DISMISSALS_REL);
    fs::read_to_string(p)
        .ok()
        .and_then(|s| serde_json::from_str::<DismissalsDoc>(&s).ok())
        .unwrap_or_default()
}

fn save_dismissals(engine_root: &Path, doc: &DismissalsDoc) -> Result<(), String> {
    let p = engine_root.join(DISMISSALS_REL);
    let bytes = serde_json::to_vec_pretty(doc).map_err(|e| e.to_string())?;
    atomic_write_bytes(&p, &bytes).map_err(|e| e.to_string())
}

fn append_audit_event(engine_root: &Path, ev: &HealthAuditEvent) {
    let p = engine_root.join(AUDIT_LOG_REL);
    let lock_path = PathBuf::from(format!("{}.lock", p.to_string_lossy()));
    let Ok(_guard) = acquire_advisory_lock(&lock_path, 3000) else {
        return;
    };
    let mut lines: Vec<String> = fs::read_to_string(&p)
        .ok()
        .map(|raw| {
            raw.lines()
                .filter(|l| !l.trim().is_empty())
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default();
    if let Ok(line) = serde_json::to_string(ev) {
        lines.push(line);
    }
    if lines.len() > MAX_AUDIT_LINES {
        lines.drain(0..lines.len() - MAX_AUDIT_LINES);
    }
    let mut buf = lines.join("\n");
    buf.push('\n');
    let _ = atomic_write_bytes(&p, buf.as_bytes());
}

pub fn read_health_history(vault: &Path, limit: usize) -> Vec<HealthAuditEvent> {
    let engine_root = resolve_engine_dir(vault);
    let p = engine_root.join(AUDIT_LOG_REL);
    let Ok(raw) = fs::read_to_string(p) else {
        return Vec::new();
    };
    let mut out: Vec<HealthAuditEvent> = raw
        .lines()
        .filter_map(|l| serde_json::from_str::<HealthAuditEvent>(l).ok())
        .collect();
    out.reverse();
    out.truncate(limit.clamp(1, MAX_AUDIT_LINES));
    out
}

/// Collect active canonical `<KEY>.md` map across non-nested domain dirs under `lit_dir`.
fn collect_active_canonical_notes(lit_dir: &Path) -> HashMap<String, PathBuf> {
    let mut map = HashMap::new();
    let Ok(rd) = fs::read_dir(lit_dir) else {
        return map;
    };
    for ent in rd.flatten() {
        let p = ent.path();
        if !p.is_dir() {
            continue;
        }
        let name = ent.file_name().to_string_lossy().into_owned();
        if is_same_dir_name(lit_dir, &name) {
            continue;
        }
        // Flat workspace directly under lit_dir (`unified` mode)
        if let Some(key) = extract_zotero_key_from_dir(&name) {
            let canon = p.join(format!("{key}.md"));
            if canon.is_file() {
                map.insert(key, canon);
            }
            continue;
        }
        // Domain folder (`per_collection` mode)
        if let Ok(sub_rd) = fs::read_dir(&p) {
            for sub in sub_rd.flatten() {
                let sp = sub.path();
                if !sp.is_dir() {
                    continue;
                }
                let sname = sub.file_name().to_string_lossy().into_owned();
                if let Some(key) = extract_zotero_key_from_dir(&sname) {
                    let canon = sp.join(format!("{key}.md"));
                    if canon.is_file() {
                        map.insert(key, canon);
                    }
                }
            }
        }
    }
    map
}

#[derive(Debug, Default)]
struct NestedDirInspection {
    nested_dirs: Vec<PathBuf>,
    safe_child_dirs: Vec<(PathBuf, String, u64)>,
    child_count: usize,
    reclaimable_bytes: u64,
    safe_reclaimable_bytes: u64,
    missing_keys: Vec<String>,
    unique_content_keys: Vec<String>,
    unique_samples: Vec<String>,
    skipped_reparse_count: usize,
}

#[inline]
fn is_os_junk_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    matches!(lower.as_str(), ".ds_store" | "thumbs.db" | "desktop.ini")
}

/// Checks whether a nested Zotero-key paper folder contains any unrecognized
/// user-created file, folder, or symlink/junction that is NOT a known
/// PaperForge machine-generated artifact. Returns the first flagged entry name.
fn has_unrecognized_user_files(child: &Path, key: &str) -> Option<String> {
    let Ok(rd) = fs::read_dir(child) else {
        return Some("<unreadable directory>".to_string());
    };
    let key_md_lower = format!("{key}.md").to_ascii_lowercase();
    for ent in rd.flatten() {
        let name = ent.file_name().to_string_lossy().into_owned();
        if is_os_junk_name(&name) {
            continue;
        }
        let p = ent.path();
        let Ok(md) = fs::symlink_metadata(&p) else {
            return Some(name);
        };
        if is_reparse_or_symlink(&p, &md) {
            return Some(format!("symlink/junction {name}"));
        }
        let lower = name.to_ascii_lowercase();
        if md.is_dir() {
            if !matches!(lower.as_str(), "images" | "assets" | "ai") {
                return Some(format!("{name}/"));
            }
            continue;
        }
        let is_machine_meta_tmp =
            lower.starts_with(".paper-meta.json.") && lower.ends_with(".tmp");
        let is_allowed_file = lower == key_md_lower
            || lower == "fulltext.md"
            || matches!(
                lower.as_str(),
                "paper-meta.json" | "ocr-meta.json" | "parse-meta.json" | "meta.json"
            )
            || lower.ends_with(".edtz")
            || is_machine_meta_tmp;
        if !is_allowed_file {
            return Some(name);
        }
    }
    None
}

fn inspect_nested_same_name_dirs(
    lit_dir: &Path,
    deep: bool,
    active_notes: Option<&HashMap<String, PathBuf>>,
) -> NestedDirInspection {
    let mut res = NestedDirInspection::default();
    let Ok(rd) = fs::read_dir(lit_dir) else {
        return res;
    };
    for ent in rd.flatten() {
        let p = ent.path();
        let Ok(pmd) = fs::symlink_metadata(&p) else {
            continue;
        };
        if is_reparse_or_symlink(&p, &pmd) || !pmd.is_dir() {
            continue;
        }
        let name = ent.file_name().to_string_lossy().into_owned();
        if !is_same_dir_name(lit_dir, &name) {
            continue;
        }
        let Ok(children) = fs::read_dir(&p) else {
            continue;
        };
        let mut child_dirs = Vec::new();
        for ch in children.flatten() {
            let ch_name = ch.file_name().to_string_lossy().into_owned();
            if is_os_junk_name(&ch_name) {
                continue;
            }
            res.child_count += 1;
            let cp = ch.path();
            let Ok(cmd) = fs::symlink_metadata(&cp) else {
                res.unique_content_keys.push(ch_name.clone());
                if res.unique_samples.len() < 5 {
                    res.unique_samples
                        .push(format!("unreadable entry: {ch_name}"));
                }
                continue;
            };
            if is_reparse_or_symlink(&cp, &cmd) {
                res.skipped_reparse_count += 1;
                res.unique_content_keys.push(ch_name.clone());
                if res.unique_samples.len() < 5 {
                    res.unique_samples
                        .push(format!("symlink/junction skipped: {ch_name}"));
                }
                continue;
            }
            if cmd.is_dir() {
                child_dirs.push(cp);
            } else {
                // Fail-closed: any standalone file inside the nested directory
                // blocks whole-folder archival so user notes/files are never lost.
                if deep {
                    res.reclaimable_bytes = res.reclaimable_bytes.saturating_add(cmd.len());
                }
                res.unique_content_keys.push(ch_name.clone());
                if res.unique_samples.len() < 5 {
                    res.unique_samples
                        .push(format!("unrecognized file: {ch_name}"));
                }
            }
        }
        res.nested_dirs.push(p.clone());
        if !deep {
            continue;
        }
        let owned_map;
        let canon_map = match active_notes {
            Some(m) => m,
            None => {
                owned_map = collect_active_canonical_notes(lit_dir);
                &owned_map
            }
        };
        let eval_child = |child: PathBuf| -> NestedDirInspection {
            let mut part = NestedDirInspection::default();
            let cname = child
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            let Some(key) = extract_zotero_key_from_dir(&cname) else {
                // Fail-closed: custom non-Zotero folders inside nested dir MUST be protected.
                part.reclaimable_bytes = part.reclaimable_bytes.saturating_add(dir_disk_bytes(&child));
                part.unique_content_keys.push(cname.clone());
                if part.unique_samples.len() < 5 {
                    part.unique_samples
                        .push(format!("unrecognized folder: {cname}"));
                }
                return part;
            };
            let Some(active_md) = canon_map.get(&key) else {
                part.reclaimable_bytes = part.reclaimable_bytes.saturating_add(dir_disk_bytes(&child));
                part.missing_keys.push(key);
                return part;
            };
            if let Some(extra) = has_unrecognized_user_files(&child, &key) {
                part.reclaimable_bytes = part.reclaimable_bytes.saturating_add(dir_disk_bytes(&child));
                part.unique_content_keys.push(key.clone());
                if part.unique_samples.len() < 5 {
                    part.unique_samples
                        .push(format!("{key}: extra user file {extra}"));
                }
                return part;
            }
            let legacy_md_path = child.join(format!("{key}.md"));
            if !legacy_md_path.is_file() {
                let sz = dir_disk_bytes(&child);
                part.reclaimable_bytes = part.reclaimable_bytes.saturating_add(sz);
                part.safe_reclaimable_bytes = part.safe_reclaimable_bytes.saturating_add(sz);
                part.safe_child_dirs.push((child, key, sz));
                return part;
            }
            match diff_note_files_fast(&legacy_md_path, active_md) {
                Ok(diff) => {
                    if diff.has_unique_content {
                        part.reclaimable_bytes =
                            part.reclaimable_bytes.saturating_add(dir_disk_bytes(&child));
                        part.unique_content_keys.push(key.clone());
                        if part.unique_samples.len() < 5 {
                            if let Some(first) = diff.unique_lines.first() {
                                part.unique_samples.push(format!(
                                    "{key}: {}",
                                    first.chars().take(60).collect::<String>()
                                ));
                            }
                        }
                    } else {
                        let sz = dir_disk_bytes(&child);
                        part.reclaimable_bytes = part.reclaimable_bytes.saturating_add(sz);
                        part.safe_reclaimable_bytes = part.safe_reclaimable_bytes.saturating_add(sz);
                        part.safe_child_dirs.push((child, key, sz));
                    }
                }
                Err(()) => {
                    // Fail-closed on unreadable or invalid UTF-8 bytes.
                    part.reclaimable_bytes =
                        part.reclaimable_bytes.saturating_add(dir_disk_bytes(&child));
                    part.unique_content_keys.push(key.clone());
                    if part.unique_samples.len() < 5 {
                        part.unique_samples
                            .push(format!("{key}: unreadable or invalid UTF-8"));
                    }
                }
            }
            part
        };

        let workers = parallel_worker_count(child_dirs.len());
        let parts: Vec<NestedDirInspection> = if workers <= 1 {
            child_dirs.into_iter().map(eval_child).collect()
        } else {
            let chunk_size = child_dirs.len().div_ceil(workers);
            std::thread::scope(|s| {
                let mut handles = Vec::with_capacity(workers);
                for chunk in child_dirs.chunks(chunk_size) {
                    let owned_chunk = chunk.to_vec();
                    let eval_ref = &eval_child;
                    handles.push(s.spawn(move || {
                        let mut acc = NestedDirInspection::default();
                        for ch in owned_chunk {
                            let part = eval_ref(ch);
                            acc.safe_child_dirs.extend(part.safe_child_dirs);
                            acc.reclaimable_bytes =
                                acc.reclaimable_bytes.saturating_add(part.reclaimable_bytes);
                            acc.safe_reclaimable_bytes = acc
                                .safe_reclaimable_bytes
                                .saturating_add(part.safe_reclaimable_bytes);
                            acc.missing_keys.extend(part.missing_keys);
                            acc.unique_content_keys.extend(part.unique_content_keys);
                            for sample in part.unique_samples {
                                if acc.unique_samples.len() < 5 {
                                    acc.unique_samples.push(sample);
                                }
                            }
                        }
                        acc
                    }));
                }
                handles
                    .into_iter()
                    .filter_map(|h| h.join().ok())
                    .collect()
            })
        };
        for part in parts {
            res.safe_child_dirs.extend(part.safe_child_dirs);
            res.reclaimable_bytes = res.reclaimable_bytes.saturating_add(part.reclaimable_bytes);
            res.safe_reclaimable_bytes = res
                .safe_reclaimable_bytes
                .saturating_add(part.safe_reclaimable_bytes);
            res.missing_keys.extend(part.missing_keys);
            res.unique_content_keys.extend(part.unique_content_keys);
            for sample in part.unique_samples {
                if res.unique_samples.len() < 5 {
                    res.unique_samples.push(sample);
                }
            }
        }
    }
    res
}

#[derive(Debug, Default)]
struct CoexistingLegacyInspection {
    safe_files: Vec<(PathBuf, String, u64)>, // (legacy_md, key, bytes)
    unique_files: Vec<(PathBuf, String, String)>, // (legacy_md, key, sample)
    orphan_renames: Vec<(PathBuf, PathBuf, String)>, // (legacy_md, canonical_md, key)
    fast_candidate_dirs: usize,
    total_reclaimable_bytes: u64,
}

fn inspect_workspace_legacy_notes(lit_dir: &Path, deep: bool) -> CoexistingLegacyInspection {
    let mut res = CoexistingLegacyInspection::default();
    let mut workspace_dirs = Vec::new();
    let Ok(rd) = fs::read_dir(lit_dir) else {
        return res;
    };
    for ent in rd.flatten() {
        let p = ent.path();
        if !p.is_dir() {
            continue;
        }
        let name = ent.file_name().to_string_lossy().into_owned();
        if is_same_dir_name(lit_dir, &name) {
            continue;
        }
        if extract_zotero_key_from_dir(&name).is_some() {
            workspace_dirs.push(p);
        } else if let Ok(sub_rd) = fs::read_dir(&p) {
            for sub in sub_rd.flatten() {
                if !deep && workspace_dirs.len() >= 40 {
                    break;
                }
                let sp = sub.path();
                if sp.is_dir() {
                    let sname = sub.file_name().to_string_lossy().into_owned();
                    if extract_zotero_key_from_dir(&sname).is_some() {
                        workspace_dirs.push(sp);
                    }
                }
            }
        }
        if !deep && workspace_dirs.len() >= 40 {
            break;
        }
    }

    if !deep {
        let mut inspected = 0usize;
        for ws in workspace_dirs {
            if inspected >= 40 {
                break;
            }
            inspected += 1;
            let ws_name = ws
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            let Some(key) = extract_zotero_key_from_dir(&ws_name) else {
                continue;
            };
            let prefix = format!("{key} - ");
            let Ok(files) = fs::read_dir(&ws) else {
                continue;
            };
            let has_legacy = files.flatten().any(|f| {
                let fp = f.path();
                if !fp.is_file() {
                    return false;
                }
                let fname = f.file_name().to_string_lossy().into_owned();
                fname.starts_with(&prefix) && fname.ends_with(".md")
            });
            if has_legacy {
                res.fast_candidate_dirs += 1;
            }
        }
        return res;
    }

    let eval_ws = |ws: &Path| -> CoexistingLegacyInspection {
        let mut part = CoexistingLegacyInspection::default();
        let ws_name = ws
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let Some(key) = extract_zotero_key_from_dir(&ws_name) else {
            return part;
        };
        let canon_path = ws.join(format!("{key}.md"));
        let prefix = format!("{key} - ");
        let Ok(files) = fs::read_dir(ws) else {
            return part;
        };
        let mut legacy_mds = Vec::new();
        for f in files.flatten() {
            let fp = f.path();
            if !fp.is_file() {
                continue;
            }
            let fname = f.file_name().to_string_lossy().into_owned();
            if fname.starts_with(&prefix) && fname.ends_with(".md") {
                legacy_mds.push(fp);
            }
        }
        if legacy_mds.is_empty() {
            return part;
        }
        part.fast_candidate_dirs += 1;
        if !canon_path.is_file() {
            if legacy_mds.len() == 1 {
                part.orphan_renames
                    .push((legacy_mds[0].clone(), canon_path, key));
            }
            return part;
        }
        let canon_bytes = match fs::read(&canon_path) {
            Ok(b) => b,
            Err(_) => {
                for leg in legacy_mds {
                    part.unique_files.push((
                        leg,
                        key.clone(),
                        format!("{key}: canonical unreadable or invalid UTF-8"),
                    ));
                }
                return part;
            }
        };
        let canon_txt = match std::str::from_utf8(&canon_bytes) {
            Ok(t) => t,
            Err(_) => {
                for leg in legacy_mds {
                    part.unique_files.push((
                        leg,
                        key.clone(),
                        format!("{key}: canonical unreadable or invalid UTF-8"),
                    ));
                }
                return part;
            }
        };
        for leg in legacy_mds {
            let sz = fs::metadata(&leg).map(|m| m.len()).unwrap_or(0);
            let Ok(diff) = diff_legacy_against_loaded_canonical(&leg, &canon_bytes, canon_txt)
            else {
                part.unique_files
                    .push((leg, key.clone(), "unreadable".to_string()));
                continue;
            };
            if diff.has_unique_content {
                let sample = diff
                    .unique_lines
                    .first()
                    .map(|s| format!("{key}: {}", s.chars().take(60).collect::<String>()))
                    .unwrap_or_else(|| key.clone());
                part.unique_files.push((leg, key.clone(), sample));
            } else {
                part.total_reclaimable_bytes = part.total_reclaimable_bytes.saturating_add(sz);
                part.safe_files.push((leg, key.clone(), sz));
            }
        }
        part
    };

    let workers = parallel_worker_count(workspace_dirs.len());
    let parts: Vec<CoexistingLegacyInspection> = if workers <= 1 {
        workspace_dirs.iter().map(|w| eval_ws(w)).collect()
    } else {
        let chunk_size = workspace_dirs.len().div_ceil(workers);
        std::thread::scope(|s| {
            let mut handles = Vec::with_capacity(workers);
            for chunk in workspace_dirs.chunks(chunk_size) {
                let eval_ref = &eval_ws;
                handles.push(s.spawn(move || {
                    let mut acc = CoexistingLegacyInspection::default();
                    for ws in chunk {
                        let part = eval_ref(ws);
                        acc.fast_candidate_dirs += part.fast_candidate_dirs;
                        acc.total_reclaimable_bytes = acc
                            .total_reclaimable_bytes
                            .saturating_add(part.total_reclaimable_bytes);
                        acc.safe_files.extend(part.safe_files);
                        acc.unique_files.extend(part.unique_files);
                        acc.orphan_renames.extend(part.orphan_renames);
                    }
                    acc
                }));
            }
            handles
                .into_iter()
                .filter_map(|h| h.join().ok())
                .collect()
        })
    };
    for part in parts {
        res.fast_candidate_dirs += part.fast_candidate_dirs;
        res.total_reclaimable_bytes = res
            .total_reclaimable_bytes
            .saturating_add(part.total_reclaimable_bytes);
        res.safe_files.extend(part.safe_files);
        res.unique_files.extend(part.unique_files);
        res.orphan_renames.extend(part.orphan_renames);
    }
    res
}

fn check_legacy_engine_dir(vault: &Path) -> Option<HealthFinding> {
    let engine_root = resolve_engine_dir(vault);
    let legacy_candidates = [
        vault.join("System").join("PaperForge"),
        vault.join("00_System").join("PaperForge"),
        vault.join("99_System").join("PaperForge"),
    ];
    let mut found = Vec::new();
    for cand in legacy_candidates {
        if cand.is_dir() && cand != engine_root {
            found.push(strip_verbatim_prefix(&cand).to_string_lossy().into_owned());
        }
    }
    if found.is_empty() {
        return None;
    }
    let fid = make_finding_id("layout.legacy_engine_dir", &found);
    Some(HealthFinding {
        finding_id: fid,
        check_id: "layout.legacy_engine_dir".to_string(),
        category: "layout".to_string(),
        tier: 2,
        title_zh: "发现旧版系统目录残留".to_string(),
        title_en: "Legacy system folder detected".to_string(),
        summary_zh: format!(
            "检测到 {} 处旧位置系统目录，可无损迁入当前隐藏工作目录并保留回滚备份。",
            found.len()
        ),
        summary_en: format!(
            "Found {} legacy system folder(s) that can be migrated safely with a rollback snapshot.",
            found.len()
        ),
        affected_count: found.len(),
        reclaimable_bytes: 0,
        safety_evidence: json!({ "legacy_dirs": found }),
        samples: found,
        action_kind: "open_resolver".to_string(),
        reversible: true,
        barrier_required: true,
        dismissed: false,
        blocker: None,
    })
}

fn check_interrupted_migration(vault: &Path) -> Option<HealthFinding> {
    let engine_root = resolve_engine_dir(vault);
    let manifest_path = engine_root.join("vault-manifest.json");
    let journal_path = engine_root.join(".migration-journal.json");
    let heavy_pending = fs::read_to_string(&manifest_path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.get("heavy_cutover_pending").and_then(Value::as_bool))
        .unwrap_or(false);
    let journal_exists = journal_path.is_file();
    if !heavy_pending && !journal_exists {
        return None;
    }
    let mut parts = Vec::new();
    if heavy_pending {
        parts.push("heavy_cutover_pending".to_string());
    }
    if journal_exists {
        parts.push("migration_journal".to_string());
    }
    let fid = make_finding_id("layout.interrupted_migration", &parts);
    Some(HealthFinding {
        finding_id: fid,
        check_id: "layout.interrupted_migration".to_string(),
        category: "layout".to_string(),
        tier: if heavy_pending { 3 } else { 1 },
        title_zh: if heavy_pending {
            "有一项目录迁移等待重启完成"
        } else {
            "检测到未清理的迁移日志"
        }
        .to_string(),
        title_en: if heavy_pending {
            "A folder migration is waiting to finish"
        } else {
            "Leftover migration log found"
        }
        .to_string(),
        summary_zh: if heavy_pending {
            "上次目录迁移尚未完成最后一步，建议重新打开文献库迁移向导继续或回滚。"
        } else {
            "上次迁移留下的过程日志已无用途，可一键核验并清理。"
        }
        .to_string(),
        summary_en: if heavy_pending {
            "A previous folder migration stopped before completion. Resume or roll back safely."
        } else {
            "A leftover migration journal can be safely verified and cleared."
        }
        .to_string(),
        affected_count: parts.len(),
        reclaimable_bytes: 0,
        safety_evidence: json!({
            "heavy_cutover_pending": heavy_pending,
            "migration_journal": journal_exists
        }),
        samples: parts,
        action_kind: if heavy_pending {
            "open_resolver".to_string()
        } else {
            "one_click".to_string()
        },
        reversible: true,
        barrier_required: true,
        dismissed: false,
        blocker: if heavy_pending {
            Some("heavy_cutover_pending".to_string())
        } else {
            None
        },
    })
}

fn check_config_schema_or_secrets(vault: &Path) -> Option<HealthFinding> {
    let cfg_path = vault.join("paperforge.json");
    if !cfg_path.is_file() {
        return None;
    }
    let raw = match fs::read_to_string(&cfg_path) {
        Ok(r) => r,
        Err(e) => {
            let fid = make_finding_id("config.schema_or_secrets", &["unreadable".to_string()]);
            return Some(HealthFinding {
                finding_id: fid,
                check_id: "config.schema_or_secrets".to_string(),
                category: "config".to_string(),
                tier: 3,
                title_zh: "配置文件暂时无法读取".to_string(),
                title_en: "Configuration file unreadable".to_string(),
                summary_zh: "为避免覆盖原有设置，已暂停自动修改，请检查文件权限。".to_string(),
                summary_en: "Automatic changes are paused to protect existing settings.".to_string(),
                affected_count: 1,
                reclaimable_bytes: 0,
                safety_evidence: json!({ "error": e.to_string() }),
                samples: vec!["paperforge.json".to_string()],
                action_kind: "manual_only".to_string(),
                reversible: false,
                barrier_required: false,
                dismissed: false,
                blocker: Some("config_unreadable".to_string()),
            });
        }
    };
    let doc: Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(e) => {
            let fid = make_finding_id("config.schema_or_secrets", &["corrupt_json".to_string()]);
            return Some(HealthFinding {
                finding_id: fid,
                check_id: "config.schema_or_secrets".to_string(),
                category: "config".to_string(),
                tier: 3,
                title_zh: "配置文件格式损坏".to_string(),
                title_en: "Configuration file is corrupted".to_string(),
                summary_zh: "为防止丢失旧设置，已暂停自动写入，请先修复或恢复配置备份。".to_string(),
                summary_en: "Automatic writes are paused until the configuration file is repaired.".to_string(),
                affected_count: 1,
                reclaimable_bytes: 0,
                safety_evidence: json!({ "error": e.to_string() }),
                samples: vec!["paperforge.json".to_string()],
                action_kind: "manual_only".to_string(),
                reversible: false,
                barrier_required: false,
                dismissed: false,
                blocker: Some("config_corrupt_json".to_string()),
            });
        }
    };
    let secret_keys = ["api_key", "paddleocr_api_key", "easyscholar_api_key", "vector_db_api_key"];
    let mut found_secrets = Vec::new();
    if let Some(obj) = doc.as_object() {
        for k in secret_keys {
            if let Some(val) = obj.get(k).and_then(Value::as_str) {
                if !val.trim().is_empty() {
                    found_secrets.push(k.to_string());
                }
            }
        }
    }
    if found_secrets.is_empty() {
        return None;
    }
    let fid = make_finding_id("config.schema_or_secrets", &found_secrets);
    Some(HealthFinding {
        finding_id: fid,
        check_id: "config.schema_or_secrets".to_string(),
        category: "config".to_string(),
        tier: 1,
        title_zh: "发现旧版明文密钥项".to_string(),
        title_en: "Plaintext secret fields found in settings".to_string(),
        summary_zh: format!(
            "检测到 {} 项旧版明文密钥字段，建议移入系统安全密钥链保存。",
            found_secrets.len()
        ),
        summary_en: format!(
            "Detected {} legacy plaintext key field(s) that should be moved into the OS keychain.",
            found_secrets.len()
        ),
        affected_count: found_secrets.len(),
        reclaimable_bytes: 0,
        safety_evidence: json!({ "fields": found_secrets }),
        samples: found_secrets,
        action_kind: "one_click".to_string(),
        reversible: true,
        barrier_required: false,
        dismissed: false,
        blocker: None,
    })
}

fn check_broken_managed_bases(vault: &Path) -> Option<HealthFinding> {
    let bases_dir = vault.join("Bases");
    if !bases_dir.is_dir() {
        return None;
    }
    let mut broken = Vec::new();
    if let Ok(rd) = fs::read_dir(&bases_dir) {
        for ent in rd.flatten() {
            let p = ent.path();
            if !p.is_file() || p.extension().and_then(|e| e.to_str()) != Some("base") {
                continue;
            }
            if let Ok(raw) = fs::read_to_string(&p) {
                if raw.contains("paperforge-managed:")
                    && raw.contains("\n- type: paperforge-table\nname:")
                {
                    broken.push(ent.file_name().to_string_lossy().into_owned());
                }
            }
        }
    }
    if broken.is_empty() {
        return None;
    }
    let fid = make_finding_id("bases.broken_indentation", &broken);
    Some(HealthFinding {
        finding_id: fid,
        check_id: "bases.broken_indentation".to_string(),
        category: "layout".to_string(),
        tier: 0,
        title_zh: "托管表格视图格式待修正".to_string(),
        title_en: "Managed table view formatting issue".to_string(),
        summary_zh: format!(
            "发现 {} 个自动生成的表格配置文件缩进异常，可自动静默修复且不影响自建视图。",
            broken.len()
        ),
        summary_en: format!(
            "Found {} generated table config file(s) with broken indentation; safe to auto-fix.",
            broken.len()
        ),
        affected_count: broken.len(),
        reclaimable_bytes: 0,
        safety_evidence: json!({ "files": broken }),
        samples: broken,
        action_kind: "auto_heal".to_string(),
        reversible: true,
        barrier_required: false,
        dismissed: false,
        blocker: None,
    })
}

fn read_state_seq(engine_root: &Path) -> i64 {
    fs::read_to_string(engine_root.join("indexes").join(".state-seq.json"))
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|v| v.get("seq").and_then(Value::as_i64))
        .unwrap_or(0)
}

fn check_index_integrity_or_drift(vault: &Path, deep: bool) -> Option<HealthFinding> {
    let engine_root = resolve_engine_dir(vault);
    let idx_path = engine_root.join("indexes").join("formal-library.json");
    let db_path = engine_root.join("indexes").join("paperforge.db");
    if !idx_path.is_file() {
        return None;
    }
    let idx_count = read_formal_library_envelope(vault)
        .map(|(items, _, _)| items.len())
        .unwrap_or(0);
    if !db_path.is_file() {
        let fid = make_finding_id("index.db_integrity_or_drift", &["missing_db".to_string()]);
        return Some(HealthFinding {
            finding_id: fid,
            check_id: "index.db_integrity_or_drift".to_string(),
            category: "index".to_string(),
            tier: 1,
            title_zh: "检索数据库尚未建立".to_string(),
            title_en: "Search database missing".to_string(),
            summary_zh: "点击即可从现有文献清单自动重建本地检索数据库。".to_string(),
            summary_en: "Rebuild the local search database automatically from your library catalog.".to_string(),
            affected_count: idx_count.max(1),
            reclaimable_bytes: 0,
            safety_evidence: json!({ "index_count": idx_count, "db_exists": false }),
            samples: Vec::new(),
            action_kind: "one_click".to_string(),
            reversible: true,
            barrier_required: false,
            dismissed: false,
            blocker: None,
        });
    }
    let Some(conn) = open_readonly_db(&db_path) else {
        let fid = make_finding_id("index.db_integrity_or_drift", &["db_unreadable".to_string()]);
        return Some(HealthFinding {
            finding_id: fid,
            check_id: "index.db_integrity_or_drift".to_string(),
            category: "index".to_string(),
            tier: 3,
            title_zh: "检索数据库暂时无法打开".to_string(),
            title_en: "Search database unreadable".to_string(),
            summary_zh: "可能正在被其他程序占用或权限受限，请稍后重试体检。".to_string(),
            summary_en: "The database may be locked by another process or restricted by permissions.".to_string(),
            affected_count: 1,
            reclaimable_bytes: 0,
            safety_evidence: json!({ "db_exists": true, "readable": false }),
            samples: Vec::new(),
            action_kind: "manual_only".to_string(),
            reversible: false,
            barrier_required: false,
            dismissed: false,
            blocker: Some("db_unreadable".to_string()),
        });
    };
    let db_count: usize = if table_exists(&conn, "papers") {
        conn.query_row("SELECT COUNT(*) FROM papers", [], |r| r.get::<_, i64>(0))
            .unwrap_or(0) as usize
    } else {
        0
    };
    let mut qc_ok = true;
    if deep {
        let qc: String = conn
            .query_row("PRAGMA quick_check", [], |r| r.get(0))
            .unwrap_or_else(|_| "error".to_string());
        qc_ok = qc.eq_ignore_ascii_case("ok");
    }
    if qc_ok && db_count == idx_count {
        return None;
    }
    let fp = vec![format!("idx={idx_count}"), format!("db={db_count}"), format!("qc={qc_ok}")];
    let fid = make_finding_id("index.db_integrity_or_drift", &fp);
    Some(HealthFinding {
        finding_id: fid,
        check_id: "index.db_integrity_or_drift".to_string(),
        category: "index".to_string(),
        tier: if qc_ok { 1 } else { 3 },
        title_zh: if qc_ok {
            "文献索引数量存在差异"
        } else {
            "检索数据库完整性异常"
        }
        .to_string(),
        title_en: if qc_ok {
            "Library index count drift detected"
        } else {
            "Search database integrity issue"
        }
        .to_string(),
        summary_zh: if qc_ok {
            format!("清单共 {idx_count} 篇，索引库共 {db_count} 篇，可一键对账同步。")
        } else {
            "检测到检索数据库校验异常，建议先检查文件占用或从清单安全重建。".to_string()
        },
        summary_en: if qc_ok {
            format!("Catalog has {idx_count} papers while the search index has {db_count}; safe to reconcile.")
        } else {
            "Database integrity check failed; rebuild from catalog after checking file locks.".to_string()
        },
        affected_count: idx_count.abs_diff(db_count).max(1),
        reclaimable_bytes: 0,
        safety_evidence: json!({ "index_count": idx_count, "db_count": db_count, "quick_check_ok": qc_ok }),
        samples: fp,
        action_kind: if qc_ok {
            "one_click".to_string()
        } else {
            "manual_only".to_string()
        },
        reversible: true,
        barrier_required: false,
        dismissed: false,
        blocker: if qc_ok {
            None
        } else {
            Some("db_integrity_failed".to_string())
        },
    })
}

fn check_db_bloat(vault: &Path) -> Option<HealthFinding> {
    let db_path = resolve_engine_dir(vault).join("indexes").join("paperforge.db");
    if !db_path.is_file() {
        return None;
    }
    let total_bytes = fs::metadata(&db_path).map(|m| m.len()).unwrap_or(0);
    let conn = open_readonly_db(&db_path)?;
    let page_size: u64 = conn
        .query_row("PRAGMA page_size", [], |r| r.get::<_, i64>(0))
        .unwrap_or(0)
        .max(0) as u64;
    let freelist_count: u64 = conn
        .query_row("PRAGMA freelist_count", [], |r| r.get::<_, i64>(0))
        .unwrap_or(0)
        .max(0) as u64;
    let reclaimable = page_size.saturating_mul(freelist_count);
    let ratio = if total_bytes > 0 {
        reclaimable as f64 / total_bytes as f64
    } else {
        0.0
    };
    if reclaimable < DB_BLOAT_MIN_BYTES || ratio < DB_BLOAT_MIN_RATIO {
        return None;
    }
    let mb = (reclaimable as f64) / (1024.0 * 1024.0);
    let fid = make_finding_id("index.db_bloat", &[format!("reclaim={}", reclaimable / (1024 * 1024))]);
    Some(HealthFinding {
        finding_id: fid,
        check_id: "index.db_bloat".to_string(),
        category: "index".to_string(),
        tier: 1,
        title_zh: "检索数据库可整理释放空间".to_string(),
        title_en: "Search database can be compacted".to_string(),
        summary_zh: format!(
            "当前可安全压缩回收约 {mb:.1} MB 碎片空间，不会丢失任何文献记录。"
        ),
        summary_en: format!(
            "Approximately {mb:.1} MB of unused database space can be reclaimed safely."
        ),
        affected_count: 1,
        reclaimable_bytes: reclaimable,
        safety_evidence: json!({
            "total_bytes": total_bytes,
            "reclaimable_bytes": reclaimable,
            "ratio": ratio
        }),
        samples: Vec::new(),
        action_kind: "one_click".to_string(),
        reversible: true,
        barrier_required: false,
        dismissed: false,
        blocker: None,
    })
}

fn check_embed_coverage(vault: &Path) -> Option<HealthFinding> {
    let snap = read_embed_db_coverage(vault);
    if !snap.present {
        return None;
    }
    let is_hash_stub = snap.provider.to_ascii_lowercase().contains("hash")
        || snap.model.to_ascii_lowercase().contains("hash-stub");
    let ocr_ready = snap.ocr_doc_ids.len();
    let body_covered = snap.ocr_body_counts_by_doc.len();
    let missing_body = ocr_ready.saturating_sub(body_covered);
    if !is_hash_stub && missing_body == 0 {
        return None;
    }
    let fp = vec![format!("stub={is_hash_stub}"), format!("missing_body={missing_body}")];
    let fid = make_finding_id("embed.incomplete_or_hash_stub", &fp);
    Some(HealthFinding {
        finding_id: fid,
        check_id: "embed.incomplete_or_hash_stub".to_string(),
        category: "index".to_string(),
        tier: 0,
        title_zh: if is_hash_stub {
            "语义搜索索引待升级为真实向量"
        } else {
            "部分论文缺少正文语义索引"
        }
        .to_string(),
        title_en: if is_hash_stub {
            "Semantic index needs real embeddings"
        } else {
            "Some papers are missing body search vectors"
        }
        .to_string(),
        summary_zh: if is_hash_stub {
            "检测到旧版占位向量，后台将自动重建为真实多语言语义向量。".to_string()
        } else {
            format!("有 {missing_body} 篇已解析论文缺少正文语义索引，可在后台自动补全。")
        },
        summary_en: if is_hash_stub {
            "Legacy placeholder vectors were found and will be rebuilt automatically.".to_string()
        } else {
            format!("{missing_body} parsed paper(s) are missing full-text semantic vectors.")
        },
        affected_count: if is_hash_stub { snap.doc_ids.len().max(1) } else { missing_body },
        reclaimable_bytes: 0,
        safety_evidence: json!({
            "is_hash_stub": is_hash_stub,
            "ocr_docs": ocr_ready,
            "ocr_body_docs": body_covered,
            "missing_body_docs": missing_body
        }),
        samples: Vec::new(),
        action_kind: "auto_heal".to_string(),
        reversible: true,
        barrier_required: false,
        dismissed: false,
        blocker: None,
    })
}

fn check_ocr_conflicts(vault: &Path, deep: bool) -> Option<HealthFinding> {
    let keys: Vec<String> = if deep {
        let payload = list_ocr_conflicts(vault, None);
        let conflicts = payload
            .get("data")
            .and_then(|d| d.get("conflicts"))
            .and_then(Value::as_array)?;
        conflicts
            .iter()
            .filter_map(|c| {
                c.get("zotero_key")
                    .or_else(|| c.get("key"))
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned)
            })
            .collect()
    } else {
        let (items, _, _) = read_formal_library_envelope(vault)?;
        items
            .iter()
            .filter(|it| it.get("pdf_selection_conflict").and_then(Value::as_bool) == Some(true))
            .filter_map(|it| it.get("zotero_key").and_then(Value::as_str).map(ToOwned::to_owned))
            .collect()
    };
    if keys.is_empty() {
        return None;
    }
    let count = keys.len();
    let fid = make_finding_id("ocr.real_pdf_conflict", &keys);
    Some(HealthFinding {
        finding_id: fid,
        check_id: "ocr.real_pdf_conflict".to_string(),
        category: "ocr".to_string(),
        tier: 3,
        title_zh: "有论文存在多份不同 PDF 待选择".to_string(),
        title_en: "Papers with multiple distinct PDFs need selection".to_string(),
        summary_zh: format!(
            "发现 {count} 篇论文包含内容不同的多份附件（如正文与补充材料），请确认主稿附件。"
        ),
        summary_en: format!(
            "{count} paper(s) have multiple distinct PDF attachments; choose the primary manuscript."
        ),
        affected_count: count,
        reclaimable_bytes: 0,
        safety_evidence: json!({ "keys": keys }),
        samples: keys.into_iter().take(6).collect(),
        action_kind: "open_resolver".to_string(),
        reversible: true,
        barrier_required: false,
        dismissed: false,
        blocker: None,
    })
}

fn check_ocr_upgrades(vault: &Path) -> Option<HealthFinding> {
    let val = handle_ocr_upgrades_native(vault, None);
    let count = val
        .get("candidates")
        .or_else(|| val.get("items"))
        .or_else(|| val.get("data").and_then(|d| d.get("candidates").or_else(|| d.get("items"))))
        .and_then(Value::as_array)
        .map(Vec::len)
        .unwrap_or(0);
    if count == 0 {
        return None;
    }
    let fid = make_finding_id("ocr.bundle_upgrade_available", &[format!("count={count}")]);
    Some(HealthFinding {
        finding_id: fid,
        check_id: "ocr.bundle_upgrade_available".to_string(),
        category: "ocr".to_string(),
        tier: 1,
        title_zh: "部分已解析文献可升级结构".to_string(),
        title_en: "Parsed papers can be refreshed".to_string(),
        summary_zh: format!("有 {count} 篇文献的解析产物可按最新结构刷新，不影响你的笔记正文。"),
        summary_en: format!("{count} parsed paper(s) can be refreshed safely without touching your notes."),
        affected_count: count,
        reclaimable_bytes: 0,
        safety_evidence: json!({ "candidate_count": count }),
        samples: Vec::new(),
        action_kind: "open_resolver".to_string(),
        reversible: true,
        barrier_required: false,
        dismissed: false,
        blocker: None,
    })
}

fn check_domain_mode_drift(vault: &Path, lit_dir: &Path) -> Option<HealthFinding> {
    let cfg = load_canonical_config(vault).ok()?;
    let mode = cfg
        .doc
        .get("domain_mode")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| s.eq_ignore_ascii_case("unified"))
        .unwrap_or("per_collection");
    let (items, _, _) = read_formal_library_envelope(vault)?;
    let mut drifted = Vec::new();
    for it in &items {
        let key = it.get("zotero_key").and_then(Value::as_str).unwrap_or("");
        let dom = it.get("domain").and_then(Value::as_str).unwrap_or("");
        let pr = it.get("paper_root").and_then(Value::as_str).unwrap_or("");
        if key.is_empty() || pr.is_empty() {
            continue;
        }
        let self_nested = is_same_dir_name(lit_dir, dom);
        let parts: Vec<&str> = pr.trim_end_matches('/').split('/').collect();
        // Expect `Resources/Literature/<KEY> - ...` (len 3) in unified mode,
        // `Resources/Literature/<domain>/<KEY> - ...` (len 4) in per_collection mode.
        let lit_base = lit_dir
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("Literature");
        let after_lit = parts
            .iter()
            .position(|seg| seg.eq_ignore_ascii_case(lit_base))
            .map(|i| parts.len().saturating_sub(i + 1));
        let depth_mismatch = match (mode, after_lit) {
            ("unified", Some(n)) => n != 1,
            ("per_collection", Some(n)) => n != 2,
            _ => false,
        };
        if self_nested || depth_mismatch {
            drifted.push(key.to_string());
        }
    }
    if drifted.is_empty() {
        return None;
    }
    let fid = make_finding_id("workspace.domain_mode_drift", &drifted);
    Some(HealthFinding {
        finding_id: fid,
        check_id: "workspace.domain_mode_drift".to_string(),
        category: "workspace".to_string(),
        tier: 2,
        title_zh: "目录层级与当前整理方式不一致".to_string(),
        title_en: "Folder layout does not match current organization mode".to_string(),
        summary_zh: format!(
            "发现 {} 篇文献所在层级与当前选择的分组方式不同，可在确认无重名冲突后整理归位。",
            drifted.len()
        ),
        summary_en: format!(
            "{} paper workspace(s) are stored under a different folder depth than the current mode.",
            drifted.len()
        ),
        affected_count: drifted.len(),
        reclaimable_bytes: 0,
        safety_evidence: json!({ "mode": mode, "drifted_count": drifted.len() }),
        samples: drifted.into_iter().take(6).collect(),
        action_kind: "open_resolver".to_string(),
        reversible: true,
        barrier_required: false,
        dismissed: false,
        blocker: None,
    })
}

fn check_orphan_papers(vault: &Path) -> Option<HealthFinding> {
    let engine_root = resolve_engine_dir(vault);
    let db_path = engine_root.join("indexes").join("paperforge.db");
    let (items, _, _) = read_formal_library_envelope(vault)?;
    let active_keys: HashSet<String> = items
        .iter()
        .filter_map(|it| it.get("zotero_key").and_then(Value::as_str).map(ToOwned::to_owned))
        .collect();
    let conn = open_readonly_db(&db_path)?;
    if !table_exists(&conn, "papers") {
        return None;
    }
    let mut stmt = conn.prepare("SELECT zotero_key FROM papers").ok()?;
    let db_keys: Vec<String> = stmt
        .query_map([], |r| r.get::<_, String>(0))
        .ok()?
        .flatten()
        .collect();
    let orphans: Vec<String> = db_keys
        .into_iter()
        .filter(|k| !k.is_empty() && !active_keys.contains(k))
        .collect();
    if orphans.is_empty() {
        return None;
    }
    let fid = make_finding_id("storage.orphan_papers", &orphans);
    Some(HealthFinding {
        finding_id: fid,
        check_id: "storage.orphan_papers".to_string(),
        category: "storage".to_string(),
        tier: 2,
        title_zh: "存在已移出文献库的孤儿记录".to_string(),
        title_en: "Orphan paper records found".to_string(),
        summary_zh: format!(
            "发现 {} 条索引记录已不在当前文献清单中，可安全移入回收站。",
            orphans.len()
        ),
        summary_en: format!(
            "Found {} paper record(s) no longer present in the library catalog.",
            orphans.len()
        ),
        affected_count: orphans.len(),
        reclaimable_bytes: 0,
        safety_evidence: json!({ "orphan_count": orphans.len() }),
        samples: orphans.into_iter().take(6).collect(),
        action_kind: "archive_to_trash".to_string(),
        reversible: true,
        barrier_required: false,
        dismissed: false,
        blocker: None,
    })
}

fn check_agent_skill_drift(vault: &Path) -> Option<HealthFinding> {
    let digest = check_skill_drift_fast(vault)?;
    let fid = make_finding_id("agent.skill_or_mcp_drift", &[digest]);
    Some(HealthFinding {
        finding_id: fid,
        check_id: "agent.skill_or_mcp_drift".to_string(),
        category: "agent".to_string(),
        tier: 1,
        title_zh: "AI 助手配置副本可刷新".to_string(),
        title_en: "AI assistant skill copy is outdated".to_string(),
        summary_zh: "检测到本地 AI 助手技能副本已过期，可一键同步为最新版。".to_string(),
        summary_en: "The local AI assistant skill files are outdated and can be refreshed in one click.".to_string(),
        affected_count: 1,
        reclaimable_bytes: 0,
        safety_evidence: json!({ "skill_status": "outdated" }),
        samples: vec![".agents/skills/paperforge".to_string()],
        action_kind: "one_click".to_string(),
        reversible: true,
        barrier_required: false,
        dismissed: false,
        blocker: None,
    })
}

fn categories_for_check_ids(checks: &HashSet<String>) -> HashSet<String> {
    let mut cats = HashSet::new();
    for cid in checks {
        if cid.starts_with("layout.") || cid.starts_with("bases.") {
            cats.insert("layout".to_string());
        } else if cid.starts_with("config.") {
            cats.insert("config".to_string());
        } else if cid.starts_with("workspace.") {
            cats.insert("workspace".to_string());
        } else if cid.starts_with("index.") || cid.starts_with("embed.") {
            cats.insert("index".to_string());
        } else if cid.starts_with("ocr.") {
            cats.insert("ocr".to_string());
        } else if cid.starts_with("storage.") {
            cats.insert("storage".to_string());
        } else if cid.starts_with("agent.") {
            cats.insert("agent".to_string());
        }
    }
    cats
}

pub fn scan_vault_health(
    vault: &Path,
    mode: &str,
    categories: Option<&HashSet<String>>,
) -> Value {
    let (val, _, _) = scan_vault_health_inner(vault, mode, categories, false);
    val
}

fn scan_vault_health_inner(
    vault: &Path,
    mode: &str,
    categories: Option<&HashSet<String>>,
    bypass_cache: bool,
) -> (
    Value,
    Option<NestedDirInspection>,
    Option<CoexistingLegacyInspection>,
) {
    let started = Instant::now();
    let deep = mode.eq_ignore_ascii_case("deep");
    let effective_mode = if deep { "deep" } else { "fast" };
    let engine_root = resolve_engine_dir(vault);
    let lit_dir = resolve_lit_dir(vault);
    let vault_key = canonical_vault_key(vault);
    let cache_key = (
        vault_key.clone(),
        effective_mode.to_string(),
        categories_cache_key(categories),
    );
    let fp = if !bypass_cache {
        Some(compute_health_scan_fingerprint(vault, &vault_key, &engine_root, &lit_dir, deep))
    } else {
        None
    };
    if let Some(ref cur_fp) = fp {
        let mut cache = health_scan_cache().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = cache.get_mut(&cache_key) {
            if &entry.fingerprint == cur_fp {
                entry.last_access = HEALTH_CACHE_CLOCK.fetch_add(1, Ordering::Relaxed);
                let val = mark_cached_flag(
                    entry.value.clone(),
                    true,
                    started.elapsed().as_secs_f64() * 1000.0,
                );
                return (val, None, None);
            }
        }
    }

    let dismissals = load_dismissals(&engine_root);

    let want_cat = |cat: &str| categories.is_none_or(|set| set.contains(cat));
    let mut findings: Vec<HealthFinding> = Vec::new();
    let mut cached_nested: Option<NestedDirInspection> = None;
    let mut cached_legacy: Option<CoexistingLegacyInspection> = None;

    if want_cat("layout") {
        if let Some(f) = check_legacy_engine_dir(vault) {
            findings.push(f);
        }
        if let Some(f) = check_interrupted_migration(vault) {
            findings.push(f);
        }
        if let Some(f) = check_broken_managed_bases(vault) {
            findings.push(f);
        }
    }
    if want_cat("config") {
        if let Some(f) = check_config_schema_or_secrets(vault) {
            findings.push(f);
        }
    }
    if want_cat("workspace") {
        let active_notes = if deep {
            Some(collect_active_canonical_notes(&lit_dir))
        } else {
            None
        };
        let nested = inspect_nested_same_name_dirs(&lit_dir, deep, active_notes.as_ref());
        if !nested.nested_dirs.is_empty() {
            let parts: Vec<String> = nested
                .nested_dirs
                .iter()
                .map(|p| format!("{}#{}", p.to_string_lossy(), nested.child_count))
                .collect();
            let has_blocker = deep
                && (!nested.missing_keys.is_empty()
                    || !nested.unique_content_keys.is_empty()
                    || nested.skipped_reparse_count > 0);
            if !deep || !has_blocker {
                let fid = make_finding_id("workspace.nested_same_name_dir", &parts);
                let mb = (nested.reclaimable_bytes as f64) / (1024.0 * 1024.0);
                findings.push(HealthFinding {
                    finding_id: fid,
                    check_id: "workspace.nested_same_name_dir".to_string(),
                    category: "workspace".to_string(),
                    tier: 2,
                    title_zh: "发现历史嵌套重复目录".to_string(),
                    title_en: "Nested duplicate literature folder detected".to_string(),
                    summary_zh: if !deep {
                        format!(
                            "发现同名嵌套目录（含 {} 项），建议运行全面体检核对内容后安全归档到回收站。",
                            nested.child_count
                        )
                    } else {
                        format!(
                            "已核对 {} 项历史嵌套内容：0 篇缺失、0 篇独有正文，可释放约 {mb:.1} MB 并恢复准确计数。",
                            nested.child_count
                        )
                    },
                    summary_en: if !deep {
                        format!(
                            "Found a nested duplicate folder with {} entries. Run a full check to verify zero content loss before archiving.",
                            nested.child_count
                        )
                    } else {
                        format!(
                            "Verified {} nested entries with 0 missing papers and 0 unique notes. Safe to archive ({mb:.1} MB).",
                            nested.child_count
                        )
                    },
                    affected_count: nested.child_count.max(nested.nested_dirs.len()),
                    reclaimable_bytes: nested.reclaimable_bytes,
                    safety_evidence: json!({
                        "verified_deep": deep,
                        "nested_dir_count": nested.nested_dirs.len(),
                        "child_count": nested.child_count,
                        "missing_canonical_count": nested.missing_keys.len(),
                        "unique_content_count": nested.unique_content_keys.len(),
                        "skipped_reparse_count": nested.skipped_reparse_count
                    }),
                    samples: nested
                        .nested_dirs
                        .iter()
                        .map(|p| {
                            p.strip_prefix(vault)
                                .unwrap_or(p)
                                .to_string_lossy()
                                .replace('\\', "/")
                        })
                        .collect(),
                    action_kind: "archive_to_trash".to_string(),
                    reversible: true,
                    barrier_required: false,
                    dismissed: false,
                    blocker: None,
                });
            } else {
                // Partial-safe split: offer Tier 2 archive for verified-safe children only,
                // while keeping missing/unique/reparse items strictly protected in Tier 3.
                if !nested.safe_child_dirs.is_empty() {
                    let safe_fp: Vec<String> = nested
                        .safe_child_dirs
                        .iter()
                        .map(|(p, _, _)| p.to_string_lossy().into_owned())
                        .collect();
                    let fid_safe = make_finding_id("workspace.nested_same_name_dir", &safe_fp);
                    let mb = (nested.safe_reclaimable_bytes as f64) / (1024.0 * 1024.0);
                    findings.push(HealthFinding {
                        finding_id: fid_safe,
                        check_id: "workspace.nested_same_name_dir".to_string(),
                        category: "workspace".to_string(),
                        tier: 2,
                        title_zh: "可安全归档的嵌套重复子目录".to_string(),
                        title_en: "Safe nested duplicate subfolders ready to archive".to_string(),
                        summary_zh: format!(
                            "嵌套目录中有 {} 项已核对无独有内容，可单独移入回收站（约 {mb:.1} MB）；其余异常项保持原位保护。",
                            nested.safe_child_dirs.len()
                        ),
                        summary_en: format!(
                            "{} nested subfolder(s) verified safe to archive ({mb:.1} MB); remaining flagged items stay protected.",
                            nested.safe_child_dirs.len()
                        ),
                        affected_count: nested.safe_child_dirs.len(),
                        reclaimable_bytes: nested.safe_reclaimable_bytes,
                        safety_evidence: json!({
                            "verified_deep": true,
                            "partial_safe": true,
                            "safe_child_count": nested.safe_child_dirs.len(),
                            "missing_canonical_count": nested.missing_keys.len(),
                            "unique_content_count": nested.unique_content_keys.len(),
                            "skipped_reparse_count": nested.skipped_reparse_count
                        }),
                        samples: nested
                            .safe_child_dirs
                            .iter()
                            .take(5)
                            .map(|(_, k, _)| k.clone())
                            .collect(),
                        action_kind: "archive_to_trash".to_string(),
                        reversible: true,
                        barrier_required: false,
                        dismissed: false,
                        blocker: None,
                    });
                }
                let blocked_count = nested.missing_keys.len() + nested.unique_content_keys.len();
                let fid_blk = make_finding_id("workspace.nested_same_name_dir_protected", &parts);
                findings.push(HealthFinding {
                    finding_id: fid_blk,
                    check_id: "workspace.nested_same_name_dir".to_string(),
                    category: "workspace".to_string(),
                    tier: 3,
                    title_zh: "嵌套目录中含受保护项".to_string(),
                    title_en: "Protected items found in nested duplicate folder".to_string(),
                    summary_zh: format!(
                        "嵌套目录含 {} 篇缺失或 {} 篇存在独有内容/符号链接，已禁止自动归档，请先人工核对。",
                        nested.missing_keys.len(),
                        nested.unique_content_keys.len()
                    ),
                    summary_en: format!(
                        "Nested folder contains {} missing and {} unique-content/linked item(s); automatic archiving is blocked.",
                        nested.missing_keys.len(),
                        nested.unique_content_keys.len()
                    ),
                    affected_count: blocked_count.max(1),
                    reclaimable_bytes: 0,
                    safety_evidence: json!({
                        "verified_deep": true,
                        "missing_canonical_count": nested.missing_keys.len(),
                        "unique_content_count": nested.unique_content_keys.len(),
                        "skipped_reparse_count": nested.skipped_reparse_count
                    }),
                    samples: nested
                        .missing_keys
                        .iter()
                        .take(3)
                        .cloned()
                        .chain(nested.unique_samples.iter().take(3).cloned())
                        .collect(),
                    action_kind: "manual_only".to_string(),
                    reversible: false,
                    barrier_required: false,
                    dismissed: false,
                    blocker: Some("nested_has_unique_or_missing".to_string()),
                });
            }
        }
        if deep {
            cached_nested = Some(nested);
        }

        let leg = inspect_workspace_legacy_notes(&lit_dir, deep);
        if (!deep && leg.fast_candidate_dirs > 0)
            || (deep && (!leg.safe_files.is_empty() || !leg.unique_files.is_empty()))
        {
            if !deep {
                let fp = vec![format!("fast_dirs={}", leg.fast_candidate_dirs)];
                let fid = make_finding_id("workspace.coexisting_legacy_note", &fp);
                findings.push(HealthFinding {
                    finding_id: fid,
                    check_id: "workspace.coexisting_legacy_note".to_string(),
                    category: "workspace".to_string(),
                    tier: 2,
                    title_zh: "发现历史重名旧笔记".to_string(),
                    title_en: "Coexisting legacy duplicate notes detected".to_string(),
                    summary_zh: format!(
                        "抽样检测到至少 {} 个论文目录并存旧文件名笔记，建议运行全面体检逐篇核对后归档到回收站。",
                        leg.fast_candidate_dirs
                    ),
                    summary_en: format!(
                        "Sampled at least {} paper folder(s) with legacy duplicate note names. Run a full check before archiving.",
                        leg.fast_candidate_dirs
                    ),
                    affected_count: leg.fast_candidate_dirs,
                    reclaimable_bytes: 0,
                    safety_evidence: json!({
                        "verified_deep": false,
                        "sampled": true,
                        "sample_hits": leg.fast_candidate_dirs
                    }),
                    samples: Vec::new(),
                    action_kind: "archive_to_trash".to_string(),
                    reversible: true,
                    barrier_required: false,
                    dismissed: false,
                    blocker: None,
                });
            } else {
                if !leg.safe_files.is_empty() {
                    let fp: Vec<String> = leg
                        .safe_files
                        .iter()
                        .map(|(p, _, _)| p.to_string_lossy().into_owned())
                        .collect();
                    let fid = make_finding_id("workspace.coexisting_legacy_note", &fp);
                    findings.push(HealthFinding {
                        finding_id: fid,
                        check_id: "workspace.coexisting_legacy_note".to_string(),
                        category: "workspace".to_string(),
                        tier: 2,
                        title_zh: "可安全归档的历史重名旧笔记".to_string(),
                        title_en: "Safe legacy duplicate notes ready to archive".to_string(),
                        summary_zh: format!(
                            "已逐篇比对 {} 份旧笔记：均无独有手写内容，可一键安全移入可恢复回收站。",
                            leg.safe_files.len()
                        ),
                        summary_en: format!(
                            "Verified {} legacy duplicate note(s) have no unique prose and can be safely archived to Trash.",
                            leg.safe_files.len()
                        ),
                        affected_count: leg.safe_files.len(),
                        reclaimable_bytes: leg.total_reclaimable_bytes,
                        safety_evidence: json!({
                            "verified_deep": true,
                            "checked_pairs": leg.safe_files.len() + leg.unique_files.len(),
                            "safe_count": leg.safe_files.len(),
                            "unique_content_count": leg.unique_files.len()
                        }),
                        samples: leg
                            .safe_files
                            .iter()
                            .take(5)
                            .map(|(p, _, _)| {
                                p.file_name()
                                    .map(|n| n.to_string_lossy().into_owned())
                                    .unwrap_or_default()
                            })
                            .collect(),
                        action_kind: "archive_to_trash".to_string(),
                        reversible: true,
                        barrier_required: false,
                        dismissed: false,
                        blocker: None,
                    });
                }
                if !leg.unique_files.is_empty() {
                    let fp: Vec<String> = leg
                        .unique_files
                        .iter()
                        .map(|(p, _, _)| p.to_string_lossy().into_owned())
                        .collect();
                    let fid = make_finding_id("workspace.coexisting_legacy_note_unique", &fp);
                    findings.push(HealthFinding {
                        finding_id: fid,
                        check_id: "workspace.coexisting_legacy_note".to_string(),
                        category: "workspace".to_string(),
                        tier: 3,
                        title_zh: "发现含独有内容的旧版笔记".to_string(),
                        title_en: "Legacy duplicate notes with unique content".to_string(),
                        summary_zh: format!(
                            "有 {} 份旧笔记包含现行主笔记缺失的正文段落，已自动拦截禁止归档，请人工对比合并。",
                            leg.unique_files.len()
                        ),
                        summary_en: format!(
                            "{} legacy note(s) contain prose missing from the canonical note and are protected from archiving.",
                            leg.unique_files.len()
                        ),
                        affected_count: leg.unique_files.len(),
                        reclaimable_bytes: 0,
                        safety_evidence: json!({
                            "verified_deep": true,
                            "unique_content_count": leg.unique_files.len()
                        }),
                        samples: leg
                            .unique_files
                            .iter()
                            .take(5)
                            .map(|(_, _, s)| s.clone())
                            .collect(),
                        action_kind: "manual_only".to_string(),
                        reversible: false,
                        barrier_required: false,
                        dismissed: false,
                        blocker: Some("legacy_has_unique_content".to_string()),
                    });
                }
            }
        }
        if deep && !leg.orphan_renames.is_empty() {
            let fp: Vec<String> = leg
                .orphan_renames
                .iter()
                .map(|(p, _, _)| p.to_string_lossy().into_owned())
                .collect();
            let fid = make_finding_id("workspace.orphan_legacy_note_name", &fp);
            findings.push(HealthFinding {
                finding_id: fid,
                check_id: "workspace.orphan_legacy_note_name".to_string(),
                category: "workspace".to_string(),
                tier: 1,
                title_zh: "发现旧命名主笔记可无损规范化".to_string(),
                title_en: "Legacy note filenames can be normalized".to_string(),
                summary_zh: format!(
                    "有 {} 篇文献仅保留了旧文件名，可一键改名为规范短名并保留全部内容。",
                    leg.orphan_renames.len()
                ),
                summary_en: format!(
                    "{} paper(s) only have a legacy filename and can be renamed losslessly.",
                    leg.orphan_renames.len()
                ),
                affected_count: leg.orphan_renames.len(),
                reclaimable_bytes: 0,
                safety_evidence: json!({ "rename_count": leg.orphan_renames.len() }),
                samples: leg.orphan_renames.iter().take(5).map(|(_, _, k)| k.clone()).collect(),
                action_kind: "one_click".to_string(),
                reversible: true,
                barrier_required: false,
                dismissed: false,
                blocker: None,
            });
        }
        if deep {
            if let Some(f) = check_domain_mode_drift(vault, &lit_dir) {
                findings.push(f);
            }
            cached_legacy = Some(leg);
        }
    }

    if want_cat("index") {
        if let Some(f) = check_index_integrity_or_drift(vault, deep) {
            findings.push(f);
        }
        if deep {
            if let Some(f) = check_db_bloat(vault) {
                findings.push(f);
            }
        }
        if let Some(f) = check_embed_coverage(vault) {
            findings.push(f);
        }
    }
    if want_cat("ocr") {
        if let Some(f) = check_ocr_conflicts(vault, deep) {
            findings.push(f);
        }
        if deep {
            if let Some(f) = check_ocr_upgrades(vault) {
                findings.push(f);
            }
        }
    }
    if want_cat("storage") && deep {
        if let Some(f) = check_orphan_papers(vault) {
            findings.push(f);
        }
    }
    if want_cat("agent") && deep {
        if let Some(f) = check_agent_skill_drift(vault) {
            findings.push(f);
        }
    }

    let mut tier0 = 0usize;
    let mut tier1 = 0usize;
    let mut tier2 = 0usize;
    let mut tier3 = 0usize;
    let mut actionable = 0usize;
    for f in &mut findings {
        if dismissals.entries.contains_key(&f.finding_id) {
            f.dismissed = true;
        }
        match f.tier {
            0 => tier0 += 1,
            1 => tier1 += 1,
            2 => tier2 += 1,
            _ => tier3 += 1,
        }
        if f.tier >= 1 && !f.dismissed {
            actionable += 1;
        }
    }
    findings.sort_by(|a, b| b.tier.cmp(&a.tier).then_with(|| a.check_id.cmp(&b.check_id)));

    let scan_seq = SCAN_COUNTER.fetch_add(1, Ordering::Relaxed);
    let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
    let data = json!({
        "scan_id": format!("hscan-{scan_seq}"),
        "mode": effective_mode,
        "scanned_at": now_utc_iso(),
        "elapsed_ms": (elapsed_ms * 10.0).round() / 10.0,
        "counts": {
            "tier0": tier0,
            "tier1": tier1,
            "tier2": tier2,
            "tier3": tier3,
            "total": findings.len(),
            "actionable": actionable
        },
        "findings": findings,
        "blocked_reason": Value::Null,
        "vault_state_seq": read_state_seq(&engine_root),
        "cached": false
    });
    let res_val = pf_ok("health.scan", data);
    if let Some(cur_fp) = fp {
        let tick = HEALTH_CACHE_CLOCK.fetch_add(1, Ordering::Relaxed);
        let mut cache = health_scan_cache().lock().unwrap_or_else(|e| e.into_inner());
        if cache.len() >= MAX_HEALTH_CACHE_ENTRIES && !cache.contains_key(&cache_key) {
            if let Some(oldest) = cache
                .iter()
                .min_by_key(|(_, entry)| entry.last_access)
                .map(|(k, _)| k.clone())
            {
                cache.remove(&oldest);
            }
        }
        cache.insert(
            cache_key,
            CachedHealthScan {
                fingerprint: cur_fp,
                value: res_val.clone(),
                last_access: tick,
            },
        );
    }
    (res_val, cached_nested, cached_legacy)
}

pub fn dismiss_vault_health_finding(vault: &Path, req: &Value) -> Value {
    let finding_id = req
        .get("finding_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if finding_id.is_empty() || finding_id.len() > 120 {
        return pf_err(
            "health.dismiss",
            "VALIDATION_ERROR",
            "finding_id is required",
            json!({}),
            &[],
        );
    }
    let scope = req
        .get("scope")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| *s == "session" || *s == "until_changed")
        .unwrap_or("until_changed");
    let reason = req
        .get("reason")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string();

    if scope == "until_changed" {
        let engine_root = resolve_engine_dir(vault);
        let mut doc = load_dismissals(&engine_root);
        doc.entries.insert(
            finding_id.to_string(),
            DismissalEntry {
                scope: scope.to_string(),
                dismissed_at: now_utc_iso(),
                reason,
            },
        );
        if let Err(e) = save_dismissals(&engine_root, &doc) {
            return pf_err("health.dismiss", "IO_ERROR", &e, json!({}), &[]);
        }
        invalidate_vault_health_cache(Some(vault));
    }
    pf_ok(
        "health.dismiss",
        json!({ "dismissed": true, "finding_id": finding_id, "scope": scope }),
    )
}

fn ensure_safe_child_rel(rel: &str) -> bool {
    let p = Path::new(rel);
    !p.is_absolute()
        && p.components()
            .all(|c| matches!(c, Component::Normal(_)))
}

pub fn apply_vault_health(
    daemon: &NativeControlDaemon,
    vault: &Path,
    req: &Value,
) -> Value {
    if let Some(reason) = daemon.has_exclusive_barrier(vault) {
        return pf_err(
            "health.apply",
            "VAULT_UPGRADE_BARRIER_ACTIVE",
            &format!("Vault upgrade barrier is active ({reason})"),
            json!({ "reason": reason }),
            &["Wait for the active migration to finish and retry."],
        );
    }
    let dry_run = req.get("dry_run").and_then(Value::as_bool).unwrap_or(false);
    let confirm_tier2 = req
        .get("confirm_tier2")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let requested_checks: Option<HashSet<String>> = req
        .get("check_ids")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(ToOwned::to_owned))
                .collect()
        })
        .filter(|s: &HashSet<String>| !s.is_empty());
    let requested_findings: Option<HashSet<String>> = req
        .get("finding_ids")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(ToOwned::to_owned))
                .collect()
        })
        .filter(|s: &HashSet<String>| !s.is_empty());

    let engine_root = resolve_engine_dir(vault);
    let _apply_lock = if !dry_run {
        let lock_path = engine_root.join("health.apply.lock");
        match acquire_advisory_lock(&lock_path, 0) {
            Ok(g) => Some(g),
            Err(_) => {
                return pf_err(
                    "health.apply",
                    "HEALTH_APPLY_BUSY",
                    "Another maintenance operation is already running.",
                    json!({}),
                    &["Wait for the active health repair to finish and retry."],
                );
            }
        }
    } else {
        None
    };
    let lit_dir = resolve_lit_dir(vault);
    let cancel = AtomicBool::new(false);
    let mut applied: Vec<Value> = Vec::new();
    let mut skipped: Vec<Value> = Vec::new();
    let mut failed: Vec<Value> = Vec::new();
    let mut trash_batch_ids: Vec<String> = Vec::new();
    let mut audit_event_ids: Vec<String> = Vec::new();
    let mut did_mutate = false;

    // Scope pre-scan to requested check categories when specified so single-item
    // repairs avoid scanning unrelated subsystems, and reuse the fresh deep
    // workspace inspections directly under `health.apply.lock` (zero double-walk,
    // still 100% TOCTOU-safe).
    let target_cats: Option<HashSet<String>> = requested_checks
        .as_ref()
        .map(categories_for_check_ids)
        .filter(|s| !s.is_empty());
    let (pre_scan, mut cached_nested, mut cached_legacy) =
        scan_vault_health_inner(vault, "deep", target_cats.as_ref(), true);
    let findings: Vec<HealthFinding> = pre_scan
        .get("data")
        .and_then(|d| d.get("findings"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| serde_json::from_value::<HealthFinding>(v.clone()).ok())
                .collect()
        })
        .unwrap_or_default();

    for f in findings {
        if let Some(ref set) = requested_findings {
            if !set.contains(&f.finding_id) {
                continue;
            }
        }
        if let Some(ref set) = requested_checks {
            if !set.contains(&f.check_id) {
                continue;
            }
        }
        if f.tier == 3 {
            skipped.push(json!({ "check_id": f.check_id, "finding_id": f.finding_id, "reason": "tier3_manual_only" }));
            continue;
        }
        if f.tier == 2 && !dry_run && !confirm_tier2 {
            skipped.push(json!({ "check_id": f.check_id, "finding_id": f.finding_id, "reason": "confirm_tier2_required" }));
            continue;
        }
        if dry_run {
            applied.push(json!({ "check_id": f.check_id, "finding_id": f.finding_id, "dry_run": true, "affected_count": f.affected_count }));
            continue;
        }

        let mut batch_id_out: Option<String> = None;
        let result: Result<(usize, String), String> = match f.check_id.as_str() {
            "bases.broken_indentation" => {
                let n = heal_broken_paperforge_bases_in_vault(vault);
                Ok((n, format!("Repaired {n} managed .base file(s)")))
            }
            "workspace.nested_same_name_dir" => {
                // Reuse the fresh inspection collected above under `health.apply.lock`
                // (avoids walking 972+ dirs twice while remaining TOCTOU-safe).
                let nested = match cached_nested.take() {
                    Some(n) => n,
                    None => {
                        let active = collect_active_canonical_notes(&lit_dir);
                        inspect_nested_same_name_dirs(&lit_dir, true, Some(&active))
                    }
                };
                let all_safe = nested.missing_keys.is_empty()
                    && nested.unique_content_keys.is_empty()
                    && nested.skipped_reparse_count == 0;
                let total_bytes = nested.reclaimable_bytes.max(1);
                let single_nested = nested.nested_dirs.len() == 1;
                let targets: Vec<(PathBuf, String, u64)> = if all_safe {
                    nested
                        .nested_dirs
                        .into_iter()
                        .filter(|p| is_canonical_workspace_child(p, vault))
                        .map(|p| {
                            let sz = if single_nested {
                                total_bytes
                            } else {
                                dir_disk_bytes(&p)
                            };
                            (p, String::new(), sz)
                        })
                        .collect()
                } else {
                    nested
                        .safe_child_dirs
                        .into_iter()
                        .filter(|(p, _, _)| is_canonical_workspace_child(p, vault))
                        .collect()
                };
                if targets.is_empty() {
                    if !all_safe {
                        Err(format!(
                            "Refusing archive: {} missing, {} unique-content/linked item(s)",
                            nested.missing_keys.len(),
                            nested.unique_content_keys.len()
                        ))
                    } else {
                        Ok((0, "No safe nested dirs to archive".to_string()))
                    }
                } else {
                    let (moved, fail_cnt, errs, bid) = quarantine_into_batch(
                        &engine_root,
                        targets,
                        "health_archive_nested_dir",
                        "workspace_dedup",
                        "Nested duplicate literature folder",
                        &cancel,
                        |_, _, _, _, _, _, _| {},
                    );
                    batch_id_out = bid;
                    if fail_cnt > 0 && moved == 0 {
                        Err(errs.join("; "))
                    } else if fail_cnt > 0 {
                        Ok((
                            moved as usize,
                            format!(
                                "Archived {moved} nested item(s) to Trash ({fail_cnt} locked/failed: {})",
                                errs.join("; ")
                            ),
                        ))
                    } else {
                        Ok((moved as usize, format!("Archived {moved} nested item(s) to Trash")))
                    }
                }
            }
            "workspace.coexisting_legacy_note" => {
                // Reuse the fresh zero-loss diff inspection collected under `health.apply.lock`.
                let leg = match cached_legacy.take() {
                    Some(l) => l,
                    None => inspect_workspace_legacy_notes(&lit_dir, true),
                };
                let targets: Vec<(PathBuf, String, u64)> = leg
                    .safe_files
                    .into_iter()
                    .filter(|(p, _, _)| is_canonical_workspace_child(p, vault))
                    .collect();
                if targets.is_empty() {
                    if !leg.unique_files.is_empty() {
                        Err(format!(
                            "Protected {} legacy note(s) containing unique content",
                            leg.unique_files.len()
                        ))
                    } else {
                        Ok((0, "No safe legacy duplicate notes to archive".to_string()))
                    }
                } else {
                    let (moved, fail_cnt, errs, bid) = quarantine_into_batch(
                        &engine_root,
                        targets,
                        "health_archive_legacy_notes",
                        "workspace_dedup",
                        "Legacy duplicate paper notes",
                        &cancel,
                        |_, _, _, _, _, _, _| {},
                    );
                    batch_id_out = bid;
                    if fail_cnt > 0 && moved == 0 {
                        Err(errs.join("; "))
                    } else if fail_cnt > 0 {
                        Ok((
                            moved as usize,
                            format!(
                                "Archived {moved} legacy duplicate note(s) to Trash ({fail_cnt} locked/failed: {})",
                                errs.join("; ")
                            ),
                        ))
                    } else {
                        Ok((
                            moved as usize,
                            format!(
                                "Archived {moved} legacy duplicate note(s) to Trash ({} unique protected)",
                                leg.unique_files.len()
                            ),
                        ))
                    }
                }
            }
            "workspace.orphan_legacy_note_name" => {
                let leg = match cached_legacy.take() {
                    Some(l) => l,
                    None => inspect_workspace_legacy_notes(&lit_dir, true),
                };
                let mut renamed = 0usize;
                for (src, dst, _) in leg.orphan_renames {
                    if !dst.exists()
                        && is_canonical_workspace_child(&src, vault)
                        && fs::rename(&src, &dst).is_ok()
                    {
                        renamed += 1;
                    }
                }
                Ok((renamed, format!("Normalized {renamed} legacy note filename(s)")))
            }
            "layout.interrupted_migration" => {
                let journal = engine_root.join(".migration-journal.json");
                if !journal.is_file() {
                    Ok((0, "No leftover migration journal".to_string()))
                } else {
                    let sz = fs::metadata(&journal).map(|m| m.len()).unwrap_or(0);
                    let (moved, fail_cnt, errs, bid) = quarantine_into_batch(
                        &engine_root,
                        vec![(journal, String::new(), sz)],
                        "health_archive_migration_journal",
                        "layout_cleanup",
                        "Leftover migration journal",
                        &cancel,
                        |_, _, _, _, _, _, _| {},
                    );
                    batch_id_out = bid;
                    if fail_cnt > 0 && moved == 0 {
                        Err(errs.join("; "))
                    } else {
                        Ok((moved as usize, "Archived leftover migration journal to Trash".to_string()))
                    }
                }
            }
            "config.schema_or_secrets" => {
                match crate::config_ops::try_handle_config_cli(
                    vault,
                    &["config".into(), "migrate".into(), "--json".into()],
                ) {
                    Some((0, _, _)) => Ok((1, "Migrated settings and moved plaintext secrets".to_string())),
                    Some((_, out, err)) => Err(format!("{err} {out}").trim().to_string()),
                    None => Err("config migrate unavailable".to_string()),
                }
            }
            "index.db_bloat" => {
                let r = crate::storage_ops::db_compact_native(vault, true, false);
                let ok = r.get("ok").and_then(Value::as_bool).unwrap_or(false);
                if ok {
                    Ok((1, "Compacted search database safely".to_string()))
                } else {
                    Err(r.to_string())
                }
            }
            "storage.orphan_papers" => {
                let db_path = engine_root.join("indexes").join("paperforge.db");
                let active_keys: HashSet<String> = read_formal_library_envelope(vault)
                    .map(|(items, _, _)| {
                        items
                            .iter()
                            .filter_map(|it| it.get("zotero_key").and_then(Value::as_str).map(ToOwned::to_owned))
                            .collect()
                    })
                    .unwrap_or_default();
                let mut orphan_keys = Vec::new();
                if let Some(conn) = open_readonly_db(&db_path) {
                    if table_exists(&conn, "papers") {
                        if let Ok(mut stmt) = conn.prepare("SELECT zotero_key FROM papers") {
                            if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) {
                                for k in rows.flatten() {
                                    if !k.is_empty() && !active_keys.contains(&k) {
                                        orphan_keys.push(k);
                                    }
                                }
                            }
                        }
                    }
                }
                if orphan_keys.is_empty() {
                    Ok((0, "No orphan paper records remaining".to_string()))
                } else {
                    let joined = orphan_keys.join(",");
                    let cnt = orphan_keys.len();
                    match crate::ops_misc::try_handle_action_cli(
                        daemon,
                        vault,
                        &[
                            "action".into(),
                            "run".into(),
                            "library.prune".into(),
                            "--scope".into(),
                            "papers".into(),
                            "--keys".into(),
                            joined,
                            "--confirm".into(),
                            "library.prune".into(),
                            "--json".into(),
                        ],
                    ) {
                        Some((0, _, _)) => Ok((cnt, format!("Pruned {cnt} orphan paper record(s) to Trash"))),
                        Some((_, out, err)) => Err(format!("{err} {out}").trim().to_string()),
                        None => Err("library.prune action unavailable".to_string()),
                    }
                }
            }
            "index.db_integrity_or_drift" => {
                let db_path = engine_root.join("indexes").join("paperforge.db");
                if !db_path.is_file() {
                    let (rc, val) = build_memory_db(vault, None);
                    if rc == 0 {
                        Ok((1, "Rebuilt search database".to_string()))
                    } else {
                        Err(val.to_string())
                    }
                } else {
                    let r = handle_reconcile_native(vault, Some("all"), true);
                    let ok = r.get("ok").and_then(Value::as_bool).unwrap_or(false);
                    if ok {
                        let healed = r
                            .get("data")
                            .and_then(|d| d.get("healed"))
                            .and_then(Value::as_u64)
                            .unwrap_or(0) as usize;
                        Ok((healed.max(1), "Reconciled search database".to_string()))
                    } else {
                        Err(r.to_string())
                    }
                }
            }
            "agent.skill_or_mcp_drift" => {
                let val = handle_skill_sync_all();
                let ok = val.get("ok").and_then(Value::as_bool).unwrap_or(false);
                if ok {
                    Ok((1, "Synced AI assistant skill files".to_string()))
                } else {
                    Err(val.to_string())
                }
            }
            "embed.incomplete_or_hash_stub" => {
                daemon.maybe_trigger_auto_embed(vault);
                Ok((1, "Triggered background semantic index rebuild".to_string()))
            }
            other => {
                skipped.push(json!({ "check_id": other, "finding_id": f.finding_id, "reason": "delegate_via_specialized_flow" }));
                continue;
            }
        };

        let ev_id = format!("hev-{}-{}", now_utc_iso().replace([':', '-'], ""), sha256_hex_short(&f.finding_id));
        match result {
            Ok((count, summary)) => {
                if count > 0 {
                    did_mutate = true;
                }
                if let Some(ref bid) = batch_id_out {
                    trash_batch_ids.push(bid.clone());
                }
                let ev = HealthAuditEvent {
                    event_id: ev_id.clone(),
                    timestamp: now_utc_iso(),
                    action: "apply".to_string(),
                    check_id: f.check_id.clone(),
                    finding_id: f.finding_id.clone(),
                    tier: f.tier,
                    affected_count: count,
                    status: "ok".to_string(),
                    summary: summary.clone(),
                    trash_batch_id: batch_id_out.clone(),
                    rollback_kind: if batch_id_out.is_some() {
                        Some("trash_restore".to_string())
                    } else {
                        None
                    },
                };
                append_audit_event(&engine_root, &ev);
                audit_event_ids.push(ev_id);
                applied.push(json!({
                    "check_id": f.check_id,
                    "finding_id": f.finding_id,
                    "affected_count": count,
                    "summary": summary,
                    "trash_batch_id": batch_id_out
                }));
            }
            Err(err) => {
                let ev = HealthAuditEvent {
                    event_id: ev_id.clone(),
                    timestamp: now_utc_iso(),
                    action: "apply".to_string(),
                    check_id: f.check_id.clone(),
                    finding_id: f.finding_id.clone(),
                    tier: f.tier,
                    affected_count: 0,
                    status: "error".to_string(),
                    summary: err.clone(),
                    trash_batch_id: None,
                    rollback_kind: None,
                };
                append_audit_event(&engine_root, &ev);
                audit_event_ids.push(ev_id);
                failed.push(json!({
                    "check_id": f.check_id,
                    "finding_id": f.finding_id,
                    "error": err
                }));
            }
        }
    }

    if did_mutate {
        let _ = bump_vault_state_seq(vault, "health.apply", &[]);
        invalidate_vault_health_cache(Some(vault));
        daemon.invalidate_vault(Some(vault));
        if !trash_batch_ids.is_empty() {
            daemon.vault_world().refresh_trash_and_emit(daemon, vault);
        }
    }
    let rescan = scan_vault_health(vault, "fast", target_cats.as_ref());
    let _ = ensure_safe_child_rel("config");
    pf_ok(
        "health.apply",
        json!({
            "dry_run": dry_run,
            "applied": applied,
            "skipped": skipped,
            "failed": failed,
            "trash_batch_ids": trash_batch_ids,
            "audit_event_ids": audit_event_ids,
            "rescan_summary": rescan.get("data").and_then(|d| d.get("counts")).cloned().unwrap_or(json!({}))
        }),
    )
}

/// Safe Tier 0/1 workspace self-heal helper invoked by `repair --fix`.
pub fn heal_safe_workspace_issues(vault: &Path) -> (usize, usize) {
    let bases_healed = heal_broken_paperforge_bases_in_vault(vault);
    let lit_dir = resolve_lit_dir(vault);
    let leg = inspect_workspace_legacy_notes(&lit_dir, true);
    let mut renamed = 0usize;
    for (src, dst, _) in leg.orphan_renames {
        if !dst.exists()
            && is_canonical_workspace_child(&src, vault)
            && fs::rename(&src, &dst).is_ok()
        {
            renamed += 1;
        }
    }
    if bases_healed > 0 || renamed > 0 {
        invalidate_vault_health_cache(Some(vault));
    }
    (bases_healed, renamed)
}

/// CLI handler for `health scan|apply|history [--json]`.
pub fn try_handle_health_engine_cli(
    daemon: &NativeControlDaemon,
    vault: &Path,
    argv: &[String],
) -> Option<(i32, String, String)> {
    if argv.first().map(String::as_str) != Some("health") {
        return None;
    }
    let sub = argv.get(1).map(String::as_str).unwrap_or("scan");
    match sub {
        "scan" => {
            let mode = if argv.iter().any(|a| a == "--deep") {
                "deep"
            } else {
                "fast"
            };
            let res = scan_vault_health(vault, mode, None);
            Some((0, format!("{res}\n"), String::new()))
        }
        "apply" => {
            let dry_run = argv.iter().any(|a| a == "--dry-run");
            let confirm_tier2 = argv.iter().any(|a| a == "--confirm-tier2");
            let mut check_ids = Vec::new();
            let mut i = 2;
            while i < argv.len() {
                if argv[i] == "--check" && i + 1 < argv.len() {
                    check_ids.push(argv[i + 1].clone());
                    i += 2;
                } else {
                    i += 1;
                }
            }
            let mut req = json!({ "dry_run": dry_run, "confirm_tier2": confirm_tier2 });
            if !check_ids.is_empty() {
                req["check_ids"] = json!(check_ids);
            }
            let res = apply_vault_health(daemon, vault, &req);
            let ok = res.get("ok").and_then(Value::as_bool).unwrap_or(false);
            Some((if ok { 0 } else { 1 }, format!("{res}\n"), String::new()))
        }
        "history" => {
            let mut limit = 50usize;
            if let Some(pos) = argv.iter().position(|a| a == "--limit") {
                if let Some(v) = argv.get(pos + 1).and_then(|s| s.parse::<usize>().ok()) {
                    limit = v;
                }
            }
            let events = read_health_history(vault, limit);
            let res = pf_ok("health.history", json!({ "events": events }));
            Some((0, format!("{res}\n"), String::new()))
        }
        other => {
            let err = pf_err(
                "health",
                "VALIDATION_ERROR",
                &format!("Unknown health subcommand: {other}"),
                json!({ "supported": ["scan", "apply", "history"] }),
                &[],
            );
            Some((2, format!("{err}\n"), String::new()))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::trash_engine::{restore_entries, TrashIndex};

    fn mk_vault(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("pf-vhealth-{label}-{}-{nanos}", std::process::id()));
        fs::create_dir_all(root.join(".paperforge").join("indexes")).unwrap();
        fs::create_dir_all(root.join("Resources").join("Literature")).unwrap();
        fs::write(
            root.join("paperforge.json"),
            serde_json::to_string_pretty(&json!({
                "schema_version": 2,
                "vault_config": {
                    "system_dir": ".paperforge",
                    "resources_dir": "Resources",
                    "literature_dir": "Resources/Literature"
                },
                "domain_mode": "per_collection"
            }))
            .unwrap(),
        )
        .unwrap();
        root
    }

    #[test]
    fn zero_loss_diff_gate_distinguishes_template_from_human_prose() {
        let canon = "\u{feff}---\r\nzotero_key: ABC12345\r\nimpact_factor: 5.6\r\n---\r\n# Title\r\n- Zotero Key: `ABC12345`\r\n- Collection: `骨科`\r\n\r\nKey finding paragraph.\r\n";
        let leg_safe = "---\nzotero_key: ABC12345\nimpact_factor: \"4.9\"\n---\n# Title\n- Zotero Key: `ABC12345`\n- Collection: 骨科, 骨科/综述\n\nKey finding paragraph.\n";
        let d1 = check_legacy_note_unique_content(leg_safe, canon);
        assert!(!d1.has_unique_content, "template-only diff must pass: {:?}", d1.unique_lines);

        let leg_human = format!("{leg_safe}\n我的独有实验心得：需要注意动物模型样本量。\n");
        let d2 = check_legacy_note_unique_content(&leg_human, canon);
        assert!(d2.has_unique_content, "single human line MUST escalate to Tier 3");
        assert!(d2.unique_lines[0].contains("独有实验心得"));
    }

    #[test]
    fn nested_same_name_dir_archive_and_restore_roundtrip() {
        let vault = mk_vault("nested-rt");
        let lit = vault.join("Resources").join("Literature");
        let active_ws = lit.join("骨科").join("AAA11111 - Active");
        let nested_ws = lit.join("Literature").join("AAA11111 - Old");
        fs::create_dir_all(&active_ws).unwrap();
        fs::create_dir_all(&nested_ws).unwrap();
        let note = "---\nzotero_key: AAA11111\n---\n- Collection: 骨科\n\nShared body.\n";
        fs::write(active_ws.join("AAA11111.md"), note).unwrap();
        fs::write(nested_ws.join("AAA11111.md"), note).unwrap();

        let daemon = NativeControlDaemon::new(None, None);
        let scan_fast = scan_vault_health(&vault, "fast", None);
        assert!(scan_fast["data"]["findings"]
            .as_array()
            .unwrap()
            .iter()
            .any(|f| f["check_id"] == "workspace.nested_same_name_dir" && f["tier"] == 2));

        // Without confirm_tier2 -> skipped
        let skip_res = apply_vault_health(
            &daemon,
            &vault,
            &json!({ "check_ids": ["workspace.nested_same_name_dir"], "confirm_tier2": false }),
        );
        assert_eq!(skip_res["data"]["applied"].as_array().unwrap().len(), 0);
        assert!(lit.join("Literature").is_dir());

        // With confirm_tier2 -> archived into TrashBatch and re-scan is clean
        let app_res = apply_vault_health(
            &daemon,
            &vault,
            &json!({ "check_ids": ["workspace.nested_same_name_dir"], "confirm_tier2": true }),
        );
        assert_eq!(app_res["ok"], true);
        assert!(!lit.join("Literature").exists());
        assert_eq!(app_res["data"]["trash_batch_ids"].as_array().unwrap().len(), 1);
        assert!(active_ws.join("AAA11111.md").is_file());

        // Restore from TrashBatch -> original nested folder is back
        let eng = resolve_engine_dir(&vault);
        let tidx = TrashIndex::scan(&eng);
        let all_items: Vec<_> = tidx.groups.into_iter().flat_map(|g| g.items).collect();
        assert!(!all_items.is_empty());
        let cancel = AtomicBool::new(false);
        let (moved, failed, errs) = restore_entries(&eng, all_items, &cancel, |_, _, _, _, _, _, _| {});
        assert_eq!(failed, 0, "restore errs={errs:?}");
        assert!(moved >= 1);
        assert!(lit.join("Literature").join("AAA11111 - Old").join("AAA11111.md").is_file());

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn coexisting_legacy_notes_protects_unique_prose_and_archives_safe() {
        let vault = mk_vault("coexist-mixed");
        let lit = vault.join("Resources").join("Literature").join("骨科");
        let ws_safe = lit.join("SAF11111 - Safe");
        let ws_uniq = lit.join("UNQ22222 - Uniq");
        fs::create_dir_all(&ws_safe).unwrap();
        fs::create_dir_all(&ws_uniq).unwrap();

        fs::write(ws_safe.join("SAF11111.md"), "- Collection: 骨科\n\nSame text.\n").unwrap();
        fs::write(ws_safe.join("SAF11111 - Safe.md"), "- Collection: 骨科, 骨科/A\n\nSame text.\n").unwrap();

        fs::write(ws_uniq.join("UNQ22222.md"), "- Collection: 骨科\n\nNew text.\n").unwrap();
        fs::write(
            ws_uniq.join("UNQ22222 - Uniq.md"),
            "- Collection: 骨科\n\nOld unique handwritten insight.\n",
        )
        .unwrap();

        let daemon = NativeControlDaemon::new(None, None);
        let deep = scan_vault_health(&vault, "deep", None);
        let findings = deep["data"]["findings"].as_array().unwrap();
        assert!(findings.iter().any(|f| f["check_id"] == "workspace.coexisting_legacy_note" && f["tier"] == 2 && f["affected_count"] == 1));
        assert!(findings.iter().any(|f| f["check_id"] == "workspace.coexisting_legacy_note" && f["tier"] == 3 && f["affected_count"] == 1));

        let app = apply_vault_health(
            &daemon,
            &vault,
            &json!({ "check_ids": ["workspace.coexisting_legacy_note"], "confirm_tier2": true }),
        );
        assert_eq!(app["ok"], true);
        assert!(!ws_safe.join("SAF11111 - Safe.md").exists(), "safe duplicate must be archived");
        assert!(ws_safe.join("SAF11111.md").is_file(), "canonical note must remain");
        assert!(ws_uniq.join("UNQ22222 - Uniq.md").is_file(), "unique prose MUST stay untouched");

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn dismiss_until_changed_hides_unchanged_and_resurfaces_on_new_issue() {
        let vault = mk_vault("dismiss-fp");
        let lit = vault.join("Resources").join("Literature").join("Literature");
        fs::create_dir_all(lit.join("AAA11111 - One")).unwrap();

        let s1 = scan_vault_health(&vault, "fast", None);
        let f1 = s1["data"]["findings"]
            .as_array()
            .unwrap()
            .iter()
            .find(|f| f["check_id"] == "workspace.nested_same_name_dir")
            .unwrap();
        let fid1 = f1["finding_id"].as_str().unwrap().to_string();

        let _ = dismiss_vault_health_finding(
            &vault,
            &json!({ "finding_id": fid1, "scope": "until_changed" }),
        );
        let s2 = scan_vault_health(&vault, "fast", None);
        let f2 = s2["data"]["findings"]
            .as_array()
            .unwrap()
            .iter()
            .find(|f| f["check_id"] == "workspace.nested_same_name_dir")
            .unwrap();
        assert_eq!(f2["dismissed"], true);

        // Adding a new entry changes the fingerprint -> auto resurfaces!
        fs::create_dir_all(lit.join("BBB22222 - Two")).unwrap();
        let s3 = scan_vault_health(&vault, "fast", None);
        let f3 = s3["data"]["findings"]
            .as_array()
            .unwrap()
            .iter()
            .find(|f| f["check_id"] == "workspace.nested_same_name_dir")
            .unwrap();
        assert_eq!(f3["dismissed"], false);
        assert_ne!(f3["finding_id"].as_str().unwrap(), fid1);

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn h1_title_case_allowed_but_edited_h1_and_h2_and_empty_canonical_escalate() {
        let canon = "---\nzotero_key: ABC12345\n---\n# Emerging Trends of Nanofibrous Piezoelectric Applications\n\nBody text.\n";
        let leg_case = "---\nzotero_key: ABC12345\n---\n# Emerging trends of nanofibrous piezoelectric applications.\n\nBody text.\n";
        assert!(
            !check_legacy_note_unique_content(leg_case, canon).has_unique_content,
            "Zotero H1 title-case/sentence-case diff must be treated as equivalent"
        );

        let leg_edited_h1 = "---\nzotero_key: ABC12345\n---\n# My Custom Annotated Title\n\nBody text.\n";
        assert!(
            check_legacy_note_unique_content(leg_edited_h1, canon).has_unique_content,
            "edited H1 words MUST escalate to Tier 3"
        );

        let canon_h2 = "---\n---\n## Methods Section\n\nBody text.\n";
        let leg_h2 = "---\n---\n## methods section\n\nBody text.\n";
        assert!(
            check_legacy_note_unique_content(leg_h2, canon_h2).has_unique_content,
            "H2 case change MUST NOT be ignored"
        );

        let empty_canon = "---\nzotero_key: ABC12345\n---\n";
        assert!(
            check_legacy_note_unique_content(leg_case, empty_canon).has_unique_content,
            "blank canonical note MUST fail closed"
        );
    }

    #[test]
    fn invalid_utf8_and_partial_safe_nested_dir_protect_unsafe_items() {
        let vault = mk_vault("partial-safe-utf8");
        let lit = vault.join("Resources").join("Literature");
        let safe_act = lit.join("骨科").join("SAF11111 - Safe");
        let bad_act = lit.join("骨科").join("BAD22222 - Bad");
        let safe_nest = lit.join("Literature").join("SAF11111 - Safe");
        let bad_nest = lit.join("Literature").join("BAD22222 - Bad");
        let miss_nest = lit.join("Literature").join("MIS33333 - Missing");
        for d in [&safe_act, &bad_act, &safe_nest, &bad_nest, &miss_nest] {
            fs::create_dir_all(d).unwrap();
        }
        fs::write(safe_act.join("SAF11111.md"), "# Title\n\nSame body.\n").unwrap();
        fs::write(safe_nest.join("SAF11111.md"), "# title\n\nSame body.\n").unwrap();
        fs::write(bad_act.join("BAD22222.md"), "# Title\n\nBody.\n").unwrap();
        fs::write(bad_nest.join("BAD22222.md"), [0xffu8, 0xfe, 0x80, 0x61]).unwrap();
        fs::write(miss_nest.join("MIS33333.md"), "# Missing\n\nOnly here.\n").unwrap();

        let daemon = NativeControlDaemon::new(None, None);
        let deep = scan_vault_health(&vault, "deep", None);
        let fs_arr = deep["data"]["findings"].as_array().unwrap();
        assert!(fs_arr.iter().any(|f| f["check_id"] == "workspace.nested_same_name_dir" && f["tier"] == 2 && f["affected_count"] == 1));
        assert!(fs_arr.iter().any(|f| f["check_id"] == "workspace.nested_same_name_dir" && f["tier"] == 3));

        let app = apply_vault_health(
            &daemon,
            &vault,
            &json!({ "check_ids": ["workspace.nested_same_name_dir"], "confirm_tier2": true }),
        );
        assert_eq!(app["ok"], true);
        assert!(!safe_nest.exists(), "safe nested child must be archived");
        assert!(bad_nest.exists(), "invalid UTF-8 nested child MUST stay protected");
        assert!(miss_nest.exists(), "missing-canonical nested child MUST stay protected");

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn toctou_live_edit_blocks_archive_and_journal_executor_archives() {
        let vault = mk_vault("toctou-journal");
        let lit = vault.join("Resources").join("Literature").join("骨科").join("TOC11111 - Test");
        fs::create_dir_all(&lit).unwrap();
        fs::write(lit.join("TOC11111.md"), "# Title\n\nBase.\n").unwrap();
        fs::write(lit.join("TOC11111 - Test.md"), "# Title\n\nBase.\n").unwrap();
        let journal = resolve_engine_dir(&vault).join(".migration-journal.json");
        fs::write(&journal, r#"{"step":"done"}"#).unwrap();

        let deep = scan_vault_health(&vault, "deep", None);
        let fid_leg = deep["data"]["findings"]
            .as_array()
            .unwrap()
            .iter()
            .find(|f| f["check_id"] == "workspace.coexisting_legacy_note" && f["tier"] == 2)
            .unwrap()["finding_id"]
            .as_str()
            .unwrap()
            .to_string();

        // Simulate user editing the legacy note right after scan (TOCTOU attack!)
        fs::write(
            lit.join("TOC11111 - Test.md"),
            "# Title\n\nBase.\n\nJust typed a critical note!\n",
        )
        .unwrap();

        let daemon = NativeControlDaemon::new(None, None);
        let app_toctou = apply_vault_health(
            &daemon,
            &vault,
            &json!({ "finding_ids": [fid_leg], "confirm_tier2": true }),
        );
        assert_eq!(app_toctou["ok"], true);
        assert!(
            lit.join("TOC11111 - Test.md").is_file(),
            "TOCTOU-edited legacy note MUST NOT be archived"
        );
        let app_journal = apply_vault_health(
            &daemon,
            &vault,
            &json!({ "check_ids": ["layout.interrupted_migration"], "confirm_tier2": true }),
        );
        assert_eq!(app_journal["ok"], true);
        assert!(
            !journal.exists(),
            "leftover migration journal should be archived to Trash"
        );

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn unrecognized_files_and_folders_in_nested_dir_stay_protected_while_clean_archive() {
        let vault = mk_vault("unrecognized-nested");
        let lit = vault.join("Resources").join("Literature");
        let clean_act = lit.join("骨科").join("CLN11111 - Clean");
        let extra_act = lit.join("骨科").join("EXT22222 - Extra");
        let nest = lit.join("Literature");
        let clean_nest = nest.join("CLN11111 - Clean");
        let extra_nest = nest.join("EXT22222 - Extra");
        let custom_dir = nest.join("我的综述草稿");
        for d in [&clean_act, &extra_act, &clean_nest, &extra_nest, &custom_dir] {
            fs::create_dir_all(d).unwrap();
        }
        // Clean sibling includes known atomic-write temp file `.paper-meta.json.*.tmp`.
        fs::write(clean_act.join("CLN11111.md"), "# Clean\n\nBody.\n").unwrap();
        fs::write(clean_nest.join("CLN11111.md"), "# Clean\n\nBody.\n").unwrap();
        fs::write(clean_nest.join(".paper-meta.json.abcd1234.tmp"), "{}").unwrap();
        fs::write(clean_nest.join("paper-meta.json"), "{}").unwrap();

        // Extra user files inside nested paper dir must block archival of EXT22222.
        fs::write(extra_act.join("EXT22222.md"), "# Extra\n\nBody.\n").unwrap();
        fs::write(extra_nest.join("EXT22222.md"), "# Extra\n\nBody.\n").unwrap();
        fs::write(extra_nest.join("总结.md"), "My handwritten summary\n").unwrap();
        fs::write(extra_nest.join("custom.pdf"), b"%PDF-1.4").unwrap();

        // Top-level custom folder & standalone note inside Literature/Literature/.
        fs::write(custom_dir.join("draft.md"), "Draft chapter\n").unwrap();
        fs::write(nest.join("notes.md"), "Top-level scratch notes\n").unwrap();

        let daemon = NativeControlDaemon::new(None, None);
        let deep = scan_vault_health(&vault, "deep", None);
        let fs_arr = deep["data"]["findings"].as_array().unwrap();
        let t2 = fs_arr
            .iter()
            .find(|f| f["check_id"] == "workspace.nested_same_name_dir" && f["tier"] == 2)
            .expect("clean sibling should be offered for Tier 2 archive");
        assert_eq!(t2["affected_count"], 1);
        assert!(
            fs_arr
                .iter()
                .any(|f| f["check_id"] == "workspace.nested_same_name_dir" && f["tier"] == 3),
            "unrecognized files/folders must trigger Tier 3 protection"
        );

        let app = apply_vault_health(
            &daemon,
            &vault,
            &json!({ "check_ids": ["workspace.nested_same_name_dir"], "confirm_tier2": true }),
        );
        assert_eq!(app["ok"], true);
        assert!(!clean_nest.exists(), "clean sibling should be archived to Trash");
        assert!(extra_nest.exists(), "nested dir with extra user files MUST stay protected");
        assert!(extra_nest.join("总结.md").is_file());
        assert!(extra_nest.join("custom.pdf").is_file());
        assert!(custom_dir.join("draft.md").is_file(), "custom non-key folder MUST stay untouched");
        assert!(nest.join("notes.md").is_file(), "standalone nested file MUST stay untouched");

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn legacy_engine_dir_uses_open_resolver_and_apply_lock_blocks_concurrent_run() {
        let vault = mk_vault("resolver-and-lock");
        fs::create_dir_all(vault.join("System").join("PaperForge")).unwrap();

        let scan = scan_vault_health(&vault, "fast", None);
        let leg = scan["data"]["findings"]
            .as_array()
            .unwrap()
            .iter()
            .find(|f| f["check_id"] == "layout.legacy_engine_dir")
            .expect("legacy engine dir finding");
        assert_eq!(leg["action_kind"], "open_resolver");

        let lock_path = resolve_engine_dir(&vault).join("health.apply.lock");
        let _held = acquire_advisory_lock(&lock_path, 0).expect("acquire lock in test");
        let daemon = NativeControlDaemon::new(None, None);
        let busy = apply_vault_health(&daemon, &vault, &json!({ "dry_run": false }));
        assert_eq!(busy["ok"], false);
        assert_eq!(busy["error"]["code"], "HEALTH_APPLY_BUSY");

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn health_scan_cache_warm_hit_and_invalidation() {
        let vault = mk_vault("scan-cache");
        let lit = vault.join("Resources").join("Literature");
        let domain_ws = lit.join("Cardio").join("AAA11111 - Active");
        let nested_dir = lit.join("Literature");
        fs::create_dir_all(&domain_ws).unwrap();
        fs::create_dir_all(nested_dir.join("AAA11111 - Active")).unwrap();
        let note_body = "---\nzotero_key: AAA11111\n---\n\nShared body.\n";
        fs::write(domain_ws.join("AAA11111.md"), note_body).unwrap();
        fs::write(
            nested_dir.join("AAA11111 - Active").join("AAA11111.md"),
            note_body,
        )
        .unwrap();

        // 1. Cold + warm fast scan return identical findings, warm hit reports cached=true.
        // Warm once after fixture creation so any delayed OS flush of setup writes settles
        // before asserting the steady-state watcher-backed warm hit.
        let _ = scan_vault_health(&vault, "fast", None);
        std::thread::sleep(std::time::Duration::from_millis(50));
        let fast_cold = scan_vault_health(&vault, "fast", None);
        let fast_warm = scan_vault_health(&vault, "fast", None);
        assert_eq!(fast_warm["data"]["cached"], true);
        assert_eq!(fast_cold["data"]["findings"], fast_warm["data"]["findings"]);

        // 2. Cold + warm deep scan return identical findings, warm hit reports cached=true.
        let deep_cold = scan_vault_health(&vault, "deep", None);
        assert_eq!(deep_cold["data"]["cached"], false);
        let deep_warm = scan_vault_health(&vault, "deep", None);
        assert_eq!(deep_warm["data"]["cached"], true);
        assert_eq!(deep_cold["data"]["findings"], deep_warm["data"]["findings"]);

        // 3. Editing a nested note inside lit_dir invalidates deep cache via OS watcher.
        fs::write(
            nested_dir.join("AAA11111 - Active").join("AAA11111.md"),
            "---\nzotero_key: AAA11111\n---\n\nShared body.\nUnique edited line!\n",
        )
        .unwrap();
        let mut deep_after_edit = scan_vault_health(&vault, "deep", None);
        for _ in 0..20 {
            if deep_after_edit["data"]["cached"] == false {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(15));
            deep_after_edit = scan_vault_health(&vault, "deep", None);
        }
        assert_eq!(deep_after_edit["data"]["cached"], false);
        assert!(deep_after_edit["data"]["findings"]
            .as_array()
            .unwrap()
            .iter()
            .any(|f| f["check_id"] == "workspace.nested_same_name_dir" && f["tier"] == 3));

        // 4. Creating and deleting a file in lit_dir invalidates fast cache via OS watcher.
        let extra = nested_dir.join("BBB22222 - Extra");
        fs::create_dir_all(&extra).unwrap();
        let mut fast_after_create = scan_vault_health(&vault, "fast", None);
        for _ in 0..20 {
            if fast_after_create["data"]["cached"] == false {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(15));
            fast_after_create = scan_vault_health(&vault, "fast", None);
        }
        assert_eq!(fast_after_create["data"]["cached"], false);
        fs::remove_dir_all(&extra).unwrap();
        let mut fast_after_delete = scan_vault_health(&vault, "fast", None);
        for _ in 0..20 {
            if fast_after_delete["data"]["cached"] == false {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(15));
            fast_after_delete = scan_vault_health(&vault, "fast", None);
        }
        assert_eq!(fast_after_delete["data"]["cached"], false);

        // 5. Creating/editing a broken .base file in Bases/ immediately invalidates cache.
        let bases = vault.join("Bases");
        fs::create_dir_all(&bases).unwrap();
        let bad_base = bases.join("Test Hub.base");
        fs::write(
            &bad_base,
            "# paperforge-managed: true\nviews:\n- type: paperforge-table\nname: \"X\"\n",
        )
        .unwrap();
        let fast_after_base = scan_vault_health(&vault, "fast", None);
        assert_eq!(fast_after_base["data"]["cached"], false);
        assert!(fast_after_base["data"]["findings"]
            .as_array()
            .unwrap()
            .iter()
            .any(|f| f["check_id"] == "bases.broken_indentation"));
        let _ = fs::remove_file(&bad_base);
        let fast_after_base_del = scan_vault_health(&vault, "fast", None);
        assert_eq!(fast_after_base_del["data"]["cached"], false);

        // 6. Dismissing a finding immediately invalidates cache on the very next scan.
        let fid = fast_after_base_del["data"]["findings"]
            .as_array()
            .unwrap()
            .iter()
            .find(|f| f["check_id"] == "workspace.nested_same_name_dir")
            .unwrap()["finding_id"]
            .as_str()
            .unwrap()
            .to_string();
        let _ = dismiss_vault_health_finding(
            &vault,
            &json!({ "finding_id": fid, "scope": "until_changed" }),
        );
        let fast_after_dismiss = scan_vault_health(&vault, "fast", None);
        assert_eq!(fast_after_dismiss["data"]["cached"], false);
        let dismissed_flag = fast_after_dismiss["data"]["findings"]
            .as_array()
            .unwrap()
            .iter()
            .find(|f| f["check_id"] == "workspace.nested_same_name_dir")
            .unwrap()["dismissed"]
            .clone();
        assert_eq!(dismissed_flag, true);

        let _ = fs::remove_dir_all(&vault);
    }
}
