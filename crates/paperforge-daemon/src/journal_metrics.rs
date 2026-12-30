//! Multi-source journal impact factor & partition resolver with EasyScholar `.cc`
//! 4-layer anti-IP-ban protection.
//!
//! Mirrors `paperforge/journal_metrics.py` (ADR-022 / D-7):
//! - Endpoint: `https://www.easyscholar.cc/open/getPublicationRank`
//!   (overridable via `PAPERFORGE_EASYSCHOLAR_BASE_URL`, never `.cn`),
//!   reading API secret via `crate::auth_ops::read_secret("easyscholar", None)`.
//! - Layer 1: Dual-TTL SQLite + in-memory dedup cache (90-day hit cache, 7-day
//!   negative cache `impact_factor_source = 'easyscholar_miss'` ONLY on
//!   `code == 200` empty rank, never leaked to callers, never written on
//!   transient errors / 429 / 403 / caps; normalized journal name + ISSN dedup).
//! - Layer 2: Thread-safe politeness interval
//!   (`PAPERFORGE_EASYSCHOLAR_MIN_INTERVAL_S`, default `0.35s`).
//! - Layer 3: Per-sync cap (`PAPERFORGE_EASYSCHOLAR_MAX_PER_SYNC`, default `25`
//!   unique uncached journals/sync; cache hits/misses consume `0` budget;
//!   deferred journals backfill on subsequent syncs).
//! - Layer 4: Circuit breaker on HTTP `429`/`403`, API code `429`/`403`, or
//!   consecutive errors (`PAPERFORGE_EASYSCHOLAR_MAX_CONSECUTIVE_ERRORS`,
//!   default `3`) with cooldown (`PAPERFORGE_EASYSCHOLAR_COOLDOWN_S`, default
//!   `900s`).
//! - Multi-ISSN parsing + ISSN -> JCR canonical title fallback
//!   (e.g. `2075-1729 -> Life-Basel`).

use crate::platform::{acquire_advisory_lock, now_unix_secs, MutexRecoverExt};
use crate::query_ops::{open_readonly_db, resolve_engine_dir, table_exists};
use rusqlite::{params, Connection, OpenFlags};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

pub const CACHE_TTL_SECONDS: f64 = 90.0 * 86_400.0;
pub const MISS_CACHE_TTL_SECONDS: f64 = 7.0 * 86_400.0;
pub const EASYSCHOLAR_MISS_SOURCE: &str = "easyscholar_miss";

pub const DEFAULT_EASYSCHOLAR_ENDPOINT: &str = "https://www.easyscholar.cc/open/getPublicationRank";
pub const DEFAULT_EASYSCHOLAR_MIN_INTERVAL_S: f64 = 0.35;
pub const DEFAULT_EASYSCHOLAR_MAX_PER_SYNC: usize = 25;
pub const DEFAULT_EASYSCHOLAR_MAX_CONSECUTIVE_ERRORS: usize = 3;
pub const DEFAULT_EASYSCHOLAR_COOLDOWN_S: f64 = 900.0;

const CREATE_JOURNAL_METRICS_TABLE: &str = "
CREATE TABLE IF NOT EXISTS journal_metrics (
    journal_key TEXT PRIMARY KEY,
    journal_name TEXT NOT NULL DEFAULT '',
    issn TEXT NOT NULL DEFAULT '',
    impact_factor TEXT NOT NULL DEFAULT '',
    impact_factor_source TEXT NOT NULL DEFAULT '',
    journal_partition TEXT NOT NULL DEFAULT '',
    fetched_at REAL NOT NULL DEFAULT 0
);
";

const ISSN_TO_EASYSCHOLAR_NAME: &[(&str, &str)] = &[
    ("20751729", "Life-Basel"),
    ("20763417", "Applied Sciences-Basel"),
    ("20711050", "Sustainability-Basel"),
    ("22279032", "Healthcare-Basel"),
    ("22279067", "Children-Basel"),
    ("20797737", "Biology-Basel"),
    ("22237747", "Plants-Basel"),
    ("20762615", "Animals-Basel"),
    ("23065354", "Bioengineering-Basel"),
    ("20738994", "Symmetry-Basel"),
    ("16489144", "Medicina-Lithuania"),
    ("1010660X", "Medicina-Lithuania"),
    ("20734395", "Agronomy-Basel"),
    ("14242818", "Diversity-Basel"),
    ("10994300", "Entropy-Switz"),
    ("20734441", "Water-Sui"),
];

const SHORT_NAME_EASYSCHOLAR_ALIASES: &[(&str, &str)] = &[
    ("life", "Life-Basel"),
    ("biology", "Biology-Basel"),
    ("plants", "Plants-Basel"),
    ("animals", "Animals-Basel"),
    ("bioengineering", "Bioengineering-Basel"),
    ("healthcare", "Healthcare-Basel"),
    ("children", "Children-Basel"),
    ("symmetry", "Symmetry-Basel"),
    ("sustainability", "Sustainability-Basel"),
    ("applied sciences", "Applied Sciences-Basel"),
    ("medicina", "Medicina-Lithuania"),
    ("agronomy", "Agronomy-Basel"),
    ("diversity", "Diversity-Basel"),
    ("entropy", "Entropy-Switz"),
    ("water", "Water-Sui"),
];

const MDPI_ISSN_PREFIXES: &[&str] = &[
    "2075", "2076", "2079", "2227", "2306", "2223", "2073", "2071", "1424", "1660",
];

/// Resolved journal impact factor, provenance source, year, and partition string.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct JournalMetric {
    pub impact_factor: String,
    pub impact_factor_source: String,
    pub impact_factor_year: String,
    pub journal_partition: String,
}

fn utc_year_from_unix_secs(secs: f64) -> String {
    if secs > 0.0 && secs.is_finite() {
        let iso = crate::mcp::format_unix_iso_utc(secs as u64);
        if iso.len() >= 4 && iso.as_bytes()[..4].iter().all(u8::is_ascii_digit) {
            return iso[..4].to_string();
        }
    }
    String::new()
}

impl JournalMetric {
    pub fn is_hit(&self) -> bool {
        !self.impact_factor.trim().is_empty()
    }
}

/// Snapshot of EasyScholar 4-layer anti-ban guard state for diagnostics & tests.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct EasyScholarGuardStats {
    pub live_queries: usize,
    pub capped_journals: usize,
    pub max_per_sync: usize,
    pub consecutive_errors: usize,
    pub breaker_tripped: bool,
    pub breaker_reason: String,
    pub cooldown_until: f64,
}

#[derive(Debug, Default)]
struct CacheState {
    inmem_hits: HashMap<(String, String), (JournalMetric, f64)>,
    inmem_miss_offline: HashSet<(String, String)>,
    inmem_miss_network: HashMap<(String, String), f64>,
}

#[derive(Debug, Default)]
struct GuardState {
    last_request_mono_s: Option<f64>,
    batch_queried: HashSet<String>,
    batch_capped: HashSet<String>,
    batch_deadline: Option<Instant>,
    consecutive_errors: usize,
    breaker_tripped: bool,
    breaker_reason: String,
    cooldown_until: f64,
}

static CACHE_STATE: OnceLock<Mutex<CacheState>> = OnceLock::new();
static GUARD_STATE: OnceLock<Mutex<GuardState>> = OnceLock::new();
static MONO_ORIGIN: OnceLock<Instant> = OnceLock::new();

fn cache_lock() -> &'static Mutex<CacheState> {
    CACHE_STATE.get_or_init(|| Mutex::new(CacheState::default()))
}

fn guard_lock() -> &'static Mutex<GuardState> {
    GUARD_STATE.get_or_init(|| Mutex::new(GuardState::default()))
}

fn real_mono_secs() -> f64 {
    MONO_ORIGIN
        .get_or_init(Instant::now)
        .elapsed()
        .as_secs_f64()
}

/// Normalize a journal name to lowercase Unicode alphanumeric tokens separated by single spaces.
pub fn norm_journal_name(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    let mut prev_space = true;
    for ch in name.chars() {
        if ch.is_alphanumeric() {
            for lc in ch.to_lowercase() {
                out.push(lc);
            }
            prev_space = false;
        } else if !prev_space {
            out.push(' ');
            prev_space = true;
        }
    }
    out.trim_end().to_string()
}

/// Extract normalized 8-char ISSNs (no hyphen, uppercase) from a raw ISSN string.
/// Handles multi-ISSN strings such as `"2075-1729, 2075-1737"` or `"1648-9144; 1010-660x"`.
pub fn extract_issns(raw_issn: &str) -> Vec<String> {
    if raw_issn.trim().is_empty() {
        return Vec::new();
    }
    let bytes = raw_issn.as_bytes();
    let mut out: Vec<String> = Vec::new();
    let mut i = 0usize;
    while i < bytes.len() {
        // Match `[0-9]{4}-?[0-9]{3}[0-9Xx]`
        if i + 8 <= bytes.len()
            && bytes[i].is_ascii_digit()
            && bytes[i + 1].is_ascii_digit()
            && bytes[i + 2].is_ascii_digit()
            && bytes[i + 3].is_ascii_digit()
        {
            let has_hyphen = bytes[i + 4] == b'-';
            let tail_start = if has_hyphen { i + 5 } else { i + 4 };
            if tail_start + 4 <= bytes.len()
                && bytes[tail_start].is_ascii_digit()
                && bytes[tail_start + 1].is_ascii_digit()
                && bytes[tail_start + 2].is_ascii_digit()
                && (bytes[tail_start + 3].is_ascii_digit()
                    || matches!(bytes[tail_start + 3], b'X' | b'x'))
            {
                let mut clean = String::with_capacity(8);
                for &b in &bytes[i..i + 4] {
                    clean.push(b as char);
                }
                for &b in &bytes[tail_start..tail_start + 4] {
                    clean.push((b as char).to_ascii_uppercase());
                }
                if !out.contains(&clean) {
                    out.push(clean);
                }
                i = tail_start + 4;
                continue;
            }
        }
        i += 1;
    }

    if out.is_empty() {
        let fallback: String = raw_issn
            .chars()
            .filter(|c| c.is_ascii_digit() || matches!(c, 'X' | 'x'))
            .map(|c| c.to_ascii_uppercase())
            .collect();
        if fallback.len() == 8 {
            out.push(fallback);
        }
    }
    out
}

