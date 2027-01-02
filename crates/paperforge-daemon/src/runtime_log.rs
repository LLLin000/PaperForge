//! Rotating JSONL runtime logger with mandatory secret/path redaction and
//! an in-memory ring buffer for instant `logs.tail` and `diagnostics.bundle` RPCs.
//!
//! Writes to `~/.paperforge/logs/daemon.jsonl` (honoring `PAPERFORGE_HOME`),
//! rotating at 3 MiB and keeping at most 2 files (`daemon.jsonl`, `daemon.jsonl.1`).
//! Disk errors never panic and never prevent in-memory logging.

use crate::config_ops::PF_VERSION;
use crate::mcp::{format_unix_iso_utc, paperforge_home_dir};
use crate::platform::lock_or_recover;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, VecDeque};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

pub const DEFAULT_MAX_LOG_BYTES: u64 = 3 * 1024 * 1024;
pub const DEFAULT_RING_CAPACITY: usize = 500;
const MAX_TAIL_LIMIT: usize = 500;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RuntimeLogEntry {
    pub ts: String,
    pub ts_ms: u64,
    pub level: String,
    pub component: String,
    pub event: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub req_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub meta: Option<Value>,
}

struct LoggerInner {
    ring: VecDeque<RuntimeLogEntry>,
    max_bytes: u64,
    ring_capacity: usize,
    log_path: Option<PathBuf>,
    rotated_ever: bool,
}

pub struct RuntimeLogger {
    inner: Mutex<LoggerInner>,
}

impl RuntimeLogger {
    pub fn new(log_path: Option<PathBuf>, max_bytes: u64, ring_capacity: usize) -> Self {
        let rotated_ever = log_path
            .as_deref()
            .map(|p| backup_log_path(p).is_file())
            .unwrap_or(false);
        Self {
            inner: Mutex::new(LoggerInner {
                ring: VecDeque::with_capacity(ring_capacity.min(DEFAULT_RING_CAPACITY)),
                max_bytes: max_bytes.max(256),
                ring_capacity: ring_capacity.max(1),
                log_path,
                rotated_ever,
            }),
        }
    }

    pub fn log_entry(
        &self,
        level: &str,
        component: &str,
        event: &str,
        req_id: Option<&str>,
        duration_ms: Option<u64>,
        code: Option<&str>,
        message: &str,
        meta: Option<Value>,
    ) {
        let ts_ms = now_unix_ms();
        let norm_level = normalize_level(level);
        let entry = RuntimeLogEntry {
            ts: format_unix_ms_iso_utc(ts_ms),
            ts_ms,
            level: norm_level.to_string(),
            component: redact_sensitive_text(component),
            event: redact_sensitive_text(event),
            req_id: req_id.map(redact_sensitive_text),
            duration_ms,
            code: code.map(redact_sensitive_text),
            message: redact_sensitive_text(message),
            meta: meta.map(|m| redact_sensitive_value(&m)),
        };

        let line = match serde_json::to_string(&entry) {
            Ok(s) => s,
            Err(_) => return,
        };

        let mut guard = lock_or_recover(&self.inner);
        if guard.ring.len() >= guard.ring_capacity {
            guard.ring.pop_front();
        }
        guard.ring.push_back(entry);

        if let Some(ref path) = guard.log_path.clone() {
            let max_bytes = guard.max_bytes;
            if write_line_with_rotation(path, &line, max_bytes) {
                guard.rotated_ever = true;
            }
        }
    }

    pub fn tail(
        &self,
        limit: Option<usize>,
        level: Option<&str>,
        component: Option<&str>,
        since_ms: Option<u64>,
        req_id: Option<&str>,
    ) -> Value {
        let cap = limit.unwrap_or(100).clamp(1, MAX_TAIL_LIMIT);
        let min_rank = level
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(level_rank);
        let comp_filter = component
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_ascii_lowercase());
        let req_filter = req_id.map(str::trim).filter(|s| !s.is_empty());

        let guard = lock_or_recover(&self.inner);
        let mut entries: Vec<RuntimeLogEntry> = guard
            .ring
            .iter()
            .filter(|e| {
                if let Some(min) = min_rank {
                    if level_rank(&e.level) < min {
                        return false;
                    }
                }
                if let Some(ref cf) = comp_filter {
                    if !e.component.eq_ignore_ascii_case(cf) {
                        return false;
                    }
                }
                if let Some(since) = since_ms {
                    if e.ts_ms < since {
                        return false;
                    }
                }
                if let Some(rf) = req_filter {
                    if e.req_id.as_deref() != Some(rf) {
                        return false;
                    }
                }
                true
            })
            .cloned()
            .collect();

        if entries.len() > cap {
            let drop_n = entries.len() - cap;
            entries.drain(0..drop_n);
        }

        let (total_bytes, backup_exists) = guard
            .log_path
            .as_deref()
            .map(log_disk_stats)
            .unwrap_or((0, false));
        let path_str = guard
            .log_path
            .as_deref()
            .map(|p| redact_sensitive_text(&p.to_string_lossy()))
            .unwrap_or_default();

        json!({
            "ok": true,
            "entries": entries,
            "path": path_str,
            "total_bytes": total_bytes,
            "rotated": guard.rotated_ever || backup_exists,
        })
    }

    pub fn log_path(&self) -> Option<PathBuf> {
        lock_or_recover(&self.inner).log_path.clone()
    }
}

fn backup_log_path(log_path: &Path) -> PathBuf {
    let mut name = log_path
        .file_name()
        .map(|n| n.to_os_string())
        .unwrap_or_else(|| "daemon.jsonl".into());
    name.push(".1");
    log_path.with_file_name(name)
}

fn log_disk_stats(log_path: &Path) -> (u64, bool) {
    let cur = fs::metadata(log_path).map(|m| m.len()).unwrap_or(0);
    let backup = backup_log_path(log_path);
    let backup_len = fs::metadata(&backup).map(|m| m.len()).unwrap_or(0);
    (cur.saturating_add(backup_len), backup_len > 0 || backup.is_file())
}

/// Append `line` + `\n` to `log_path`, rotating to `.1` first if needed.
/// Returns `true` if a rotation happened during this call.
fn write_line_with_rotation(log_path: &Path, line: &str, max_bytes: u64) -> bool {
    let Some(parent) = log_path.parent() else {
        return false;
    };
    if fs::create_dir_all(parent).is_err() {
        return false;
    }

    let line_bytes = line.len().saturating_add(1) as u64;
    let cur_len = fs::metadata(log_path).map(|m| m.len()).unwrap_or(0);
    let mut did_rotate = false;

    if cur_len > 0 && cur_len.saturating_add(line_bytes) > max_bytes {
        let backup = backup_log_path(log_path);
        let _ = fs::remove_file(&backup);
        if fs::rename(log_path, &backup).is_ok() {
            did_rotate = true;
        }
    }

    let Ok(mut file) = OpenOptions::new().create(true).append(true).open(log_path) else {
        return did_rotate;
    };
    let _ = file.write_all(line.as_bytes());
    let _ = file.write_all(b"\n");
    let _ = file.flush();
    did_rotate
}

fn normalize_level(level: &str) -> &'static str {
    match level.trim().to_ascii_lowercase().as_str() {
        "debug" | "trace" => "debug",
        "warn" | "warning" => "warn",
        "error" | "err" | "fatal" => "error",
        _ => "info",
    }
}

