//! Native Schema-v2 `paperforge.json` configuration & path authority.
//!
//! Matches `paperforge/config.py` and `paperforge/commands/config.py` wire
//! contracts byte-for-byte so `config list|get|set|unset|validate|paths|init`
//! and `paths --json` execute in `< 0.5ms` with zero Python runtime dependency.

use crate::platform::{acquire_advisory_lock, atomic_write_bytes};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{OnceLock, RwLock};
use std::time::UNIX_EPOCH;

pub const PF_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const SCHEMA_VERSION: i64 = 2;
pub const CONFIG_FILE: &str = "paperforge.json";

#[derive(Clone)]
pub struct FieldSpec {
    pub key: &'static str,
    pub nested_vault_config: bool,
    pub value_type: &'static str, // "path" | "string" | "boolean" | "enum"
    pub default_str: &'static str,
    pub default_bool: Option<bool>,
    pub env_var: Option<&'static str>,
    pub choices: &'static [&'static str],
    pub writable: bool,
    pub allow_empty: bool,
    pub vault_relative: bool,
}

pub const AGENT_PLATFORMS: &[&str] = &[
    "opencode",
    "claude",
    "codex",
    "cursor",
    "gemini",
    "kilo",
    "pi",
    "omp",
    "crush",
    "kimi",
    "github_copilot",
    "cline",
    "windsurf",
    "augment",
    "trae",
];

pub const PROVIDER_TYPES: &[&str] = &["openai_sdk", "requests", "onnx_local"];
pub const ZOTERO_SOURCE_MODES: &[&str] = &["sqlite", "bbt"];
pub const DOMAIN_MODES: &[&str] = &["per_collection", "unified"];
pub const JOURNAL_METRICS_MODES: &[&str] = &["auto", "easyscholar", "local_only"];
pub const OCR_PROVIDERS: &[&str] = &["paddleocr", "mineru", "native_pdf"];
pub const MINERU_OCR_MODES: &[&str] = &["auto", "txt", "ocr"];
pub const TRANS_DEFAULT_VIEWS: &[&str] = &[
    "original",
    "translated",
    "overlay",
    "bilingual",
    "side_by_side",
];
pub const TRANS_PROVIDERS: &[&str] = &[
    "deepseek",
    "siliconflow",
    "dashscope",
    "zhipu",
    "openai",
    "openrouter",
    "ollama",
    "custom",
];
pub const TRANS_FONT_PRESETS: &[&str] = &[
    "medium_serif",
    "editorial_serif",
    "classic_song",
    "modern_sans",
];

pub const FIELD_SPECS: &[FieldSpec] = &[
    FieldSpec {
        key: "system_dir",
        nested_vault_config: true,
        value_type: "path",
        default_str: "System",
        default_bool: None,
        env_var: Some("PAPERFORGE_SYSTEM_DIR"),
        choices: &[],
        writable: true,
        allow_empty: false,
        vault_relative: true,
    },
    FieldSpec {
        key: "resources_dir",
        nested_vault_config: true,
        value_type: "path",
        default_str: "Resources",
        default_bool: None,
        env_var: Some("PAPERFORGE_RESOURCES_DIR"),
        choices: &[],
        writable: true,
        allow_empty: false,
        vault_relative: true,
    },
    FieldSpec {
        key: "literature_dir",
        nested_vault_config: true,
        value_type: "path",
        default_str: "Literature",
        default_bool: None,
        env_var: Some("PAPERFORGE_LITERATURE_DIR"),
        choices: &[],
        writable: true,
        allow_empty: false,
        vault_relative: true,
    },
    FieldSpec {
        key: "control_dir",
        nested_vault_config: true,
        value_type: "path",
        default_str: "LiteratureControl",
        default_bool: None,
        env_var: Some("PAPERFORGE_CONTROL_DIR"),
        choices: &[],
        writable: true,
        allow_empty: false,
        vault_relative: true,
    },
    FieldSpec {
        key: "base_dir",
        nested_vault_config: true,
        value_type: "path",
        default_str: "Bases",
        default_bool: None,
        env_var: Some("PAPERFORGE_BASE_DIR"),
        choices: &[],
        writable: true,
        allow_empty: false,
        vault_relative: true,
    },
    FieldSpec {
        key: "skill_dir",
        nested_vault_config: true,
        value_type: "path",
        default_str: ".agents/skills",
        default_bool: None,
        env_var: Some("PAPERFORGE_SKILL_DIR"),
        choices: &[],
        writable: true,
        allow_empty: false,
        vault_relative: true,
    },
    FieldSpec {
        key: "command_dir",
        nested_vault_config: true,
        value_type: "path",
        default_str: ".opencode/command",
        default_bool: None,
        env_var: Some("PAPERFORGE_COMMAND_DIR"),
        choices: &[],
        writable: true,
        allow_empty: false,
        vault_relative: true,
    },
    FieldSpec {
        key: "zotero_data_dir",
        nested_vault_config: false,
        value_type: "path",
        default_str: "",
        default_bool: None,
        env_var: Some("ZOTERO_DATA_DIR"),
        choices: &[],
        writable: true,
        allow_empty: true,
        vault_relative: false,
    },
    FieldSpec {
        key: "agent_platform",
        nested_vault_config: false,
        value_type: "enum",
        default_str: "opencode",
        default_bool: None,
        env_var: Some("PAPERFORGE_AGENT_PLATFORM"),
        choices: AGENT_PLATFORMS,
        writable: true,
        allow_empty: false,
        vault_relative: false,
    },
    FieldSpec {
        key: "auto_analyze_after_ocr",
        nested_vault_config: false,
        value_type: "boolean",
        default_str: "",
        default_bool: Some(false),
        env_var: None,
        choices: &[],
        writable: true,
        allow_empty: false,
        vault_relative: false,
    },
    FieldSpec {
        key: "ocr_profile",
        nested_vault_config: false,
        value_type: "string",
        default_str: "default",
        default_bool: None,
        env_var: Some("PAPERFORGE_OCR_PROFILE"),
        choices: &[],
        writable: true,
        allow_empty: false,
        vault_relative: false,
    },
    FieldSpec {
        key: "paddleocr_job_url",
        nested_vault_config: false,
        value_type: "string",
        default_str: "https://paddleocr.aistudio-app.com/api/v2/ocr/jobs",
        default_bool: None,
        env_var: Some("PADDLEOCR_JOB_URL"),
        choices: &[],
        writable: true,
        allow_empty: false,
        vault_relative: false,
    },
    FieldSpec {
        key: "paddleocr_model",
        nested_vault_config: false,
        value_type: "string",
        default_str: "PaddleOCR-VL-1.6",
        default_bool: None,
        env_var: Some("PADDLEOCR_MODEL"),
        choices: &[],
        writable: true,
        allow_empty: false,
        vault_relative: false,
    },
    FieldSpec {
        key: "embedding_profile",
        nested_vault_config: false,
        value_type: "string",
        default_str: "default",
        default_bool: None,
        env_var: Some("PAPERFORGE_EMBEDDING_PROFILE"),
        choices: &[],
        writable: true,
        allow_empty: false,
        vault_relative: false,
    },
    FieldSpec {
        key: "local_embedding_enabled",
        nested_vault_config: false,
        value_type: "boolean",
        default_str: "",
        default_bool: Some(false),
        env_var: Some("PAPERFORGE_LOCAL_EMBEDDING_ENABLED"),
        choices: &[],
        writable: true,
        allow_empty: false,
        vault_relative: false,
    },
    FieldSpec {
        key: "vector_db_provider_type",
        nested_vault_config: false,
        value_type: "enum",
        default_str: "openai_sdk",
        default_bool: None,
        env_var: Some("VECTOR_DB_PROVIDER_TYPE"),
        choices: PROVIDER_TYPES,
        writable: true,
        allow_empty: false,
        vault_relative: false,
    },
    FieldSpec {
        key: "vector_db_api_base",
        nested_vault_config: false,
        value_type: "string",
        default_str: "",
        default_bool: None,
        env_var: Some("VECTOR_DB_API_BASE"),
        choices: &[],
        writable: true,
        allow_empty: true,
        vault_relative: false,
    },
    FieldSpec {
        key: "vector_db_api_model",
        nested_vault_config: false,
        value_type: "string",
        default_str: "text-embedding-3-small",
        default_bool: None,
        env_var: Some("VECTOR_DB_API_MODEL"),
        choices: &[],
        writable: true,
        allow_empty: false,
        vault_relative: false,
    },
    FieldSpec {
        key: "vector_db_dimensions",
        nested_vault_config: false,
        value_type: "string",
        default_str: "",
        default_bool: None,
        env_var: Some("VECTOR_DB_DIMENSIONS"),
        choices: &[],
        writable: true,
        allow_empty: true,
        vault_relative: false,
    },
    FieldSpec {
        key: "zotero_source_mode",
        nested_vault_config: false,
        value_type: "enum",
        default_str: "sqlite",
        default_bool: None,
        env_var: Some("PAPERFORGE_ZOTERO_SOURCE_MODE"),
        choices: ZOTERO_SOURCE_MODES,
        writable: true,
        allow_empty: false,
        vault_relative: false,
    },
    FieldSpec {
        key: "domain_mode",
        nested_vault_config: false,
        value_type: "enum",
        default_str: "per_collection",
        default_bool: None,
        env_var: Some("PAPERFORGE_DOMAIN_MODE"),
        choices: DOMAIN_MODES,
        writable: true,
        allow_empty: false,
        vault_relative: false,
    },
    FieldSpec {
        key: "zotero_selected_collections",
        nested_vault_config: false,
        value_type: "string",
        default_str: "",
        default_bool: None,
        env_var: Some("PAPERFORGE_ZOTERO_COLLECTIONS"),
        choices: &[],
        writable: true,
        allow_empty: true,
        vault_relative: false,
    },
    FieldSpec {
        key: "journal_metrics_mode",
        nested_vault_config: false,
        value_type: "enum",
        default_str: "auto",
        default_bool: None,
        env_var: Some("PAPERFORGE_JOURNAL_METRICS_MODE"),
        choices: JOURNAL_METRICS_MODES,
        writable: true,
        allow_empty: false,
        vault_relative: false,
    },
    FieldSpec {
        key: "ocr_provider",
        nested_vault_config: false,
        value_type: "enum",
        default_str: "paddleocr",
        default_bool: None,
        env_var: Some("PAPERFORGE_OCR_PROVIDER"),
        choices: OCR_PROVIDERS,
        writable: true,
        allow_empty: false,
        vault_relative: false,
    },
    FieldSpec {
        key: "mineru_ocr_mode",
        nested_vault_config: false,
        value_type: "enum",
        default_str: "auto",
        default_bool: None,
        env_var: Some("MINERU_OCR_MODE"),
        choices: MINERU_OCR_MODES,
        writable: true,
        allow_empty: false,
        vault_relative: false,
    },
    FieldSpec {
        key: "mineru_api_url",
        nested_vault_config: false,
        value_type: "string",
        default_str: "",
        default_bool: None,
        env_var: Some("MINERU_API_URL"),
        choices: &[],
        writable: true,
        allow_empty: true,
        vault_relative: false,
    },
    FieldSpec {
        key: "trans_default_view",
        nested_vault_config: false,
        value_type: "enum",
        default_str: "original",
        default_bool: None,
        env_var: Some("PAPERFORGE_TRANS_DEFAULT_VIEW"),
        choices: TRANS_DEFAULT_VIEWS,
        writable: true,
        allow_empty: false,
        vault_relative: false,
    },
    FieldSpec {
        key: "trans_target_lang",
        nested_vault_config: false,
        value_type: "string",
        default_str: "zh",
        default_bool: None,
        env_var: Some("PAPERFORGE_TRANS_TARGET_LANG"),
        choices: &[],
        writable: true,
        allow_empty: false,
        vault_relative: false,
    },
    FieldSpec {
        key: "trans_provider",
        nested_vault_config: false,
        value_type: "enum",
        default_str: "deepseek",
        default_bool: None,
        env_var: Some("PAPERFORGE_TRANS_PROVIDER"),
        choices: TRANS_PROVIDERS,
        writable: true,
        allow_empty: false,
        vault_relative: false,
    },
    FieldSpec {
        key: "trans_base_url",
        nested_vault_config: false,
        value_type: "string",
        default_str: "https://api.deepseek.com/v1",
        default_bool: None,
        env_var: Some("PAPERFORGE_TRANS_BASE_URL"),
        choices: &[],
        writable: true,
        allow_empty: false,
        vault_relative: false,
    },
    FieldSpec {
        key: "trans_model",
        nested_vault_config: false,
        value_type: "string",
        default_str: "deepseek-chat",
        default_bool: None,
        env_var: Some("PAPERFORGE_TRANS_MODEL"),
        choices: &[],
        writable: true,
        allow_empty: false,
        vault_relative: false,
    },
    FieldSpec {
        key: "trans_font_preset",
        nested_vault_config: false,
        value_type: "enum",
        default_str: "medium_serif",
        default_bool: None,
        env_var: Some("PAPERFORGE_TRANS_FONT_PRESET"),
        choices: TRANS_FONT_PRESETS,
        writable: true,
        allow_empty: false,
        vault_relative: false,
    },
    FieldSpec {
        key: "fetch_default_collection",
        nested_vault_config: false,
        value_type: "string",
        default_str: "",
        default_bool: None,
        env_var: Some("PAPERFORGE_FETCH_DEFAULT_COLLECTION"),
        choices: &[],
        writable: true,
        allow_empty: true,
        vault_relative: false,
    },
    FieldSpec {
        key: "fetch_unpaywall_email",
        nested_vault_config: false,
        value_type: "string",
        default_str: "",
        default_bool: None,
        env_var: Some("UNPAYWALL_EMAIL"),
        choices: &[],
        writable: true,
        allow_empty: true,
        vault_relative: false,
    },
];