/// Canonical SQLite cache key matching Python `normalize_journal_key`.
pub fn normalize_journal_key(name: &str, issn: &str) -> String {
    let clean_issn: String = issn
        .chars()
        .filter(|c| c.is_ascii_digit() || matches!(c, 'X' | 'x'))
        .map(|c| c.to_ascii_uppercase())
        .collect();
    let clean_name = norm_journal_name(name);
    if !clean_issn.is_empty() {
        format!("issn:{clean_issn}|{clean_name}")
    } else {
        clean_name
    }
}

/// Build ordered candidate `publicationName` strings for EasyScholar, including
/// ISSN -> JCR canonical title mapping (e.g. `2075-1729 -> Life-Basel`), PubMed
/// `: ABBR` suffix stripping, short-name aliases, and generic MDPI `-Basel` fallback.
pub fn easyscholar_query_candidates(journal_name: &str, issn: &str) -> Vec<String> {
    let raw_name = journal_name.trim();
    let norm_name = norm_journal_name(raw_name);
    let mut candidates: Vec<String> = Vec::new();
    let mut push_unique = |s: &str| {
        let val = s.trim();
        if !val.is_empty() && !candidates.iter().any(|c| c == val) {
            candidates.push(val.to_string());
        }
    };

    let issns = extract_issns(issn);
    for code in &issns {
        for &(k, mapped) in ISSN_TO_EASYSCHOLAR_NAME {
            if k == code {
                push_unique(mapped);
            }
        }
    }

    push_unique(raw_name);
    if let Some((before_colon, _)) = raw_name.split_once(':') {
        push_unique(before_colon);
    }

    for &(short, alias) in SHORT_NAME_EASYSCHOLAR_ALIASES {
        if short == norm_name {
            push_unique(alias);
        }
    }

    if !raw_name.is_empty()
        && !raw_name.contains('-')
        && issns
            .iter()
            .any(|code| MDPI_ISSN_PREFIXES.iter().any(|p| code.starts_with(p)))
    {
        push_unique(&format!("{raw_name}-Basel"));
    }

    candidates
}

pub fn easyscholar_endpoint() -> String {
    if let Ok(raw) = env::var("PAPERFORGE_EASYSCHOLAR_BASE_URL") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    DEFAULT_EASYSCHOLAR_ENDPOINT.to_string()
}

pub fn easyscholar_min_interval_s() -> f64 {
    env::var("PAPERFORGE_EASYSCHOLAR_MIN_INTERVAL_S")
        .ok()
        .and_then(|s| s.trim().parse::<f64>().ok())
        .filter(|v| v.is_finite())
        .map(|v| v.max(0.0))
        .unwrap_or(DEFAULT_EASYSCHOLAR_MIN_INTERVAL_S)
}

pub fn easyscholar_max_per_sync() -> usize {
    env::var("PAPERFORGE_EASYSCHOLAR_MAX_PER_SYNC")
        .ok()
        .and_then(|s| s.trim().parse::<usize>().ok())
        .unwrap_or(DEFAULT_EASYSCHOLAR_MAX_PER_SYNC)
}

pub fn easyscholar_max_consecutive_errors() -> usize {
    env::var("PAPERFORGE_EASYSCHOLAR_MAX_CONSECUTIVE_ERRORS")
        .ok()
        .and_then(|s| s.trim().parse::<usize>().ok())
        .map(|v| v.max(1))
        .unwrap_or(DEFAULT_EASYSCHOLAR_MAX_CONSECUTIVE_ERRORS)
}

pub fn easyscholar_cooldown_s() -> f64 {
    env::var("PAPERFORGE_EASYSCHOLAR_COOLDOWN_S")
        .ok()
        .and_then(|s| s.trim().parse::<f64>().ok())
        .filter(|v| v.is_finite())
        .map(|v| v.max(0.0))
        .unwrap_or(DEFAULT_EASYSCHOLAR_COOLDOWN_S)
}

/// Resolve effective `journal_metrics_mode` (`"auto"` | `"easyscholar"` | `"local_only"`).
pub fn resolve_journal_metrics_mode(cfg_doc: &Value) -> String {
    if let Ok(raw) = env::var("PAPERFORGE_JOURNAL_METRICS_MODE") {
        let trimmed = raw.trim().to_ascii_lowercase();
        if !trimmed.is_empty() {
            return trimmed;
        }
    }
    cfg_doc
        .get("journal_metrics_mode")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "auto".to_string())
}

fn easyscholar_sync_time_budget_ms() -> u64 {
    env::var("PAPERFORGE_EASYSCHOLAR_SYNC_BUDGET_MS")
        .ok()
        .and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(4_000)
}

/// Reset per-sync EasyScholar lookup budget & batch breaker state.
/// When `clear_cooldown` is `false` (default for production syncs), an active
/// 429/403 cooldown timestamp is preserved across back-to-back syncs.
pub fn reset_easyscholar_sync_budget(clear_cooldown: bool) {
    let mut g = guard_lock().lock_recover();
    g.batch_queried.clear();
    g.batch_capped.clear();
    g.batch_deadline = None;
    g.consecutive_errors = 0;
    g.breaker_tripped = false;
    g.breaker_reason.clear();
    if clear_cooldown {
        g.cooldown_until = 0.0;
        g.last_request_mono_s = None;
    }
}

/// Clear process-local in-memory hit/miss caches (useful in tests).
#[cfg(test)]
pub fn clear_inmem_caches() {
    let mut c = cache_lock().lock_recover();
    c.inmem_hits.clear();
    c.inmem_miss_offline.clear();
    c.inmem_miss_network.clear();
}

/// Return a snapshot of EasyScholar anti-ban guard state for diagnostics & tests.
#[allow(dead_code)]
pub fn get_easyscholar_guard_stats() -> EasyScholarGuardStats {
    get_easyscholar_guard_stats_at(now_unix_secs())
}

fn get_easyscholar_guard_stats_at(now_wall: f64) -> EasyScholarGuardStats {
    let g = guard_lock().lock_recover();
    EasyScholarGuardStats {
        live_queries: g.batch_queried.len(),
        capped_journals: g.batch_capped.len(),
        max_per_sync: easyscholar_max_per_sync(),
        consecutive_errors: g.consecutive_errors,
        breaker_tripped: g.breaker_tripped || (now_wall < g.cooldown_until),
        breaker_reason: g.breaker_reason.clone(),
        cooldown_until: g.cooldown_until,
    }
}

/// RAII scope guard that resets per-sync budget (preserving active cooldowns) on enter
/// and caps total EasyScholar live network time per sync batch.
pub struct EasyScholarSyncBatchGuard;

impl Drop for EasyScholarSyncBatchGuard {
    fn drop(&mut self) {
        let mut g = guard_lock().lock_recover();
        g.batch_deadline = None;
    }
}

pub fn begin_easyscholar_sync_batch() -> EasyScholarSyncBatchGuard {
    reset_easyscholar_sync_budget(false);
    let budget_ms = easyscholar_sync_time_budget_ms();
    if budget_ms > 0 {
        let mut g = guard_lock().lock_recover();
        g.batch_deadline = Some(Instant::now() + Duration::from_millis(budget_ms));
    }
    EasyScholarSyncBatchGuard
}

/// Extract IF and JCR/CAS partitions from Zotero `extra` field text.
pub fn parse_extra_journal_metric(extra: &str) -> JournalMetric {
    if extra.trim().is_empty() {
        return JournalMetric::default();
    }
    let mut if_val = String::new();
    let mut jcr_part = String::new();
    let mut cas_part = String::new();

    for raw_line in extra.lines() {
        for segment in raw_line.split(';') {
            let seg = segment.trim();
            if seg.is_empty() {
                continue;
            }
            if if_val.is_empty() {
                if let Some(val) =
                    extract_labeled_number(seg, &["影响因子", "sci影响因子", "sci", "if"])
                {
                    if_val = val;
                }
            }
            if jcr_part.is_empty() {
                if let Some(val) = extract_labeled_jcr_quartile(seg) {
                    jcr_part = val;
                }
            }
            if cas_part.is_empty() {
                if let Some(val) = extract_labeled_cas(seg) {
                    cas_part = val;
                }
            }
        }
    }

    let mut parts: Vec<String> = Vec::new();
    if !jcr_part.is_empty() {
        parts.push(jcr_part);
    }
    if !cas_part.is_empty() && !parts.iter().any(|p| p == &cas_part) {
        parts.push(cas_part);
    }

    JournalMetric {
        impact_factor_source: if if_val.is_empty() {
            String::new()
        } else {
            "extra".to_string()
        },
        impact_factor: if_val,
        impact_factor_year: String::new(),
        journal_partition: parts.join(" · "),
    }
}

fn find_colon_after_prefix<'a>(seg: &'a str, prefixes: &[&str]) -> Option<&'a str> {
    let lower = seg.to_lowercase();
    for &pref in prefixes {
        if let Some(pos) = lower.find(pref) {
            // Ensure ASCII word boundary before ASCII prefix so e.g. "diff:" does not match "if:"
            if pos > 0 && pref.as_bytes()[0].is_ascii_alphabetic() {
                if let Some(prev_ch) = lower[..pos].chars().next_back() {
                    if prev_ch.is_ascii_alphanumeric() {
                        continue;
                    }
                }
            }
            let after_pref = &seg[pos + pref.len()..];
            let trimmed = after_pref.trim_start();
            if let Some(rest) = trimmed
                .strip_prefix(':')
                .or_else(|| trimmed.strip_prefix('：'))
            {
                return Some(rest.trim_start());
            }
        }
    }
    None
}