fn level_rank(level: &str) -> u8 {
    match normalize_level(level) {
        "debug" => 0,
        "info" => 1,
        "warn" => 2,
        "error" => 3,
        _ => 1,
    }
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn format_unix_ms_iso_utc(ts_ms: u64) -> String {
    let secs = ts_ms / 1000;
    let ms = ts_ms % 1000;
    let base = format_unix_iso_utc(secs);
    if let Some(stem) = base.strip_suffix('Z') {
        format!("{stem}.{ms:03}Z")
    } else {
        base
    }
}

fn default_log_path() -> Option<PathBuf> {
    Some(paperforge_home_dir()?.join("logs").join("daemon.jsonl"))
}

fn started_at() -> Instant {
    static START: OnceLock<Instant> = OnceLock::new();
    *START.get_or_init(Instant::now)
}

fn global_logger() -> &'static RuntimeLogger {
    static LOGGER: OnceLock<RuntimeLogger> = OnceLock::new();
    LOGGER.get_or_init(|| {
        let _ = started_at();
        RuntimeLogger::new(
            default_log_path(),
            DEFAULT_MAX_LOG_BYTES,
            DEFAULT_RING_CAPACITY,
        )
    })
}

/// Initialize the global rotating daemon logger and uptime clock.
pub fn init() {
    let _ = started_at();
    let _ = global_logger();
}

pub fn uptime_ms() -> u64 {
    started_at().elapsed().as_millis() as u64
}

#[allow(clippy::too_many_arguments)]
pub fn log_entry(
    level: &str,
    component: &str,
    event: &str,
    req_id: Option<&str>,
    duration_ms: Option<u64>,
    code: Option<&str>,
    message: &str,
    meta: Option<Value>,
) {
    global_logger().log_entry(
        level,
        component,
        event,
        req_id,
        duration_ms,
        code,
        message,
        meta,
    );
}

pub fn info(component: &str, event: &str, message: &str) {
    log_entry("info", component, event, None, None, None, message, None);
}

#[allow(dead_code)]
pub fn warn(component: &str, event: &str, message: &str) {
    log_entry("warn", component, event, None, None, None, message, None);
}

#[allow(dead_code)]
pub fn error(component: &str, event: &str, code: Option<&str>, message: &str) {
    log_entry("error", component, event, None, None, code, message, None);
}

pub fn tail(
    limit: Option<usize>,
    level: Option<&str>,
    component: Option<&str>,
    since_ms: Option<u64>,
    req_id: Option<&str>,
) -> Value {
    global_logger().tail(limit, level, component, since_ms, req_id)
}

fn collect_safe_config_summary(vault: Option<&Path>) -> Value {
    let mut summary = Map::new();
    summary.insert(
        "paperforge_home_configured".to_string(),
        json!(std::env::var("PAPERFORGE_HOME")
            .ok()
            .is_some_and(|v| !v.trim().is_empty())),
    );
    summary.insert(
        "push_enabled".to_string(),
        json!(std::env::var("PAPERFORGE_DAEMON_PUSH")
            .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
            .unwrap_or(false)),
    );
    if let Some(vp) = vault {
        match crate::config_ops::load_canonical_config(vp) {
            Ok(loaded) => {
                summary.insert("vault_config_status".to_string(), json!("ok"));
                if let Some(sv) = loaded.doc.get("schema_version") {
                    summary.insert("schema_version".to_string(), sv.clone());
                }
                for key in [
                    "ocr_provider",
                    "trans_provider",
                    "trans_target_lang",
                    "local_embedding_enabled",
                    "agent_platform",
                ] {
                    if let Some(v) = loaded.doc.get(key) {
                        summary.insert(key.to_string(), v.clone());
                    }
                }
            }
            Err(issue) => {
                summary.insert("vault_config_status".to_string(), json!(issue.code()));
            }
        }
    }
    redact_sensitive_value(&Value::Object(summary))
}

fn locate_paperforge_db(vault: &Path) -> (PathBuf, &'static str) {
    let engine_dir = crate::query_ops::resolve_engine_dir(vault);
    let candidates = [
        (engine_dir.join("indexes").join("paperforge.db"), "engine_indexes"),
        (engine_dir.join("paperforge.db"), "engine_root"),
        (
            vault.join(".paperforge").join("indexes").join("paperforge.db"),
            "dot_paperforge_indexes",
        ),
        (vault.join("System").join("paperforge.db"), "legacy_system"),
    ];
    for (path, label) in &candidates {
        if path.is_file() {
            return (path.clone(), label);
        }
    }
    (candidates[0].0.clone(), "missing")
}

fn collect_vault_stats(vault: &Path) -> Value {
    let (db_path, db_location) = locate_paperforge_db(vault);
    let db_exists = db_path.is_file();
    let db_bytes = fs::metadata(&db_path).map(|m| m.len()).unwrap_or(0);
    let config_exists = vault.join("paperforge.json").is_file();
    let mut paper_count: Option<i64> = None;
    if db_exists {
        if let Ok(conn) = rusqlite::Connection::open_with_flags(
            &db_path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        ) {
            let _ = conn.busy_timeout(std::time::Duration::from_millis(200));
            paper_count = conn
                .query_row("SELECT COUNT(*) FROM papers", [], |row| row.get(0))
                .ok();
        }
    }
    json!({
        "config_exists": config_exists,
        "paperforge_db_exists": db_exists,
        "paperforge_db_bytes": db_bytes,
        "paperforge_db_location": db_location,
        "paper_count": paper_count,
    })
}

fn is_file_executable(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::metadata(path)
            .map(|m| m.permissions().mode() & 0o111 != 0)
            .unwrap_or(false)
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn companion_names(base_name: &str) -> Vec<String> {
    if cfg!(windows) {
        vec![format!("{base_name}.exe"), base_name.to_string()]
    } else {
        vec![base_name.to_string()]
    }
}

fn find_unverified_companion_path(env_var: &str, base_names: &[&str]) -> Option<PathBuf> {
    if let Ok(raw) = std::env::var(env_var) {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    if let Ok(cur_exe) = std::env::current_exe() {
        if let Some(dir) = cur_exe.parent() {
            for base in base_names {
                for name in companion_names(base) {
                    let cand = dir.join(name);
                    if cand.is_file() {
                        return Some(cand);
                    }
                }
            }
        }
    }
    if let Some(home_bin) = paperforge_home_dir().map(|h| h.join("bin")) {
        for base in base_names {
            for name in companion_names(base) {
                let cand = home_bin.join(name);
                if cand.is_file() {
                    return Some(cand);
                }
            }
        }
    }
    None
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for (idx, ch) in s.chars().enumerate() {
        if idx >= max_chars {
            out.push_str("...");
            break;
        }
        out.push(ch);
    }
    out
}

const COMPANION_VERSION_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(2000);
const COMPANION_VERSION_FAILURE_TTL: std::time::Duration = std::time::Duration::from_secs(30);

fn read_trans_meta_version_fallback(path: &Path) -> Option<String> {
    let mut candidates = Vec::with_capacity(2);
    if let Some(parent) = path.parent() {
        candidates.push(parent.join(".trans-meta.json"));
    }
    if let Some(home) = paperforge_home_dir() {
        let managed = home.join("bin").join(".trans-meta.json");
        if !candidates.iter().any(|p| p == &managed) {
            candidates.push(managed);
        }
    }
    for meta_path in candidates {
        let Ok(raw) = fs::read_to_string(meta_path) else {
            continue;
        };
        let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let Some(tag) = parsed.get("tag").and_then(Value::as_str).map(str::trim) else {
            continue;
        };
        let norm = tag.trim_start_matches(['v', 'V']).trim();
        let safe = redact_sensitive_text(norm);
        if !safe.is_empty() {
            return Some(truncate_chars(&safe, 64));
        }
    }
    None
}

fn lookup_cached_companion_version(
    cache: &HashMap<(PathBuf, u64, u64), (Option<String>, Instant)>,
    key: &(PathBuf, u64, u64),
    now: Instant,
) -> Option<Option<String>> {
    let (val, stored_at) = cache.get(key)?;
    if val.is_some() || now.saturating_duration_since(*stored_at) < COMPANION_VERSION_FAILURE_TTL {
        Some(val.clone())
    } else {
        None
    }
}

fn probe_companion_version_cached(path: &Path) -> Option<String> {
    type CacheMap = HashMap<(PathBuf, u64, u64), (Option<String>, Instant)>;
    static CACHE: OnceLock<Mutex<CacheMap>> = OnceLock::new();

    let meta = fs::metadata(path).ok()?;
    let len = meta.len();
    let mtime_secs = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let key = (path.to_path_buf(), len, mtime_secs);

    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let now = Instant::now();
    if let Some(cached) = lookup_cached_companion_version(&lock_or_recover(cache), &key, now) {
        return cached;
    }

    let is_trans = path
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.to_ascii_lowercase().contains("paperforge-trans"));
    let version = probe_binary_version_with_timeout(path, COMPANION_VERSION_TIMEOUT)
        .or_else(|| if is_trans { read_trans_meta_version_fallback(path) } else { None });
    lock_or_recover(cache).insert(key, (version.clone(), Instant::now()));
    version
}

fn probe_binary_version_with_timeout(path: &Path, timeout: std::time::Duration) -> Option<String> {
    use std::io::Read;
    use std::process::{Command, Stdio};

    let mut cmd = Command::new(path);
    cmd.arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }

    let mut child = cmd.spawn().ok()?;
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return None;
                }
                let mut buf = String::new();
                if let Some(stdout) = child.stdout.take() {
                    let _ = stdout.take(512).read_to_string(&mut buf);
                }
                let first_line = buf.lines().map(str::trim).find(|l| !l.is_empty())?;
                let safe = redact_sensitive_text(first_line);
                return (!safe.is_empty()).then(|| truncate_chars(&safe, 64));
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