const LEGACY_TOP_PATH_KEYS: &[&str] = &[
    "system_dir",
    "resources_dir",
    "literature_dir",
    "control_dir",
    "base_dir",
    "skill_dir",
    "command_dir",
];

const SECRET_SUBSTRINGS: &[&str] = &["api_key", "api_token", "token", "password", "secret"];

pub fn is_secret_like(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    SECRET_SUBSTRINGS.iter().any(|p| lower.contains(p))
}

pub fn pf_ok(command: &str, data: Value) -> Value {
    json!({
        "ok": true,
        "command": command,
        "version": PF_VERSION,
        "data": data,
        "error": Value::Null,
    })
}

pub fn pf_ok_with_warnings(command: &str, data: Value, warnings: &[String]) -> Value {
    if warnings.is_empty() {
        return pf_ok(command, data);
    }
    json!({
        "ok": true,
        "command": command,
        "version": PF_VERSION,
        "data": data,
        "error": Value::Null,
        "warnings": warnings,
    })
}

fn unknown_key_warnings(unknown_keys: &[String]) -> Vec<String> {
    unknown_keys
        .iter()
        .map(|k| format!("unknown field '{k}' preserved but not interpreted"))
        .collect()
}

pub fn pf_err(command: &str, code: &str, message: &str, details: Value, suggestions: &[&str]) -> Value {
    let mut err_obj = Map::new();
    err_obj.insert("code".into(), json!(code));
    err_obj.insert("message".into(), json!(message));
    err_obj.insert("details".into(), details);
    if !suggestions.is_empty() {
        err_obj.insert("suggestions".into(), json!(suggestions));
    }
    json!({
        "ok": false,
        "command": command,
        "version": PF_VERSION,
        "data": Value::Null,
        "error": Value::Object(err_obj),
    })
}

pub fn expand_tilde(raw: &str) -> PathBuf {
    if raw == "~" || raw.starts_with("~/") || raw.starts_with("~\\") {
        let home = env::var("HOME")
            .or_else(|_| env::var("USERPROFILE"))
            .unwrap_or_default();
        if !home.is_empty() {
            if raw == "~" {
                return PathBuf::from(home);
            }
            return PathBuf::from(home).join(&raw[2..]);
        }
    }
    PathBuf::from(raw)
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

#[derive(Clone)]
pub struct LoadedConfig {
    pub doc: Map<String, Value>,
    pub revision: String,
    pub unknown_keys: Vec<String>,
}

struct CachedLoadedConfig {
    mtime_ns: u64,
    len: u64,
    env_fp: [u8; 32],
    sha256_hex: String,
    loaded: LoadedConfig,
}

const MAX_CACHED_CONFIGS: usize = 64;

fn config_cache() -> &'static RwLock<HashMap<PathBuf, CachedLoadedConfig>> {
    static CACHE: OnceLock<RwLock<HashMap<PathBuf, CachedLoadedConfig>>> = OnceLock::new();
    CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

fn cfg_file_mtime_len(path: &Path) -> Option<(u64, u64)> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    Some((mtime_ns, meta.len()))
}

fn cfg_cache_key(cfg_path: &Path) -> PathBuf {
    crate::db_pool::canonical_path_cached(cfg_path)
}

fn relevant_env_fingerprint() -> [u8; 32] {
    let mut hasher = Sha256::new();
    for spec in FIELD_SPECS {
        if let Some(var_name) = spec.env_var {
            hasher.update(var_name.as_bytes());
            hasher.update([0u8]);
            match env::var_os(var_name) {
                Some(val) => {
                    hasher.update([1u8]);
                    hasher.update(val.to_string_lossy().as_bytes());
                }
                None => {
                    hasher.update([2u8]);
                }
            }
            hasher.update([0u8]);
        }
    }
    let digest = hasher.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

/// Immediately invalidate any cached `paperforge.json` entry for `vault`.
pub fn invalidate_config_cache(vault: &Path) {
    let cfg_path = vault.join(CONFIG_FILE);
    let lex_key = strip_verbatim_prefix(&cfg_path);
    let canon_key = cfg_cache_key(&cfg_path);
    let mut guard = match config_cache().write() {
        Ok(g) => g,
        Err(poisoned) => poisoned.into_inner(),
    };
    guard.remove(&canon_key);
    if lex_key != canon_key {
        guard.remove(&lex_key);
    }
    #[cfg(windows)]
    {
        let tc = canon_key.to_string_lossy().to_ascii_lowercase();
        let tl = lex_key.to_string_lossy().to_ascii_lowercase();
        guard.retain(|k, _| {
            let kl = k.to_string_lossy().to_ascii_lowercase();
            kl != tc && kl != tl
        });
    }
}

/// Return cached `(mtime_ns, len, raw_sha256_hex)` for `vault/paperforge.json`
/// when file metadata matches the cached entry, avoiding `fs::read` + SHA-256
/// hashing on every `base_snapshot_fingerprint` check.
pub fn cached_config_revision(vault: &Path) -> Option<(u64, u64, String)> {
    let cfg_path = vault.join(CONFIG_FILE);
    let (mtime_ns, len) = cfg_file_mtime_len(&cfg_path)?;
    let key = cfg_cache_key(&cfg_path);
    let guard = match config_cache().read() {
        Ok(g) => g,
        Err(poisoned) => poisoned.into_inner(),
    };
    let entry = guard.get(&key)?;
    if entry.mtime_ns == mtime_ns && entry.len == len {
        Some((entry.mtime_ns, entry.len, entry.sha256_hex.clone()))
    } else {
        None
    }
}

#[derive(Debug)]
pub enum ConfigIssue {
    NotFound(String),
    Corrupt(String),
    MigrationRequired(Vec<String>),
    FutureSchema(i64),
    SecretField(String),
    Invalid(String, String),
    InvalidEnvironment(String, String),
}

impl ConfigIssue {
    pub fn code(&self) -> &'static str {
        match self {
            ConfigIssue::NotFound(_) => "config.not_found",
            ConfigIssue::Corrupt(_) => "config.corrupt",
            ConfigIssue::MigrationRequired(_) => "config.migration_required",
            ConfigIssue::FutureSchema(_) => "config.future_schema",
            ConfigIssue::SecretField(_) => "config.secret_field",
            ConfigIssue::Invalid(_, _) => "config.invalid",
            ConfigIssue::InvalidEnvironment(_, _) => "config.invalid_environment",
        }
    }

    pub fn to_pf_error(&self, command: &str) -> Value {
        let c = self.code();
        let (details, suggestions): (Value, &[&str]) = match self {
            ConfigIssue::NotFound(p) => (
                json!({"config_code": c, "path": p}),
                &["run 'paperforge config init' or 'paperforge setup'"],
            ),
            ConfigIssue::Corrupt(p) => (json!({"config_code": c, "path": p}), &[]),
            ConfigIssue::MigrationRequired(keys) => (
                json!({"config_code": c, "legacy_keys": keys}),
                &["run 'paperforge config migrate --dry-run' to preview"],
            ),
            ConfigIssue::FutureSchema(sv) => (json!({"config_code": c, "schema_version": sv}), &[]),
            ConfigIssue::SecretField(k) => (json!({"config_code": c, "key": k}), &[]),
            ConfigIssue::Invalid(k, r) => (json!({"config_code": c, "key": k, "reason": r}), &[]),
            ConfigIssue::InvalidEnvironment(var, r) => (
                json!({"config_code": c, "variable": var, "reason": r}),
                &[],
            ),
        };
        pf_err(command, "VALIDATION_ERROR", c, details, suggestions)
    }
}

fn spec_default_value(spec: &FieldSpec) -> Value {
    if let Some(b) = spec.default_bool {
        Value::Bool(b)
    } else {
        Value::String(spec.default_str.to_string())
    }
}

fn validate_http_url(s: &str, key: &str) -> Result<(), String> {
    if !(s.starts_with("http://") || s.starts_with("https://")) {
        return Err(format!("value for '{key}' must be an http(s) URL"));
    }
    let after_scheme = s.split_once("://").map(|(_, rest)| rest).unwrap_or("");
    let authority = after_scheme.split('/').next().unwrap_or("");
    if authority.is_empty() {
        return Err(format!("value for '{key}' must include a host"));
    }
    if authority.contains('@') {
        return Err(format!("value for '{key}' must not contain userinfo credentials"));
    }
    Ok(())
}

fn validate_vector_api_base(s: &str, key: &str) -> Result<(), String> {
    if let Some(rest) = s.strip_prefix("local://") {
        let trimmed = rest.trim();
        let authority = trimmed.split('/').next().unwrap_or("");
        if trimmed.is_empty() || s.contains('\0') || authority.is_empty() || authority.contains('@') {
            return Err(format!("value for '{key}' must be a valid local:// or http(s) URL"));
        }
        return Ok(());
    }
    validate_http_url(s, key)
}

fn validate_profile_name(s: &str, key: &str) -> Result<(), String> {
    let bytes = s.as_bytes();
    if bytes.is_empty()
        || bytes.len() > 64
        || !bytes[0].is_ascii_lowercase()
        || !bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_')
    {
        return Err(format!("value for '{key}' must match [a-z][a-z0-9_]{{0,63}}"));
    }
    Ok(())
}

