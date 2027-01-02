//! Native Rust read-only hot paths: Paper Board (Tier 1/2/3), Pull-by-ID,
//! indexed block reading (`[p.N·anchor_id]`), BM25 fulltext retrieval, and
//! Living Paper Memory Card reads.

use crate::config_ops::{
    load_canonical_config, pf_err, pf_ok, resolve_vault_paths, strip_verbatim_prefix,
};
use crate::query_ops::{replay_active_annotations, table_columns, table_exists};
use rusqlite::{params_from_iter, types::Value as SqlValue, Connection};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock, RwLock};

/// Returns true only when `ocr_status` claims OCR has already completed.
/// Used to distinguish missing OCR artifacts on a claimed-done paper (`needs_repair`)
/// from a freshly synced un-OCR'd paper (`ocr_status == "pending"` -> `pdf_only`).
pub(crate) fn is_ocr_claimed_complete(ocr_status: &str) -> bool {
    matches!(
        ocr_status.trim().to_ascii_lowercase().as_str(),
        "done" | "done_degraded" | "completed" | "indexed"
    )
}

/// Unified product-layer index status derived deterministically from DB/OCR state.
pub fn derive_index_status(
    has_pdf: bool,
    ocr_status: &str,
    body_units_count: i64,
    valid_vector_count: i64,
    has_blocks_structured: bool,
) -> &'static str {
    let st = ocr_status.trim().to_ascii_lowercase();
    if matches!(
        st.as_str(),
        "processing" | "queued" | "running" | "in_progress"
    ) {
        return "indexing";
    }
    if matches!(st.as_str(), "failed" | "error" | "done_incomplete") {
        return "needs_repair";
    }
    if body_units_count > 0 || has_blocks_structured {
        if valid_vector_count > 0 {
            return "indexed";
        }
        return "indexed_text_only";
    }
    if has_pdf {
        return "pdf_only";
    }
    "no_pdf"
}

fn facet_label_zh(slug: &str) -> &str {
    match slug {
        "overview" => "文章概览",
        "idea_logic" => "研究思路与逻辑链",
        "methods_params" => "实验技术与关键参数",
        "research_craft" => "研究技巧与巧思",
        "critique_limits" => "硬伤、边界与存疑",
        "my_connection" => "课题迁移与灵感",
        other => other,
    }
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    let mut out = String::new();
    for (idx, ch) in s.chars().enumerate() {
        if idx >= max_chars {
            break;
        }
        out.push(ch);
    }
    out
}

pub(crate) struct ResolvedPaper {
    pub ocr_dir: PathBuf,
    pub db_path: PathBuf,
    pub ws_dir: Option<PathBuf>,
    pub pdf_path: Option<PathBuf>,
    pub zotero_key: String,
    pub citation_key: String,
    pub title: String,
    pub year: String,
    pub journal: String,
    pub first_author: String,
    pub domain: String,
    pub ocr_status: String,
    pub deep_reading_status: String,
    pub has_pdf: bool,
    pub main_note_path: String,
    pub body_units_count: i64,
    pub object_units_count: i64,
    pub vector_metadata_count: i64,
    pub valid_body_units: i64,
    pub valid_object_units: i64,
    pub valid_vector_count: i64,
    pub body_semantic_ready: bool,
    pub object_semantic_ready: bool,
    pub semantic_ready: bool,
    pub lineage_stale: bool,
    pub lineage_state: &'static str,
    pub manifest_ocr_hash: String,
    pub vector_identity: String,
    pub index_generation: String,
}

#[derive(Debug, Clone)]
pub(crate) struct OcrAssetValidity {
    pub state: &'static str,
    pub usable: bool,
    pub page_count: i64,
    pub derived_stale: bool,
    pub published_ocr_hash: String,
    pub result_hash_pending: bool,
    pub pdf_verification_mode: &'static str,
}

pub(crate) fn join_vault_relpath(vault_root: &Path, raw: &str) -> PathBuf {
    let normalized = raw.replace('\\', "/");
    let mut out = vault_root.to_path_buf();
    for seg in normalized.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        out.push(seg);
    }
    out
}

pub(crate) fn resolve_pdf_path_with_meta(
    vault_root: &Path,
    raw_pdf_path: &str,
    ws_dir: Option<&Path>,
    zotero_key: &str,
) -> Option<(PathBuf, fs::Metadata)> {
    let raw = raw_pdf_path.trim();
    if !raw.is_empty() {
        let cleaned = raw
            .trim_start_matches("[[")
            .trim_end_matches("]]")
            .split('|')
            .next()
            .unwrap_or(raw)
            .trim();
        let p = Path::new(cleaned);
        let cand = if p.is_absolute() {
            p.to_path_buf()
        } else {
            join_vault_relpath(vault_root, cleaned)
        };
        if let Ok(meta) = fs::metadata(&cand) {
            if meta.is_file() {
                return Some((cand, meta));
            }
        }
    }
    if let Some(ws) = ws_dir {
        let cand = ws.join(format!("{zotero_key}.pdf"));
        if let Ok(meta) = fs::metadata(&cand) {
            if meta.is_file() {
                return Some((cand, meta));
            }
        }
    }
    None
}

pub(crate) fn resolve_pdf_path_for_paper(
    vault_root: &Path,
    raw_pdf_path: &str,
    ws_dir: Option<&Path>,
    zotero_key: &str,
) -> Option<PathBuf> {
    resolve_pdf_path_with_meta(vault_root, raw_pdf_path, ws_dir, zotero_key).map(|(p, _)| p)
}

static PDF_SHA256_CACHE: OnceLock<Mutex<HashMap<String, (i64, i64, i64, String)>>> =
    OnceLock::new();
static BLOCKS_VALID_CACHE: OnceLock<Mutex<HashMap<PathBuf, (u128, u64, bool)>>> = OnceLock::new();

const RACY_WINDOW_NS: i64 = 2_000_000_000;

pub(crate) fn resolve_user_cache_dir() -> PathBuf {
    if let Ok(ov) = std::env::var("PAPERFORGE_CACHE_DIR") {
        let trimmed = ov.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    #[cfg(windows)]
    {
        if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
            let trimmed = local_app.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed).join("PaperForge").join("cache");
            }
        }
        if let Ok(home) = std::env::var("USERPROFILE") {
            return PathBuf::from(home)
                .join("AppData")
                .join("Local")
                .join("PaperForge")
                .join("cache");
        }
        return PathBuf::from(".").join("PaperForge").join("cache");
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home)
                .join("Library")
                .join("Caches")
                .join("PaperForge");
        }
        return PathBuf::from(".").join(".cache").join("paperforge");
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        if let Ok(xdg) = std::env::var("XDG_CACHE_HOME") {
            let trimmed = xdg.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed).join("paperforge");
            }
        }
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home).join(".cache").join("paperforge");
        }
        PathBuf::from(".").join(".cache").join("paperforge")
    }
}

pub(crate) fn stat_cache_db_path() -> PathBuf {
    resolve_user_cache_dir().join("stat_cache_v1.sqlite3")
}

pub(crate) fn stat_meta_sig(meta: &fs::Metadata) -> (i64, i64, i64, bool) {
    let size_bytes = meta.len() as i64;
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos() as i64)
        .unwrap_or(0);
    #[cfg(unix)]
    let ctime_ns: i64 = {
        use std::os::unix::fs::MetadataExt;
        meta.ctime()
            .saturating_mul(1_000_000_000)
            .saturating_add(meta.ctime_nsec())
    };
    #[cfg(not(unix))]
    let ctime_ns: i64 = meta
        .created()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos() as i64)
        .unwrap_or(0);
    let now_ns = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as i64)
        .unwrap_or(0);
    let is_racy = (now_ns - mtime_ns).abs() < RACY_WINDOW_NS;
    (size_bytes, mtime_ns, ctime_ns, is_racy)
}

pub(crate) fn file_stat_sig(path: &Path) -> Option<(String, i64, i64, i64, bool)> {
    let canon = crate::db_pool::canonical_path_cached(path);
    let cache_key = canon.to_string_lossy().to_string();
    let meta = fs::metadata(&canon).ok()?;
    let (size_bytes, mtime_ns, ctime_ns, is_racy) = stat_meta_sig(&meta);
    Some((cache_key, size_bytes, mtime_ns, ctime_ns, is_racy))
}

pub(crate) fn mem_cache_get(
    cache_key: &str,
    size_bytes: i64,
    mtime_ns: i64,
    ctime_ns: i64,
) -> Option<String> {
    let guard = PDF_SHA256_CACHE
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .ok()?;
    if let Some((cs, cm, cc, cached)) = guard.get(cache_key) {
        if *cs == size_bytes && *cm == mtime_ns && *cc == ctime_ns {
            return Some(cached.clone());
        }
    }
    None
}

pub(crate) fn mem_cache_put(
    cache_key: &str,
    size_bytes: i64,
    mtime_ns: i64,
    ctime_ns: i64,
    digest: &str,
) {
    if let Ok(mut guard) = PDF_SHA256_CACHE
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
    {
        if guard.len() > 8192 {
            guard.clear();
        }
        guard.insert(
            cache_key.to_string(),
            (size_bytes, mtime_ns, ctime_ns, digest.to_string()),
        );
    }
}

pub(crate) fn stream_sha256_hex(path: &Path) -> Option<String> {
    let mut file = fs::File::open(path).ok()?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    loop {
        let n = file.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Some(format!("{:x}", hasher.finalize()))
}

pub(crate) enum StatCacheLookup {
    HitCached(String),
    Miss {
        cache_key: String,
        size_bytes: i64,
        mtime_ns: i64,
        ctime_ns: i64,
        is_racy: bool,
    },
    Unreadable,
}

pub(crate) type PreloadedStatCache = HashMap<String, (i64, i64, i64, String)>;

pub(crate) fn lookup_preloaded_with_meta(
    path: &Path,
    meta: &fs::Metadata,
    preloaded: &PreloadedStatCache,
) -> StatCacheLookup {
    if !meta.is_file() {
        return StatCacheLookup::Unreadable;
    }
    let (size_bytes, mtime_ns, ctime_ns, is_racy) = stat_meta_sig(meta);
    let lex_key = strip_verbatim_prefix(path).to_string_lossy().to_string();
    let check_hit = |key: &str| -> Option<String> {
        if let Some(cached) = mem_cache_get(key, size_bytes, mtime_ns, ctime_ns) {
            return Some(cached);
        }
        if let Some((s, m, c, h)) = preloaded.get(key) {
            if *s == size_bytes && *m == mtime_ns && *c == ctime_ns && !h.is_empty() {
                let fp = if h.starts_with("sha256:") {
                    h.clone()
                } else {
                    format!("sha256:{h}")
                };
                mem_cache_put(key, size_bytes, mtime_ns, ctime_ns, &fp);
                return Some(fp);
            }
        }
        None
    };

    if !is_racy {
        if let Some(fp) = check_hit(&lex_key) {
            return StatCacheLookup::HitCached(fp);
        }
    }

    let canon_key = crate::db_pool::canonical_path_cached(path)
        .to_string_lossy()
        .to_string();
    if !is_racy && canon_key != lex_key {
        if let Some(fp) = check_hit(&canon_key) {
            return StatCacheLookup::HitCached(fp);
        }
    }
    StatCacheLookup::Miss {
        cache_key: canon_key,
        size_bytes,
        mtime_ns,
        ctime_ns,
        is_racy,
    }
}

pub(crate) struct StatCacheSession {
    conn: Option<Connection>,
    pending_writes: Vec<(String, i64, i64, i64, String)>,
}

impl StatCacheSession {
    pub(crate) fn preload_all(&self) -> PreloadedStatCache {
        let mut out = HashMap::new();
        let Some(ref conn) = self.conn else {
            return out;
        };
        if let Ok(mut st) = conn.prepare(
            "SELECT cache_key, size_bytes, mtime_ns, ctime_ns, sha256 FROM file_stat_hashes",
        ) {
            if let Ok(rows) = st.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, i64>(3)?,
                    r.get::<_, String>(4)?,
                ))
            }) {
                for (k, s, m, c, h) in rows.flatten() {
                    if !k.is_empty() && !h.is_empty() {
                        out.insert(k, (s, m, c, h));
                    }
                }
            }
        }
        out
    }

    pub(crate) fn open() -> Self {
        let db_path = stat_cache_db_path();
        if let Some(parent) = db_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let conn = Connection::open(&db_path).ok().and_then(|c| {
            let _ = c.busy_timeout(std::time::Duration::from_millis(1500));
            let _ = c.execute_batch(
                "PRAGMA journal_mode=WAL;\
                 PRAGMA synchronous=NORMAL;\
                 CREATE TABLE IF NOT EXISTS file_stat_hashes (\
                     cache_key TEXT PRIMARY KEY,\
                     size_bytes INTEGER NOT NULL,\
                     mtime_ns INTEGER NOT NULL,\
                     ctime_ns INTEGER NOT NULL,\
                     sha256 TEXT NOT NULL\
                 );",
            );
            Some(c)
        });
        Self {
            conn,
            pending_writes: Vec::new(),
        }
    }

    pub(crate) fn lookup(&self, path: &Path) -> StatCacheLookup {
        let Some((cache_key, size_bytes, mtime_ns, ctime_ns, is_racy)) = file_stat_sig(path) else {
            return StatCacheLookup::Unreadable;
        };
        if !is_racy {
            if let Some(cached) = mem_cache_get(&cache_key, size_bytes, mtime_ns, ctime_ns) {
                return StatCacheLookup::HitCached(cached);
            }
            if let Some(ref conn) = self.conn {
                if let Ok(mut st) = conn.prepare_cached(
                    "SELECT size_bytes, mtime_ns, ctime_ns, sha256 FROM file_stat_hashes WHERE cache_key = ?1",
                ) {
                    if let Ok((s, m, c, h)) = st.query_row([&cache_key], |r| {
                        Ok((
                            r.get::<_, i64>(0)?,
                            r.get::<_, i64>(1)?,
                            r.get::<_, i64>(2)?,
                            r.get::<_, String>(3)?,
                        ))
                    }) {
                        if s == size_bytes && m == mtime_ns && c == ctime_ns && !h.is_empty() {
                            let fp = if h.starts_with("sha256:") { h } else { format!("sha256:{h}") };
                            mem_cache_put(&cache_key, size_bytes, mtime_ns, ctime_ns, &fp);
                            return StatCacheLookup::HitCached(fp);
                        }
                    }
                }
            }
        }
        StatCacheLookup::Miss {
            cache_key,
            size_bytes,
            mtime_ns,
            ctime_ns,
            is_racy,
        }
    }

    pub(crate) fn record_pending_write(
        &mut self,
        cache_key: String,
        size_bytes: i64,
        mtime_ns: i64,
        ctime_ns: i64,
        hex_digest: String,
    ) {
        self.pending_writes
            .push((cache_key, size_bytes, mtime_ns, ctime_ns, hex_digest));
    }

    pub(crate) fn flush_writes(&mut self) {
        if self.pending_writes.is_empty() {
            return;
        }
        let Some(ref mut conn) = self.conn else {
            self.pending_writes.clear();
            return;
        };
        if let Ok(tx) = conn.transaction() {
            if let Ok(mut st) = tx.prepare_cached(
                "INSERT OR REPLACE INTO file_stat_hashes (cache_key, size_bytes, mtime_ns, ctime_ns, sha256) \
                 VALUES (?1, ?2, ?3, ?4, ?5)",
            ) {
                for (k, s, m, c, h) in self.pending_writes.drain(..) {
                    let _ = st.execute(rusqlite::params![k, s, m, c, h]);
                }
            }
            let _ = tx.commit();
        } else {
            self.pending_writes.clear();
        }
    }
}

pub(crate) struct PdfVerifyBudget {
    pub started: std::time::Instant,
    pub inline_files: usize,
    pub inline_bytes: u64,
    pub max_files: usize,
    pub max_bytes: u64,
    pub max_ms: u128,
    pub allow_defer: bool,
}

impl PdfVerifyBudget {
    pub(crate) fn new(allow_defer: bool) -> Self {
        let sync_env = std::env::var("PAPERFORGE_BASE_SNAPSHOT_SYNC")
            .ok()
            .as_deref()
            == Some("1");
        Self {
            started: std::time::Instant::now(),
            inline_files: 0,
            inline_bytes: 0,
            max_files: 12,
            max_bytes: 4 * 1024 * 1024,
            max_ms: 40,
            allow_defer: allow_defer && !sync_env,
        }
    }

    fn can_hash_inline(&self, file_size: u64) -> bool {
        if !self.allow_defer {
            return true;
        }
        self.inline_files < self.max_files
            && self.inline_bytes.saturating_add(file_size) <= self.max_bytes
            && self.started.elapsed().as_millis() < self.max_ms
    }
}

fn path_mtime_len(path: &Path) -> Option<(u128, u64)> {
    let meta = fs::metadata(path).ok()?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Some((mtime, meta.len()))
}

fn sha256_file_fingerprint(path: &Path) -> Option<String> {
    let mut cache = StatCacheSession::open();
    match cache.lookup(path) {
        StatCacheLookup::HitCached(fp) => Some(fp),
        StatCacheLookup::Miss {
            cache_key,
            size_bytes,
            mtime_ns,
            ctime_ns,
            is_racy,
        } => {
            let hex = stream_sha256_hex(path)?;
            let fp = format!("sha256:{hex}");
            if !is_racy {
                mem_cache_put(&cache_key, size_bytes, mtime_ns, ctime_ns, &fp);
                cache.record_pending_write(cache_key, size_bytes, mtime_ns, ctime_ns, hex);
                cache.flush_writes();
            }
            Some(fp)
        }
        StatCacheLookup::Unreadable => None,
    }
}

fn blocks_jsonl_valid_cached(sb_path: &Path) -> bool {
    let stat_key = path_mtime_len(sb_path);
    if let (Some((mtime, len)), Ok(guard)) = (
        stat_key,
        BLOCKS_VALID_CACHE
            .get_or_init(|| Mutex::new(HashMap::new()))
            .lock(),
    ) {
        if let Some((cm, cl, valid)) = guard.get(sb_path) {
            if *cm == mtime && *cl == len {
                return *valid;
            }
        }
    }
    let valid = match fs::read_to_string(sb_path) {
        Ok(sb_raw) if !sb_raw.trim().is_empty() => {
            let mut any_block = false;
            let mut all_ok = true;
            for line in sb_raw.lines() {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if !trimmed.starts_with('{')
                    || serde_json::from_str::<serde::de::IgnoredAny>(trimmed).is_err()
                {
                    all_ok = false;
                    break;
                }
                any_block = true;
            }
            all_ok && any_block
        }
        _ => false,
    };
    if let (Some((mtime, len)), Ok(mut guard)) = (
        stat_key,
        BLOCKS_VALID_CACHE
            .get_or_init(|| Mutex::new(HashMap::new()))
            .lock(),
    ) {
        if guard.len() > 2048 {
            guard.clear();
        }
        guard.insert(sb_path.to_path_buf(), (mtime, len, valid));
    }
    valid
}

fn inspect_ocr_asset_core(
    ocr_dir: &Path,
    pdf_path: Option<&Path>,
    db_ocr_status: &str,
    check_pdf_sha256: bool,
    parse_derived: bool,
    budgeted: Option<(&mut StatCacheSession, &mut PdfVerifyBudget)>,
) -> (OcrAssetValidity, Option<PathBuf>) {
    // Axis 1: Read meta.json / bundle.manifest.json & check PDF fingerprint FIRST
    // so PDF replacement always wins over missing/corrupt/stale derived artifacts.
    let manifest_opt = crate::ocr_artifact::read_ocr_manifest(ocr_dir);
    let meta_corrupt = manifest_opt.as_ref().map(|m| m.corrupt).unwrap_or(false);
    let page_count: i64 = manifest_opt
        .as_ref()
        .filter(|m| !m.corrupt)
        .map(|m| m.page_count)
        .unwrap_or(0);
    let meta_derived_stale = manifest_opt
        .as_ref()
        .filter(|m| !m.corrupt)
        .map(|m| m.derived_stale)
        .unwrap_or(false);
    let meta_status = manifest_opt
        .as_ref()
        .filter(|m| !m.corrupt)
        .map(|m| m.status.clone())
        .unwrap_or_default();
    let stored_fp = manifest_opt
        .as_ref()
        .filter(|m| !m.corrupt)
        .map(|m| m.pdf_fingerprint.clone())
        .unwrap_or_default();
    let (result_hash_pending, published_ocr_hash) = if parse_derived {
        let pending = crate::ocr_artifact::is_result_hash_pending(ocr_dir);
        let published = if pending {
            String::new()
        } else {
            crate::ocr_artifact::resolve_result_hash(ocr_dir)
                .and_then(|p| fs::read_to_string(p).ok())
                .map(|s| s.trim().to_string())
                .unwrap_or_default()
        };
        (pending, published)
    } else {
        (false, String::new())
    };

    let mut pdf_matched: Option<bool> = None;
    let mut pdf_verification_mode: &'static str = "not_applicable";
    let mut deferred_pdf: Option<PathBuf> = None;

    if stored_fp.starts_with("sha256:") {
        if !check_pdf_sha256 {
            pdf_matched = Some(true);
            pdf_verification_mode = "cached_stat";
        } else if let Some(pp) = pdf_path.filter(|p| p.is_file()) {
            if let Some((stat_cache, budget)) = budgeted {
                match stat_cache.lookup(pp) {
                    StatCacheLookup::HitCached(cur_fp) => {
                        pdf_verification_mode = "cached_stat";
                        if cur_fp != stored_fp {
                            return (
                                OcrAssetValidity {
                                    state: "pdf_replaced",
                                    usable: false,
                                    page_count,
                                    derived_stale: true,
                                    published_ocr_hash,
                                    result_hash_pending,
                                    pdf_verification_mode,
                                },
                                None,
                            );
                        }
                        pdf_matched = Some(true);
                    }
                    StatCacheLookup::Miss {
                        cache_key,
                        size_bytes,
                        mtime_ns,
                        ctime_ns,
                        is_racy,
                    } => {
                        if budget.can_hash_inline(size_bytes.max(0) as u64) {
                            if let Some(hex) = stream_sha256_hex(pp) {
                                budget.inline_files += 1;
                                budget.inline_bytes =
                                    budget.inline_bytes.saturating_add(size_bytes.max(0) as u64);
                                let cur_fp = format!("sha256:{hex}");
                                if !is_racy {
                                    mem_cache_put(
                                        &cache_key, size_bytes, mtime_ns, ctime_ns, &cur_fp,
                                    );
                                    stat_cache.record_pending_write(
                                        cache_key, size_bytes, mtime_ns, ctime_ns, hex,
                                    );
                                }
                                pdf_verification_mode = "verified_content";
                                if cur_fp != stored_fp {
                                    return (
                                        OcrAssetValidity {
                                            state: "pdf_replaced",
                                            usable: false,
                                            page_count,
                                            derived_stale: true,
                                            published_ocr_hash,
                                            result_hash_pending,
                                            pdf_verification_mode,
                                        },
                                        None,
                                    );
                                }
                                pdf_matched = Some(true);
                            }
                        } else {
                            pdf_verification_mode = "pending_background";
                            deferred_pdf = Some(pp.to_path_buf());
                        }
                    }
                    StatCacheLookup::Unreadable => {}
                }
            } else if let Some(cur_fp) = sha256_file_fingerprint(pp) {
                pdf_verification_mode = "verified_content";
                if cur_fp != stored_fp {
                    return (
                        OcrAssetValidity {
                            state: "pdf_replaced",
                            usable: false,
                            page_count,
                            derived_stale: true,
                            published_ocr_hash,
                            result_hash_pending,
                            pdf_verification_mode,
                        },
                        None,
                    );
                }
                pdf_matched = Some(true);
            }
        }
    }

    // Axis 2/3: Check derived artifacts (blocks.structured.jsonl, structure-tree.json, fulltext.md)
    let sb_path_opt = crate::ocr_artifact::resolve_structured_blocks(ocr_dir);
    let tree_path_opt = crate::ocr_artifact::resolve_structure_tree(ocr_dir);
    let sb_meta = sb_path_opt.as_ref().and_then(|p| fs::metadata(p).ok());
    let sb_exists = sb_meta.as_ref().map(|m| m.is_file()).unwrap_or(false);
    let tree_meta = tree_path_opt.as_ref().and_then(|p| fs::metadata(p).ok());
    let tree_exists = tree_meta.as_ref().map(|m| m.is_file()).unwrap_or(false);
    let has_ft = crate::ocr_artifact::has_nonempty_fulltext(ocr_dir);

    let sb_ok = match sb_path_opt.as_ref() {
        None => false,
        Some(sb_path) if parse_derived => blocks_jsonl_valid_cached(sb_path),
        Some(_) => sb_meta.map(|m| m.len() > 0).unwrap_or(false),
    };
    let sb_corrupt = sb_exists && !sb_ok;

    let tree_ok = match tree_path_opt.as_ref() {
        None => false,
        Some(tree_path) if parse_derived => fs::read_to_string(tree_path)
            .ok()
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
            .and_then(|v| {
                v.as_object()
                    .and_then(|m| m.get("nodes"))
                    .and_then(|n| n.as_array())
                    .map(|_| ())
            })
            .is_some(),
        Some(_) => tree_meta.map(|m| m.len() > 0).unwrap_or(false),
    };
    let tree_corrupt = tree_exists && !tree_ok;

    if meta_corrupt || sb_corrupt || tree_corrupt {
        return (
            OcrAssetValidity {
                state: "corrupt",
                usable: false,
                page_count,
                derived_stale: false,
                published_ocr_hash,
                result_hash_pending,
                pdf_verification_mode,
            },
            deferred_pdf,
        );
    }

    if !sb_ok || !has_ft {
        return (
            OcrAssetValidity {
                state: "missing",
                usable: false,
                page_count: 0,
                derived_stale: false,
                published_ocr_hash: String::new(),
                result_hash_pending,
                pdf_verification_mode,
            },
            deferred_pdf,
        );
    }

    let db_st = db_ocr_status.trim().to_ascii_lowercase();
    let meta_terminal = matches!(meta_status.as_str(), "done" | "done_degraded");
    let db_terminal = matches!(db_st.as_str(), "done" | "done_degraded");
    let projection_stale = meta_terminal && !db_st.is_empty() && !db_terminal;
    if result_hash_pending
        || meta_derived_stale
        || projection_stale
        || matches!(
            meta_status.as_str(),
            "failed" | "error" | "fatal_error" | "done_incomplete"
        )
        || matches!(
            db_st.as_str(),
            "failed" | "error" | "fatal_error" | "done_incomplete"
        )
    {
        return (
            OcrAssetValidity {
                state: "stale",
                usable: false,
                page_count,
                derived_stale: true,
                published_ocr_hash,
                result_hash_pending,
                pdf_verification_mode,
            },
            deferred_pdf,
        );
    }

    (
        OcrAssetValidity {
            state: if pdf_matched == Some(true) {
                "fresh"
            } else {
                "unverified"
            },
            usable: true,
            page_count,
            derived_stale: false,
            published_ocr_hash,
            result_hash_pending,
            pdf_verification_mode,
        },
        deferred_pdf,
    )
}

pub(crate) fn inspect_ocr_asset_validity(
    ocr_dir: &Path,
    pdf_path: Option<&Path>,
    db_ocr_status: &str,
    check_pdf_sha256: bool,
) -> OcrAssetValidity {
    inspect_ocr_asset_core(
        ocr_dir,
        pdf_path,
        db_ocr_status,
        check_pdf_sha256,
        true,
        None,
    )
    .0
}

#[allow(dead_code)]
pub(crate) fn inspect_ocr_asset_summary_fast(
    ocr_dir: &Path,
    db_ocr_status: &str,
) -> OcrAssetValidity {
    inspect_ocr_asset_core(ocr_dir, None, db_ocr_status, false, false, None).0
}