fn build_companion_entry(resolved: Option<PathBuf>, fallback: Option<PathBuf>) -> Value {
    let candidate = resolved.or(fallback);
    let Some(path) = candidate else {
        return json!({
            "installed": false,
            "executable": false,
            "version": Value::Null,
        });
    };
    let installed = path.is_file();
    let executable = installed && is_file_executable(&path);
    let version = if executable {
        probe_companion_version_cached(&path)
    } else {
        None
    };
    json!({
        "installed": installed,
        "executable": executable,
        "version": version,
    })
}

fn resolve_managed_companion_bin(env_var: &str, base_names: &[&str]) -> Option<PathBuf> {
    if let Ok(raw) = std::env::var(env_var) {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if is_file_executable(&p) {
                return Some(p);
            }
        }
    }
    if let Ok(cur_exe) = std::env::current_exe() {
        if let Some(dir) = cur_exe.parent() {
            for base in base_names {
                for name in companion_names(base) {
                    let cand = dir.join(name);
                    if is_file_executable(&cand) {
                        return Some(cand);
                    }
                }
            }
        }
    }
    if let Some(home_bin) = paperforge_home_dir().map(|h| h.join("bin")) {
        for base in base_names {
            for name in companion_names(base) {
                let cand = home_bin.join(name);
                if is_file_executable(&cand) {
                    return Some(cand);
                }
            }
        }
    }
    None
}

fn collect_companion_inventory() -> Value {
    let (ocr_entry, trans_entry, fetch_entry, embed_entry) = std::thread::scope(|s| {
        let ocr_h = s.spawn(|| {
            let ocr_resolved = resolve_managed_companion_bin(
                "PAPERFORGE_OCR_BIN",
                &["paperforge-ocr-rs", "paperforge-ocr"],
            )
            .or_else(crate::sdk_bridge::resolve_standalone_ocr_rs_bin);
            build_companion_entry(
                ocr_resolved,
                find_unverified_companion_path(
                    "PAPERFORGE_OCR_BIN",
                    &["paperforge-ocr-rs", "paperforge-ocr"],
                ),
            )
        });
        let trans_h = s.spawn(|| {
            let trans_resolved =
                resolve_managed_companion_bin("PAPERFORGE_TRANS_BIN", &["paperforge-trans"])
                    .or_else(crate::tool_bridges::resolve_trans_binary);
            build_companion_entry(
                trans_resolved,
                find_unverified_companion_path("PAPERFORGE_TRANS_BIN", &["paperforge-trans"]),
            )
        });
        let fetch_h = s.spawn(|| {
            let fetch_env = std::env::var("PAPERFORGE_FETCH_BIN").ok();
            let cur_exe = std::env::current_exe().ok();
            let path_env = std::env::var_os("PATH");
            let fetch_resolved =
                resolve_managed_companion_bin("PAPERFORGE_FETCH_BIN", &["paperforge-fetch"])
                    .or_else(|| {
                        crate::tool_bridges::resolve_companion_binary_with(
                            fetch_env.as_deref(),
                            cur_exe.as_deref(),
                            path_env.as_deref(),
                            "paperforge-fetch",
                        )
                    });
            build_companion_entry(
                fetch_resolved,
                find_unverified_companion_path("PAPERFORGE_FETCH_BIN", &["paperforge-fetch"]),
            )
        });
        let embed_h = s.spawn(|| {
            let embed_resolved =
                resolve_managed_companion_bin("PAPERFORGE_EMBED_BIN", &["paperforge-embed"])
                    .or_else(crate::embed_bridge::resolve_embed_binary);
            build_companion_entry(
                embed_resolved,
                find_unverified_companion_path("PAPERFORGE_EMBED_BIN", &["paperforge-embed"]),
            )
        });
        let missing = || {
            json!({
                "installed": false,
                "executable": false,
                "version": Value::Null,
            })
        };
        (
            ocr_h.join().unwrap_or_else(|_| missing()),
            trans_h.join().unwrap_or_else(|_| missing()),
            fetch_h.join().unwrap_or_else(|_| missing()),
            embed_h.join().unwrap_or_else(|_| missing()),
        )
    });

    json!({
        "paperforge-ocr": ocr_entry,
        "paperforge-trans": trans_entry,
        "paperforge-fetch": fetch_entry,
        "paperforge-embed": embed_entry,
    })
}

fn collect_environment_summary(vault: Option<&Path>) -> Value {
    let zotero_dir = if let Some(vp) = vault {
        let (configured, explicit) = match crate::config_ops::load_canonical_config(vp) {
            Ok(loaded) => {
                let raw = loaded
                    .doc
                    .get("zotero_data_dir")
                    .or_else(|| loaded.doc.get("zotero_dir"))
                    .and_then(Value::as_str)
                    .map(|s| s.to_string());
                let is_explicit = raw.as_deref().is_some_and(|s| !s.trim().is_empty());
                (raw, is_explicit)
            }
            Err(_) => (None, false),
        };
        crate::sync_ops::resolve_zotero_dir_for_vault(vp, configured.as_deref(), explicit)
    } else {
        crate::native_engines::env_or_auto_detect_zotero_data_dir()
    };
    let zotero_dir_readable = zotero_dir
        .as_deref()
        .is_some_and(|p| p.is_dir() && fs::read_dir(p).is_ok());

    let proxy_env_configured = [
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
    ]
    .iter()
    .any(|k| {
        std::env::var(k)
            .ok()
            .is_some_and(|v| !v.trim().is_empty())
    });

    let probe_target = vault
        .map(Path::to_path_buf)
        .or_else(paperforge_home_dir)
        .or_else(|| std::env::current_dir().ok());
    let free_disk_mb = probe_target
        .as_deref()
        .and_then(crate::platform::disk_space_stats)
        .map(|(avail_bytes, _)| avail_bytes / (1024 * 1024));

    json!({
        "zotero_dir_readable": zotero_dir_readable,
        "proxy_env_configured": proxy_env_configured,
        "free_disk_mb": free_disk_mb,
    })
}