fn extract_labeled_number(seg: &str, prefixes: &[&str]) -> Option<String> {
    let rest = find_colon_after_prefix(seg, prefixes)?;
    let mut num = String::new();
    let mut saw_dot = false;
    for ch in rest.chars() {
        if ch.is_ascii_digit() {
            num.push(ch);
        } else if ch == '.' && !saw_dot && !num.is_empty() {
            saw_dot = true;
            num.push(ch);
        } else {
            break;
        }
    }
    let trimmed = num.trim_end_matches('.');
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn extract_labeled_jcr_quartile(seg: &str) -> Option<String> {
    let rest = find_colon_after_prefix(seg, &["jcr分区", "jcr"])?;
    let bytes = rest.as_bytes();
    if bytes.len() >= 2 && matches!(bytes[0], b'Q' | b'q') && matches!(bytes[1], b'1'..=b'4') {
        return Some(format!("Q{}", bytes[1] as char));
    }
    None
}

fn clean_partition_piece(raw: &str) -> String {
    raw.trim()
        .trim_end_matches(['。', '.', '；', ';', '，', ','])
        .trim()
        .to_string()
}

fn extract_labeled_cas(seg: &str) -> Option<String> {
    let rest = find_colon_after_prefix(
        seg,
        &[
            "中科院分区升级版",
            "中科院分区基础版",
            "中科院分区",
            "中科院",
        ],
    )?;
    let val = clean_partition_piece(rest);
    if val.is_empty() {
        None
    } else {
        Some(val)
    }
}

fn find_zotero_plugin_db_candidates(vault: &Path, zotero_dir: Option<&Path>) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let engine = resolve_engine_dir(vault);
    out.push(engine.join("Zotero").join("zoterostyle.json"));
    if let Some(zdir) = zotero_dir.filter(|p| p.is_dir()) {
        for name in [
            "zoterostyle.json",
            "journal-tags-cache.json",
            "easyscholar.json",
            "if_cache.json",
        ] {
            out.push(zdir.join(name));
            out.push(zdir.join("zoterostyle").join(name));
            out.push(zdir.join("journal-tags").join(name));
        }
    }
    out
}