#[allow(dead_code)]
pub(crate) fn inspect_ocr_asset_summary_with_pdf(
    ocr_dir: &Path,
    pdf_path: Option<&Path>,
    db_ocr_status: &str,
) -> OcrAssetValidity {
    inspect_ocr_asset_core(ocr_dir, pdf_path, db_ocr_status, true, false, None).0
}

#[allow(dead_code)]
pub(crate) fn inspect_ocr_asset_summary_budgeted(
    ocr_dir: &Path,
    pdf_path: Option<&Path>,
    db_ocr_status: &str,
    stat_cache: &mut StatCacheSession,
    budget: &mut PdfVerifyBudget,
) -> (OcrAssetValidity, Option<PathBuf>) {
    inspect_ocr_asset_core(
        ocr_dir,
        pdf_path,
        db_ocr_status,
        true,
        false,
        Some((stat_cache, budget)),
    )
}

pub(crate) enum PdfProbeState {
    NotApplicable,
    MatchedCached,
    ReplacedCached,
    NeedsHash {
        pdf_path: PathBuf,
        cache_key: String,
        size_bytes: i64,
        mtime_ns: i64,
        ctime_ns: i64,
        is_racy: bool,
    },
}

pub(crate) struct OcrAssetSummaryProbe {
    pub meta_corrupt: bool,
    pub page_count: i64,
    pub meta_derived_stale: bool,
    pub meta_status: String,
    pub stored_fp: String,
    pub sb_exists: bool,
    pub sb_ok: bool,
    pub tree_exists: bool,
    pub tree_ok: bool,
    pub has_ft: bool,
    pub pdf_probe: PdfProbeState,
}

#[derive(Debug, Clone)]
struct CachedOcrDirSummary {
    dir_mtime_ns: u64,
    nested_dir_mtime_ns: u64,
    index_dir_mtime_ns: u64,
    nested_index_dir_mtime_ns: u64,
    meta_sig: (u64, u64),
    manifest_sig: (u64, u64),
    meta_corrupt: bool,
    page_count: i64,
    meta_derived_stale: bool,
    meta_status: String,
    stored_fp: String,
    sb_exists: bool,
    sb_ok: bool,
    tree_exists: bool,
    tree_ok: bool,
    has_ft: bool,
}

const OCR_ASSET_PROBE_CACHE_CAP: usize = 8192;

fn ocr_asset_probe_cache() -> &'static RwLock<HashMap<PathBuf, CachedOcrDirSummary>> {
    static CACHE: OnceLock<RwLock<HashMap<PathBuf, CachedOcrDirSummary>>> = OnceLock::new();
    CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

fn dir_mtime_ns(p: &Path) -> Option<u64> {
    let meta = fs::metadata(p).ok()?;
    if !meta.is_dir() {
        return None;
    }
    let ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    Some(ns)
}

fn file_sig_if_file(p: &Path) -> Option<(u64, u64)> {
    let meta = fs::metadata(p).ok()?;
    if !meta.is_file() {
        return None;
    }
    let ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    Some((ns, meta.len()))
}

fn resolve_artifact_with_meta_in_roots(
    roots: &[PathBuf],
    candidates: &[&str],
) -> (bool, bool) {
    for root in roots {
        for rel in candidates {
            if let Ok(meta) = fs::metadata(root.join(rel)) {
                if meta.is_file() {
                    return (true, meta.len() > 0);
                }
            }
        }
    }
    (false, false)
}

fn has_nonempty_fulltext_in_roots(roots: &[PathBuf]) -> bool {
    for root in roots {
        for rel in ["exports/fulltext.md", "render/fulltext.md", "fulltext.md"] {
            if fs::metadata(root.join(rel))
                .map(|m| m.is_file() && m.len() > 0)
                .unwrap_or(false)
            {
                return true;
            }
        }
    }
    false
}

fn load_ocr_dir_summary_cached(ocr_dir: &Path) -> CachedOcrDirSummary {
    let dir_mtime = dir_mtime_ns(ocr_dir).unwrap_or(0);
    let nested = ocr_dir.join(".pfocr-bundle");
    let nested_mtime = dir_mtime_ns(&nested).unwrap_or(0);
    let has_nested = nested_mtime != 0;

    let root_meta_path = ocr_dir.join("meta.json");
    let nested_meta_path = nested.join("meta.json");
    let (effective_meta_path, meta_sig) = if let Some(sig) = file_sig_if_file(&root_meta_path) {
        (Some(root_meta_path), sig)
    } else if has_nested {
        if let Some(sig) = file_sig_if_file(&nested_meta_path) {
            (Some(nested_meta_path), sig)
        } else {
            (None, (0, 0))
        }
    } else {
        (None, (0, 0))
    };

    let root_manifest_path = ocr_dir.join("bundle.manifest.json");
    let nested_manifest_path = nested.join("bundle.manifest.json");
    let (effective_manifest_path, manifest_sig) =
        if let Some(sig) = file_sig_if_file(&root_manifest_path) {
            (Some(root_manifest_path), sig)
        } else if has_nested {
            if let Some(sig) = file_sig_if_file(&nested_manifest_path) {
                (Some(nested_manifest_path), sig)
            } else {
                (None, (0, 0))
            }
        } else {
            (None, (0, 0))
        };

    // Fast read-locked cache check: only stat legacy `index/` dir when it existed previously.
    if dir_mtime != 0 {
        if let Ok(guard) = ocr_asset_probe_cache().read() {
            if let Some(cached) = guard.get(ocr_dir) {
                let top_matches = cached.dir_mtime_ns == dir_mtime
                    && cached.nested_dir_mtime_ns == nested_mtime
                    && cached.meta_sig == meta_sig
                    && cached.manifest_sig == manifest_sig;
                if top_matches {
                    let idx_ok = if cached.index_dir_mtime_ns == 0 {
                        true
                    } else {
                        dir_mtime_ns(&ocr_dir.join("index")).unwrap_or(0)
                            == cached.index_dir_mtime_ns
                    };
                    let nidx_ok = if cached.nested_index_dir_mtime_ns == 0 {
                        true
                    } else {
                        dir_mtime_ns(&nested.join("index")).unwrap_or(0)
                            == cached.nested_index_dir_mtime_ns
                    };
                    if idx_ok && nidx_ok {
                        return cached.clone();
                    }
                }
            }
        }
    }

    let manifest_opt = crate::ocr_artifact::read_ocr_manifest_from_paths(
        effective_meta_path.as_deref(),
        effective_manifest_path.as_deref(),
    );
    let meta_corrupt = manifest_opt.as_ref().map(|m| m.corrupt).unwrap_or(false);
    let page_count: i64 = manifest_opt
        .as_ref()
        .filter(|m| !m.corrupt)
        .map(|m| m.page_count)
        .unwrap_or(0);
    let mut meta_derived_stale = manifest_opt
        .as_ref()
        .filter(|m| !m.corrupt)
        .map(|m| m.derived_stale)
        .unwrap_or(false);
    let meta_status = manifest_opt
        .as_ref()
        .filter(|m| !m.corrupt)
        .map(|m| m.status.clone())
        .unwrap_or_default();
    let stored_fp = manifest_opt
        .as_ref()
        .filter(|m| !m.corrupt)
        .map(|m| m.pdf_fingerprint.clone())
        .unwrap_or_default();

    let index_dir_mtime_ns = if dir_mtime != 0 {
        dir_mtime_ns(&ocr_dir.join("index")).unwrap_or(0)
    } else {
        0
    };
    let nested_index_dir_mtime_ns = if has_nested {
        dir_mtime_ns(&nested.join("index")).unwrap_or(0)
    } else {
        0
    };

    let roots: Vec<PathBuf> = if has_nested {
        vec![ocr_dir.to_path_buf(), nested]
    } else {
        vec![ocr_dir.to_path_buf()]
    };
    let pending = roots.iter().any(|root| {
        root.join("result-hash.pending").exists()
            || root.join("index").join("result-hash.pending").exists()
    });
    // A complete-looking set of files is not usable until its publisher commits.
    meta_derived_stale |= pending;

    let (sb_exists, sb_ok) = resolve_artifact_with_meta_in_roots(
        &roots,
        &[
            "derived/blocks.structured.jsonl",
            "structure/blocks.structured.jsonl",
            "blocks.structured.jsonl",
        ],
    );
    let (tree_exists, tree_ok) = resolve_artifact_with_meta_in_roots(
        &roots,
        &[
            "exports/structure-tree.json",
            "index/structure-tree.json",
            "structure-tree.json",
        ],
    );
    let has_ft = has_nonempty_fulltext_in_roots(&roots);

    let summary = CachedOcrDirSummary {
        dir_mtime_ns: dir_mtime,
        nested_dir_mtime_ns: nested_mtime,
        index_dir_mtime_ns,
        nested_index_dir_mtime_ns,
        meta_sig,
        manifest_sig,
        meta_corrupt,
        page_count,
        meta_derived_stale,
        meta_status,
        stored_fp,
        sb_exists,
        sb_ok,
        tree_exists,
        tree_ok,
        has_ft,
    };

    if dir_mtime != 0 {
        if let Ok(mut guard) = ocr_asset_probe_cache().write() {
            if guard.len() >= OCR_ASSET_PROBE_CACHE_CAP && !guard.contains_key(ocr_dir) {
                guard.clear();
            }
            guard.insert(ocr_dir.to_path_buf(), summary.clone());
        }
    }

    summary
}

pub(crate) fn probe_ocr_asset_summary_readonly(
    ocr_dir: &Path,
    pdf_with_meta: Option<(&Path, &fs::Metadata)>,
    preloaded: &PreloadedStatCache,
) -> OcrAssetSummaryProbe {
    let summary = load_ocr_dir_summary_cached(ocr_dir);

    let pdf_probe = if summary.stored_fp.starts_with("sha256:") {
        if let Some((pp, meta)) = pdf_with_meta {
            match lookup_preloaded_with_meta(pp, meta, preloaded) {
                StatCacheLookup::HitCached(cur_fp) => {
                    if cur_fp == summary.stored_fp {
                        PdfProbeState::MatchedCached
                    } else {
                        PdfProbeState::ReplacedCached
                    }
                }
                StatCacheLookup::Miss {
                    cache_key,
                    size_bytes,
                    mtime_ns,
                    ctime_ns,
                    is_racy,
                } => PdfProbeState::NeedsHash {
                    pdf_path: pp.to_path_buf(),
                    cache_key,
                    size_bytes,
                    mtime_ns,
                    ctime_ns,
                    is_racy,
                },
                StatCacheLookup::Unreadable => PdfProbeState::NotApplicable,
            }
        } else {
            PdfProbeState::NotApplicable
        }
    } else {
        PdfProbeState::NotApplicable
    };

    OcrAssetSummaryProbe {
        meta_corrupt: summary.meta_corrupt,
        page_count: summary.page_count,
        meta_derived_stale: summary.meta_derived_stale,
        meta_status: summary.meta_status,
        stored_fp: summary.stored_fp,
        sb_exists: summary.sb_exists,
        sb_ok: summary.sb_ok,
        tree_exists: summary.tree_exists,
        tree_ok: summary.tree_ok,
        has_ft: summary.has_ft,
        pdf_probe,
    }
}

pub(crate) fn finalize_ocr_asset_summary_probe(
    probe: OcrAssetSummaryProbe,
    db_ocr_status: &str,
    stat_cache: &mut StatCacheSession,
    budget: &mut PdfVerifyBudget,
) -> (OcrAssetValidity, Option<PathBuf>) {
    let mut pdf_matched: Option<bool> = None;
    let mut pdf_verification_mode: &'static str = "not_applicable";
    let mut deferred_pdf: Option<PathBuf> = None;

    // Axis 1 FIRST: PDF replacement always wins over missing/corrupt/stale derived artifacts.
    match probe.pdf_probe {
        PdfProbeState::ReplacedCached => {
            return (
                OcrAssetValidity {
                    state: "pdf_replaced",
                    usable: false,
                    page_count: probe.page_count,
                    derived_stale: true,
                    published_ocr_hash: String::new(),
                    result_hash_pending: false,
                    pdf_verification_mode: "cached_stat",
                },
                None,
            );
        }
        PdfProbeState::NeedsHash {
            pdf_path,
            cache_key,
            size_bytes,
            mtime_ns,
            ctime_ns,
            is_racy,
        } => {
            if budget.can_hash_inline(size_bytes.max(0) as u64) {
                if let Some(hex) = stream_sha256_hex(&pdf_path) {
                    budget.inline_files += 1;
                    budget.inline_bytes =
                        budget.inline_bytes.saturating_add(size_bytes.max(0) as u64);
                    let cur_fp = format!("sha256:{hex}");
                    if !is_racy {
                        mem_cache_put(&cache_key, size_bytes, mtime_ns, ctime_ns, &cur_fp);
                        stat_cache
                            .record_pending_write(cache_key, size_bytes, mtime_ns, ctime_ns, hex);
                    }
                    pdf_verification_mode = "verified_content";
                    if cur_fp != probe.stored_fp {
                        return (
                            OcrAssetValidity {
                                state: "pdf_replaced",
                                usable: false,
                                page_count: probe.page_count,
                                derived_stale: true,
                                published_ocr_hash: String::new(),
                                result_hash_pending: false,
                                pdf_verification_mode,
                            },
                            None,
                        );
                    }
                    pdf_matched = Some(true);
                }
            } else {
                pdf_verification_mode = "pending_background";
                deferred_pdf = Some(pdf_path);
            }
        }
        PdfProbeState::MatchedCached => {
            pdf_verification_mode = "cached_stat";
            pdf_matched = Some(true);
        }
        PdfProbeState::NotApplicable => {}
    }

    // Axis 2/3: Derived artifact completeness & staleness
    let sb_corrupt = probe.sb_exists && !probe.sb_ok;
    let tree_corrupt = probe.tree_exists && !probe.tree_ok;
    if probe.meta_corrupt || sb_corrupt || tree_corrupt {
        return (
            OcrAssetValidity {
                state: "corrupt",
                usable: false,
                page_count: probe.page_count,
                derived_stale: false,
                published_ocr_hash: String::new(),
                result_hash_pending: false,
                pdf_verification_mode,
            },
            deferred_pdf,
        );
    }

    if probe.meta_status == "nopdf" && !probe.sb_exists && !probe.tree_exists && !probe.has_ft {
        return (
            OcrAssetValidity {
                state: "not_applicable",
                usable: false,
                page_count: 0,
                derived_stale: false,
                published_ocr_hash: String::new(),
                result_hash_pending: false,
                pdf_verification_mode,
            },
            None,
        );
    }

    if !probe.sb_ok || !probe.has_ft {
        return (
            OcrAssetValidity {
                state: "missing",
                usable: false,
                page_count: 0,
                derived_stale: false,
                published_ocr_hash: String::new(),
                result_hash_pending: false,
                pdf_verification_mode,
            },
            deferred_pdf,
        );
    }

    let db_st = db_ocr_status.trim().to_ascii_lowercase();
    if probe.meta_derived_stale
        || matches!(
            probe.meta_status.as_str(),
            "failed" | "error" | "done_incomplete"
        )
        || matches!(db_st.as_str(), "failed" | "error" | "done_incomplete")
    {
        return (
            OcrAssetValidity {
                state: "stale",
                usable: false,
                page_count: probe.page_count,
                derived_stale: true,
                published_ocr_hash: String::new(),
                result_hash_pending: false,
                pdf_verification_mode,
            },
            deferred_pdf,
        );
    }

    (
        OcrAssetValidity {
            state: if pdf_matched == Some(true) {
                "fresh"
            } else {
                "unverified"
            },
            usable: true,
            page_count: probe.page_count,
            derived_stale: false,
            published_ocr_hash: String::new(),
            result_hash_pending: false,
            pdf_verification_mode,
        },
        deferred_pdf,
    )
}

/// Read-only unit counts from the standalone `paperforge-embed` SQLite DB
/// (`<engine_dir>/indexes/embed.db`, table `units`).
/// Delegates to [`crate::embed_bridge::read_embed_db_coverage_from_path`] (SSOT).
/// Returns `(body_counts_by_doc_id, object_counts_by_doc_id)`.
pub(crate) fn load_embed_db_unit_counts(
    embed_db_path: &Path,
) -> (HashMap<String, i64>, HashMap<String, i64>) {
    let snap = crate::embed_bridge::read_embed_db_coverage_from_path(embed_db_path);
    (snap.body_counts_by_doc, snap.object_counts_by_doc)
}

/// Read-only per-paper `(body_units, object_units)` counts from `embed.db`.
/// Delegates to [`crate::embed_bridge::read_embed_db_unit_counts_for_paper`] (SSOT).
pub(crate) fn load_embed_db_unit_counts_for_paper(
    embed_db_path: &Path,
    paper_key: &str,
) -> (i64, i64) {
    crate::embed_bridge::read_embed_db_unit_counts_for_paper(embed_db_path, paper_key)
}

pub(crate) fn check_substrate_compatible(
    conn: &Connection,
    vault_doc: &Map<String, Value>,
) -> (bool, String) {
    let mut stored_model = String::new();
    let mut stored_endpoint = String::new();
    let mut stored_dim = String::new();
    if table_exists(conn, "build_state") {
        if let Ok(mut st) = conn.prepare(
            "SELECT key, value FROM build_state WHERE key IN ('model', 'vector_provider_endpoint', 'vector_dimension')",
        ) {
            if let Ok(rows) = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) {
                for (k, v) in rows.flatten() {
                    match k.as_str() {
                        "model" => stored_model = v.trim().to_string(),
                        "vector_provider_endpoint" => stored_endpoint = v.trim().to_string(),
                        "vector_dimension" => stored_dim = v.trim().to_string(),
                        _ => {}
                    }
                }
            }
        }
    }

    let mut has_any_rows = false;
    for tbl in ["vec_body_meta", "vec_objects_meta", "vec_fulltext_meta"] {
        if table_exists(conn, tbl) {
            let exists_one = conn
                .query_row(&format!("SELECT 1 FROM {tbl} LIMIT 1"), [], |r| {
                    r.get::<_, i64>(0)
                })
                .is_ok();
            if exists_one {
                has_any_rows = true;
                break;
            }
        }
    }

    let cur_model_raw = vault_doc
        .get("vector_db_api_model")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let cur_model = if cur_model_raw.is_empty() {
        "text-embedding-3-small"
    } else {
        cur_model_raw
    };
    let cur_ep_raw = vault_doc
        .get("vector_db_api_base")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let cur_ep = if cur_ep_raw.is_empty() {
        "https://api.openai.com/v1"
    } else {
        cur_ep_raw.trim_end_matches('/')
    };
    let stored_ep_norm = if stored_endpoint.is_empty() {
        "https://api.openai.com/v1"
    } else {
        stored_endpoint.trim_end_matches('/')
    };

    let model_mismatch = !stored_model.is_empty() && stored_model != cur_model;
    let endpoint_mismatch = has_any_rows && stored_ep_norm != cur_ep;
    let compatible = !(model_mismatch || endpoint_mismatch);
    let identity =
        if !stored_model.is_empty() || !stored_endpoint.is_empty() || !stored_dim.is_empty() {
            format!("{stored_model}@{stored_endpoint}:{stored_dim}")
                .trim_matches(|c| c == '@' || c == ':')
                .to_string()
        } else {
            String::new()
        };
    (compatible, identity)
}

pub(crate) fn resolve_ws_dir(vault_root: &Path, paper_root: &str) -> Option<PathBuf> {
    let clean = paper_root
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_string();
    if clean.is_empty() {
        return None;
    }
    let cand = vault_root.join(&clean);
    if cand.exists() {
        if let Ok(c) = fs::canonicalize(&cand) {
            let c_clean = strip_verbatim_prefix(&c);
            if c_clean.starts_with(vault_root) {
                return Some(c_clean);
            }
        }
        return None;
    }
    Some(cand)
}