fn collect_health_audit_summary(vault: &Path) -> Value {
    let engine_dir = crate::query_ops::resolve_engine_dir(vault);
    let primary = engine_dir.join("logs").join("health-audit.jsonl");
    let fallback = vault
        .join(".paperforge")
        .join("logs")
        .join("health-audit.jsonl");
    let audit_path = if primary.is_file() {
        primary
    } else if fallback.is_file() {
        fallback
    } else {
        return json!({
            "present": false,
            "count": 0,
            "last_ts": Value::Null,
            "last_ok": Value::Null,
            "last_finding_count": Value::Null,
        });
    };

    let Ok(raw) = fs::read_to_string(&audit_path) else {
        return json!({
            "present": true,
            "readable": false,
            "count": 0,
            "last_ts": Value::Null,
            "last_ok": Value::Null,
            "last_finding_count": Value::Null,
        });
    };

    let mut count: usize = 0;
    let mut last_event: Option<Value> = None;
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(parsed) = serde_json::from_str::<Value>(trimmed) {
            count += 1;
            last_event = Some(parsed);
        }
    }

    let (last_ts, last_ok, last_finding_count, last_action) = match last_event {
        Some(ev) => {
            let ts = ev
                .get("timestamp")
                .or_else(|| ev.get("ts"))
                .and_then(Value::as_str)
                .map(redact_sensitive_text);
            let ok = ev.get("ok").and_then(Value::as_bool).or_else(|| {
                ev.get("status").and_then(Value::as_str).map(|s| {
                    matches!(
                        s.trim().to_ascii_lowercase().as_str(),
                        "ok" | "success" | "completed" | "applied" | "clean"
                    )
                })
            });
            let finding_count = ev
                .get("finding_count")
                .or_else(|| ev.get("affected_count"))
                .and_then(Value::as_u64);
            let action = ev
                .get("action")
                .and_then(Value::as_str)
                .map(redact_sensitive_text);
            (ts, ok, finding_count, action)
        }
        None => (None, None, None, None),
    };

    json!({
        "present": true,
        "readable": true,
        "count": count,
        "last_ts": last_ts,
        "last_ok": last_ok,
        "last_finding_count": last_finding_count,
        "last_action": last_action,
    })
}