fn value_as_non_empty_str(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.trim().to_string(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}

fn lookup_local_zoterostyle(
    journal_name: &str,
    vault: &Path,
    zotero_dir: Option<&Path>,
) -> Option<JournalMetric> {
    let norm_target = norm_journal_name(journal_name);
    if norm_target.is_empty() {
        return None;
    }
    for path in find_zotero_plugin_db_candidates(vault, zotero_dir) {
        if !path.is_file() {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let entry = map.get(journal_name).or_else(|| {
            map.iter()
                .find(|(k, _)| norm_journal_name(k) == norm_target)
                .map(|(_, v)| v)
        });
        let Some(Value::Object(obj)) = entry else {
            continue;
        };
        let rank = obj.get("rank").and_then(Value::as_object).unwrap_or(obj);
        let sciif = {
            let a = value_as_non_empty_str(rank.get("sciif"));
            if !a.is_empty() {
                a
            } else {
                value_as_non_empty_str(rank.get("sci"))
            }
        };
        if sciif.is_empty() {
            continue;
        }
        let jcr = {
            let a = value_as_non_empty_str(rank.get("sciUp"));
            if !a.is_empty() {
                a
            } else {
                value_as_non_empty_str(rank.get("jcr"))
            }
        };
        let cas = {
            let a = value_as_non_empty_str(rank.get("sciUpSmall"));
            if !a.is_empty() {
                a
            } else {
                value_as_non_empty_str(rank.get("cas"))
            }
        };
        let parts: Vec<String> = [clean_partition_piece(&jcr), clean_partition_piece(&cas)]
            .into_iter()
            .filter(|s| !s.is_empty())
            .collect();
        return Some(JournalMetric {
            impact_factor: sciif,
            impact_factor_source: "zotero_plugin".to_string(),
            impact_factor_year: String::new(),
            journal_partition: parts.join(" · "),
        });
    }
    None
}

fn paperforge_db_path(vault: &Path) -> PathBuf {
    resolve_engine_dir(vault)
        .join("indexes")
        .join("paperforge.db")
}

fn read_sqlite_cache_at(
    vault: &Path,
    key: &str,
    journal_name: &str,
    now_wall: f64,
) -> Option<(JournalMetric, f64)> {
    let db_path = paperforge_db_path(vault);
    if !db_path.is_file() {
        return None;
    }
    let conn = open_readonly_db(&db_path)?;
    if !table_exists(&conn, "journal_metrics") {
        return None;
    }
    let clean_name = normalize_journal_key(journal_name, "");
    let row: Option<(String, String, String, f64)> = conn
        .query_row(
            "SELECT impact_factor, impact_factor_source, journal_partition, fetched_at \
             FROM journal_metrics \
             WHERE journal_key = ?1 OR journal_key = ?2 \
             ORDER BY fetched_at DESC LIMIT 1",
            params![key, clean_name],
            |r| {
                Ok((
                    r.get::<_, String>(0).unwrap_or_default(),
                    r.get::<_, String>(1).unwrap_or_default(),
                    r.get::<_, String>(2).unwrap_or_default(),
                    r.get::<_, f64>(3).unwrap_or(0.0),
                ))
            },
        )
        .ok();
    let (impact_factor, source, partition, fetched_at) = row?;
    let ttl = if source == EASYSCHOLAR_MISS_SOURCE {
        MISS_CACHE_TTL_SECONDS
    } else {
        CACHE_TTL_SECONDS
    };
    if now_wall - fetched_at > ttl {
        return None;
    }
    Some((
        JournalMetric {
            impact_factor_year: if !impact_factor.is_empty() && source != EASYSCHOLAR_MISS_SOURCE {
                utc_year_from_unix_secs(fetched_at)
            } else {
                String::new()
            },
            impact_factor,
            impact_factor_source: source,
            journal_partition: partition,
        },
        fetched_at,
    ))
}

fn write_sqlite_cache_at(
    vault: &Path,
    key: &str,
    journal_name: &str,
    issn: &str,
    metric: &JournalMetric,
    now_wall: f64,
) {
    if key.is_empty() || !vault.is_dir() {
        return;
    }
    if metric.is_hit() {
        let mut c = cache_lock().lock_recover();
        let vk = vault.to_string_lossy().into_owned();
        c.inmem_miss_offline.remove(&(vk.clone(), key.to_string()));
        c.inmem_miss_network.remove(&(vk.clone(), key.to_string()));
        let norm = normalize_journal_key(journal_name, "");
        if !norm.is_empty() {
            c.inmem_miss_offline.remove(&(vk.clone(), norm.clone()));
            c.inmem_miss_network.remove(&(vk, norm));
        }
    }

    let db_path = paperforge_db_path(vault);
    if let Some(parent) = db_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let lock_path = PathBuf::from(format!("{}.write.lock", db_path.to_string_lossy()));
    let Ok(_lock) = acquire_advisory_lock(&lock_path, 2_000) else {
        return;
    };
    let Ok(conn) = Connection::open_with_flags(
        &db_path,
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) else {
        return;
    };
    let _ = conn.busy_timeout(Duration::from_millis(2_000));
    let _ = conn.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;");
    if conn.execute_batch(CREATE_JOURNAL_METRICS_TABLE).is_err() {
        return;
    }

    let mut keys_to_write: Vec<String> = vec![key.to_string()];
    let clean_name = normalize_journal_key(journal_name, "");
    if !clean_name.is_empty() && clean_name != key {
        keys_to_write.push(clean_name);
    }
    for k in keys_to_write {
        let _ = conn.execute(
            "INSERT INTO journal_metrics (
                journal_key, journal_name, issn,
                impact_factor, impact_factor_source, journal_partition, fetched_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(journal_key) DO UPDATE SET
                impact_factor = excluded.impact_factor,
                impact_factor_source = excluded.impact_factor_source,
                journal_partition = excluded.journal_partition,
                fetched_at = excluded.fetched_at",
            params![
                k,
                journal_name,
                issn,
                metric.impact_factor,
                metric.impact_factor_source,
                metric.journal_partition,
                now_wall,
            ],
        );
    }
}

fn cache_inmem_hit(
    vault_key: &str,
    cache_key: &str,
    norm_name: &str,
    issns: &[String],
    metric: &JournalMetric,
    fetched_at: f64,
) {
    let mut c = cache_lock().lock_recover();
    c.inmem_hits.insert(
        (vault_key.to_string(), cache_key.to_string()),
        (metric.clone(), fetched_at),
    );
    if !norm_name.is_empty() {
        c.inmem_hits.insert(
            (vault_key.to_string(), norm_name.to_string()),
            (metric.clone(), fetched_at),
        );
    }
    for code in issns {
        c.inmem_hits.insert(
            (vault_key.to_string(), format!("issn:{code}")),
            (metric.clone(), fetched_at),
        );
    }
}

fn lookup_inmem_hit(
    vault_key: &str,
    cache_key: &str,
    norm_name: &str,
    issns: &[String],
    now_wall: f64,
) -> Option<JournalMetric> {
    let mut c = cache_lock().lock_recover();
    let mut candidate_keys: Vec<String> = Vec::with_capacity(2 + issns.len());
    candidate_keys.push(cache_key.to_string());
    if !norm_name.is_empty() && norm_name != cache_key {
        candidate_keys.push(norm_name.to_string());
    }
    for code in issns {
        candidate_keys.push(format!("issn:{code}"));
    }
    for key in candidate_keys {
        let map_key = (vault_key.to_string(), key);
        if let Some((m, fetched_at)) = c.inmem_hits.get(&map_key) {
            if now_wall - *fetched_at <= CACHE_TTL_SECONDS {
                return Some(m.clone());
            }
            c.inmem_hits.remove(&map_key);
        }
    }
    None
}

fn is_inmem_miss(
    network: bool,
    vault_key: &str,
    cache_key: &str,
    norm_name: &str,
    now_wall: f64,
) -> bool {
    let mut c = cache_lock().lock_recover();
    if network {
        let k1 = (vault_key.to_string(), cache_key.to_string());
        if let Some(&ts) = c.inmem_miss_network.get(&k1) {
            if now_wall - ts <= MISS_CACHE_TTL_SECONDS {
                return true;
            }
            c.inmem_miss_network.remove(&k1);
        }
        if !norm_name.is_empty() {
            let k2 = (vault_key.to_string(), norm_name.to_string());
            if let Some(&ts) = c.inmem_miss_network.get(&k2) {
                if now_wall - ts <= MISS_CACHE_TTL_SECONDS {
                    return true;
                }
                c.inmem_miss_network.remove(&k2);
            }
        }
        false
    } else {
        c.inmem_miss_offline
            .contains(&(vault_key.to_string(), cache_key.to_string()))
            || (!norm_name.is_empty()
                && c.inmem_miss_offline
                    .contains(&(vault_key.to_string(), norm_name.to_string())))
    }
}

fn record_inmem_miss(
    network: bool,
    vault_key: &str,
    cache_key: &str,
    norm_name: &str,
    now_wall: f64,
) {
    let mut c = cache_lock().lock_recover();
    if network {
        c.inmem_miss_network
            .insert((vault_key.to_string(), cache_key.to_string()), now_wall);
        if !norm_name.is_empty() {
            c.inmem_miss_network
                .insert((vault_key.to_string(), norm_name.to_string()), now_wall);
        }
    } else {
        c.inmem_miss_offline
            .insert((vault_key.to_string(), cache_key.to_string()));
        if !norm_name.is_empty() {
            c.inmem_miss_offline
                .insert((vault_key.to_string(), norm_name.to_string()));
        }
    }
}

fn url_encode_query(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            b' ' => out.push('+'),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum FetchStatus {
    Ok,
    NotFound,
    RateLimited,
    BreakerOpen,
    Capped,
    NoKey,
    Error,
}

#[derive(Debug)]
enum HttpOutcome {
    Response { status: u16, body: String },
    TransportError(String),
}

trait EasyScholarHooks {
    fn read_secret(&self) -> Option<String>;
    fn now_wall_secs(&self) -> f64;
    fn now_mono_secs(&self) -> f64;
    fn sleep_secs(&self, secs: f64);
    fn http_get(&self, url: &str) -> HttpOutcome;
}

struct LiveEasyScholarHooks;

impl EasyScholarHooks for LiveEasyScholarHooks {
    fn read_secret(&self) -> Option<String> {
        crate::auth_ops::read_secret("easyscholar", None)
    }

    fn now_wall_secs(&self) -> f64 {
        now_unix_secs()
    }

    fn now_mono_secs(&self) -> f64 {
        real_mono_secs()
    }

    fn sleep_secs(&self, secs: f64) {
        if secs > 0.0 {
            std::thread::sleep(Duration::from_secs_f64(secs));
        }
    }

    fn http_get(&self, url: &str) -> HttpOutcome {
        let agent = ureq::AgentBuilder::new()
            .timeout(Duration::from_millis(3_500))
            .build();
        match agent
            .get(url)
            .set("User-Agent", "PaperForge/2.0")
            .set("Accept", "application/json")
            .call()
        {
            Ok(resp) => {
                let status = resp.status();
                match resp.into_string() {
                    Ok(body) => HttpOutcome::Response { status, body },
                    Err(e) => HttpOutcome::TransportError(e.to_string()),
                }
            }
            Err(ureq::Error::Status(code, resp)) => {
                let body = resp.into_string().unwrap_or_default();
                HttpOutcome::Response { status: code, body }
            }
            Err(ureq::Error::Transport(t)) => HttpOutcome::TransportError(t.to_string()),
        }
    }
}

fn is_breaker_open_locked(g: &GuardState, now_wall: f64) -> bool {
    g.breaker_tripped || (now_wall < g.cooldown_until)
}

fn trip_breaker(reason: &str, now_wall: f64) {
    let cooldown = easyscholar_cooldown_s();
    let mut g = guard_lock().lock_recover();
    g.breaker_tripped = true;
    g.breaker_reason = reason.to_string();
    let until = now_wall + cooldown;
    if until > g.cooldown_until {
        g.cooldown_until = until;
    }
}

fn record_error(reason: &str, now_wall: f64) -> bool {
    let threshold = easyscholar_max_consecutive_errors();
    let err_count = {
        let mut g = guard_lock().lock_recover();
        g.consecutive_errors += 1;
        g.consecutive_errors
    };
    if err_count >= threshold {
        trip_breaker(&format!("consecutive_errors:{reason}"), now_wall);
        true
    } else {
        false
    }
}

fn reset_consecutive_errors() {
    let mut g = guard_lock().lock_recover();
    g.consecutive_errors = 0;
}

fn throttle_easyscholar(hooks: &dyn EasyScholarHooks) {
    let min_interval = easyscholar_min_interval_s();
    let mut g = guard_lock().lock_recover();
    let mut now = hooks.now_mono_secs();
    if min_interval > 0.0 {
        if let Some(last) = g.last_request_mono_s {
            let wait = min_interval - (now - last);
            if wait > 0.0 {
                hooks.sleep_secs(wait);
                now = hooks.now_mono_secs();
            }
        }
    }
    g.last_request_mono_s = Some(now);
}

fn fetch_easyscholar_once_with(
    journal_name: &str,
    secret_key: &str,
    hooks: &dyn EasyScholarHooks,
) -> (Option<JournalMetric>, FetchStatus) {
    {
        let g = guard_lock().lock_recover();
        if is_breaker_open_locked(&g, hooks.now_wall_secs()) {
            return (None, FetchStatus::BreakerOpen);
        }
        if g.batch_deadline.is_some_and(|dl| Instant::now() >= dl) {
            return (None, FetchStatus::BreakerOpen);
        }
    }

    throttle_easyscholar(hooks);

    let url = format!(
        "{}?secretKey={}&publicationName={}",
        easyscholar_endpoint(),
        url_encode_query(secret_key),
        url_encode_query(journal_name),
    );
    match hooks.http_get(&url) {
        HttpOutcome::Response { status, body } => {
            let now_wall = hooks.now_wall_secs();
            if status == 429 || status == 403 {
                trip_breaker(&format!("http_{status}"), now_wall);
                return (None, FetchStatus::RateLimited);
            }
            if !(200..300).contains(&status) {
                record_error(&format!("http_{status}"), now_wall);
                return (None, FetchStatus::Error);
            }
            let Ok(payload) = serde_json::from_str::<Value>(&body) else {
                record_error("invalid_json", now_wall);
                return (None, FetchStatus::Error);
            };
            let api_code = payload
                .get("code")
                .and_then(|v| {
                    v.as_i64()
                        .or_else(|| v.as_str().and_then(|s| s.trim().parse::<i64>().ok()))
                })
                .unwrap_or(-1);
            if api_code == 429 || api_code == 403 {
                trip_breaker(&format!("api_code_{api_code}"), now_wall);
                return (None, FetchStatus::RateLimited);
            }
            if api_code != 200 {
                record_error(&format!("api_code_{api_code}"), now_wall);
                return (None, FetchStatus::Error);
            }

            reset_consecutive_errors();
            let official = payload
                .get("data")
                .and_then(|d| d.get("officialRank"))
                .and_then(Value::as_object);
            let all_rank = official.and_then(|o| {
                o.get("all")
                    .and_then(Value::as_object)
                    .filter(|m| !m.is_empty())
                    .or_else(|| o.get("select").and_then(Value::as_object))
            });
            let Some(rank) = all_rank else {
                return (None, FetchStatus::NotFound);
            };
            let if_val = {
                let sciif = value_as_non_empty_str(rank.get("sciif"));
                if !sciif.is_empty() {
                    sciif
                } else {
                    value_as_non_empty_str(rank.get("ssciif"))
                }
            };
            if if_val.is_empty() {
                return (None, FetchStatus::NotFound);
            }
            let jcr = {
                let a = value_as_non_empty_str(rank.get("sci"));
                if !a.is_empty() {
                    a
                } else {
                    value_as_non_empty_str(rank.get("ssci"))
                }
            };
            let cas = {
                let a = value_as_non_empty_str(rank.get("sciUp"));
                if !a.is_empty() {
                    a
                } else {
                    let b = value_as_non_empty_str(rank.get("sciUpTop"));
                    if !b.is_empty() {
                        b
                    } else {
                        value_as_non_empty_str(rank.get("sciUpSmall"))
                    }
                }
            };
            let cas_fmt = if !cas.is_empty() && !cas.contains('区') {
                format!("中科院{}", clean_partition_piece(&cas))
            } else {
                clean_partition_piece(&cas)
            };
            let parts: Vec<String> = [clean_partition_piece(&jcr), cas_fmt]
                .into_iter()
                .filter(|s| !s.is_empty())
                .collect();
            let metric_year = {
                let explicit = value_as_non_empty_str(
                    rank.get("sciif_year")
                        .or_else(|| rank.get("year"))
                        .or_else(|| rank.get("data_year")),
                );
                if !explicit.is_empty() {
                    explicit
                } else {
                    utc_year_from_unix_secs(hooks.now_wall_secs())
                }
            };
            (
                Some(JournalMetric {
                    impact_factor: if_val,
                    impact_factor_source: "jcr".to_string(),
                    impact_factor_year: metric_year,
                    journal_partition: parts.join(" · "),
                }),
                FetchStatus::Ok,
            )
        }
        HttpOutcome::TransportError(_err) => {
            record_error("transport", hooks.now_wall_secs());
            (None, FetchStatus::Error)
        }
    }
}

fn fetch_easyscholar_guarded_with(
    journal_name: &str,
    issn: &str,
    hooks: &dyn EasyScholarHooks,
) -> (Option<JournalMetric>, FetchStatus) {
    let Some(secret_key) = hooks.read_secret().filter(|s| !s.trim().is_empty()) else {
        return (None, FetchStatus::NoKey);
    };

    let norm_name = norm_journal_name(journal_name);
    let budget_key = if !norm_name.is_empty() {
        norm_name.clone()
    } else {
        normalize_journal_key(journal_name, issn)
    };
    {
        let mut g = guard_lock().lock_recover();
        if is_breaker_open_locked(&g, hooks.now_wall_secs()) {
            return (None, FetchStatus::BreakerOpen);
        }
        if g.batch_deadline.is_some_and(|dl| Instant::now() >= dl) {
            return (None, FetchStatus::BreakerOpen);
        }
        let max_per_sync = easyscholar_max_per_sync();
        if !g.batch_queried.contains(&budget_key) {
            if g.batch_queried.len() >= max_per_sync {
                g.batch_capped.insert(budget_key);
                return (None, FetchStatus::Capped);
            }
            g.batch_queried.insert(budget_key);
        }
    }

    let candidates = easyscholar_query_candidates(journal_name, issn);
    let mut saw_error = false;
    for cand in candidates {
        let (res, status) = fetch_easyscholar_once_with(&cand, &secret_key, hooks);
        if status == FetchStatus::Ok {
            if let Some(m) = res.filter(JournalMetric::is_hit) {
                return (Some(m), FetchStatus::Ok);
            }
        }
        if matches!(status, FetchStatus::RateLimited | FetchStatus::BreakerOpen) {
            return (None, status);
        }
        if status == FetchStatus::Error {
            saw_error = true;
            let g = guard_lock().lock_recover();
            if is_breaker_open_locked(&g, hooks.now_wall_secs()) {
                return (None, FetchStatus::BreakerOpen);
            }
        }
    }
    if saw_error {
        (None, FetchStatus::Error)
    } else {
        (None, FetchStatus::NotFound)
    }
}

#[allow(clippy::too_many_arguments)]
fn lookup_journal_metric_with(
    journal_name: &str,
    extra: &str,
    vault: &Path,
    issn: &str,
    zotero_dir: Option<&Path>,
    mode: &str,
    allow_network: bool,
    hooks: &dyn EasyScholarHooks,
) -> JournalMetric {
    let empty = JournalMetric::default();
    if journal_name.trim().is_empty() {
        return empty;
    }

    let cache_key = normalize_journal_key(journal_name, issn);
    let norm_name = norm_journal_name(journal_name);
    let issns = extract_issns(issn);
    let vault_key = vault.to_string_lossy().into_owned();
    let now_wall = hooks.now_wall_secs();

    let mut sqlite_checked = false;
    let mut cached_sqlite: Option<(JournalMetric, f64)> = None;
    let mut es_negative_cached = false;
    let mut es_attempted = false;

    let mut get_sqlite_once = || -> Option<(JournalMetric, f64)> {
        if !sqlite_checked {
            sqlite_checked = true;
            cached_sqlite = read_sqlite_cache_at(vault, &cache_key, journal_name, now_wall);
        }
        cached_sqlite.clone()
    };

    // When journal_metrics_mode == "easyscholar", fresh EasyScholar cache/API takes
    // precedence over potentially stale Zotero `extra` text.
    if mode == "easyscholar" {
        if let Some(hit) = lookup_inmem_hit(&vault_key, &cache_key, &norm_name, &issns, now_wall) {
            if hit.impact_factor_source == "jcr" && hit.is_hit() {
                return hit;
            }
        }
        if !is_inmem_miss(true, &vault_key, &cache_key, &norm_name, now_wall) {
            let cached_es = get_sqlite_once();
            if let Some((m, fetched_at)) = cached_es {
                if m.impact_factor_source == EASYSCHOLAR_MISS_SOURCE {
                    es_negative_cached = true;
                } else if m.is_hit() && m.impact_factor_source == "jcr" {
                    cache_inmem_hit(&vault_key, &cache_key, &norm_name, &issns, &m, fetched_at);
                    return m;
                }
            }
            if es_negative_cached {
                record_inmem_miss(true, &vault_key, &cache_key, &norm_name, now_wall);
            } else if allow_network {
                es_attempted = true;
                let (es_opt, es_status) = fetch_easyscholar_guarded_with(journal_name, issn, hooks);
                if let Some(es) = es_opt.filter(JournalMetric::is_hit) {
                    cache_inmem_hit(&vault_key, &cache_key, &norm_name, &issns, &es, now_wall);
                    write_sqlite_cache_at(vault, &cache_key, journal_name, issn, &es, now_wall);
                    return es;
                }
                if es_status == FetchStatus::NotFound {
                    es_negative_cached = true;
                    record_inmem_miss(true, &vault_key, &cache_key, &norm_name, now_wall);
                    write_sqlite_cache_at(
                        vault,
                        &cache_key,
                        journal_name,
                        issn,
                        &JournalMetric {
                            impact_factor: String::new(),
                            impact_factor_source: EASYSCHOLAR_MISS_SOURCE.to_string(),
                            impact_factor_year: String::new(),
                            journal_partition: String::new(),
                        },
                        now_wall,
                    );
                }
            }
        }
    }

    // 1. Local zoterostyle / plugin DB
    if let Some(local) = lookup_local_zoterostyle(journal_name, vault, zotero_dir) {
        if local.is_hit() {
            return local;
        }
    }

    // 2. Zotero `extra` field explicit IF/partition
    let extra_m = parse_extra_journal_metric(extra);
    if extra_m.is_hit() {
        return extra_m;
    }

    // 3. In-memory or SQLite cached metric (never leak `easyscholar_miss`!)
    if let Some(hit) = lookup_inmem_hit(&vault_key, &cache_key, &norm_name, &issns, now_wall) {
        if hit.is_hit() && hit.impact_factor_source != EASYSCHOLAR_MISS_SOURCE {
            return hit;
        }
    }

    let effective_network = allow_network && mode != "local_only";
    if (effective_network && is_inmem_miss(true, &vault_key, &cache_key, &norm_name, now_wall))
        || (!effective_network
            && is_inmem_miss(false, &vault_key, &cache_key, &norm_name, now_wall))
    {
        return empty;
    }

    if let Some((cached, fetched_at)) = get_sqlite_once() {
        if cached.impact_factor_source == EASYSCHOLAR_MISS_SOURCE {
            es_negative_cached = true;
            record_inmem_miss(true, &vault_key, &cache_key, &norm_name, fetched_at);
        } else if cached.is_hit() {
            cache_inmem_hit(
                &vault_key, &cache_key, &norm_name, &issns, &cached, fetched_at,
            );
            return cached;
        }
    }

    if mode == "local_only" {
        // Record ONLY local/offline miss — never poison `inmem_miss_network` so switching
        // to `mode == "easyscholar"` later works immediately without a daemon restart.
        record_inmem_miss(false, &vault_key, &cache_key, &norm_name, now_wall);
        return empty;
    }

    if !allow_network {
        record_inmem_miss(false, &vault_key, &cache_key, &norm_name, now_wall);
        return empty;
    }

    // 4. EasyScholar official JCR + CAS if secretKey is saved
    if !es_attempted && !es_negative_cached {
        let (es_opt, es_status) = fetch_easyscholar_guarded_with(journal_name, issn, hooks);
        if let Some(es) = es_opt.filter(JournalMetric::is_hit) {
            cache_inmem_hit(&vault_key, &cache_key, &norm_name, &issns, &es, now_wall);
            write_sqlite_cache_at(vault, &cache_key, journal_name, issn, &es, now_wall);
            return es;
        }
        if es_status == FetchStatus::NotFound {
            record_inmem_miss(true, &vault_key, &cache_key, &norm_name, now_wall);
            write_sqlite_cache_at(
                vault,
                &cache_key,
                journal_name,
                issn,
                &JournalMetric {
                    impact_factor: String::new(),
                    impact_factor_source: EASYSCHOLAR_MISS_SOURCE.to_string(),
                    impact_factor_year: String::new(),
                    journal_partition: String::new(),
                },
                now_wall,
            );
        }
    }

    empty
}

/// Resolve journal IF, provenance source, and partition without ever failing sync.
pub fn lookup_journal_metric(
    journal_name: &str,
    extra: &str,
    vault: &Path,
    issn: &str,
    zotero_dir: Option<&Path>,
    mode: &str,
    allow_network: bool,
) -> JournalMetric {
    lookup_journal_metric_with(
        journal_name,
        extra,
        vault,
        issn,
        zotero_dir,
        mode,
        allow_network,
        &LiveEasyScholarHooks,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::cell::RefCell;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static JM_TEST_SEQ: AtomicUsize = AtomicUsize::new(1);

    fn temp_vault(label: &str) -> PathBuf {
        let id = JM_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir =
            std::env::temp_dir().join(format!("pf_jm_test_{label}_{}_{id}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join(".paperforge").join("indexes")).unwrap();
        dir
    }

    fn reset_all() {
        clear_inmem_caches();
        reset_easyscholar_sync_budget(true);
    }

    struct MockHooks<F> {
        secret: Option<String>,
        wall_s: RefCell<f64>,
        mono_s: RefCell<f64>,
        sleeps: RefCell<Vec<f64>>,
        calls: RefCell<Vec<String>>,
        handler: F,
    }

    impl<F> MockHooks<F>
    where
        F: Fn(&str, &RefCell<f64>) -> HttpOutcome,
    {
        fn new(secret: Option<&str>, wall_s: f64, handler: F) -> Self {
            Self {
                secret: secret.map(ToOwned::to_owned),
                wall_s: RefCell::new(wall_s),
                mono_s: RefCell::new(100.0),
                sleeps: RefCell::new(Vec::new()),
                calls: RefCell::new(Vec::new()),
                handler,
            }
        }
    }

    impl<F> EasyScholarHooks for MockHooks<F>
    where
        F: Fn(&str, &RefCell<f64>) -> HttpOutcome,
    {
        fn read_secret(&self) -> Option<String> {
            self.secret.clone()
        }
        fn now_wall_secs(&self) -> f64 {
            *self.wall_s.borrow()
        }
        fn now_mono_secs(&self) -> f64 {
            *self.mono_s.borrow()
        }
        fn sleep_secs(&self, secs: f64) {
            self.sleeps.borrow_mut().push(secs);
            *self.mono_s.borrow_mut() += secs;
        }
        fn http_get(&self, url: &str) -> HttpOutcome {
            self.calls.borrow_mut().push(url.to_string());
            (self.handler)(url, &self.mono_s)
        }
    }

    struct ScopedEnv {
        key: &'static str,
        prev: Option<String>,
    }

    impl ScopedEnv {
        fn set(key: &'static str, val: &str) -> Self {
            let prev = env::var(key).ok();
            env::set_var(key, val);
            Self { key, prev }
        }
        fn unset(key: &'static str) -> Self {
            let prev = env::var(key).ok();
            env::remove_var(key);
            Self { key, prev }
        }
    }

    impl Drop for ScopedEnv {
        fn drop(&mut self) {
            if let Some(ref v) = self.prev {
                env::set_var(self.key, v);
            } else {
                env::remove_var(self.key);
            }
        }
    }

    #[test]
    fn endpoint_defaults_to_cc_never_cn_and_supports_override() {
        let _lock = crate::platform::env_test_lock();
        {
            let _u = ScopedEnv::unset("PAPERFORGE_EASYSCHOLAR_BASE_URL");
            let ep = easyscholar_endpoint();
            assert_eq!(ep, "https://www.easyscholar.cc/open/getPublicationRank");
            assert!(!ep.contains(".cn"));
        }
        {
            let _s = ScopedEnv::set(
                "PAPERFORGE_EASYSCHOLAR_BASE_URL",
                "https://proxy.example.org/getPublicationRank",
            );
            assert_eq!(
                easyscholar_endpoint(),
                "https://proxy.example.org/getPublicationRank"
            );
        }
    }

    #[test]
    fn multi_issn_and_canonical_title_fallback_work() {
        assert_eq!(
            extract_issns("2075-1729, 2075-1737; 1010-660x"),
            vec!["20751729", "20751737", "1010660X"]
        );
        assert_eq!(extract_issns("2452199x"), vec!["2452199X"]);

        // 2075-1729 -> Life-Basel MUST be tried FIRST
        let cands = easyscholar_query_candidates("Life", "2075-1729");
        assert_eq!(cands[0], "Life-Basel");
        assert!(cands.contains(&"Life".to_string()));

        // PubMed ": ABBR" stripping
        let cands_colon =
            easyscholar_query_candidates("Journal of intellectual disability research: JIDR", "");
        assert_eq!(
            cands_colon,
            vec![
                "Journal of intellectual disability research: JIDR",
                "Journal of intellectual disability research"
            ]
        );

        // Generic MDPI ISSN prefix fallback
        let cands_mdpi = easyscholar_query_candidates("Diagnostics", "2075-4418");
        assert_eq!(cands_mdpi, vec!["Diagnostics", "Diagnostics-Basel"]);
    }

    #[test]
    fn parse_extra_extracts_if_jcr_and_cas_partitions() {
        let m = parse_extra_journal_metric(
            "PMID: 123456\n影响因子: 12.4\nJCR分区: q1\n中科院分区升级版: 医学1区 Top\n",
        );
        assert_eq!(m.impact_factor, "12.4");
        assert_eq!(m.impact_factor_source, "extra");
        assert_eq!(m.journal_partition, "Q1 · 医学1区 Top");

        let m2 = parse_extra_journal_metric("IF: 4.7; JCR: Q2");
        assert_eq!(m2.impact_factor, "4.7");
        assert_eq!(m2.journal_partition, "Q2");
    }

    #[test]
    fn layer1_dual_ttl_negative_and_hit_sqlite_cache_and_never_leaks_miss() {
        let _lock = crate::platform::env_test_lock();
        let _iv = ScopedEnv::set("PAPERFORGE_EASYSCHOLAR_MIN_INTERVAL_S", "0");
        let _cap = ScopedEnv::set("PAPERFORGE_EASYSCHOLAR_MAX_PER_SYNC", "25");
        reset_all();
        let vault = temp_vault("layer1_ttl");
        let base_t = 1_800_000_000.0;

        let hooks = MockHooks::new(Some("test-key"), base_t, |url, _| {
            if url.contains("Nature+Medicine") {
                HttpOutcome::Response {
                    status: 200,
                    body: json!({
                        "code": 200,
                        "data": {"officialRank": {"all": {"sciif": "58.7", "sci": "Q1", "sciUp": "医学1区"}}}
                    })
                    .to_string(),
                }
            } else {
                HttpOutcome::Response {
                    status: 200,
                    body: json!({"code": 200, "data": {"officialRank": {"all": {}}}}).to_string(),
                }
            }
        });

        // 1st lookup of unmatched journal -> 1 HTTP call, persists easyscholar_miss, never leaks to caller
        let r1 = lookup_journal_metric_with(
            "Unknown Quarterly Journal",
            "",
            &vault,
            "",
            None,
            "easyscholar",
            true,
            &hooks,
        );
        assert_eq!(r1, JournalMetric::default());
        assert_eq!(hooks.calls.borrow().len(), 1);

        // Verify persisted row in SQLite
        let db_path = paperforge_db_path(&vault);
        {
            let conn = Connection::open(&db_path).unwrap();
            let (imp, src): (String, String) = conn
                .query_row(
                    "SELECT impact_factor, impact_factor_source FROM journal_metrics WHERE journal_key = ?1",
                    [normalize_journal_key("Unknown Quarterly Journal", "")],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .unwrap();
            assert_eq!(imp, "");
            assert_eq!(src, EASYSCHOLAR_MISS_SOURCE);
        }

        // Simulate fresh daemon process (clear in-memory caches)
        clear_inmem_caches();
        reset_easyscholar_sync_budget(true);

        // 2nd lookup within 7d MUST make 0 HTTP calls and never leak easyscholar_miss
        let r2 = lookup_journal_metric_with(
            "Unknown Quarterly Journal",
            "",
            &vault,
            "",
            None,
            "easyscholar",
            true,
            &hooks,
        );
        assert_eq!(r2, JournalMetric::default());
        assert_eq!(hooks.calls.borrow().len(), 1);

        // Valid hit caches for 90 days
        let h1 = lookup_journal_metric_with(
            "Nature Medicine",
            "",
            &vault,
            "",
            None,
            "easyscholar",
            true,
            &hooks,
        );
        assert_eq!(h1.impact_factor, "58.7");
        assert_eq!(h1.impact_factor_source, "jcr");
        assert_eq!(h1.journal_partition, "Q1 · 医学1区");
        assert_eq!(hooks.calls.borrow().len(), 2);

        // Advance clock by 8 days (>7d miss TTL, <90d hit TTL)
        *hooks.wall_s.borrow_mut() = base_t + 8.0 * 86_400.0;
        clear_inmem_caches();
        reset_easyscholar_sync_budget(true);

        // 8-day-old valid hit still served from SQLite (0 HTTP calls)
        let h2 = lookup_journal_metric_with(
            "Nature Medicine",
            "",
            &vault,
            "",
            None,
            "easyscholar",
            true,
            &hooks,
        );
        assert_eq!(h2.impact_factor, "58.7");
        assert_eq!(hooks.calls.borrow().len(), 2);

        // 8-day-old miss has expired and re-queries EasyScholar (1 HTTP call)
        let r3 = lookup_journal_metric_with(
            "Unknown Quarterly Journal",
            "",
            &vault,
            "",
            None,
            "easyscholar",
            true,
            &hooks,
        );
        assert_eq!(r3, JournalMetric::default());
        assert_eq!(hooks.calls.borrow().len(), 3);

        // Advance clock by 91 days -> valid hit expires too
        *hooks.wall_s.borrow_mut() = base_t + 91.0 * 86_400.0;
        clear_inmem_caches();
        reset_easyscholar_sync_budget(true);
        let h3 = lookup_journal_metric_with(
            "Nature Medicine",
            "",
            &vault,
            "",
            None,
            "easyscholar",
            true,
            &hooks,
        );
        assert_eq!(h3.impact_factor, "58.7");
        assert_eq!(hooks.calls.borrow().len(), 4);

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn layer1_normalized_name_and_issn_dedup_triggers_1_http_call_across_5_papers() {
        let _lock = crate::platform::env_test_lock();
        let _iv = ScopedEnv::set("PAPERFORGE_EASYSCHOLAR_MIN_INTERVAL_S", "0");
        let _cap = ScopedEnv::set("PAPERFORGE_EASYSCHOLAR_MAX_PER_SYNC", "25");
        reset_all();
        let vault = temp_vault("layer1_dedup");

        let hooks = MockHooks::new(Some("test-key"), 1_800_000_000.0, |url, _| {
            if url.contains("Unmatched") {
                HttpOutcome::Response {
                    status: 200,
                    body: json!({"code": 200, "data": {"officialRank": {"all": {}}}}).to_string(),
                }
            } else {
                HttpOutcome::Response {
                    status: 200,
                    body: json!({
                        "code": 200,
                        "data": {"officialRank": {"all": {"sciif": "18.4", "sci": "Q1", "sciUp": "医学1区"}}}
                    })
                    .to_string(),
                }
            }
        });

        let variants = [
            ("Bioactive Materials", "2452-199X"),
            ("bioactive materials", ""),
            ("BIOACTIVE MATERIALS.", "9999-8888"),
            ("Bioactive  Materials", "2452-199X"),
            ("Bioact Mater", "2452-199X"), // Deduped by ISSN!
        ];
        {
            let _batch = begin_easyscholar_sync_batch();
            for (name, issn) in variants {
                let res = lookup_journal_metric_with(
                    name,
                    "",
                    &vault,
                    issn,
                    None,
                    "easyscholar",
                    true,
                    &hooks,
                );
                assert_eq!(res.impact_factor, "18.4");
                assert_eq!(res.impact_factor_source, "jcr");
            }
        }
        assert_eq!(hooks.calls.borrow().len(), 1);

        let miss_variants = [
            ("Unmatched Quarterly", "1111-2222"),
            ("unmatched quarterly", ""),
            ("UNMATCHED QUARTERLY.", "3333-4444"),
            ("Unmatched  Quarterly", ""),
            ("Unmatched Quarterly", "1111-2222"),
        ];
        {
            let _batch = begin_easyscholar_sync_batch();
            for (name, issn) in miss_variants {
                let res = lookup_journal_metric_with(
                    name,
                    "",
                    &vault,
                    issn,
                    None,
                    "easyscholar",
                    true,
                    &hooks,
                );
                assert_eq!(res, JournalMetric::default());
            }
        }
        assert_eq!(hooks.calls.borrow().len(), 2);

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn layer2_politeness_interval_enforces_min_spacing() {
        let _lock = crate::platform::env_test_lock();
        let _iv = ScopedEnv::set("PAPERFORGE_EASYSCHOLAR_MIN_INTERVAL_S", "0.35");
        let _cap = ScopedEnv::set("PAPERFORGE_EASYSCHOLAR_MAX_PER_SYNC", "25");
        reset_all();
        let vault = temp_vault("layer2_throttle");

        let hooks = MockHooks::new(Some("test-key"), 1_800_000_000.0, |_url, mono| {
            *mono.borrow_mut() += 0.05; // simulate 50ms HTTP latency
            HttpOutcome::Response {
                status: 200,
                body: json!({"code": 200, "data": {"officialRank": {"all": {"sciif": "4.0", "sci": "Q2"}}}})
                    .to_string(),
            }
        });

        {
            let _batch = begin_easyscholar_sync_batch();
            for name in [
                "Throttle Journal A",
                "Throttle Journal B",
                "Throttle Journal C",
            ] {
                let r = lookup_journal_metric_with(
                    name,
                    "",
                    &vault,
                    "",
                    None,
                    "easyscholar",
                    true,
                    &hooks,
                );
                assert_eq!(r.impact_factor, "4.0");
            }
        }

        let sleeps = hooks.sleeps.borrow();
        assert_eq!(sleeps.len(), 2);
        for &s in sleeps.iter() {
            assert!((s - 0.30).abs() < 1e-6, "expected ~0.30s sleep, got {s}");
        }

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn layer3_per_sync_cap_limits_live_queries_and_backfills_on_next_sync() {
        let _lock = crate::platform::env_test_lock();
        let _iv = ScopedEnv::set("PAPERFORGE_EASYSCHOLAR_MIN_INTERVAL_S", "0");
        let _cap = ScopedEnv::set("PAPERFORGE_EASYSCHOLAR_MAX_PER_SYNC", "3");
        reset_all();
        let vault = temp_vault("layer3_cap");

        let hooks = MockHooks::new(Some("test-key"), 1_800_000_000.0, |_url, _| {
            HttpOutcome::Response {
                status: 200,
                body: json!({"code": 200, "data": {"officialRank": {"all": {"sciif": "5.2", "sci": "Q1"}}}})
                    .to_string(),
            }
        });

        let journals: Vec<String> = (1..=7).map(|i| format!("Unique Journal {i}")).collect();

        // Sync batch #1: only first 3 live uncached journals hit HTTP; remaining 4 deferred (not poisoned!)
        let res1: Vec<String> = {
            let _batch = begin_easyscholar_sync_batch();
            journals
                .iter()
                .map(|j| {
                    lookup_journal_metric_with(j, "", &vault, "", None, "easyscholar", true, &hooks)
                        .impact_factor
                })
                .collect()
        };
        assert_eq!(hooks.calls.borrow().len(), 3);
        assert_eq!(res1[0..3], ["5.2", "5.2", "5.2"]);
        assert_eq!(res1[3..7], ["", "", "", ""]);
        let stats1 = get_easyscholar_guard_stats_at(1_800_000_000.0);
        assert_eq!(stats1.live_queries, 3);
        assert_eq!(stats1.capped_journals, 4);

        // Sync batch #2: journals 1..3 come from cache (0 HTTP, 0 budget), journals 4..6 backfill!
        let res2: Vec<String> = {
            let _batch = begin_easyscholar_sync_batch();
            journals
                .iter()
                .map(|j| {
                    lookup_journal_metric_with(j, "", &vault, "", None, "easyscholar", true, &hooks)
                        .impact_factor
                })
                .collect()
        };
        assert_eq!(hooks.calls.borrow().len(), 6);
        assert_eq!(res2[0..6], ["5.2"; 6]);
        assert_eq!(res2[6], "");

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn layer4_http_429_403_and_api_code_429_trip_breaker_with_persistent_cooldown() {
        let _lock = crate::platform::env_test_lock();
        let _iv = ScopedEnv::set("PAPERFORGE_EASYSCHOLAR_MIN_INTERVAL_S", "0");
        let _cap = ScopedEnv::set("PAPERFORGE_EASYSCHOLAR_MAX_PER_SYNC", "25");
        let _cd = ScopedEnv::set("PAPERFORGE_EASYSCHOLAR_COOLDOWN_S", "900");

        for (label, outcome_kind) in [("http429", 0), ("http403", 1), ("api429", 2)] {
            reset_all();
            let vault = temp_vault(label);
            let t0 = 1_800_000_000.0;
            let hooks = MockHooks::new(Some("test-key"), t0, move |_url, _| match outcome_kind {
                0 => HttpOutcome::Response {
                    status: 429,
                    body: "Too Many Requests".to_string(),
                },
                1 => HttpOutcome::Response {
                    status: 403,
                    body: "Forbidden".to_string(),
                },
                _ => HttpOutcome::Response {
                    status: 200,
                    body: json!({"code": 429, "msg": "rate limited"}).to_string(),
                },
            });

            {
                let _batch = begin_easyscholar_sync_batch();
                for i in 0..5 {
                    let r = lookup_journal_metric_with(
                        &format!("Blocked Journal {i}"),
                        "",
                        &vault,
                        "",
                        None,
                        "easyscholar",
                        true,
                        &hooks,
                    );
                    assert_eq!(r, JournalMetric::default());
                }
            }
            assert_eq!(hooks.calls.borrow().len(), 1, "failed on {label}");
            let st = get_easyscholar_guard_stats_at(t0);
            assert!(st.breaker_tripped);
            assert!(st.cooldown_until >= t0 + 899.0);

            // Back-to-back sync still honors active cooldown (0 HTTP calls)
            {
                let _batch = begin_easyscholar_sync_batch();
                let r = lookup_journal_metric_with(
                    "Another Journal",
                    "",
                    &vault,
                    "",
                    None,
                    "easyscholar",
                    true,
                    &hooks,
                );
                assert_eq!(r, JournalMetric::default());
            }
            assert_eq!(
                hooks.calls.borrow().len(),
                1,
                "cooldown must persist on {label}"
            );

            // Rate-limited journals must NOT be poisoned into SQLite as easyscholar_miss
            assert!(!paperforge_db_path(&vault).is_file());

            // After cooldown expires (t0 + 901s), new batch resumes cleanly
            *hooks.wall_s.borrow_mut() = t0 + 901.0;
            {
                let _batch = begin_easyscholar_sync_batch();
                let _ = lookup_journal_metric_with(
                    "After Cooldown Journal",
                    "",
                    &vault,
                    "",
                    None,
                    "easyscholar",
                    true,
                    &hooks,
                );
            }
            assert_eq!(
                hooks.calls.borrow().len(),
                2,
                "should resume after cooldown on {label}"
            );

            let _ = fs::remove_dir_all(&vault);
        }
    }

    #[test]
    fn layer4_three_consecutive_errors_trip_circuit_breaker_without_poisoning_cache() {
        let _lock = crate::platform::env_test_lock();
        let _iv = ScopedEnv::set("PAPERFORGE_EASYSCHOLAR_MIN_INTERVAL_S", "0");
        let _cap = ScopedEnv::set("PAPERFORGE_EASYSCHOLAR_MAX_PER_SYNC", "25");
        let _err = ScopedEnv::set("PAPERFORGE_EASYSCHOLAR_MAX_CONSECUTIVE_ERRORS", "3");
        reset_all();
        let vault = temp_vault("layer4_3err");

        let hooks = MockHooks::new(Some("test-key"), 1_800_000_000.0, |_url, _| {
            HttpOutcome::TransportError("connection reset".to_string())
        });

        {
            let _batch = begin_easyscholar_sync_batch();
            for i in 0..6 {
                let r = lookup_journal_metric_with(
                    &format!("Error Journal {i}"),
                    "",
                    &vault,
                    "",
                    None,
                    "easyscholar",
                    true,
                    &hooks,
                );
                assert_eq!(r, JournalMetric::default());
            }
        }

        assert_eq!(hooks.calls.borrow().len(), 3);
        let st = get_easyscholar_guard_stats_at(1_800_000_000.0);
        assert!(st.breaker_tripped);
        assert_eq!(st.consecutive_errors, 3);
        assert!(!paperforge_db_path(&vault).is_file());

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn easyscholar_mode_takes_precedence_over_stale_zotero_extra() {
        let _lock = crate::platform::env_test_lock();
        let _iv = ScopedEnv::set("PAPERFORGE_EASYSCHOLAR_MIN_INTERVAL_S", "0");
        reset_all();
        let vault = temp_vault("precedence");

        let hooks = MockHooks::new(Some("test-key"), 1_800_000_000.0, |_url, _| {
            HttpOutcome::Response {
                status: 200,
                body: json!({
                    "code": 200,
                    "data": {"officialRank": {"all": {"sciif": "15.8", "sci": "Q1", "sciUp": "医学1区"}}}
                })
                .to_string(),
            }
        });

        let stale_extra = "影响因子: 3.1\nJCR: Q3";

        // In easyscholar mode, fresh EasyScholar overrides stale Zotero extra!
        let m_es = lookup_journal_metric_with(
            "Radiology",
            stale_extra,
            &vault,
            "0033-8419",
            None,
            "easyscholar",
            true,
            &hooks,
        );
        assert_eq!(m_es.impact_factor, "15.8");
        assert_eq!(m_es.impact_factor_source, "jcr");
        assert_eq!(m_es.journal_partition, "Q1 · 医学1区");

        // In local_only mode, zero HTTP calls and extra is used
        let m_local = lookup_journal_metric_with(
            "Another Stale Journal",
            stale_extra,
            &vault,
            "",
            None,
            "local_only",
            true,
            &hooks,
        );
        assert_eq!(m_local.impact_factor, "3.1");
        assert_eq!(m_local.impact_factor_source, "extra");
        assert_eq!(hooks.calls.borrow().len(), 1);

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn cjk_journal_names_are_preserved_by_norm_journal_name() {
        assert_eq!(norm_journal_name("中华肝脏病杂志"), "中华肝脏病杂志");
        assert_eq!(
            norm_journal_name("中华骨科杂志 (Chinese Journal of Orthopaedics)"),
            "中华骨科杂志 chinese journal of orthopaedics"
        );
        assert_eq!(norm_journal_name("Nature Medicine"), "nature medicine");
        assert_eq!(norm_journal_name("Life-Basel"), "life basel");
        assert_eq!(
            normalize_journal_key("中华肝脏病杂志", ""),
            "中华肝脏病杂志"
        );
        assert_ne!(
            normalize_journal_key("中华肝脏病杂志", ""),
            normalize_journal_key("中华骨科杂志", "")
        );
    }

    #[test]
    fn local_only_does_not_poison_easyscholar_network_miss_cache() {
        let _lock = crate::platform::env_test_lock();
        let _iv = ScopedEnv::set("PAPERFORGE_EASYSCHOLAR_MIN_INTERVAL_S", "0");
        reset_all();
        let vault = temp_vault("local_only_no_poison");

        let hooks = MockHooks::new(Some("test-key"), 1_800_000_000.0, |_url, _| {
            HttpOutcome::Response {
                status: 200,
                body: json!({
                    "code": 200,
                    "data": {"officialRank": {"all": {"sciif": "12.4", "sci": "Q1", "sciUp": "医学1区"}}}
                })
                .to_string(),
            }
        });

        // 1. Lookup in local_only mode -> miss, 0 HTTP calls, must NOT poison network miss cache!
        let m1 = lookup_journal_metric_with(
            "Journal of Experimental Medicine",
            "",
            &vault,
            "0022-1007",
            None,
            "local_only",
            true,
            &hooks,
        );
        assert_eq!(m1, JournalMetric::default());
        assert_eq!(hooks.calls.borrow().len(), 0);

        // 2. Switch immediately to easyscholar mode WITHOUT clearing in-memory caches!
        let m2 = lookup_journal_metric_with(
            "Journal of Experimental Medicine",
            "",
            &vault,
            "0022-1007",
            None,
            "easyscholar",
            true,
            &hooks,
        );
        assert_eq!(m2.impact_factor, "12.4");
        assert_eq!(m2.impact_factor_source, "jcr");
        assert_eq!(hooks.calls.borrow().len(), 1);

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn inmem_hits_respect_90d_ttl_and_vault_scoping() {
        let _lock = crate::platform::env_test_lock();
        let _iv = ScopedEnv::set("PAPERFORGE_EASYSCHOLAR_MIN_INTERVAL_S", "0");
        reset_all();
        let vault_a = temp_vault("inmem_ttl_a");
        let vault_b = temp_vault("inmem_ttl_b");

        let call_n = std::sync::atomic::AtomicUsize::new(0);
        let hooks = MockHooks::new(Some("test-key"), 1_800_000_000.0, |_url, _mono| {
            let n = call_n.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let score = if n == 0 { "10.0" } else { "20.5" };
            HttpOutcome::Response {
                status: 200,
                body: json!({
                    "code": 200,
                    "data": {"officialRank": {"all": {"sciif": score, "sci": "Q1"}}}
                })
                .to_string(),
            }
        });

        // Populate vault_a at t0
        let a1 = lookup_journal_metric_with(
            "Nature",
            "",
            &vault_a,
            "0028-0836",
            None,
            "easyscholar",
            true,
            &hooks,
        );
        assert_eq!(a1.impact_factor, "10.0");
        assert_eq!(hooks.calls.borrow().len(), 1);

        // vault_b with allow_network=false must NOT leak vault_a's inmem_hits!
        let b1 = lookup_journal_metric_with(
            "Nature",
            "",
            &vault_b,
            "0028-0836",
            None,
            "easyscholar",
            false,
            &hooks,
        );
        assert_eq!(
            b1,
            JournalMetric::default(),
            "inmem_hits must be scoped by vault"
        );

        // Advance wall clock past 90-day TTL -> vault_a's inmem_hits must expire and re-fetch!
        *hooks.wall_s.borrow_mut() = 1_800_000_000.0 + CACHE_TTL_SECONDS + 10.0;
        let a2 = lookup_journal_metric_with(
            "Nature",
            "",
            &vault_a,
            "0028-0836",
            None,
            "easyscholar",
            true,
            &hooks,
        );
        assert_eq!(
            a2.impact_factor, "20.5",
            "expired inmem hit must re-fetch updated metric"
        );
        assert_eq!(hooks.calls.borrow().len(), 2);

        let _ = fs::remove_dir_all(&vault_a);
        let _ = fs::remove_dir_all(&vault_b);
    }

    #[test]
    fn expired_batch_deadline_does_not_inflate_live_queries() {
        let _lock = crate::platform::env_test_lock();
        let _iv = ScopedEnv::set("PAPERFORGE_EASYSCHOLAR_MIN_INTERVAL_S", "0");
        reset_all();
        let vault = temp_vault("expired_deadline_budget");

        let hooks = MockHooks::new(Some("test-key"), 1_800_000_000.0, |_url, _| {
            HttpOutcome::Response {
                status: 200,
                body: json!({
                    "code": 200,
                    "data": {"officialRank": {"all": {"sciif": "9.9"}}}
                })
                .to_string(),
            }
        });

        {
            let _batch = begin_easyscholar_sync_batch();
            {
                let mut g = guard_lock().lock_recover();
                g.batch_deadline = Some(Instant::now() - Duration::from_secs(1));
            }
            for i in 0..3 {
                let m = lookup_journal_metric_with(
                    &format!("Expired Budget Journal {i}"),
                    "",
                    &vault,
                    "",
                    None,
                    "easyscholar",
                    true,
                    &hooks,
                );
                assert_eq!(m, JournalMetric::default());
            }
        }

        assert_eq!(hooks.calls.borrow().len(), 0);
        let st = get_easyscholar_guard_stats_at(1_800_000_000.0);
        assert_eq!(
            st.live_queries, 0,
            "expired batch deadline must not inflate live_queries"
        );
        assert_eq!(st.capped_journals, 0);

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn inmem_miss_network_expires_after_miss_cache_ttl() {
        reset_all();
        let t0 = 1_800_000_000.0;
        record_inmem_miss(true, "vault-ttl", "k_journal", "journal norm", t0);
        assert!(is_inmem_miss(
            true,
            "vault-ttl",
            "k_journal",
            "journal norm",
            t0 + MISS_CACHE_TTL_SECONDS - 10.0
        ));
        assert!(!is_inmem_miss(
            true,
            "vault-ttl",
            "k_journal",
            "journal norm",
            t0 + MISS_CACHE_TTL_SECONDS + 1.0
        ));
    }

    #[test]
    fn test_sch004_easyscholar_metric_carries_year_and_source() {
        reset_all();
        // 1. Explicit year in EasyScholar payload
        let hooks_explicit = MockHooks::new(Some("sec-key"), 1_767_225_600.0, |_url, _| {
            HttpOutcome::Response {
                status: 200,
                body: serde_json::json!({
                    "code": 200,
                    "data": {
                        "officialRank": {
                            "all": {
                                "sciif": "12.5",
                                "sci": "Q1",
                                "sciUp": "医学1区",
                                "year": 2025
                            }
                        }
                    }
                })
                .to_string(),
            }
        });
        let (m1, st1) = fetch_easyscholar_once_with("Nature Test", "sec-key", &hooks_explicit);
        assert_eq!(st1, FetchStatus::Ok);
        let m1 = m1.unwrap();
        assert_eq!(m1.impact_factor, "12.5");
        assert_eq!(m1.impact_factor_source, "jcr");
        assert_eq!(m1.impact_factor_year, "2025");

        // 2. Fallback to fetch timestamp UTC year when payload omits year
        let hooks_fallback = MockHooks::new(Some("sec-key"), 1_767_225_600.0, |_url, _| {
            HttpOutcome::Response {
                status: 200,
                body: serde_json::json!({
                    "code": 200,
                    "data": {
                        "officialRank": {
                            "all": {
                                "sciif": "12.5",
                                "sci": "Q1"
                            }
                        }
                    }
                })
                .to_string(),
            }
        });
        let (m2, st2) = fetch_easyscholar_once_with("Nature Test", "sec-key", &hooks_fallback);
        assert_eq!(st2, FetchStatus::Ok);
        let m2 = m2.unwrap();
        assert_eq!(m2.impact_factor, "12.5");
        assert_eq!(m2.impact_factor_source, "jcr");
        assert_eq!(m2.impact_factor_year, "2026");
    }

    #[test]
    fn clean_partition_piece_strips_trailing_punctuation() {
        assert_eq!(
            clean_partition_piece("生物学2区 · 微生物学2区。"),
            "生物学2区 · 微生物学2区"
        );
        assert_eq!(clean_partition_piece(" 医学1区； "), "医学1区");
        assert_eq!(clean_partition_piece("Q1."), "Q1");
        assert_eq!(
            extract_labeled_cas("中科院分区: 医学1区。"),
            Some("医学1区".to_string())
        );
    }
}