pub(crate) fn resolve_paper_native(vault: &Path, raw_key: &str) -> Result<ResolvedPaper, String> {
    let key = raw_key.trim();
    if key.is_empty() {
        return Err("`paper_key` is required.".into());
    }

    let vault_root = strip_verbatim_prefix(
        &fs::canonicalize(vault).map_err(|e| format!("Invalid vault path: {e}"))?,
    );
    let loaded =
        load_canonical_config(&vault_root).map_err(|e| format!("Invalid vault config: {e:?}"))?;
    let paths = resolve_vault_paths(&vault_root, &loaded.doc);
    let engine_dir = PathBuf::from(
        paths
            .get("paperforge")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "Could not resolve paperforge directory".to_string())?,
    );
    let ocr_root = PathBuf::from(
        paths
            .get("ocr")
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .unwrap_or_else(|| engine_dir.join("ocr").to_string_lossy().into_owned()),
    );
    let db_path = engine_dir.join("indexes").join("paperforge.db");

    let mut zotero_key = String::new();
    let mut citation_key = String::new();
    let mut title = String::new();
    let mut year = String::new();
    let mut journal = String::new();
    let mut first_author = String::new();
    let mut domain = String::new();
    let mut ocr_status = "pending".to_string();
    let mut deep_reading_status = "pending".to_string();
    let mut has_pdf = false;
    let mut main_note_path = String::new();
    let mut paper_root = String::new();
    let mut raw_pdf_path = String::new();
    let mut body_units_count: i64 = 0;
    let mut object_units_count: i64 = 0;
    let mut vector_metadata_count: i64 = 0;
    let mut valid_body_units: i64 = 0;
    let mut valid_object_units: i64 = 0;
    let mut valid_vector_count: i64 = 0;
    let mut body_semantic_ready = false;
    let mut object_semantic_ready = false;
    let mut semantic_ready = false;
    let mut lineage_stale = false;
    let mut lineage_state: &'static str = "unverified";
    let mut manifest_ocr_hash = String::new();
    let mut vector_identity = String::new();
    let mut index_generation = String::new();
    let mut db_has_papers_table = false;

    crate::db_pool::with_readonly_db(&db_path, |conn| {
        if crate::db_pool::table_exists(&db_path, conn, "papers") {
            db_has_papers_table = true;
            let cols = crate::db_pool::table_columns(&db_path, conn, "papers");
            let has = |c: &str| cols.iter().any(|x| x == c);
            let col_s = |c: &str, default_expr: &str| -> String {
                if has(c) {
                    format!("COALESCE(CAST({c} AS TEXT), {default_expr})")
                } else {
                    default_expr.to_string()
                }
            };
            let query_by_where = |where_clause: &str, arg: &str| {
                let sql = format!(
                    "SELECT zotero_key, {}, {}, {}, {}, {}, {}, {}, {}, {}, COALESCE(has_pdf, 0), {}, {}, {} \
                     FROM papers WHERE {where_clause} LIMIT 1",
                    col_s("citation_key", "''"),
                    col_s("title", "''"),
                    col_s("year", "''"),
                    col_s("doi", "''"),
                    col_s("journal", "''"),
                    col_s("first_author", "''"),
                    col_s("domain", "''"),
                    col_s("ocr_status", "'pending'"),
                    col_s("deep_reading_status", "'pending'"),
                    col_s("main_note_path", "''"),
                    col_s("paper_root", "''"),
                    col_s("pdf_path", "''"),
                );
                conn.prepare_cached(&sql)
                    .and_then(|mut st| {
                        st.query_row([arg], |r| {
                            Ok((
                                r.get::<_, String>(0)?,
                                r.get::<_, String>(1)?,
                                r.get::<_, String>(2)?,
                                r.get::<_, String>(3)?,
                                r.get::<_, String>(4)?,
                                r.get::<_, String>(5)?,
                                r.get::<_, String>(6)?,
                                r.get::<_, String>(7)?,
                                r.get::<_, String>(8)?,
                                r.get::<_, String>(9)?,
                                r.get::<_, i64>(10).unwrap_or(0) != 0,
                                r.get::<_, String>(11)?,
                                r.get::<_, String>(12)?,
                                r.get::<_, String>(13)?,
                            ))
                        })
                    })
                    .ok()
            };

            let mut row = query_by_where(
                "zotero_key = ?1 OR citation_key = ?1 OR LOWER(COALESCE(doi,'')) = LOWER(?1)",
                key,
            );
            if row.is_none() && crate::db_pool::table_exists(&db_path, conn, "paper_aliases") {
                if let Ok(mut st) = conn.prepare_cached(
                    "SELECT paper_id FROM paper_aliases WHERE alias = ?1 OR alias_norm = LOWER(?1) LIMIT 1",
                ) {
                    if let Ok(pid) = st.query_row([key], |r| r.get::<_, String>(0)) {
                        row = query_by_where("zotero_key = ?1", &pid);
                    }
                }
            }
            if let Some((zk, ck, t, y, _d, j, fa, dom, os, ds, hp, mn, pr, pp)) = row {
                zotero_key = zk;
                citation_key = ck;
                title = t;
                year = y;
                journal = j;
                first_author = fa;
                domain = dom;
                ocr_status = os;
                deep_reading_status = ds;
                has_pdf = hp;
                main_note_path = mn;
                paper_root = pr;
                raw_pdf_path = pp;
            }
        }

        if !zotero_key.is_empty() {
            if paper_root.is_empty()
                && crate::db_pool::table_exists(&db_path, conn, "workspace_registry")
            {
                if let Ok(mut st) = conn.prepare_cached(
                    "SELECT COALESCE(workspace_relpath,''), COALESCE(main_note_relpath,'') FROM workspace_registry WHERE zotero_key = ?1 LIMIT 1",
                ) {
                    if let Ok((ws_rel, mn_rel)) =
                        st.query_row([&zotero_key], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                    {
                        if !ws_rel.is_empty() {
                            paper_root = ws_rel;
                        }
                        if main_note_path.is_empty() && !mn_rel.is_empty() {
                            main_note_path = mn_rel;
                        }
                    }
                }
            }
            if crate::db_pool::table_exists(&db_path, conn, "body_units") {
                body_units_count = conn
                    .prepare_cached(
                        "SELECT COUNT(*) FROM body_units WHERE paper_id = ?1 AND indexable = 1",
                    )
                    .and_then(|mut st| st.query_row([&zotero_key], |r| r.get::<_, i64>(0)))
                    .unwrap_or(0);
            }
            if crate::db_pool::table_exists(&db_path, conn, "object_units") {
                object_units_count = conn
                    .prepare_cached(
                        "SELECT COUNT(*) FROM object_units WHERE paper_id = ?1 AND indexable = 1",
                    )
                    .and_then(|mut st| st.query_row([&zotero_key], |r| r.get::<_, i64>(0)))
                    .unwrap_or(0);
            }
            if crate::db_pool::table_exists(&db_path, conn, "vec_body_meta") {
                vector_metadata_count += conn
                    .prepare_cached(
                        "SELECT COUNT(*) FROM vec_body_meta WHERE paper_id = ?1 AND unit_id <> ''",
                    )
                    .and_then(|mut st| st.query_row([&zotero_key], |r| r.get::<_, i64>(0)))
                    .unwrap_or(0);
            }
            if crate::db_pool::table_exists(&db_path, conn, "vec_objects_meta") {
                vector_metadata_count += conn
                    .prepare_cached(
                        "SELECT COUNT(*) FROM vec_objects_meta WHERE paper_id = ?1 AND unit_id <> ''",
                    )
                    .and_then(|mut st| st.query_row([&zotero_key], |r| r.get::<_, i64>(0)))
                    .unwrap_or(0);
            }

            let mut valid_body_cnt: i64 = 0;
            if crate::db_pool::table_exists(&db_path, conn, "vec_body_meta")
                && crate::db_pool::table_exists(&db_path, conn, "vec_body_rowids")
                && crate::db_pool::table_exists(&db_path, conn, "body_units")
            {
                valid_body_cnt = conn
                    .prepare_cached(
                        "SELECT COUNT(DISTINCT m.unit_id) \
                         FROM vec_body_meta m \
                         JOIN vec_body_rowids vr ON vr.rowid = m.rowid \
                         JOIN body_units b ON b.unit_id = m.unit_id AND b.paper_id = m.paper_id AND b.indexable = 1 \
                         WHERE m.paper_id = ?1 AND m.unit_id <> ''",
                    )
                    .and_then(|mut st| st.query_row([&zotero_key], |r| r.get::<_, i64>(0)))
                    .unwrap_or(0);
            }
            let mut valid_obj_cnt: i64 = 0;
            if crate::db_pool::table_exists(&db_path, conn, "vec_objects_meta")
                && crate::db_pool::table_exists(&db_path, conn, "vec_objects_rowids")
                && crate::db_pool::table_exists(&db_path, conn, "object_units")
            {
                valid_obj_cnt = conn
                    .prepare_cached(
                        "SELECT COUNT(DISTINCT m.unit_id) \
                         FROM vec_objects_meta m \
                         JOIN vec_objects_rowids vr ON vr.rowid = m.rowid \
                         JOIN object_units o ON o.unit_id = m.unit_id AND o.paper_id = m.paper_id AND o.indexable = 1 \
                         WHERE m.paper_id = ?1 AND m.unit_id <> ''",
                    )
                    .and_then(|mut st| st.query_row([&zotero_key], |r| r.get::<_, i64>(0)))
                    .unwrap_or(0);
            }

            let mut ret_identity = String::new();
            if crate::db_pool::table_exists(&db_path, conn, "meta") {
                if let Ok(mut st) = conn.prepare_cached("SELECT value FROM meta WHERE key = ?1") {
                    if let Ok(raw_m) =
                        st.query_row([format!("manifest:{zotero_key}")], |r| r.get::<_, String>(0))
                    {
                        if let Ok(mv) = serde_json::from_str::<Value>(&raw_m) {
                            ret_identity = mv
                                .get("retrieval_identity")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            manifest_ocr_hash = mv
                                .get("ocr_result_hash")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                        }
                    }
                }
            }
            let mut lin_derived = String::new();
            let mut lin_emb = String::new();
            if crate::db_pool::table_exists(&db_path, conn, "lineage") {
                if let Ok(mut st) = conn.prepare_cached(
                    "SELECT COALESCE(derived_from,''), COALESCE(embedding_identity,'') \
                     FROM lineage WHERE paper_id = ?1 AND layer = 'vector'",
                ) {
                    if let Ok((df, ei)) = st.query_row([&zotero_key], |r| {
                        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                    }) {
                        lin_derived = df;
                        lin_emb = ei;
                    }
                }
            }
            lineage_stale = !lin_derived.is_empty()
                && lin_derived != "legacy-fulltext-v1"
                && !ret_identity.is_empty()
                && lin_derived != ret_identity;
            lineage_state = if lineage_stale {
                "stale"
            } else if lin_derived == "legacy-fulltext-v1"
                || (!lin_derived.is_empty()
                    && !ret_identity.is_empty()
                    && lin_derived == ret_identity)
            {
                "current"
            } else {
                "unverified"
            };

            let (embed_body_cnt, embed_obj_cnt) = load_embed_db_unit_counts_for_paper(
                &engine_dir.join("indexes").join("embed.db"),
                &zotero_key,
            );
            let used_embed_db = embed_body_cnt > 0 || embed_obj_cnt > 0;
            if used_embed_db {
                vector_metadata_count = embed_body_cnt + embed_obj_cnt;
                valid_body_cnt = embed_body_cnt;
                valid_obj_cnt = embed_obj_cnt;
            }
            let (sub_ok, fallback_vec_id) = check_substrate_compatible(conn, &loaded.doc);
            let effective_sub_ok = sub_ok || used_embed_db;
            vector_identity = if !lin_emb.is_empty() {
                lin_emb
            } else {
                fallback_vec_id
            };
            index_generation = if !ret_identity.is_empty() {
                ret_identity
            } else {
                manifest_ocr_hash.clone()
            };
            if effective_sub_ok && !lineage_stale {
                valid_body_units = valid_body_cnt;
                valid_object_units = valid_obj_cnt;
                valid_vector_count = valid_body_units + valid_object_units;
                // Caption-only papers (no body units, but object units) are body-ready by vacuity.
                body_semantic_ready = (body_units_count > 0
                    && valid_body_units >= body_units_count)
                    || (body_units_count == 0 && object_units_count > 0)
                    || (used_embed_db && valid_body_units > 0 && body_units_count == 0);
                object_semantic_ready =
                    object_units_count == 0 || valid_object_units >= object_units_count;
                semantic_ready = (body_semantic_ready && object_semantic_ready)
                    || (used_embed_db
                        && valid_vector_count > 0
                        && valid_body_units >= body_units_count);
            }
        }
    });

    // Fallback to formal-library.json only when SQLite `papers` table does not exist
    // yet (never resurrect deleted papers from stale JSON when SQLite SSOT is present).
    if zotero_key.is_empty() && !db_has_papers_table {
        if let Some(idx_str) = paths.get("index").and_then(|v| v.as_str()) {
            if let Ok(raw) = fs::read_to_string(idx_str) {
                if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                    let items: &[Value] = match &val {
                        Value::Object(m) => m
                            .get("items")
                            .and_then(|v| v.as_array())
                            .map(|v| v.as_slice())
                            .unwrap_or(&[]),
                        Value::Array(a) => a.as_slice(),
                        _ => &[],
                    };
                    let key_low = key.to_ascii_lowercase();
                    if let Some(obj) = items.iter().filter_map(|v| v.as_object()).find(|o| {
                        let zk = o.get("zotero_key").and_then(|v| v.as_str()).unwrap_or("");
                        let ck = o.get("citation_key").and_then(|v| v.as_str()).unwrap_or("");
                        let dj = o.get("doi").and_then(|v| v.as_str()).unwrap_or("");
                        zk == key
                            || (!ck.is_empty() && ck == key)
                            || (!dj.is_empty() && dj.to_ascii_lowercase() == key_low)
                    }) {
                        let s_of = |k: &str| {
                            obj.get(k)
                                .and_then(|v| {
                                    v.as_str()
                                        .map(str::to_string)
                                        .or_else(|| v.as_i64().map(|n| n.to_string()))
                                })
                                .unwrap_or_default()
                        };
                        zotero_key = s_of("zotero_key");
                        citation_key = s_of("citation_key");
                        title = s_of("title");
                        year = s_of("year");
                        journal = s_of("journal");
                        first_author = s_of("first_author");
                        domain = s_of("domain");
                        let os = s_of("ocr_status");
                        if !os.is_empty() {
                            ocr_status = os;
                        }
                        let ds = s_of("deep_reading_status");
                        if !ds.is_empty() {
                            deep_reading_status = ds;
                        }
                        raw_pdf_path = s_of("pdf_path");
                        has_pdf = obj
                            .get("has_pdf")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false)
                            || !raw_pdf_path.is_empty();
                        paper_root = s_of("paper_root");
                        main_note_path = s_of("main_note_path");
                        if main_note_path.is_empty() {
                            main_note_path = s_of("note_path");
                        }
                    }
                }
            }
        }
    }

    if zotero_key.is_empty() {
        return Err(format!("Paper not found: {key}"));
    }

    let ws_dir = resolve_ws_dir(&vault_root, &paper_root);
    let pdf_path =
        resolve_pdf_path_for_paper(&vault_root, &raw_pdf_path, ws_dir.as_deref(), &zotero_key);
    let ocr_dir = ocr_root.join(&zotero_key);

    Ok(ResolvedPaper {
        ocr_dir,
        db_path,
        ws_dir,
        pdf_path,
        zotero_key,
        citation_key,
        title,
        year,
        journal,
        first_author,
        domain,
        ocr_status,
        deep_reading_status,
        has_pdf,
        main_note_path,
        body_units_count,
        object_units_count,
        vector_metadata_count,
        valid_body_units,
        valid_object_units,
        valid_vector_count,
        body_semantic_ready,
        object_semantic_ready,
        semantic_ready,
        lineage_stale,
        lineage_state,
        manifest_ocr_hash,
        vector_identity,
        index_generation,
    })
}

fn round4(v: f64) -> f64 {
    (v * 10_000.0).round() / 10_000.0
}

fn normalize_bbox_value(val: &Value, page_dims: Option<(f64, f64)>) -> Option<[f64; 4]> {
    let arr = val.as_array()?;
    if arr.len() < 4 {
        return None;
    }
    let x0 = arr[0].as_f64()?;
    let y0 = arr[1].as_f64()?;
    let x1 = arr[2].as_f64()?;
    let y1 = arr[3].as_f64()?;
    if !(x0.is_finite() && y0.is_finite() && x1.is_finite() && y1.is_finite()) {
        return None;
    }
    if !(x1 > x0 && y1 > y0) {
        return None;
    }
    let max_abs = x0.abs().max(y0.abs()).max(x1.abs()).max(y1.abs());
    let (nx0, ny0, nx1, ny1) = if max_abs <= 1.001 {
        (x0, y0, x1, y1)
    } else {
        let (pw, ph) = page_dims?;
        if !(pw > 0.0 && ph > 0.0) {
            return None;
        }
        (x0 / pw, y0 / ph, x1 / pw, y1 / ph)
    };
    let cx0 = nx0.clamp(0.0, 1.0);
    let cy0 = ny0.clamp(0.0, 1.0);
    let cx1 = nx1.clamp(0.0, 1.0);
    let cy1 = ny1.clamp(0.0, 1.0);
    if !(cx1 > cx0 && cy1 > cy0) {
        return None;
    }
    Some([round4(cx0), round4(cy0), round4(cx1), round4(cy1)])
}

fn json_id_to_string(val: &Value) -> Option<String> {
    if let Some(s) = val.as_str() {
        let t = s.trim();
        if !t.is_empty() {
            return Some(t.to_string());
        }
    } else if let Some(n) = val.as_i64() {
        return Some(n.to_string());
    } else if let Some(n) = val.as_u64() {
        return Some(n.to_string());
    }
    None
}

fn strip_block_id_prefix(raw: &str) -> &str {
    if let Some(rest) = raw.strip_prefix('p') {
        if let Some((_, tail)) = rest.split_once(':') {
            return tail;
        }
        if let Some((_, tail)) = rest.split_once("_b") {
            return tail;
        }
    }
    raw
}

struct BlockBboxIndex {
    page_dims: HashMap<i64, (f64, f64)>,
    blocks: HashMap<(i64, String), [f64; 4]>,
}

impl BlockBboxIndex {
    fn load(ocr_dir: &Path) -> Self {
        let mut page_dims: HashMap<i64, (f64, f64)> = HashMap::new();
        let mut blocks: HashMap<(i64, String), [f64; 4]> = HashMap::new();
        let Some(path) = crate::ocr_artifact::resolve_structured_blocks(ocr_dir) else {
            return Self { page_dims, blocks };
        };
        let Ok(raw) = fs::read_to_string(&path) else {
            return Self { page_dims, blocks };
        };
        for line in raw.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(v) = serde_json::from_str::<Value>(trimmed) else {
                continue;
            };
            let Some(page) = v.get("page").and_then(|p| p.as_i64()) else {
                continue;
            };
            let dims = v
                .get("page_width")
                .or_else(|| v.get("image_width"))
                .and_then(|w| w.as_f64())
                .zip(
                    v.get("page_height")
                        .or_else(|| v.get("image_height"))
                        .and_then(|h| h.as_f64()),
                )
                .filter(|(w, h)| *w > 0.0 && *h > 0.0);
            if let Some(d) = dims {
                page_dims.entry(page).or_insert(d);
            }
            let Some(bid) = v.get("block_id").and_then(json_id_to_string) else {
                continue;
            };
            let rect = v
                .get("bbox_norm")
                .and_then(|b| normalize_bbox_value(b, Some((1.0, 1.0))))
                .or_else(|| {
                    let pd = dims.or_else(|| page_dims.get(&page).copied());
                    v.get("bbox").and_then(|b| normalize_bbox_value(b, pd))
                });
            if let Some(r) = rect {
                blocks.entry((page, bid.clone())).or_insert(r);
                let bare = strip_block_id_prefix(&bid);
                if bare != bid && !bare.is_empty() {
                    blocks.entry((page, bare.to_string())).or_insert(r);
                }
            }
        }
        Self { page_dims, blocks }
    }

    fn lookup(&self, page: i64, raw_id: &str) -> Option<[f64; 4]> {
        let trimmed = raw_id.trim();
        if trimmed.is_empty() {
            return None;
        }
        self.blocks
            .get(&(page, trimmed.to_string()))
            .copied()
            .or_else(|| {
                let bare = strip_block_id_prefix(trimmed);
                if bare != trimmed && !bare.is_empty() {
                    self.blocks.get(&(page, bare.to_string())).copied()
                } else {
                    None
                }
            })
    }

    fn normalize_on_page(&self, page: i64, val: &Value) -> Option<[f64; 4]> {
        normalize_bbox_value(val, self.page_dims.get(&page).copied())
    }
}

fn union_bbox(acc: &mut Option<[f64; 4]>, next: [f64; 4]) {
    match acc {
        Some(cur) => {
            cur[0] = cur[0].min(next[0]);
            cur[1] = cur[1].min(next[1]);
            cur[2] = cur[2].max(next[2]);
            cur[3] = cur[3].max(next[3]);
        }
        None => *acc = Some(next),
    }
}

fn load_optional_trans_lookup(
    ocr_dir: &Path,
    zotero_key: &str,
) -> Option<paperforge_reconstruct::table::TranslationLookup> {
    let cache_name = "trans-cache.zh.json";
    let mut candidates = vec![
        ocr_dir.join("derived").join(cache_name),
        ocr_dir.join("translations").join(cache_name),
        ocr_dir.join(cache_name),
    ];
    if let Some(engine_dir) = ocr_dir.parent().and_then(|p| p.parent()) {
        candidates.push(engine_dir.join("trans").join(zotero_key).join(cache_name));
    }
    for cand in candidates {
        if let Ok(raw) = fs::read_to_string(&cand) {
            if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                let lookup = paperforge_reconstruct::table::TranslationLookup::from_json(&val);
                if !lookup.is_empty() {
                    return Some(lookup);
                }
            }
        }
    }
    None
}

fn load_compact_structure_tree(
    ocr_dir: &Path,
    conn: Option<&Connection>,
    zotero_key: &str,
) -> Option<Value> {
    let tree_path = crate::ocr_artifact::resolve_structure_tree(ocr_dir)?;
    let raw = fs::read_to_string(&tree_path).ok()?;
    let tree: Value = serde_json::from_str(&raw).ok()?;
    let raw_nodes = tree.get("nodes").and_then(|v| v.as_array())?;
    if raw_nodes.is_empty() {
        return None;
    }
    let trans_lookup = load_optional_trans_lookup(ocr_dir, zotero_key);

    fn dfs(
        nodes: &[Value],
        parent_id: Option<&str>,
        path: &[String],
        depth: usize,
        ocr_dir: &Path,
        bbox_idx: &mut Option<BlockBboxIndex>,
        trans_lookup: Option<&paperforge_reconstruct::table::TranslationLookup>,
        out: &mut Vec<Value>,
    ) {
        for node in nodes {
            let nid = node.get("node_id").and_then(|v| v.as_str()).unwrap_or("");
            let title = node.get("title").and_then(|v| v.as_str()).unwrap_or("");
            let mut cur_path = path.to_vec();
            if !title.is_empty() {
                cur_path.push(title.to_string());
            }
            let own_cnt = node
                .get("own_block_ids")
                .and_then(|v| v.as_array())
                .map(|a| a.len())
                .unwrap_or(0);
            let sub_cnt = node
                .get("subtree_block_ids")
                .and_then(|v| v.as_array())
                .map(|a| a.len())
                .unwrap_or(0);
            let children = node
                .get("children")
                .and_then(|v| v.as_array())
                .map(|a| a.as_slice())
                .unwrap_or(&[]);
            let page_span = node.get("page_span").cloned().unwrap_or_else(|| json!([]));
            let level = node
                .get("level")
                .and_then(|v| v.as_u64())
                .unwrap_or(depth as u64);
            let doc_order = out.len() + 1;
            let bid_opt = node.get("block_id").and_then(json_id_to_string);
            let page_opt = node.get("page").and_then(|v| v.as_i64()).or_else(|| {
                page_span
                    .as_array()
                    .and_then(|arr| arr.first())
                    .and_then(|v| v.as_i64())
            });
            let mut bbox_norm = node
                .get("bbox_norm")
                .and_then(|v| normalize_bbox_value(v, Some((1.0, 1.0))));
            if bbox_norm.is_none() {
                if let (Some(bid), Some(p)) = (&bid_opt, page_opt) {
                    let idx = bbox_idx.get_or_insert_with(|| BlockBboxIndex::load(ocr_dir));
                    bbox_norm = idx.lookup(p, bid);
                }
            }
            let title_zh = trans_lookup.and_then(|lk| {
                if let Some(bid) = &bid_opt {
                    let mut ids = vec![bid.clone()];
                    if let Some(p) = page_opt {
                        ids.push(format!("p{p}:{bid}"));
                    }
                    if let Some(hit) = lk.lookup_block_ids(&ids) {
                        let clean = hit.trim();
                        if !clean.is_empty() {
                            return Some(clean.to_string());
                        }
                    }
                }
                if !title.is_empty() {
                    lk.lookup(title, "heading", "", "")
                } else {
                    None
                }
            });
            let mut item = json!({
                "node_id": nid,
                "parent_id": parent_id,
                "title": title,
                "path": cur_path,
                "depth": depth,
                "level": level,
                "own_block_count": own_cnt,
                "subtree_block_count": sub_cnt,
                "child_count": children.len(),
                "page_span": page_span,
                "document_order": doc_order,
            });
            if let Some(obj) = item.as_object_mut() {
                if let Some(rect) = bbox_norm {
                    obj.insert("bbox_norm".to_string(), json!(rect));
                }
                if let Some(zh) = title_zh {
                    obj.insert("title_zh".to_string(), json!(zh));
                }
            }
            out.push(item);
            if !children.is_empty() {
                dfs(
                    children,
                    Some(nid),
                    &cur_path,
                    depth + 1,
                    ocr_dir,
                    bbox_idx,
                    trans_lookup,
                    out,
                );
            }
        }
    }

    let mut compact: Vec<Value> = Vec::new();
    let mut bbox_idx: Option<BlockBboxIndex> = None;
    dfs(
        raw_nodes,
        None,
        &[],
        1,
        ocr_dir,
        &mut bbox_idx,
        trans_lookup.as_ref(),
        &mut compact,
    );

    let mut version = String::new();
    if let Some(c) = conn {
        if table_exists(c, "meta") {
            let mkey = format!("manifest:{zotero_key}");
            if let Ok(mraw) = c.query_row(
                "SELECT value FROM meta WHERE key = ?1 LIMIT 1",
                [&mkey],
                |r| r.get::<_, String>(0),
            ) {
                if let Ok(mval) = serde_json::from_str::<Value>(&mraw) {
                    if let Some(h) = mval.get("ocr_result_hash").and_then(|v| v.as_str()) {
                        version = h.to_string();
                    }
                }
            }
        }
    }

    Some(json!({ "version": version, "nodes": compact }))
}

fn inventory_object_id(entry: &Map<String, Value>, kind: &str) -> String {
    for k in ["figure_id", "table_id", "id"] {
        if let Some(s) = entry.get(k).and_then(|v| v.as_str()).map(str::trim) {
            if !s.is_empty() {
                return s.to_string();
            }
        }
    }
    if kind == "table" {
        if let Some(num) = entry
            .get("table_number")
            .or_else(|| entry.get("formal_table_number"))
            .and_then(|v| v.as_i64())
        {
            return format!("table_{num:03}");
        }
    } else if kind == "figure" {
        if let Some(num) = entry.get("figure_number").and_then(|v| v.as_i64()) {
            return format!("figure_{num:03}");
        }
    }
    String::new()
}

fn canonical_inside_root(path: &Path, root: &Path) -> Option<PathBuf> {
    let canon_root = strip_verbatim_prefix(&fs::canonicalize(root).ok()?);
    let canon_path = strip_verbatim_prefix(&fs::canonicalize(path).ok()?);
    canon_path.starts_with(&canon_root).then_some(canon_path)
}

fn format_object_asset_path(resolved_abs: &Path, ocr_dir: &Path, vault: Option<&Path>) -> String {
    if let Some(v) = vault {
        let canon_v =
            strip_verbatim_prefix(&fs::canonicalize(v).unwrap_or_else(|_| v.to_path_buf()));
        if let Ok(rel) = resolved_abs.strip_prefix(&canon_v) {
            return rel.to_string_lossy().replace('\\', "/");
        }
        if let Ok(rel) = resolved_abs.strip_prefix(v) {
            return rel.to_string_lossy().replace('\\', "/");
        }
    }
    let canon_ocr =
        strip_verbatim_prefix(&fs::canonicalize(ocr_dir).unwrap_or_else(|_| ocr_dir.to_path_buf()));
    if let Ok(rel) = resolved_abs.strip_prefix(&canon_ocr) {
        return rel.to_string_lossy().replace('\\', "/");
    }
    resolved_abs.to_string_lossy().replace('\\', "/")
}

fn resolve_object_asset_candidate(
    raw: &str,
    inv_dir: &Path,
    bundle_root: &Path,
    ocr_dir: &Path,
    vault: Option<&Path>,
) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let p = Path::new(trimmed);
    let mut cands: Vec<PathBuf> = Vec::new();
    if p.is_absolute() {
        cands.push(p.to_path_buf());
    } else {
        cands.push(bundle_root.join(p));
        cands.push(inv_dir.join(p));
        cands.push(ocr_dir.join(p));
        for sub in ["objects", "assets", "crops", "images", "figures", "tables"] {
            cands.push(bundle_root.join(sub).join(p));
            cands.push(ocr_dir.join(sub).join(p));
        }
        if let Some(v) = vault {
            cands.push(v.join(p));
        }
    }
    for cand in cands {
        if !cand.is_file() {
            continue;
        }
        let safe = canonical_inside_root(&cand, ocr_dir)
            .or_else(|| vault.and_then(|v| canonical_inside_root(&cand, v)));
        if let Some(canon) = safe {
            if canon.is_file() {
                return Some(format_object_asset_path(&canon, ocr_dir, vault));
            }
        }
    }
    None
}

fn discover_object_asset_by_id(
    oid: &str,
    inv_dir: &Path,
    bundle_root: &Path,
    ocr_dir: &Path,
    vault: Option<&Path>,
) -> Option<String> {
    if oid.is_empty() {
        return None;
    }
    let mut stems = vec![oid.to_string()];
    if let Some((prefix, num_str)) = oid.rsplit_once('_') {
        if let Ok(n) = num_str.parse::<u32>() {
            stems.push(format!("{prefix}_{n}"));
            if prefix == "figure" {
                stems.push(format!("fig_{n}"));
                stems.push(format!("fig_{n:03}"));
            } else if prefix == "table" {
                stems.push(format!("tab_{n}"));
                stems.push(format!("tab_{n:03}"));
            }
        }
    }
    let dirs = [
        bundle_root.join("objects"),
        bundle_root.join("crops"),
        bundle_root.join("assets"),
        bundle_root.join("images"),
        bundle_root.join("figures"),
        bundle_root.join("tables"),
        inv_dir.join("objects"),
        inv_dir.join("crops"),
        inv_dir.join("assets"),
        ocr_dir.join("objects"),
        ocr_dir.join("crops"),
        ocr_dir.join("assets"),
        ocr_dir.join("images"),
        ocr_dir.join("exports").join("images"),
        ocr_dir.join("exports").join("assets"),
    ];
    for dir in dirs {
        if !dir.is_dir() {
            continue;
        }
        for stem in &stems {
            for ext in ["png", "jpg", "jpeg", "webp"] {
                let cand = dir.join(format!("{stem}.{ext}"));
                if cand.is_file() {
                    let safe = canonical_inside_root(&cand, ocr_dir)
                        .or_else(|| vault.and_then(|v| canonical_inside_root(&cand, v)));
                    if let Some(canon) = safe {
                        return Some(format_object_asset_path(&canon, ocr_dir, vault));
                    }
                }
            }
        }
    }
    None
}

fn resolve_object_paths_from_entry(
    entry: &Map<String, Value>,
    oid: &str,
    inv_path: &Path,
    ocr_dir: &Path,
    vault: Option<&Path>,
) -> (Option<String>, Option<String>) {
    let inv_dir = inv_path.parent().unwrap_or(ocr_dir);
    let bundle_root = match inv_dir.file_name().and_then(|n| n.to_str()) {
        Some("derived" | "structure" | "exports" | "raw") => inv_dir.parent().unwrap_or(inv_dir),
        _ => inv_dir,
    };

    let collect_raw = |fields: &[&str]| -> Vec<String> {
        let mut out = Vec::new();
        for f in fields {
            if let Some(s) = entry.get(*f).and_then(Value::as_str).map(str::trim) {
                if !s.is_empty() {
                    out.push(s.to_string());
                }
            }
        }
        if let Some(ma) = entry.get("matched_assets").and_then(Value::as_array) {
            for asset in ma {
                for f in fields {
                    if let Some(s) = asset.get(*f).and_then(Value::as_str).map(str::trim) {
                        if !s.is_empty() {
                            out.push(s.to_string());
                        }
                    }
                }
            }
        }
        out
    };

    let resolve_first = |raws: &[String]| -> Option<String> {
        for r in raws {
            if let Some(hit) =
                resolve_object_asset_candidate(r, inv_dir, bundle_root, ocr_dir, vault)
            {
                return Some(hit);
            }
        }
        None
    };

    let img_raws = collect_raw(&[
        "image_path",
        "asset_path",
        "crop_path",
        "img_path",
        "file",
        "path",
    ]);
    let crop_raws = collect_raw(&[
        "crop_path",
        "image_path",
        "asset_path",
        "img_path",
        "file",
        "path",
    ]);

    let mut image_path = resolve_first(&img_raws);
    let mut crop_path = resolve_first(&crop_raws);

    if image_path.is_none() && crop_path.is_none() {
        if let Some(discovered) =
            discover_object_asset_by_id(oid, inv_dir, bundle_root, ocr_dir, vault)
        {
            image_path = Some(discovered.clone());
            crop_path = Some(discovered);
        }
    } else {
        if image_path.is_none() {
            image_path = crop_path.clone();
        }
        if crop_path.is_none() {
            crop_path = image_path.clone();
        }
    }

    (image_path, crop_path)
}

#[allow(dead_code)]
pub(crate) fn load_object_catalog(ocr_dir: &Path) -> Vec<Value> {
    load_object_catalog_with_vault(ocr_dir, None)
}