fn validate_vector_dimensions(s: &str, key: &str) -> Result<(), String> {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let n = trimmed
        .parse::<i64>()
        .map_err(|_| format!("value for '{key}' must be a positive integer between 1 and 65536"))?;
    if !(1..=65536).contains(&n) {
        return Err(format!(
            "value for '{key}' must be a positive integer between 1 and 65536"
        ));
    }
    Ok(())
}

fn validate_selected_collections(s: &str, key: &str) -> Result<(), String> {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    if trimmed.contains('\0') {
        return Err(format!("value for '{key}' cannot contain NUL bytes"));
    }
    if trimmed.starts_with('[')
        || trimmed.starts_with('{')
        || trimmed.ends_with(']')
        || trimmed.ends_with('}')
    {
        let parsed: Value = serde_json::from_str(trimmed).map_err(|_| {
            format!(
                "value for '{key}' must be a valid JSON array of strings (or comma-separated collection names)"
            )
        })?;
        let arr = parsed.as_array().ok_or_else(|| {
            format!("value for '{key}' JSON value must be an array of strings")
        })?;
        if !arr.iter().all(Value::is_string) {
            return Err(format!(
                "value for '{key}' JSON array must contain only strings"
            ));
        }
    }
    Ok(())
}

pub fn validate_scalar(spec: &FieldSpec, val: &Value) -> Result<Value, String> {
    match spec.value_type {
        "boolean" => match val {
            Value::Bool(b) => Ok(Value::Bool(*b)),
            Value::String(s) => match s.trim().to_ascii_lowercase().as_str() {
                "true" | "1" => Ok(Value::Bool(true)),
                "false" | "0" => Ok(Value::Bool(false)),
                _ => Err("must be true|false|1|0".into()),
            },
            _ => Err("must be true|false|1|0".into()),
        },
        "enum" => {
            let s = val.as_str().ok_or_else(|| "expected string".to_string())?;
            if s.trim().is_empty() && !spec.allow_empty {
                return Err("must not be empty".into());
            }
            if !spec.choices.contains(&s) {
                return Err(format!("must be one of {:?}", spec.choices));
            }
            Ok(Value::String(s.to_string()))
        }
        "path" => {
            let s = val.as_str().ok_or_else(|| "expected path string".to_string())?;
            if s.trim().is_empty() && !spec.allow_empty {
                return Err("must not be empty".into());
            }
            if spec.vault_relative && !s.trim().is_empty() {
                let bytes = s.as_bytes();
                let is_abs = s.starts_with(['/', '\\'])
                    || (bytes.len() >= 2 && bytes[1] == b':');
                if is_abs
                    || s.contains('\0')
                    || s.split(['/', '\\']).any(|seg| seg == "..")
                {
                    return Err("vault-relative path cannot be absolute or contain '..'".into());
                }
            }
            Ok(Value::String(s.to_string()))
        }
        _ => {
            let s = val.as_str().ok_or_else(|| "expected string".to_string())?;
            if s.trim().is_empty() && !spec.allow_empty {
                return Err("must not be empty".into());
            }
            if matches!(
                spec.key,
                "paddleocr_job_url" | "trans_base_url" | "mineru_api_url"
            ) && !s.trim().is_empty()
            {
                validate_http_url(s, spec.key)?;
            } else if spec.key == "vector_db_api_base" && !s.trim().is_empty() {
                validate_vector_api_base(s, spec.key)?;
            } else if matches!(spec.key, "ocr_profile" | "embedding_profile") {
                validate_profile_name(s, spec.key)?;
            } else if spec.key == "vector_db_dimensions" && !s.trim().is_empty() {
                validate_vector_dimensions(s, spec.key)?;
            } else if spec.key == "zotero_selected_collections" && !s.trim().is_empty() {
                validate_selected_collections(s, spec.key)?;
            }
            Ok(Value::String(s.to_string()))
        }
    }
}

pub fn load_canonical_config(vault: &Path) -> Result<LoadedConfig, ConfigIssue> {
    let cfg_path = vault.join(CONFIG_FILE);
    let Some((mtime_ns, len)) = cfg_file_mtime_len(&cfg_path) else {
        invalidate_config_cache(vault);
        return Err(ConfigIssue::NotFound(cfg_path.to_string_lossy().into_owned()));
    };
    let cache_key = cfg_cache_key(&cfg_path);
    let env_fp = relevant_env_fingerprint();
    {
        let guard = match config_cache().read() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        if let Some(entry) = guard.get(&cache_key) {
            if entry.mtime_ns == mtime_ns && entry.len == len && entry.env_fp == env_fp {
                return Ok(entry.loaded.clone());
            }
        }
    }
    let raw = fs::read(&cfg_path).map_err(|_| ConfigIssue::Corrupt(cfg_path.to_string_lossy().into_owned()))?;
    let parsed: Value =
        serde_json::from_slice(&raw).map_err(|_| ConfigIssue::Corrupt(cfg_path.to_string_lossy().into_owned()))?;
    let obj = parsed
        .as_object()
        .ok_or_else(|| ConfigIssue::Corrupt(cfg_path.to_string_lossy().into_owned()))?;

    for k in obj.keys() {
        if k != "vault_config" && is_secret_like(k) {
            return Err(ConfigIssue::SecretField(k.clone()));
        }
    }
    if let Some(vc) = obj.get("vault_config").and_then(|v| v.as_object()) {
        for k in vc.keys() {
            if is_secret_like(k) {
                return Err(ConfigIssue::SecretField(format!("vault_config.{k}")));
            }
        }
    }

    let mut legacy_hits = Vec::new();
    for &lk in LEGACY_TOP_PATH_KEYS {
        if obj.contains_key(lk) {
            legacy_hits.push(lk.to_string());
        }
    }
    for &dk in &["agent_key", "paperforge_path", "zotero_link"] {
        if obj.contains_key(dk) {
            legacy_hits.push(dk.to_string());
        }
    }
    // Align with Python `_schema_version_of`: accept integer 2 and string "2";
    // reject booleans, missing, < 2, and non-"2" strings as MigrationRequired.
    let sv = match obj.get("schema_version") {
        Some(Value::Number(n)) => n.as_i64(),
        Some(Value::String(s)) if s.trim() == "2" => Some(SCHEMA_VERSION),
        _ => None,
    };
    match sv {
        None => {
            legacy_hits.push("schema_version".into());
            return Err(ConfigIssue::MigrationRequired(legacy_hits));
        }
        Some(v) if v < SCHEMA_VERSION => {
            legacy_hits.push("schema_version".into());
            return Err(ConfigIssue::MigrationRequired(legacy_hits));
        }
        Some(v) if v > SCHEMA_VERSION => return Err(ConfigIssue::FutureSchema(v)),
        Some(_) => {}
    }
    if !legacy_hits.is_empty() {
        return Err(ConfigIssue::MigrationRequired(legacy_hits));
    }

    if let Some(vc_val) = obj.get("vault_config") {
        if !vc_val.is_object() {
            return Err(ConfigIssue::Invalid(
                "vault_config".into(),
                "must be an object".into(),
            ));
        }
    }

    // Validate stored known fields & collect unknown keys
    let mut unknown = Vec::new();
    for (k, v) in obj {
        if k == "schema_version" || k == "vault_config" {
            continue;
        }
        if k == "ocr_main_pdfs" {
            // Note: keys inside `ocr_main_pdfs` are paper citekeys/Zotero keys (e.g.
            // `vaswani2017_tokenizer`, `kim2024_insulin_secretion`), NOT config field
            // names — never apply `is_secret_like` to paper keys.
            if !v.as_object().is_some_and(|locks| locks.iter().all(|(key, path)| {
                !key.trim().is_empty()
                    && path.as_str().is_some_and(|p| !p.trim().is_empty())
            })) {
                return Err(ConfigIssue::Invalid(k.clone(), "expected a map of paper keys to PDF locators".into()));
            }
            continue;
        }
        if let Some(spec) = FIELD_SPECS.iter().find(|s| !s.nested_vault_config && s.key == k) {
            if !v.is_null() {
                validate_scalar(spec, v).map_err(|r| ConfigIssue::Invalid(k.clone(), r))?;
            }
        } else {
            unknown.push(k.clone());
        }
    }
    if let Some(vc) = obj.get("vault_config").and_then(|v| v.as_object()) {
        for (k, v) in vc {
            if let Some(spec) = FIELD_SPECS.iter().find(|s| s.nested_vault_config && s.key == k) {
                if !v.is_null() {
                    validate_scalar(spec, v)
                        .map_err(|r| ConfigIssue::Invalid(format!("vault_config.{k}"), r))?;
                }
            } else {
                unknown.push(format!("vault_config.{k}"));
            }
        }
    }
    unknown.sort();

    let hex = sha256_hex(&raw);
    let loaded = LoadedConfig {
        doc: obj.clone(),
        revision: format!("sha256:{hex}"),
        unknown_keys: unknown,
    };
    {
        let mut guard = match config_cache().write() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        if guard.len() >= MAX_CACHED_CONFIGS && !guard.contains_key(&cache_key) {
            guard.clear();
        }
        guard.insert(
            cache_key,
            CachedLoadedConfig {
                mtime_ns,
                len,
                env_fp,
                sha256_hex: hex,
                loaded: loaded.clone(),
            },
        );
    }
    Ok(loaded)
}

pub fn resolve_field_payload_checked(
    doc: &Map<String, Value>,
    spec: &FieldSpec,
) -> Result<Value, ConfigIssue> {
    let stored_opt = if spec.nested_vault_config {
        doc.get("vault_config")
            .and_then(|v| v.as_object())
            .and_then(|vc| vc.get(spec.key))
            .filter(|v| !v.is_null())
    } else {
        doc.get(spec.key).filter(|v| !v.is_null())
    };

    let stored_val = stored_opt.and_then(|v| validate_scalar(spec, v).ok());

    let env_val = if let Some(ename) = spec.env_var {
        match env::var(ename) {
            Ok(raw_env) => {
                let parsed = validate_scalar(spec, &Value::String(raw_env))
                    .map_err(|reason| ConfigIssue::InvalidEnvironment(ename.to_string(), reason))?;
                Some(parsed)
            }
            Err(_) => None,
        }
    } else {
        None
    };

    let (effective, source) = if let Some(ev) = env_val {
        (ev, "environment")
    } else if let Some(ref sv) = stored_val {
        (sv.clone(), "file")
    } else {
        (spec_default_value(spec), "default")
    };
    let is_set = source != "default";

    Ok(json!({
        "key": spec.key,
        "value": effective,
        "stored_value": stored_val.unwrap_or(Value::Null),
        "source": source,
        "is_set": is_set,
        "type": spec.value_type,
        "default": spec_default_value(spec),
        "environment": spec.env_var,
        "choices": spec.choices,
        "writable": spec.writable,
        "allow_empty": spec.allow_empty,
        "vault_relative": spec.vault_relative,
    }))
}

pub fn resolve_field_payload(doc: &Map<String, Value>, spec: &FieldSpec) -> Value {
    resolve_field_payload_checked(doc, spec).unwrap_or_else(|_| {
        let stored_opt = if spec.nested_vault_config {
            doc.get("vault_config")
                .and_then(|v| v.as_object())
                .and_then(|vc| vc.get(spec.key))
                .filter(|v| !v.is_null())
        } else {
            doc.get(spec.key).filter(|v| !v.is_null())
        };
        let stored_val = stored_opt.and_then(|v| validate_scalar(spec, v).ok());
        let (effective, source) = if let Some(ref sv) = stored_val {
            (sv.clone(), "file")
        } else {
            (spec_default_value(spec), "default")
        };
        json!({
            "key": spec.key,
            "value": effective,
            "stored_value": stored_val.unwrap_or(Value::Null),
            "source": source,
            "is_set": source != "default",
            "type": spec.value_type,
            "default": spec_default_value(spec),
            "environment": spec.env_var,
            "choices": spec.choices,
            "writable": spec.writable,
            "allow_empty": spec.allow_empty,
            "vault_relative": spec.vault_relative,
        })
    })
}

