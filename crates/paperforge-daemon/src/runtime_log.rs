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
use std::collections::VecDeque;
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

fn collect_vault_stats(vault: &Path) -> Value {
    let db_path = crate::query_ops::resolve_engine_dir(vault).join("paperforge.db");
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
        "paper_count": paper_count,
    })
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
    let log_tail_val = tail(Some(cap), None, None, None, None);
    let recent_err_val = tail(Some(cap.min(100)), Some("error"), None, None, None);
    let log_path = global_logger()
        .log_path()
        .map(|p| redact_sensitive_text(&p.to_string_lossy()))
        .unwrap_or_default();

    let mut out = Map::new();
    out.insert("ok".to_string(), json!(true));
    out.insert("daemon_version".to_string(), json!(PF_VERSION));
    out.insert("os".to_string(), json!(std::env::consts::OS));
    out.insert("arch".to_string(), json!(std::env::consts::ARCH));
    out.insert("pid".to_string(), json!(std::process::id()));
    out.insert("uptime_ms".to_string(), json!(uptime_ms()));
    out.insert("log_path".to_string(), json!(log_path));
    out.insert(
        "log_tail".to_string(),
        log_tail_val
            .get("entries")
            .cloned()
            .unwrap_or_else(|| json!([])),
    );
    out.insert(
        "recent_errors".to_string(),
        recent_err_val
            .get("entries")
            .cloned()
            .unwrap_or_else(|| json!([])),
    );
    out.insert(
        "config_summary".to_string(),
        collect_safe_config_summary(vault),
    );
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

    // 1. Windows user paths: `<drive>:\Users\<name>\` or `<drive>:/Users/<name>/`
    {
        let mut out = String::with_capacity(s.len());
        let bytes = s.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            if i + 9 <= bytes.len()
                && bytes[i].is_ascii_alphabetic()
                && bytes[i + 1] == b':'
                && (bytes[i + 2] == b'\\' || bytes[i + 2] == b'/')
                && s[i + 3..].len() >= 6
                && s[i + 3..i + 8].eq_ignore_ascii_case("users")
                && (bytes[i + 8] == b'\\' || bytes[i + 8] == b'/')
            {
                let before_ok = i == 0
                    || !s[..i]
                        .chars()
                        .next_back()
                        .is_some_and(|c| c.is_ascii_alphanumeric());
                if before_ok {
                    let sep = bytes[i + 8] as char;
                    let name_start = i + 9;
                    let rest = &s[name_start..];
                    if let Some(rel_sep) = rest.find(|c: char| c == '\\' || c == '/') {
                        if rel_sep > 0 {
                            let name_slice = &rest[..rel_sep];
                            if !name_slice.chars().any(char::is_whitespace) {
                                let trailing_sep = rest.as_bytes()[rel_sep] as char;
                                out.push_str("<USER_HOME>");
                                out.push(if trailing_sep == '\\' { '\\' } else { sep });
                                i = name_start + rel_sep + 1;
                                continue;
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

/// Redact sensitive tokens, cookies, credentials, emails, and user home paths.
pub fn redact_sensitive_text(input: &str) -> String {
    if input.is_empty() {
        return String::new();
    }
    let s = redact_home_paths(input);
    let s = redact_header_values(&s);
    let s = redact_bearer(&s);
    let s = redact_kv_secrets(&s);
    let s = redact_prefixed_token(&s, "sk-", 8);
    let s = redact_prefixed_token(&s, "AIza", 16);
    let s = redact_prefixed_token(&s, "ghp_", 16);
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
        assert!(!bundle.to_string().contains("should_not_leak"));
    }
}