pub(crate) fn load_object_catalog_with_vault(ocr_dir: &Path, vault: Option<&Path>) -> Vec<Value> {
    let mut objects = Vec::new();
    let mut bbox_idx: Option<BlockBboxIndex> = None;
    for (inv_path_opt, list_key, kind) in [
        (
            crate::ocr_artifact::resolve_figure_inventory(ocr_dir),
            "matched_figures",
            "figure",
        ),
        (
            crate::ocr_artifact::resolve_table_inventory(ocr_dir),
            "matched_tables",
            "table",
        ),
    ] {
        let Some(inv_path) = inv_path_opt else {
            continue;
        };
        let Ok(raw) = fs::read_to_string(&inv_path) else {
            continue;
        };
        let Ok(inv) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let entries = inv
            .get(list_key)
            .or_else(|| inv.get("tables"))
            .or_else(|| inv.get("figures"))
            .and_then(|v| v.as_array())
            .map(|a| a.as_slice())
            .unwrap_or(&[]);
        for item in entries {
            let Some(entry) = item.as_object() else {
                continue;
            };
            let oid = inventory_object_id(entry, kind);
            if oid.is_empty() {
                continue;
            }
            let page = entry.get("page").and_then(|v| v.as_i64()).unwrap_or(1);
            let raw_cap = entry
                .get("caption_text")
                .or_else(|| entry.get("caption"))
                .or_else(|| entry.get("text"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let caption = truncate_chars(raw_cap, 200);
            let idx = bbox_idx.get_or_insert_with(|| BlockBboxIndex::load(ocr_dir));
            let mut combined: Option<[f64; 4]> = entry
                .get("bbox_norm")
                .and_then(|v| normalize_bbox_value(v, Some((1.0, 1.0))));
            for bid_key in ["caption_block_id", "legend_block_id", "asset_block_id"] {
                if let Some(bid) = entry.get(bid_key).and_then(json_id_to_string) {
                    if let Some(r) = idx.lookup(page, &bid) {
                        union_bbox(&mut combined, r);
                    }
                }
            }
            if let Some(arr) = entry.get("asset_block_ids").and_then(|v| v.as_array()) {
                for bid_val in arr {
                    if let Some(bid) = json_id_to_string(bid_val) {
                        if let Some(r) = idx.lookup(page, &bid) {
                            union_bbox(&mut combined, r);
                        }
                    }
                }
            }
            for bbox_key in ["render_bbox", "asset_bbox", "bbox"] {
                if let Some(bv) = entry.get(bbox_key) {
                    if let Some(r) = idx.normalize_on_page(page, bv) {
                        union_bbox(&mut combined, r);
                    }
                }
            }
            if let Some(ma) = entry.get("matched_assets").and_then(|v| v.as_array()) {
                for asset in ma {
                    let apage = asset.get("page").and_then(|v| v.as_i64()).unwrap_or(page);
                    if apage == page {
                        if let Some(bv) = asset.get("bbox") {
                            if let Some(r) = idx.normalize_on_page(page, bv) {
                                union_bbox(&mut combined, r);
                            }
                        }
                    }
                }
            }
            let (image_path, crop_path) =
                resolve_object_paths_from_entry(entry, &oid, &inv_path, ocr_dir, vault);
            let mut obj_val = json!({
                "id": oid,
                "kind": kind,
                "page": page,
                "caption": caption,
            });
            if let Some(map) = obj_val.as_object_mut() {
                if let Some(rect) = combined {
                    map.insert("bbox_norm".to_string(), json!(rect));
                }
                if let Some(ip) = image_path {
                    map.insert("image_path".to_string(), json!(ip));
                }
                if let Some(cp) = crop_path {
                    map.insert("crop_path".to_string(), json!(cp));
                }
                if let Some(wl) = entry
                    .get("embed_wikilink")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    map.insert("embed_wikilink".to_string(), json!(wl));
                }
            }
            objects.push(obj_val);
        }
    }
    objects
}

pub(crate) fn load_memory_card_native(
    ws_dir: Option<&Path>,
    conn: Option<&Connection>,
    zotero_key: &str,
) -> Value {
    let mut facet_map: BTreeMap<String, Value> = BTreeMap::new();
    if let Some(ws) = ws_dir {
        let card_path = ws.join("ai").join("memory-card.json");
        if let Ok(raw) = fs::read_to_string(&card_path) {
            if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                match val.get("facets") {
                    Some(Value::Array(arr)) => {
                        for entry in arr {
                            if let Some(slug) = entry.get("facet").and_then(|v| v.as_str()) {
                                let content =
                                    entry.get("content").and_then(|v| v.as_str()).unwrap_or("");
                                if !slug.is_empty() && !content.is_empty() {
                                    let author = entry
                                        .get("author")
                                        .and_then(|v| v.as_str())
                                        .filter(|s| !s.trim().is_empty())
                                        .unwrap_or("unknown");
                                    let content_kind = entry
                                        .get("content_kind")
                                        .and_then(|v| v.as_str())
                                        .filter(|s| !s.trim().is_empty())
                                        .unwrap_or_else(|| {
                                            if author.eq_ignore_ascii_case("user") {
                                                "human_synthesis"
                                            } else if author == "unknown" {
                                                "synthesis"
                                            } else {
                                                "ai_synthesis"
                                            }
                                        });
                                    facet_map.insert(
                                        slug.to_string(),
                                        json!({
                                            "facet": slug,
                                            "label": entry.get("label").and_then(|v| v.as_str()).unwrap_or_else(|| facet_label_zh(slug)),
                                            "content": content,
                                            "revision": entry.get("revision").and_then(|v| v.as_i64()).unwrap_or(1),
                                            "updated_at": entry.get("updated_at").and_then(|v| v.as_str()).unwrap_or(""),
                                            "author": author,
                                            "content_kind": content_kind,
                                        }),
                                    );
                                }
                            }
                        }
                    }
                    Some(Value::Object(obj)) => {
                        for (slug, entry) in obj {
                            let content =
                                entry.get("content").and_then(|v| v.as_str()).unwrap_or("");
                            if !content.is_empty() {
                                let author = entry
                                    .get("author")
                                    .and_then(|v| v.as_str())
                                    .filter(|s| !s.trim().is_empty())
                                    .unwrap_or("unknown");
                                let content_kind = entry
                                    .get("content_kind")
                                    .and_then(|v| v.as_str())
                                    .filter(|s| !s.trim().is_empty())
                                    .unwrap_or_else(|| {
                                        if author.eq_ignore_ascii_case("user") {
                                            "human_synthesis"
                                        } else if author == "unknown" {
                                            "synthesis"
                                        } else {
                                            "ai_synthesis"
                                        }
                                    });
                                facet_map.insert(
                                    slug.clone(),
                                    json!({
                                        "facet": slug,
                                        "label": entry.get("label").and_then(|v| v.as_str()).unwrap_or_else(|| facet_label_zh(slug)),
                                        "content": content,
                                        "revision": entry.get("revision").and_then(|v| v.as_i64()).unwrap_or(1),
                                        "updated_at": entry.get("updated_at").and_then(|v| v.as_str()).unwrap_or(""),
                                        "author": author,
                                        "content_kind": content_kind,
                                    }),
                                );
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
    }

    if facet_map.is_empty() {
        if let Some(c) = conn {
            if table_exists(c, "paper_memory_cards") {
                if let Ok(mut st) = c.prepare(
                    "SELECT facet, COALESCE(content,''), COALESCE(revision,1), COALESCE(updated_at,'') \
                     FROM paper_memory_cards WHERE zotero_key = ?1",
                ) {
                    if let Ok(rows) = st.query_map([zotero_key], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, i64>(2)?,
                            r.get::<_, String>(3)?,
                        ))
                    }) {
                        for (slug, content, rev, upd) in rows.flatten() {
                            if !content.is_empty() {
                                facet_map.insert(
                                    slug.clone(),
                                    json!({
                                        "facet": slug,
                                        "label": facet_label_zh(&slug),
                                        "content": content,
                                        "revision": rev,
                                        "updated_at": upd,
                                        "author": "unknown",
                                        "content_kind": "synthesis",
                                    }),
                                );
                            }
                        }
                    }
                }
            }
        }
    }

    let ordered_keys = [
        "overview",
        "idea_logic",
        "methods_params",
        "research_craft",
        "critique_limits",
        "my_connection",
    ];
    let mut ordered_facets: Vec<Value> = Vec::new();
    for k in ordered_keys {
        if let Some(v) = facet_map.remove(k) {
            ordered_facets.push(v);
        }
    }
    for (_k, v) in facet_map {
        ordered_facets.push(v);
    }
    let updated_at = ordered_facets
        .iter()
        .filter_map(|f| f.get("updated_at").and_then(|v| v.as_str()))
        .max()
        .unwrap_or("")
        .to_string();

    let mut attr_human = 0usize;
    let mut attr_ai = 0usize;
    let mut attr_unknown = 0usize;
    for f in &ordered_facets {
        let a = f
            .get("author")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown")
            .trim();
        if a.eq_ignore_ascii_case("user") {
            attr_human += 1;
        } else if a.is_empty() || a.eq_ignore_ascii_case("unknown") {
            attr_unknown += 1;
        } else {
            attr_ai += 1;
        }
    }

    json!({
        "paper_id": zotero_key,
        "updated_at": updated_at,
        "facet_count": ordered_facets.len(),
        "content_kind": "synthesis_card",
        "attribution_summary": {
            "total": ordered_facets.len(),
            "human": attr_human,
            "ai": attr_ai,
            "unknown": attr_unknown,
        },
        "facets": ordered_facets,
    })
}

pub(crate) fn load_memory_history_native(
    ws_dir: Option<&Path>,
    conn: Option<&Connection>,
    zotero_key: &str,
    facet_filter: &str,
) -> Value {
    let mut entries: Vec<Value> = Vec::new();
    let f_trim = facet_filter.trim().to_ascii_lowercase().replace('-', "_");

    if let Some(ws) = ws_dir {
        let card_path = ws.join("ai").join("memory-card.json");
        if let Ok(raw) = fs::read_to_string(&card_path) {
            if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                if let Some(arr) = val.get("history").and_then(|v| v.as_array()) {
                    for e in arr {
                        let slug = e.get("facet").and_then(|v| v.as_str()).unwrap_or("").trim();
                        let content = e
                            .get("content")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .trim();
                        if slug.is_empty() || content.is_empty() {
                            continue;
                        }
                        if !f_trim.is_empty() && slug != f_trim {
                            continue;
                        }
                        entries.push(json!({
                            "facet": slug,
                            "label": e.get("label").and_then(|v| v.as_str()).unwrap_or_else(|| facet_label_zh(slug)),
                            "content": content,
                            "revision": e.get("revision").and_then(|v| v.as_i64()).unwrap_or(1),
                            "created_at": e.get("created_at").or_else(|| e.get("updated_at")).and_then(|v| v.as_str()).unwrap_or(""),
                            "author": e.get("author").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()).unwrap_or("unknown"),
                        }));
                    }
                }
            }
        }
    }

    if entries.is_empty() {
        if let Some(c) = conn {
            if table_exists(c, "paper_memory_history") {
                if let Ok(mut st) = c.prepare(
                    "SELECT facet, COALESCE(content,''), COALESCE(revision,1), COALESCE(created_at,'') \
                     FROM paper_memory_history WHERE zotero_key = ?1 ORDER BY id DESC",
                ) {
                    if let Ok(rows) = st.query_map([zotero_key], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, i64>(2)?,
                            r.get::<_, String>(3)?,
                        ))
                    }) {
                        for (slug, content, rev, ca) in rows.flatten() {
                            if !f_trim.is_empty() && slug != f_trim {
                                continue;
                            }
                            entries.push(json!({
                                "facet": slug,
                                "label": facet_label_zh(&slug),
                                "content": content,
                                "revision": rev,
                                "created_at": ca,
                                "author": "unknown",
                            }));
                        }
                    }
                }
            }
        }
    } else {
        entries.reverse();
    }

    json!({
        "paper_id": zotero_key,
        "facet": if f_trim.is_empty() { Value::Null } else { json!(f_trim) },
        "count": entries.len(),
        "entries": entries,
    })
}

fn load_annotations_native(
    ws_dir: Option<&Path>,
    conn: Option<&Connection>,
    zotero_key: &str,
) -> Vec<Value> {
    if let Some(ws) = ws_dir {
        let anns = replay_active_annotations(ws, "");
        if !anns.is_empty() {
            return anns;
        }
    }
    let Some(c) = conn else {
        return Vec::new();
    };
    if !table_exists(c, "paper_annotations") {
        return Vec::new();
    }
    let cols = table_columns(c, "paper_annotations");
    let has = |col: &str| cols.iter().any(|x| x == col);
    let col_expr = |col: &str, default_sql: &str| {
        if has(col) {
            format!("COALESCE({col}, {default_sql})")
        } else {
            default_sql.to_string()
        }
    };
    let sql = format!(
        "SELECT ann_id, page, kind, color, intent, {}, {}, {}, exact_text, comment, section_path, \
         {}, {}, {}, {}, created_at, updated_at \
         FROM paper_annotations WHERE paper_id = ?1 ORDER BY page ASC, created_at ASC",
        col_expr("author", "'user'"),
        col_expr("lens", "''"),
        col_expr("grounding_tier", "'manual'"),
        col_expr("block_id", "''"),
        col_expr("figure_id", "''"),
        col_expr("rects_json", "'[]'"),
        col_expr("style_json", "'{}'"),
    );
    let Ok(mut st) = c.prepare(&sql) else {
        return Vec::new();
    };
    let Ok(rows) = st.query_map([zotero_key], |r| {
        let rects_raw = r.get::<_, String>(13).unwrap_or_else(|_| "[]".into());
        let style_raw = r.get::<_, String>(14).unwrap_or_else(|_| "{}".into());
        let rects: Value = serde_json::from_str(&rects_raw).unwrap_or_else(|_| json!([]));
        let style: Value = serde_json::from_str(&style_raw).unwrap_or_else(|_| json!({}));
        Ok(json!({
            "ann_id": r.get::<_, String>(0)?,
            "paper_id": zotero_key,
            "page": r.get::<_, i64>(1)?,
            "kind": r.get::<_, String>(2)?,
            "color": r.get::<_, String>(3)?,
            "intent": r.get::<_, String>(4)?,
            "author": r.get::<_, String>(5)?,
            "lens": r.get::<_, String>(6)?,
            "grounding_tier": r.get::<_, String>(7)?,
            "exact_text": r.get::<_, String>(8)?,
            "comment": r.get::<_, String>(9)?,
            "section_path": r.get::<_, String>(10)?,
            "block_id": r.get::<_, String>(11)?,
            "figure_id": r.get::<_, String>(12)?,
            "rects": rects,
            "style": style,
            "created_at": r.get::<_, String>(15)?,
            "updated_at": r.get::<_, String>(16)?,
        }))
    }) else {
        return Vec::new();
    };
    rows.flatten().collect()
}

fn load_reading_log_native(conn: Option<&Connection>, zotero_key: &str) -> Vec<Value> {
    let Some(c) = conn else {
        return Vec::new();
    };
    if !table_exists(c, "reading_log") {
        return Vec::new();
    }
    let Ok(mut st) = c.prepare(
        "SELECT id, COALESCE(project,''), COALESCE(section,''), COALESCE(excerpt,''), \
         COALESCE(context,''), COALESCE(usage,''), COALESCE(note,''), COALESCE(tags_json,'[]'), \
         COALESCE(created_at,''), COALESCE(agent,''), COALESCE(verified,0) \
         FROM reading_log WHERE paper_id = ?1 ORDER BY created_at DESC",
    ) else {
        return Vec::new();
    };
    let Ok(rows) = st.query_map([zotero_key], |r| {
        let tags_raw = r.get::<_, String>(7).unwrap_or_else(|_| "[]".into());
        let tags: Value = serde_json::from_str(&tags_raw).unwrap_or_else(|_| json!([]));
        Ok(json!({
            "id": r.get::<_, String>(0)?,
            "paper_id": zotero_key,
            "project": r.get::<_, String>(1)?,
            "section": r.get::<_, String>(2)?,
            "excerpt": r.get::<_, String>(3)?,
            "context": r.get::<_, String>(4)?,
            "usage": r.get::<_, String>(5)?,
            "note": r.get::<_, String>(6)?,
            "tags": tags,
            "created_at": r.get::<_, String>(8)?,
            "agent": r.get::<_, String>(9)?,
            "verified": r.get::<_, i64>(10).unwrap_or(0) != 0,
        }))
    }) else {
        return Vec::new();
    };
    rows.flatten().collect()
}

fn canonical_block_anchor_id(blk: &Value, page_no: i64) -> String {
    let raw = match blk.get("block_id") {
        Some(Value::String(s)) => s.trim().to_string(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    };
    if raw.is_empty() {
        return format!("p{page_no}_blk");
    }
    if raw.bytes().all(|b| b.is_ascii_digit()) {
        format!("p{page_no}_b{raw}")
    } else {
        raw
    }
}

fn count_blocks_pages(ocr_dir: &Path, meta_page_count: i64) -> (bool, i64) {
    let Some(sb_path) = crate::ocr_artifact::resolve_structured_blocks(ocr_dir) else {
        return (false, 0);
    };
    let has_blocks = fs::metadata(&sb_path)
        .map(|m| m.is_file() && m.len() > 0)
        .unwrap_or(false);
    if !has_blocks {
        return (false, 0);
    }
    if meta_page_count > 0 {
        return (true, meta_page_count);
    }
    let Ok(raw) = fs::read_to_string(&sb_path) else {
        return (false, 0);
    };
    let mut max_page: i64 = 0;
    let mut any_text = false;
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
            if let Some(p) = val.get("page").and_then(|v| v.as_i64()) {
                if p > max_page {
                    max_page = p;
                }
            }
            if !val
                .get("text")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .is_empty()
            {
                any_text = true;
            }
        }
    }
    (any_text, max_page)
}

struct CachedPaperBoard {
    epoch: u64,
    db_path: PathBuf,
    db_fp: (u64, u64, u64, u64),
    embed_path: PathBuf,
    embed_fp: (u64, u64, u64, u64),
    cfg_path: PathBuf,
    cfg_fp: (u64, u64),
    json_path: PathBuf,
    json_fp: (u64, u64),
    state_seq: i64,
    extra_stats: Vec<(PathBuf, (u64, u64))>,
    value: Value,
}

const PAPER_BOARD_CACHE_CAP: usize = 128;

fn paper_board_cache() -> &'static Mutex<crate::db_pool::BoundedLru<(PathBuf, String), CachedPaperBoard>> {
    static CACHE: OnceLock<Mutex<crate::db_pool::BoundedLru<(PathBuf, String), CachedPaperBoard>>> =
        OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(crate::db_pool::BoundedLru::new(PAPER_BOARD_CACHE_CAP)))
}

fn board_sidecar_stats(
    ocr_dir: &Path,
    ws_dir: Option<&Path>,
    pdf_path: Option<&Path>,
) -> Vec<(PathBuf, (u64, u64))> {
    let mut paths = vec![
        ocr_dir.join("meta.json"),
        ocr_dir.join("bundle.manifest.json"),
        ocr_dir.join("blocks.structured.jsonl"),
        ocr_dir.join("result.sha256"),
    ];
    if let Some(ws) = ws_dir {
        paths.push(ws.join("annotations.jsonl"));
        paths.push(ws.join("ai").join("memory-card.json"));
    }
    if let Some(pdf) = pdf_path {
        paths.push(pdf.to_path_buf());
    }
    paths
        .into_iter()
        .map(|p| {
            let fp = crate::db_pool::file_mtime_len_fast(&p);
            (p, fp)
        })
        .collect()
}

fn sidecar_stats_match(saved: &[(PathBuf, (u64, u64))]) -> bool {
    saved
        .iter()
        .all(|(p, fp)| crate::db_pool::file_mtime_len_fast(p) == *fp)
}

/// 1. Lightweight Swarm-style Paper Board (`paperforge_paper_board`).
/// Exposes Tier 1 inventory (structure + objects), Tier 2 user signals, and
/// Tier 3 artifact *pointers only* (no prior AI prose pollution).
pub fn build_paper_board_native(vault: &Path, key: &str) -> Result<Value, String> {
    let vault_canon = crate::db_pool::canonical_path_cached(vault);
    let cache_key = (vault_canon.clone(), key.trim().to_string());
    let cur_epoch = crate::db_pool::cache_epoch();
    let cur_seq = crate::query_ops::read_state_seq(&vault_canon).0;
    {
        let mut guard = match paper_board_cache().lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        if let Some(hit) = guard.get(&cache_key) {
            if hit.epoch == cur_epoch
                && hit.state_seq == cur_seq
                && crate::db_pool::db_and_wal_fingerprint(&hit.db_path) == hit.db_fp
                && crate::db_pool::db_and_wal_fingerprint(&hit.embed_path) == hit.embed_fp
                && crate::db_pool::file_mtime_len_fast(&hit.cfg_path) == hit.cfg_fp
                && crate::db_pool::file_mtime_len_fast(&hit.json_path) == hit.json_fp
                && sidecar_stats_match(&hit.extra_stats)
            {
                return Ok(hit.value.clone());
            }
        }
    }

    let resolved = resolve_paper_native(vault, key)?;
    let embed_path = resolved
        .db_path
        .parent()
        .map(|d| d.join("embed.db"))
        .unwrap_or_else(|| PathBuf::from("embed.db"));
    let cfg_path = vault_canon.join(crate::config_ops::CONFIG_FILE);
    let json_path = resolved
        .db_path
        .parent()
        .map(|d| d.join("formal-library.json"))
        .unwrap_or_else(|| PathBuf::from("formal-library.json"));
    let db_fp = crate::db_pool::db_and_wal_fingerprint(&resolved.db_path);
    let embed_fp = crate::db_pool::db_and_wal_fingerprint(&embed_path);
    let cfg_fp = crate::db_pool::file_mtime_len_fast(&cfg_path);
    let json_fp = crate::db_pool::file_mtime_len_fast(&json_path);
    let extra_stats = board_sidecar_stats(
        &resolved.ocr_dir,
        resolved.ws_dir.as_deref(),
        resolved.pdf_path.as_deref(),
    );

    let board_val = crate::db_pool::with_readonly_db(&resolved.db_path, |conn| {
        build_paper_board_inner(vault, &resolved, Some(conn))
    })
    .unwrap_or_else(|| build_paper_board_inner(vault, &resolved, None));

    {
        let mut guard = match paper_board_cache().lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard.put(
            cache_key,
            CachedPaperBoard {
                epoch: cur_epoch,
                db_path: resolved.db_path.clone(),
                db_fp,
                embed_path,
                embed_fp,
                cfg_path,
                cfg_fp,
                json_path,
                json_fp,
                state_seq: cur_seq,
                extra_stats,
                value: board_val.clone(),
            },
        );
    }
    Ok(board_val)
}