pub fn resolve_vault_paths(vault: &Path, doc: &Map<String, Value>) -> Map<String, Value> {
    let get_str = |key: &str| -> String {
        let Some(spec) = FIELD_SPECS.iter().find(|s| s.key == key) else {
            return String::new();
        };
        resolve_field_payload(doc, spec)["value"]
            .as_str()
            .unwrap_or(spec.default_str)
            .to_string()
    };

    let vault_abs = fs::canonicalize(vault).unwrap_or_else(|_| vault.to_path_buf());
    // Strip Windows UNC `\\?\` prefix produced by `fs::canonicalize`
    let clean_vault = strip_verbatim_prefix(&vault_abs);

    let sys_rel = get_str("system_dir");
    let system = clean_vault.join(&sys_rel);
    let paperforge = if Path::new(&sys_rel)
        .file_name()
        .and_then(|n| n.to_str())
        == Some(".paperforge")
    {
        system.clone()
    } else {
        system.join("PaperForge")
    };

    let resources = clean_vault.join(get_str("resources_dir"));
    let literature = resources.join(get_str("literature_dir"));
    let control = resources.join(get_str("control_dir"));
    let bases = clean_vault.join(get_str("base_dir"));
    let skill_dir = clean_vault.join(get_str("skill_dir"));

    let zot_raw = get_str("zotero_data_dir");
    let zotero_dir = if zot_raw.trim().is_empty() {
        system.join("Zotero")
    } else {
        let zp = expand_tilde(zot_raw.trim());
        if zp.is_absolute() {
            zp
        } else {
            clean_vault.join(zp)
        }
    };

    let pf_deep_script = skill_dir
        .join("paperforge")
        .join("scripts")
        .join("pf_deep.py");

    let mut m = Map::new();
    let mut ins = |k: &str, p: PathBuf| {
        m.insert(k.to_string(), Value::String(p.to_string_lossy().into_owned()));
    };
    ins("vault", clean_vault);
    ins("system", system);
    ins("paperforge", paperforge.clone());
    ins("exports", paperforge.join("exports"));
    ins("ocr", paperforge.join("ocr"));
    ins("zotero_dir", zotero_dir);
    ins("resources", resources);
    ins("literature", literature);
    ins("control", control.clone());
    ins("library_records", control.join("library-records"));
    ins("bases", bases);
    ins("worker_script", paperforge.join("worker"));
    ins("skill_dir", skill_dir);
    ins("pf_deep_script", pf_deep_script);
    ins("config", paperforge.join("config").join("domain-collections.json"));
    ins("index", paperforge.join("indexes").join("formal-library.json"));
    m
}

pub fn strip_verbatim_prefix(p: &Path) -> PathBuf {
    let s = p.to_string_lossy();
    if let Some(unc) = s.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{unc}"))
    } else if let Some(stripped) = s.strip_prefix(r"\\?\") {
        PathBuf::from(stripped)
    } else {
        p.to_path_buf()
    }
}

fn unix_timestamp_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn validate_secret_free_tree(obj: &Map<String, Value>) -> Result<(), ConfigIssue> {
    for k in obj.keys() {
        if k != "vault_config" && is_secret_like(k) {
            return Err(ConfigIssue::SecretField(k.clone()));
        }
    }
    if let Some(vc) = obj.get("vault_config").and_then(|v| v.as_object()) {
        for k in vc.keys() {
            if is_secret_like(k) {
                return Err(ConfigIssue::SecretField(format!("vault_config.{k}")));
            }
        }
    }
    Ok(())
}

fn value_as_display(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

fn migrate_transform(
    data: &Map<String, Value>,
) -> Result<(bool, Map<String, Value>, Vec<String>, Vec<String>), ConfigIssue> {
    let mut candidate = data.clone();
    let mut migrated: Vec<String> = Vec::new();
    let mut conflicts: Vec<String> = Vec::new();
    let mut stripped_secrets: Vec<String> = Vec::new();

    if let Some(nested) = candidate.get("vault_config") {
        if !nested.is_object() {
            return Err(ConfigIssue::Invalid(
                "vault_config".into(),
                "must be an object".into(),
            ));
        }
    }

    // Gracefully strip legacy plaintext secret keys (quarantined in timestamped backup).
    // Never apply `is_secret_like` to `vault_config` or `ocr_main_pdfs` citekeys.
    let mut top_secret_keys: Vec<String> = candidate
        .keys()
        .filter(|k| k.as_str() != "vault_config" && k.as_str() != "ocr_main_pdfs" && is_secret_like(k))
        .cloned()
        .collect();
    top_secret_keys.sort();
    for k in top_secret_keys {
        candidate.remove(&k);
        migrated.push(format!("strip_secret.{k}"));
        stripped_secrets.push(k.clone());
        conflicts.push(format!(
            "stripped_secret.{k}: legacy plaintext secret '{k}' removed from paperforge.json and quarantined in timestamped backup; reconfigure via 'paperforge auth set'"
        ));
    }
    if let Some(vc) = candidate.get_mut("vault_config").and_then(Value::as_object_mut) {
        let mut nested_secret_keys: Vec<String> = vc
            .keys()
            .filter(|k| is_secret_like(k))
            .cloned()
            .collect();
        nested_secret_keys.sort();
        for k in nested_secret_keys {
            vc.remove(&k);
            let dotted = format!("vault_config.{k}");
            migrated.push(format!("strip_secret.{dotted}"));
            stripped_secrets.push(dotted.clone());
            conflicts.push(format!(
                "stripped_secret.{dotted}: legacy plaintext secret '{dotted}' removed from paperforge.json and quarantined in timestamped backup; reconfigure via 'paperforge auth set'"
            ));
        }
    }

    if !candidate.contains_key("vault_config") {
        candidate.insert("vault_config".into(), json!({}));
    }

    // Move legacy top-level vault path keys into `vault_config` (canonical wins on conflict).
    for &key in LEGACY_TOP_PATH_KEYS {
        let Some(legacy_val) = candidate.remove(key) else {
            continue;
        };
        if legacy_val.is_null() {
            continue;
        }
        let vc = candidate
            .get_mut("vault_config")
            .and_then(|v| v.as_object_mut())
            .expect("vault_config ensured to be object");
        match vc.get(key).filter(|v| !v.is_null()) {
            Some(canonical_val) => {
                let c_str = value_as_display(canonical_val);
                let l_str = value_as_display(&legacy_val);
                if c_str != l_str {
                    conflicts.push(format!(
                        "conflict.{key}: canonical '{c_str}' vs legacy '{l_str}' — canonical wins"
                    ));
                }
            }
            None => {
                vc.insert(key.to_string(), legacy_val);
                migrated.push(key.to_string());
            }
        }
    }

    // Legacy `obsidian_vault` path key -> move into `vault_config.obsidian_vault`.
    if let Some(legacy_ov) = candidate.remove("obsidian_vault") {
        if !legacy_ov.is_null() {
            let vc = candidate
                .get_mut("vault_config")
                .and_then(|v| v.as_object_mut())
                .expect("vault_config ensured to be object");
            match vc.get("obsidian_vault").filter(|v| !v.is_null()) {
                Some(canonical_ov) => {
                    let c_str = value_as_display(canonical_ov);
                    let l_str = value_as_display(&legacy_ov);
                    if c_str != l_str {
                        conflicts.push(format!(
                            "conflict.obsidian_vault: canonical '{c_str}' vs legacy '{l_str}' — canonical wins"
                        ));
                    }
                }
                None => {
                    vc.insert("obsidian_vault".to_string(), legacy_ov);
                    migrated.push("obsidian_vault".to_string());
                }
            }
        }
    }

    // Legacy `zotero_dir` -> canonical top-level `zotero_data_dir`.
    if let Some(legacy_zd) = candidate.remove("zotero_dir") {
        if !legacy_zd.is_null() {
            let has_canonical = candidate
                .get("zotero_data_dir")
                .and_then(|v| v.as_str())
                .is_some_and(|s| !s.trim().is_empty());
            if has_canonical {
                let c_str = candidate
                    .get("zotero_data_dir")
                    .map(value_as_display)
                    .unwrap_or_default();
                let l_str = value_as_display(&legacy_zd);
                if c_str != l_str {
                    conflicts.push(format!(
                        "conflict.zotero_dir: canonical '{c_str}' vs legacy '{l_str}' — canonical wins"
                    ));
                }
            } else {
                candidate.insert("zotero_data_dir".to_string(), legacy_zd);
                migrated.push("zotero_dir".to_string());
            }
        }
    }

    // Legacy `agent_key` -> canonical `agent_platform` (matches Python `_migrate_transform`).
    if let Some(agent_key) = candidate.remove("agent_key") {
        if !agent_key.is_null() {
            let ak_norm = agent_key
                .as_str()
                .map(|s| s.trim().to_ascii_lowercase())
                .unwrap_or_else(|| value_as_display(&agent_key));
            if let Some(existing_ap) = candidate.get("agent_platform").cloned() {
                let norm_ap = existing_ap
                    .as_str()
                    .map(|s| Value::String(s.trim().to_ascii_lowercase()))
                    .unwrap_or_else(|| existing_ap.clone());
                if norm_ap != existing_ap {
                    candidate.insert("agent_platform".into(), norm_ap.clone());
                    migrated.push("agent_platform.normalize".into());
                }
                let ap_norm_str = norm_ap
                    .as_str()
                    .map(|s| s.trim().to_ascii_lowercase())
                    .unwrap_or_else(|| value_as_display(&norm_ap));
                if ak_norm != ap_norm_str {
                    candidate.insert("agent_platform".into(), Value::String(ak_norm));
                    migrated.push("agent_platform.from_agent_key".into());
                }
            } else {
                candidate.insert("agent_platform".into(), Value::String(ak_norm));
                migrated.push("agent_key".into());
            }
        }
    }

    // Drop derived legacy fields (`paperforge_path`, `zotero_link`).
    for &derived in &["paperforge_path", "zotero_link"] {
        if candidate.remove(derived).is_some() {
            migrated.push(derived.to_string());
        }
    }

    // Canonicalize schema_version to integer 2.
    let sv_is_canonical = candidate
        .get("schema_version")
        .and_then(|v| v.as_i64())
        == Some(SCHEMA_VERSION);
    if !sv_is_canonical {
        candidate.insert("schema_version".into(), json!(SCHEMA_VERSION));
        migrated.push("schema_version".into());
    }

    let changed = !migrated.is_empty() || candidate != *data;
    Ok((changed, candidate, conflicts, stripped_secrets))
}

fn validate_candidate_doc(obj: &Map<String, Value>) -> Result<Vec<String>, ConfigIssue> {
    validate_secret_free_tree(obj)?;
    if let Some(vc_val) = obj.get("vault_config") {
        if !vc_val.is_object() {
            return Err(ConfigIssue::Invalid(
                "vault_config".into(),
                "must be an object".into(),
            ));
        }
    }
    let mut unknown = Vec::new();
    for (k, v) in obj {
        if k == "schema_version" || k == "vault_config" {
            continue;
        }
        if k == "ocr_main_pdfs" {
            if !v.as_object().is_some_and(|locks| {
                locks.iter().all(|(key, path)| {
                    !key.trim().is_empty() && path.as_str().is_some_and(|p| !p.trim().is_empty())
                })
            }) {
                return Err(ConfigIssue::Invalid(
                    k.clone(),
                    "expected a map of paper keys to PDF locators".into(),
                ));
            }
            continue;
        }
        if let Some(spec) = FIELD_SPECS
            .iter()
            .find(|s| !s.nested_vault_config && s.key == k)
        {
            if !v.is_null() {
                validate_scalar(spec, v).map_err(|r| ConfigIssue::Invalid(k.clone(), r))?;
            }
        } else {
            unknown.push(k.clone());
        }
    }
    if let Some(vc) = obj.get("vault_config").and_then(|v| v.as_object()) {
        for (k, v) in vc {
            if let Some(spec) = FIELD_SPECS
                .iter()
                .find(|s| s.nested_vault_config && s.key == k)
            {
                if !v.is_null() {
                    validate_scalar(spec, v)
                        .map_err(|r| ConfigIssue::Invalid(format!("vault_config.{k}"), r))?;
                }
            } else {
                unknown.push(format!("vault_config.{k}"));
            }
        }
    }
    unknown.sort();
    Ok(unknown)
}

fn read_raw_config_obj(vault: &Path) -> Result<(Map<String, Value>, Vec<u8>), ConfigIssue> {
    let cfg_path = vault.join(CONFIG_FILE);
    if !cfg_path.exists() {
        return Err(ConfigIssue::NotFound(cfg_path.to_string_lossy().into_owned()));
    }
    let raw = fs::read(&cfg_path)
        .map_err(|_| ConfigIssue::Corrupt(cfg_path.to_string_lossy().into_owned()))?;
    let parsed: Value = serde_json::from_slice(&raw)
        .map_err(|_| ConfigIssue::Corrupt(cfg_path.to_string_lossy().into_owned()))?;
    let obj = parsed
        .as_object()
        .ok_or_else(|| ConfigIssue::Corrupt(cfg_path.to_string_lossy().into_owned()))?;
    Ok((obj.clone(), raw))
}

fn check_not_future_schema(obj: &Map<String, Value>) -> Result<(), ConfigIssue> {
    let sv = match obj.get("schema_version") {
        Some(Value::Number(n)) => n.as_i64(),
        Some(Value::String(s)) => s.trim().parse::<i64>().ok(),
        _ => None,
    };
    if let Some(v) = sv {
        if v > SCHEMA_VERSION {
            return Err(ConfigIssue::FutureSchema(v));
        }
    }
    Ok(())
}

/// Migrate a legacy `paperforge.json` to canonical schema v2 natively.
///
/// Matches `paperforge/config.py:migrate_config`:
/// - `dry_run = true` reads without a lock and performs zero disk writes.
/// - `dry_run = false` acquires `paperforge.json.lock`, writes a timestamped
///   backup (`paperforge.json.bak.<ts>`), atomically replaces `paperforge.json`,
///   and verifies the written document via `load_canonical_config`.
pub fn migrate_config_native(vault: &Path, dry_run: bool) -> Result<Value, ConfigIssue> {
    if dry_run {
        let (obj, _raw) = read_raw_config_obj(vault)?;
        check_not_future_schema(&obj)?;
        let (changed, candidate, conflicts, stripped_secrets) = migrate_transform(&obj)?;
        let unknown_keys = validate_candidate_doc(&candidate)?;
        let mut bytes = serde_json::to_vec_pretty(&Value::Object(candidate))
            .map_err(|e| ConfigIssue::Invalid("paperforge.json".into(), e.to_string()))?;
        bytes.push(b'\n');
        let revision = format!("sha256:{}", sha256_hex(&bytes));
        return Ok(json!({
            "schema_version": SCHEMA_VERSION,
            "revision": revision,
            "unknown_keys": unknown_keys,
            "changed": changed,
            "dry_run": true,
            "warnings": conflicts,
            "stripped_secrets": stripped_secrets,
        }));
    }

    let _lock = acquire_advisory_lock(&vault.join("paperforge.json.lock"), 5000).map_err(|e| {
        ConfigIssue::Invalid("paperforge.json.lock".into(), e.to_string())
    })?;
    let cfg_file = vault.join(CONFIG_FILE);
    let (obj, prior_bytes) = read_raw_config_obj(vault)?;
    check_not_future_schema(&obj)?;
    let (changed, candidate, conflicts, stripped_secrets) = migrate_transform(&obj)?;
    let _unknown_keys = validate_candidate_doc(&candidate)?;

    let mut backup_path_out: Option<String> = None;
    if changed {
        let ts = unix_timestamp_secs();
        let mut backup_path = vault.join(format!("{CONFIG_FILE}.bak.{ts}"));
        let mut suffix = 1u32;
        while backup_path.exists() {
            backup_path = vault.join(format!("{CONFIG_FILE}.bak.{ts}.{suffix}"));
            suffix += 1;
        }
        atomic_write_bytes(&backup_path, &prior_bytes).map_err(|e| {
            ConfigIssue::Invalid(
                backup_path.to_string_lossy().into_owned(),
                format!("backup write failed: {e}"),
            )
        })?;
        #[cfg(unix)]
        if !stripped_secrets.is_empty() {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&backup_path, fs::Permissions::from_mode(0o600));
        }
        backup_path_out = Some(backup_path.to_string_lossy().into_owned());

        let mut bytes = serde_json::to_vec_pretty(&Value::Object(candidate))
            .map_err(|e| ConfigIssue::Invalid("paperforge.json".into(), e.to_string()))?;
        bytes.push(b'\n');
        if let Err(e) = atomic_write_bytes(&cfg_file, &bytes) {
            return Err(ConfigIssue::Invalid(
                cfg_file.to_string_lossy().into_owned(),
                format!("write failed: {e}"),
            ));
        }
        invalidate_config_cache(vault);
    }

    let reloaded = match load_canonical_config(vault) {
        Ok(r) => r,
        Err(issue) => {
            if changed {
                let _ = atomic_write_bytes(&cfg_file, &prior_bytes);
                invalidate_config_cache(vault);
            }
            return Err(issue);
        }
    };

    let mut data = json!({
        "schema_version": SCHEMA_VERSION,
        "revision": reloaded.revision,
        "unknown_keys": reloaded.unknown_keys,
        "changed": changed,
        "dry_run": false,
        "warnings": conflicts,
        "stripped_secrets": stripped_secrets,
    });
    if let Some(bp) = backup_path_out {
        if let Some(m) = data.as_object_mut() {
            m.insert("backup_path".into(), Value::String(bp));
        }
    }
    Ok(data)
}