fn is_noisy_rpc_unknown_ok(entry: &Value) -> bool {
    let comp = entry.get("component").and_then(Value::as_str).unwrap_or("");
    if !comp.eq_ignore_ascii_case("rpc") {
        return false;
    }
    let msg = entry
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if msg.eq_ignore_ascii_case("rpc unknown ok") {
        return true;
    }
    let event = entry.get("event").and_then(Value::as_str).unwrap_or("");
    let op = entry
        .get("meta")
        .and_then(|m| m.get("op"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let ok = entry
        .get("meta")
        .and_then(|m| m.get("ok"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    event == "request" && op.eq_ignore_ascii_case("unknown") && ok
}

fn is_failed_rpc_entry(entry: &Value) -> bool {
    let comp = entry.get("component").and_then(Value::as_str).unwrap_or("");
    if !comp.eq_ignore_ascii_case("rpc") {
        return false;
    }
    let event = entry.get("event").and_then(Value::as_str).unwrap_or("");
    let meta_failed = entry
        .get("meta")
        .and_then(|m| m.get("ok"))
        .and_then(Value::as_bool)
        == Some(false);
    event == "request_failed" || event == "request_panic" || meta_failed
}

fn enrich_failed_rpc_entry(mut entry: Value) -> Value {
    if !is_failed_rpc_entry(&entry) {
        return entry;
    }
    let Some(obj) = entry.as_object_mut() else {
        return entry;
    };
    if !obj.contains_key("code") {
        if let Some(code) = obj
            .get("meta")
            .and_then(|m| m.get("code").or_else(|| m.get("error_code")))
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
        {
            obj.insert("code".to_string(), json!(redact_sensitive_text(code)));
        }
    }
    if !obj.contains_key("stderr_snippet") {
        let snippet_src = obj.get("meta").and_then(|m| {
            m.get("stderr_snippet")
                .or_else(|| m.get("stderr"))
                .or_else(|| m.get("error_message"))
                .or_else(|| m.get("error"))
                .and_then(Value::as_str)
        });
        if let Some(raw) = snippet_src.map(str::trim).filter(|s| !s.is_empty()) {
            let red = redact_sensitive_text(raw)
                .lines()
                .map(str::trim)
                .filter(|l| !l.is_empty())
                .collect::<Vec<_>>()
                .join(" ");
            if !red.is_empty() {
                obj.insert(
                    "stderr_snippet".to_string(),
                    json!(truncate_chars(&red, 200)),
                );
            }
        }
    }
    entry
}

fn filter_and_enrich_log_tail(entries: Vec<Value>, limit: usize) -> Vec<Value> {
    let mut filtered: Vec<Value> = entries
        .into_iter()
        .filter(|e| !is_noisy_rpc_unknown_ok(e))
        .map(enrich_failed_rpc_entry)
        .collect();
    if filtered.len() > limit {
        let drop_n = filtered.len() - limit;
        filtered.drain(0..drop_n);
    }
    filtered
}

fn collect_recent_error_entries(entries: &[Value], limit: usize) -> Vec<Value> {
    let mut errs: Vec<Value> = entries
        .iter()
        .filter(|e| {
            let lvl = e.get("level").and_then(Value::as_str).unwrap_or("");
            lvl.eq_ignore_ascii_case("error") || is_failed_rpc_entry(e)
        })
        .cloned()
        .map(enrich_failed_rpc_entry)
        .collect();
    if errs.len() > limit {
        let drop_n = errs.len() - limit;
        errs.drain(0..drop_n);
    }
    errs
}

pub fn build_redacted_diagnostics(include_vault_stats: bool, limit: usize) -> Value {
    build_redacted_diagnostics_with_context(None, include_vault_stats, limit)
}

pub fn build_redacted_diagnostics_with_context(
    vault: Option<&Path>,
    include_vault_stats: bool,
    limit: usize,
) -> Value {
    let cap = limit.clamp(1, MAX_TAIL_LIMIT);
    let fetch_cap = cap.saturating_mul(2).min(MAX_TAIL_LIMIT);
    let raw_tail_val = tail(Some(fetch_cap), None, None, None, None);
    let raw_entries: Vec<Value> = raw_tail_val
        .get("entries")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let log_tail = filter_and_enrich_log_tail(raw_entries.clone(), cap);
    let all_entries_val = tail(Some(MAX_TAIL_LIMIT), None, None, None, None);
    let all_entries = all_entries_val
        .get("entries")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or(raw_entries);
    let recent_errors = collect_recent_error_entries(&all_entries, cap.min(100));
    let log_path = global_logger()
        .log_path()
        .map(|p| redact_sensitive_text(&p.to_string_lossy()))
        .unwrap_or_default();
    let companions = collect_companion_inventory();
    let companions_ready = companions
        .as_object()
        .map(|m| {
            m.values()
                .filter(|v| {
                    v.get("installed").and_then(Value::as_bool) == Some(true)
                        && v.get("executable").and_then(Value::as_bool) == Some(true)
                })
                .count()
        })
        .unwrap_or(0);

    let mut out = Map::new();
    out.insert("ok".to_string(), json!(true));
    out.insert("daemon_version".to_string(), json!(PF_VERSION));
    out.insert("os".to_string(), json!(std::env::consts::OS));
    out.insert("arch".to_string(), json!(std::env::consts::ARCH));
    out.insert("pid".to_string(), json!(std::process::id()));
    out.insert("uptime_ms".to_string(), json!(uptime_ms()));
    out.insert("log_path".to_string(), json!(log_path));
    out.insert("log_tail".to_string(), Value::Array(log_tail));
    out.insert("recent_errors".to_string(), Value::Array(recent_errors));
    out.insert(
        "config_summary".to_string(),
        collect_safe_config_summary(vault),
    );
    out.insert("companions".to_string(), companions);
    out.insert("companions_ready".to_string(), json!(companions_ready));
    out.insert("environment".to_string(), collect_environment_summary(vault));
    if let Some(vp) = vault {
        out.insert(
            "health_audit_summary".to_string(),
            collect_health_audit_summary(vp),
        );
    }
    if include_vault_stats {
        if let Some(vp) = vault {
            out.insert("vault_stats".to_string(), collect_vault_stats(vp));
        } else {
            out.insert("vault_stats".to_string(), Value::Null);
        }
    }
    out.insert("redacted".to_string(), json!(true));
    redact_sensitive_value(&Value::Object(out))
}

// ============================================================================
// Redaction Engine (dependency-free, UTF-8 safe, never panics)
// ============================================================================

fn is_token_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b'+' | b'/' | b'=')
}

fn is_key_val_delim(c: char) -> bool {
    c.is_whitespace() || matches!(c, ';' | '&' | ',' | '"' | '\'' | ')' | ']' | '}' | '>')
}

fn is_boundary_before(s: &str, byte_idx: usize) -> bool {
    if byte_idx == 0 {
        return true;
    }
    !s[..byte_idx]
        .chars()
        .next_back()
        .is_some_and(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn redact_home_paths(input: &str) -> String {
    let mut s = input.to_string();

    // 1. Windows user paths: `<drive>:\Users\<name>\`, `<drive>:\\Users\\<name>\\`, or `<drive>:/Users/<name>/`
    {
        let mut out = String::with_capacity(s.len());
        let bytes = s.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            if i + 2 < bytes.len() && bytes[i].is_ascii_alphabetic() && bytes[i + 1] == b':' {
                let s1_start = i + 2;
                let s1_len = if bytes[s1_start..].starts_with(b"\\\\") {
                    2
                } else if bytes[s1_start] == b'\\' || bytes[s1_start] == b'/' {
                    1
                } else {
                    0
                };
                if s1_len > 0 {
                    let users_start = s1_start + s1_len;
                    if users_start + 6 <= bytes.len()
                        && s[users_start..users_start + 5].eq_ignore_ascii_case("users")
                    {
                        let s2_start = users_start + 5;
                        let s2_len = if bytes[s2_start..].starts_with(b"\\\\") {
                            2
                        } else if bytes[s2_start] == b'\\' || bytes[s2_start] == b'/' {
                            1
                        } else {
                            0
                        };
                        let before_ok = i == 0
                            || !s[..i]
                                .chars()
                                .next_back()
                                .is_some_and(|c| c.is_ascii_alphanumeric());
                        if s2_len > 0 && before_ok {
                            let sep = &s[s2_start..s2_start + s2_len];
                            let name_start = s2_start + s2_len;
                            let rest = &s[name_start..];
                            if let Some(rel_sep) = rest.find(|c: char| c == '\\' || c == '/') {
                                if rel_sep > 0 {
                                    let name_slice = &rest[..rel_sep];
                                    if !name_slice.chars().any(char::is_whitespace) {
                                        let tail_after = &rest[rel_sep..];
                                        let (trail_len, trail_sep) = if tail_after.starts_with("\\\\") {
                                            (2, "\\\\")
                                        } else if tail_after.starts_with('\\') {
                                            (1, "\\")
                                        } else {
                                            (1, sep)
                                        };
                                        out.push_str("<USER_HOME>");
                                        out.push_str(trail_sep);
                                        i = name_start + rel_sep + trail_len;
                                        continue;
                                    }
                                }
                            }
                        }
                    }
                }
            }
            let ch = s[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
        s = out;
    }

    // 2. POSIX user paths: `/Users/<name>/` and `/home/<name>/`
    for prefix in ["/Users/", "/home/"] {
        let mut out = String::with_capacity(s.len());
        let mut pos = 0;
        while pos < s.len() {
            let tail = &s[pos..];
            if let Some(rel) = tail.find(prefix) {
                let abs = pos + rel;
                let before_ok = abs == 0
                    || !s[..abs]
                        .chars()
                        .next_back()
                        .is_some_and(|c| c.is_ascii_alphanumeric() || c == '_');
                if !before_ok {
                    out.push_str(&s[pos..abs + prefix.len()]);
                    pos = abs + prefix.len();
                    continue;
                }
                let name_start = abs + prefix.len();
                let rest = &s[name_start..];
                if let Some(slash_rel) = rest.find('/') {
                    let name_slice = &rest[..slash_rel];
                    if !name_slice.is_empty()
                        && !name_slice
                            .chars()
                            .any(|c| c.is_whitespace() || matches!(c, '"' | '\'' | ';' | ',' | ')'))
                    {
                        out.push_str(&s[pos..abs]);
                        out.push_str("<USER_HOME>/");
                        pos = name_start + slash_rel + 1;
                        continue;
                    }
                }
                out.push_str(&s[pos..name_start]);
                pos = name_start;
            } else {
                out.push_str(tail);
                break;
            }
        }
        s = out;
    }

    s
}

fn redact_bearer(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut pos = 0;
    let needle = "bearer ";
    while pos < input.len() {
        let lower_tail = input[pos..].to_ascii_lowercase();
        if let Some(rel) = lower_tail.find(needle) {
            let start = pos + rel;
            if !is_boundary_before(input, start) {
                out.push_str(&input[pos..start + needle.len()]);
                pos = start + needle.len();
                continue;
            }
            let val_start = start + needle.len();
            let rest = &input[val_start..];
            let end_rel = rest
                .find(|c: char| is_key_val_delim(c) || c == ':')
                .unwrap_or(rest.len());
            if end_rel > 0 {
                out.push_str(&input[pos..val_start]);
                out.push_str("[REDACTED]");
                pos = val_start + end_rel;
            } else {
                out.push_str(&input[pos..val_start]);
                pos = val_start;
            }
        } else {
            out.push_str(&input[pos..]);
            break;
        }
    }
    out
}

fn redact_prefixed_token(input: &str, prefix: &str, min_suffix_len: usize) -> String {
    let mut out = String::with_capacity(input.len());
    let mut pos = 0;
    while pos < input.len() {
        let tail = &input[pos..];
        if let Some(rel) = tail.find(prefix) {
            let start = pos + rel;
            if !is_boundary_before(input, start) {
                out.push_str(&input[pos..start + prefix.len()]);
                pos = start + prefix.len();
                continue;
            }
            let val_start = start + prefix.len();
            let rest = input[val_start..].as_bytes();
            let mut len = 0;
            while len < rest.len() && is_token_char(rest[len]) && rest[len] != b'/' && rest[len] != b'.' && rest[len] != b'=' {
                len += 1;
            }
            if len >= min_suffix_len {
                out.push_str(&input[pos..start]);
                out.push_str(prefix);
                out.push_str("[REDACTED]");
                pos = val_start + len;
            } else {
                out.push_str(&input[pos..val_start]);
                pos = val_start;
            }
        } else {
            out.push_str(tail);
            break;
        }
    }
    out
}

fn redact_header_values(input: &str) -> String {
    let mut s = input.to_string();
    for header in ["set-cookie:", "cookie:", "authorization:", "x-feedback-key:"] {
        let mut out = String::with_capacity(s.len());
        let mut pos = 0;
        while pos < s.len() {
            let lower_tail = s[pos..].to_ascii_lowercase();
            if let Some(rel) = lower_tail.find(header) {
                let start = pos + rel;
                let before_ok = start == 0
                    || !s[..start]
                        .chars()
                        .next_back()
                        .is_some_and(|c| c.is_ascii_alphanumeric() || c == '-');
                if !before_ok {
                    out.push_str(&s[pos..start + header.len()]);
                    pos = start + header.len();
                    continue;
                }
                let val_start = start + header.len();
                out.push_str(&s[pos..val_start]);
                out.push_str(" [REDACTED]");
                let rest = &s[val_start..];
                let end_rel = rest
                    .find(|c: char| c == '\r' || c == '\n' || c == ')')
                    .unwrap_or(rest.len());
                pos = val_start + end_rel;
            } else {
                out.push_str(&s[pos..]);
                break;
            }
        }
        s = out;
    }
    s
}

fn redact_kv_secrets(input: &str) -> String {
    let mut s = input.to_string();
    const KV_KEYS: &[&str] = &[
        "x-feedback-key=",
        "authorization=",
        "api_key=",
        "apikey=",
        "password=",
        "passwd=",
        "cookie=",
        "secret=",
        "secret_key=",
        "access_token=",
        "refresh_token=",
        "token=",
        "jsessionid=",
        "phpsessid=",
        "session=",
    ];
    for key in KV_KEYS {
        let mut out = String::with_capacity(s.len());
        let mut pos = 0;
        while pos < s.len() {
            let lower_tail = s[pos..].to_ascii_lowercase();
            if let Some(rel) = lower_tail.find(key) {
                let start = pos + rel;
                let before_ok = start == 0
                    || !s[..start]
                        .chars()
                        .next_back()
                        .is_some_and(|c| c.is_ascii_alphanumeric() || c == '_');
                if !before_ok {
                    out.push_str(&s[pos..start + key.len()]);
                    pos = start + key.len();
                    continue;
                }
                let val_start = start + key.len();
                out.push_str(&s[pos..val_start]);
                out.push_str("[REDACTED]");
                let rest = &s[val_start..];
                let end_rel = rest.find(is_key_val_delim).unwrap_or(rest.len());
                pos = val_start + end_rel;
            } else {
                out.push_str(&s[pos..]);
                break;
            }
        }
        s = out;
    }

    // Dynamic WebVPN ticket cookies: `wengine_vpn_ticket...=<val>`
    let mut out = String::with_capacity(s.len());
    let mut pos = 0;
    let prefix = "wengine_vpn_ticket";
    while pos < s.len() {
        let lower_tail = s[pos..].to_ascii_lowercase();
        if let Some(rel) = lower_tail.find(prefix) {
            let start = pos + rel;
            let after_prefix = &s[start + prefix.len()..];
            if let Some(eq_rel) = after_prefix.find('=') {
                let key_suffix = &after_prefix[..eq_rel];
                if key_suffix
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-' || b == b'.')
                {
                    let val_start = start + prefix.len() + eq_rel + 1;
                    out.push_str(&s[pos..val_start]);
                    out.push_str("[REDACTED]");
                    let rest = &s[val_start..];
                    let end_rel = rest.find(is_key_val_delim).unwrap_or(rest.len());
                    pos = val_start + end_rel;
                    continue;
                }
            }
            out.push_str(&s[pos..start + prefix.len()]);
            pos = start + prefix.len();
        } else {
            out.push_str(&s[pos..]);
            break;
        }
    }
    out
}

fn is_email_local_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'%' | b'+' | b'-')
}

fn is_email_domain_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-')
}

fn redact_emails(input: &str) -> String {
    if !input.contains('@') {
        return input.to_string();
    }
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut cursor = 0;
    let mut i = 0;

    while i < bytes.len() {
        if bytes[i] == b'@' {
            let mut l = i;
            while l > cursor && is_email_local_byte(bytes[l - 1]) {
                l -= 1;
            }
            let mut r = i + 1;
            while r < bytes.len() && is_email_domain_byte(bytes[r]) {
                r += 1;
            }
            let local_len = i - l;
            let domain = &bytes[i + 1..r];
            let has_dot = domain.contains(&b'.');
            let tld_ok = domain
                .rsplit(|&b| b == b'.')
                .next()
                .is_some_and(|tld| tld.len() >= 2 && tld.iter().all(|b| b.is_ascii_alphabetic()));
            let valid_domain_edges = !domain.starts_with(b".")
                && !domain.ends_with(b".")
                && !domain.starts_with(b"-")
                && !domain.ends_with(b"-");
            if local_len >= 1 && domain.len() >= 4 && has_dot && tld_ok && valid_domain_edges {
                out.push_str(&input[cursor..l]);
                out.push_str("[REDACTED_EMAIL]");
                cursor = r;
                i = r;
                continue;
            }
        }
        i += 1;
    }
    out.push_str(&input[cursor..]);
    out
}

fn redact_url_userinfo(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut pos = 0;
    while pos < input.len() {
        let tail = &input[pos..];
        if let Some(rel) = tail.find("://") {
            let after_scheme = pos + rel + 3;
            let rest = &input[after_scheme..];
            let end_auth = rest
                .find(|c: char| c.is_whitespace() || matches!(c, '/' | '?' | '#' | '"' | '\'' | ')' | ']'))
                .unwrap_or(rest.len());
            let authority = &rest[..end_auth];
            if let Some(at_rel) = authority.rfind('@') {
                if at_rel > 0 {
                    out.push_str(&input[pos..after_scheme]);
                    out.push_str("[REDACTED]@");
                    pos = after_scheme + at_rel + 1;
                    continue;
                }
            }
            out.push_str(&input[pos..after_scheme]);
            pos = after_scheme;
        } else {
            out.push_str(tail);
            break;
        }
    }
    out
}

/// Redact sensitive tokens, cookies, credentials, emails, and user home paths.
pub fn redact_sensitive_text(input: &str) -> String {
    if input.is_empty() {
        return String::new();
    }
    let s = redact_home_paths(input);
    let s = redact_url_userinfo(&s);
    let s = redact_header_values(&s);
    let s = redact_bearer(&s);
    let s = redact_kv_secrets(&s);
    let s = redact_prefixed_token(&s, "sk-", 8);
    let s = redact_prefixed_token(&s, "AIza", 16);
    let s = redact_prefixed_token(&s, "ghp_", 16);
    let s = redact_prefixed_token(&s, "gho_", 16);
    let s = redact_prefixed_token(&s, "ghs_", 16);
    let s = redact_prefixed_token(&s, "ghu_", 16);
    let s = redact_prefixed_token(&s, "github_pat_", 16);
    redact_emails(&s)
}

fn is_sensitive_object_key(key: &str) -> bool {
    let k = key.trim().to_ascii_lowercase();
    if matches!(
        k.as_str(),
        "token"
            | "api_key"
            | "apikey"
            | "secret"
            | "password"
            | "passwd"
            | "cookie"
            | "authorization"
            | "ticket"
            | "proxy_auth"
            | "key"
            | "x-feedback-key"
            | "x_feedback_key"
            | "access_token"
            | "refresh_token"
            | "client_secret"
            | "jsessionid"
            | "session"
    ) {
        return true;
    }
    for sub in [
        "api_key",
        "apikey",
        "secret",
        "password",
        "passwd",
        "cookie",
        "authorization",
        "proxy_auth",
        "feedback_key",
        "feedback-key",
        "access_token",
        "refresh_token",
        "vpn_ticket",
    ] {
        if k.contains(sub) {
            return true;
        }
    }
    false
}

/// Recursively redact strings and mask sensitive object keys in any JSON value.
pub fn redact_sensitive_value(val: &Value) -> Value {
    match val {
        Value::String(s) => Value::String(redact_sensitive_text(s)),
        Value::Array(arr) => Value::Array(arr.iter().map(redact_sensitive_value).collect()),
        Value::Object(map) => {
            let mut out = Map::with_capacity(map.len());
            for (k, v) in map {
                if is_sensitive_object_key(k) {
                    let masked = match v {
                        Value::Null => Value::Null,
                        Value::Bool(b) => Value::Bool(*b),
                        Value::Object(_) | Value::Array(_) => redact_sensitive_value(v),
                        _ => Value::String("[REDACTED]".to_string()),
                    };
                    out.insert(k.clone(), masked);
                } else {
                    out.insert(k.clone(), redact_sensitive_value(v));
                }
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_log_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "pf_runtime_log_test_{tag}_{}_{}",
            std::process::id(),
            now_unix_ms()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn redacts_api_keys_bearer_cookies_tickets_and_emails() {
        let sample = concat!(
            "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig\n",
            "openai=sk-1234567890abcdef123456 ",
            "google=AIzaSyA1234567890abcdef123456 ",
            "gh=ghp_1234567890abcdef123456 ",
            "pat=github_pat_1234567890abcdef123456 ",
            "api_key=mysecretkey123&apikey=other456&password=pw999&passwd=pw888&",
            "token=tok777&secret=sec666&x-feedback-key=fbk555&",
            "wengine_vpn_ticketwebvpn_2020=abcdef123456; JSESSIONID=jsess999; SESSION=sess111; ",
            "contact=alice.smith@university.edu.cn"
        );
        let red = redact_sensitive_text(sample);
        for leaked in [
            "eyJhbGciOiJIUzI1NiJ9",
            "1234567890abcdef123456",
            "mysecretkey123",
            "other456",
            "pw999",
            "pw888",
            "tok777",
            "sec666",
            "fbk555",
            "abcdef123456",
            "jsess999",
            "sess111",
            "alice.smith@university.edu.cn",
        ] {
            assert!(!red.contains(leaked), "leaked `{leaked}` in: {red}");
        }
        assert!(red.contains("[REDACTED]"), "{red}");
        assert!(red.contains("[REDACTED_EMAIL]"), "{red}");
    }

    #[test]
    fn redacts_windows_macos_and_linux_home_paths() {
        let win = r"Failed reading C:\Users\Alice\vault\paper.pdf";
        assert_eq!(
            redact_sensitive_text(win),
            r"Failed reading <USER_HOME>\vault\paper.pdf"
        );
        let mac = "Loaded /Users/alice/Documents/paper.pdf";
        assert_eq!(
            redact_sensitive_text(mac),
            "Loaded <USER_HOME>/Documents/paper.pdf"
        );
        let linux = "Opened /home/bob/.paperforge/config.env";
        assert_eq!(
            redact_sensitive_text(linux),
            "Opened <USER_HOME>/.paperforge/config.env"
        );
    }

    #[test]
    fn redacts_sensitive_json_keys_recursively() {
        let v = json!({
            "token": "abc",
            "api_key": "xyz",
            "apikey": "123",
            "secret": "s1",
            "password": "p1",
            "cookie": "c1",
            "authorization": "Bearer 9999",
            "ticket": "t1",
            "proxy_auth": "user:pass",
            "key": "k1",
            "nested": {
                "msg": "email me at dev@example.org from /home/charlie/work/a.rs",
                "paper_key": "ABC12345",
                "has_token": true
            }
        });
        let r = redact_sensitive_value(&v);
        for k in [
            "token",
            "api_key",
            "apikey",
            "secret",
            "password",
            "cookie",
            "authorization",
            "ticket",
            "proxy_auth",
            "key",
        ] {
            assert_eq!(r[k], "[REDACTED]", "key {k} was not redacted: {r}");
        }
        assert_eq!(r["nested"]["paper_key"], "ABC12345");
        assert_eq!(r["nested"]["has_token"], true);
        let msg = r["nested"]["msg"].as_str().unwrap();
        assert!(!msg.contains("dev@example.org"), "{msg}");
        assert!(!msg.contains("/home/charlie/"), "{msg}");
        assert!(msg.contains("<USER_HOME>/work/a.rs"), "{msg}");
    }

    #[test]
    fn rotates_jsonl_file_and_keeps_at_most_two_files() {
        let dir = temp_log_dir("rotate");
        let log_path = dir.join("daemon.jsonl");
        let logger = RuntimeLogger::new(Some(log_path.clone()), 512, 100);

        for i in 0..20 {
            logger.log_entry(
                "info",
                "rpc",
                "request",
                Some(&format!("r{i}")),
                Some(i as u64),
                None,
                &format!("payload-padding-{i}-{}", "x".repeat(60)),
                None,
            );
        }

        let backup = backup_log_path(&log_path);
        assert!(log_path.is_file(), "active daemon.jsonl should exist");
        assert!(backup.is_file(), "rotated daemon.jsonl.1 should exist");
        assert!(
            !dir.join("daemon.jsonl.2").exists(),
            "should keep at most 2 log files"
        );

        let tail_val = logger.tail(Some(5), None, None, None, None);
        assert_eq!(tail_val["ok"], true);
        assert_eq!(tail_val["rotated"], true);
        assert!(tail_val["total_bytes"].as_u64().unwrap_or(0) > 0);
        assert_eq!(tail_val["entries"].as_array().unwrap().len(), 5);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn tail_filters_by_level_component_since_ms_and_req_id() {
        let dir = temp_log_dir("filter");
        let logger = RuntimeLogger::new(Some(dir.join("daemon.jsonl")), 64 * 1024, 50);

        logger.log_entry("debug", "rpc", "ping", Some("1"), Some(1), None, "ping", None);
        let t_mid = now_unix_ms();
        logger.log_entry("info", "daemon", "start", Some("2"), Some(2), None, "started", None);
        logger.log_entry(
            "error",
            "fetch",
            "probe_failed",
            Some("3"),
            Some(42),
            Some("TIMEOUT"),
            "gateway timeout",
            None,
        );

        let only_err = logger.tail(None, Some("error"), None, None, None);
        assert_eq!(only_err["entries"].as_array().unwrap().len(), 1);
        assert_eq!(only_err["entries"][0]["code"], "TIMEOUT");

        let only_fetch = logger.tail(None, None, Some("fetch"), None, None);
        assert_eq!(only_fetch["entries"].as_array().unwrap().len(), 1);

        let only_req2 = logger.tail(None, None, None, None, Some("2"));
        assert_eq!(only_req2["entries"].as_array().unwrap().len(), 1);
        assert_eq!(only_req2["entries"][0]["event"], "start");

        let since = logger.tail(None, None, None, Some(t_mid), None);
        let since_arr = since["entries"].as_array().unwrap();
        assert!(since_arr.iter().all(|e| e["ts_ms"].as_u64().unwrap() >= t_mid));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn diagnostics_bundle_returns_required_redacted_fields() {
        init();
        info("test", "bundle_check", "secret=should_not_leak");
        let bundle = build_redacted_diagnostics(false, 20);
        assert_eq!(bundle["ok"], true);
        assert_eq!(bundle["redacted"], true);
        assert!(bundle["daemon_version"].is_string());
        assert!(bundle["os"].is_string());
        assert!(bundle["arch"].is_string());
        assert!(bundle["pid"].is_u64());
        assert!(bundle["uptime_ms"].is_u64());
        assert!(bundle["log_path"].is_string());
        assert!(bundle["log_tail"].is_array());
        assert!(bundle["recent_errors"].is_array());
        assert!(bundle["config_summary"].is_object());
        assert!(bundle["companions"].is_object());
        assert!(bundle["companions_ready"].is_u64());
        assert!(bundle["environment"].is_object());
        assert!(bundle["environment"]["zotero_dir_readable"].is_boolean());
        assert!(bundle["environment"]["proxy_env_configured"].is_boolean());
        for comp in [
            "paperforge-ocr",
            "paperforge-trans",
            "paperforge-fetch",
            "paperforge-embed",
        ] {
            let entry = &bundle["companions"][comp];
            assert!(entry["installed"].is_boolean(), "missing installed for {comp}");
            assert!(entry["executable"].is_boolean(), "missing executable for {comp}");
            assert!(entry.get("path").is_none(), "must not leak raw path for {comp}");
        }
        assert!(!bundle.to_string().contains("should_not_leak"));
    }

    #[test]
    fn collect_vault_stats_reads_engine_indexes_db_and_paper_count() {
        let dir = temp_log_dir("vault_stats");
        let idx_dir = dir.join(".paperforge").join("indexes");
        fs::create_dir_all(&idx_dir).unwrap();
        let db_path = idx_dir.join("paperforge.db");
        {
            let conn = rusqlite::Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE papers (key TEXT PRIMARY KEY);
                 INSERT INTO papers (key) VALUES ('P1'), ('P2'), ('P3');",
            )
            .unwrap();
        }
        let stats = collect_vault_stats(&dir);
        assert_eq!(stats["paperforge_db_exists"], true);
        assert!(stats["paperforge_db_bytes"].as_u64().unwrap_or(0) > 0);
        assert_eq!(stats["paperforge_db_location"], "engine_indexes");
        assert_eq!(stats["paper_count"], 3);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn collect_vault_stats_falls_back_to_legacy_system_db() {
        let dir = temp_log_dir("vault_stats_legacy");
        let sys_dir = dir.join("System");
        fs::create_dir_all(&sys_dir).unwrap();
        let db_path = sys_dir.join("paperforge.db");
        {
            let conn = rusqlite::Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE papers (key TEXT PRIMARY KEY);
                 INSERT INTO papers (key) VALUES ('L1'), ('L2');",
            )
            .unwrap();
        }
        let stats = collect_vault_stats(&dir);
        assert_eq!(stats["paperforge_db_exists"], true);
        assert_eq!(stats["paperforge_db_location"], "legacy_system");
        assert_eq!(stats["paper_count"], 2);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn health_audit_summary_reads_count_last_ts_and_redacts_secrets() {
        let dir = temp_log_dir("health_audit");
        let log_dir = dir.join(".paperforge").join("logs");
        fs::create_dir_all(&log_dir).unwrap();
        let audit = log_dir.join("health-audit.jsonl");
        let content = concat!(
            r#"{"event_id":"e1","timestamp":"2027-01-01T00:00:00Z","action":"scan","check_id":"c1","finding_id":"f1","tier":1,"affected_count":2,"status":"ok","summary":"secret=abc"}"#,
            "\n",
            r#"{"event_id":"e2","timestamp":"2027-01-02T12:00:00Z","action":"apply","check_id":"c2","finding_id":"f2","tier":2,"affected_count":5,"status":"ok","summary":"C:\\Users\\Alice\\vault\\paper.pdf"}"#,
            "\n",
            "not-json-line\n"
        );
        fs::write(&audit, content).unwrap();

        let summary = collect_health_audit_summary(&dir);
        assert_eq!(summary["present"], true);
        assert_eq!(summary["readable"], true);
        assert_eq!(summary["count"], 2);
        assert_eq!(summary["last_ts"], "2027-01-02T12:00:00Z");
        assert_eq!(summary["last_ok"], true);
        assert_eq!(summary["last_finding_count"], 5);
        assert!(!summary.to_string().contains("Alice"));
        assert!(!summary.to_string().contains("secret=abc"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn filter_log_tail_drops_rpc_unknown_ok_and_adds_redacted_stderr_snippet() {
        let entries = vec![
            json!({
                "level": "info",
                "component": "rpc",
                "event": "request",
                "message": "rpc unknown ok",
                "meta": { "op": "unknown", "ok": true }
            }),
            json!({
                "level": "warn",
                "component": "rpc",
                "event": "request_failed",
                "code": "EXIT_1",
                "message": "rpc ocr.run failed (EXIT_1)",
                "meta": {
                    "op": "ocr.run",
                    "ok": false,
                    "stderr": "fatal at C:\\Users\\Alice\\p.pdf with sk-1234567890abcdef"
                }
            }),
        ];
        let filtered = filter_and_enrich_log_tail(entries.clone(), 10);
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0]["code"], "EXIT_1");
        let snippet = filtered[0]["stderr_snippet"].as_str().unwrap();
        assert!(!snippet.contains("Alice"), "{snippet}");
        assert!(!snippet.contains("1234567890abcdef"), "{snippet}");
        assert!(snippet.contains("<USER_HOME>"), "{snippet}");

        let errs = collect_recent_error_entries(&entries, 10);
        assert_eq!(errs.len(), 1);
        assert_eq!(errs[0]["event"], "request_failed");
        assert!(errs[0]["stderr_snippet"].is_string());
    }

    #[test]
    fn redacts_proxy_url_userinfo_and_escaped_windows_paths() {
        let raw = r#"proxy=http://alice:hunter2@proxy.internal:8080 path="C:\\Users\\Alice\\vault\\paper.pdf""#;
        let red = redact_sensitive_text(raw);
        assert!(!red.contains("hunter2"), "{red}");
        assert!(!red.contains("alice:hunter2"), "{red}");
        assert!(!red.contains("Alice"), "{red}");
        assert!(red.contains("http://[REDACTED]@proxy.internal:8080"), "{red}");
        assert!(red.contains(r"<USER_HOME>\\vault\\paper.pdf"), "{red}");
    }

    #[test]
    fn trans_meta_fallback_and_non_permanent_failure_cache() {
        let dir = temp_log_dir("trans_meta");
        let bin = dir.join("paperforge-trans.exe");
        fs::write(&bin, b"").unwrap();
        fs::write(
            dir.join(".trans-meta.json"),
            r#"{"tag":"v0.4.4","sha256":"abc"}"#,
        )
        .unwrap();
        assert_eq!(
            read_trans_meta_version_fallback(&bin).as_deref(),
            Some("0.4.4")
        );

        let key = (bin.clone(), 0u64, 0u64);
        let mut cache: HashMap<(PathBuf, u64, u64), (Option<String>, Instant)> = HashMap::new();
        let t0 = Instant::now();
        cache.insert(key.clone(), (None, t0));
        assert_eq!(
            lookup_cached_companion_version(&cache, &key, t0 + std::time::Duration::from_secs(5)),
            Some(None)
        );
        assert_eq!(
            lookup_cached_companion_version(&cache, &key, t0 + std::time::Duration::from_secs(31)),
            None
        );

        cache.insert(key.clone(), (Some("0.4.4".to_string()), t0));
        assert_eq!(
            lookup_cached_companion_version(&cache, &key, t0 + std::time::Duration::from_secs(600)),
            Some(Some("0.4.4".to_string()))
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