fn build_paper_board_inner(
    vault: &Path,
    resolved: &ResolvedPaper,
    conn_ref: Option<&Connection>,
) -> Value {

    let validity = inspect_ocr_asset_validity(
        &resolved.ocr_dir,
        resolved.pdf_path.as_deref(),
        &resolved.ocr_status,
        true,
    );
    let derived_stale = validity.derived_stale || resolved.lineage_stale;
    let ocr_hash_mismatch = validity.usable
        && (validity.result_hash_pending
            || (!validity.published_ocr_hash.is_empty()
                && !resolved.manifest_ocr_hash.is_empty()
                && validity.published_ocr_hash != resolved.manifest_ocr_hash));
    let retrieval_current = validity.usable
        && resolved.body_units_count > 0
        && !ocr_hash_mismatch
        && !resolved.lineage_stale;

    let (has_blocks_structured, blocks_max_page) = if validity.usable {
        count_blocks_pages(&resolved.ocr_dir, validity.page_count)
    } else {
        (false, 0)
    };
    let fulltext_ready = validity.usable
        && (has_blocks_structured
            || crate::ocr_artifact::resolve_fulltext_md(&resolved.ocr_dir).is_some());

    let effective_body_cnt = if retrieval_current {
        resolved.body_units_count
    } else {
        0
    };
    let effective_obj_cnt = if retrieval_current {
        resolved.object_units_count
    } else {
        0
    };
    let effective_body_sem = validity.usable && retrieval_current && resolved.body_semantic_ready;
    let effective_obj_sem = validity.usable && retrieval_current && resolved.object_semantic_ready;
    let effective_semantic = validity.usable && retrieval_current && resolved.semantic_ready;
    let effective_sem_verified = effective_semantic && resolved.lineage_state == "current";
    let effective_compat_mode = if !validity.usable || ocr_hash_mismatch || resolved.lineage_stale {
        if resolved.vector_metadata_count > 0 || ocr_hash_mismatch || resolved.lineage_stale {
            "stale"
        } else {
            "missing"
        }
    } else if effective_sem_verified {
        "verified"
    } else if effective_semantic && resolved.lineage_state == "unverified" {
        "legacy_unverified"
    } else {
        "missing"
    };
    let effective_vec_cnt = if effective_semantic {
        resolved.valid_vector_count
    } else {
        0
    };
    let effective_val_b = if validity.usable && retrieval_current {
        resolved.valid_body_units
    } else {
        0
    };
    let effective_val_o = if validity.usable && retrieval_current {
        resolved.valid_object_units
    } else {
        0
    };
    // Freshly synced healthy `pdf_only` (`ocr_status == "pending"` / `""`) has no OCR dir
    // yet (`validity.state == "missing"`). NEVER misclassify it as `done_incomplete`/`needs_repair`!
    let missing_ocr_is_incomplete =
        validity.state == "missing" && is_ocr_claimed_complete(&resolved.ocr_status);
    let effective_ocr_status = if !validity.usable
        && (matches!(validity.state, "pdf_replaced" | "corrupt" | "stale")
            || missing_ocr_is_incomplete)
    {
        "done_incomplete"
    } else {
        resolved.ocr_status.as_str()
    };
    // Match Base: a recorded PDF with no readable file and no usable OCR
    // is not an actionable repair. Preserve metadata that recorded the PDF.
    let index_status = if resolved.has_pdf && resolved.pdf_path.is_none() && !has_blocks_structured
    {
        "no_pdf"
    } else {
        derive_index_status(
            resolved.has_pdf,
            effective_ocr_status,
            effective_body_cnt,
            effective_vec_cnt,
            has_blocks_structured,
        )
    };

    let structure_valid = validity.usable;
    let structure_tree = if structure_valid {
        load_compact_structure_tree(&resolved.ocr_dir, conn_ref, &resolved.zotero_key)
    } else {
        None
    };
    let tree_max_page = structure_tree
        .as_ref()
        .and_then(|t| t.get("nodes"))
        .and_then(|v| v.as_array())
        .and_then(|arr| {
            arr.iter()
                .filter_map(|n| n.get("page_span").and_then(|p| p.as_array()))
                .flatten()
                .filter_map(|v| v.as_i64())
                .max()
        })
        .unwrap_or(0);
    let page_count = if structure_valid {
        blocks_max_page.max(tree_max_page)
    } else {
        0
    };
    let objects = if structure_valid {
        load_object_catalog_with_vault(&resolved.ocr_dir, Some(vault))
    } else {
        Vec::new()
    };

    let all_anns =
        load_annotations_native(resolved.ws_dir.as_deref(), conn_ref, &resolved.zotero_key);
    let mut user_questions: Vec<Value> = Vec::new();
    let mut user_highlights: Vec<Value> = Vec::new();
    let mut agent_pointers: Vec<Value> = Vec::new();
    let mut agent_lenses: BTreeSet<String> = BTreeSet::new();

    for ann in &all_anns {
        let author = ann.get("author").and_then(|v| v.as_str()).unwrap_or("user");
        let aid = ann.get("ann_id").and_then(|v| v.as_str()).unwrap_or("");
        let page = ann.get("page").and_then(|v| v.as_i64()).unwrap_or(1);
        let sec = ann
            .get("section_path")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if author == "agent" {
            let lens = ann.get("lens").and_then(|v| v.as_str()).unwrap_or("");
            if !lens.is_empty() {
                agent_lenses.insert(lens.to_string());
            }
            let vstat = ann
                .get("style")
                .and_then(|s| s.get("verification_status"))
                .and_then(|v| v.as_str())
                .unwrap_or("exact");
            agent_pointers.push(json!({
                "ann_id": aid,
                "page": page,
                "kind": ann.get("kind").and_then(|v| v.as_str()).unwrap_or("highlight"),
                "lens": lens,
                "color": ann.get("color").and_then(|v| v.as_str()).unwrap_or("purple"),
                "section_path": sec,
                "verification_status": vstat,
            }));
        } else {
            let intent = ann
                .get("intent")
                .and_then(|v| v.as_str())
                .unwrap_or("general");
            let item = json!({
                "ann_id": aid,
                "page": page,
                "kind": ann.get("kind").and_then(|v| v.as_str()).unwrap_or("highlight"),
                "color": ann.get("color").and_then(|v| v.as_str()).unwrap_or("yellow"),
                "intent": intent,
                "section_path": sec,
                "exact_text": truncate_chars(ann.get("exact_text").and_then(|v| v.as_str()).unwrap_or(""), 160),
                "comment": truncate_chars(ann.get("comment").and_then(|v| v.as_str()).unwrap_or(""), 180),
            });
            if intent == "question" {
                user_questions.push(item);
            } else {
                user_highlights.push(item);
            }
        }
    }
    let user_highlight_count = user_highlights.len();
    user_highlights.truncate(15);

    let card = load_memory_card_native(resolved.ws_dir.as_deref(), conn_ref, &resolved.zotero_key);
    let facet_pointers: Vec<Value> = card
        .get("facets")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .map(|f| {
                    let content_len = f
                        .get("content")
                        .and_then(|v| v.as_str())
                        .map(|s| s.chars().count())
                        .unwrap_or(0);
                    json!({
                        "facet": f.get("facet").cloned().unwrap_or(Value::Null),
                        "label": f.get("label").cloned().unwrap_or(Value::Null),
                        "revision": f.get("revision").cloned().unwrap_or(json!(1)),
                        "updated_at": f.get("updated_at").cloned().unwrap_or(json!("")),
                        "char_len": content_len,
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    let reading_logs = load_reading_log_native(conn_ref, &resolved.zotero_key);
    let rlog_pointers: Vec<Value> = reading_logs
        .iter()
        .take(20)
        .map(|rl| {
            json!({
                "id": rl.get("id").cloned().unwrap_or(json!("")),
                "section": rl.get("section").cloned().unwrap_or(json!("")),
                "created_at": rl.get("created_at").cloned().unwrap_or(json!("")),
                "verified": rl.get("verified").cloned().unwrap_or(json!(false)),
                "usage_preview": truncate_chars(rl.get("usage").and_then(|v| v.as_str()).unwrap_or(""), 80),
            })
        })
        .collect();

    let ocr_upgrade = crate::ocr_upgrade_eval::evaluate_paper_for_board(
        conn_ref,
        &resolved.zotero_key,
        &resolved.ocr_dir,
        Some(vault),
    );

    json!({
        "native_rust": true,
        "paper": {
            "zotero_key": resolved.zotero_key,
            "citation_key": resolved.citation_key,
            "title": resolved.title,
            "first_author": resolved.first_author,
            "year": resolved.year,
            "journal": resolved.journal,
            "domain": resolved.domain,
            "has_pdf": resolved.has_pdf,
            "index_status": index_status,
            "ocr_status": resolved.ocr_status,
            "deep_reading_status": resolved.deep_reading_status,
            "main_note_path": resolved.main_note_path,
        },
        "tier1_inventory": {
            "authority": "primary_source",
            "index_status": index_status,
            "derived_stale": derived_stale,
            "structure_valid": structure_valid,
            "ocr_asset_state": validity.state,
            "page_count": page_count,
            "blocks_ready": has_blocks_structured,
            "fulltext_ready": fulltext_ready,
            "body_units_count": effective_body_cnt,
            "expected_unit_count": effective_body_cnt,
            "expected_object_count": effective_obj_cnt,
            "vector_metadata_count": resolved.vector_metadata_count,
            "valid_body_units": effective_val_b,
            "valid_object_units": effective_val_o,
            "valid_vector_count": effective_vec_cnt,
            "body_semantic_ready": effective_body_sem,
            "object_semantic_ready": effective_obj_sem,
            "semantic_ready": effective_semantic,
            "semantic_verified": effective_sem_verified,
            "semantic_compatibility_mode": effective_compat_mode,
            "lineage_state": resolved.lineage_state,
            "vector_identity": resolved.vector_identity,
            "index_generation": resolved.index_generation,
            "structure_tree": structure_tree,
            "objects": objects,
            "ocr_upgrade": ocr_upgrade,
            "read_hint": "Call paperforge_read_paper(paper_key, pages=...) for [p.N·anchor_id] text or paperforge_view_pdf(paper_key, object_id/page) for visual inspection.",
        },
        "tier2_user_signals": {
            "authority": "user_intent",
            "question_count": user_questions.len(),
            "questions": user_questions,
            "highlight_count": user_highlight_count,
            "recent_highlights": user_highlights,
        },
        "tier3_artifact_pointers": {
            "authority": "secondary_cache_unverified",
            "agent_annotations": {
                "count": agent_pointers.len(),
                "lenses": agent_lenses.into_iter().collect::<Vec<_>>(),
                "items": agent_pointers,
            },
            "living_memory": {
                "updated_at": card.get("updated_at").cloned().unwrap_or(json!("")),
                "facet_count": facet_pointers.len(),
                "facets": facet_pointers,
            },
            "reading_log": {
                "count": reading_logs.len(),
                "entries": rlog_pointers,
            },
            "pull_hint": "Historical AI notes and logs are folded here to prevent anchoring bias. Use paperforge_pull(paper_key, kind='memory'|'annotations'|'reading_log', ids=[...]) only if needed.",
        },
    })
}

/// 2. Pull-by-ID endpoint (`paperforge_pull`) for lazy artifact hydration.
pub fn pull_paper_artifacts_native(
    vault: &Path,
    key: &str,
    kind: &str,
    ids: &[String],
    author_filter: Option<&str>,
    lens_filter: Option<&str>,
    page_filter: Option<i64>,
) -> Result<Value, String> {
    let resolved = resolve_paper_native(vault, key)?;
    crate::db_pool::with_readonly_db(&resolved.db_path, |conn| {
        pull_paper_artifacts_inner(
            vault,
            &resolved,
            Some(conn),
            kind,
            ids,
            author_filter,
            lens_filter,
            page_filter,
        )
    })
    .unwrap_or_else(|| {
        pull_paper_artifacts_inner(
            vault,
            &resolved,
            None,
            kind,
            ids,
            author_filter,
            lens_filter,
            page_filter,
        )
    })
}

#[allow(clippy::too_many_arguments)]
fn pull_paper_artifacts_inner(
    vault: &Path,
    resolved: &ResolvedPaper,
    conn_ref: Option<&Connection>,
    kind: &str,
    ids: &[String],
    author_filter: Option<&str>,
    lens_filter: Option<&str>,
    page_filter: Option<i64>,
) -> Result<Value, String> {
    let id_set: BTreeSet<String> = ids
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();

    match kind {
        "memory" => {
            let card =
                load_memory_card_native(resolved.ws_dir.as_deref(), conn_ref, &resolved.zotero_key);
            let facets: Vec<Value> = card
                .get("facets")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter(|f| {
                            id_set.is_empty()
                                || f.get("facet")
                                    .and_then(|v| v.as_str())
                                    .is_some_and(|s| id_set.contains(s))
                        })
                        .cloned()
                        .collect()
                })
                .unwrap_or_default();
            Ok(json!({
                "native_rust": true,
                "paper_key": resolved.zotero_key,
                "kind": "memory",
                "count": facets.len(),
                "items": facets,
            }))
        }
        "annotations" => {
            let all =
                load_annotations_native(resolved.ws_dir.as_deref(), conn_ref, &resolved.zotero_key);
            let af = author_filter.map(str::trim).filter(|s| !s.is_empty());
            let lf = lens_filter.map(str::trim).filter(|s| !s.is_empty());
            let items: Vec<Value> = all
                .into_iter()
                .filter(|a| {
                    if !id_set.is_empty() {
                        let aid = a.get("ann_id").and_then(|v| v.as_str()).unwrap_or("");
                        if !id_set.contains(aid) {
                            return false;
                        }
                    }
                    if let Some(auth) = af {
                        if a.get("author").and_then(|v| v.as_str()).unwrap_or("user") != auth {
                            return false;
                        }
                    }
                    if let Some(lens) = lf {
                        if a.get("lens").and_then(|v| v.as_str()).unwrap_or("") != lens {
                            return false;
                        }
                    }
                    if let Some(pg) = page_filter {
                        if a.get("page").and_then(|v| v.as_i64()).unwrap_or(0) != pg {
                            return false;
                        }
                    }
                    true
                })
                .collect();
            Ok(json!({
                "native_rust": true,
                "paper_key": resolved.zotero_key,
                "kind": "annotations",
                "count": items.len(),
                "items": items,
            }))
        }
        "reading_log" => {
            let logs = load_reading_log_native(conn_ref, &resolved.zotero_key);
            let items: Vec<Value> = logs
                .into_iter()
                .filter(|rl| {
                    id_set.is_empty()
                        || rl
                            .get("id")
                            .and_then(|v| v.as_str())
                            .is_some_and(|s| id_set.contains(s))
                })
                .collect();
            Ok(json!({
                "native_rust": true,
                "paper_key": resolved.zotero_key,
                "kind": "reading_log",
                "count": items.len(),
                "items": items,
            }))
        }
        "structure" => {
            let validity = inspect_ocr_asset_validity(
                &resolved.ocr_dir,
                resolved.pdf_path.as_deref(),
                &resolved.ocr_status,
                true,
            );
            if !validity.usable {
                return Ok(json!({
                    "native_rust": true,
                    "paper_key": resolved.zotero_key,
                    "kind": "structure",
                    "version": "",
                    "structure_valid": false,
                    "ocr_asset_state": validity.state,
                    "count": 0,
                    "items": [],
                }));
            }
            let tree =
                load_compact_structure_tree(&resolved.ocr_dir, conn_ref, &resolved.zotero_key);
            let nodes: Vec<Value> = tree
                .as_ref()
                .and_then(|t| t.get("nodes"))
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter(|n| {
                            if !id_set.is_empty() {
                                let nid = n.get("node_id").and_then(|v| v.as_str()).unwrap_or("");
                                if !id_set.contains(nid) {
                                    return false;
                                }
                            }
                            if let Some(pg) = page_filter {
                                let spans = n
                                    .get("page_span")
                                    .and_then(|v| v.as_array())
                                    .map(|a| {
                                        a.iter().filter_map(|x| x.as_i64()).collect::<Vec<_>>()
                                    })
                                    .unwrap_or_default();
                                if !spans.is_empty() && !spans.contains(&pg) {
                                    let min_p = spans.iter().copied().min().unwrap_or(pg);
                                    let max_p = spans.iter().copied().max().unwrap_or(pg);
                                    if pg < min_p || pg > max_p {
                                        return false;
                                    }
                                }
                            }
                            true
                        })
                        .cloned()
                        .collect()
                })
                .unwrap_or_default();
            Ok(json!({
                "native_rust": true,
                "paper_key": resolved.zotero_key,
                "kind": "structure",
                "version": tree.as_ref().and_then(|t| t.get("version")).cloned().unwrap_or(json!("")),
                "structure_valid": true,
                "ocr_asset_state": validity.state,
                "count": nodes.len(),
                "items": nodes,
            }))
        }
        "objects" => {
            let validity = inspect_ocr_asset_validity(
                &resolved.ocr_dir,
                resolved.pdf_path.as_deref(),
                &resolved.ocr_status,
                true,
            );
            if !validity.usable {
                return Ok(json!({
                    "native_rust": true,
                    "paper_key": resolved.zotero_key,
                    "kind": "objects",
                    "structure_valid": false,
                    "ocr_asset_state": validity.state,
                    "count": 0,
                    "items": [],
                }));
            }
            let objs = load_object_catalog_with_vault(&resolved.ocr_dir, Some(vault));
            let items: Vec<Value> = objs
                .into_iter()
                .filter(|o| {
                    if !id_set.is_empty() {
                        let oid = o.get("id").and_then(|v| v.as_str()).unwrap_or("");
                        if !id_set.contains(oid) {
                            return false;
                        }
                    }
                    if let Some(pg) = page_filter {
                        if o.get("page").and_then(|v| v.as_i64()).unwrap_or(0) != pg {
                            return false;
                        }
                    }
                    true
                })
                .collect();
            Ok(json!({
                "native_rust": true,
                "paper_key": resolved.zotero_key,
                "kind": "objects",
                "structure_valid": true,
                "ocr_asset_state": validity.state,
                "count": items.len(),
                "items": items,
            }))
        }
        other => Err(format!("Unsupported pull kind: {other}")),
    }
}

fn parse_page_spec_strict(spec: &str, page_count: i64) -> Result<Vec<i64>, String> {
    if page_count <= 0 {
        return Ok(Vec::new());
    }
    let raw = spec.trim();
    if raw.is_empty() || raw.eq_ignore_ascii_case("all") {
        return Ok((1..=page_count).collect());
    }
    let mut pages: Vec<i64> = Vec::new();
    let mut seen: BTreeSet<i64> = BTreeSet::new();
    for part in raw.split(',') {
        let token = part.trim();
        if token.is_empty() {
            continue;
        }
        if let Some((a_s, b_s)) = token.split_once('-') {
            let a_t = a_s.trim();
            let b_t = b_s.trim();
            if a_t.is_empty()
                || b_t.is_empty()
                || !a_t.bytes().all(|b| b.is_ascii_digit())
                || !b_t.bytes().all(|b| b.is_ascii_digit())
            {
                return Err(format!("Invalid --pages range: '{token}'"));
            }
            let start: i64 = a_t
                .parse()
                .map_err(|_| format!("Invalid --pages range: '{token}'"))?;
            let end: i64 = b_t
                .parse()
                .map_err(|_| format!("Invalid --pages range: '{token}'"))?;
            if start < 1 || end < start {
                return Err(format!("Invalid --pages range: '{token}'"));
            }
            if start > page_count {
                return Err(format!(
                    "Requested page {start} exceeds page_count={page_count}"
                ));
            }
            let clamped_end = end.min(page_count);
            for p in start..=clamped_end {
                if seen.insert(p) {
                    pages.push(p);
                }
            }
        } else {
            if !token.bytes().all(|b| b.is_ascii_digit()) {
                return Err(format!("Invalid --pages value: '{token}'"));
            }
            let p: i64 = token
                .parse()
                .map_err(|_| format!("Invalid --pages value: '{token}'"))?;
            if p < 1 || p > page_count {
                return Err(format!("Requested page {p} out of range (1..{page_count})"));
            }
            if seen.insert(p) {
                pages.push(p);
            }
        }
    }
    if pages.is_empty() {
        return Err(format!("Invalid empty --pages specification: '{spec}'"));
    }
    Ok(pages)
}

fn split_fulltext_pages(raw: &str) -> BTreeMap<i64, String> {
    let mut buckets: BTreeMap<i64, Vec<&str>> = BTreeMap::new();
    let mut current: Option<i64> = None;
    for line in raw.lines() {
        let trimmed = line.trim();
        if let Some(inner) = trimmed
            .strip_prefix("<!--")
            .and_then(|s| s.strip_suffix("-->"))
        {
            let parts: Vec<&str> = inner.split_whitespace().collect();
            if parts.len() == 2 && parts[0].eq_ignore_ascii_case("page") {
                if let Ok(p) = parts[1].parse::<i64>() {
                    current = Some(p);
                    buckets.entry(p).or_default();
                    continue;
                }
            }
        }
        if let Some(p) = current {
            if let Some(v) = buckets.get_mut(&p) {
                v.push(line);
            }
        }
    }
    buckets
        .into_iter()
        .map(|(p, lines)| (p, lines.join("\n").trim().to_string()))
        .collect()
}

fn filter_markdown_section(raw: &str, section_query: &str) -> String {
    let q = section_query.trim().to_ascii_lowercase();
    if q.is_empty() {
        return raw.to_string();
    }
    let lines: Vec<&str> = raw.lines().collect();
    let mut start_idx: Option<usize> = None;
    let mut start_level: usize = 7;
    for (idx, line) in lines.iter().enumerate() {
        let stripped = line.trim_start();
        if stripped.starts_with('#') {
            let hashes = stripped.bytes().take_while(|&b| b == b'#').count();
            let heading = stripped[hashes..].trim().to_ascii_lowercase();
            if heading.contains(&q) {
                start_idx = Some(idx);
                start_level = hashes;
                break;
            }
        }
    }
    let Some(sidx) = start_idx else {
        return String::new();
    };
    let mut out = vec![lines[sidx]];
    for line in &lines[(sidx + 1)..] {
        let stripped = line.trim_start();
        if stripped.starts_with('#') {
            let hashes = stripped.bytes().take_while(|&b| b == b'#').count();
            if hashes <= start_level {
                break;
            }
        }
        out.push(line);
    }
    out.join("\n").trim().to_string()
}

fn format_block_text_for_read(blk: &Value) -> String {
    let raw = blk.get("text").and_then(|v| v.as_str()).unwrap_or("");
    let role = blk
        .get("role")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if matches!(
        role.as_str(),
        "table" | "formula" | "equation" | "display_formula" | "code" | "table_body"
    ) {
        raw.trim().to_string()
    } else {
        raw.split_whitespace().collect::<Vec<_>>().join(" ")
    }
}