/// Handle `config <verb> ...` natively when `--json` is passed.
/// Returns `Some((exit_code, stdout, stderr))` if handled natively, or `None` to delegate.
pub fn try_handle_config_cli(vault: &Path, argv: &[String]) -> Option<(i32, String, String)> {
    let is_json = argv.iter().any(|a| a == "--json");
    if argv.first().map(|s| s.as_str()) == Some("paths") && is_json {
        return match load_canonical_config(vault) {
            Ok(cfg) => {
                let paths = resolve_vault_paths(vault, &cfg.doc);
                let out = pf_ok("paths", Value::Object(paths));
                Some((0, format!("{out}\n"), String::new()))
            }
            Err(issue) => {
                let out = issue.to_pf_error("paths");
                Some((1, format!("{out}\n"), String::new()))
            }
        };
    }

    if argv.first().map(|s| s.as_str()) != Some("config") || !is_json {
        return None;
    }

    let mut positional: Vec<&str> = Vec::new();
    let mut after_double_dash = false;
    for arg in &argv[1..] {
        let s = arg.as_str();
        if !after_double_dash && s == "--" {
            after_double_dash = true;
            continue;
        }
        if !after_double_dash && matches!(s, "--json" | "--dry-run") {
            continue;
        }
        if !after_double_dash && s.starts_with('-') {
            // For `config set <key> <value>`, accept negative numbers / dash-prefixed values
            // as `<value>` rather than dropping them as unknown CLI flags.
            let expecting_set_value =
                positional.first().copied() == Some("set") && positional.len() == 2;
            if expecting_set_value {
                positional.push(s);
            }
            continue;
        }
        positional.push(s);
    }
    let verb = *positional.first()?;

    match verb {
        "list" => match load_canonical_config(vault) {
            Ok(cfg) => {
                let mut fields: Vec<Value> = Vec::with_capacity(FIELD_SPECS.len());
                for s in FIELD_SPECS {
                    match resolve_field_payload_checked(&cfg.doc, s) {
                        Ok(fp) => fields.push(fp),
                        Err(issue) => {
                            return Some((1, format!("{}\n", issue.to_pf_error("config.list")), String::new()));
                        }
                    }
                }
                let warnings = unknown_key_warnings(&cfg.unknown_keys);
                let out = pf_ok_with_warnings(
                    "config.list",
                    json!({
                        "schema_version": SCHEMA_VERSION,
                        "revision": cfg.revision,
                        "unknown_keys": cfg.unknown_keys,
                        "fields": fields,
                    }),
                    &warnings,
                );
                Some((0, format!("{out}\n"), String::new()))
            }
            Err(issue) => Some((1, format!("{}\n", issue.to_pf_error("config.list")), String::new())),
        },
        "get" => {
            let Some(&key) = positional.get(1) else {
                let out = pf_err("config.get", "VALIDATION_ERROR", "config.usage", json!({"verb": "get"}), &[]);
                return Some((2, format!("{out}\n"), String::new()));
            };
            match load_canonical_config(vault) {
                Ok(cfg) => {
                    let Some(spec) = FIELD_SPECS.iter().find(|s| s.key == key) else {
                        let out = pf_err(
                            "config.get",
                            "VALIDATION_ERROR",
                            "config.unknown_key",
                            json!({"config_code": "config.unknown_key", "key": key}),
                            &[],
                        );
                        return Some((2, format!("{out}\n"), String::new()));
                    };
                    let field = match resolve_field_payload_checked(&cfg.doc, spec) {
                        Ok(fp) => fp,
                        Err(issue) => {
                            return Some((1, format!("{}\n", issue.to_pf_error("config.get")), String::new()));
                        }
                    };
                    let warnings = unknown_key_warnings(&cfg.unknown_keys);
                    let out = pf_ok_with_warnings(
                        "config.get",
                        json!({
                            "schema_version": SCHEMA_VERSION,
                            "revision": cfg.revision,
                            "unknown_keys": cfg.unknown_keys,
                            "field": field,
                        }),
                        &warnings,
                    );
                    Some((0, format!("{out}\n"), String::new()))
                }
                Err(issue) => Some((1, format!("{}\n", issue.to_pf_error("config.get")), String::new())),
            }
        }
        "paths" => match load_canonical_config(vault) {
            Ok(cfg) => {
                let paths = resolve_vault_paths(vault, &cfg.doc);
                let out = pf_ok(
                    "config.paths",
                    json!({
                        "schema_version": SCHEMA_VERSION,
                        "revision": cfg.revision,
                        "paths": paths,
                    }),
                );
                Some((0, format!("{out}\n"), String::new()))
            }
            Err(issue) => Some((1, format!("{}\n", issue.to_pf_error("config.paths")), String::new())),
        },
        "validate" => {
            let out = match load_canonical_config(vault) {
                Ok(cfg) => pf_ok(
                    "config.validate",
                    json!({
                        "state": "valid",
                        "revision": cfg.revision,
                        "errors": [],
                        "warnings": [],
                        "migration": Value::Null,
                    }),
                ),
                Err(ConfigIssue::NotFound(_)) => pf_ok(
                    "config.validate",
                    json!({
                        "state": "missing",
                        "revision": Value::Null,
                        "errors": [{"code": "config.not_found"}],
                        "warnings": [],
                        "migration": Value::Null,
                    }),
                ),
                Err(ConfigIssue::MigrationRequired(keys)) => pf_ok(
                    "config.validate",
                    json!({
                        "state": "migration_required",
                        "revision": Value::Null,
                        "errors": [{"code": "config.migration_required", "legacy_keys": keys}],
                        "warnings": [],
                        "migration": {"required": true, "legacy_keys": keys},
                    }),
                ),
                Err(ConfigIssue::FutureSchema(sv)) => pf_ok(
                    "config.validate",
                    json!({
                        "state": "future_schema",
                        "revision": Value::Null,
                        "errors": [{"code": "config.future_schema", "schema_version": sv}],
                        "warnings": [],
                        "migration": Value::Null,
                    }),
                ),
                Err(other) => pf_ok(
                    "config.validate",
                    json!({
                        "state": "invalid",
                        "revision": Value::Null,
                        "errors": [{"code": other.code()}],
                        "warnings": [],
                        "migration": Value::Null,
                    }),
                ),
            };
            Some((0, format!("{out}\n"), String::new()))
        }
        "set" => {
            let (Some(&key), Some(&raw_val)) = (positional.get(1), positional.get(2)) else {
                let out = pf_err("config.set", "VALIDATION_ERROR", "config.usage", json!({"verb": "set"}), &[]);
                return Some((2, format!("{out}\n"), String::new()));
            };
            if is_secret_like(key) {
                let out = ConfigIssue::SecretField(key.into()).to_pf_error("config.set");
                return Some((2, format!("{out}\n"), String::new()));
            }
            let Some(spec) = FIELD_SPECS.iter().find(|s| s.key == key) else {
                let out = pf_err(
                    "config.set",
                    "VALIDATION_ERROR",
                    "config.unknown_key",
                    json!({"config_code": "config.unknown_key", "key": key}),
                    &[],
                );
                return Some((2, format!("{out}\n"), String::new()));
            };
            let parsed = match validate_scalar(spec, &Value::String(raw_val.to_string())) {
                Ok(v) => v,
                Err(reason) => {
                    let out = ConfigIssue::Invalid(key.into(), reason).to_pf_error("config.set");
                    return Some((1, format!("{out}\n"), String::new()));
                }
            };
            let _lock = match acquire_advisory_lock(&vault.join("paperforge.json.lock"), 5000) {
                Ok(l) => l,
                Err(e) => {
                    let out = pf_err("config.set", "INTERNAL_ERROR", "config.locked", json!({"detail": e.to_string()}), &[]);
                    return Some((1, format!("{out}\n"), String::new()));
                }
            };
            let cfg_file = vault.join(CONFIG_FILE);
            let prior_bytes = fs::read(&cfg_file).ok();
            match load_canonical_config(vault) {
                Ok(mut cfg) => {
                    let changed = if spec.nested_vault_config {
                        let Some(vc) = cfg
                            .doc
                            .entry("vault_config")
                            .or_insert_with(|| json!({}))
                            .as_object_mut()
                        else {
                            let out = ConfigIssue::Invalid(
                                "vault_config".into(),
                                "must be an object".into(),
                            )
                            .to_pf_error("config.set");
                            return Some((1, format!("{out}\n"), String::new()));
                        };
                        let same = vc.get(key) == Some(&parsed);
                        if !same {
                            vc.insert(key.to_string(), parsed);
                        }
                        !same
                    } else {
                        let same = cfg.doc.get(key) == Some(&parsed);
                        if !same {
                            cfg.doc.insert(key.to_string(), parsed);
                        }
                        !same
                    };
                    if changed {
                        let mut bytes = match serde_json::to_vec_pretty(&Value::Object(cfg.doc)) {
                            Ok(b) => b,
                            Err(e) => {
                                let out = pf_err("config.set", "INTERNAL_ERROR", &e.to_string(), json!({}), &[]);
                                return Some((1, format!("{out}\n"), String::new()));
                            }
                        };
                        bytes.push(b'\n');
                        if let Err(e) = atomic_write_bytes(&cfg_file, &bytes) {
                            let out = pf_err("config.set", "IO_ERROR", &e.to_string(), json!({}), &[]);
                            return Some((1, format!("{out}\n"), String::new()));
                        }
                        invalidate_config_cache(vault);
                    }
                    let reloaded = match load_canonical_config(vault) {
                        Ok(r) => r,
                        Err(issue) => {
                            if changed {
                                if let Some(prev) = prior_bytes {
                                    let _ = atomic_write_bytes(&cfg_file, &prev);
                                    invalidate_config_cache(vault);
                                }
                            }
                            return Some((1, format!("{}\n", issue.to_pf_error("config.set")), String::new()));
                        }
                    };
                    let field = match resolve_field_payload_checked(&reloaded.doc, spec) {
                        Ok(fp) => fp,
                        Err(issue) => {
                            return Some((1, format!("{}\n", issue.to_pf_error("config.set")), String::new()));
                        }
                    };
                    let warnings = unknown_key_warnings(&reloaded.unknown_keys);
                    let out = pf_ok_with_warnings(
                        "config.set",
                        json!({
                            "schema_version": SCHEMA_VERSION,
                            "revision": reloaded.revision,
                            "unknown_keys": reloaded.unknown_keys,
                            "changed": changed,
                            "field": field,
                        }),
                        &warnings,
                    );
                    Some((0, format!("{out}\n"), String::new()))
                }
                Err(issue) => Some((1, format!("{}\n", issue.to_pf_error("config.set")), String::new())),
            }
        }
        "unset" => {
            let Some(&key) = positional.get(1) else {
                let out = pf_err("config.unset", "VALIDATION_ERROR", "config.usage", json!({"verb": "unset"}), &[]);
                return Some((2, format!("{out}\n"), String::new()));
            };
            if is_secret_like(key) {
                let out = ConfigIssue::SecretField(key.into()).to_pf_error("config.unset");
                return Some((2, format!("{out}\n"), String::new()));
            }
            let Some(spec) = FIELD_SPECS.iter().find(|s| s.key == key) else {
                let out = pf_err(
                    "config.unset",
                    "VALIDATION_ERROR",
                    "config.unknown_key",
                    json!({"config_code": "config.unknown_key", "key": key}),
                    &[],
                );
                return Some((2, format!("{out}\n"), String::new()));
            };
            let _lock = match acquire_advisory_lock(&vault.join("paperforge.json.lock"), 5000) {
                Ok(l) => l,
                Err(e) => {
                    let out = pf_err("config.unset", "INTERNAL_ERROR", "config.locked", json!({"detail": e.to_string()}), &[]);
                    return Some((1, format!("{out}\n"), String::new()));
                }
            };
            let cfg_file = vault.join(CONFIG_FILE);
            let prior_bytes = fs::read(&cfg_file).ok();
            match load_canonical_config(vault) {
                Ok(mut cfg) => {
                    let changed = if spec.nested_vault_config {
                        cfg.doc
                            .get_mut("vault_config")
                            .and_then(|v| v.as_object_mut())
                            .and_then(|vc| vc.remove(key))
                            .is_some()
                    } else {
                        cfg.doc.remove(key).is_some()
                    };
                    if changed {
                        let mut bytes = match serde_json::to_vec_pretty(&Value::Object(cfg.doc)) {
                            Ok(b) => b,
                            Err(e) => {
                                let out = pf_err("config.unset", "INTERNAL_ERROR", &e.to_string(), json!({}), &[]);
                                return Some((1, format!("{out}\n"), String::new()));
                            }
                        };
                        bytes.push(b'\n');
                        if let Err(e) = atomic_write_bytes(&cfg_file, &bytes) {
                            let out = pf_err("config.unset", "IO_ERROR", &e.to_string(), json!({}), &[]);
                            return Some((1, format!("{out}\n"), String::new()));
                        }
                        invalidate_config_cache(vault);
                    }
                    let reloaded = match load_canonical_config(vault) {
                        Ok(r) => r,
                        Err(issue) => {
                            if changed {
                                if let Some(prev) = prior_bytes {
                                    let _ = atomic_write_bytes(&cfg_file, &prev);
                                    invalidate_config_cache(vault);
                                }
                            }
                            return Some((1, format!("{}\n", issue.to_pf_error("config.unset")), String::new()));
                        }
                    };
                    let field = match resolve_field_payload_checked(&reloaded.doc, spec) {
                        Ok(fp) => fp,
                        Err(issue) => {
                            return Some((1, format!("{}\n", issue.to_pf_error("config.unset")), String::new()));
                        }
                    };
                    let warnings = unknown_key_warnings(&reloaded.unknown_keys);
                    let out = pf_ok_with_warnings(
                        "config.unset",
                        json!({
                            "schema_version": SCHEMA_VERSION,
                            "revision": reloaded.revision,
                            "unknown_keys": reloaded.unknown_keys,
                            "changed": changed,
                            "field": field,
                        }),
                        &warnings,
                    );
                    Some((0, format!("{out}\n"), String::new()))
                }
                Err(issue) => Some((1, format!("{}\n", issue.to_pf_error("config.unset")), String::new())),
            }
        }
        "init" => {
            if !vault.exists() {
                let out = ConfigIssue::NotFound(vault.to_string_lossy().into_owned()).to_pf_error("config.init");
                return Some((1, format!("{out}\n"), String::new()));
            }
            let _lock = match acquire_advisory_lock(&vault.join("paperforge.json.lock"), 5000) {
                Ok(l) => l,
                Err(e) => {
                    let out = pf_err("config.init", "INTERNAL_ERROR", "config.locked", json!({"detail": e.to_string()}), &[]);
                    return Some((1, format!("{out}\n"), String::new()));
                }
            };
            let cfg_file = vault.join(CONFIG_FILE);
            if cfg_file.exists() {
                match load_canonical_config(vault) {
                    Ok(cfg) => {
                        let warnings = unknown_key_warnings(&cfg.unknown_keys);
                        let out = pf_ok_with_warnings(
                            "config.init",
                            json!({
                                "schema_version": SCHEMA_VERSION,
                                "revision": cfg.revision,
                                "unknown_keys": cfg.unknown_keys,
                                "created": false,
                            }),
                            &warnings,
                        );
                        return Some((0, format!("{out}\n"), String::new()));
                    }
                    Err(issue) => return Some((1, format!("{}\n", issue.to_pf_error("config.init")), String::new())),
                }
            }
            let mut vc = Map::new();
            for spec in FIELD_SPECS {
                if spec.nested_vault_config {
                    vc.insert(spec.key.into(), spec_default_value(spec));
                }
            }
            let mut doc = Map::new();
            doc.insert("schema_version".into(), json!(SCHEMA_VERSION));
            doc.insert("vault_config".into(), Value::Object(vc));
            for spec in FIELD_SPECS {
                if !spec.nested_vault_config {
                    doc.insert(spec.key.into(), spec_default_value(spec));
                }
            }
            let mut bytes = match serde_json::to_vec_pretty(&Value::Object(doc)) {
                Ok(b) => b,
                Err(e) => {
                    let out = pf_err("config.init", "INTERNAL_ERROR", &e.to_string(), json!({}), &[]);
                    return Some((1, format!("{out}\n"), String::new()));
                }
            };
            bytes.push(b'\n');
            if let Err(e) = atomic_write_bytes(&cfg_file, &bytes) {
                let out = pf_err("config.init", "IO_ERROR", &e.to_string(), json!({}), &[]);
                return Some((1, format!("{out}\n"), String::new()));
            }
            invalidate_config_cache(vault);
            let reloaded = match load_canonical_config(vault) {
                Ok(r) => r,
                Err(issue) => {
                    return Some((1, format!("{}\n", issue.to_pf_error("config.init")), String::new()));
                }
            };
            let warnings = unknown_key_warnings(&reloaded.unknown_keys);
            let out = pf_ok_with_warnings(
                "config.init",
                json!({
                    "schema_version": SCHEMA_VERSION,
                    "revision": reloaded.revision,
                    "unknown_keys": reloaded.unknown_keys,
                    "created": true,
                }),
                &warnings,
            );
            Some((0, format!("{out}\n"), String::new()))
        }
        "migrate" => {
            let dry_run = argv[1..].iter().any(|a| a == "--dry-run");
            match migrate_config_native(vault, dry_run) {
                Ok(data) => {
                    let warnings: Vec<String> = data
                        .get("warnings")
                        .and_then(|v| v.as_array())
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|v| v.as_str().map(String::from))
                                .collect()
                        })
                        .unwrap_or_default();
                    let out = pf_ok_with_warnings("config.migrate", data, &warnings);
                    Some((0, format!("{out}\n"), String::new()))
                }
                Err(issue) => {
                    let out = issue.to_pf_error("config.migrate");
                    Some((1, format!("{out}\n"), String::new()))
                }
            }
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vector_api_base_accepts_local_uri_and_paddleocr_rejects_it() {
        let vec_spec = FIELD_SPECS.iter().find(|s| s.key == "vector_db_api_base").unwrap();
        let ocr_spec = FIELD_SPECS.iter().find(|s| s.key == "paddleocr_job_url").unwrap();
        assert!(validate_scalar(vec_spec, &json!("local://onnx/gte-multilingual-base")).is_ok());
        assert!(validate_scalar(vec_spec, &json!("https://api.openai.com/v1")).is_ok());
        assert!(validate_scalar(vec_spec, &json!("local://")).is_err());
        assert!(validate_scalar(ocr_spec, &json!("local://onnx/gte-multilingual-base")).is_err());
    }

    #[test]
    fn ocr_main_pdfs_allows_citekeys_with_token_or_secret_and_schema_v2_string() {
        let dir = env::temp_dir().join(format!("pf-cfg-v2-parity-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join(CONFIG_FILE),
            json!({
                "schema_version": "2",
                "ocr_main_pdfs": {
                    "vaswani2017_tokenizer": "storage:ABCD1234/vaswani.pdf",
                    "kim2024_insulin_secretion": "storage:EFGH5678/kim.pdf"
                },
                "vault_config": {
                    "system_dir": ".paperforge"
                }
            })
            .to_string(),
        )
        .unwrap();

        let loaded = load_canonical_config(&dir).expect("schema_version \"2\" and token/secret citekeys must load");
        assert!(loaded.doc.contains_key("ocr_main_pdfs"));

        // Non-trimmed enum must be rejected (matches Python config.py)
        let mode_spec = FIELD_SPECS.iter().find(|s| s.key == "agent_platform").unwrap();
        assert!(validate_scalar(mode_spec, &json!("claude")).is_ok());
        assert!(validate_scalar(mode_spec, &json!(" claude ")).is_err());

        // Top-level secret keys are still rejected fail-closed
        fs::write(
            dir.join(CONFIG_FILE),
            json!({
                "schema_version": 2,
                "my_api_token": "leaked"
            })
            .to_string(),
        )
        .unwrap();
        assert!(matches!(
            load_canonical_config(&dir),
            Err(ConfigIssue::SecretField(_))
        ));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn config_migrate_dry_run_and_apply_on_legacy_1511_fixture() {
        let dir = env::temp_dir().join(format!("pf-cfg-migrate-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let legacy_doc = json!({
            "system_dir": ".paperforge",
            "resources_dir": "Resources",
            "literature_dir": "Literature",
            "control_dir": "LiteratureControl",
            "base_dir": "Bases",
            "skill_dir": ".agents/skills",
            "command_dir": ".opencode/command",
            "zotero_dir": "C:/Zotero",
            "obsidian_vault": "D:/Vault",
            "agent_key": "claude",
            "paperforge_path": "C:/old/path",
            "zotero_link": "zotero://legacy"
        });
        let legacy_text = serde_json::to_string_pretty(&legacy_doc).unwrap();
        fs::write(dir.join(CONFIG_FILE), &legacy_text).unwrap();

        // Dry-run must report migration plan without mutating disk
        let (rc_dry, out_dry, _) = try_handle_config_cli(
            &dir,
            &["config".into(), "migrate".into(), "--dry-run".into(), "--json".into()],
        )
        .expect("migrate --dry-run must be handled natively");
        assert_eq!(rc_dry, 0, "{out_dry}");
        let dry_json: Value = serde_json::from_str(&out_dry).unwrap();
        assert_eq!(dry_json["ok"], true);
        assert_eq!(dry_json["command"], "config.migrate");
        assert_eq!(dry_json["data"]["dry_run"], true);
        assert_eq!(dry_json["data"]["changed"], true);
        assert_eq!(dry_json["data"]["schema_version"], 2);
        assert_eq!(fs::read_to_string(dir.join(CONFIG_FILE)).unwrap(), legacy_text);
        assert!(matches!(
            load_canonical_config(&dir),
            Err(ConfigIssue::MigrationRequired(_))
        ));

        // Real apply must write backup, canonicalize to v2, and pass load_canonical_config
        let (rc_apply, out_apply, _) = try_handle_config_cli(
            &dir,
            &["config".into(), "migrate".into(), "--json".into()],
        )
        .expect("migrate must be handled natively");
        assert_eq!(rc_apply, 0, "{out_apply}");
        let apply_json: Value = serde_json::from_str(&out_apply).unwrap();
        assert_eq!(apply_json["ok"], true);
        assert_eq!(apply_json["data"]["dry_run"], false);
        assert_eq!(apply_json["data"]["changed"], true);
        let backup_path = apply_json["data"]["backup_path"].as_str().expect("backup_path set");
        assert!(Path::new(backup_path).is_file(), "backup file must exist");

        let loaded = load_canonical_config(&dir).expect("migrated config must load cleanly");
        assert_eq!(loaded.doc["schema_version"], 2);
        assert_eq!(loaded.doc["vault_config"]["system_dir"], ".paperforge");
        assert_eq!(loaded.doc["vault_config"]["resources_dir"], "Resources");
        assert_eq!(loaded.doc["vault_config"]["obsidian_vault"], "D:/Vault");
        assert_eq!(loaded.doc["zotero_data_dir"], "C:/Zotero");
        assert_eq!(loaded.doc["agent_platform"], "claude");
        assert!(!loaded.doc.contains_key("system_dir"));
        assert!(!loaded.doc.contains_key("zotero_dir"));
        assert!(!loaded.doc.contains_key("obsidian_vault"));
        assert!(!loaded.doc.contains_key("agent_key"));
        assert!(!loaded.doc.contains_key("paperforge_path"));
        assert!(!loaded.doc.contains_key("zotero_link"));

        // Second migrate must be idempotent (changed == false)
        let (rc_noop, out_noop, _) = try_handle_config_cli(
            &dir,
            &["config".into(), "migrate".into(), "--json".into()],
        )
        .unwrap();
        assert_eq!(rc_noop, 0);
        let noop_json: Value = serde_json::from_str(&out_noop).unwrap();
        assert_eq!(noop_json["data"]["changed"], false);

        // Secret-bearing legacy config must strip & quarantine plaintext secrets into
        // timestamped backup with explicit warnings instead of failing with config.secret_field.
        fs::write(
            dir.join(CONFIG_FILE),
            json!({
                "system_dir": ".paperforge",
                "paddleocr_api_token": "secret-123",
                "mineru_api_token": "secret-456",
                "embedding_api_key": "sk-secret"
            })
            .to_string(),
        )
        .unwrap();
        let (rc_sec, out_sec, _) = try_handle_config_cli(
            &dir,
            &["config".into(), "migrate".into(), "--json".into()],
        )
        .unwrap();
        assert_eq!(rc_sec, 0, "{out_sec}");
        let sec_json: Value = serde_json::from_str(&out_sec).unwrap();
        assert_eq!(sec_json["ok"], true, "{sec_json}");
        assert_eq!(sec_json["data"]["changed"], true);
        let stripped = sec_json["data"]["stripped_secrets"]
            .as_array()
            .expect("stripped_secrets array");
        assert!(stripped.contains(&json!("paddleocr_api_token")));
        assert!(stripped.contains(&json!("mineru_api_token")));
        assert!(stripped.contains(&json!("embedding_api_key")));
        let warnings = sec_json["warnings"].as_array().expect("top-level warnings");
        assert!(
            warnings
                .iter()
                .any(|w| w.as_str().unwrap_or("").contains("paddleocr_api_token")),
            "expected warning for stripped secret: {warnings:?}"
        );
        let sec_backup = sec_json["data"]["backup_path"]
            .as_str()
            .expect("quarantine backup_path set");
        assert!(Path::new(sec_backup).is_file());
        assert!(fs::read_to_string(sec_backup)
            .unwrap()
            .contains("secret-123"));
        let loaded_clean =
            load_canonical_config(&dir).expect("post-migrate config must load cleanly without secrets");
        assert!(!loaded_clean.doc.contains_key("paddleocr_api_token"));
        assert!(!loaded_clean.doc.contains_key("mineru_api_token"));
        assert!(!loaded_clean.doc.contains_key("embedding_api_key"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sdk_aligned_canonical_fields_validate_and_roundtrip() {
        let dir = env::temp_dir().join(format!("pf-cfg-sdk-fields-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let (rc_init, out_init, _) = try_handle_config_cli(
            &dir,
            &["config".into(), "init".into(), "--json".into()],
        )
        .unwrap();
        assert_eq!(rc_init, 0, "{out_init}");

        let expectations: &[(&str, &str, &str, &str)] = &[
            ("ocr_provider", "enum", "paddleocr", "PAPERFORGE_OCR_PROVIDER"),
            ("mineru_ocr_mode", "enum", "auto", "MINERU_OCR_MODE"),
            ("mineru_api_url", "string", "", "MINERU_API_URL"),
            ("trans_default_view", "enum", "original", "PAPERFORGE_TRANS_DEFAULT_VIEW"),
            ("trans_target_lang", "string", "zh", "PAPERFORGE_TRANS_TARGET_LANG"),
            ("trans_provider", "enum", "deepseek", "PAPERFORGE_TRANS_PROVIDER"),
            ("trans_base_url", "string", "https://api.deepseek.com/v1", "PAPERFORGE_TRANS_BASE_URL"),
            ("trans_model", "string", "deepseek-chat", "PAPERFORGE_TRANS_MODEL"),
            ("trans_font_preset", "enum", "medium_serif", "PAPERFORGE_TRANS_FONT_PRESET"),
            ("fetch_default_collection", "string", "", "PAPERFORGE_FETCH_DEFAULT_COLLECTION"),
            ("fetch_unpaywall_email", "string", "", "UNPAYWALL_EMAIL"),
        ];
        for (key, vtype, default_val, env_name) in expectations {
            let spec = FIELD_SPECS
                .iter()
                .find(|s| s.key == *key)
                .unwrap_or_else(|| panic!("missing FIELD_SPEC '{key}'"));
            assert_eq!(spec.value_type, *vtype);
            assert_eq!(spec.default_str, *default_val);
            assert_eq!(spec.env_var, Some(*env_name));
            assert!(!spec.nested_vault_config);
        }

        // Valid sets
        for (key, val) in [
            ("ocr_provider", "mineru"),
            ("mineru_ocr_mode", "ocr"),
            ("mineru_api_url", "https://mineru.net/api/v4/extract/task"),
            ("trans_default_view", "bilingual"),
            ("trans_target_lang", "en"),
            ("trans_provider", "siliconflow"),
            ("trans_base_url", "https://api.siliconflow.cn/v1"),
            ("trans_model", "Qwen/Qwen2.5-72B-Instruct"),
            ("trans_font_preset", "editorial_serif"),
            ("fetch_default_collection", "MyCollection"),
            ("fetch_unpaywall_email", "researcher@example.edu"),
        ] {
            let (rc, out, _) = try_handle_config_cli(
                &dir,
                &["config".into(), "set".into(), key.into(), val.into(), "--json".into()],
            )
            .unwrap();
            assert_eq!(rc, 0, "{key}={val} failed: {out}");
            let parsed: Value = serde_json::from_str(&out).unwrap();
            assert_eq!(parsed["data"]["field"]["value"], val);
        }

        // Invalid enum values rejected
        for (key, bad) in [
            ("ocr_provider", "tesseract"),
            ("mineru_ocr_mode", "hybrid"),
            ("mineru_api_url", "ftp://not-http.example/mineru"),
            ("trans_default_view", "split_invalid"),
            ("trans_provider", "unknown_llm"),
            ("trans_font_preset", "comic_sans"),
            ("trans_base_url", "ftp://not-http.example/v1"),
        ] {
            let (rc, _, _) = try_handle_config_cli(
                &dir,
                &["config".into(), "set".into(), key.into(), bad.into(), "--json".into()],
            )
            .unwrap();
            assert_eq!(rc, 1, "{key}={bad} should fail");
        }

        // Empty allowed for fetch_default_collection and fetch_unpaywall_email
        for key in ["fetch_default_collection", "fetch_unpaywall_email"] {
            let (rc, out, _) = try_handle_config_cli(
                &dir,
                &["config".into(), "set".into(), key.into(), "".into(), "--json".into()],
            )
            .unwrap();
            assert_eq!(rc, 0, "{key} should allow empty: {out}");
        }

        // Empty rejected for trans_target_lang
        let (rc, _, _) = try_handle_config_cli(
            &dir,
            &["config".into(), "set".into(), "trans_target_lang".into(), "".into(), "--json".into()],
        )
        .unwrap();
        assert_eq!(rc, 1);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn config_set_strictly_validates_dimensions_collections_and_negative_values() {
        let dir = env::temp_dir().join(format!("pf-cfg-strict-val-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let (rc_init, _, _) = try_handle_config_cli(
            &dir,
            &["config".into(), "init".into(), "--json".into()],
        )
        .unwrap();
        assert_eq!(rc_init, 0);

        // Negative numeric value `-999` must be parsed as `<value>` and rejected with config.invalid (not config.usage)
        for bad_dim in ["-999", "0", "70000", "notanumber", "12.5"] {
            let (rc, out, _) = try_handle_config_cli(
                &dir,
                &[
                    "config".into(),
                    "set".into(),
                    "vector_db_dimensions".into(),
                    bad_dim.into(),
                    "--json".into(),
                ],
            )
            .unwrap();
            assert_eq!(rc, 1, "bad_dim={bad_dim} out={out}");
            let parsed: Value = serde_json::from_str(&out).unwrap();
            assert_eq!(parsed["error"]["code"], "VALIDATION_ERROR", "{parsed}");
            assert_eq!(parsed["error"]["message"], "config.invalid", "{parsed}");
        }

        // Valid dimensions accepted
        for ok_dim in ["768", "1536", ""] {
            let (rc, out, _) = try_handle_config_cli(
                &dir,
                &[
                    "config".into(),
                    "set".into(),
                    "vector_db_dimensions".into(),
                    ok_dim.into(),
                    "--json".into(),
                ],
            )
            .unwrap();
            assert_eq!(rc, 0, "ok_dim={ok_dim} out={out}");
        }

        // Malformed JSON for zotero_selected_collections rejected with VALIDATION_ERROR
        for bad_col in ["[unclosed json", "[123]", "{\"a\":1}", "Radiology]"] {
            let (rc, out, _) = try_handle_config_cli(
                &dir,
                &[
                    "config".into(),
                    "set".into(),
                    "zotero_selected_collections".into(),
                    bad_col.into(),
                    "--json".into(),
                ],
            )
            .unwrap();
            assert_eq!(rc, 1, "bad_col={bad_col} out={out}");
            let parsed: Value = serde_json::from_str(&out).unwrap();
            assert_eq!(parsed["error"]["code"], "VALIDATION_ERROR", "{parsed}");
            assert_eq!(parsed["error"]["message"], "config.invalid", "{parsed}");
        }

        // Valid JSON arrays and comma-delimited collection names accepted
        for ok_col in ["[\"*\"]", "[\"Radiology\", \"Cardiology\"]", "Radiology", ""] {
            let (rc, out, _) = try_handle_config_cli(
                &dir,
                &[
                    "config".into(),
                    "set".into(),
                    "zotero_selected_collections".into(),
                    ok_col.into(),
                    "--json".into(),
                ],
            )
            .unwrap();
            assert_eq!(rc, 0, "ok_col={ok_col} out={out}");
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn config_set_and_validate_accepts_native_pdf_ocr_provider() {
        let dir = env::temp_dir().join(format!(
            "pf_config_native_pdf_{}_{}",
            std::process::id(),
            unix_timestamp_secs()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let (rc_i, out_i, _) = try_handle_config_cli(
            &dir,
            &["config".into(), "init".into(), "--json".into()],
        )
        .unwrap();
        assert_eq!(rc_i, 0, "out={out_i}");

        let (rc_s, out_s, _) = try_handle_config_cli(
            &dir,
            &[
                "config".into(),
                "set".into(),
                "ocr_provider".into(),
                "native_pdf".into(),
                "--json".into(),
            ],
        )
        .unwrap();
        assert_eq!(rc_s, 0, "out={out_s}");
        let set_json: Value = serde_json::from_str(&out_s).unwrap();
        assert_eq!(set_json["ok"], true);
        assert_eq!(set_json["data"]["field"]["value"], "native_pdf");

        let (rc_v, out_v, _) = try_handle_config_cli(
            &dir,
            &["config".into(), "validate".into(), "--json".into()],
        )
        .unwrap();
        assert_eq!(rc_v, 0, "out={out_v}");
        let val_json: Value = serde_json::from_str(&out_v).unwrap();
        assert_eq!(val_json["ok"], true);
        assert_eq!(val_json["data"]["state"], "valid");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn config_set_accepts_ollama_provider_and_translated_default_view() {
        let dir = env::temp_dir().join(format!(
            "pf_config_ollama_translated_{}_{}",
            std::process::id(),
            unix_timestamp_secs()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let (rc_i, out_i, _) = try_handle_config_cli(
            &dir,
            &["config".into(), "init".into(), "--json".into()],
        )
        .unwrap();
        assert_eq!(rc_i, 0, "out={out_i}");

        for (key, val) in [
            ("trans_provider", "ollama"),
            ("trans_default_view", "translated"),
        ] {
            let (rc, out, _) = try_handle_config_cli(
                &dir,
                &[
                    "config".into(),
                    "set".into(),
                    key.into(),
                    val.into(),
                    "--json".into(),
                ],
            )
            .unwrap();
            assert_eq!(rc, 0, "{key}={val} should be accepted: {out}");
            let parsed: Value = serde_json::from_str(&out).unwrap();
            assert_eq!(parsed["ok"], true);
            assert_eq!(parsed["data"]["field"]["value"], val);
        }

        // Reload canonical config and verify neither silently fell back to deepseek / original
        let loaded = load_canonical_config(&dir).unwrap();
        assert_eq!(loaded.doc["trans_provider"], "ollama");
        assert_eq!(loaded.doc["trans_default_view"], "translated");

        let (rc_v, out_v, _) = try_handle_config_cli(
            &dir,
            &["config".into(), "validate".into(), "--json".into()],
        )
        .unwrap();
        assert_eq!(rc_v, 0, "out={out_v}");
        let val_json: Value = serde_json::from_str(&out_v).unwrap();
        assert_eq!(val_json["ok"], true);
        assert_eq!(val_json["data"]["state"], "valid");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn config_cache_hits_warm_and_invalidates_on_save_edit_and_env_change() {
        let dir = env::temp_dir().join(format!(
            "pf_config_cache_inv_{}_{}",
            std::process::id(),
            unix_timestamp_secs()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let (rc_i, _, _) = try_handle_config_cli(
            &dir,
            &["config".into(), "init".into(), "--json".into()],
        )
        .unwrap();
        assert_eq!(rc_i, 0);

        let first = load_canonical_config(&dir).unwrap();
        let rev_cached = cached_config_revision(&dir).expect("cache should be populated");
        assert_eq!(format!("sha256:{}", rev_cached.2), first.revision);

        // Warm hit returns identical doc and revision.
        let second = load_canonical_config(&dir).unwrap();
        assert_eq!(second.revision, first.revision);
        assert_eq!(second.doc, first.doc);

        // `config set` immediately invalidates cache (even if mtime coalesces on Windows).
        let (rc_s, _, _) = try_handle_config_cli(
            &dir,
            &[
                "config".into(),
                "set".into(),
                "agent_platform".into(),
                "claude".into(),
                "--json".into(),
            ],
        )
        .unwrap();
        assert_eq!(rc_s, 0);
        let after_set = load_canonical_config(&dir).unwrap();
        assert_ne!(after_set.revision, first.revision);
        assert_eq!(after_set.doc["agent_platform"], "claude");
        let rev_after_set = cached_config_revision(&dir).unwrap();
        assert_eq!(format!("sha256:{}", rev_after_set.2), after_set.revision);

        // External file edit with different size immediately invalidates cache.
        let mut edited = after_set.doc.clone();
        edited.insert("trans_model".into(), json!("custom-external-model-v99"));
        fs::write(
            dir.join(CONFIG_FILE),
            serde_json::to_vec_pretty(&Value::Object(edited)).unwrap(),
        )
        .unwrap();
        let after_edit = load_canonical_config(&dir).unwrap();
        assert_eq!(after_edit.doc["trans_model"], "custom-external-model-v99");
        assert_ne!(after_edit.revision, after_set.revision);

        // Env var change invalidates the cache entry keyed by `relevant_env_fingerprint`.
        let fp_before = relevant_env_fingerprint();
        let env_key = "PAPERFORGE_TRANS_MODEL";
        let prev_env = env::var_os(env_key);
        env::set_var(env_key, "env-override-model");
        let fp_after = relevant_env_fingerprint();
        assert_ne!(fp_before, fp_after);
        let after_env = load_canonical_config(&dir).unwrap();
        assert_eq!(after_env.revision, after_edit.revision);
        match prev_env {
            Some(v) => env::set_var(env_key, v),
            None => env::remove_var(env_key),
        }
        assert_eq!(relevant_env_fingerprint(), fp_before);

        invalidate_config_cache(&dir);
        assert!(cached_config_revision(&dir).is_none());

        let _ = fs::remove_dir_all(&dir);
    }
}