/// 3. Native Rust fast-path for `read` when OCR `blocks.structured.jsonl` / `fulltext.md` is valid.
/// Returns `None` if `source == "pdf"` or assets are missing/corrupt/stale (delegating to Python).
pub fn try_read_indexed_paper_native(
    vault: &Path,
    key: &str,
    pages_spec: &str,
    section: &str,
    max_chars: usize,
    source: &str,
    with_anchors: bool,
) -> Option<Result<Value, String>> {
    let requested_pdf = source.eq_ignore_ascii_case("pdf");
    let resolved = match resolve_paper_native(vault, key) {
        Ok(r) => r,
        Err(e) => return Some(Err(e)),
    };
    let validity = inspect_ocr_asset_validity(
        &resolved.ocr_dir,
        resolved.pdf_path.as_deref(),
        &resolved.ocr_status,
        true,
    );
    // Allow plain fulltext reads (`!with_anchors`) for legacy 1.5.11 migrated OCR
    // bundles that have `fulltext.md` (with or without `meta.json` / derived
    // structure tree), while staying fail-closed on corrupt or pdf-replaced assets.
    let allow_plain_fulltext_fallback = !with_anchors
        && !matches!(validity.state, "corrupt" | "pdf_replaced")
        && crate::ocr_artifact::resolve_fulltext_md(&resolved.ocr_dir).is_some();
    if !validity.usable && !allow_plain_fulltext_fallback {
        return None;
    }

    if !with_anchors {
        let Some(chosen_ft) = crate::ocr_artifact::resolve_fulltext_md(&resolved.ocr_dir) else {
            return None;
        };
        let Ok(raw_ft_raw) = fs::read_to_string(&chosen_ft) else {
            return None;
        };
        let raw_ft = raw_ft_raw.replace("\r\n", "\n");
        let marked_pages = split_fulltext_pages(&raw_ft);
        let (page_count, pages_returned, mut content) = if !marked_pages.is_empty() {
            let pc = *marked_pages.keys().max().unwrap_or(&1);
            if !pages_spec.trim().is_empty() {
                let target_pages = match parse_page_spec_strict(pages_spec, pc) {
                    Ok(p) => p,
                    Err(e) => return Some(Err(e)),
                };
                let mut chunks: Vec<String> = Vec::new();
                let mut ret: Vec<i64> = Vec::new();
                for p in target_pages {
                    if let Some(body) = marked_pages.get(&p) {
                        chunks.push(format!("--- Page {p} ---\n{body}"));
                        ret.push(p);
                    }
                }
                (pc, ret, chunks.join("\n\n"))
            } else {
                let ret: Vec<i64> = marked_pages.keys().copied().collect();
                (pc, ret, raw_ft)
            }
        } else {
            let pc = validity.page_count.max(1);
            let ret = if !pages_spec.trim().is_empty() {
                match parse_page_spec_strict(pages_spec, pc) {
                    Ok(p) => p,
                    Err(e) => return Some(Err(e)),
                }
            } else {
                vec![1]
            };
            (pc, ret, raw_ft)
        };

        if !section.trim().is_empty() {
            content = filter_markdown_section(&content, section);
        }

        let mut truncated = false;
        if max_chars > 0 && content.chars().count() > max_chars {
            content = truncate_chars(&content, max_chars);
            truncated = true;
        }
        let mut payload = json!({
            "paper_key": resolved.zotero_key,
            "source": "ocr_fulltext",
            "page_count": page_count,
            "pages_returned": pages_returned,
            "content": content,
            "truncated": truncated,
            "native_rust": true,
        });
        if requested_pdf {
            if let Some(obj) = payload.as_object_mut() {
                obj.insert("requested_source".into(), json!("pdf"));
            }
        }
        return Some(Ok(payload));
    }

    let Some(sb_path) = crate::ocr_artifact::resolve_structured_blocks(&resolved.ocr_dir) else {
        return None;
    };
    let Ok(raw) = fs::read_to_string(&sb_path) else {
        return None;
    };
    let mut blocks: Vec<Value> = Vec::new();
    let mut total_pages: i64 = 0;
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        // Fail closed on corrupt JSONL lines (never silently drop content).
        let Ok(blk) = serde_json::from_str::<Value>(trimmed) else {
            return None;
        };
        if !blk.is_object() {
            return None;
        }
        let pno = blk.get("page").and_then(|v| v.as_i64()).unwrap_or(1);
        if pno > total_pages {
            total_pages = pno;
        }
        if blk
            .get("text")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("")
            .is_empty()
        {
            continue;
        }
        blocks.push(blk);
    }
    if blocks.is_empty() {
        return None;
    }
    let page_count = total_pages.max(validity.page_count).max(1);
    let target_pages = match parse_page_spec_strict(pages_spec, page_count) {
        Ok(p) => p,
        Err(e) => return Some(Err(e)),
    };
    let page_set: BTreeSet<i64> = target_pages.iter().copied().collect();
    let sec_low = section.trim().to_ascii_lowercase();

    let mut lines: Vec<String> = Vec::new();
    let mut current_page: Option<i64> = None;
    let mut pages_returned_set: BTreeSet<i64> = BTreeSet::new();

    for blk in &blocks {
        let pno = blk.get("page").and_then(|v| v.as_i64()).unwrap_or(1);
        if !page_set.contains(&pno) {
            continue;
        }
        let sec_path = blk
            .get("section_path")
            .or_else(|| blk.get("section_title"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let txt = format_block_text_for_read(blk);
        if txt.is_empty() {
            continue;
        }
        let role = blk
            .get("role")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        let is_heading = matches!(role.as_str(), "heading" | "section_header" | "title");
        if !sec_low.is_empty()
            && !sec_path.to_ascii_lowercase().contains(&sec_low)
            && !(is_heading && txt.to_ascii_lowercase().contains(&sec_low))
        {
            continue;
        }
        if current_page != Some(pno) {
            current_page = Some(pno);
            lines.push(format!("--- Page {pno} ---"));
        }
        pages_returned_set.insert(pno);
        let aid = canonical_block_anchor_id(blk, pno);
        let sec_tag = if sec_path.is_empty() {
            String::new()
        } else {
            format!(" ({sec_path})")
        };
        lines.push(format!("[p.{pno}·{aid}]{sec_tag} {txt}"));
    }

    let mut content = lines.join("\n");
    let mut truncated = false;
    if max_chars > 0 && content.chars().count() > max_chars {
        content = truncate_chars(&content, max_chars);
        truncated = true;
    }

    let pages_returned: Vec<i64> = if pages_returned_set.is_empty() {
        target_pages
    } else {
        pages_returned_set.into_iter().collect()
    };
    let objects = load_object_catalog_with_vault(&resolved.ocr_dir, Some(vault));

    let mut payload = json!({
        "paper_key": resolved.zotero_key,
        "source": "ocr_fulltext",
        "page_count": page_count,
        "pages_returned": pages_returned,
        "content": content,
        "truncated": truncated,
        "native_rust": true,
    });
    if let Some(obj) = payload.as_object_mut() {
        obj.insert("reading_mode".into(), json!("ocr_structured"));
        obj.insert(
            "reading_note".into(),
            json!(
                "Structured OCR mode: cite [p.N·anchor_id] directly in `paperforge_annotate_batch` or call `paperforge_view_pdf` for original figure/table visuals."
            ),
        );
        obj.insert("objects".into(), json!(objects));
        if requested_pdf {
            obj.insert("requested_source".into(), json!("pdf"));
        }
    }
    Some(Ok(payload))
}

fn tokenize_fts_terms(q: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut cur = String::new();
    for ch in q.chars() {
        if ch.is_alphanumeric() || ch == '_' || ('\u{4e00}'..='\u{9fff}').contains(&ch) {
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

fn build_rust_bm25_match_json(
    unit_id: String,
    paper_id: String,
    section_path: String,
    text: String,
    page_span: Value,
    title: String,
    citation_key: String,
    domain: String,
    score: f64,
    source: &str,
) -> Value {
    let page = page_span
        .as_array()
        .and_then(|arr| arr.first())
        .and_then(|v| v.as_i64())
        .filter(|&p| p >= 1);
    let (anchor_status, grounding_status, localization_tier) = if let Some(p) = page {
        (
            json!({
                "status": "page_fallback",
                "page": p,
                "rects": [],
                "grounding_tier": "page_fallback",
                "anchor_id": "",
                "confidence": 0.0,
            }),
            "page_fallback",
            "L2_page",
        )
    } else if !section_path.trim().is_empty() {
        (
            json!({
                "status": "unresolved",
                "page": Value::Null,
                "rects": [],
                "grounding_tier": "unresolved",
                "anchor_id": "",
                "confidence": 0.0,
            }),
            "section_only",
            "L1_section",
        )
    } else {
        (
            json!({
                "status": "unresolved",
                "page": Value::Null,
                "rects": [],
                "grounding_tier": "unresolved",
                "anchor_id": "",
                "confidence": 0.0,
            }),
            "unresolved",
            "L0_unresolved",
        )
    };
    let structure_status = if !section_path.trim().is_empty() {
        "resolved"
    } else if !text.trim().is_empty() {
        "sectionless"
    } else {
        "unresolved"
    };
    let rounded = (score * 10000.0).round() / 10000.0;
    json!({
        "unit_id": unit_id,
        "paper_id": paper_id,
        "zotero_key": paper_id,
        "evidence_type": "body",
        "section_path": section_path,
        "text": text,
        "page_span": page_span,
        "source_block_ids": [],
        "pdf_anchor": anchor_status,
        "status": {
            "structure_status": structure_status,
            "asset_status": "not_applicable",
            "grounding_status": grounding_status,
            "localization_tier": localization_tier,
            "quality_hints": [],
        },
        "title": title,
        "citation_key": citation_key,
        "domain": domain,
        "score": rounded,
        "bm25_score": rounded,
        "vec_score": 0.0,
        "source": source,
    })
}

fn run_body_fts_query(
    conn: &Connection,
    fts_expr: &str,
    paper_id: Option<&str>,
    domain: Option<&str>,
    org_folder_ids: Option<&[String]>,
    limit: usize,
) -> Option<Vec<Value>> {
    if let Some(fids) = org_folder_ids {
        if fids.is_empty() {
            return Some(Vec::new());
        }
    }
    let mut sql = String::from(
        "SELECT b.unit_id, b.paper_id, b.section_path, b.unit_text, b.page_span_json, \
         COALESCE(p.title,''), COALESCE(p.citation_key,''), COALESCE(p.domain,''), \
         (-bm25(body_units_fts)) AS score \
         FROM body_units_fts f \
         JOIN body_units b ON b.rowid = f.rowid \
         LEFT JOIN papers p ON p.zotero_key = b.paper_id \
         WHERE body_units_fts MATCH ?1 AND b.indexable = 1 \
         AND LOWER(COALESCE(p.ocr_status,'')) NOT IN ('failed','error','done_incomplete')",
    );
    let mut params: Vec<SqlValue> = vec![SqlValue::from(fts_expr.to_string())];
    let mut next_idx = 2;
    if let Some(pk) = paper_id.filter(|s| !s.is_empty()) {
        sql.push_str(&format!(" AND b.paper_id = ?{next_idx}"));
        params.push(SqlValue::from(pk.to_string()));
        next_idx += 1;
    }
    if let Some(dom) = domain.filter(|s| !s.is_empty()) {
        sql.push_str(&format!(
            " AND LOWER(COALESCE(p.domain,'')) = LOWER(?{next_idx})"
        ));
        params.push(SqlValue::from(dom.to_string()));
        next_idx += 1;
    }
    if let Some(fids) = org_folder_ids {
        let mut placeholders = Vec::with_capacity(fids.len());
        for fid in fids {
            placeholders.push(format!("?{next_idx}"));
            params.push(SqlValue::from(fid.clone()));
            next_idx += 1;
        }
        sql.push_str(&format!(
            " AND EXISTS (SELECT 1 FROM org_memberships om JOIN org_folders ofld ON ofld.id = om.folder_id \
             WHERE om.paper_key = b.paper_id AND om.folder_id IN ({}))",
            placeholders.join(",")
        ));
    }
    sql.push_str(&format!(" ORDER BY rank LIMIT ?{next_idx}"));
    params.push(SqlValue::from(limit as i64));

    let mut st = conn.prepare(&sql).ok()?;
    let rows = st
        .query_map(params_from_iter(params), |r| {
            let page_raw = r.get::<_, String>(4).unwrap_or_else(|_| "[]".into());
            let page_span: Value = serde_json::from_str(&page_raw).unwrap_or_else(|_| json!([]));
            let score = r.get::<_, f64>(8).unwrap_or(0.0).max(0.0);
            Ok(build_rust_bm25_match_json(
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                page_span,
                r.get::<_, String>(5)?,
                r.get::<_, String>(6)?,
                r.get::<_, String>(7)?,
                score,
                "deep_bm25",
            ))
        })
        .ok()?;
    Some(rows.flatten().collect())
}

fn run_body_like_query(
    conn: &Connection,
    query: &str,
    paper_id: Option<&str>,
    domain: Option<&str>,
    org_folder_ids: Option<&[String]>,
    limit: usize,
) -> Vec<Value> {
    if let Some(fids) = org_folder_ids {
        if fids.is_empty() {
            return Vec::new();
        }
    }
    let mut tokens = tokenize_fts_terms(query);
    if tokens.is_empty() && !query.trim().is_empty() {
        tokens.push(query.trim().to_string());
    }
    if tokens.is_empty() {
        return Vec::new();
    }
    let mut sql = String::from(
        "SELECT b.unit_id, b.paper_id, b.section_path, b.unit_text, b.page_span_json, \
         COALESCE(p.title,''), COALESCE(p.citation_key,''), COALESCE(p.domain,'') \
         FROM body_units b \
         LEFT JOIN papers p ON p.zotero_key = b.paper_id \
         WHERE b.indexable = 1 \
         AND LOWER(COALESCE(p.ocr_status,'')) NOT IN ('failed','error','done_incomplete')",
    );
    let mut params: Vec<SqlValue> = Vec::new();
    let mut idx = 1;
    for tok in tokens.iter().take(6) {
        let escaped = tok
            .replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_");
        sql.push_str(&format!(
            " AND (b.unit_text LIKE ?{idx} ESCAPE '\\' OR b.section_path LIKE ?{idx} ESCAPE '\\')"
        ));
        params.push(SqlValue::from(format!("%{escaped}%")));
        idx += 1;
    }
    if let Some(pk) = paper_id.filter(|s| !s.is_empty()) {
        sql.push_str(&format!(" AND b.paper_id = ?{idx}"));
        params.push(SqlValue::from(pk.to_string()));
        idx += 1;
    }
    if let Some(dom) = domain.filter(|s| !s.is_empty()) {
        sql.push_str(&format!(
            " AND LOWER(COALESCE(p.domain,'')) = LOWER(?{idx})"
        ));
        params.push(SqlValue::from(dom.to_string()));
        idx += 1;
    }
    if let Some(fids) = org_folder_ids {
        let mut placeholders = Vec::with_capacity(fids.len());
        for fid in fids {
            placeholders.push(format!("?{idx}"));
            params.push(SqlValue::from(fid.clone()));
            idx += 1;
        }
        sql.push_str(&format!(
            " AND EXISTS (SELECT 1 FROM org_memberships om JOIN org_folders ofld ON ofld.id = om.folder_id \
             WHERE om.paper_key = b.paper_id AND om.folder_id IN ({}))",
            placeholders.join(",")
        ));
    }
    sql.push_str(&format!(" LIMIT ?{idx}"));
    params.push(SqlValue::from(limit as i64));

    let Ok(mut st) = conn.prepare(&sql) else {
        return Vec::new();
    };
    let Ok(rows) = st.query_map(params_from_iter(params), |r| {
        let page_raw = r.get::<_, String>(4).unwrap_or_else(|_| "[]".into());
        let page_span: Value = serde_json::from_str(&page_raw).unwrap_or_else(|_| json!([]));
        Ok(build_rust_bm25_match_json(
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
            page_span,
            r.get::<_, String>(5)?,
            r.get::<_, String>(6)?,
            r.get::<_, String>(7)?,
            0.5,
            "deep_like",
        ))
    }) else {
        return Vec::new();
    };
    rows.flatten().collect()
}

fn is_paper_retrieval_usable(
    conn: &Connection,
    vault_root: &Path,
    ocr_root: &Path,
    paper_id: &str,
) -> (bool, &'static str) {
    let cols = table_columns(conn, "papers");
    let has_c = |name: &str| cols.iter().any(|c| c == name);
    let sel = |name: &str| -> String {
        if has_c(name) {
            format!("COALESCE(CAST({name} AS TEXT), '')")
        } else {
            "''".to_string()
        }
    };
    let sql = format!(
        "SELECT {}, {}, {}, {} FROM papers WHERE zotero_key = ?1 LIMIT 1",
        sel("ocr_status"),
        sel("pdf_path"),
        sel("paper_root"),
        sel("fulltext_path"),
    );
    let (ocr_status, raw_pdf_path, paper_root, fulltext_path) = conn
        .query_row(&sql, [paper_id], |r| {
            Ok((
                r.get::<_, String>(0).unwrap_or_default(),
                r.get::<_, String>(1).unwrap_or_default(),
                r.get::<_, String>(2).unwrap_or_default(),
                r.get::<_, String>(3).unwrap_or_default(),
            ))
        })
        .unwrap_or_default();

    let db_st = ocr_status.trim().to_ascii_lowercase();
    if matches!(db_st.as_str(), "failed" | "error" | "done_incomplete") {
        return (false, "stale");
    }

    let mut manifest_ret_id = String::new();
    let mut manifest_ocr_hash = String::new();
    if table_exists(conn, "meta") {
        if let Ok(raw_m) = conn.query_row(
            "SELECT value FROM meta WHERE key = ?1",
            [format!("manifest:{paper_id}")],
            |r| r.get::<_, String>(0),
        ) {
            if let Ok(mv) = serde_json::from_str::<Value>(&raw_m) {
                manifest_ret_id = mv
                    .get("retrieval_identity")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                manifest_ocr_hash = mv
                    .get("ocr_result_hash")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
            }
        }
    }
    if table_exists(conn, "lineage") {
        if let Ok(df) = conn.query_row(
            "SELECT COALESCE(derived_from,'') FROM lineage WHERE paper_id = ?1 AND layer = 'vector'",
            [paper_id],
            |r| r.get::<_, String>(0),
        ) {
            if !df.is_empty()
                && df != "legacy-fulltext-v1"
                && !manifest_ret_id.is_empty()
                && df != manifest_ret_id
            {
                return (false, "stale");
            }
        }
    }

    let paper_ocr_dir = ocr_root.join(paper_id);
    if paper_ocr_dir.is_dir() {
        let ws_dir = resolve_ws_dir(vault_root, &paper_root);
        let pdf_path =
            resolve_pdf_path_for_paper(vault_root, &raw_pdf_path, ws_dir.as_deref(), paper_id);
        let validity =
            inspect_ocr_asset_validity(&paper_ocr_dir, pdf_path.as_deref(), &ocr_status, true);
        if !validity.usable {
            return (false, validity.state);
        }
        if validity.result_hash_pending
            || (!validity.published_ocr_hash.is_empty()
                && !manifest_ocr_hash.is_empty()
                && validity.published_ocr_hash != manifest_ocr_hash)
        {
            return (false, "stale");
        }
        return (true, validity.state);
    }

    if !fulltext_path.trim().is_empty() || !manifest_ocr_hash.trim().is_empty() {
        return (false, "missing");
    }
    (true, "unverified")
}

fn filter_valid_retrieval_hits(
    conn: &Connection,
    vault_root: &Path,
    ocr_root: &Path,
    hits: Vec<Value>,
    limit: usize,
) -> Vec<Value> {
    let mut cache: HashMap<String, bool> = HashMap::new();
    let mut out: Vec<Value> = Vec::with_capacity(limit.min(hits.len()));
    for hit in hits {
        let pid = hit
            .get("paper_id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if pid.is_empty() {
            continue;
        }
        let usable = *cache
            .entry(pid.clone())
            .or_insert_with(|| is_paper_retrieval_usable(conn, vault_root, ocr_root, &pid).0);
        if usable {
            out.push(hit);
            if out.len() >= limit {
                break;
            }
        }
    }
    out
}

fn build_rust_object_match_json(
    unit_id: String,
    paper_id: String,
    section_path: String,
    object_kind: String,
    object_label: String,
    caption_text: String,
    nearby_body_text: String,
    page_span: Value,
    block_span: Value,
    title: String,
    citation_key: String,
    domain: String,
    score: f64,
    source: &str,
) -> Value {
    let first_page = page_span
        .as_array()
        .and_then(|arr| arr.first())
        .and_then(Value::as_i64)
        .filter(|p| *p >= 1);
    let (anchor_status, grounding_status, localization_tier) = if let Some(p) = first_page {
        (
            json!({
                "status": "page_only",
                "page": p,
                "rects": [],
                "grounding_tier": "page",
                "anchor_id": "",
                "confidence": 0.6,
            }),
            "page_only",
            "L2_page",
        )
    } else if !section_path.trim().is_empty() {
        (
            json!({
                "status": "unresolved",
                "page": Value::Null,
                "rects": [],
                "grounding_tier": "unresolved",
                "anchor_id": "",
                "confidence": 0.0,
            }),
            "section_only",
            "L1_section",
        )
    } else {
        (
            json!({
                "status": "unresolved",
                "page": Value::Null,
                "rects": [],
                "grounding_tier": "unresolved",
                "anchor_id": "",
                "confidence": 0.0,
            }),
            "unresolved",
            "L0_unresolved",
        )
    };
    let structure_status = if !section_path.trim().is_empty() {
        "resolved"
    } else {
        "sectionless"
    };
    let rounded = (score * 10000.0).round() / 10000.0;
    let display_text = if !caption_text.trim().is_empty() {
        caption_text.clone()
    } else {
        nearby_body_text
    };
    json!({
        "unit_id": unit_id,
        "paper_id": paper_id,
        "zotero_key": paper_id,
        "evidence_type": "object",
        "object_kind": object_kind,
        "object_label": object_label,
        "caption_text": caption_text,
        "section_path": section_path,
        "text": display_text,
        "page_span": page_span,
        "source_block_ids": block_span,
        "pdf_anchor": anchor_status,
        "status": {
            "structure_status": structure_status,
            "asset_status": "ready",
            "grounding_status": grounding_status,
            "localization_tier": localization_tier,
            "quality_hints": [],
        },
        "title": title,
        "citation_key": citation_key,
        "domain": domain,
        "score": rounded,
        "bm25_score": rounded,
        "vec_score": 0.0,
        "source": source,
    })
}

fn run_object_fts_query(
    conn: &Connection,
    fts_expr: &str,
    paper_id: Option<&str>,
    domain: Option<&str>,
    org_folder_ids: Option<&[String]>,
    limit: usize,
) -> Option<Vec<Value>> {
    if !table_exists(conn, "object_units") || !table_exists(conn, "object_units_fts") {
        return None;
    }
    if let Some(fids) = org_folder_ids {
        if fids.is_empty() {
            return Some(Vec::new());
        }
    }
    let mut sql = String::from(
        "SELECT o.unit_id, o.paper_id, o.section_path, o.object_kind, o.object_label, \
         o.caption_text, COALESCE(o.nearby_body_text,''), o.page_span_json, o.block_span_json, \
         COALESCE(p.title,''), COALESCE(p.citation_key,''), COALESCE(p.domain,''), \
         (-bm25(object_units_fts)) AS score \
         FROM object_units_fts f \
         JOIN object_units o ON o.rowid = f.rowid \
         LEFT JOIN papers p ON p.zotero_key = o.paper_id \
         WHERE object_units_fts MATCH ?1 AND o.indexable = 1 \
         AND LOWER(COALESCE(p.ocr_status,'')) NOT IN ('failed','error','done_incomplete')",
    );
    let mut params: Vec<SqlValue> = vec![SqlValue::from(fts_expr.to_string())];
    let mut next_idx = 2;
    if let Some(pk) = paper_id.filter(|s| !s.is_empty()) {
        sql.push_str(&format!(" AND o.paper_id = ?{next_idx}"));
        params.push(SqlValue::from(pk.to_string()));
        next_idx += 1;
    }
    if let Some(dom) = domain.filter(|s| !s.is_empty()) {
        sql.push_str(&format!(
            " AND LOWER(COALESCE(p.domain,'')) = LOWER(?{next_idx})"
        ));
        params.push(SqlValue::from(dom.to_string()));
        next_idx += 1;
    }
    if let Some(fids) = org_folder_ids {
        let mut placeholders = Vec::with_capacity(fids.len());
        for fid in fids {
            placeholders.push(format!("?{next_idx}"));
            params.push(SqlValue::from(fid.clone()));
            next_idx += 1;
        }
        sql.push_str(&format!(
            " AND EXISTS (SELECT 1 FROM org_memberships om JOIN org_folders ofld ON ofld.id = om.folder_id \
             WHERE om.paper_key = o.paper_id AND om.folder_id IN ({}))",
            placeholders.join(",")
        ));
    }
    sql.push_str(&format!(" ORDER BY rank LIMIT ?{next_idx}"));
    params.push(SqlValue::from(limit as i64));

    let mut st = conn.prepare(&sql).ok()?;
    let rows = st
        .query_map(params_from_iter(params), |r| {
            let page_raw = r.get::<_, String>(7).unwrap_or_else(|_| "[]".into());
            let page_span: Value = serde_json::from_str(&page_raw).unwrap_or_else(|_| json!([]));
            let block_raw = r.get::<_, String>(8).unwrap_or_else(|_| "[]".into());
            let block_span: Value = serde_json::from_str(&block_raw).unwrap_or_else(|_| json!([]));
            let score = r.get::<_, f64>(12).unwrap_or(0.0).max(0.0);
            Ok(build_rust_object_match_json(
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, String>(6)?,
                page_span,
                block_span,
                r.get::<_, String>(9)?,
                r.get::<_, String>(10)?,
                r.get::<_, String>(11)?,
                score,
                "object_bm25",
            ))
        })
        .ok()?;
    Some(rows.flatten().collect())
}

fn run_object_like_query(
    conn: &Connection,
    query: &str,
    paper_id: Option<&str>,
    domain: Option<&str>,
    org_folder_ids: Option<&[String]>,
    limit: usize,
) -> Vec<Value> {
    if !table_exists(conn, "object_units") {
        return Vec::new();
    }
    if let Some(fids) = org_folder_ids {
        if fids.is_empty() {
            return Vec::new();
        }
    }
    let mut tokens = tokenize_fts_terms(query);
    if tokens.is_empty() && !query.trim().is_empty() {
        tokens.push(query.trim().to_string());
    }
    if tokens.is_empty() {
        return Vec::new();
    }
    let mut sql = String::from(
        "SELECT o.unit_id, o.paper_id, o.section_path, o.object_kind, o.object_label, \
         o.caption_text, COALESCE(o.nearby_body_text,''), o.page_span_json, o.block_span_json, \
         COALESCE(p.title,''), COALESCE(p.citation_key,''), COALESCE(p.domain,'') \
         FROM object_units o \
         LEFT JOIN papers p ON p.zotero_key = o.paper_id \
         WHERE o.indexable = 1 \
         AND LOWER(COALESCE(p.ocr_status,'')) NOT IN ('failed','error','done_incomplete')",
    );
    let mut params: Vec<SqlValue> = Vec::new();
    let mut idx = 1;
    for tok in tokens.iter().take(6) {
        let escaped = tok
            .replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_");
        sql.push_str(&format!(
            " AND (o.caption_text LIKE ?{idx} ESCAPE '\\' OR o.object_label LIKE ?{idx} ESCAPE '\\' OR COALESCE(o.nearby_body_text,'') LIKE ?{idx} ESCAPE '\\')"
        ));
        params.push(SqlValue::from(format!("%{escaped}%")));
        idx += 1;
    }
    if let Some(pk) = paper_id.filter(|s| !s.is_empty()) {
        sql.push_str(&format!(" AND o.paper_id = ?{idx}"));
        params.push(SqlValue::from(pk.to_string()));
        idx += 1;
    }
    if let Some(dom) = domain.filter(|s| !s.is_empty()) {
        sql.push_str(&format!(
            " AND LOWER(COALESCE(p.domain,'')) = LOWER(?{idx})"
        ));
        params.push(SqlValue::from(dom.to_string()));
        idx += 1;
    }
    if let Some(fids) = org_folder_ids {
        let mut placeholders = Vec::with_capacity(fids.len());
        for fid in fids {
            placeholders.push(format!("?{idx}"));
            params.push(SqlValue::from(fid.clone()));
            idx += 1;
        }
        sql.push_str(&format!(
            " AND EXISTS (SELECT 1 FROM org_memberships om JOIN org_folders ofld ON ofld.id = om.folder_id \
             WHERE om.paper_key = o.paper_id AND om.folder_id IN ({}))",
            placeholders.join(",")
        ));
    }
    sql.push_str(&format!(" LIMIT ?{idx}"));
    params.push(SqlValue::from(limit as i64));

    let Ok(mut st) = conn.prepare(&sql) else {
        return Vec::new();
    };
    let Ok(rows) = st.query_map(params_from_iter(params), |r| {
        let page_raw = r.get::<_, String>(7).unwrap_or_else(|_| "[]".into());
        let page_span: Value = serde_json::from_str(&page_raw).unwrap_or_else(|_| json!([]));
        let block_raw = r.get::<_, String>(8).unwrap_or_else(|_| "[]".into());
        let block_span: Value = serde_json::from_str(&block_raw).unwrap_or_else(|_| json!([]));
        Ok(build_rust_object_match_json(
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
            r.get::<_, String>(4)?,
            r.get::<_, String>(5)?,
            r.get::<_, String>(6)?,
            page_span,
            block_span,
            r.get::<_, String>(9)?,
            r.get::<_, String>(10)?,
            r.get::<_, String>(11)?,
            0.5,
            "object_like",
        ))
    }) else {
        return Vec::new();
    };
    rows.flatten().collect()
}

/// 4. Native Rust BM25 retrieval (`paperforge_retrieve`).
/// Returns `None` when `!force_bm25` and valid semantic vectors exist so hybrid vector search runs.
pub fn try_retrieve_bm25_native(
    vault: &Path,
    query: &str,
    limit: usize,
    paper_key: Option<&str>,
    domain: Option<&str>,
    org_folder: Option<&str>,
    force_bm25: bool,
) -> Option<Result<Value, String>> {
    try_retrieve_bm25_native_with_filter(
        vault,
        query,
        limit,
        paper_key,
        domain,
        org_folder,
        force_bm25,
        None,
        None,
    )
}

/// Compute honest library-wide retrieval index coverage (`SCH-003`) so callers
/// (CLI, Obsidian Plugin, MCP) never mistake unindexed papers for zero matches.
pub(crate) fn compute_retrieval_coverage(
    conn: &rusqlite::Connection,
    embed_snap: &crate::embed_bridge::EmbedDbSnapshot,
) -> Value {
    let total_papers: i64 = if table_exists(conn, "papers") {
        conn.query_row("SELECT COUNT(*) FROM papers", [], |r| r.get::<_, i64>(0))
            .unwrap_or(0)
            .max(0)
    } else {
        0
    };
    let mut ocr_indexed_papers: i64 = if table_exists(conn, "body_units") {
        conn.query_row(
            "SELECT COUNT(DISTINCT paper_id) FROM body_units WHERE paper_id <> '' AND indexable = 1",
            [],
            |r| r.get::<_, i64>(0),
        )
        .unwrap_or(0)
        .max(0)
    } else {
        0
    };
    let mut vector_indexed_papers: i64 = if embed_snap.paper_count() > 0 {
        embed_snap.paper_count().max(0)
    } else if table_exists(conn, "vec_body_meta") {
        conn.query_row(
            "SELECT COUNT(DISTINCT paper_id) FROM vec_body_meta WHERE paper_id <> ''",
            [],
            |r| r.get::<_, i64>(0),
        )
        .unwrap_or(0)
        .max(0)
    } else {
        0
    };
    if total_papers > 0 {
        ocr_indexed_papers = ocr_indexed_papers.min(total_papers);
        vector_indexed_papers = vector_indexed_papers.min(total_papers);
    }
    let unindexed_papers = (total_papers - ocr_indexed_papers).max(0);
    let complete = total_papers == 0 || unindexed_papers == 0;
    json!({
        "total_papers": total_papers,
        "ocr_indexed_papers": ocr_indexed_papers,
        "vector_indexed_papers": vector_indexed_papers,
        "unindexed_papers": unindexed_papers,
        "complete": complete,
    })
}

#[derive(Clone, PartialEq, Eq, Hash)]
struct Bm25CacheKey {
    epoch: u64,
    vault: PathBuf,
    query: String,
    limit: usize,
    paper_key: String,
    domain: String,
    org_folder: String,
    force_bm25: bool,
    evidence_type: String,
    degraded_reason: String,
    db_fp: (u64, u64, u64, u64),
    embed_fp: (u64, u64, u64, u64),
    cfg_fp: (u64, u64),
    state_seq: i64,
}

struct CachedBm25 {
    extra_stats: Vec<(PathBuf, (u64, u64))>,
    value: Value,
}

const BM25_CACHE_CAP: usize = 128;

fn bm25_cache() -> &'static Mutex<crate::db_pool::BoundedLru<Bm25CacheKey, CachedBm25>> {
    static CACHE: OnceLock<Mutex<crate::db_pool::BoundedLru<Bm25CacheKey, CachedBm25>>> =
        OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(crate::db_pool::BoundedLru::new(BM25_CACHE_CAP)))
}

#[allow(clippy::too_many_arguments)]
pub fn try_retrieve_bm25_native_with_filter(
    vault: &Path,
    query: &str,
    limit: usize,
    paper_key: Option<&str>,
    domain: Option<&str>,
    org_folder: Option<&str>,
    force_bm25: bool,
    evidence_type: Option<&str>,
    degraded_reason: Option<&str>,
) -> Option<Result<Value, String>> {
    let vault_root = strip_verbatim_prefix(&fs::canonicalize(vault).ok()?);
    let loaded = load_canonical_config(&vault_root).ok()?;
    let paths = resolve_vault_paths(&vault_root, &loaded.doc);
    let engine_dir = PathBuf::from(paths.get("paperforge").and_then(|v| v.as_str())?);
    let ocr_root = paths
        .get("ocr")
        .and_then(|v| v.as_str())
        .map(PathBuf::from)
        .unwrap_or_else(|| engine_dir.join("ocr"));
    let db_path = engine_dir.join("indexes").join("paperforge.db");
    let embed_path = engine_dir.join("indexes").join("embed.db");
    let cfg_path = vault_root.join(crate::config_ops::CONFIG_FILE);
    let db_fp = crate::db_pool::db_and_wal_fingerprint(&db_path);
    let embed_fp = crate::db_pool::db_and_wal_fingerprint(&embed_path);
    let cfg_fp = crate::db_pool::file_mtime_len_fast(&cfg_path);
    let state_seq = crate::query_ops::read_state_seq(&vault_root).0;
    let epoch = crate::db_pool::cache_epoch();

    let cache_key = Bm25CacheKey {
        epoch,
        vault: vault_root.clone(),
        query: query.trim().to_string(),
        limit,
        paper_key: paper_key.unwrap_or("").trim().to_string(),
        domain: domain.unwrap_or("").trim().to_string(),
        org_folder: org_folder.unwrap_or("").trim().to_string(),
        force_bm25,
        evidence_type: evidence_type.unwrap_or("").trim().to_ascii_lowercase(),
        degraded_reason: degraded_reason.unwrap_or("").to_string(),
        db_fp,
        embed_fp,
        cfg_fp,
        state_seq,
    };
    {
        let mut guard = match bm25_cache().lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        if let Some(hit) = guard.get(&cache_key) {
            if sidecar_stats_match(&hit.extra_stats) {
                return Some(Ok(hit.value.clone()));
            }
        }
    }

    let (res, extra_stats) = crate::db_pool::with_readonly_db(&db_path, |conn| {
        try_retrieve_bm25_inner(
            &vault_root,
            &loaded.doc,
            &engine_dir,
            &ocr_root,
            &db_path,
            &embed_path,
            conn,
            query,
            limit,
            paper_key,
            domain,
            org_folder,
            force_bm25,
            evidence_type,
            degraded_reason,
        )
    })?;

    if let Some(Ok(ref val)) = res {
        let mut guard = match bm25_cache().lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard.put(
            cache_key,
            CachedBm25 {
                extra_stats,
                value: val.clone(),
            },
        );
    }
    res
}

#[allow(clippy::too_many_arguments)]
fn try_retrieve_bm25_inner(
    vault_root: &Path,
    cfg_doc: &Map<String, Value>,
    _engine_dir: &Path,
    ocr_root: &Path,
    db_path: &Path,
    embed_path: &Path,
    conn: &Connection,
    query: &str,
    limit: usize,
    paper_key: Option<&str>,
    domain: Option<&str>,
    org_folder: Option<&str>,
    force_bm25: bool,
    evidence_type: Option<&str>,
    degraded_reason: Option<&str>,
) -> (Option<Result<Value, String>>, Vec<(PathBuf, (u64, u64))>) {
    let mut extra_stats: Vec<(PathBuf, (u64, u64))> = Vec::new();
    let ev_norm = evidence_type
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    let wants_object = matches!(ev_norm.as_str(), "object" | "figure" | "figures" | "table" | "tables");
    let wants_body_only = matches!(ev_norm.as_str(), "body" | "text");

    if wants_object {
        if !crate::db_pool::table_exists(db_path, conn, "object_units") {
            return (None, extra_stats);
        }
    } else if !crate::db_pool::table_exists(db_path, conn, "body_units")
        || !crate::db_pool::table_exists(db_path, conn, "body_units_fts")
    {
        return (None, extra_stats);
    }

    let embed_snap = crate::embed_bridge::read_embed_db_coverage_from_path(embed_path);
    let mut valid_vecs: i64 = if embed_snap.has_vectors() {
        embed_snap.total_units
    } else {
        0
    };
    if valid_vecs == 0 {
        let (sub_ok, _) = check_substrate_compatible(conn, cfg_doc);
        if sub_ok {
            if crate::db_pool::table_exists(db_path, conn, "vec_body_meta")
                && crate::db_pool::table_exists(db_path, conn, "vec_body_rowids")
                && crate::db_pool::table_exists(db_path, conn, "body_units")
            {
                valid_vecs += conn
                    .prepare_cached(
                        "SELECT COUNT(DISTINCT m.unit_id) \
                         FROM vec_body_meta m \
                         JOIN vec_body_rowids vr ON vr.rowid = m.rowid \
                         JOIN body_units b ON b.unit_id = m.unit_id AND b.paper_id = m.paper_id AND b.indexable = 1 \
                         WHERE m.unit_id <> ''",
                    )
                    .and_then(|mut st| st.query_row([], |r| r.get::<_, i64>(0)))
                    .unwrap_or(0);
            }
            if crate::db_pool::table_exists(db_path, conn, "vec_objects_meta")
                && crate::db_pool::table_exists(db_path, conn, "vec_objects_rowids")
                && crate::db_pool::table_exists(db_path, conn, "object_units")
            {
                valid_vecs += conn
                    .prepare_cached(
                        "SELECT COUNT(DISTINCT m.unit_id) \
                         FROM vec_objects_meta m \
                         JOIN vec_objects_rowids vr ON vr.rowid = m.rowid \
                         JOIN object_units o ON o.unit_id = m.unit_id AND o.paper_id = m.paper_id AND o.indexable = 1 \
                         WHERE m.unit_id <> ''",
                    )
                    .and_then(|mut st| st.query_row([], |r| r.get::<_, i64>(0)))
                    .unwrap_or(0);
            }
        }
    }
    if !force_bm25 && valid_vecs > 0 {
        return (None, extra_stats);
    }

    let resolved_paper = if let Some(pk) = paper_key.map(str::trim).filter(|s| !s.is_empty()) {
        match resolve_paper_native(vault_root, pk) {
            Ok(r) => {
                extra_stats = board_sidecar_stats(
                    &r.ocr_dir,
                    r.ws_dir.as_deref(),
                    r.pdf_path.as_deref(),
                );
                Some(r)
            }
            Err(e) => return (Some(Err(e)), extra_stats),
        }
    } else {
        None
    };

    let clean_q = query.trim();
    if clean_q.is_empty() {
        return (Some(Err("`query` is required.".into())), extra_stats);
    }
    let coverage = compute_retrieval_coverage(conn, &embed_snap);
    if let Some(ref rp) = resolved_paper {
        let (scoped_usable, scoped_ocr_state) =
            is_paper_retrieval_usable(conn, vault_root, ocr_root, &rp.zotero_key);
        if (!wants_object && rp.body_units_count == 0) || !scoped_usable {
            return (
                Some(Ok(json!({
                    "query": clean_q,
                    "matches": [],
                    "count": 0,
                    "fulltext_unavailable": true,
                    "ocr_asset_state": scoped_ocr_state,
                    "scoped_paper": rp.zotero_key,
                    "native_rust": true,
                    "coverage": coverage,
                    "route_explanation": {
                        "primary_arm": "rust_bm25_fts",
                        "mode_effective": "bm25",
                        "hybrid": false,
                        "crosslingual_effective": false,
                        "degraded": true,
                        "degraded_reason": degraded_reason.unwrap_or("fulltext_unavailable"),
                    },
                    "runtime": {
                        "backend": "rust-native",
                        "package_version": crate::config_ops::PF_VERSION,
                        "capabilities": {
                            "crosslingual_retrieval": true,
                        },
                    },
                }))),
                extra_stats,
            );
        }
    }
    let resolved_pk = resolved_paper.map(|r| r.zotero_key);
    let org_folder_ids: Option<Vec<String>> = org_folder
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|f| crate::org_ops::resolve_matching_folder_ids(conn, f));
    let lim = limit.clamp(1, 500);
    let fetch_lim = if resolved_pk.is_some() {
        lim
    } else {
        (lim * 4).max(40).min(1000)
    };

    let mut matches = if wants_object {
        let mut obj_hits = run_object_fts_query(
            conn,
            clean_q,
            resolved_pk.as_deref(),
            domain,
            org_folder_ids.as_deref(),
            fetch_lim,
        )
        .filter(|v| !v.is_empty())
        .map(|v| filter_valid_retrieval_hits(conn, vault_root, ocr_root, v, lim))
        .unwrap_or_default();
        if obj_hits.is_empty() {
            let tokens = tokenize_fts_terms(clean_q);
            if !tokens.is_empty() {
                let quoted_expr = tokens
                    .iter()
                    .map(|t| format!("\"{t}\""))
                    .collect::<Vec<_>>()
                    .join(" OR ");
                obj_hits = run_object_fts_query(
                    conn,
                    &quoted_expr,
                    resolved_pk.as_deref(),
                    domain,
                    org_folder_ids.as_deref(),
                    fetch_lim,
                )
                .filter(|v| !v.is_empty())
                .map(|v| filter_valid_retrieval_hits(conn, vault_root, ocr_root, v, lim))
                .unwrap_or_default();
            }
        }
        if obj_hits.is_empty() {
            let raw_like = run_object_like_query(
                conn,
                clean_q,
                resolved_pk.as_deref(),
                domain,
                org_folder_ids.as_deref(),
                fetch_lim,
            );
            obj_hits = filter_valid_retrieval_hits(conn, vault_root, ocr_root, raw_like, lim);
        }
        obj_hits
    } else {
        let mut body_hits = run_body_fts_query(
            conn,
            clean_q,
            resolved_pk.as_deref(),
            domain,
            org_folder_ids.as_deref(),
            fetch_lim,
        )
        .filter(|v| !v.is_empty())
        .map(|v| filter_valid_retrieval_hits(conn, vault_root, ocr_root, v, lim))
        .unwrap_or_default();

        if body_hits.is_empty() {
            let tokens = tokenize_fts_terms(clean_q);
            if !tokens.is_empty() {
                let quoted_expr = tokens
                    .iter()
                    .map(|t| format!("\"{t}\""))
                    .collect::<Vec<_>>()
                    .join(" OR ");
                body_hits = run_body_fts_query(
                    conn,
                    &quoted_expr,
                    resolved_pk.as_deref(),
                    domain,
                    org_folder_ids.as_deref(),
                    fetch_lim,
                )
                .filter(|v| !v.is_empty())
                .map(|v| filter_valid_retrieval_hits(conn, vault_root, ocr_root, v, lim))
                .unwrap_or_default();
            }
        }

        if body_hits.is_empty() {
            let raw_like = run_body_like_query(
                conn,
                clean_q,
                resolved_pk.as_deref(),
                domain,
                org_folder_ids.as_deref(),
                fetch_lim,
            );
            body_hits = filter_valid_retrieval_hits(conn, vault_root, ocr_root, raw_like, lim);
        }

        if !wants_body_only
            && body_hits.len() < lim
            && crate::db_pool::table_exists(db_path, conn, "object_units")
        {
            let rem = lim - body_hits.len();
            let raw_obj = run_object_like_query(
                conn,
                clean_q,
                resolved_pk.as_deref(),
                domain,
                org_folder_ids.as_deref(),
                rem * 2,
            );
            let obj_hits = filter_valid_retrieval_hits(conn, vault_root, ocr_root, raw_obj, rem);
            body_hits.extend(obj_hits);
        }
        body_hits
    };

    if matches.len() > lim {
        matches.truncate(lim);
    }

    // Track OCR sidecar stats for matched papers so out-of-band OCR artifact edits invalidate cache.
    if extra_stats.is_empty() {
        let mut seen_pks: BTreeSet<String> = BTreeSet::new();
        for h in &matches {
            if let Some(pk) = h
                .get("paper_id")
                .or_else(|| h.get("zotero_key"))
                .and_then(Value::as_str)
            {
                if seen_pks.insert(pk.to_string()) {
                    let od = ocr_root.join(pk);
                    for name in ["meta.json", "bundle.manifest.json", "blocks.structured.jsonl", "result.sha256"] {
                        let p = od.join(name);
                        let fp = crate::db_pool::file_mtime_len_fast(&p);
                        extra_stats.push((p, fp));
                    }
                }
            }
        }
    }

    let eff_reason = degraded_reason.unwrap_or(if valid_vecs == 0 {
        "vector_index_not_built"
    } else {
        "bm25_fallback"
    });
    let mut out = json!({
        "query": clean_q,
        "matches": matches,
        "count": matches.len(),
        "deep": true,
        "native_rust": true,
        "coverage": coverage,
        "route_explanation": {
            "primary_arm": "rust_bm25_fts",
            "mode_effective": "bm25",
            "hybrid": false,
            "crosslingual_effective": false,
            "degraded": true,
            "degraded_reason": eff_reason,
        },
        "runtime": {
            "backend": "rust-native",
            "package_version": crate::config_ops::PF_VERSION,
            "capabilities": {
                "crosslingual_retrieval": true,
            },
        },
    });
    if let Some(obj) = out.as_object_mut() {
        if let Some(pk) = resolved_pk {
            obj.insert("scoped_paper".into(), json!(pk));
        }
        if let Some(dom) = domain.filter(|s| !s.is_empty()) {
            obj.insert("domain".into(), json!(dom));
        }
        if let Some(of) = org_folder.map(str::trim).filter(|s| !s.is_empty()) {
            obj.insert("org_folder".into(), json!(of));
        }
        if !ev_norm.is_empty() && ev_norm != "all" {
            obj.insert("evidence_type".into(), json!(ev_norm));
        }
    }
    (Some(Ok(out)), extra_stats)
}

/// 5. Native CLI fast-path for `memory-card get <KEY> --json` and `memory-card history <KEY> [--facet F] --json`.
pub fn try_handle_memory_card_cli(vault: &Path, argv: &[String]) -> Option<(i32, String, String)> {
    if argv.first().map(|s| s.as_str()) != Some("memory-card")
        || !argv.iter().any(|a| a == "--json")
    {
        return None;
    }
    let verb = argv.get(1).map(|s| s.as_str())?;
    if !matches!(verb, "get" | "history") {
        return None;
    }

    let mut pos: Vec<&str> = Vec::new();
    let mut facet = String::new();
    let mut i = 2usize;
    while i < argv.len() {
        let a = argv[i].as_str();
        if a == "--json" {
            i += 1;
            continue;
        }
        if a == "--facet" {
            if let Some(v) = argv.get(i + 1) {
                facet = v.clone();
            }
            i += 2;
            continue;
        }
        if let Some(v) = a.strip_prefix("--facet=") {
            facet = v.to_string();
            i += 1;
            continue;
        }
        if !a.starts_with('-') {
            pos.push(a);
        }
        i += 1;
    }
    let key = pos.first().copied().unwrap_or("").trim();
    if key.is_empty() {
        return None;
    }
    let resolved = match resolve_paper_native(vault, key) {
        Ok(r) => r,
        Err(msg) => {
            let err = pf_err("memory-card", "PATH_NOT_FOUND", &msg, json!({}), &[]);
            return Some((1, format!("{err}\n"), String::new()));
        }
    };
    let data = crate::db_pool::with_readonly_db(&resolved.db_path, |conn| {
        if verb == "get" {
            load_memory_card_native(resolved.ws_dir.as_deref(), Some(conn), &resolved.zotero_key)
        } else {
            load_memory_history_native(
                resolved.ws_dir.as_deref(),
                Some(conn),
                &resolved.zotero_key,
                &facet,
            )
        }
    })
    .unwrap_or_else(|| {
        if verb == "get" {
            load_memory_card_native(resolved.ws_dir.as_deref(), None, &resolved.zotero_key)
        } else {
            load_memory_history_native(
                resolved.ws_dir.as_deref(),
                None,
                &resolved.zotero_key,
                &facet,
            )
        }
    });
    let ok = pf_ok("memory-card", data);
    Some((0, format!("{ok}\n"), String::new()))
}

/// 6. Native CLI handler for `read <KEY> ... [--json]` returning structured domain errors
/// (`VALIDATION_ERROR` / `PAPER_NOT_FOUND` / `NO_PDF` / `OCR_NOT_DONE`) instead of falling through.
pub fn try_handle_read_cli(vault: &Path, argv: &[String]) -> Option<(i32, String, String)> {
    if argv.first().map(|s| s.as_str()) != Some("read") {
        return None;
    }
    let mut key = String::new();
    let mut pages_spec = String::new();
    let mut section = String::new();
    let mut find_query = String::new();
    let mut max_chars: usize = 40000;
    let mut source = String::from("auto");
    let mut with_anchors = false;

    let mut i = 1usize;
    while i < argv.len() {
        let a = argv[i].as_str();
        if a == "--json" {
            i += 1;
            continue;
        }
        if a == "--anchors" {
            with_anchors = true;
            i += 1;
            continue;
        }
        if a == "--find" {
            find_query = argv.get(i + 1).cloned().unwrap_or_default();
            i += 2;
            continue;
        }
        if let Some(v) = a.strip_prefix("--find=") {
            find_query = v.to_string();
            i += 1;
            continue;
        }
        if a == "--pages" {
            pages_spec = argv.get(i + 1).cloned().unwrap_or_default();
            i += 2;
            continue;
        }
        if let Some(v) = a.strip_prefix("--pages=") {
            pages_spec = v.to_string();
            i += 1;
            continue;
        }
        if a == "--section" {
            section = argv.get(i + 1).cloned().unwrap_or_default();
            i += 2;
            continue;
        }
        if let Some(v) = a.strip_prefix("--section=") {
            section = v.to_string();
            i += 1;
            continue;
        }
        if a == "--max-chars" {
            if let Some(v) = argv.get(i + 1).and_then(|s| s.parse::<usize>().ok()) {
                max_chars = v;
            }
            i += 2;
            continue;
        }
        if let Some(v) = a.strip_prefix("--max-chars=") {
            if let Ok(n) = v.parse::<usize>() {
                max_chars = n;
            }
            i += 1;
            continue;
        }
        if a == "--source" {
            source = argv.get(i + 1).cloned().unwrap_or_else(|| "auto".into());
            i += 2;
            continue;
        }
        if let Some(v) = a.strip_prefix("--source=") {
            source = v.to_string();
            i += 1;
            continue;
        }
        if a == "--" {
            if let Some(k) = argv.get(i + 1) {
                key = k.clone();
            }
            break;
        }
        if !a.starts_with('-') && key.is_empty() {
            key = a.to_string();
        }
        i += 1;
    }

    let raw_key = key.trim().to_string();
    if raw_key.is_empty() || raw_key.contains('\0') {
        let err = pf_err(
            "read",
            "VALIDATION_ERROR",
            "Missing or invalid paper key.",
            json!({ "paper_key": raw_key }),
            &["Pass a valid Zotero paper key, DOI, or citation_key, e.g. `read <KEY> --json`."],
        );
        return Some((1, format!("{err}\n"), String::new()));
    }
    if !matches!(source.as_str(), "auto" | "fulltext" | "pdf") {
        let err = pf_err(
            "read",
            "VALIDATION_ERROR",
            &format!("Invalid --source '{source}'; expected one of: auto, fulltext, pdf."),
            json!({ "source": source }),
            &[],
        );
        return Some((1, format!("{err}\n"), String::new()));
    }

    let resolved = match resolve_paper_native(vault, &raw_key) {
        Ok(r) => r,
        Err(msg) => {
            if raw_key.contains('\\') || raw_key == "." || raw_key == ".." || raw_key.contains("..")
            {
                let err = pf_err(
                    "read",
                    "VALIDATION_ERROR",
                    "Missing or invalid paper key.",
                    json!({ "paper_key": raw_key }),
                    &["Pass a valid Zotero paper key, DOI, or citation_key."],
                );
                return Some((1, format!("{err}\n"), String::new()));
            }
            let err = pf_err(
                "read",
                "PAPER_NOT_FOUND",
                &msg,
                json!({ "paper_key": raw_key }),
                &["Verify the paper key via `search` or `library-query`."],
            );
            return Some((1, format!("{err}\n"), String::new()));
        }
    };
    let canonical_key = resolved.zotero_key.trim();
    if canonical_key.is_empty()
        || canonical_key.contains('\0')
        || canonical_key.contains('/')
        || canonical_key.contains('\\')
        || canonical_key == "."
        || canonical_key == ".."
        || canonical_key.contains("..")
    {
        let err = pf_err(
            "read",
            "VALIDATION_ERROR",
            "Resolved paper key is invalid.",
            json!({ "paper_key": raw_key, "resolved_key": canonical_key }),
            &[],
        );
        return Some((1, format!("{err}\n"), String::new()));
    }

    let attempt = try_read_indexed_paper_native(
        vault,
        canonical_key,
        &pages_spec,
        &section,
        max_chars,
        &source,
        with_anchors,
    )
    .or_else(|| {
        if with_anchors {
            // Graceful fallback: when structured blocks are absent (e.g. legacy OCR bundle),
            // serve plain fulltext instead of returning UNSUPPORTED_COMMAND.
            try_read_indexed_paper_native(
                vault,
                canonical_key,
                &pages_spec,
                &section,
                max_chars,
                &source,
                false,
            )
        } else {
            None
        }
    });

    match attempt {
        Some(Ok(mut data)) => {
            if !find_query.trim().is_empty() {
                let needle = find_query.trim().to_ascii_lowercase();
                let raw_content = data
                    .get("content")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let matched_lines: Vec<&str> = raw_content
                    .lines()
                    .filter(|l| l.to_ascii_lowercase().contains(&needle))
                    .collect();
                let match_count = matched_lines.len();
                let filtered = matched_lines.join("\n");
                if let Some(obj) = data.as_object_mut() {
                    obj.insert("content".into(), json!(filtered));
                    obj.insert("find".into(), json!(find_query.trim()));
                    obj.insert("find_matches".into(), json!(match_count));
                }
            }
            let out = pf_ok("read", data);
            Some((0, format!("{out}\n"), String::new()))
        }
        Some(Err(msg)) => {
            let err = pf_err(
                "read",
                "VALIDATION_ERROR",
                &msg,
                json!({ "paper_key": canonical_key, "pages": pages_spec }),
                &[],
            );
            Some((1, format!("{err}\n"), String::new()))
        }
        None => {
            let has_local_pdf =
                resolved.has_pdf || resolved.pdf_path.as_deref().is_some_and(Path::is_file);
            if !has_local_pdf {
                let err = pf_err(
                    "read",
                    "NO_PDF",
                    &format!("Paper '{}' has no bound PDF file.", resolved.zotero_key),
                    json!({ "paper_key": resolved.zotero_key, "has_pdf": false }),
                    &["Attach a PDF in Zotero and run `paperforge sync`."],
                );
                Some((1, format!("{err}\n"), String::new()))
            } else if source == "pdf" {
                let err = pf_err(
                    "read",
                    "PDF_SOURCE_REQUIRES_OCR",
                    &format!(
                        "Direct PDF text extraction is unavailable without OCR for paper '{}' (ocr_status='{}'). Run OCR first or inspect pages visually via `view-pdf`.",
                        resolved.zotero_key, resolved.ocr_status
                    ),
                    json!({
                        "paper_key": resolved.zotero_key,
                        "ocr_status": resolved.ocr_status,
                        "source": "pdf",
                        "has_pdf": true,
                    }),
                    &[
                        "Run `paperforge_job(action=\"ocr\", paper_keys=[\"<KEY>\"])` to generate searchable OCR text.",
                        "Use `paperforge_view_pdf` to visually inspect raw PDF pages.",
                    ],
                );
                Some((1, format!("{err}\n"), String::new()))
            } else {
                let err = pf_err(
                    "read",
                    "OCR_NOT_DONE",
                    &format!(
                        "OCR text is not available yet for paper '{}' (ocr_status='{}').",
                        resolved.zotero_key, resolved.ocr_status
                    ),
                    json!({
                        "paper_key": resolved.zotero_key,
                        "ocr_status": resolved.ocr_status,
                        "has_pdf": true,
                    }),
                    &["Run `paperforge ocr` for this paper or inspect pages via `view-pdf`."],
                );
                Some((1, format!("{err}\n"), String::new()))
            }
        }
    }
}

/// 7. Native CLI handler for `paper-board <KEY> --json` and `pull <KEY> --kind <K> ... --json`.
pub fn try_handle_paper_board_cli(vault: &Path, argv: &[String]) -> Option<(i32, String, String)> {
    let sub = argv.first().map(|s| s.as_str())?;
    if !matches!(sub, "paper-board" | "pull") {
        return None;
    }

    let mut key = String::new();
    let mut kind = String::from("memory");
    let mut ids: Vec<String> = Vec::new();
    let mut author: Option<String> = None;
    let mut lens: Option<String> = None;
    let mut page: Option<i64> = None;

    let mut i = 1usize;
    while i < argv.len() {
        let a = argv[i].as_str();
        if a == "--json" {
            i += 1;
            continue;
        }
        if a == "--kind" {
            kind = argv.get(i + 1).cloned().unwrap_or_default();
            i += 2;
            continue;
        }
        if let Some(v) = a.strip_prefix("--kind=") {
            kind = v.to_string();
            i += 1;
            continue;
        }
        if a == "--ids" {
            if let Some(raw_ids) = argv.get(i + 1) {
                ids.extend(
                    raw_ids
                        .split(',')
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty()),
                );
            }
            i += 2;
            continue;
        }
        if a == "--author" {
            author = argv.get(i + 1).cloned();
            i += 2;
            continue;
        }
        if a == "--lens" {
            lens = argv.get(i + 1).cloned();
            i += 2;
            continue;
        }
        if a == "--page" {
            page = argv.get(i + 1).and_then(|s| s.parse::<i64>().ok());
            i += 2;
            continue;
        }
        if a == "--" {
            if let Some(k) = argv.get(i + 1) {
                key = k.clone();
            }
            break;
        }
        if !a.starts_with('-') && key.is_empty() {
            key = a.to_string();
        }
        i += 1;
    }

    let res = if sub == "paper-board" {
        build_paper_board_native(vault, &key)
    } else {
        pull_paper_artifacts_native(
            vault,
            &key,
            &kind,
            &ids,
            author.as_deref(),
            lens.as_deref(),
            page,
        )
    };
    match res {
        Ok(data) => {
            let out = pf_ok(sub, data);
            Some((0, format!("{out}\n"), String::new()))
        }
        Err(msg) => {
            let code = if msg.contains("not found") {
                "PATH_NOT_FOUND"
            } else {
                "VALIDATION_ERROR"
            };
            let err = pf_err(sub, code, &msg, json!({}), &[]);
            Some((1, format!("{err}\n"), String::new()))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inspect_ocr_asset_flags_projection_stale_when_meta_done_and_db_lags() {
        let tmp = std::env::temp_dir().join(format!(
            "pf-proj-stale-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let ocr_dir = tmp.join("PAPER1");
        let idx_dir = ocr_dir.join("index");
        let struc_dir = ocr_dir.join("structure");
        fs::create_dir_all(&idx_dir).unwrap();
        fs::create_dir_all(&struc_dir).unwrap();
        fs::write(idx_dir.join("result-hash.txt"), "sha256:abc123\n").unwrap();
        fs::write(idx_dir.join("structure-tree.json"), r#"{"nodes":[]}"#).unwrap();
        fs::write(struc_dir.join("blocks.structured.jsonl"), "{}\n").unwrap();
        fs::write(ocr_dir.join("fulltext.md"), "# Fulltext\n").unwrap();
        fs::write(
            ocr_dir.join("meta.json"),
            r#"{"ocr_status":"done","page_count":3}"#,
        )
        .unwrap();

        let in_sync = inspect_ocr_asset_summary_fast(&ocr_dir, "done");
        assert!(in_sync.usable);
        assert!(!in_sync.derived_stale);

        for lagging in ["pending", "unknown", "fatal_error"] {
            let stale = inspect_ocr_asset_summary_fast(&ocr_dir, lagging);
            assert_eq!(stale.state, "stale", "db_ocr_status={lagging}");
            assert!(!stale.usable, "db_ocr_status={lagging}");
            assert!(stale.derived_stale, "db_ocr_status={lagging}");
        }

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn load_compact_structure_tree_resolves_legacy_same_page_heading_bboxes() {
        let tmp = std::env::temp_dir().join(format!(
            "pf-tree-bbox-legacy-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let idx_dir = tmp.join("index");
        let struc_dir = tmp.join("structure");
        fs::create_dir_all(&idx_dir).unwrap();
        fs::create_dir_all(&struc_dir).unwrap();

        fs::write(
            struc_dir.join("blocks.structured.jsonl"),
            concat!(
                r#"{"page":2,"block_id":"7","bbox":[100,160,350,200],"page_width":1000,"page_height":2000}"#,
                "\n",
                r#"{"page":2,"block_id":"11","bbox":[100,1160,300,1200],"page_width":1000,"page_height":2000}"#,
                "\n"
            ),
        )
        .unwrap();
        fs::write(
            idx_dir.join("structure-tree.json"),
            r#"{"nodes":[
                {"node_id":"sec:p2:7","title":"Introduction","level":2,"page":2,"block_id":"7","page_span":[2,2],"children":[]},
                {"node_id":"sec:p2:11","title":"Methods","level":2,"page":2,"block_id":"11","page_span":[2,4],"children":[]}
            ]}"#,
        )
        .unwrap();

        let tree = load_compact_structure_tree(&tmp, None, "TESTKEY").unwrap();
        let nodes = tree["nodes"].as_array().unwrap();
        assert_eq!(nodes.len(), 2);
        assert_eq!(nodes[0]["bbox_norm"], json!([0.1, 0.08, 0.35, 0.1]));
        assert_eq!(nodes[1]["bbox_norm"], json!([0.1, 0.58, 0.3, 0.6]));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn load_compact_structure_tree_prefers_inline_bbox_norm_without_blocks_file() {
        let tmp = std::env::temp_dir().join(format!(
            "pf-tree-bbox-inline-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let idx_dir = tmp.join("index");
        fs::create_dir_all(&idx_dir).unwrap();
        fs::write(
            idx_dir.join("structure-tree.json"),
            r#"{"nodes":[{"node_id":"sec:p3:5","title":"Electroencephalogram","level":3,"page":3,"block_id":"5","page_span":[3,3],"bbox_norm":[0.09,0.25,0.28,0.27],"children":[]}]}"#,
        )
        .unwrap();

        let tree = load_compact_structure_tree(&tmp, None, "TESTKEY").unwrap();
        let nodes = tree["nodes"].as_array().unwrap();
        assert_eq!(nodes[0]["bbox_norm"], json!([0.09, 0.25, 0.28, 0.27]));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn load_compact_structure_tree_attaches_title_zh_from_trans_cache() {
        let tmp = std::env::temp_dir().join(format!(
            "pf-tree-title-zh-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let idx_dir = tmp.join("index");
        let derived_dir = tmp.join("derived");
        fs::create_dir_all(&idx_dir).unwrap();
        fs::create_dir_all(&derived_dir).unwrap();
        fs::write(
            idx_dir.join("structure-tree.json"),
            r#"{"nodes":[{"node_id":"sec:p1:2","title":"MRI Risk Stratification","level":2,"page":1,"block_id":"2","page_span":[1,1],"bbox_norm":[0.08,0.39,0.30,0.41],"children":[]}]}"#,
        )
        .unwrap();
        fs::write(
            derived_dir.join("trans-cache.zh.json"),
            r#"{"target_lang":"zh","entries":{"e1":{"source":"MRI Risk Stratification","target":"MRI 风险分层"}}}"#,
        )
        .unwrap();

        let tree = load_compact_structure_tree(&tmp, None, "TESTKEY").unwrap();
        let nodes = tree["nodes"].as_array().unwrap();
        assert_eq!(nodes[0]["title_zh"], json!("MRI 风险分层"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn load_object_catalog_resolves_figure_and_table_union_bboxes() {
        let tmp = std::env::temp_dir().join(format!(
            "pf-obj-bbox-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let struc_dir = tmp.join("structure");
        fs::create_dir_all(&struc_dir).unwrap();
        fs::write(
            struc_dir.join("blocks.structured.jsonl"),
            concat!(
                r#"{"page":5,"block_id":"4","bbox":[100,200,900,260],"page_width":1000,"page_height":2000}"#,
                "\n",
                r#"{"page":9,"block_id":"5","bbox":[120,1400,880,1480],"page_width":1000,"page_height":2000}"#,
                "\n"
            ),
        )
        .unwrap();
        fs::write(
            struc_dir.join("figure_inventory.json"),
            r#"{"matched_figures":[{"figure_id":"figure_001","page":9,"text":"Figure 1. AUC","legend_block_id":"5","matched_assets":[{"page":9,"block_id":"6","bbox":[150,800,850,1380]}]}]}"#,
        )
        .unwrap();
        fs::write(
            struc_dir.join("table_inventory.json"),
            r#"{"matched_tables":[{"table_id":"table_001","page":5,"caption_text":"Table 1. Cohort","caption_block_id":"4","render_bbox":[100,280,900,900]}]}"#,
        )
        .unwrap();

        let objs = load_object_catalog(&tmp);
        assert_eq!(objs.len(), 2);
        assert_eq!(objs[0]["id"], "figure_001");
        assert_eq!(objs[0]["bbox_norm"], json!([0.12, 0.4, 0.88, 0.74]));
        assert_eq!(objs[1]["id"], "table_001");
        assert_eq!(objs[1]["bbox_norm"], json!([0.1, 0.1, 0.9, 0.45]));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn nopdf_meta_returns_not_applicable_instead_of_missing() {
        let tmp = std::env::temp_dir().join(format!(
            "pf-nopdf-na-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let ocr_dir = tmp.join("NOPDF1");
        fs::create_dir_all(&ocr_dir).unwrap();
        fs::write(
            ocr_dir.join("meta.json"),
            r#"{"ocr_status":"nopdf","page_count":0}"#,
        )
        .unwrap();
        let probe =
            probe_ocr_asset_summary_readonly(&ocr_dir, None, &PreloadedStatCache::default());
        let mut sc = StatCacheSession::open();
        let mut budget = PdfVerifyBudget::new(false);
        let (validity, deferred) =
            finalize_ocr_asset_summary_probe(probe, "pending", &mut sc, &mut budget);
        assert_eq!(validity.state, "not_applicable");
        assert!(!validity.usable);
        assert!(deferred.is_none());
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn ocr_asset_summary_probe_cache_invalidates_on_meta_manifest_and_dir_changes() {
        let tmp = std::env::temp_dir().join(format!(
            "pf-ocr-probe-cache-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let ocr_dir = tmp.join("CACHE1");
        fs::create_dir_all(&ocr_dir).unwrap();
        fs::write(
            ocr_dir.join("meta.json"),
            r#"{"ocr_status":"done","page_count":3}"#,
        )
        .unwrap();

        let empty = PreloadedStatCache::default();
        let p1 = probe_ocr_asset_summary_readonly(&ocr_dir, None, &empty);
        assert_eq!(p1.page_count, 3);
        assert_eq!(p1.meta_status, "done");
        assert!(!p1.meta_derived_stale);

        // Warm hit returns identical metadata.
        let p2 = probe_ocr_asset_summary_readonly(&ocr_dir, None, &empty);
        assert_eq!(p2.page_count, 3);
        assert_eq!(p2.meta_status, "done");

        // Update meta.json (different length + content) -> invalidates immediately.
        fs::write(
            ocr_dir.join("meta.json"),
            r#"{"ocr_status":"done_degraded","page_count":12}"#,
        )
        .unwrap();
        let p3 = probe_ocr_asset_summary_readonly(&ocr_dir, None, &empty);
        assert_eq!(p3.page_count, 12);
        assert_eq!(p3.meta_status, "done_degraded");

        // Add bundle.manifest.json with derived_stale -> invalidates immediately.
        fs::write(
            ocr_dir.join("bundle.manifest.json"),
            r#"{"schema_version":"2.0.0","derived_stale":true}"#,
        )
        .unwrap();
        let p4 = probe_ocr_asset_summary_readonly(&ocr_dir, None, &empty);
        assert!(p4.meta_derived_stale);

        // Remove pending / manifest and add result-hash.pending -> invalidates on dir change.
        fs::remove_file(ocr_dir.join("bundle.manifest.json")).unwrap();
        let p5 = probe_ocr_asset_summary_readonly(&ocr_dir, None, &empty);
        assert!(!p5.meta_derived_stale);
        // Windows NTFS directory LastWriteTime uses a ~15.6ms coarse clock tick;
        // sleep past one tick so creating a sibling file advances dir mtime deterministically.
        std::thread::sleep(std::time::Duration::from_millis(30));
        fs::write(ocr_dir.join("result-hash.pending"), b"1").unwrap();
        let p6 = probe_ocr_asset_summary_readonly(&ocr_dir, None, &empty);
        assert!(p6.meta_derived_stale);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn read_plain_fulltext_works_for_legacy_ocr_without_meta_or_structure_tree() {
        let tmp = std::env::temp_dir().join(format!(
            "pf-legacy-read-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let engine = tmp.join(".paperforge");
        let ocr_dir = engine.join("ocr").join("LEGKEY01");
        fs::create_dir_all(ocr_dir.join("json")).unwrap();
        fs::create_dir_all(engine.join("indexes")).unwrap();
        fs::write(
            tmp.join("paperforge.json"),
            r#"{"schema_version":2,"vault_config":{"system_dir":".paperforge"}}"#,
        )
        .unwrap();
        fs::write(
            ocr_dir.join("fulltext.md"),
            "# Legacy Paper\n\nUNIQUE_LEGACY_SENTENCE_OK.\n",
        )
        .unwrap();
        fs::write(
            ocr_dir.join("json").join("result.json"),
            r#"{"pages":[{"page":1,"blocks":[]}]}"#,
        )
        .unwrap();
        fs::write(
            engine.join("indexes").join("formal-library.json"),
            serde_json::to_string(&json!([{
                "zotero_key": "LEGKEY01",
                "title": "Legacy Paper",
                "ocr_status": "done",
                "fulltext_path": ocr_dir.join("fulltext.md").to_string_lossy()
            }]))
            .unwrap(),
        )
        .unwrap();

        let res = try_read_indexed_paper_native(&tmp, "LEGKEY01", "", "", 4000, "fulltext", false);
        let ok = res
            .expect("should not fall through to python")
            .expect("should succeed reading legacy fulltext");
        assert_eq!(ok["source"], "ocr_fulltext");
        assert!(ok["content"]
            .as_str()
            .unwrap_or("")
            .contains("UNIQUE_LEGACY_SENTENCE_OK"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn load_embed_db_unit_counts_reads_standalone_units_table() {
        let tmp = std::env::temp_dir().join(format!(
            "pf-embed-counts-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        fs::create_dir_all(&tmp).unwrap();
        let db = tmp.join("embed.db");
        let conn = Connection::open(&db).unwrap();
        conn.execute_batch(
            "CREATE TABLE units (
                rowid INTEGER PRIMARY KEY AUTOINCREMENT,
                unit_id TEXT NOT NULL UNIQUE,
                doc_id TEXT NOT NULL,
                kind TEXT NOT NULL,
                text TEXT NOT NULL DEFAULT '',
                fts_text TEXT NOT NULL DEFAULT '',
                content_hash TEXT NOT NULL DEFAULT '',
                vector BLOB,
                dim INTEGER NOT NULL DEFAULT 0
            );
            INSERT INTO units (unit_id, doc_id, kind, vector, dim) VALUES
                ('K1:b1', 'K1', 'body', X'01020304', 4),
                ('K1:b2', 'K1', 'body', X'01020304', 4),
                ('K1:o1', 'K1', 'object', X'01020304', 4),
                ('K1:empty', 'K1', 'body', NULL, 0),
                ('K2:b1', 'K2', 'body', X'01020304', 4);",
        )
        .unwrap();
        drop(conn);

        let (body, obj) = load_embed_db_unit_counts(&db);
        assert_eq!(body.get("K1").copied(), Some(2));
        assert_eq!(obj.get("K1").copied(), Some(1));
        assert_eq!(body.get("K2").copied(), Some(1));
        assert_eq!(load_embed_db_unit_counts_for_paper(&db, "K1"), (2, 1));
        assert_eq!(load_embed_db_unit_counts_for_paper(&db, "MISSING"), (0, 0));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn freshly_synced_pending_pdf_paper_returns_pdf_only_never_needs_repair() {
        let tmp = std::env::temp_dir().join(format!(
            "pf-board-pdf-only-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        fs::create_dir_all(tmp.join(".paperforge").join("indexes")).unwrap();
        fs::create_dir_all(tmp.join(".paperforge").join("config")).unwrap();
        fs::create_dir_all(tmp.join(".paperforge").join("ocr").join("BROKEN1")).unwrap();
        fs::create_dir_all(tmp.join("Literature").join("FRESH1")).unwrap();
        fs::create_dir_all(tmp.join("Literature").join("BROKEN1")).unwrap();
        fs::write(
            tmp.join("paperforge.json"),
            serde_json::to_string(&json!({
                "schema_version": 2,
                "vault_config": {
                    "system_dir": ".paperforge",
                    "resources_dir": "Resources",
                    "literature_dir": "Literature",
                    "control_dir": "LiteratureControl",
                    "base_dir": "Bases"
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let pdf1 = tmp.join("Literature").join("FRESH1").join("paper.pdf");
        let pdf2 = tmp.join("Literature").join("BROKEN1").join("paper.pdf");
        fs::write(&pdf1, b"%PDF-1.4\n%fresh\n").unwrap();
        fs::write(&pdf2, b"%PDF-1.4\n%broken\n").unwrap();

        let db_path = tmp
            .join(".paperforge")
            .join("indexes")
            .join("paperforge.db");
        let conn = Connection::open(&db_path).unwrap();
        crate::index_ops::ensure_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO papers (zotero_key, title, has_pdf, ocr_status, pdf_path, paper_root)
             VALUES ('FRESH1', 'Fresh Synced Paper', 1, 'pending', 'Literature/FRESH1/paper.pdf', 'Literature/FRESH1')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO papers (zotero_key, title, has_pdf, ocr_status, pdf_path, paper_root)
             VALUES ('BROKEN1', 'Claimed Done Missing OCR', 1, 'done', 'Literature/BROKEN1/paper.pdf', 'Literature/BROKEN1')",
            [],
        )
        .unwrap();
        drop(conn);

        // Paper Board: FRESH1 -> pdf_only (NEVER needs_repair!), BROKEN1 -> needs_repair
        let fresh_board = build_paper_board_native(&tmp, "FRESH1").expect("fresh paper board");
        assert_eq!(fresh_board["paper"]["index_status"], "pdf_only");
        assert_eq!(fresh_board["tier1_inventory"]["index_status"], "pdf_only");

        let broken_board = build_paper_board_native(&tmp, "BROKEN1").expect("broken paper board");
        assert_eq!(broken_board["paper"]["index_status"], "needs_repair");

        // Base snapshot: parity with Paper Board
        let (rc, out, _err) = crate::query_ops::handle_base_snapshot(&tmp);
        assert_eq!(rc, 0);
        let parsed: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(parsed["data"]["rows"]["FRESH1"]["index_status"], "pdf_only");
        assert_eq!(parsed["data"]["rows"]["FRESH1"]["needs_diagnostic"], false);
        assert_eq!(
            parsed["data"]["rows"]["BROKEN1"]["index_status"],
            "needs_repair"
        );

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn read_cli_handles_anchors_and_returns_structured_domain_errors_never_none() {
        let tmp = std::env::temp_dir().join(format!(
            "pf-read-cli-domain-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        fs::create_dir_all(tmp.join(".paperforge").join("indexes")).unwrap();
        fs::create_dir_all(tmp.join(".paperforge").join("ocr").join("OCR1")).unwrap();
        fs::create_dir_all(tmp.join("Literature").join("PDFONLY")).unwrap();
        fs::write(
            tmp.join("paperforge.json"),
            r#"{"schema_version":2,"vault_config":{"system_dir":".paperforge"}}"#,
        )
        .unwrap();
        let pdf_file = tmp.join("Literature").join("PDFONLY").join("paper.pdf");
        fs::write(&pdf_file, b"%PDF-1.4\n%test\n").unwrap();
        fs::write(
            tmp.join(".paperforge")
                .join("ocr")
                .join("OCR1")
                .join("fulltext.md"),
            "# Ready Paper\n\nAnchor fallback line ok.\n",
        )
        .unwrap();

        let db_path = tmp
            .join(".paperforge")
            .join("indexes")
            .join("paperforge.db");
        let conn = Connection::open(&db_path).unwrap();
        crate::index_ops::ensure_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO papers (zotero_key, title, has_pdf, ocr_status, pdf_path, paper_root)
             VALUES ('OCR1', 'Indexed Paper', 1, 'done', '', 'Literature/OCR1')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO papers (zotero_key, title, has_pdf, ocr_status, pdf_path, paper_root)
             VALUES ('PDFONLY', 'Pending OCR Paper', 1, 'pending', 'Literature/PDFONLY/paper.pdf', 'Literature/PDFONLY')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO papers (zotero_key, title, has_pdf, ocr_status, pdf_path, paper_root)
             VALUES ('NOPDF1', 'No PDF Paper', 0, 'nopdf', '', 'Literature/NOPDF1')",
            [],
        )
        .unwrap();
        drop(conn);

        // 1. --anchors on legacy fulltext falls back cleanly to plain fulltext (never None)
        let (rc_a, out_a, _) = try_handle_read_cli(
            &tmp,
            &[
                "read".into(),
                "OCR1".into(),
                "--anchors".into(),
                "--json".into(),
            ],
        )
        .expect("read --anchors must return Some");
        assert_eq!(rc_a, 0, "{out_a}");
        let val_a: Value = serde_json::from_str(&out_a).unwrap();
        assert_eq!(val_a["ok"], true);
        assert!(val_a["data"]["content"]
            .as_str()
            .unwrap()
            .contains("Anchor fallback line ok"));

        // 2. Path traversal key -> VALIDATION_ERROR
        let (rc_v, out_v, _) =
            try_handle_read_cli(&tmp, &["read".into(), "../escape".into(), "--json".into()])
                .expect("invalid key must return Some");
        assert_eq!(rc_v, 1);
        let val_v: Value = serde_json::from_str(&out_v).unwrap();
        assert_eq!(val_v["error"]["code"], "VALIDATION_ERROR", "{val_v}");

        // 3. Unknown paper -> PAPER_NOT_FOUND
        let (rc_m, out_m, _) =
            try_handle_read_cli(&tmp, &["read".into(), "UNKNOWN99".into(), "--json".into()])
                .expect("missing paper must return Some");
        assert_eq!(rc_m, 1);
        let val_m: Value = serde_json::from_str(&out_m).unwrap();
        assert_eq!(val_m["error"]["code"], "PAPER_NOT_FOUND", "{val_m}");

        // 4. Paper without PDF -> NO_PDF
        let (rc_n, out_n, _) =
            try_handle_read_cli(&tmp, &["read".into(), "NOPDF1".into(), "--json".into()])
                .expect("no pdf must return Some");
        assert_eq!(rc_n, 1);
        let val_n: Value = serde_json::from_str(&out_n).unwrap();
        assert_eq!(val_n["error"]["code"], "NO_PDF", "{val_n}");

        // 5. Paper with PDF but pending OCR -> OCR_NOT_DONE
        let (rc_o, out_o, _) =
            try_handle_read_cli(&tmp, &["read".into(), "PDFONLY".into(), "--json".into()])
                .expect("pending ocr must return Some");
        assert_eq!(rc_o, 1);
        let val_o: Value = serde_json::from_str(&out_o).unwrap();
        assert_eq!(val_o["error"]["code"], "OCR_NOT_DONE", "{val_o}");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn paper_board_objects_include_resolved_image_and_crop_paths() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let root =
            std::env::temp_dir().join(format!("pf-board-fig-paths-{}-{nanos}", std::process::id()));
        let vault = root.join("vault");
        let ocr_dir = vault.join(".paperforge").join("ocr").join("FIG001");
        let derived = ocr_dir.join("derived");
        let exports = ocr_dir.join("exports");
        let objects_dir = ocr_dir.join("objects");
        let crops_dir = ocr_dir.join("crops");
        let indexes = vault.join(".paperforge").join("indexes");
        fs::create_dir_all(&derived).unwrap();
        fs::create_dir_all(&exports).unwrap();
        fs::create_dir_all(&objects_dir).unwrap();
        fs::create_dir_all(&crops_dir).unwrap();
        fs::create_dir_all(&indexes).unwrap();

        fs::write(
            vault.join("paperforge.json"),
            json!({
                "schema_version": 2,
                "vault_config": { "system_dir": ".paperforge", "resources_dir": "Resources", "literature_dir": "Literature" }
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            indexes.join("formal-library.json"),
            json!({
                "schema_version": "2",
                "paper_count": 1,
                "items": [{
                    "zotero_key": "FIG001",
                    "title": "Figure Asset Test Paper",
                    "has_pdf": true,
                    "ocr_status": "done"
                }]
            })
            .to_string(),
        )
        .unwrap();

        // Create actual PNG files inside the vault + one outside vault for traversal rejection.
        fs::write(objects_dir.join("figure_001.png"), b"\x89PNG\r\n\x1a\n").unwrap();
        fs::write(crops_dir.join("figure_001_crop.png"), b"\x89PNG\r\n\x1a\n").unwrap();
        fs::write(crops_dir.join("figure_002.png"), b"\x89PNG\r\n\x1a\n").unwrap();
        fs::write(root.join("outside.png"), b"\x89PNG\r\n\x1a\n").unwrap();

        fs::write(
            ocr_dir.join("meta.json"),
            r#"{"zotero_key":"FIG001","ocr_status":"done","page_count":4}"#,
        )
        .unwrap();
        fs::write(exports.join("fulltext.md"), "# Test\n").unwrap();
        fs::write(
            exports.join("structure-tree.json"),
            r#"{"nodes":[{"id":"s1","title":"Results","page_span":[1,4]}]}"#,
        )
        .unwrap();
        fs::write(
            derived.join("blocks.structured.jsonl"),
            r#"{"block_id":"b1","page":2,"role":"text","text":"Figure 1 shows curves."}"#,
        )
        .unwrap();
        fs::write(
            derived.join("figure_inventory.json"),
            json!({
                "matched_figures": [
                    {
                        "figure_id": "figure_001",
                        "page": 2,
                        "caption_text": "Figure 1. Explicit paths",
                        "image_path": "objects/figure_001.png",
                        "crop_path": "crops/figure_001_crop.png"
                    },
                    {
                        "figure_id": "figure_002",
                        "page": 3,
                        "caption_text": "Figure 2. Auto-discovered crop"
                    },
                    {
                        "figure_id": "figure_003",
                        "page": 4,
                        "caption_text": "Figure 3. Traversal blocked",
                        "image_path": "../../../../outside.png"
                    }
                ]
            })
            .to_string(),
        )
        .unwrap();

        let board = build_paper_board_native(&vault, "FIG001").expect("paper board built");
        let objs = board["tier1_inventory"]["objects"]
            .as_array()
            .expect("objects array");
        assert_eq!(objs.len(), 3, "{board}");

        assert_eq!(objs[0]["id"], "figure_001");
        assert_eq!(
            objs[0]["image_path"],
            ".paperforge/ocr/FIG001/objects/figure_001.png"
        );
        assert_eq!(
            objs[0]["crop_path"],
            ".paperforge/ocr/FIG001/crops/figure_001_crop.png"
        );

        assert_eq!(objs[1]["id"], "figure_002");
        assert_eq!(
            objs[1]["image_path"],
            ".paperforge/ocr/FIG001/crops/figure_002.png"
        );
        assert_eq!(
            objs[1]["crop_path"],
            ".paperforge/ocr/FIG001/crops/figure_002.png"
        );

        assert_eq!(objs[2]["id"], "figure_003");
        assert!(
            objs[2].get("image_path").is_none(),
            "outside-vault traversal path must be rejected: {}",
            objs[2]
        );
        assert!(objs[2].get("crop_path").is_none());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn read_cli_resolves_doi_citation_key_and_handles_pdf_source() {
        let root = std::env::temp_dir().join(format!(
            "pf_read_doi_pdf_src_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let vault = root.join("vault");
        let idx_dir = vault.join(".paperforge").join("indexes");
        let ocr_done_dir = vault.join(".paperforge").join("ocr").join("OCRKEY01");
        fs::create_dir_all(&idx_dir).unwrap();
        fs::create_dir_all(&ocr_done_dir).unwrap();
        fs::write(
            vault.join("paperforge.json"),
            r#"{"schema_version":2,"vault_config":{"system_dir":".paperforge"}}"#,
        )
        .unwrap();
        fs::write(
            ocr_done_dir.join("fulltext.md"),
            "# Intro\nHello from OCR.\n",
        )
        .unwrap();
        fs::write(vault.join("sample.pdf"), b"%PDF-1.4\n%%EOF\n").unwrap();

        let db_path = idx_dir.join("paperforge.db");
        let conn = Connection::open(&db_path).unwrap();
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
                deep_reading_status TEXT,
                has_pdf INTEGER,
                main_note_path TEXT,
                paper_root TEXT,
                pdf_path TEXT
            );
            INSERT INTO papers VALUES (
                'OCRKEY01', 'smith2024deep', 'Deep Paper', '2024', '10.1038/s41586-024-00001-x',
                'Nature', 'Smith', 'AI', 'done', 'pending', 1, '', '', 'sample.pdf'
            );
            INSERT INTO papers VALUES (
                'UNOCR001', 'jones2025raw', 'Raw Paper', '2025', '10.1126/science.abc1234',
                'Science', 'Jones', 'AI', 'pending', 'pending', 1, '', '', 'sample.pdf'
            );",
        )
        .unwrap();
        drop(conn);

        // 1. Read by DOI (contains '/') with source=pdf on OCR'd paper -> must succeed!
        let argv_doi = vec![
            "read".into(),
            "--source".into(),
            "pdf".into(),
            "--json".into(),
            "--".into(),
            "10.1038/s41586-024-00001-x".into(),
        ];
        let (rc, out, err) = try_handle_read_cli(&vault, &argv_doi).expect("handled");
        assert_eq!(rc, 0, "stderr={err} stdout={out}");
        let parsed: Value = serde_json::from_str(out.trim()).unwrap();
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["data"]["paper_key"], "OCRKEY01");
        assert_eq!(parsed["data"]["requested_source"], "pdf");
        assert!(parsed["data"]["content"]
            .as_str()
            .unwrap()
            .contains("Hello from OCR."));

        // 2. Read by citation_key -> must succeed!
        let argv_ck = vec!["read".into(), "--json".into(), "smith2024deep".into()];
        let (rc2, out2, err2) = try_handle_read_cli(&vault, &argv_ck).expect("handled");
        assert_eq!(rc2, 0, "stderr={err2} stdout={out2}");
        let parsed2: Value = serde_json::from_str(out2.trim()).unwrap();
        assert_eq!(parsed2["data"]["paper_key"], "OCRKEY01");

        // 3. Read by DOI with source=pdf on un-OCR'd paper -> honest PDF_SOURCE_REQUIRES_OCR error!
        let argv_unocr = vec![
            "read".into(),
            "--source".into(),
            "pdf".into(),
            "--json".into(),
            "--".into(),
            "10.1126/science.abc1234".into(),
        ];
        let (rc3, out3, _) = try_handle_read_cli(&vault, &argv_unocr).expect("handled");
        assert_eq!(rc3, 1);
        let parsed3: Value = serde_json::from_str(out3.trim()).unwrap();
        assert_eq!(parsed3["ok"], false);
        assert_eq!(parsed3["error"]["code"], "PDF_SOURCE_REQUIRES_OCR");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_sch003_bm25_retrieve_reports_honest_partial_coverage() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let root = std::env::temp_dir().join(format!(
            "pf_sch003_cov_{}_{nanos}",
            std::process::id()
        ));
        let vault = root.join("vault");
        let idx_dir = vault.join(".paperforge/indexes");
        fs::create_dir_all(&idx_dir).unwrap();
        fs::write(
            vault.join("paperforge.json"),
            r#"{"schema_version":2,"vault_config":{"system_dir":".paperforge"}}"#,
        )
        .unwrap();

        let db_path = idx_dir.join("paperforge.db");
        let conn = Connection::open(&db_path).unwrap();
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
                paper_root TEXT,
                pdf_path TEXT
            );
            CREATE TABLE body_units (
                unit_id TEXT PRIMARY KEY,
                paper_id TEXT,
                block_id TEXT,
                page INTEGER,
                section_title TEXT,
                text TEXT,
                indexable INTEGER DEFAULT 1
            );
            CREATE VIRTUAL TABLE body_units_fts USING fts5(
                unit_id, paper_id, text
            );
            INSERT INTO papers VALUES ('P1','p12024','Paper 1','2024','','J','A','AI','done',1,'','');
            INSERT INTO papers VALUES ('P2','p22024','Paper 2','2024','','J','B','AI','done',1,'','');
            INSERT INTO papers VALUES ('P3','p32024','Paper 3','2024','','J','C','AI','pending',1,'','');
            INSERT INTO papers VALUES ('P4','p42024','Paper 4','2024','','J','D','AI','pending',1,'','');
            INSERT INTO papers VALUES ('P5','p52024','Paper 5','2024','','J','E','AI','pending',0,'','');
            INSERT INTO body_units VALUES ('P1:b1','P1','b1',1,'Intro','alpha kinase pathway',1);
            INSERT INTO body_units VALUES ('P2:b1','P2','b1',2,'Methods','beta receptor assay',1);
            INSERT INTO body_units_fts VALUES ('P1:b1','P1','alpha kinase pathway');
            INSERT INTO body_units_fts VALUES ('P2:b1','P2','beta receptor assay');",
        )
        .unwrap();
        drop(conn);

        let res = try_retrieve_bm25_native_with_filter(
            &vault, "kinase", 10, None, None, None, true, None, None,
        )
        .expect("bm25 handled")
        .expect("bm25 ok");
        assert_eq!(res["route_explanation"]["crosslingual_effective"], false);
        assert_eq!(res["coverage"]["total_papers"], 5);
        assert_eq!(res["coverage"]["ocr_indexed_papers"], 2);
        assert_eq!(res["coverage"]["vector_indexed_papers"], 0);
        assert_eq!(res["coverage"]["unindexed_papers"], 3);
        assert_eq!(res["coverage"]["complete"], false);

        // Warm cache hit returns identical result.
        let res2 = try_retrieve_bm25_native_with_filter(
            &vault, "kinase", 10, None, None, None, true, None, None,
        )
        .expect("bm25 warm")
        .expect("bm25 warm ok");
        assert_eq!(res, res2);

        // Paper board warm hit & invalidation on SQLite write.
        let b1 = build_paper_board_native(&vault, "P1").expect("board cold");
        let b2 = build_paper_board_native(&vault, "P1").expect("board warm");
        assert_eq!(b1, b2);
        assert_eq!(b1["paper"]["title"], "Paper 1");
        {
            let rw = Connection::open(&db_path).unwrap();
            rw.execute("UPDATE papers SET title = 'Paper 1 Updated' WHERE zotero_key = 'P1'", [])
                .unwrap();
            rw.execute(
                "INSERT INTO papers VALUES ('P6','p62024','Paper 6','2024','','J','F','AI','pending',0,'','')",
                [],
            )
            .unwrap();
        }
        crate::db_pool::invalidate_db_path(&db_path);
        let b3 = build_paper_board_native(&vault, "P1").expect("board after write");
        assert_eq!(b3["paper"]["title"], "Paper 1 Updated");
        let res3 = try_retrieve_bm25_native_with_filter(
            &vault, "kinase", 10, None, None, None, true, None, None,
        )
        .expect("bm25 after write")
        .expect("bm25 after write ok");
        assert_eq!(res3["coverage"]["total_papers"], 6);

        let _ = fs::remove_dir_all(&root);
    }
}
