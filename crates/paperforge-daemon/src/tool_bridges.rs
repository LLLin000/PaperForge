//! Optional companion bridges for `paperforge-trans` and `paperforge-fetch`.
//!
//! Strictly separate from [`crate::sdk_bridge::SdkBridge`], which remains
//! OCR-only (`["ocr"]`). All status checks are zero-spawn and non-blocking so
//! `kernel.state` stays sub-millisecond even when companion binaries are absent.

use crate::auth_ops;
use crate::config_ops::{load_canonical_config, pf_err, pf_ok, resolve_field_payload, FIELD_SPECS};
use crate::platform::{attach_child_to_job, atomic_write_bytes, configure_worker_command, kill_pid_tree};
use crate::query_ops::resolve_engine_dir;
use crate::supervisor::{NativeControlDaemon, TranslateJobParams};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::ffi::OsStr;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

fn is_existing_executable(path: &Path) -> bool {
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

fn candidate_binary_names(base_name: &str) -> Vec<String> {
    if cfg!(windows) {
        vec![format!("{base_name}.exe"), base_name.to_string()]
    } else {
        vec![base_name.to_string()]
    }
}

/// Pure binary resolver implementing companion lookup priority:
/// 1. Explicit env var override (e.g. `PAPERFORGE_TRANS_BIN` / `PAPERFORGE_FETCH_BIN`)
/// 2. Sibling binary next to `current_exe`
/// 3. `PATH` lookup
/// 4. `None` (never spawns a subprocess).
pub fn resolve_companion_binary_with(
    env_override: Option<&str>,
    current_exe: Option<&Path>,
    path_env: Option<&OsStr>,
    base_name: &str,
) -> Option<PathBuf> {
    if let Some(raw) = env_override.map(str::trim).filter(|s| !s.is_empty()) {
        let candidate = PathBuf::from(raw);
        if is_existing_executable(&candidate) {
            return Some(candidate);
        }
    }
    let names = candidate_binary_names(base_name);
    if let Some(exe_dir) = current_exe.and_then(Path::parent) {
        for name in &names {
            let candidate = exe_dir.join(name);
            if is_existing_executable(&candidate) {
                return Some(candidate);
            }
        }
    }
    if let Some(path_var) = path_env {
        for dir in env::split_paths(path_var) {
            if dir.as_os_str().is_empty() {
                continue;
            }
            for name in &names {
                let candidate = dir.join(name);
                if is_existing_executable(&candidate) {
                    return Some(candidate);
                }
            }
        }
    }
    None
}

pub(crate) fn resolve_trans_binary() -> Option<PathBuf> {
    let env_bin = env::var("PAPERFORGE_TRANS_BIN").ok();
    let cur = env::current_exe().ok();
    let path_env = env::var_os("PATH");
    resolve_companion_binary_with(
        env_bin.as_deref(),
        cur.as_deref(),
        path_env.as_deref(),
        "paperforge-trans",
    )
}

fn resolve_fetch_binary() -> Option<PathBuf> {
    let env_bin = env::var("PAPERFORGE_FETCH_BIN").ok();
    let cur = env::current_exe().ok();
    let path_env = env::var_os("PATH");
    resolve_companion_binary_with(
        env_bin.as_deref(),
        cur.as_deref(),
        path_env.as_deref(),
        "paperforge-fetch",
    )
}

fn non_empty_env(name: &str) -> bool {
    env::var(name).ok().is_some_and(|v| !v.trim().is_empty())
}

fn pdfium_candidate_filenames() -> &'static [&'static str] {
    #[cfg(target_os = "windows")]
    {
        &["pdfium.dll"]
    }
    #[cfg(target_os = "macos")]
    {
        &["libpdfium.dylib"]
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        &["libpdfium.so"]
    }
}

/// Pure resolver for sibling `paperforge-ocr-rs(.exe)` next to a companion binary,
/// `current_exe()`, or `~/.paperforge/bin/`.
pub fn resolve_sibling_ocr_rs_bin_with(
    companion_bin: Option<&Path>,
    current_exe: Option<&Path>,
    home_bin_dir: Option<&Path>,
) -> Option<PathBuf> {
    let names = candidate_binary_names("paperforge-ocr-rs");
    let dirs = [
        companion_bin.and_then(Path::parent),
        current_exe.and_then(Path::parent),
        home_bin_dir,
    ];
    for dir in dirs.into_iter().flatten() {
        for name in &names {
            let cand = dir.join(name);
            if is_existing_executable(&cand) {
                return Some(cand);
            }
        }
    }
    None
}

/// Resolve sibling `paperforge-ocr-rs(.exe)` next to `companion_bin`, `current_exe()`,
/// `~/.paperforge/bin/`, or via standalone OCR binary discovery.
pub fn resolve_sibling_ocr_rs_bin(companion_bin: Option<&Path>) -> Option<PathBuf> {
    let cur = env::current_exe().ok();
    let home_bin = crate::mcp::paperforge_home_dir().map(|h| h.join("bin"));
    resolve_sibling_ocr_rs_bin_with(companion_bin, cur.as_deref(), home_bin.as_deref())
        .or_else(crate::sdk_bridge::resolve_standalone_ocr_rs_bin)
}

/// Pure resolver for sibling `libpdfium.so`/`libpdfium.dylib`/`pdfium.dll` next to
/// a companion binary, `current_exe()`, or `~/.paperforge/bin/`.
pub fn resolve_sibling_pdfium_lib_with(
    companion_bin: Option<&Path>,
    current_exe: Option<&Path>,
    home_bin_dir: Option<&Path>,
) -> Option<PathBuf> {
    let names = pdfium_candidate_filenames();
    let dirs = [
        companion_bin.and_then(Path::parent),
        current_exe.and_then(Path::parent),
        home_bin_dir,
    ];
    for dir in dirs.into_iter().flatten() {
        for name in names {
            let cand = dir.join(name);
            if cand.is_file() {
                return Some(cand);
            }
        }
    }
    None
}

/// Resolve sibling `libpdfium.*` next to `companion_bin`, `current_exe()`,
/// `~/.paperforge/bin/`, or via `pdf_render_ops::probe_pdfium_path()`.
pub fn resolve_sibling_pdfium_lib(companion_bin: Option<&Path>) -> Option<PathBuf> {
    let cur = env::current_exe().ok();
    let home_bin = crate::mcp::paperforge_home_dir().map(|h| h.join("bin"));
    resolve_sibling_pdfium_lib_with(companion_bin, cur.as_deref(), home_bin.as_deref())
        .or_else(crate::pdf_render_ops::probe_pdfium_path)
}

/// Inject sibling `PAPERFORGE_OCR_BIN`, `PAPERFORGE_PDFIUM_PATH`, and
/// `PAPERFORGE_TRANS_PDFIUM` when spawning `paperforge-trans` (only when not
/// already configured in the environment and the sibling artifact exists).
pub fn inject_trans_companion_env(cmd: &mut Command, trans_bin: &Path) {
    if !non_empty_env("PAPERFORGE_OCR_BIN") {
        if let Some(ocr_bin) = resolve_sibling_ocr_rs_bin(Some(trans_bin)) {
            cmd.env("PAPERFORGE_OCR_BIN", &ocr_bin);
        }
    }
    if let Some(pdfium) = resolve_sibling_pdfium_lib(Some(trans_bin)) {
        if !non_empty_env("PAPERFORGE_PDFIUM_PATH") {
            cmd.env("PAPERFORGE_PDFIUM_PATH", &pdfium);
        }
        if !non_empty_env("PAPERFORGE_TRANS_PDFIUM") {
            cmd.env("PAPERFORGE_TRANS_PDFIUM", &pdfium);
        }
    }
}

/// Inject sibling `PAPERFORGE_PDFIUM_PATH` when spawning `paperforge-ocr-rs`
/// (only when not already configured in the environment and sibling `libpdfium.*` exists).
pub fn inject_ocr_companion_env(cmd: &mut Command, ocr_bin: &Path) {
    if !non_empty_env("PAPERFORGE_PDFIUM_PATH") {
        if let Some(pdfium) = resolve_sibling_pdfium_lib(Some(ocr_bin)) {
            cmd.env("PAPERFORGE_PDFIUM_PATH", &pdfium);
        }
    }
}

fn is_safe_segment(s: &str, max_len: usize) -> bool {
    !s.is_empty()
        && s.len() <= max_len
        && s != "."
        && s != ".."
        && !s.contains('/')
        && !s.contains('\\')
        && !s.contains('\0')
        && !s.contains("..")
}

fn is_safe_lang(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 16
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn resolve_canonical_string(vault: Option<&Path>, key: &str, fallback: &str) -> String {
    let Some(spec) = FIELD_SPECS.iter().find(|s| s.key == key) else {
        return fallback.to_string();
    };
    if let Some(vp) = vault {
        if let Ok(cfg) = load_canonical_config(vp) {
            if let Some(v) = resolve_field_payload(&cfg.doc, spec)["value"].as_str() {
                let trimmed = v.trim();
                if !trimmed.is_empty() || spec.allow_empty {
                    return trimmed.to_string();
                }
            }
        }
    }
    if let Some(env_name) = spec.env_var {
        if let Ok(raw) = env::var(env_name) {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    if !spec.default_str.is_empty() {
        spec.default_str.to_string()
    } else {
        fallback.to_string()
    }
}

pub(crate) fn sanitize_sensitive_tokens(text: &str) -> String {
    let mut s = text.to_string();
    // 1. Header-style prefixes (`cookie:`, `set-cookie:`, `authorization:`)
    for header in ["set-cookie:", "cookie:", "authorization:"] {
        let mut out = String::with_capacity(s.len());
        let mut pos = 0usize;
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
    // 2. Key-value tokens (`wengine_vpn_ticket=`, `jsessionid=`, etc.)
    for key in [
        "wengine_vpn_ticket=",
        "jsessionid=",
        "phpsessid=",
        "password=",
        "passwd=",
        "secret_key=",
        "api_key=",
        "access_token=",
    ] {
        let mut out = String::with_capacity(s.len());
        let mut pos = 0usize;
        while pos < s.len() {
            let lower_tail = s[pos..].to_ascii_lowercase();
            if let Some(rel) = lower_tail.find(key) {
                let start = pos + rel;
                let val_start = start + key.len();
                out.push_str(&s[pos..val_start]);
                out.push_str("[REDACTED]");
                let rest = &s[val_start..];
                let end_rel = rest
                    .find(|c: char| {
                        c.is_whitespace()
                            || matches!(c, ';' | '&' | ',' | '"' | '\'' | ')' | ']' | '}')
                    })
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

fn summarize_stderr(stderr: &[u8], exit_code: i32) -> String {
    let text = String::from_utf8_lossy(stderr);
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    // 1. Prefer lines starting with `error:` / `Error:` / `fatal:` (e.g. clap or anyhow primary cause).
    let chosen = if let Some(line) = lines.iter().find(|l| {
        let low = l.to_ascii_lowercase();
        low.starts_with("error:") || low.starts_with("fatal:")
    }) {
        line.to_string()
    } else if let Some(line) = lines
        .iter()
        .rev()
        .find(|l| l.contains("error:") || l.contains("Error:") || l.contains("ERROR:"))
    {
        // 2. Next prefer any line containing `error:` / `Error:`.
        line.to_string()
    } else {
        // 3. Otherwise fall back to the last non-help-hint line, then the final non-empty line.
        let is_help_hint = |l: &str| {
            l.starts_with("For more information") || l.starts_with("Usage:") || l.starts_with("Try '")
        };
        lines
            .iter()
            .rev()
            .find(|l| !is_help_hint(l))
            .or_else(|| lines.last())
            .map(|l| (*l).to_string())
            .unwrap_or_else(|| format!("exit code {exit_code}"))
    };
    sanitize_sensitive_tokens(&chosen).chars().take(240).collect()
}

fn parse_last_jsonl_object(stdout: &[u8]) -> Option<Value> {
    let text = String::from_utf8_lossy(stdout);
    text.lines().rev().find_map(|line| {
        let trimmed = line.trim();
        if !trimmed.starts_with('{') {
            return None;
        }
        serde_json::from_str::<Value>(trimmed)
            .ok()
            .filter(Value::is_object)
    })
}

fn parse_json_stdout(stdout: &[u8]) -> Option<Value> {
    let text = String::from_utf8_lossy(stdout);
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
        return Some(v);
    }
    trimmed
        .lines()
        .rev()
        .map(str::trim)
        .find(|l| l.starts_with('{') || l.starts_with('['))
        .and_then(|l| serde_json::from_str::<Value>(l).ok())
}

fn parse_requested_pages(params: &Value) -> Result<Option<Vec<u64>>, String> {
    let Some(raw) = params.get("pages") else {
        return Ok(None);
    };
    if raw.is_null() {
        return Ok(None);
    }
    let Some(arr) = raw.as_array() else {
        return Err("'pages' must be an array of positive integers".into());
    };
    if arr.is_empty() {
        return Ok(None);
    }
    let mut set = BTreeSet::new();
    for item in arr {
        let Some(p) = item.as_u64().filter(|&n| n >= 1) else {
            return Err("'pages' entries must be positive integers >= 1".into());
        };
        set.insert(p);
    }
    Ok(Some(set.into_iter().collect()))
}

fn extract_cached_pages(layout: &Value) -> BTreeSet<u64> {
    let mut covered = BTreeSet::new();
    for field in ["covered_pages", "translated_pages"] {
        if let Some(arr) = layout.get(field).and_then(Value::as_array) {
            for item in arr {
                if let Some(p) = item.as_u64().filter(|&n| n >= 1) {
                    covered.insert(p);
                }
            }
        }
    }
    if let Some(pages_val) = layout.get("pages") {
        match pages_val {
            Value::Array(arr) => {
                for item in arr {
                    if let Some(p) = item.as_u64().filter(|&n| n >= 1) {
                        covered.insert(p);
                    } else if let Some(obj) = item.as_object() {
                        let p_opt = obj
                            .get("page")
                            .or_else(|| obj.get("page_num"))
                            .or_else(|| obj.get("page_number"))
                            .or_else(|| obj.get("index"))
                            .and_then(Value::as_u64);
                        if let Some(p) = p_opt.filter(|&n| n >= 1) {
                            covered.insert(p);
                        }
                    }
                }
            }
            Value::Object(map) => {
                for key in map.keys() {
                    if let Ok(p) = key.trim().parse::<u64>() {
                        if p >= 1 {
                            covered.insert(p);
                        }
                    }
                }
            }
            _ => {}
        }
    }
    covered
}

/// Returns `true` when `layout` satisfies the requested page set (for the
/// `<1ms` cache fast-path that avoids spawning `paperforge-trans`).
pub fn cache_covers_pages(layout: &Value, requested_pages: Option<&[u64]>) -> bool {
    let Some(obj) = layout.as_object() else {
        return false;
    };
    let covered = extract_cached_pages(layout);
    match requested_pages {
        Some(req) if !req.is_empty() => req.iter().all(|p| covered.contains(p)),
        _ => !covered.is_empty() || obj.get("complete").and_then(Value::as_bool) == Some(true),
    }
}

pub fn trans_layout_cache_path(
    vault: &Path,
    paper_key: &str,
    target_lang: &str,
) -> (PathBuf, PathBuf) {
    let ocr_dir = resolve_engine_dir(vault).join("ocr").join(paper_key);
    let cache_path = ocr_dir
        .join("translations")
        .join(format!("trans-layout.{target_lang}.json"));
    (ocr_dir, cache_path)
}

/// Returns `(ocr_dir, canonical_cache_path, candidate_paths_in_priority_order)`
/// for `paperforge-trans translate` publication-grade translated PDFs.
pub fn trans_pdf_cache_paths(
    vault: &Path,
    paper_key: &str,
    target_lang: &str,
) -> (PathBuf, PathBuf, Vec<PathBuf>) {
    let engine_dir = resolve_engine_dir(vault);
    let ocr_dir = engine_dir.join("ocr").join(paper_key);
    let file_name = format!("translated.{target_lang}.pdf");
    let ocr_derived = ocr_dir.join("derived").join(&file_name);
    let ocr_legacy = ocr_dir.join(&file_name);
    let ocr_subdir = ocr_dir
        .join("derived")
        .join(format!("trans_{target_lang}"))
        .join("translated.pdf");
    let fallback_path = engine_dir.join("trans").join(paper_key).join(&file_name);

    let canonical = if ocr_dir.is_dir() {
        ocr_derived.clone()
    } else {
        fallback_path.clone()
    };

    let mut candidates = Vec::new();
    for p in [
        canonical.clone(),
        ocr_derived,
        ocr_legacy,
        ocr_subdir,
        fallback_path,
    ] {
        if !candidates.contains(&p) {
            candidates.push(p);
        }
    }
    (ocr_dir, canonical, candidates)
}

/// Resolve translation API key from environment (`PAPERFORGE_TRANS_API_KEY`,
/// `OPENAI_API_KEY`) or OS keyring (`auth_ops::read_secret("trans", None)`).
pub fn resolve_trans_api_key() -> Option<String> {
    for name in ["PAPERFORGE_TRANS_API_KEY", "OPENAI_API_KEY"] {
        if let Ok(raw) = env::var(name) {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    auth_ops::read_secret("trans", None)
}

/// Returns `(ocr_dir, canonical_cache_path, candidate_paths_in_priority_order)`
/// for Scheme A compact canonical `trans-cache.<target_lang>.json` caches.
pub fn trans_cache_json_paths(
    vault: &Path,
    paper_key: &str,
    target_lang: &str,
) -> (PathBuf, PathBuf, Vec<PathBuf>) {
    let engine_dir = resolve_engine_dir(vault);
    let ocr_dir = engine_dir.join("ocr").join(paper_key);
    let file_name = format!("trans-cache.{target_lang}.json");
    let ocr_derived = ocr_dir.join("derived").join(&file_name);
    let fallback_path = engine_dir.join("trans").join(paper_key).join(&file_name);

    let canonical = if ocr_dir.is_dir() {
        ocr_derived.clone()
    } else {
        fallback_path.clone()
    };

    let mut candidates = Vec::new();
    for p in [canonical.clone(), ocr_derived, fallback_path] {
        if !candidates.contains(&p) {
            candidates.push(p);
        }
    }
    (ocr_dir, canonical, candidates)
}

fn find_cached_trans_json(candidates: &[PathBuf]) -> Option<(PathBuf, u64, f64)> {
    for path in candidates {
        if path.is_file() {
            if let Ok(meta) = fs::metadata(path) {
                if meta.len() > 20 {
                    let mtime = meta
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                        .map(|d| d.as_secs_f64())
                        .unwrap_or(0.0);
                    return Some((path.clone(), meta.len(), mtime));
                }
            }
        }
    }
    None
}

fn read_ocr_page_count(ocr_dir: &Path) -> Option<i64> {
    let manifest = crate::ocr_artifact::read_ocr_manifest(ocr_dir)?;
    (!manifest.corrupt && manifest.page_count > 0).then_some(manifest.page_count)
}

fn find_cached_translated_pdf(candidates: &[PathBuf]) -> Option<(PathBuf, u64)> {
    for path in candidates {
        if path.is_file() {
            if let Ok(meta) = fs::metadata(path) {
                if meta.len() > 100 {
                    return Some((path.clone(), meta.len()));
                }
            }
        }
    }
    None
}

fn resolve_source_pdf_for_trans(
    vault: &Path,
    paper_key: &str,
    explicit_pdf: Option<&str>,
) -> Option<PathBuf> {
    if let Some(raw) = explicit_pdf.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(resolved) =
            crate::board_ops::resolve_pdf_path_for_paper(vault, raw, None, paper_key)
        {
            return Some(resolved);
        }
    }
    crate::board_ops::resolve_paper_native(vault, paper_key)
        .ok()
        .and_then(|r| r.pdf_path)
        .filter(|p| p.is_file())
}

fn locate_translated_output_pdf(work_dir: &Path, target_lang: &str) -> Option<PathBuf> {
    let direct = work_dir.join("translated.pdf");
    if direct.is_file() {
        return Some(direct);
    }
    let lang_suffix = format!(".{target_lang}.pdf").to_ascii_lowercase();
    let entries = fs::read_dir(work_dir).ok()?;
    let mut best_fallback: Option<PathBuf> = None;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if !name.ends_with(".pdf") {
            continue;
        }
        if name.contains("translated") || name.ends_with(&lang_suffix) {
            return Some(path);
        }
        if best_fallback.is_none() {
            best_fallback = Some(path);
        }
    }
    best_fallback
}

fn move_or_copy_pdf(src: &Path, dst: &Path) -> std::io::Result<u64> {
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent)?;
    }
    if fs::rename(src, dst).is_ok() {
        return Ok(fs::metadata(dst)?.len());
    }
    let copied = fs::copy(src, dst)?;
    let _ = fs::remove_file(src);
    Ok(copied)
}

/// Returns `true` when `preset` is one of the 4 canonical `paperforge-trans`
/// typography presets (`medium_serif|editorial_serif|classic_song|modern_sans`).
pub(crate) fn is_valid_trans_font_preset(preset: &str) -> bool {
    matches!(
        preset.trim(),
        "medium_serif" | "editorial_serif" | "classic_song" | "modern_sans"
    )
}

/// Map canonical `trans_provider` (`deepseek|siliconflow|dashscope|zhipu|openai|openrouter|custom|ollama|mock`)
/// to `paperforge-trans --provider` CLI enum (`openai|ollama|mock`).
pub(crate) fn map_trans_cli_provider(provider: &str, base_url: Option<&str>) -> &'static str {
    match provider.trim().to_ascii_lowercase().as_str() {
        "mock" => "mock",
        "ollama" => "ollama",
        _ => {
            if base_url.is_some_and(is_ollama_like_url) {
                "ollama"
            } else {
                "openai"
            }
        }
    }
}

fn is_ollama_like_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    lower.contains(":11434")
}

/// Returns `true` when `url` points at a loopback host (`localhost`, `127.0.0.1`,
/// `[::1]`, `::1`, `0.0.0.0`).
pub fn is_loopback_base_url(url: &str) -> bool {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return false;
    }
    let after_scheme = trimmed
        .split_once("://")
        .map(|(_, rest)| rest)
        .unwrap_or(trimmed);
    let authority = after_scheme
        .split('/')
        .next()
        .unwrap_or("")
        .split('?')
        .next()
        .unwrap_or("");
    let host = if let Some(rest) = authority.strip_prefix('[') {
        rest.split(']').next().unwrap_or("")
    } else {
        authority.split(':').next().unwrap_or("")
    };
    let h = host.trim().to_ascii_lowercase();
    matches!(h.as_str(), "localhost" | "127.0.0.1" | "::1" | "0.0.0.0")
}

/// Canonical keyless-readiness rule for translation providers.
///
/// Returns `true` for `ollama` / `mock`, or when `provider` is `custom` (or empty)
/// and `base_url` targets Ollama (`:11434`) or a loopback host.
pub fn is_trans_provider_keyless(provider: &str, base_url: &str) -> bool {
    let p = provider.trim().to_ascii_lowercase();
    if matches!(p.as_str(), "ollama" | "mock") {
        return true;
    }
    matches!(p.as_str(), "custom" | "")
        && (is_ollama_like_url(base_url) || is_loopback_base_url(base_url))
}

fn ollama_origin(url: &str) -> String {
    let (scheme, rest) = url.split_once("://").unwrap_or(("http", url));
    let authority = rest.split('/').next().unwrap_or("");
    format!("{scheme}://{authority}")
}

fn normalize_provider_base_url(raw: &str) -> String {
    let mut base = raw.trim().trim_end_matches('/').to_string();
    for suffix in ["/chat/completions", "/embeddings", "/models", "/api/tags"] {
        if base.to_ascii_lowercase().ends_with(suffix) {
            base.truncate(base.len() - suffix.len());
            base = base.trim_end_matches('/').to_string();
        }
    }
    base
}

fn validate_http_url_basic(raw: &str) -> bool {
    let s = raw.trim();
    if !(s.starts_with("http://") || s.starts_with("https://")) {
        return false;
    }
    let after = s.split_once("://").map(|(_, r)| r).unwrap_or("");
    let authority = after.split('/').next().unwrap_or("");
    !authority.is_empty() && !authority.contains('@') && !s.contains('\r') && !s.contains('\n')
}

fn validate_proxy_url_basic(raw: &str) -> bool {
    let s = raw.trim();
    if !(s.starts_with("http://")
        || s.starts_with("https://")
        || s.starts_with("socks5://")
        || s.starts_with("socks5h://"))
    {
        return false;
    }
    let after = s.split_once("://").map(|(_, r)| r).unwrap_or("");
    let authority = after.split('/').next().unwrap_or("");
    !authority.is_empty() && !s.contains('\r') && !s.contains('\n')
}

fn redact_secret(text: &str, secret: Option<&str>) -> String {
    let mut out = text.to_string();
    if let Some(s) = secret.map(str::trim).filter(|k| k.len() >= 4) {
        if out.contains(s) {
            out = out.replace(s, "***");
        }
    }
    out.chars().take(240).collect()
}

fn url_encode_query(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// Companion bridge for `paperforge-trans` live layout overlays.
pub struct TransBridge;

impl TransBridge {
    /// Zero-spawn status probe for `native.trans.status` and `kernel.state`.
    pub fn status() -> Value {
        let bin = resolve_trans_binary();
        pf_ok(
            "native.trans.status",
            json!({
                "available": bin.is_some(),
                "program": bin.map(|p| p.to_string_lossy().into_owned()),
            }),
        )
    }

    /// Handle `native.trans.layout`:
    /// `{ vault, paper_key, pages?: [1,2], target_lang?: "zh", force?: false }`.
    pub fn handle_layout(vault: Option<&Path>, params: &Value) -> Value {
        let Some(vp) = vault else {
            return pf_err(
                "native.trans.layout",
                "VALIDATION_ERROR",
                "native.trans.layout requires 'vault'",
                json!({}),
                &[],
            );
        };
        let paper_key = params
            .get("paper_key")
            .or_else(|| params.get("key"))
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if !is_safe_segment(paper_key, 160) {
            return pf_err(
                "native.trans.layout",
                "VALIDATION_ERROR",
                "invalid or missing 'paper_key'",
                json!({ "paper_key": paper_key }),
                &[],
            );
        }
        let default_lang = resolve_canonical_string(Some(vp), "trans_target_lang", "zh");
        let target_lang = params
            .get("target_lang")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&default_lang);
        if !is_safe_lang(target_lang) {
            return pf_err(
                "native.trans.layout",
                "VALIDATION_ERROR",
                "invalid 'target_lang'",
                json!({ "target_lang": target_lang }),
                &[],
            );
        }
        let requested_pages = match parse_requested_pages(params) {
            Ok(p) => p,
            Err(msg) => {
                return pf_err(
                    "native.trans.layout",
                    "VALIDATION_ERROR",
                    &msg,
                    json!({}),
                    &[],
                );
            }
        };
        let force = params
            .get("force")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let (_ocr_dir, cache_path) = trans_layout_cache_path(vp, paper_key, target_lang);

        // 0 ms cache fast-path: return parsed layout directly when all requested pages are cached.
        if !force && cache_path.is_file() {
            if let Ok(raw) = fs::read(&cache_path) {
                if let Ok(cached_val) = serde_json::from_slice::<Value>(&raw) {
                    if cache_covers_pages(&cached_val, requested_pages.as_deref()) {
                        return pf_ok(
                            "native.trans.layout",
                            json!({
                                "cached": true,
                                "paper_key": paper_key,
                                "target_lang": target_lang,
                                "cache_path": cache_path.to_string_lossy().into_owned(),
                                "layout": cached_val,
                            }),
                        );
                    }
                }
            }
        }

        let Some(_bin) = resolve_trans_binary() else {
            return pf_err(
                "native.trans.layout",
                "TRANS_UNAVAILABLE",
                "paperforge-trans binary not found",
                json!({
                    "available": false,
                    "paper_key": paper_key,
                    "target_lang": target_lang,
                    "cache_path": cache_path.to_string_lossy().into_owned(),
                }),
                &["Install paperforge-trans or set PAPERFORGE_TRANS_BIN."],
            );
        };

        // `paperforge-trans` does not expose a standalone `layout` subcommand;
        // layout caches are produced by `native.trans.start` (`paperforge-trans translate --layout-only`).
        pf_err(
            "native.trans.layout",
            "TRANS_LAYOUT_CACHE_MISS",
            "No cached translation layout found for this paper; `paperforge-trans` does not support a standalone `layout` subcommand.",
            json!({
                "cached": false,
                "available": true,
                "paper_key": paper_key,
                "target_lang": target_lang,
                "cache_path": cache_path.to_string_lossy().into_owned(),
                "requested_pages": requested_pages,
                "force": force,
            }),
            &["Run `native.trans.start` to generate the translation layout cache before requesting it."],
        )
    }

    /// Handle `native.trans.pdf`:
    /// `{ vault, paper_key, pdf_path?: "...", target_lang?: "zh", source_lang?: "en",
    ///    force?: false, provider?: "...", base_url?: "...", model?: "..." }`.
    pub fn handle_pdf(vault: Option<&Path>, params: &Value) -> Value {
        let started = Instant::now();
        let Some(vp) = vault else {
            return pf_err(
                "native.trans.pdf",
                "VALIDATION_ERROR",
                "native.trans.pdf requires 'vault'",
                json!({}),
                &[],
            );
        };
        let paper_key = params
            .get("paper_key")
            .or_else(|| params.get("key"))
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if !is_safe_segment(paper_key, 160) {
            return pf_err(
                "native.trans.pdf",
                "VALIDATION_ERROR",
                "invalid or missing 'paper_key'",
                json!({ "paper_key": paper_key }),
                &[],
            );
        }
        let default_lang = resolve_canonical_string(Some(vp), "trans_target_lang", "zh");
        let target_lang = params
            .get("target_lang")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&default_lang);
        if !is_safe_lang(target_lang) {
            return pf_err(
                "native.trans.pdf",
                "VALIDATION_ERROR",
                "invalid 'target_lang'",
                json!({ "target_lang": target_lang }),
                &[],
            );
        }
        let source_lang = params
            .get("source_lang")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("en");
        if !is_safe_lang(source_lang) {
            return pf_err(
                "native.trans.pdf",
                "VALIDATION_ERROR",
                "invalid 'source_lang'",
                json!({ "source_lang": source_lang }),
                &[],
            );
        }
        let force = params
            .get("force")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let (ocr_dir, canonical_path, candidates) =
            trans_pdf_cache_paths(vp, paper_key, target_lang);

        // <1ms cache fast-path: return existing translated PDF directly without spawning.
        if !force {
            if let Some((hit_path, size_bytes)) = find_cached_translated_pdf(&candidates) {
                return pf_ok(
                    "native.trans.pdf",
                    json!({
                        "cached": true,
                        "paper_key": paper_key,
                        "target_lang": target_lang,
                        "pdf_path": hit_path.to_string_lossy().into_owned(),
                        "size_bytes": size_bytes,
                        "elapsed_ms": started.elapsed().as_millis() as u64,
                    }),
                );
            }
        }

        let Some(bin) = resolve_trans_binary() else {
            return pf_err(
                "native.trans.pdf",
                "TRANS_UNAVAILABLE",
                "paperforge-trans binary not found",
                json!({
                    "available": false,
                    "paper_key": paper_key,
                    "target_lang": target_lang,
                    "pdf_path": canonical_path.to_string_lossy().into_owned(),
                }),
                &["Install paperforge-trans or set PAPERFORGE_TRANS_BIN."],
            );
        };

        let explicit_pdf = params.get("pdf_path").and_then(Value::as_str);
        let Some(source_pdf) = resolve_source_pdf_for_trans(vp, paper_key, explicit_pdf) else {
            return pf_err(
                "native.trans.pdf",
                "PDF_NOT_FOUND",
                "source PDF could not be resolved for paper",
                json!({
                    "paper_key": paper_key,
                    "target_lang": target_lang,
                }),
                &["Ensure the paper has a local PDF file or pass 'pdf_path'."],
            );
        };

        let work_dir = canonical_path
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .join(format!(".work_trans_{target_lang}_{}", std::process::id()));
        if work_dir.exists() {
            let _ = fs::remove_dir_all(&work_dir);
        }
        if let Err(e) = fs::create_dir_all(&work_dir) {
            return pf_err(
                "native.trans.pdf",
                "TRANS_IO_FAILED",
                &format!("failed to create translation work dir: {e}"),
                json!({ "work_dir": work_dir.to_string_lossy().into_owned() }),
                &[],
            );
        }

        let mut cmd = Command::new(&bin);
        cmd.arg("translate").arg(&source_pdf);
        if let Some(bundle_dir) = crate::ocr_artifact::resolve_trans_ready_bundle_dir(&ocr_dir) {
            cmd.arg("-b").arg(bundle_dir);
        }
        if let Some(ocr_rs_bin) = crate::sdk_bridge::resolve_standalone_ocr_rs_bin() {
            cmd.env("PAPERFORGE_OCR_BIN", &ocr_rs_bin);
            inject_ocr_companion_env(&mut cmd, &ocr_rs_bin);
        }
        cmd.arg("-o")
            .arg(&work_dir)
            .arg("--from")
            .arg(source_lang)
            .arg("--to")
            .arg(target_lang)
            .arg("--no-preview");

        let cfg_provider = resolve_canonical_string(Some(vp), "trans_provider", "deepseek");
        let cfg_base_url =
            resolve_canonical_string(Some(vp), "trans_base_url", "https://api.deepseek.com/v1");
        let cfg_model = resolve_canonical_string(Some(vp), "trans_model", "deepseek-chat");
        let cfg_font_preset =
            resolve_canonical_string(Some(vp), "trans_font_preset", "medium_serif");

        let effective_provider = params
            .get("provider")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&cfg_provider);
        let effective_base_url = params
            .get("base_url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&cfg_base_url);
        let effective_model = params
            .get("model")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&cfg_model);
        let effective_font_preset = params
            .get("font_preset")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| is_valid_trans_font_preset(s))
            .unwrap_or(if is_valid_trans_font_preset(&cfg_font_preset) {
                &cfg_font_preset
            } else {
                "medium_serif"
            });

        let mapped_provider = map_trans_cli_provider(effective_provider, Some(effective_base_url));
        let keyless = is_trans_provider_keyless(effective_provider, effective_base_url);
        cmd.arg("--provider").arg(mapped_provider);
        if !effective_base_url.is_empty() {
            cmd.arg("--base-url").arg(effective_base_url);
        }
        if !effective_model.is_empty() {
            cmd.arg("--model").arg(effective_model);
        }
        cmd.arg("--font-preset").arg(effective_font_preset);

        cmd.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        // Pass API keys exclusively via env (never argv).
        // Do not leak a stored cloud key to keyless Ollama endpoints.
        if keyless && mapped_provider == "ollama" {
            // Ollama requires no API key.
        } else if let Some(api_key) = resolve_trans_api_key() {
            cmd.env("PAPERFORGE_TRANS_API_KEY", &api_key);
            cmd.env("OPENAI_API_KEY", api_key);
        } else if keyless && mapped_provider == "openai" {
            // Custom loopback OpenAI-compatible servers (e.g. vLLM / LM Studio) accept dummy keys.
            cmd.env("PAPERFORGE_TRANS_API_KEY", "ollama");
            cmd.env("OPENAI_API_KEY", "ollama");
        }
        if mapped_provider == "ollama" || is_loopback_base_url(effective_base_url) {
            for proxy_var in [
                "HTTP_PROXY",
                "HTTPS_PROXY",
                "ALL_PROXY",
                "http_proxy",
                "https_proxy",
                "all_proxy",
            ] {
                cmd.env_remove(proxy_var);
            }
            cmd.env("NO_PROXY", "127.0.0.1,localhost,::1");
            cmd.env("no_proxy", "127.0.0.1,localhost,::1");
        }
        inject_trans_companion_env(&mut cmd, &bin);
        cmd.env("PAPERFORGE_TRANS_NO_PROMPT", "1");
        configure_worker_command(&mut cmd);

        let trans_pdf_timeout = resolve_timeout_with_env_ms(
            "PAPERFORGE_TRANS_PDF_TIMEOUT_MS",
            Duration::from_secs(1800),
        );
        let (status, _stdout_bytes, stderr_bytes) =
            match run_command_with_timeout(&mut cmd, trans_pdf_timeout) {
                Ok(BoundedCommandResult::Exited {
                    status,
                    stdout,
                    stderr,
                }) => (status, stdout, stderr),
                Ok(BoundedCommandResult::TimedOut { .. }) => {
                    let _ = fs::remove_dir_all(&work_dir);
                    return pf_err(
                        "native.trans.pdf",
                        "TRANS_TIMEOUT",
                        "paperforge-trans timed out while translating PDF",
                        json!({ "paper_key": paper_key, "target_lang": target_lang }),
                        &[],
                    );
                }
                Err(e) => {
                    let _ = fs::remove_dir_all(&work_dir);
                    return pf_err(
                        "native.trans.pdf",
                        "TRANS_SPAWN_FAILED",
                        &format!("failed to invoke paperforge-trans: {e}"),
                        json!({ "program": bin.to_string_lossy().into_owned() }),
                        &[],
                    );
                }
            };

        if !status.success() {
            let _ = fs::remove_dir_all(&work_dir);
            let rc = status.code().unwrap_or(1);
            let reason = summarize_stderr(&stderr_bytes, rc);
            return pf_err(
                "native.trans.pdf",
                "TRANS_PDF_FAILED",
                &reason,
                json!({
                    "exit_code": rc,
                    "paper_key": paper_key,
                    "target_lang": target_lang,
                }),
                &[],
            );
        }

        let Some(produced) = locate_translated_output_pdf(&work_dir, target_lang) else {
            let _ = fs::remove_dir_all(&work_dir);
            return pf_err(
                "native.trans.pdf",
                "TRANS_OUTPUT_MISSING",
                "paperforge-trans exited 0 but no translated PDF was found in work directory",
                json!({
                    "paper_key": paper_key,
                    "target_lang": target_lang,
                }),
                &[],
            );
        };

        let size_bytes = match move_or_copy_pdf(&produced, &canonical_path) {
            Ok(n) if n > 100 => n,
            Ok(n) => {
                let _ = fs::remove_file(&canonical_path);
                let _ = fs::remove_dir_all(&work_dir);
                return pf_err(
                    "native.trans.pdf",
                    "TRANS_OUTPUT_INVALID",
                    &format!("translated PDF output is too small ({n} bytes)"),
                    json!({
                        "paper_key": paper_key,
                        "target_lang": target_lang,
                        "size_bytes": n,
                    }),
                    &[],
                );
            }
            Err(e) => {
                let _ = fs::remove_dir_all(&work_dir);
                return pf_err(
                    "native.trans.pdf",
                    "TRANS_IO_FAILED",
                    &format!("failed to persist translated PDF: {e}"),
                    json!({
                        "paper_key": paper_key,
                        "target_lang": target_lang,
                        "pdf_path": canonical_path.to_string_lossy().into_owned(),
                    }),
                    &[],
                );
            }
        };
        let _ = fs::remove_dir_all(&work_dir);

        pf_ok(
            "native.trans.pdf",
            json!({
                "cached": false,
                "paper_key": paper_key,
                "target_lang": target_lang,
                "pdf_path": canonical_path.to_string_lossy().into_owned(),
                "size_bytes": size_bytes,
                "elapsed_ms": started.elapsed().as_millis() as u64,
            }),
        )
    }

    /// Zero-spawn `<1ms` per-paper translation status probe for `native.trans.paper_status`.
    /// Inputs: `{ vault, paper_key, pdf_path?: "...", target_lang?: "zh" }`.
    pub fn handle_paper_status(
        daemon: &NativeControlDaemon,
        vault: Option<&Path>,
        params: &Value,
    ) -> Value {
        let Some(vp) = vault else {
            return pf_err(
                "native.trans.paper_status",
                "VALIDATION_ERROR",
                "native.trans.paper_status requires 'vault'",
                json!({}),
                &[],
            );
        };
        let paper_key = params
            .get("paper_key")
            .or_else(|| params.get("key"))
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if !is_safe_segment(paper_key, 160) {
            return pf_err(
                "native.trans.paper_status",
                "VALIDATION_ERROR",
                "invalid or missing 'paper_key'",
                json!({ "paper_key": paper_key }),
                &[],
            );
        }
        let default_lang = resolve_canonical_string(Some(vp), "trans_target_lang", "zh");
        let target_lang = params
            .get("target_lang")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&default_lang);
        if !is_safe_lang(target_lang) {
            return pf_err(
                "native.trans.paper_status",
                "VALIDATION_ERROR",
                "invalid 'target_lang'",
                json!({ "target_lang": target_lang }),
                &[],
            );
        }

        let (ocr_dir, canonical_cache, cache_candidates) =
            trans_cache_json_paths(vp, paper_key, target_lang);
        let cfg_provider = resolve_canonical_string(Some(vp), "trans_provider", "deepseek");
        let cfg_base_url =
            resolve_canonical_string(Some(vp), "trans_base_url", "https://api.deepseek.com/v1");
        let effective_provider = params
            .get("provider")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&cfg_provider);
        let effective_base_url = params
            .get("base_url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&cfg_base_url);
        let keyless = is_trans_provider_keyless(effective_provider, effective_base_url);
        let has_trans_bin = resolve_trans_binary().is_some();
        let has_api_key = keyless || resolve_trans_api_key().is_some();
        let has_ocr_bundle = crate::ocr_artifact::resolve_trans_bundle_dir(&ocr_dir).is_some();
        let page_count = read_ocr_page_count(&ocr_dir);
        let disk_cache = find_cached_trans_json(&cache_candidates);
        let job_opt = daemon.find_translate_job(vp, paper_key, target_lang);

        let mut status = "none";
        let mut cache_path = canonical_cache.clone();
        let mut cache_bytes: u64 = 0;
        let mut job_id: Value = Value::Null;
        let mut progress_pct: Value = Value::Null;
        let mut stage: Value = Value::Null;
        let mut error: Value = Value::Null;
        let mut ocr_bundle_missing = false;
        let mut cache_incomplete = false;
        let mut missing_units: u64 = 0;
        let mut tasks_hit: u64 = 0;
        let mut tasks_total: u64 = 0;

        let mut cache_mtime = 0.0f64;
        if let Some((ref hit_path, bytes, mtime)) = disk_cache {
            cache_path = hit_path.clone();
            cache_bytes = bytes;
            cache_mtime = mtime;
        }

        let active_job_status = job_opt
            .as_ref()
            .and_then(|j| j.get("status").and_then(Value::as_str));

        if matches!(active_job_status, Some("queued" | "running" | "cancelling")) {
            let job = job_opt.as_ref().unwrap();
            status = if active_job_status == Some("queued") {
                "queued"
            } else {
                "translating"
            };
            job_id = job.get("job_id").cloned().unwrap_or(Value::Null);
            progress_pct = job.get("current").cloned().unwrap_or(json!(0));
            stage = job.get("phase").cloned().unwrap_or(Value::Null);
        } else if active_job_status == Some("failed") && {
            let finished = job_opt
                .as_ref()
                .and_then(|j| j.get("finished_at").and_then(Value::as_f64))
                .unwrap_or(0.0);
            disk_cache.is_none() || finished > cache_mtime
        } {
            let job = job_opt.as_ref().unwrap();
            status = "failed";
            job_id = job.get("job_id").cloned().unwrap_or(Value::Null);
            stage = job.get("phase").cloned().unwrap_or(Value::Null);
            error = job.get("error").cloned().unwrap_or(Value::Null);
        } else if let Some((ref hit_path, _, _)) = disk_cache {
            let cache_json = fs::read(hit_path)
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
            if let Some(ref cj) = cache_json {
                let explicit_incomplete =
                    cj.get("complete").and_then(Value::as_bool) == Some(false);
                let cj_missing = cj.get("missing_units").and_then(Value::as_u64).unwrap_or(0);
                let cj_hit = cj
                    .get("tasks_hit")
                    .or_else(|| cj.get("units_done"))
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let cj_total = cj
                    .get("tasks_total")
                    .or_else(|| cj.get("units_total"))
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let entries_empty = cj
                    .get("entries")
                    .and_then(Value::as_object)
                    .is_some_and(|m| m.is_empty());
                tasks_hit = cj_hit;
                tasks_total = cj_total;
                missing_units = if cj_missing > 0 {
                    cj_missing
                } else if cj_total > cj_hit {
                    cj_total - cj_hit
                } else {
                    0
                };
                if explicit_incomplete
                    || (cj_total > 0 && cj_hit < cj_total)
                    || cj_missing > 0
                    || entries_empty
                {
                    cache_incomplete = true;
                }
            }

            if !has_ocr_bundle {
                // Never report `status = "done"` when `native.trans.render` would fail
                // with `OCR_BUNDLE_MISSING` (PF-P1-21).
                status = "stale";
                ocr_bundle_missing = true;
                error = json!("OCR bundle missing for cached translation; re-run translation or OCR before rendering.");
            } else if cache_incomplete {
                status = "stale";
                error = json!("Translation cache is incomplete; resume translation to finish remaining units.");
            } else {
                status = "done";
                let cached_sha = cache_json
                    .as_ref()
                    .and_then(|v| {
                        v.get("source_pdf_sha256")
                            .and_then(Value::as_str)
                            .map(|s| s.trim().to_string())
                    })
                    .filter(|s| !s.is_empty());
                if let Some(expected_sha) = cached_sha {
                    let explicit_pdf = params.get("pdf_path").and_then(Value::as_str);
                    if let Some(source_pdf) =
                        resolve_source_pdf_for_trans(vp, paper_key, explicit_pdf)
                    {
                        if let Some(actual_sha) = crate::board_ops::stream_sha256_hex(&source_pdf) {
                            if !actual_sha.eq_ignore_ascii_case(&expected_sha) {
                                status = "stale";
                            }
                        }
                    }
                }
            }
        }

        pf_ok(
            "native.trans.paper_status",
            json!({
                "status": status,
                "paper_key": paper_key,
                "target_lang": target_lang,
                "cache_path": cache_path.to_string_lossy().into_owned(),
                "cache_bytes": cache_bytes,
                "has_trans_bin": has_trans_bin,
                "has_api_key": has_api_key,
                "has_ocr_bundle": has_ocr_bundle,
                "ocr_bundle_missing": ocr_bundle_missing,
                "cache_incomplete": cache_incomplete,
                "missing_units": missing_units,
                "tasks_hit": tasks_hit,
                "tasks_total": tasks_total,
                "keyless": keyless,
                "page_count": page_count,
                "job_id": job_id,
                "progress_pct": progress_pct,
                "stage": stage,
                "error": error,
            }),
        )
    }

    /// Submit a supervised background `"translate"` job via `supervisor.rs`.
    /// Inputs: `{ vault, paper_key, pdf_path?: "...", target_lang?: "zh",
    ///            source_lang?: "en", force?: false, provider?: "...", base_url?: "...", model?: "..." }`.
    pub fn handle_start(
        daemon: &NativeControlDaemon,
        vault: Option<&Path>,
        params: &Value,
    ) -> Value {
        let Some(vp) = vault else {
            return pf_err(
                "native.trans.start",
                "VALIDATION_ERROR",
                "native.trans.start requires 'vault'",
                json!({}),
                &[],
            );
        };
        let paper_key = params
            .get("paper_key")
            .or_else(|| params.get("key"))
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if !is_safe_segment(paper_key, 160) {
            return pf_err(
                "native.trans.start",
                "VALIDATION_ERROR",
                "invalid or missing 'paper_key'",
                json!({ "paper_key": paper_key }),
                &[],
            );
        }
        let default_lang = resolve_canonical_string(Some(vp), "trans_target_lang", "zh");
        let target_lang = params
            .get("target_lang")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&default_lang);
        if !is_safe_lang(target_lang) {
            return pf_err(
                "native.trans.start",
                "VALIDATION_ERROR",
                "invalid 'target_lang'",
                json!({ "target_lang": target_lang }),
                &[],
            );
        }
        let source_lang = params
            .get("source_lang")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("en");
        if !is_safe_lang(source_lang) {
            return pf_err(
                "native.trans.start",
                "VALIDATION_ERROR",
                "invalid 'source_lang'",
                json!({ "source_lang": source_lang }),
                &[],
            );
        }
        let force = params
            .get("force")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let Some(bin) = resolve_trans_binary() else {
            return pf_err(
                "native.trans.start",
                "TRANS_UNAVAILABLE",
                "paperforge-trans binary not found",
                json!({
                    "available": false,
                    "paper_key": paper_key,
                    "target_lang": target_lang,
                }),
                &["Install paperforge-trans or set PAPERFORGE_TRANS_BIN."],
            );
        };

        let explicit_pdf = params.get("pdf_path").and_then(Value::as_str);
        let Some(source_pdf) = resolve_source_pdf_for_trans(vp, paper_key, explicit_pdf) else {
            return pf_err(
                "native.trans.start",
                "PDF_NOT_FOUND",
                "source PDF could not be resolved for paper",
                json!({
                    "paper_key": paper_key,
                    "target_lang": target_lang,
                }),
                &["Ensure the paper has a local PDF file or pass 'pdf_path'."],
            );
        };

        let (ocr_dir, canonical_cache, _) = trans_cache_json_paths(vp, paper_key, target_lang);
        let cfg_provider = resolve_canonical_string(Some(vp), "trans_provider", "deepseek");
        let cfg_base_url =
            resolve_canonical_string(Some(vp), "trans_base_url", "https://api.deepseek.com/v1");
        let cfg_model = resolve_canonical_string(Some(vp), "trans_model", "deepseek-chat");
        let cfg_font_preset =
            resolve_canonical_string(Some(vp), "trans_font_preset", "medium_serif");

        let provider = params
            .get("provider")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| (!cfg_provider.is_empty()).then_some(cfg_provider));
        let base_url = params
            .get("base_url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| (!cfg_base_url.is_empty()).then_some(cfg_base_url));
        let model = params
            .get("model")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| (!cfg_model.is_empty()).then_some(cfg_model));
        let font_preset = params
            .get("font_preset")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| is_valid_trans_font_preset(s))
            .map(ToOwned::to_owned)
            .or_else(|| {
                is_valid_trans_font_preset(&cfg_font_preset)
                    .then_some(cfg_font_preset)
                    .or_else(|| Some("medium_serif".to_string()))
            });

        let submit = daemon.submit_translate_job(TranslateJobParams {
            vault: vp.to_path_buf(),
            paper_key: paper_key.to_string(),
            target_lang: target_lang.to_string(),
            source_lang: source_lang.to_string(),
            source_pdf,
            ocr_dir: Some(ocr_dir),
            cache_path: canonical_cache,
            bin_path: bin,
            force,
            provider,
            base_url,
            model,
            font_preset,
        });

        if submit.get("accepted").and_then(Value::as_bool) != Some(true) {
            let reason = submit
                .get("reason")
                .and_then(Value::as_str)
                .unwrap_or("TRANS_START_REJECTED")
                .to_string();
            let msg = submit
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("failed to submit translate job")
                .to_string();
            return pf_err("native.trans.start", &reason, &msg, submit, &[]);
        }

        let job_id = submit
            .get("job_id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let coalesced = submit
            .get("coalesced")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let status = match submit.get("status").and_then(Value::as_str) {
            Some("translating" | "running" | "cancelling") => "translating",
            _ => "queued",
        };
        pf_ok(
            "native.trans.start",
            json!({
                "job_id": job_id,
                "status": status,
                "coalesced": coalesced,
                "paper_key": paper_key,
                "target_lang": target_lang,
            }),
        )
    }

    /// Pure in-RAM translated PDF render (`native.trans.render`).
    /// Never calls an LLM API and writes zero files to disk.
    /// Inputs: `{ vault, paper_key, pdf_path?: "...", target_lang?: "zh", source_lang?: "en" }`.
    pub fn handle_render(vault: Option<&Path>, params: &Value) -> Value {
        let started = Instant::now();
        let Some(vp) = vault else {
            return pf_err(
                "native.trans.render",
                "VALIDATION_ERROR",
                "native.trans.render requires 'vault'",
                json!({}),
                &[],
            );
        };
        let paper_key = params
            .get("paper_key")
            .or_else(|| params.get("key"))
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if !is_safe_segment(paper_key, 160) {
            return pf_err(
                "native.trans.render",
                "VALIDATION_ERROR",
                "invalid or missing 'paper_key'",
                json!({ "paper_key": paper_key }),
                &[],
            );
        }
        let default_lang = resolve_canonical_string(Some(vp), "trans_target_lang", "zh");
        let target_lang = params
            .get("target_lang")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&default_lang);
        if !is_safe_lang(target_lang) {
            return pf_err(
                "native.trans.render",
                "VALIDATION_ERROR",
                "invalid 'target_lang'",
                json!({ "target_lang": target_lang }),
                &[],
            );
        }
        let source_lang = params
            .get("source_lang")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("en");
        if !is_safe_lang(source_lang) {
            return pf_err(
                "native.trans.render",
                "VALIDATION_ERROR",
                "invalid 'source_lang'",
                json!({ "source_lang": source_lang }),
                &[],
            );
        }

        let (ocr_dir, _, cache_candidates) = trans_cache_json_paths(vp, paper_key, target_lang);
        let Some((cache_path, cache_bytes, _)) = find_cached_trans_json(&cache_candidates) else {
            // Backward-compat: serve an already-existing legacy translated.<lang>.pdf in memory.
            let (_, _, pdf_candidates) = trans_pdf_cache_paths(vp, paper_key, target_lang);
            if let Some((legacy_pdf, _)) = find_cached_translated_pdf(&pdf_candidates) {
                if let Ok(pdf_bytes) = fs::read(&legacy_pdf) {
                    if pdf_bytes.starts_with(b"%PDF-") {
                        let pdf_len = pdf_bytes.len();
                        let b64 = crate::pdf_render_ops::encode_base64(&pdf_bytes);
                        return pf_ok(
                            "native.trans.render",
                            json!({
                                "paper_key": paper_key,
                                "target_lang": target_lang,
                                "pdf_base64": b64,
                                "bytes": pdf_len,
                                "cache_bytes": 0,
                                "elapsed_ms": started.elapsed().as_millis() as u64,
                                "source": "legacy_pdf_cache",
                            }),
                        );
                    }
                }
            }
            return pf_err(
                "native.trans.render",
                "trans.not_translated",
                "No translation cache found for this paper",
                json!({
                    "status": "none",
                    "paper_key": paper_key,
                    "target_lang": target_lang,
                }),
                &["Call native.trans.start to translate this paper first."],
            );
        };

        let Some(bin) = resolve_trans_binary() else {
            return pf_err(
                "native.trans.render",
                "TRANS_UNAVAILABLE",
                "paperforge-trans binary not found",
                json!({
                    "available": false,
                    "paper_key": paper_key,
                    "target_lang": target_lang,
                }),
                &["Install paperforge-trans or set PAPERFORGE_TRANS_BIN."],
            );
        };

        let explicit_pdf = params.get("pdf_path").and_then(Value::as_str);
        let Some(source_pdf) = resolve_source_pdf_for_trans(vp, paper_key, explicit_pdf) else {
            return pf_err(
                "native.trans.render",
                "PDF_NOT_FOUND",
                "source PDF could not be resolved for paper",
                json!({
                    "paper_key": paper_key,
                    "target_lang": target_lang,
                }),
                &["Ensure the paper has a local PDF file or pass 'pdf_path'."],
            );
        };

        let Some(bundle_dir) = crate::ocr_artifact::resolve_trans_bundle_dir(&ocr_dir) else {
            return pf_err(
                "native.trans.render",
                "OCR_BUNDLE_MISSING",
                "OCR bundle directory is missing for in-memory render",
                json!({
                    "paper_key": paper_key,
                    "target_lang": target_lang,
                    "ocr_dir": ocr_dir.to_string_lossy().into_owned(),
                }),
                &["Run OCR for this paper before rendering the translated PDF."],
            );
        };

        let cfg_font_preset =
            resolve_canonical_string(Some(vp), "trans_font_preset", "medium_serif");
        let effective_font_preset = params
            .get("font_preset")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| is_valid_trans_font_preset(s))
            .unwrap_or(if is_valid_trans_font_preset(&cfg_font_preset) {
                &cfg_font_preset
            } else {
                "medium_serif"
            });

        let mut cmd = Command::new(&bin);
        cmd.arg("render")
            .arg(&source_pdf)
            .arg("-b")
            .arg(&bundle_dir)
            .arg("--cache")
            .arg(&cache_path)
            .arg("--from")
            .arg(source_lang)
            .arg("--to")
            .arg(target_lang)
            .arg("--font-preset")
            .arg(effective_font_preset);
        if let Some(provider) = params
            .get("provider")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            cmd.arg("--provider").arg(map_trans_cli_provider(
                provider,
                params.get("base_url").and_then(Value::as_str),
            ));
        }
        if let Some(model) = params
            .get("model")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            cmd.arg("--model").arg(model);
        }
        cmd.arg("--stdout")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        inject_trans_companion_env(&mut cmd, &bin);
        configure_worker_command(&mut cmd);

        let trans_render_timeout = resolve_timeout_with_env_ms(
            "PAPERFORGE_TRANS_RENDER_TIMEOUT_MS",
            Duration::from_secs(300),
        );
        let output = match run_command_with_timeout(&mut cmd, trans_render_timeout) {
            Ok(BoundedCommandResult::Exited {
                status,
                stdout,
                stderr,
            }) => std::process::Output {
                status,
                stdout,
                stderr,
            },
            Ok(BoundedCommandResult::TimedOut { .. }) => {
                return pf_err(
                    "native.trans.render",
                    "TRANS_TIMEOUT",
                    "paperforge-trans render timed out",
                    json!({ "paper_key": paper_key, "target_lang": target_lang }),
                    &[],
                );
            }
            Err(e) => {
                return pf_err(
                    "native.trans.render",
                    "TRANS_SPAWN_FAILED",
                    &format!("failed to invoke paperforge-trans render: {e}"),
                    json!({ "program": bin.to_string_lossy().into_owned() }),
                    &[],
                );
            }
        };

        if !output.status.success() {
            let rc = output.status.code().unwrap_or(1);
            let reason = summarize_stderr(&output.stderr, rc);
            return pf_err(
                "native.trans.render",
                "TRANS_RENDER_FAILED",
                &reason,
                json!({
                    "exit_code": rc,
                    "paper_key": paper_key,
                    "target_lang": target_lang,
                }),
                &[],
            );
        }

        if !output.stdout.starts_with(b"%PDF-") {
            return pf_err(
                "native.trans.render",
                "TRANS_RENDER_INVALID",
                "paperforge-trans render did not emit valid PDF bytes on stdout",
                json!({
                    "paper_key": paper_key,
                    "target_lang": target_lang,
                    "bytes": output.stdout.len(),
                }),
                &[],
            );
        }

        let pdf_len = output.stdout.len();
        let b64 = crate::pdf_render_ops::encode_base64(&output.stdout);
        let cache_miss = parse_trans_render_cache_miss(&output.stderr);
        let (missing_units, tasks_hit, tasks_total, warning) = match cache_miss {
            Some((m, h, t, w)) => (m, h, t, Some(w)),
            None => (0, 0, 0, None),
        };
        pf_ok(
            "native.trans.render",
            json!({
                "paper_key": paper_key,
                "target_lang": target_lang,
                "pdf_base64": b64,
                "bytes": pdf_len,
                "cache_bytes": cache_bytes,
                "elapsed_ms": started.elapsed().as_millis() as u64,
                "source": "in_memory_render",
                "cache_incomplete": missing_units > 0,
                "missing_units": missing_units,
                "tasks_hit": tasks_hit,
                "tasks_total": tasks_total,
                "warning": warning,
            }),
        )
    }
}

/// Parse `paperforge-trans render` stderr line:
/// `warning: render cache missed 151 unit(s) (13/107 tasks hit); fell back to source text`
pub(crate) fn parse_trans_render_cache_miss(stderr: &[u8]) -> Option<(u64, u64, u64, String)> {
    let text = String::from_utf8_lossy(stderr);
    for line in text.lines() {
        let trimmed = line.trim();
        let Some(after_missed) = trimmed.split("render cache missed ").nth(1) else {
            continue;
        };
        let missing_units = after_missed
            .split_whitespace()
            .next()
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0);
        if missing_units == 0 {
            continue;
        }
        let mut tasks_hit = 0u64;
        let mut tasks_total = 0u64;
        for tok in after_missed.split_whitespace() {
            let clean = tok.trim_matches(|c: char| !c.is_ascii_digit() && c != '/');
            if let Some((h, t)) = clean.split_once('/') {
                if let (Ok(hv), Ok(tv)) = (h.parse::<u64>(), t.parse::<u64>()) {
                    tasks_hit = hv;
                    tasks_total = tv;
                    break;
                }
            }
        }
        return Some((missing_units, tasks_hit, tasks_total, trimmed.to_string()));
    }
    None
}

fn resolve_fetch_data_dir() -> Option<PathBuf> {
    env::var("PAPERFORGE_FETCH_DATA_DIR")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            #[cfg(windows)]
            let home = env::var("USERPROFILE").or_else(|_| env::var("HOME"));
            #[cfg(not(windows))]
            let home = env::var("HOME").or_else(|_| env::var("USERPROFILE"));
            home.ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .map(|h| PathBuf::from(h).join(".paperforge-fetch"))
        })
}

fn fetch_config_env_path(data_dir: &Path) -> PathBuf {
    data_dir.join("config.env")
}

fn read_config_env_map(path: &Path) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    let Ok(content) = fs::read_to_string(path) else {
        return map;
    };
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some((k, v)) = trimmed.split_once('=') {
            let key = k.trim();
            if key.is_empty() {
                continue;
            }
            let raw_val = v.trim();
            let val = if raw_val.len() >= 2
                && ((raw_val.starts_with('"') && raw_val.ends_with('"'))
                    || (raw_val.starts_with('\'') && raw_val.ends_with('\'')))
            {
                &raw_val[1..raw_val.len() - 1]
            } else {
                raw_val
            };
            map.insert(key.to_string(), val.to_string());
        }
    }
    map
}

fn write_config_env_updates(
    path: &Path,
    updates: &[(String, Option<String>)],
) -> std::io::Result<()> {
    let mut map = read_config_env_map(path);
    for (k, v_opt) in updates {
        match v_opt {
            Some(v) if !v.is_empty() => {
                map.insert(k.clone(), v.clone());
            }
            _ => {
                map.remove(k);
            }
        }
    }
    let mut out =
        String::from("# PaperForge-fetch non-secret preferences (never stores passwords)\n");
    for (k, v) in map {
        out.push_str(&format!("{k}={v}\n"));
    }
    atomic_write_bytes(path, out.as_bytes())
}

fn is_env_key_configured(cfg_map: &BTreeMap<String, String>, names: &[&str]) -> bool {
    names.iter().any(|name| {
        cfg_map
            .get(*name)
            .map(|v| !v.trim().is_empty())
            .unwrap_or(false)
            || env::var(name)
                .ok()
                .map(|v| !v.trim().is_empty())
                .unwrap_or(false)
    })
}

fn get_env_map_or_proc(cfg_map: &BTreeMap<String, String>, names: &[&str]) -> Option<String> {
    for name in names {
        if let Some(v) = cfg_map
            .get(*name)
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
        {
            return Some(v.to_string());
        }
        if let Ok(v) = env::var(name) {
            let trimmed = v.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

pub(crate) enum BoundedCommandResult {
    Exited {
        status: ExitStatus,
        stdout: Vec<u8>,
        stderr: Vec<u8>,
    },
    TimedOut,
}

fn resolve_timeout_with_env_ms(env_name: &str, default_dur: Duration) -> Duration {
    if let Ok(raw) = env::var(env_name) {
        if let Ok(ms) = raw.trim().parse::<u64>() {
            if ms >= 50 {
                return Duration::from_millis(ms);
            }
        }
    }
    default_dur
}

fn resolve_widget_lang(params: &Value) -> String {
    for key in ["lang", "widget_lang", "locale"] {
        if let Some(raw) = params.get(key).and_then(Value::as_str) {
            let clean = raw.trim().to_ascii_lowercase();
            if !clean.is_empty() {
                if clean.starts_with("en") {
                    return "en".to_string();
                }
                if clean.starts_with("zh") {
                    return "zh".to_string();
                }
                return clean;
            }
        }
    }
    if let Ok(raw) = env::var("PAPERFORGE_WIDGET_LANG") {
        let clean = raw.trim().to_ascii_lowercase();
        if !clean.is_empty() {
            return clean;
        }
    }
    for env_key in ["LC_ALL", "LANG"] {
        if let Ok(raw) = env::var(env_key) {
            let clean = raw.trim().to_ascii_lowercase();
            if clean.starts_with("zh") {
                return "zh".to_string();
            }
            if clean.starts_with("en") {
                return "en".to_string();
            }
        }
    }
    "zh".to_string()
}

const MAX_BOUNDED_STDOUT_BYTES: usize = 16 * 1024 * 1024;
const MAX_BOUNDED_STDERR_BYTES: usize = 512 * 1024;

fn read_bounded_to_eof<R: Read>(mut reader: R, limit: usize) -> Vec<u8> {
    let mut out = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                if out.len() < limit {
                    let take = (limit - out.len()).min(n);
                    out.extend_from_slice(&chunk[..take]);
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    out
}

/// Spawn `cmd` with piped stdout/stderr drained concurrently (bounded capture, drained to EOF)
/// and wait up to `timeout`.
/// If the deadline expires, terminates the entire child process tree and reaps the child
/// so no zombie or orphaned process remains.
pub(crate) fn run_command_with_timeout(
    cmd: &mut Command,
    timeout: Duration,
) -> std::io::Result<BoundedCommandResult> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let mut child = cmd.spawn()?;
    attach_child_to_job(&child);
    let pid = child.id();

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let stdout_handle = thread::spawn(move || {
        if let Some(p) = stdout_pipe {
            read_bounded_to_eof(p, MAX_BOUNDED_STDOUT_BYTES)
        } else {
            Vec::new()
        }
    });
    let stderr_handle = thread::spawn(move || {
        if let Some(p) = stderr_pipe {
            read_bounded_to_eof(p, MAX_BOUNDED_STDERR_BYTES)
        } else {
            Vec::new()
        }
    });

    let deadline = Instant::now() + timeout;
    loop {
        if let Some(status) = child.try_wait()? {
            let stdout = stdout_handle.join().unwrap_or_default();
            let stderr = stderr_handle.join().unwrap_or_default();
            return Ok(BoundedCommandResult::Exited {
                status,
                stdout,
                stderr,
            });
        }
        if Instant::now() >= deadline {
            kill_pid_tree(pid);
            let _ = child.kill();
            let _ = child.wait();
            let _ = stdout_handle.join();
            let _ = stderr_handle.join();
            return Ok(BoundedCommandResult::TimedOut);
        }
        thread::sleep(Duration::from_millis(25));
    }
}

fn json_session_entry_active(entry: &Value, now_secs: u64) -> bool {
    let Some(obj) = entry.as_object() else {
        return false;
    };
    if obj.is_empty() {
        return false;
    }
    if obj.get("expired").and_then(Value::as_bool) == Some(true)
        || obj.get("webvpn_expired").and_then(Value::as_bool) == Some(true)
        || obj.get("valid").and_then(Value::as_bool) == Some(false)
        || obj.get("session_valid").and_then(Value::as_bool) == Some(false)
        || obj.get("webvpn_valid").and_then(Value::as_bool) == Some(false)
    {
        return false;
    }
    for ts_key in ["expires_at", "expiry", "expires_at_unix", "expired_at"] {
        if let Some(ts) = obj.get(ts_key).and_then(Value::as_u64) {
            if ts > 0 && ts <= now_secs {
                return false;
            }
        }
    }
    if let Some(cookies) = obj.get("cookies").and_then(Value::as_array) {
        if cookies.is_empty() {
            return false;
        }
    }
    true
}

fn evaluate_session_metadata_json(val: &Value, now_secs: u64) -> bool {
    match val {
        Value::Array(arr) => arr.iter().any(|e| json_session_entry_active(e, now_secs)),
        Value::Object(map) => {
            if map.is_empty() {
                return false;
            }
            if map.get("expired").and_then(Value::as_bool) == Some(true)
                || map.get("webvpn_expired").and_then(Value::as_bool) == Some(true)
                || map.get("valid").and_then(Value::as_bool) == Some(false)
                || map.get("session_valid").and_then(Value::as_bool) == Some(false)
                || map.get("chrome_session_ready").and_then(Value::as_bool) == Some(false)
            {
                return false;
            }
            if let Some(sessions) = map.get("sessions") {
                return match sessions {
                    Value::Array(arr) => arr.iter().any(|e| json_session_entry_active(e, now_secs)),
                    Value::Object(m) => {
                        !m.is_empty() && m.values().any(|e| json_session_entry_active(e, now_secs))
                    }
                    _ => false,
                };
            }
            if let Some(cookies) = map.get("cookies").and_then(Value::as_array) {
                return !cookies.is_empty();
            }
            if map.get("valid").and_then(Value::as_bool) == Some(true)
                || map.get("session_valid").and_then(Value::as_bool) == Some(true)
                || map.get("webvpn_valid").and_then(Value::as_bool) == Some(true)
                || map.get("chrome_session_ready").and_then(Value::as_bool) == Some(true)
            {
                return true;
            }
            // Map of domain/publisher -> session object
            if map.values().all(Value::is_object) {
                return map
                    .values()
                    .any(|e| json_session_entry_active(e, now_secs));
            }
            json_session_entry_active(val, now_secs)
        }
        _ => false,
    }
}

fn has_initialized_chrome_profile(profile_dir: &Path) -> bool {
    if !profile_dir.is_dir() {
        return false;
    }
    let markers = [
        profile_dir.join("Default").join("Cookies"),
        profile_dir.join("Default").join("Network").join("Cookies"),
        profile_dir.join("Cookies"),
        profile_dir.join("Default").join("Preferences"),
        profile_dir.join("Local State"),
    ];
    markers
        .iter()
        .any(|p| fs::metadata(p).map(|m| m.is_file() && m.len() > 0).unwrap_or(false))
}

fn detect_chrome_session_ready_in_dir(dir: &Path) -> bool {
    if !dir.is_dir() {
        return false;
    }
    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);

    let mut saw_json_metadata = false;
    let mut json_metadata_ready = false;
    for name in ["session_vault.json", "session-vault.json", "sessions.json"] {
        let p = dir.join(name);
        if p.is_file() {
            saw_json_metadata = true;
            if let Ok(raw) = fs::read_to_string(&p) {
                if let Ok(parsed) = serde_json::from_str::<Value>(&raw) {
                    if evaluate_session_metadata_json(&parsed, now_secs) {
                        json_metadata_ready = true;
                    }
                }
            }
        }
    }
    if saw_json_metadata {
        return json_metadata_ready;
    }

    let dpapi = dir.join("session_vault.dpapi");
    if fs::metadata(&dpapi)
        .map(|m| m.is_file() && m.len() > 0)
        .unwrap_or(false)
    {
        return true;
    }

    has_initialized_chrome_profile(&dir.join("browser_profile"))
        || has_initialized_chrome_profile(&dir.join("browser-profile"))
}

fn detect_chrome_session_ready() -> bool {
    let Some(dir) = resolve_fetch_data_dir() else {
        return false;
    };
    detect_chrome_session_ready_in_dir(&dir)
}

/// Process-lifetime cache of raw `paperforge-fetch schools --json` presets.
static SCHOOLS_CACHE: Mutex<Option<Vec<Value>>> = Mutex::new(None);

fn project_school_entry(raw: &Value) -> Value {
    json!({
        "id": raw.get("id").cloned().unwrap_or(Value::Null),
        "name": raw.get("name").cloned().unwrap_or(Value::Null),
        "chinese_name": raw.get("chinese_name").cloned().unwrap_or(Value::Null),
        "kind": raw.get("kind").cloned().unwrap_or(Value::Null),
        "webvpn_base": raw.get("webvpn_base").cloned().unwrap_or(Value::Null),
        "aliases": raw.get("aliases").cloned().unwrap_or_else(|| json!([])),
    })
}

fn load_raw_school_presets(refresh: bool) -> Result<(Vec<Value>, bool), Value> {
    if !refresh {
        let guard = SCHOOLS_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(ref cached) = *guard {
            return Ok((cached.clone(), true));
        }
    }
    let Some(bin) = resolve_fetch_binary() else {
        return Err(pf_err(
            "native.fetch.schools",
            "FETCH_UNAVAILABLE",
            "paperforge-fetch binary not found",
            json!({ "available": false }),
            &["Install paperforge-fetch or set PAPERFORGE_FETCH_BIN."],
        ));
    };
    let mut cmd = Command::new(&bin);
    let _iso_cwd = IsolatedTempCwd::new("schools");
    if let Some(ref iso) = _iso_cwd {
        cmd.current_dir(iso.path());
    }
    cmd.arg("schools")
        .arg("--json")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    configure_worker_command(&mut cmd);

    let timeout = resolve_timeout_with_env_ms(
        "PAPERFORGE_FETCH_SCHOOLS_TIMEOUT_MS",
        Duration::from_secs(20),
    );
    let (status, stdout, stderr) = match run_command_with_timeout(&mut cmd, timeout) {
        Ok(BoundedCommandResult::Exited {
            status,
            stdout,
            stderr,
        }) => (status, stdout, stderr),
        Ok(BoundedCommandResult::TimedOut) => {
            return Err(pf_err(
                "native.fetch.schools",
                "TIMEOUT",
                &format!("paperforge-fetch schools timed out after {}s", timeout.as_secs().max(1)),
                json!({ "timeout_ms": timeout.as_millis() as u64 }),
                &[],
            ));
        }
        Err(e) => {
            return Err(pf_err(
                "native.fetch.schools",
                "FETCH_SPAWN_FAILED",
                &format!("failed to invoke paperforge-fetch schools: {e}"),
                json!({ "program": bin.to_string_lossy().into_owned() }),
                &[],
            ));
        }
    };
    if !status.success() {
        let rc = status.code().unwrap_or(1);
        return Err(pf_err(
            "native.fetch.schools",
            "FETCH_SCHOOLS_FAILED",
            &summarize_stderr(&stderr, rc),
            json!({ "exit_code": rc }),
            &[],
        ));
    }
    let parsed = parse_json_stdout(&stdout).unwrap_or_else(|| json!([]));
    let list = parsed
        .as_array()
        .cloned()
        .or_else(|| parsed.get("schools").and_then(Value::as_array).cloned())
        .unwrap_or_default();
    {
        let mut guard = SCHOOLS_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some(list.clone());
    }
    Ok((list, false))
}

struct IsolatedTempCwd(PathBuf);

impl IsolatedTempCwd {
    fn new(tag: &str) -> Option<Self> {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = env::temp_dir().join(format!("pf_fetch_{tag}_{}_{nanos}", std::process::id()));
        fs::create_dir_all(&dir).ok()?;
        Some(Self(dir))
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for IsolatedTempCwd {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn resolve_fetch_output_dir(vault: Option<&Path>, params: &Value) -> PathBuf {
    if let Some(explicit) = params
        .get("output_dir")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return PathBuf::from(explicit);
    }
    if let Some(vp) = vault {
        return crate::query_ops::resolve_engine_dir(vp).join("fetch-out");
    }
    if let Some(data_dir) = resolve_fetch_data_dir() {
        return data_dir.join("out");
    }
    env::temp_dir().join("paperforge-fetch-out")
}

enum DetachedLoginOutcome {
    Launched(u32),
    FailedEarly { exit_code: i32, stderr: String },
}

fn spawn_detached_fetch_login(
    bin: &Path,
    args: &[String],
) -> std::io::Result<DetachedLoginOutcome> {
    let mut cmd = Command::new(bin);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        cmd.creation_flags(CREATE_NEW_PROCESS_GROUP | DETACHED_PROCESS);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = cmd.spawn()?;
    let pid = child.id();
    let stderr_pipe = child.stderr.take();
    let stderr_buf = std::sync::Arc::new(Mutex::new(Vec::<u8>::new()));
    let stderr_buf_bg = std::sync::Arc::clone(&stderr_buf);
    let reader = std::thread::spawn(move || {
        if let Some(mut pipe) = stderr_pipe {
            use std::io::Read;
            let mut chunk = [0u8; 1024];
            loop {
                match pipe.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let mut guard = stderr_buf_bg.lock().unwrap_or_else(|e| e.into_inner());
                        if guard.len() < 8192 {
                            let take = n.min(8192 - guard.len());
                            guard.extend_from_slice(&chunk[..take]);
                        }
                    }
                }
            }
        }
    });

    let deadline = std::time::Instant::now() + Duration::from_millis(300);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let _ = reader.join();
                if status.success() {
                    return Ok(DetachedLoginOutcome::Launched(pid));
                }
                let rc = status.code().unwrap_or(1);
                let raw = stderr_buf.lock().unwrap_or_else(|e| e.into_inner()).clone();
                let stderr = summarize_stderr(&raw, rc);
                return Ok(DetachedLoginOutcome::FailedEarly {
                    exit_code: rc,
                    stderr,
                });
            }
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    std::thread::spawn(move || {
                        let _ = child.wait();
                        let _ = reader.join();
                    });
                    return Ok(DetachedLoginOutcome::Launched(pid));
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(_) => {
                return Ok(DetachedLoginOutcome::Launched(pid));
            }
        }
    }
}

fn detect_host_chrome_available() -> bool {
    for env_key in [
        "PAPERFORGE_FETCH_BROWSER_BIN",
        "CHROME_PATH",
        "CHROMIUM_PATH",
    ] {
        if let Ok(raw) = env::var(env_key) {
            let trimmed = raw.trim();
            if !trimmed.is_empty() && is_existing_executable(Path::new(trimmed)) {
                return true;
            }
        }
    }
    #[cfg(target_os = "windows")]
    let candidates: Vec<PathBuf> = {
        let mut out = Vec::new();
        for base in [
            env::var("PROGRAMFILES").ok(),
            env::var("PROGRAMFILES(X86)").ok(),
            env::var("LOCALAPPDATA").ok(),
        ]
        .into_iter()
        .flatten()
        {
            out.push(PathBuf::from(&base).join(r"Google\Chrome\Application\chrome.exe"));
            out.push(PathBuf::from(&base).join(r"Microsoft\Edge\Application\msedge.exe"));
            out.push(PathBuf::from(&base).join(r"Chromium\Application\chrome.exe"));
        }
        out
    };
    #[cfg(target_os = "macos")]
    let candidates: Vec<PathBuf> = vec![
        PathBuf::from("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
        PathBuf::from("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"),
        PathBuf::from("/Applications/Chromium.app/Contents/MacOS/Chromium"),
    ];
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    let candidates: Vec<PathBuf> = vec![
        PathBuf::from("/usr/bin/google-chrome"),
        PathBuf::from("/usr/bin/google-chrome-stable"),
        PathBuf::from("/usr/bin/chromium"),
        PathBuf::from("/usr/bin/chromium-browser"),
        PathBuf::from("/usr/bin/microsoft-edge"),
    ];
    if candidates.iter().any(|p| is_existing_executable(p)) {
        return true;
    }
    if let Some(path_env) = env::var_os("PATH") {
        for dir in env::split_paths(&path_env) {
            for name in [
                "google-chrome",
                "google-chrome-stable",
                "chromium",
                "chromium-browser",
                "microsoft-edge",
                "chrome.exe",
                "msedge.exe",
            ] {
                if is_existing_executable(&dir.join(name)) {
                    return true;
                }
            }
        }
    }
    false
}

fn is_safe_fetch_key(key: &str) -> bool {
    let t = key.trim();
    !t.is_empty()
        && t.len() <= 128
        && !t.contains('/')
        && !t.contains('\\')
        && !t.contains('\0')
        && !t.contains("..")
}

fn is_verified_pdf_file(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    if !path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("pdf"))
    {
        return false;
    }
    let Ok(mut f) = fs::File::open(path) else {
        return false;
    };
    let mut magic = [0u8; 5];
    use std::io::Read;
    matches!(f.read_exact(&mut magic), Ok(())) && &magic == b"%PDF-"
}

fn extract_fetched_pdf_path(
    fetch_val: &Value,
    output_dir: &Path,
    run_started_at: std::time::SystemTime,
) -> Option<PathBuf> {
    let mut raw_cands: Vec<&str> = Vec::new();
    if let Some(s) = fetch_val
        .get("format_info")
        .and_then(|f| f.get("synthesized_pdf_path"))
        .and_then(Value::as_str)
    {
        raw_cands.push(s);
    }
    for k in ["pdf_path", "file_path", "saved_path", "output_path", "path"] {
        if let Some(s) = fetch_val.get(k).and_then(Value::as_str) {
            raw_cands.push(s);
        }
    }
    if let Some(s) = fetch_val
        .get("artifact")
        .and_then(|a| a.get("path"))
        .and_then(Value::as_str)
    {
        raw_cands.push(s);
    }
    for raw in raw_cands {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let p = PathBuf::from(trimmed);
        let resolved = if p.is_absolute() {
            p
        } else {
            output_dir.join(&p)
        };
        if is_verified_pdf_file(&resolved) {
            return Some(resolved);
        }
    }
    // Fallback: newest verified `.pdf` created/modified inside `output_dir` during this call.
    let cutoff = run_started_at
        .checked_sub(Duration::from_secs(2))
        .unwrap_or(UNIX_EPOCH);
    let mut newest: Option<(std::time::SystemTime, PathBuf)> = None;
    if let Ok(rd) = fs::read_dir(output_dir) {
        for ent in rd.flatten() {
            let p = ent.path();
            if !is_verified_pdf_file(&p) {
                continue;
            }
            let Ok(mtime) = ent.metadata().and_then(|m| m.modified()) else {
                continue;
            };
            if mtime >= cutoff
                && newest
                    .as_ref()
                    .map(|(best_t, _)| mtime > *best_t)
                    .unwrap_or(true)
            {
                newest = Some((mtime, p));
            }
        }
    }
    newest.map(|(_, p)| p)
}

fn normalize_doi_for_lookup(raw: &str) -> Option<String> {
    let mut s = raw.trim();
    if s.is_empty() {
        return None;
    }
    for prefix in [
        "https://doi.org/",
        "http://doi.org/",
        "https://dx.doi.org/",
        "http://dx.doi.org/",
        "doi:",
        "DOI:",
    ] {
        if let Some(rest) = s.strip_prefix(prefix) {
            s = rest.trim();
            break;
        }
    }
    if s.starts_with("10.") && s.contains('/') {
        Some(s.to_ascii_lowercase())
    } else {
        None
    }
}

fn is_real_zotero_key(k: &str) -> bool {
    let t = k.trim();
    t.len() == 8
        && t.bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
}

fn normalize_pmid_for_lookup(raw: &str) -> Option<String> {
    let mut s = raw.trim();
    if s.is_empty() {
        return None;
    }
    for prefix in [
        "https://pubmed.ncbi.nlm.nih.gov/",
        "http://pubmed.ncbi.nlm.nih.gov/",
        "https://www.ncbi.nlm.nih.gov/pubmed/",
        "http://www.ncbi.nlm.nih.gov/pubmed/",
        "pmid:",
        "PMID:",
    ] {
        if let Some(rest) = s.strip_prefix(prefix) {
            s = rest.trim();
            break;
        }
    }
    s = s.trim_end_matches('/');
    if (4..=12).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit()) {
        Some(s.to_string())
    } else {
        None
    }
}

fn normalize_title_for_lookup(raw: &str) -> Option<String> {
    let norm: String = raw
        .trim()
        .chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(|c| c.to_lowercase())
        .collect();
    if norm.len() >= 8 {
        Some(norm)
    } else {
        None
    }
}

fn lookup_zotero_key_by_doi(vault: &Path, doi_raw: &str) -> Option<String> {
    let target = normalize_doi_for_lookup(doi_raw)?;
    let db_path = resolve_engine_dir(vault)
        .join("indexes")
        .join("paperforge.db");
    let conn = crate::query_ops::open_readonly_db(&db_path)?;
    if !crate::query_ops::table_exists(&conn, "papers") {
        return None;
    }
    if !crate::query_ops::table_columns(&conn, "papers")
        .iter()
        .any(|c| c == "doi")
    {
        return None;
    }
    let mut stmt = conn
        .prepare(
            "SELECT zotero_key, COALESCE(doi, '') FROM papers WHERE doi IS NOT NULL AND doi <> ''",
        )
        .ok()?;
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .ok()?;
    for (k, d) in rows.flatten() {
        if normalize_doi_for_lookup(&d).as_deref() == Some(target.as_str()) {
            let trimmed = k.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn lookup_zotero_key_by_pmid(vault: &Path, pmid_raw: &str) -> Option<String> {
    let target = normalize_pmid_for_lookup(pmid_raw)?;
    let db_path = resolve_engine_dir(vault)
        .join("indexes")
        .join("paperforge.db");
    let conn = crate::query_ops::open_readonly_db(&db_path)?;
    if !crate::query_ops::table_exists(&conn, "papers") {
        return None;
    }
    if !crate::query_ops::table_columns(&conn, "papers")
        .iter()
        .any(|c| c == "pmid")
    {
        return None;
    }
    let mut stmt = conn
        .prepare(
            "SELECT zotero_key, COALESCE(CAST(pmid AS TEXT), '') FROM papers WHERE pmid IS NOT NULL AND CAST(pmid AS TEXT) <> ''",
        )
        .ok()?;
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .ok()?;
    for (k, p) in rows.flatten() {
        if normalize_pmid_for_lookup(&p).as_deref() == Some(target.as_str()) {
            let trimmed = k.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn detect_rejected_non_pdf_candidate(fetch_val: &Value, output_dir: &Path) -> bool {
    let mut raw_cands: Vec<&str> = Vec::new();
    if let Some(s) = fetch_val
        .get("format_info")
        .and_then(|f| f.get("synthesized_pdf_path"))
        .and_then(Value::as_str)
    {
        raw_cands.push(s);
    }
    for k in ["pdf_path", "file_path", "saved_path", "output_path", "path"] {
        if let Some(s) = fetch_val.get(k).and_then(Value::as_str) {
            raw_cands.push(s);
        }
    }
    if let Some(s) = fetch_val
        .get("artifact")
        .and_then(|a| a.get("path"))
        .and_then(Value::as_str)
    {
        raw_cands.push(s);
    }
    for raw in raw_cands {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let p = PathBuf::from(trimmed);
        let resolved = if p.is_absolute() {
            p
        } else {
            output_dir.join(&p)
        };
        if resolved.is_file()
            && resolved
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("pdf"))
            && !is_verified_pdf_file(&resolved)
        {
            return true;
        }
    }
    false
}

fn normalize_arxiv_for_lookup(raw: &str) -> Option<String> {
    let mut s = raw.trim().to_ascii_lowercase();
    if s.is_empty() {
        return None;
    }
    for prefix in [
        "https://arxiv.org/abs/",
        "http://arxiv.org/abs/",
        "https://arxiv.org/pdf/",
        "http://arxiv.org/pdf/",
        "https://doi.org/10.48550/arxiv.",
        "http://doi.org/10.48550/arxiv.",
        "10.48550/arxiv.",
        "arxiv:",
    ] {
        if let Some(rest) = s.strip_prefix(prefix) {
            s = rest.trim().to_string();
            break;
        }
    }
    if let Some(stripped) = s.strip_suffix(".pdf") {
        s = stripped.to_string();
    }
    // Strip trailing version suffix `v1`, `v2`, ...
    if let Some(vpos) = s.rfind('v') {
        let tail = &s[vpos + 1..];
        if !tail.is_empty() && tail.bytes().all(|b| b.is_ascii_digit()) {
            s.truncate(vpos);
        }
    }
    let Some((yymm, num)) = s.split_once('.') else {
        return None;
    };
    if yymm.len() == 4
        && yymm.bytes().all(|b| b.is_ascii_digit())
        && (4..=5).contains(&num.len())
        && num.bytes().all(|b| b.is_ascii_digit())
    {
        Some(format!("{yymm}.{num}"))
    } else {
        None
    }
}

fn lookup_zotero_key_by_arxiv(vault: &Path, arxiv_raw: &str) -> Option<String> {
    let target = normalize_arxiv_for_lookup(arxiv_raw)?;
    let db_path = resolve_engine_dir(vault)
        .join("indexes")
        .join("paperforge.db");
    let conn = crate::query_ops::open_readonly_db(&db_path)?;
    if !crate::query_ops::table_exists(&conn, "papers") {
        return None;
    }
    let cols = crate::query_ops::table_columns(&conn, "papers");
    let has_doi = cols.iter().any(|c| c == "doi");
    let has_url = cols.iter().any(|c| c == "url");
    if !has_doi && !has_url {
        return None;
    }
    let doi_expr = if has_doi { "COALESCE(doi, '')" } else { "''" };
    let url_expr = if has_url { "COALESCE(url, '')" } else { "''" };
    let sql = format!("SELECT zotero_key, {doi_expr}, {url_expr} FROM papers");
    let mut stmt = conn.prepare(&sql).ok()?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })
        .ok()?;
    for (k, d, u) in rows.flatten() {
        if normalize_arxiv_for_lookup(&d).as_deref() == Some(target.as_str())
            || normalize_arxiv_for_lookup(&u).as_deref() == Some(target.as_str())
        {
            let trimmed = k.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn lookup_zotero_key_by_title(
    vault: &Path,
    title_raw: &str,
    expected_doi: Option<&str>,
) -> Option<String> {
    let target = normalize_title_for_lookup(title_raw)?;
    let db_path = resolve_engine_dir(vault)
        .join("indexes")
        .join("paperforge.db");
    let conn = crate::query_ops::open_readonly_db(&db_path)?;
    if !crate::query_ops::table_exists(&conn, "papers") {
        return None;
    }
    let cols = crate::query_ops::table_columns(&conn, "papers");
    if !cols.iter().any(|c| c == "title") {
        return None;
    }
    let doi_expr = if cols.iter().any(|c| c == "doi") {
        "COALESCE(doi, '')"
    } else {
        "''"
    };
    let sql = format!(
        "SELECT zotero_key, COALESCE(title, ''), {doi_expr} FROM papers WHERE title IS NOT NULL AND title <> ''"
    );
    let mut stmt = conn.prepare(&sql).ok()?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })
        .ok()?;
    let mut matches: Vec<(String, String)> = Vec::new();
    let mut seen_keys: std::collections::HashSet<String> = std::collections::HashSet::new();
    for (k, t, d) in rows.flatten() {
        if normalize_title_for_lookup(&t).as_deref() == Some(target.as_str()) {
            let trimmed = k.trim().to_string();
            if !trimmed.is_empty() && seen_keys.insert(trimmed.clone()) {
                matches.push((trimmed, d));
            }
        }
    }
    // Refuse ambiguous multi-paper title merges (SCH-004.1).
    if matches.len() != 1 {
        return None;
    }
    let (only_key, row_doi_raw) = matches.remove(0);
    if let Some(edoi) = expected_doi {
        if let Some(row_doi) = normalize_doi_for_lookup(&row_doi_raw) {
            if row_doi != edoi {
                return None;
            }
        }
    }
    Some(only_key)
}

/// Companion bridge for `paperforge-fetch` Chrome-backed acquisition -> Zotero -> auto sync.
pub struct FetchBridge;

const FETCH_DIAG_CACHE_TTL: Duration = Duration::from_secs(30);
const FETCH_DIAG_SWR_TTL: Duration = Duration::from_secs(300);

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct FetchDiagCacheKey {
    bin_path: Option<PathBuf>,
    bin_len: u64,
    bin_mtime_ns: u128,
    data_dir: Option<PathBuf>,
    cfg_hash: u64,
    env_hash: u64,
}

struct FetchDiagCacheEntry {
    key: FetchDiagCacheKey,
    stored_at: Instant,
    doctor_val: Option<Value>,
    sessions_val: Option<Value>,
}

static FETCH_DIAG_CACHE: std::sync::LazyLock<Mutex<Option<FetchDiagCacheEntry>>> =
    std::sync::LazyLock::new(|| Mutex::new(None));
static FETCH_DIAG_REFRESHING: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

fn hash_str_pairs(pairs: &[(&str, &str)]) -> u64 {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};
    let mut h = DefaultHasher::new();
    for (k, v) in pairs {
        k.hash(&mut h);
        0u8.hash(&mut h);
        v.hash(&mut h);
        1u8.hash(&mut h);
    }
    h.finish()
}

fn build_fetch_diag_cache_key(
    bin: Option<&Path>,
    data_dir: Option<&Path>,
    cfg_map: &std::collections::BTreeMap<String, String>,
) -> FetchDiagCacheKey {
    let (bin_len, bin_mtime_ns) = bin
        .and_then(|p| fs::metadata(p).ok())
        .map(|m| {
            let ns = m
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            (m.len(), ns)
        })
        .unwrap_or((0, 0));

    let cfg_pairs: Vec<(&str, &str)> = cfg_map
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    let cfg_hash = hash_str_pairs(&cfg_pairs);

    const DIAG_ENV_KEYS: &[&str] = &[
        "PAPERFORGE_FETCH_SCHOOL_ID",
        "PAPERFORGE_FETCH_SCHOOL_NAME",
        "PAPERFORGE_FETCH_INSTITUTION_MODE",
        "PAPERFORGE_FETCH_INSTITUTION_ENABLED",
        "PAPERFORGE_FETCH_WEBVPN_BASE",
        "PAPERFORGE_FETCH_NETWORK_PROXY",
        "PAPERFORGE_FETCH_EMAIL",
        "PAPERFORGE_FETCH_CONTACT",
        "UNPAYWALL_EMAIL",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "OPENALEX_API_KEY",
        "ELSEVIER_API_KEY",
        "ELSEVIER_TDM_KEY",
        "WILEY_TDM_TOKEN",
        "SPRINGER_API_KEY",
    ];
    let env_owned: Vec<(&str, String)> = DIAG_ENV_KEYS
        .iter()
        .map(|k| (*k, env::var(k).unwrap_or_default()))
        .collect();
    let env_refs: Vec<(&str, &str)> = env_owned
        .iter()
        .map(|(k, v)| (*k, v.as_str()))
        .collect();
    let env_hash = hash_str_pairs(&env_refs);

    FetchDiagCacheKey {
        bin_path: bin.map(Path::to_path_buf),
        bin_len,
        bin_mtime_ns,
        data_dir: data_dir.map(Path::to_path_buf),
        cfg_hash,
        env_hash,
    }
}

pub(crate) fn invalidate_fetch_diagnostics_cache() {
    let mut guard = FETCH_DIAG_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    *guard = None;
}

fn run_fetch_diag_subprocs(exe: &Path) -> (Option<Value>, Option<Value>) {
    let diag_timeout = resolve_timeout_with_env_ms(
        "PAPERFORGE_FETCH_DIAG_TIMEOUT_MS",
        Duration::from_secs(15),
    );
    thread::scope(|s| {
        let doc_handle = s.spawn(|| {
            let _iso_cwd = IsolatedTempCwd::new("diag-doc");
            let mut dcmd = Command::new(exe);
            if let Some(ref iso) = _iso_cwd {
                dcmd.current_dir(iso.path());
            }
            dcmd.args(["doctor", "--json"])
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            configure_worker_command(&mut dcmd);
            if let Ok(BoundedCommandResult::Exited { stdout, .. }) =
                run_command_with_timeout(&mut dcmd, diag_timeout)
            {
                parse_json_stdout(&stdout)
            } else {
                None
            }
        });

        let ses_handle = s.spawn(|| {
            let _iso_cwd = IsolatedTempCwd::new("diag-ses");
            let mut scmd = Command::new(exe);
            if let Some(ref iso) = _iso_cwd {
                scmd.current_dir(iso.path());
            }
            scmd.args(["sessions", "--local", "--json"])
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            configure_worker_command(&mut scmd);
            if let Ok(BoundedCommandResult::Exited { stdout, .. }) =
                run_command_with_timeout(&mut scmd, diag_timeout)
            {
                parse_json_stdout(&stdout)
            } else {
                None
            }
        });

        let doc_val = doc_handle.join().unwrap_or(None);
        let ses_val = ses_handle.join().unwrap_or(None);
        (doc_val, ses_val)
    })
}

fn spawn_fetch_diag_refresh(exe: PathBuf, key: FetchDiagCacheKey) {
    if FETCH_DIAG_REFRESHING
        .compare_exchange(
            false,
            true,
            std::sync::atomic::Ordering::AcqRel,
            std::sync::atomic::Ordering::Acquire,
        )
        .is_err()
    {
        return;
    }
    let spawned = thread::Builder::new()
        .name("pf-fetch-diag-swr".to_string())
        .spawn(move || {
            let (doc_val, ses_val) = run_fetch_diag_subprocs(&exe);
            {
                let mut guard = FETCH_DIAG_CACHE.lock().unwrap_or_else(|e| e.into_inner());
                *guard = Some(FetchDiagCacheEntry {
                    key,
                    stored_at: Instant::now(),
                    doctor_val: doc_val,
                    sessions_val: ses_val,
                });
            }
            FETCH_DIAG_REFRESHING.store(false, std::sync::atomic::Ordering::Release);
        });
    if spawned.is_err() {
        FETCH_DIAG_REFRESHING.store(false, std::sync::atomic::Ordering::Release);
    }
}

impl FetchBridge {
    /// Zero-spawn status probe for `native.fetch.status` and `kernel.state`.
    pub fn status() -> Value {
        let bin = resolve_fetch_binary();
        pf_ok(
            "native.fetch.status",
            json!({
                "available": bin.is_some(),
                "program": bin.map(|p| p.to_string_lossy().into_owned()),
                "chrome_session_ready": detect_chrome_session_ready(),
            }),
        )
    }

    /// Handle `native.fetch.run`:
    /// `{ vault, query, zotero_collection?: "...", auto_sync?: true, org_folder_id?: "...", target_zotero_key?: "...", browser?: bool, ensure_pdf?: true }`.
    pub fn handle_run(vault: Option<&Path>, params: &Value) -> Value {
        let query = params
            .get("query")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if query.is_empty() {
            return pf_err(
                "native.fetch.run",
                "VALIDATION_ERROR",
                "native.fetch.run requires non-empty 'query'",
                json!({}),
                &[],
            );
        }
        let target_zotero_key = params
            .get("target_zotero_key")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let org_folder_id = params
            .get("org_folder_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let explicit_collection = params
            .get("zotero_collection")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let inbox_state_opt = vault.map(crate::org_ops::reconcile_inbox_state_from_vault);
        let default_collection = if let Some(ref st) = inbox_state_opt {
            if !st.zotero_key.trim().is_empty() {
                st.zotero_key.clone()
            } else if !st.zotero_name.trim().is_empty() {
                st.zotero_name.clone()
            } else {
                crate::org_ops::PF_INBOX_DEFAULT_NAME.to_string()
            }
        } else {
            let raw = resolve_canonical_string(
                vault,
                "fetch_default_collection",
                crate::org_ops::PF_INBOX_DEFAULT_NAME,
            );
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                crate::org_ops::PF_INBOX_DEFAULT_NAME.to_string()
            } else {
                trimmed.to_string()
            }
        };
        let zotero_collection = if explicit_collection.is_some() {
            explicit_collection.clone()
        } else if target_zotero_key.is_some() {
            // Existing paper missing-PDF fill: attach without moving to another collection
            // unless the caller explicitly passed `zotero_collection`.
            None
        } else {
            Some(default_collection)
        };
        let unpaywall_email = resolve_canonical_string(vault, "fetch_unpaywall_email", "");
        let auto_sync = params
            .get("auto_sync")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let ensure_pdf = params
            .get("ensure_pdf")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let browser = params
            .get("browser")
            .and_then(Value::as_bool)
            .unwrap_or_else(|| detect_chrome_session_ready() || detect_host_chrome_available());
        let has_gui_display = if cfg!(any(target_os = "windows", target_os = "macos")) {
            true
        } else {
            env::var("DISPLAY").is_ok_and(|v| !v.trim().is_empty())
                || env::var("WAYLAND_DISPLAY").is_ok_and(|v| !v.trim().is_empty())
        };
        let interactive = params
            .get("interactive")
            .and_then(Value::as_bool)
            .unwrap_or(false)
            && has_gui_display;

        let Some(bin) = resolve_fetch_binary() else {
            return pf_err(
                "native.fetch.run",
                "FETCH_UNAVAILABLE",
                "paperforge-fetch binary not found",
                json!({
                    "available": false,
                    "query": query,
                }),
                &["Install paperforge-fetch or set PAPERFORGE_FETCH_BIN."],
            );
        };

        let output_dir = resolve_fetch_output_dir(vault, params);
        let _ = fs::create_dir_all(&output_dir);
        let run_started_at = std::time::SystemTime::now();

        let mut cmd = Command::new(&bin);
        cmd.arg("fetch")
            .arg("--output-dir")
            .arg(&output_dir)
            .arg("--zotero-attach")
            .current_dir(&output_dir);
        if let Some(ref col) = zotero_collection {
            cmd.arg("--zotero-collection").arg(col);
        }
        if ensure_pdf {
            cmd.arg("--ensure-pdf");
        }
        if browser || interactive {
            cmd.arg("--browser");
        }
        if interactive {
            cmd.arg("--interactive");
            cmd.env("PAPERFORGE_WIDGET_LANG", resolve_widget_lang(params));
        }
        cmd.arg("--jsonl")
            .arg("--")
            .arg(query)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if !unpaywall_email.trim().is_empty() {
            cmd.env("UNPAYWALL_EMAIL", unpaywall_email.trim());
        }
        configure_worker_command(&mut cmd);

        let default_run_timeout = Duration::from_secs(
            params
                .get("timeout_secs")
                .and_then(Value::as_u64)
                .map(|s| s.clamp(15, 600))
                .unwrap_or(180),
        );
        let run_timeout =
            resolve_timeout_with_env_ms("PAPERFORGE_FETCH_RUN_TIMEOUT_MS", default_run_timeout);
        let (proc_status, proc_stdout, proc_stderr) =
            match run_command_with_timeout(&mut cmd, run_timeout) {
                Ok(BoundedCommandResult::Exited {
                    status,
                    stdout,
                    stderr,
                }) => (status, stdout, stderr),
                Ok(BoundedCommandResult::TimedOut) => {
                    return pf_err(
                        "native.fetch.run",
                        "TIMEOUT",
                        &format!(
                            "paperforge-fetch timed out after {}s",
                            run_timeout.as_secs().max(1)
                        ),
                        json!({
                            "query": query,
                            "timeout_ms": run_timeout.as_millis() as u64,
                        }),
                        &[],
                    );
                }
                Err(e) => {
                    return pf_err(
                        "native.fetch.run",
                        "FETCH_SPAWN_FAILED",
                        &format!("failed to invoke paperforge-fetch: {e}"),
                        json!({ "program": bin.to_string_lossy().into_owned() }),
                        &[],
                    );
                }
            };

        let parsed_stdout =
            parse_last_jsonl_object(&proc_stdout).or_else(|| parse_json_stdout(&proc_stdout));
        let proc_ok = proc_status.success();
        let proc_exit_code = proc_status.code().unwrap_or(if proc_ok { 0 } else { 1 });
        if !proc_ok && parsed_stdout.is_none() {
            let rc = proc_status.code().unwrap_or(1);
            let reason = summarize_stderr(&proc_stderr, rc);
            return pf_err(
                "native.fetch.run",
                "FETCH_FAILED",
                &reason,
                json!({
                    "exit_code": rc,
                    "query": query,
                }),
                &[],
            );
        }

        let fetch_val = parsed_stdout.unwrap_or_else(|| json!({}));
        let zotero_status = fetch_val
            .get("zotero_status")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let zotero_attached = zotero_status
            .as_deref()
            .map(|s| {
                s.eq_ignore_ascii_case("attached_api")
                    || s.eq_ignore_ascii_case("attached_connector")
            })
            .unwrap_or(false);
        let zotero_offline = proc_ok && !zotero_attached;

        // Offline local PDF archive fallback ONLY when Zotero did NOT attach (`zotero_offline`),
        // BEFORE auto_sync so sync discovers `<engine_dir>/fetched-pdfs/<target_zotero_key>.pdf`.
        let mut local_pdf_archived = false;
        let mut local_pdf_path: Option<String> = None;
        if zotero_offline {
            if let Some(src_pdf) = extract_fetched_pdf_path(&fetch_val, &output_dir, run_started_at)
            {
                if let (Some(vp), Some(ref tk)) = (vault, &target_zotero_key) {
                    if is_safe_fetch_key(tk) {
                        let dest_dir = resolve_engine_dir(vp).join("fetched-pdfs");
                        let dest_path = dest_dir.join(format!("{tk}.pdf"));
                        if let Ok(bytes) = fs::read(&src_pdf) {
                            if fs::create_dir_all(&dest_dir).is_ok()
                                && atomic_write_bytes(&dest_path, &bytes).is_ok()
                            {
                                local_pdf_archived = true;
                                local_pdf_path = Some(dest_path.to_string_lossy().into_owned());
                            }
                        }
                    }
                }
                if local_pdf_path.is_none() {
                    local_pdf_path = Some(src_pdf.to_string_lossy().into_owned());
                }
            }
        }

        let invalid_pdf_rejected = zotero_offline
            && local_pdf_path.is_none()
            && detect_rejected_non_pdf_candidate(&fetch_val, &output_dir);

        let (synced, sync_val) = if proc_ok && auto_sync {
            if let Some(vp) = vault {
                let sync_argv = vec!["sync".to_string(), "--json".to_string()];
                match crate::sync_ops::try_handle_sync_cli(vp, &sync_argv, false) {
                    Some((rc, out, err)) => {
                        let parsed = serde_json::from_str::<Value>(out.trim()).ok();
                        (
                            rc == 0,
                            json!({
                                "exit_code": rc,
                                "result": parsed,
                                "stderr": if err.trim().is_empty() { Value::Null } else { json!(err.trim()) },
                            }),
                        )
                    }
                    None => (
                        false,
                        json!({ "skipped": true, "reason": "sync_not_applicable" }),
                    ),
                }
            } else {
                (false, json!({ "skipped": true, "reason": "no_vault" }))
            }
        } else {
            (
                false,
                json!({ "skipped": true, "reason": if proc_ok { "auto_sync_disabled" } else { "fetch_nonzero" } }),
            )
        };

        let is_connector_attach = zotero_status
            .as_deref()
            .is_some_and(|s| s.eq_ignore_ascii_case("attached_connector"));
        let resolved_zotero_key = target_zotero_key
            .clone()
            .or_else(|| {
                if is_connector_attach {
                    return None;
                }
                fetch_val
                    .get("zotero_key")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| is_real_zotero_key(s))
                    .map(ToOwned::to_owned)
            })
            .or_else(|| {
                let vp = vault?;
                let doi_cand = fetch_val
                    .get("doi")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(query);
                let pmid_cand = fetch_val
                    .get("pmid")
                    .and_then(|v| match v {
                        Value::String(s) => Some(s.trim().to_string()),
                        Value::Number(n) => Some(n.to_string()),
                        _ => None,
                    })
                    .filter(|s| !s.is_empty());
                let title_cand = fetch_val
                    .get("title")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let expected_doi =
                    normalize_doi_for_lookup(doi_cand).or_else(|| normalize_doi_for_lookup(query));
                lookup_zotero_key_by_doi(vp, doi_cand)
                    .or_else(|| lookup_zotero_key_by_doi(vp, query))
                    .or_else(|| {
                        pmid_cand
                            .as_deref()
                            .and_then(|p| lookup_zotero_key_by_pmid(vp, p))
                    })
                    .or_else(|| lookup_zotero_key_by_pmid(vp, query))
                    .or_else(|| lookup_zotero_key_by_arxiv(vp, doi_cand))
                    .or_else(|| lookup_zotero_key_by_arxiv(vp, query))
                    .or_else(|| {
                        title_cand
                            .and_then(|t| lookup_zotero_key_by_title(vp, t, expected_doi.as_deref()))
                    })
                    .or_else(|| lookup_zotero_key_by_title(vp, query, expected_doi.as_deref()))
            });

        let mut assigned_folder_id: Option<String> = None;
        if proc_ok && auto_sync {
            if let (Some(vp), Some(ref rkey), Some(ref fid)) =
                (vault, &resolved_zotero_key, &org_folder_id)
            {
                let assign_res = crate::org_ops::handle_org_assign(
                    vp,
                    &json!({
                        "folder_id": fid,
                        "add_keys": [rkey],
                    }),
                );
                if assign_res.get("ok").and_then(Value::as_bool) == Some(true) {
                    assigned_folder_id = Some(fid.clone());
                }
            }
        }

        let bound_inbox_state = if proc_ok && explicit_collection.is_none() {
            if let (Some(vp), Some(ref col)) = (vault, &zotero_collection) {
                let cfg_doc = crate::config_ops::load_canonical_config(vp)
                    .map(|c| c.doc)
                    .unwrap_or_default();
                Some(crate::org_ops::bind_inbox_collection_after_fetch(
                    vp, &cfg_doc, col,
                ))
            } else {
                inbox_state_opt
            }
        } else {
            inbox_state_opt
        };

        let mut data = json!({
            "query": query,
            "output_dir": output_dir.to_string_lossy().into_owned(),
            "zotero_collection": zotero_collection,
            "inbox_state": bound_inbox_state,
            "auto_sync": auto_sync,
            "synced": synced,
            "resolved_zotero_key": resolved_zotero_key,
            "zotero_status": zotero_status,
            "zotero_offline": zotero_offline,
            "local_pdf_archived": local_pdf_archived,
            "local_pdf_path": local_pdf_path,
            "assigned_folder_id": assigned_folder_id,
            "exit_code": proc_exit_code,
            "fetch": fetch_val,
            "sync": sync_val,
        });
        if invalid_pdf_rejected {
            if let Some(obj) = data.as_object_mut() {
                obj.insert("invalid_pdf_rejected".to_string(), json!(true));
                obj.insert(
                    "invalid_pdf_reason".to_string(),
                    json!("non_pdf_magic_header"),
                );
            }
        }
        pf_ok("native.fetch.run", data)
    }

    /// Handle `native.fetch.schools`:
    /// Cached university WebVPN/CARSI/EZproxy presets from `paperforge-fetch schools --json`.
    pub fn handle_schools(params: &Value) -> Value {
        let refresh = params
            .get("refresh")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let query_filter = params
            .get("query")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty());
        let (raw_list, cached) = match load_raw_school_presets(refresh) {
            Ok(pair) => pair,
            Err(err_val) => return err_val,
        };
        let schools: Vec<Value> = raw_list
            .iter()
            .filter(|entry| {
                let Some(ref q) = query_filter else {
                    return true;
                };
                let hay_match = ["id", "name", "chinese_name", "kind", "webvpn_base"]
                    .iter()
                    .any(|f| {
                        entry
                            .get(*f)
                            .and_then(Value::as_str)
                            .map(|s| s.to_ascii_lowercase().contains(q))
                            .unwrap_or(false)
                    });
                if hay_match {
                    return true;
                }
                entry
                    .get("aliases")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter().any(|a| {
                            a.as_str()
                                .map(|s| s.to_ascii_lowercase().contains(q))
                                .unwrap_or(false)
                        })
                    })
                    .unwrap_or(false)
            })
            .map(project_school_entry)
            .collect();
        let total = schools.len();
        pf_ok(
            "native.fetch.schools",
            json!({
                "schools": schools,
                "total": total,
                "cached": cached,
            }),
        )
    }

    /// Handle `native.fetch.diagnostics`:
    /// Unified institutional/network/Chrome/session/configured-key snapshot.
    pub fn handle_diagnostics() -> Value {
        Self::handle_diagnostics_with_params(&Value::Null)
    }

    /// Handle `native.fetch.diagnostics` with optional `{ live_verify?: bool, probe_url?: string }`.
    /// Always emits `verification_proof` while keeping every legacy field backwards-compatible.
    pub fn handle_diagnostics_with_params(params: &Value) -> Value {
        let data_dir = resolve_fetch_data_dir();
        let cfg_map = data_dir
            .as_deref()
            .map(|d| read_config_env_map(&fetch_config_env_path(d)))
            .unwrap_or_default();

        let bin = resolve_fetch_binary();
        let available = bin.is_some();
        let live_verify = params
            .get("live_verify")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let mut doctor_val: Option<Value> = None;
        let mut sessions_val: Option<Value> = None;

        if let Some(ref exe) = bin {
            let cache_key =
                build_fetch_diag_cache_key(Some(exe.as_path()), data_dir.as_deref(), &cfg_map);
            let mut served_from_cache = false;

            if !live_verify {
                let maybe_hit = {
                    let guard = FETCH_DIAG_CACHE.lock().unwrap_or_else(|e| e.into_inner());
                    guard.as_ref().and_then(|entry| {
                        if entry.key == cache_key {
                            Some((
                                entry.stored_at.elapsed(),
                                entry.doctor_val.clone(),
                                entry.sessions_val.clone(),
                            ))
                        } else {
                            None
                        }
                    })
                };
                if let Some((age, cached_doc, cached_ses)) = maybe_hit {
                    if age < FETCH_DIAG_CACHE_TTL {
                        doctor_val = cached_doc;
                        sessions_val = cached_ses;
                        served_from_cache = true;
                    } else if age < FETCH_DIAG_SWR_TTL {
                        doctor_val = cached_doc;
                        sessions_val = cached_ses;
                        served_from_cache = true;
                        spawn_fetch_diag_refresh(exe.clone(), cache_key.clone());
                    }
                }
            }

            if !served_from_cache {
                let (fresh_doc, fresh_ses) = run_fetch_diag_subprocs(exe);
                doctor_val = fresh_doc.clone();
                sessions_val = fresh_ses.clone();
                let mut guard = FETCH_DIAG_CACHE.lock().unwrap_or_else(|e| e.into_inner());
                *guard = Some(FetchDiagCacheEntry {
                    key: cache_key,
                    stored_at: Instant::now(),
                    doctor_val: fresh_doc,
                    sessions_val: fresh_ses,
                });
            }
        }

        let doc = doctor_val.as_ref().unwrap_or(&Value::Null);
        let ses = sessions_val.as_ref().unwrap_or(&Value::Null);

        let school_id = doc
            .get("school_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| get_env_map_or_proc(&cfg_map, &["PAPERFORGE_FETCH_SCHOOL_ID"]));
        let school_name = doc
            .get("school_name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| get_env_map_or_proc(&cfg_map, &["PAPERFORGE_FETCH_SCHOOL_NAME"]));

        let raw_inst_mode = doc
            .get("institution_mode")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .or_else(|| {
                get_env_map_or_proc(&cfg_map, &["PAPERFORGE_FETCH_INSTITUTION_MODE"])
                    .map(|s| s.to_ascii_lowercase())
            })
            .unwrap_or_else(|| "auto".to_string());
        let institution_mode = match raw_inst_mode.as_str() {
            "direct" | "webvpn" | "auto" => raw_inst_mode,
            _ => "auto".to_string(),
        };

        let institution_enabled = doc
            .get("institution_enabled")
            .and_then(Value::as_bool)
            .unwrap_or_else(|| {
                get_env_map_or_proc(&cfg_map, &["PAPERFORGE_FETCH_INSTITUTION_ENABLED"])
                    .map(|v| matches!(v.to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on"))
                    .unwrap_or(false)
            });

        let webvpn_base = doc
            .get("webvpn_base")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| get_env_map_or_proc(&cfg_map, &["PAPERFORGE_FETCH_WEBVPN_BASE"]));

        let webvpn_valid = doc
            .get("webvpn_probe")
            .and_then(|p| p.get("session_valid"))
            .and_then(Value::as_bool)
            .or_else(|| ses.get("webvpn_valid").and_then(Value::as_bool))
            .unwrap_or(false);

        let campus_direct_ok = ses.get("campus_direct_ok").and_then(Value::as_bool);

        let chrome_ready = doc
            .get("chrome_session_ready")
            .and_then(Value::as_bool)
            .unwrap_or_else(detect_chrome_session_ready);
        let chrome_path = doc
            .get("browser_executable")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);

        let session_count = doc
            .get("chrome_session_count")
            .and_then(Value::as_u64)
            .or_else(|| {
                ses.get("entries")
                    .and_then(Value::as_array)
                    .map(|a| a.len() as u64)
            })
            .unwrap_or(0) as usize;

        let proxy_url = get_env_map_or_proc(
            &cfg_map,
            &[
                "PAPERFORGE_FETCH_NETWORK_PROXY",
                "HTTPS_PROXY",
                "HTTP_PROXY",
                "https_proxy",
                "http_proxy",
            ],
        );
        let unpaywall_email = get_env_map_or_proc(
            &cfg_map,
            &[
                "UNPAYWALL_EMAIL",
                "PAPERFORGE_FETCH_EMAIL",
                "PAPERFORGE_FETCH_CONTACT",
            ],
        );

        let configured_keys = json!({
            "openalex": doc.get("openalex_key_configured").and_then(Value::as_bool)
                .unwrap_or_else(|| is_env_key_configured(&cfg_map, &["OPENALEX_API_KEY"])),
            "elsevier": doc.get("elsevier_key_configured").and_then(Value::as_bool)
                .unwrap_or_else(|| is_env_key_configured(&cfg_map, &["ELSEVIER_API_KEY", "ELSEVIER_TDM_KEY"])),
            "wiley": doc.get("wiley_token_configured").and_then(Value::as_bool)
                .unwrap_or_else(|| is_env_key_configured(&cfg_map, &["WILEY_TDM_TOKEN"])),
            "springer": doc.get("springer_key_configured").and_then(Value::as_bool)
                .unwrap_or_else(|| is_env_key_configured(&cfg_map, &["SPRINGER_API_KEY"])),
        });

        let effective_mode = doc
            .get("institution_effective_mode")
            .and_then(Value::as_str)
            .unwrap_or("");
        let webvpn_ticket_present = doc
            .get("webvpn_ticket_present")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let webvpn_state_str = ses
            .get("webvpn_state")
            .and_then(Value::as_str)
            .unwrap_or("");
        let webvpn_probe_invalid = doc
            .get("webvpn_probe")
            .and_then(|p| p.get("session_valid"))
            .and_then(Value::as_bool)
            == Some(false);
        let campus_direct_verified =
            ses.get("campus_direct_verified").and_then(Value::as_bool) == Some(true);
        // Brand-new / unconfigured institution (`school_id` empty AND `institution_enabled == false`,
        // or `webvpn_state == "unconfigured"`): NEVER report `webvpn_expired: true` or
        // `network_mode: "webvpn_expired"` — return calm `direct` (when available) / `oa_only` (when absent).
        let unconfigured_institution = school_id.is_none() && !institution_enabled;
        let webvpn_unconfigured =
            unconfigured_institution || webvpn_state_str.eq_ignore_ascii_case("unconfigured");
        let webvpn_missing_no_ticket =
            webvpn_state_str.eq_ignore_ascii_case("missing") && !webvpn_ticket_present;
        let webvpn_expired = !webvpn_unconfigured
            && !webvpn_missing_no_ticket
            && !webvpn_valid
            && (ses.get("webvpn_expired").and_then(Value::as_bool) == Some(true)
                || webvpn_state_str.eq_ignore_ascii_case("expired")
                || webvpn_ticket_present
                || webvpn_probe_invalid);
        // Never report green `campus_direct` when WebVPN is expired without verified
        // campus direct access (PF-P1-03 / FH-02).
        let network_mode = if proxy_url.is_some() {
            "proxy"
        } else if webvpn_unconfigured {
            if available {
                "direct"
            } else {
                "oa_only"
            }
        } else if webvpn_valid {
            "webvpn"
        } else if webvpn_expired && !campus_direct_verified {
            "webvpn_expired"
        } else if campus_direct_verified
            || (institution_mode == "direct" && institution_enabled)
            || (campus_direct_ok == Some(true) && !webvpn_expired && webvpn_base.is_none())
        {
            "campus_direct"
        } else if institution_enabled
            && !webvpn_missing_no_ticket
            && (effective_mode == "webvpn" || webvpn_base.is_some())
        {
            "webvpn"
        } else if institution_enabled
            && effective_mode == "direct"
            && !webvpn_expired
            && (campus_direct_verified || campus_direct_ok == Some(true))
        {
            "campus_direct"
        } else if webvpn_missing_no_ticket && available {
            "direct"
        } else {
            "oa_only"
        };

        let explicit_probe_url = params
            .get("probe_url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let gateway_probe = if live_verify {
            let candidate = explicit_probe_url.or(webvpn_base.as_deref());
            candidate.map(probe_gateway_live)
        } else {
            None
        };

        let publisher_signal = extract_publisher_signal(doc, ses, gateway_probe.as_ref());
        let verification_proof = build_verification_proof(
            webvpn_ticket_present,
            webvpn_unconfigured,
            gateway_probe.as_ref(),
            publisher_signal.as_ref(),
            live_verify,
        );

        let details = json!({
            "version": doc.get("version").cloned().unwrap_or(Value::Null),
            "program": bin.map(|p| p.to_string_lossy().into_owned()),
            "data_dir": data_dir.as_ref().map(|p| p.to_string_lossy().into_owned()),
            "browser_available": doc.get("browser_available").cloned().unwrap_or(Value::Null),
            "browser_feature_built": doc.get("browser_feature_built").cloned().unwrap_or(Value::Null),
            "institution_enabled": institution_enabled,
            "institution_effective_mode": if effective_mode.is_empty() { Value::Null } else { json!(effective_mode) },
            "webvpn_kind": doc.get("webvpn_kind").cloned().unwrap_or(Value::Null),
            "webvpn_state": ses.get("webvpn_state").cloned().unwrap_or(Value::Null),
            "webvpn_ticket_present": doc.get("webvpn_ticket_present").cloned().unwrap_or(Value::Null),
            "webvpn_expired": webvpn_expired,
            "campus_direct_ok": if webvpn_expired && !campus_direct_verified { Some(false) } else { campus_direct_ok },
            "campus_direct_verified": campus_direct_verified,
            "zotero": doc.get("zotero").cloned().unwrap_or(Value::Null),
        });

        pf_ok(
            "native.fetch.diagnostics",
            json!({
                "available": available,
                "network_mode": network_mode,
                "school_id": school_id,
                "school_name": school_name,
                "institution_mode": institution_mode,
                "webvpn_base": webvpn_base,
                "webvpn_valid": webvpn_valid,
                "webvpn_expired": webvpn_expired,
                "chrome_ready": chrome_ready,
                "chrome_path": chrome_path,
                "session_count": session_count,
                "proxy_url": proxy_url,
                "unpaywall_email": unpaywall_email,
                "configured_keys": configured_keys,
                "verification_proof": verification_proof,
                "details": details,
            }),
        )
    }

    /// Handle `native.fetch.detect_url`:
    /// Detect institutional proxy/auth mode (`webvpn` | `ezproxy` | `carsi` | `custom` | `unknown`)
    /// from a pasted URL and match known Chinese university presets when available.
    pub fn handle_detect_url(params: &Value) -> Value {
        let raw_url = params
            .get("url")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if raw_url.is_empty() {
            return pf_err(
                "native.fetch.detect_url",
                "VALIDATION_ERROR",
                "native.fetch.detect_url requires non-empty 'url'",
                json!({ "field": "url" }),
                &["Provide a university WebVPN, EZproxy, or CARSI login URL."],
            );
        }
        let Some(parts) = parse_detect_url_parts(raw_url) else {
            return pf_err(
                "native.fetch.detect_url",
                "VALIDATION_ERROR",
                "invalid http(s) URL",
                json!({ "field": "url" }),
                &["Provide a valid URL such as https://webvpn.zju.edu.cn"],
            );
        };

        let normalized_base_url = if let Some(port) = parts.port {
            format!("{}://{}:{}", parts.scheme, parts.host, port)
        } else {
            format!("{}://{}", parts.scheme, parts.host)
        };
        let host_lc = parts.host.to_ascii_lowercase();
        let path_lc = parts.path.to_ascii_lowercase();
        let query_lc = parts.query.to_ascii_lowercase();

        let matched_school = match_school_preset_by_host(&host_lc);

        let is_carsi = host_lc == "ds.carsi.edu.cn"
            || host_lc.contains("carsi")
            || host_lc.starts_with("idp.")
            || host_lc.starts_with("idpfudan.")
            || host_lc.contains(".idp.")
            || path_lc.contains("/idp/")
            || path_lc.contains("shibboleth")
            || query_lc.contains("shibboleth");

        let is_ezproxy = host_lc.contains("ezproxy")
            || (path_lc.ends_with("/login") && query_lc.contains("url="))
            || query_lc.contains("qurl=")
            || (host_lc.contains("proxy.")
                && (host_lc.contains(".edu")
                    || host_lc.contains("lib.")
                    || path_lc.contains("login")));

        let is_webvpn = host_lc.starts_with("webvpn.")
            || host_lc.starts_with("wvpn.")
            || host_lc.starts_with("wpn.")
            || host_lc.starts_with("vpn.")
            || host_lc.starts_with("vpncas.")
            || host_lc.starts_with("sslvpn.")
            || host_lc.contains("webvpn")
            || host_lc.contains("wengine")
            || path_lc.contains("wengine")
            || query_lc.contains("wengine_vpn_ticket")
            || path_lc.contains("/https/")
            || path_lc.contains("/http/");

        let is_institutional_hint = host_lc.ends_with(".edu.cn")
            || host_lc.ends_with(".edu")
            || host_lc.ends_with(".ac.cn")
            || host_lc.starts_with("lib.")
            || host_lc.starts_with("cas.")
            || host_lc.starts_with("sso.")
            || host_lc.starts_with("auth.")
            || host_lc.contains("proxy");

        let (detected_mode, confidence, explanation_zh, suggested_config) = if is_carsi {
            let school_id = matched_school
                .as_ref()
                .and_then(|s| s.get("id"))
                .cloned()
                .unwrap_or(Value::Null);
            let school_name = matched_school
                .as_ref()
                .and_then(|s| s.get("name"))
                .cloned()
                .unwrap_or(Value::Null);
            let conf = if host_lc == "ds.carsi.edu.cn"
                || host_lc.starts_with("idp.")
                || path_lc.contains("shibboleth")
            {
                "high"
            } else {
                "medium"
            };
            let expl = if let Some(cn) = matched_school
                .as_ref()
                .and_then(|s| s.get("chinese_name"))
                .and_then(Value::as_str)
            {
                format!("识别为 {cn} 的 CARSI/Shibboleth 联邦认证入口，可通过机构登录跳转访问。")
            } else {
                "识别为 CARSI/Shibboleth 联邦认证入口，建议使用机构统一身份认证登录。".to_string()
            };
            (
                "carsi",
                conf,
                expl,
                json!({
                    "institution_mode": "auto",
                    "webvpn_kind": "carsi",
                    "webvpn_base": normalized_base_url,
                    "school_id": school_id,
                    "school_name": school_name,
                }),
            )
        } else if is_ezproxy {
            let conf = if host_lc.contains("ezproxy")
                || (path_lc.ends_with("/login") && query_lc.contains("url="))
            {
                "high"
            } else {
                "medium"
            };
            (
                "ezproxy",
                conf,
                "识别为 EZproxy 校园代理入口，建议以代理模式保存网关地址。".to_string(),
                json!({
                    "institution_mode": "webvpn",
                    "webvpn_kind": "ezproxy",
                    "webvpn_base": normalized_base_url,
                    "school_id": matched_school.as_ref().and_then(|s| s.get("id")).cloned().unwrap_or(Value::Null),
                    "school_name": matched_school.as_ref().and_then(|s| s.get("name")).cloned().unwrap_or(Value::Null),
                }),
            )
        } else if is_webvpn {
            let conf = if host_lc.starts_with("webvpn.")
                || host_lc.starts_with("wvpn.")
                || host_lc.starts_with("wpn.")
                || host_lc.contains("wengine")
                || path_lc.contains("/https/")
            {
                "high"
            } else {
                "medium"
            };
            let expl = if let Some(cn) = matched_school
                .as_ref()
                .and_then(|s| s.get("chinese_name"))
                .and_then(Value::as_str)
            {
                format!("识别为 {cn} 的 WRD/WebVPN 校外访问网关，可直接配置并完成浏览器登录。")
            } else {
                "识别为 WRD/WebVPN 校外访问网关，建议按 WebVPN 模式保存网关根地址。".to_string()
            };
            (
                "webvpn",
                conf,
                expl,
                json!({
                    "institution_mode": "webvpn",
                    "webvpn_kind": "wrd",
                    "webvpn_base": normalized_base_url,
                    "school_id": matched_school.as_ref().and_then(|s| s.get("id")).cloned().unwrap_or(Value::Null),
                    "school_name": matched_school.as_ref().and_then(|s| s.get("name")).cloned().unwrap_or(Value::Null),
                }),
            )
        } else if matched_school.is_some() || is_institutional_hint {
            let expl = if let Some(cn) = matched_school
                .as_ref()
                .and_then(|s| s.get("chinese_name"))
                .and_then(Value::as_str)
            {
                format!("匹配到 {cn} 域名，但未见典型 WebVPN/EZproxy/CARSI 特征，建议按自定义网关核对。")
            } else {
                "识别为疑似高校或机构自定义代理地址，未匹配到标准 WebVPN/EZproxy/CARSI 特征，请手动确认模式。".to_string()
            };
            (
                "custom",
                "low",
                expl,
                json!({
                    "institution_mode": "auto",
                    "webvpn_base": normalized_base_url,
                    "school_id": matched_school.as_ref().and_then(|s| s.get("id")).cloned().unwrap_or(Value::Null),
                    "school_name": matched_school.as_ref().and_then(|s| s.get("name")).cloned().unwrap_or(Value::Null),
                }),
            )
        } else {
            (
                "unknown",
                "low",
                "未识别为常见高校 WebVPN、EZproxy 或 CARSI 入口，请粘贴学校校外访问登录页地址。".to_string(),
                Value::Null,
            )
        };

        pf_ok(
            "native.fetch.detect_url",
            json!({
                "ok": true,
                "detected_mode": detected_mode,
                "confidence": confidence,
                "matched_school": matched_school,
                "normalized_base_url": normalized_base_url,
                "suggested_config": suggested_config,
                "explanation_zh": explanation_zh,
            }),
        )
    }

    /// Handle `native.fetch.configure`:
    /// Persist institutional & fetch preferences atomically to `<data_dir>/config.env`
    /// without ever echoing API keys/tokens in plaintext.
    pub fn handle_configure(params: &Value) -> Value {
        let Some(data_dir) = resolve_fetch_data_dir() else {
            return pf_err(
                "native.fetch.configure",
                "FETCH_DATA_DIR_UNRESOLVED",
                "could not resolve paperforge-fetch data directory",
                json!({}),
                &["Set PAPERFORGE_FETCH_DATA_DIR or HOME/USERPROFILE."],
            );
        };
        let env_path = fetch_config_env_path(&data_dir);
        let mut updates: Vec<(String, Option<String>)> = Vec::new();
        let mut updated_keys: Vec<String> = Vec::new();

        let check_no_ctl = |field: &str, val: &str| -> Result<(), Value> {
            if val.contains('\r') || val.contains('\n') || val.contains('\0') {
                return Err(pf_err(
                    "native.fetch.configure",
                    "VALIDATION_ERROR",
                    &format!("field '{field}' must not contain newlines or control characters"),
                    json!({ "field": field }),
                    &[],
                ));
            }
            Ok(())
        };

        let explicit_school_id = params
            .get("school_id")
            .and_then(Value::as_str)
            .map(str::trim);
        let explicit_webvpn_base = params
            .get("webvpn_base")
            .and_then(Value::as_str)
            .map(str::trim);

        if let Some(mode_raw) = params.get("institution_mode").and_then(Value::as_str) {
            let mode = mode_raw.trim().to_ascii_lowercase();
            if !matches!(mode.as_str(), "auto" | "direct" | "webvpn") {
                return pf_err(
                    "native.fetch.configure",
                    "VALIDATION_ERROR",
                    "institution_mode must be one of auto|direct|webvpn",
                    json!({ "field": "institution_mode" }),
                    &[],
                );
            }
            updates.push(("PAPERFORGE_FETCH_INSTITUTION_MODE".into(), Some(mode)));
            updated_keys.push("institution_mode".into());
        }

        const PRESET_ONLY_ENV_KEYS: &[&str] = &[
            "PAPERFORGE_FETCH_WEBVPN_TEMPLATE",
            "PAPERFORGE_FETCH_CARSI_IDP",
            "PAPERFORGE_FETCH_WEBVPN_URL_STYLE",
            "PAPERFORGE_FETCH_WEBVPN_REWRITE_KEY",
            "PAPERFORGE_FETCH_WEBVPN_REWRITE_IV",
            "PAPERFORGE_FETCH_WEBVPN_LOGIN_URL",
            "PAPERFORGE_FETCH_WEBVPN_KIND",
        ];

        let cleaned_explicit_webvpn_base = if let Some(webvpn_base) = explicit_webvpn_base {
            if let Err(e) = check_no_ctl("webvpn_base", webvpn_base) {
                return e;
            }
            if !webvpn_base.is_empty() && !validate_http_url_basic(webvpn_base) {
                return pf_err(
                    "native.fetch.configure",
                    "VALIDATION_ERROR",
                    "webvpn_base must be a valid http(s) URL",
                    json!({ "field": "webvpn_base" }),
                    &[],
                );
            }
            updated_keys.push("webvpn_base".into());
            Some(webvpn_base.trim_end_matches('/').to_string())
        } else {
            None
        };

        if let Some(proxy) = params
            .get("network_proxy")
            .and_then(Value::as_str)
            .map(str::trim)
        {
            if let Err(e) = check_no_ctl("network_proxy", proxy) {
                return e;
            }
            if !proxy.is_empty() && !validate_proxy_url_basic(proxy) {
                return pf_err(
                    "native.fetch.configure",
                    "VALIDATION_ERROR",
                    "network_proxy must start with http://, https://, socks5://, or socks5h://",
                    json!({ "field": "network_proxy" }),
                    &[],
                );
            }
            updates.push((
                "PAPERFORGE_FETCH_NETWORK_PROXY".into(),
                (!proxy.is_empty()).then_some(proxy.to_string()),
            ));
            updated_keys.push("network_proxy".into());
        }

        if let Some(sid) = explicit_school_id {
            if let Err(e) = check_no_ctl("school_id", sid) {
                return e;
            }
            updates.push((
                "PAPERFORGE_FETCH_SCHOOL_ID".into(),
                (!sid.is_empty()).then_some(sid.to_string()),
            ));
            updated_keys.push("school_id".into());

            if !sid.is_empty() {
                // Always enrich gateway fields from cached school presets whenever `school_id`
                // is non-empty, clearing stale keys from any prior school first.
                let mut preset_webvpn_base: Option<String> = None;
                if let Ok((presets, _)) = load_raw_school_presets(false) {
                    if let Some(preset) = presets.iter().find(|p| {
                        p.get("id")
                            .and_then(Value::as_str)
                            .is_some_and(|id| id.eq_ignore_ascii_case(sid))
                    }) {
                        for k in PRESET_ONLY_ENV_KEYS {
                            updates.push(((*k).to_string(), None));
                        }
                        let mappings = [
                            ("name", "PAPERFORGE_FETCH_SCHOOL_NAME"),
                            ("webvpn_base", "PAPERFORGE_FETCH_WEBVPN_BASE"),
                            ("kind", "PAPERFORGE_FETCH_WEBVPN_KIND"),
                            ("template", "PAPERFORGE_FETCH_WEBVPN_TEMPLATE"),
                            ("carsi_idp", "PAPERFORGE_FETCH_CARSI_IDP"),
                            ("url_style", "PAPERFORGE_FETCH_WEBVPN_URL_STYLE"),
                            ("rewrite_key", "PAPERFORGE_FETCH_WEBVPN_REWRITE_KEY"),
                            ("rewrite_iv", "PAPERFORGE_FETCH_WEBVPN_REWRITE_IV"),
                            ("login_url", "PAPERFORGE_FETCH_WEBVPN_LOGIN_URL"),
                        ];
                        for (src_key, env_key) in mappings {
                            if let Some(v) = preset
                                .get(src_key)
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                            {
                                let clean_v = if src_key == "webvpn_base" {
                                    let c = v.trim_end_matches('/').to_string();
                                    preset_webvpn_base = Some(c.clone());
                                    c
                                } else {
                                    v.to_string()
                                };
                                updates.push((env_key.to_string(), Some(clean_v)));
                            }
                        }
                        updates.push((
                            "PAPERFORGE_FETCH_INSTITUTION_ENABLED".into(),
                            Some("1".into()),
                        ));
                    }
                }
                // If an explicit non-empty `webvpn_base` was also passed and differs from the
                // preset's `webvpn_base` (or preset wasn't found), let it override ONLY `PAPERFORGE_FETCH_WEBVPN_BASE`.
                if let Some(ref cleaned) = cleaned_explicit_webvpn_base {
                    if !cleaned.is_empty()
                        && preset_webvpn_base.as_deref() != Some(cleaned.as_str())
                    {
                        updates
                            .push(("PAPERFORGE_FETCH_WEBVPN_BASE".into(), Some(cleaned.clone())));
                    }
                }
            } else {
                // Switching to Custom / clearing school: always clear stale preset keys.
                updates.push(("PAPERFORGE_FETCH_SCHOOL_NAME".into(), None));
                for k in PRESET_ONLY_ENV_KEYS {
                    updates.push(((*k).to_string(), None));
                }
                match cleaned_explicit_webvpn_base.as_deref() {
                    Some(url) if !url.is_empty() => {
                        updates
                            .push(("PAPERFORGE_FETCH_WEBVPN_BASE".into(), Some(url.to_string())));
                        updates.push((
                            "PAPERFORGE_FETCH_INSTITUTION_ENABLED".into(),
                            Some("1".into()),
                        ));
                    }
                    _ => {
                        updates.push(("PAPERFORGE_FETCH_WEBVPN_BASE".into(), None));
                        updates.push((
                            "PAPERFORGE_FETCH_INSTITUTION_ENABLED".into(),
                            Some("0".into()),
                        ));
                    }
                }
            }
        } else if let Some(ref cleaned) = cleaned_explicit_webvpn_base {
            updates.push((
                "PAPERFORGE_FETCH_WEBVPN_BASE".into(),
                (!cleaned.is_empty()).then_some(cleaned.clone()),
            ));
        }

        let plain_fields: &[(&str, &str)] = &[
            ("school_name", "PAPERFORGE_FETCH_SCHOOL_NAME"),
            ("webvpn_kind", "PAPERFORGE_FETCH_WEBVPN_KIND"),
            ("unpaywall_email", "UNPAYWALL_EMAIL"),
            ("openalex_api_key", "OPENALEX_API_KEY"),
            ("elsevier_api_key", "ELSEVIER_API_KEY"),
            ("wiley_tdm_token", "WILEY_TDM_TOKEN"),
            ("springer_api_key", "SPRINGER_API_KEY"),
        ];
        for (param_key, env_key) in plain_fields {
            if let Some(raw_val) = params.get(*param_key).and_then(Value::as_str) {
                let trimmed = raw_val.trim();
                if let Err(e) = check_no_ctl(param_key, trimmed) {
                    return e;
                }
                updates.push((
                    (*env_key).to_string(),
                    (!trimmed.is_empty()).then_some(trimmed.to_string()),
                ));
                updated_keys.push((*param_key).to_string());
            }
        }

        if let Some(enabled) = params.get("institution_enabled").and_then(Value::as_bool) {
            updates.push((
                "PAPERFORGE_FETCH_INSTITUTION_ENABLED".into(),
                Some(if enabled { "1" } else { "0" }.into()),
            ));
            updated_keys.push("institution_enabled".into());
        } else if explicit_school_id.is_some_and(|s| !s.is_empty())
            || explicit_webvpn_base.is_some_and(|s| !s.is_empty())
        {
            updates.push((
                "PAPERFORGE_FETCH_INSTITUTION_ENABLED".into(),
                Some("1".into()),
            ));
        }

        if let Err(e) = write_config_env_updates(&env_path, &updates) {
            return pf_err(
                "native.fetch.configure",
                "FETCH_CONFIG_WRITE_FAILED",
                &format!("failed to write fetch config.env: {e}"),
                json!({ "config_path": env_path.to_string_lossy().into_owned() }),
                &[],
            );
        }

        invalidate_fetch_diagnostics_cache();
        let cfg_map = read_config_env_map(&env_path);
        pf_ok(
            "native.fetch.configure",
            json!({
                "updated_keys": updated_keys,
                "config_path": env_path.to_string_lossy().into_owned(),
                "configured_keys": {
                    "openalex": is_env_key_configured(&cfg_map, &["OPENALEX_API_KEY"]),
                    "elsevier": is_env_key_configured(&cfg_map, &["ELSEVIER_API_KEY", "ELSEVIER_TDM_KEY"]),
                    "wiley": is_env_key_configured(&cfg_map, &["WILEY_TDM_TOKEN"]),
                    "springer": is_env_key_configured(&cfg_map, &["SPRINGER_API_KEY"]),
                },
            }),
        )
    }

    /// Handle `native.fetch.login`:
    /// Spawn detached `paperforge-fetch webvpn-login` (or `publisher-login <url>`).
    pub fn handle_login(params: &Value) -> Value {
        let kind = params
            .get("kind")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "webvpn".to_string());
        if !matches!(kind.as_str(), "webvpn" | "publisher") {
            return pf_err(
                "native.fetch.login",
                "VALIDATION_ERROR",
                "kind must be 'webvpn' or 'publisher'",
                json!({ "kind": kind }),
                &[],
            );
        }
        let mut args = Vec::new();
        if kind == "publisher" {
            let url = params
                .get("url")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if !validate_http_url_basic(url) {
                return pf_err(
                    "native.fetch.login",
                    "VALIDATION_ERROR",
                    "publisher login requires a valid http(s) 'url'",
                    json!({ "kind": kind }),
                    &[],
                );
            }
            args.push("publisher-login".to_string());
            args.push(url.to_string());
            if let Some(pub_label) = params
                .get("publisher")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty() && !s.contains('\r') && !s.contains('\n'))
            {
                args.push("--publisher".to_string());
                args.push(pub_label.to_string());
            }
        } else {
            let data_dir = resolve_fetch_data_dir();
            let cfg_map = data_dir
                .as_deref()
                .map(|d| read_config_env_map(&fetch_config_env_path(d)))
                .unwrap_or_default();
            let webvpn_base = get_env_map_or_proc(
                &cfg_map,
                &[
                    "PAPERFORGE_FETCH_WEBVPN_BASE",
                    "PAPERFORGE_FETCH_WEBVPN_LOGIN_URL",
                ],
            );
            if webvpn_base.is_none() {
                return pf_ok(
                    "native.fetch.login",
                    json!({
                        "launched": false,
                        "kind": kind,
                        "error": "No WebVPN URL configured — select an institution or save a custom WebVPN URL first.",
                    }),
                );
            }
            args.push("webvpn-login".to_string());
        }

        let Some(bin) = resolve_fetch_binary() else {
            return pf_err(
                "native.fetch.login",
                "FETCH_UNAVAILABLE",
                "paperforge-fetch binary not found",
                json!({ "available": false, "kind": kind }),
                &["Install paperforge-fetch or set PAPERFORGE_FETCH_BIN."],
            );
        };

        match spawn_detached_fetch_login(&bin, &args) {
            Ok(DetachedLoginOutcome::Launched(pid)) => {
                invalidate_fetch_diagnostics_cache();
                pf_ok(
                    "native.fetch.login",
                    json!({
                        "launched": true,
                        "kind": kind,
                        "pid": pid,
                    }),
                )
            }
            Ok(DetachedLoginOutcome::FailedEarly { exit_code, stderr }) => pf_ok(
                "native.fetch.login",
                json!({
                    "launched": false,
                    "kind": kind,
                    "exit_code": exit_code,
                    "error": stderr,
                }),
            ),
            Err(e) => pf_err(
                "native.fetch.login",
                "FETCH_LOGIN_SPAWN_FAILED",
                &format!("failed to launch {kind} login: {e}"),
                json!({ "kind": kind }),
                &[],
            ),
        }
    }

    /// Handle `native.fetch.search`:
    /// `{ vault?, query, limit?: 8, oa_only?: false, year_from?, year_to?, sort? }`
    /// Delegates directly to standalone `paperforge-fetch search --json` (6-source federated
    /// search + availability prediction) so PaperForge stays 100% parity with standalone fetch.
    pub fn handle_search(vault: Option<&Path>, params: &Value) -> Value {
        let query = params
            .get("query")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if query.is_empty() {
            return pf_err(
                "native.fetch.search",
                "VALIDATION_ERROR",
                "native.fetch.search requires non-empty 'query'",
                json!({}),
                &[],
            );
        }
        let limit = params
            .get("limit")
            .and_then(Value::as_u64)
            .unwrap_or(8)
            .clamp(1, 25);
        let oa_only = params
            .get("oa_only")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let year_from = params.get("year_from").and_then(Value::as_u64);
        let year_to = params.get("year_to").and_then(Value::as_u64);
        let sort = params
            .get("sort")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let sources = params
            .get("sources")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let Some(bin) = resolve_fetch_binary() else {
            return pf_err(
                "native.fetch.search",
                "FETCH_UNAVAILABLE",
                "paperforge-fetch binary not found",
                json!({ "available": false, "query": query }),
                &["Install paperforge-fetch or set PAPERFORGE_FETCH_BIN."],
            );
        };

        let unpaywall_email = resolve_canonical_string(vault, "fetch_unpaywall_email", "");
        let mut cmd = Command::new(&bin);
        cmd.arg("search")
            .arg("--limit")
            .arg(limit.to_string());
        if let Some(src) = sources {
            cmd.arg("--sources").arg(src);
        }
        cmd.arg("--json");
        if oa_only {
            cmd.arg("--oa");
        }
        if let Some(yf) = year_from {
            cmd.arg("--year-from").arg(yf.to_string());
        }
        if let Some(yt) = year_to {
            cmd.arg("--year-to").arg(yt.to_string());
        }
        if let Some(s) = sort {
            cmd.arg("--sort").arg(s);
        }
        cmd.arg("--").arg(query);
        cmd.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if !unpaywall_email.trim().is_empty() {
            cmd.env("UNPAYWALL_EMAIL", unpaywall_email.trim());
        }
        configure_worker_command(&mut cmd);

        let default_search_timeout = Duration::from_secs(
            params
                .get("timeout_secs")
                .and_then(Value::as_u64)
                .map(|s| s.clamp(5, 120))
                .unwrap_or(30),
        );
        let search_timeout = resolve_timeout_with_env_ms(
            "PAPERFORGE_FETCH_SEARCH_TIMEOUT_MS",
            default_search_timeout,
        );
        let (proc_status, proc_stdout, proc_stderr) =
            match run_command_with_timeout(&mut cmd, search_timeout) {
                Ok(BoundedCommandResult::Exited {
                    status,
                    stdout,
                    stderr,
                }) => (status, stdout, stderr),
                Ok(BoundedCommandResult::TimedOut) => {
                    return pf_err(
                        "native.fetch.search",
                        "TIMEOUT",
                        &format!(
                            "paperforge-fetch search timed out after {}s",
                            search_timeout.as_secs().max(1)
                        ),
                        json!({
                            "query": query,
                            "timeout_ms": search_timeout.as_millis() as u64,
                        }),
                        &[],
                    );
                }
                Err(e) => {
                    return pf_err(
                        "native.fetch.search",
                        "FETCH_SEARCH_SPAWN_FAILED",
                        &format!("failed to invoke paperforge-fetch search: {e}"),
                        json!({ "query": query }),
                        &[],
                    );
                }
            };

        let parsed =
            parse_json_stdout(&proc_stdout).or_else(|| parse_last_jsonl_object(&proc_stdout));
        if !proc_status.success() && parsed.is_none() {
            let rc = proc_status.code().unwrap_or(1);
            let reason = summarize_stderr(&proc_stderr, rc);
            return pf_err(
                "native.fetch.search",
                "FETCH_SEARCH_FAILED",
                &reason,
                json!({ "exit_code": rc, "query": query }),
                &[],
            );
        }

        let resp = parsed.unwrap_or_else(|| json!({ "hits": [] }));
        let hits = resp
            .get("hits")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let total_estimated = resp
            .get("total_estimated")
            .and_then(Value::as_u64)
            .unwrap_or(hits.len() as u64);
        let elapsed_ms = resp.get("elapsed_ms").and_then(Value::as_u64).unwrap_or(0);
        let source_stats = resp
            .get("source_stats")
            .cloned()
            .unwrap_or_else(|| json!([]));

        pf_ok(
            "native.fetch.search",
            json!({
                "query": query,
                "count": hits.len(),
                "total_estimated": total_estimated,
                "elapsed_ms": elapsed_ms,
                "hits": hits,
                "source_stats": source_stats,
            }),
        )
    }

    /// Handle `native.fetch.unlock`:
    /// `{ url?, doi?, action_id?, channel? }`
    /// Spawns standalone `paperforge-fetch unlock` detached so interactive browser verification
    /// saves publisher cookies back into the vault without blocking the daemon.
    pub fn handle_unlock(params: &Value) -> Value {
        let url = params
            .get("url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let doi = params
            .get("doi")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let action_id = params
            .get("action_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let channel = params
            .get("channel")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());

        if url.is_none() && doi.is_none() && action_id.is_none() && channel.is_none() {
            return pf_err(
                "native.fetch.unlock",
                "VALIDATION_ERROR",
                "native.fetch.unlock requires at least one of 'url', 'doi', 'action_id', or 'channel'",
                json!({}),
                &[],
            );
        }
        if let Some(u) = url {
            if !validate_http_url_basic(u) {
                return pf_err(
                    "native.fetch.unlock",
                    "VALIDATION_ERROR",
                    "unlock url must be a valid http(s) URL",
                    json!({}),
                    &[],
                );
            }
        }

        let Some(bin) = resolve_fetch_binary() else {
            return pf_err(
                "native.fetch.unlock",
                "FETCH_UNAVAILABLE",
                "paperforge-fetch binary not found",
                json!({ "available": false }),
                &["Install paperforge-fetch or set PAPERFORGE_FETCH_BIN."],
            );
        };

        let wait = params.get("wait").and_then(Value::as_bool).unwrap_or(false);
        let timeout_secs = params
            .get("timeout_secs")
            .and_then(Value::as_u64)
            .map(|s| s.clamp(15, 300));

        let mut args = vec!["unlock".to_string()];
        if let Some(u) = url {
            args.push("--url".to_string());
            args.push(u.to_string());
        }
        if let Some(d) = doi {
            args.push("--doi".to_string());
            args.push(d.to_string());
        }
        if let Some(aid) = action_id {
            args.push("--action-id".to_string());
            args.push(aid.to_string());
        }
        if let Some(ch) = channel {
            args.push("--channel".to_string());
            args.push(ch.to_string());
        }
        if let Some(secs) = timeout_secs {
            args.push("--timeout-secs".to_string());
            args.push(secs.to_string());
        }

        if wait {
            args.push("--json".to_string());
            let mut cmd = Command::new(&bin);
            let _iso_cwd = IsolatedTempCwd::new("unlock");
            if let Some(ref iso) = _iso_cwd {
                cmd.current_dir(iso.path());
            }
            cmd.args(&args)
                .env("PAPERFORGE_WIDGET_LANG", resolve_widget_lang(params))
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            configure_worker_command(&mut cmd);
            let default_unlock_timeout = Duration::from_secs(timeout_secs.unwrap_or(180) + 15);
            let unlock_timeout = resolve_timeout_with_env_ms(
                "PAPERFORGE_FETCH_UNLOCK_TIMEOUT_MS",
                default_unlock_timeout,
            );
            return match run_command_with_timeout(&mut cmd, unlock_timeout) {
                Ok(BoundedCommandResult::Exited {
                    status,
                    stdout,
                    stderr,
                }) => {
                    let parsed =
                        parse_last_jsonl_object(&stdout).or_else(|| parse_json_stdout(&stdout));
                    let ok = status.success();
                    let rc = status.code().unwrap_or(1);
                    let err_text = if ok {
                        String::new()
                    } else {
                        summarize_stderr(&stderr, rc)
                    };
                    pf_ok(
                        "native.fetch.unlock",
                        json!({
                            "launched": true,
                            "completed": true,
                            "unlocked": ok,
                            "exit_code": rc,
                            "result": parsed.unwrap_or(Value::Null),
                            "error": err_text,
                        }),
                    )
                }
                Ok(BoundedCommandResult::TimedOut) => pf_err(
                    "native.fetch.unlock",
                    "TIMEOUT",
                    &format!(
                        "unlock browser wait timed out after {}s",
                        unlock_timeout.as_secs().max(1)
                    ),
                    json!({
                        "launched": true,
                        "completed": true,
                        "unlocked": false,
                        "timeout_ms": unlock_timeout.as_millis() as u64,
                    }),
                    &[],
                ),
                Err(e) => pf_err(
                    "native.fetch.unlock",
                    "FETCH_UNLOCK_SPAWN_FAILED",
                    &format!("failed to launch unlock browser: {e}"),
                    json!({}),
                    &[],
                ),
            };
        }

        match spawn_detached_fetch_login(&bin, &args) {
            Ok(DetachedLoginOutcome::Launched(pid)) => pf_ok(
                "native.fetch.unlock",
                json!({
                    "launched": true,
                    "completed": false,
                    "pid": pid,
                }),
            ),
            Ok(DetachedLoginOutcome::FailedEarly { exit_code, stderr }) => pf_ok(
                "native.fetch.unlock",
                json!({
                    "launched": false,
                    "completed": true,
                    "unlocked": false,
                    "exit_code": exit_code,
                    "error": stderr,
                }),
            ),
            Err(e) => pf_err(
                "native.fetch.unlock",
                "FETCH_UNLOCK_SPAWN_FAILED",
                &format!("failed to launch unlock browser: {e}"),
                json!({}),
                &[],
            ),
        }
    }
}

const EMBED_INCLUDE_KEYWORDS: &[&str] = &[
    "embed",
    "bge",
    "m3e",
    "text-embedding",
    "qwen3-embedding",
    "nomic",
];

const TRANS_EXCLUDE_KEYWORDS: &[&str] = &[
    "embed",
    "bge-",
    "m3e",
    "text-embedding",
    "qwen3-embedding",
    "nomic-embed",
    "whisper",
    "tts-",
    "dall-e",
    "rerank",
    "bge-reranker",
    "kokoro",
    "gpt-image",
    "flux",
    "stable-diffusion",
];

fn parse_model_ids_from_payload(payload: &Value) -> Vec<String> {
    let mut set = BTreeSet::new();
    if let Some(arr) = payload.get("data").and_then(Value::as_array) {
        for item in arr {
            if let Some(id) = item
                .get("id")
                .or_else(|| item.get("name"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                set.insert(id.to_string());
            }
        }
    } else if let Some(arr) = payload.get("models").and_then(Value::as_array) {
        for item in arr {
            if let Some(id) = item
                .get("name")
                .or_else(|| item.get("id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                set.insert(id.to_string());
            }
        }
    } else if let Some(arr) = payload.as_array() {
        for item in arr {
            let id_opt = item.as_str().or_else(|| {
                item.get("id")
                    .or_else(|| item.get("name"))
                    .and_then(Value::as_str)
            });
            if let Some(id) = id_opt.map(str::trim).filter(|s| !s.is_empty()) {
                set.insert(id.to_string());
            }
        }
    }
    set.into_iter().collect()
}

fn filter_models_for_service(all_models: Vec<String>, service: &str) -> Vec<String> {
    if service == "embed" {
        let matched: Vec<String> = all_models
            .iter()
            .filter(|m| {
                let lower = m.to_ascii_lowercase();
                EMBED_INCLUDE_KEYWORDS.iter().any(|kw| lower.contains(kw))
            })
            .cloned()
            .collect();
        if !matched.is_empty() {
            matched
        } else {
            all_models
        }
    } else {
        let filtered: Vec<String> = all_models
            .into_iter()
            .filter(|m| {
                let lower = m.to_ascii_lowercase();
                !TRANS_EXCLUDE_KEYWORDS.iter().any(|kw| lower.contains(kw))
            })
            .collect();
        filtered
    }
}

fn fetch_models_http(
    base_url: &str,
    api_key: Option<&str>,
) -> Result<Vec<String>, (Option<u16>, String)> {
    let base = normalize_provider_base_url(base_url);
    let agent = crate::platform::http_agent_builder(Duration::from_secs(8), Some(&base)).build();

    let call_url = |url: &str| -> Result<Vec<String>, (Option<u16>, String)> {
        let mut req = agent.get(url).set("Accept", "application/json");
        if let Some(key) = api_key.map(str::trim).filter(|s| !s.is_empty()) {
            req = req.set("Authorization", &format!("Bearer {key}"));
        }
        match req.call() {
            Ok(resp) => {
                let text = resp.into_string().map_err(|e| {
                    (
                        None,
                        redact_secret(&format!("failed to read response: {e}"), api_key),
                    )
                })?;
                let payload: Value = serde_json::from_str(&text).map_err(|e| {
                    (
                        None,
                        redact_secret(&format!("invalid JSON response: {e}"), api_key),
                    )
                })?;
                Ok(parse_model_ids_from_payload(&payload))
            }
            Err(ureq::Error::Status(code, resp)) => {
                let body = resp.into_string().unwrap_or_default();
                let msg = if code == 401 || code == 403 {
                    format!("Authentication failed (HTTP {code})")
                } else {
                    let snippet = redact_secret(&body, api_key);
                    if snippet.trim().is_empty() {
                        format!("HTTP {code}")
                    } else {
                        format!("HTTP {code}: {snippet}")
                    }
                };
                Err((Some(code), msg))
            }
            Err(ureq::Error::Transport(t)) => Err((
                None,
                redact_secret(&format!("connection failed: {t}"), api_key),
            )),
        }
    };

    let models_url = format!("{base}/models");
    match call_url(&models_url) {
        Ok(list) => Ok(list),
        Err(first_err) => {
            if is_ollama_like_url(&base) {
                let tags_url = format!("{}/api/tags", ollama_origin(&base));
                call_url(&tags_url).or(Err(first_err))
            } else {
                Err(first_err)
            }
        }
    }
}

// ============================================================================
// URL Detection & Honest Multi-Layer Verification Proof
// ============================================================================

struct DetectUrlParts {
    scheme: String,
    host: String,
    port: Option<u16>,
    path: String,
    query: String,
}

fn parse_detect_url_parts(raw: &str) -> Option<DetectUrlParts> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.contains('\r')
        || trimmed.contains('\n')
        || trimmed.contains('\0')
        || trimmed.chars().any(char::is_whitespace)
    {
        return None;
    }

    let with_scheme = if let Some((scheme, _)) = trimmed.split_once("://") {
        let s_lc = scheme.to_ascii_lowercase();
        if s_lc != "http" && s_lc != "https" {
            return None;
        }
        trimmed.to_string()
    } else if trimmed.contains(':') && !trimmed.split(':').nth(1).is_some_and(|p| p.chars().next().is_some_and(|c| c.is_ascii_digit())) {
        // Reject non-http schemes like javascript:foo or ftp:bar
        return None;
    } else if !trimmed.contains('.') {
        return None;
    } else {
        format!("https://{trimmed}")
    };

    let (scheme_raw, rest) = with_scheme.split_once("://")?;
    let scheme = scheme_raw.to_ascii_lowercase();
    let rest_no_frag = rest.split('#').next().unwrap_or(rest);
    let (authority, path_and_query) = match rest_no_frag.find('/') {
        Some(idx) => (&rest_no_frag[..idx], &rest_no_frag[idx..]),
        None => match rest_no_frag.find('?') {
            Some(idx) => (&rest_no_frag[..idx], &rest_no_frag[idx..]),
            None => (rest_no_frag, "/"),
        },
    };
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    let (host, port) = if authority.starts_with('[') {
        let close = authority.find(']')?;
        let h = &authority[..=close];
        let tail = &authority[close + 1..];
        let p = if tail.is_empty() {
            None
        } else {
            let p_str = tail.strip_prefix(':')?;
            Some(p_str.parse::<u16>().ok()?)
        };
        (h.to_ascii_lowercase(), p)
    } else if let Some((h, p_str)) = authority.rsplit_once(':') {
        if h.is_empty() || p_str.is_empty() {
            return None;
        }
        (h.to_ascii_lowercase(), Some(p_str.parse::<u16>().ok()?))
    } else {
        (authority.to_ascii_lowercase(), None)
    };

    if host.is_empty()
        || (!host.contains('.') && host != "localhost" && !host.starts_with('['))
        || !host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'[' | b']' | b':'))
    {
        return None;
    }

    let (path, query) = match path_and_query.split_once('?') {
        Some((p, q)) => (
            if p.is_empty() { "/" } else { p }.to_string(),
            q.to_string(),
        ),
        None => (path_and_query.to_string(), String::new()),
    };

    Some(DetectUrlParts {
        scheme,
        host,
        port,
        path,
        query,
    })
}

fn extract_host_from_url_str(url: &str) -> Option<String> {
    parse_detect_url_parts(url).map(|p| p.host)
}

fn builtin_school_presets() -> &'static [(&'static str, &'static str, &'static str, &'static str, &'static str, &'static str)] {
    // (id, name, chinese_name, kind, webvpn_base, carsi_idp)
    &[
        ("zju", "Zhejiang University (ZJU WebVPN)", "浙江大学", "wrd", "https://webvpn.zju.edu.cn", "https://idp.zju.edu.cn/idp/shibboleth"),
        ("zju-carsi", "Zhejiang University (CARSI Shibboleth)", "浙江大学", "carsi", "https://idp.zju.edu.cn", "https://idp.zju.edu.cn/idp/shibboleth"),
        ("thu-wrd", "Tsinghua University (WRD WebVPN)", "清华大学", "wrd", "https://webvpn.tsinghua.edu.cn", "https://idp.tsinghua.edu.cn/idp/shibboleth"),
        ("thu-carsi", "Tsinghua University (CARSI)", "清华大学", "carsi", "https://idp.tsinghua.edu.cn", "https://idp.tsinghua.edu.cn/idp/shibboleth"),
        ("pku-wrd", "Peking University (WRD WebVPN)", "北京大学", "wrd", "https://wpn.pku.edu.cn", "https://idp.pku.edu.cn/idp/shibboleth"),
        ("pku-carsi", "Peking University (CARSI)", "北京大学", "carsi", "https://idp.pku.edu.cn", "https://idp.pku.edu.cn/idp/shibboleth"),
        ("sjtu-wrd", "Shanghai Jiao Tong University (WRD WebVPN)", "上海交通大学", "wrd", "https://wvpn.sjtu.edu.cn", "https://jaccount.sjtu.edu.cn/idp/shibboleth"),
        ("sjtu-carsi", "Shanghai Jiao Tong University (CARSI)", "上海交通大学", "carsi", "https://jaccount.sjtu.edu.cn", "https://jaccount.sjtu.edu.cn/idp/shibboleth"),
        ("fdu-wrd", "Fudan University (WRD WebVPN)", "复旦大学", "wrd", "https://webvpn.fudan.edu.cn", "https://idpfudan.fudan.edu.cn/idp/shibboleth"),
        ("fdu-carsi", "Fudan University (CARSI)", "复旦大学", "carsi", "https://idpfudan.fudan.edu.cn", "https://idpfudan.fudan.edu.cn/idp/shibboleth"),
        ("pumc-wrd", "Peking Union Medical College / CAMS (WRD WebVPN)", "北京协和医学院", "wrd", "https://webvpn.cams.cn", ""),
        ("scu-wrd", "Sichuan University (WRD WebVPN)", "四川大学", "wrd", "https://webvpn.scu.edu.cn", "https://idp.scu.edu.cn/idp/shibboleth"),
        ("ucas-wrd", "University of Chinese Academy of Sciences (WRD WebVPN)", "中国科学院大学", "wrd", "https://webvpn.las.ac.cn", ""),
        ("ustc-wrd", "University of Science and Technology of China (WRD WebVPN)", "中国科学技术大学", "wrd", "https://wvpn.ustc.edu.cn", "https://idp.ustc.edu.cn/idp/shibboleth"),
        ("wnmc-wrd", "Wannan Medical College (WRD WebVPN)", "皖南医学院", "wrd", "https://webvpn.wnmc.edu.cn", ""),
        ("hfut-wrd", "Hefei University of Technology (WRD WebVPN)", "合肥工业大学", "wrd", "https://webvpn.hfut.edu.cn", ""),
        ("ahmu-wrd", "Anhui Medical University (WRD WebVPN)", "安徽医科大学", "wrd", "https://webvpn.ahmu.edu.cn", ""),
        ("ahu-wrd", "Anhui University (WRD WebVPN)", "安徽大学", "wrd", "https://wvpn.ahu.edu.cn", ""),
        ("ahut-wrd", "Anhui University of Technology (WRD WebVPN)", "安徽工业大学", "wrd", "https://vpncas.ahut.edu.cn", ""),
    ]
}

fn match_school_preset_by_host(host_lc: &str) -> Option<Value> {
    let candidates: Vec<Value> = {
        let cached = SCHOOLS_CACHE
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if let Some(list) = cached {
            list
        } else if resolve_fetch_binary().is_some() {
            load_raw_school_presets(false)
                .map(|(list, _)| list)
                .unwrap_or_default()
        } else {
            Vec::new()
        }
    };

    // Pass 1: exact host match on primary `webvpn_base` first, then `carsi_idp`
    for entry in &candidates {
        if entry
            .get("webvpn_base")
            .and_then(Value::as_str)
            .and_then(extract_host_from_url_str)
            .is_some_and(|h| h == host_lc)
        {
            return Some(project_school_entry(entry));
        }
    }
    for entry in &candidates {
        if entry
            .get("carsi_idp")
            .and_then(Value::as_str)
            .and_then(extract_host_from_url_str)
            .is_some_and(|h| h == host_lc)
        {
            return Some(project_school_entry(entry));
        }
    }

    // Pass 2: exact host match on built-in presets (`webvpn_base` first, then `carsi_idp`)
    for &(id, name, cn, kind, webvpn_base, _) in builtin_school_presets() {
        if extract_host_from_url_str(webvpn_base).is_some_and(|h| h == host_lc) {
            return Some(json!({
                "id": id,
                "name": name,
                "chinese_name": cn,
                "kind": kind,
                "webvpn_base": webvpn_base,
                "aliases": [],
            }));
        }
    }
    for &(id, name, cn, kind, webvpn_base, carsi_idp) in builtin_school_presets() {
        if !carsi_idp.is_empty()
            && extract_host_from_url_str(carsi_idp).is_some_and(|h| h == host_lc)
        {
            return Some(json!({
                "id": id,
                "name": name,
                "chinese_name": cn,
                "kind": kind,
                "webvpn_base": webvpn_base,
                "aliases": [],
            }));
        }
    }

    // Pass 3: institution domain suffix match (prefer WRD/WebVPN entry)
    let domain_suffix_match = |base_url: &str| -> bool {
        let Some(base_host) = extract_host_from_url_str(base_url) else {
            return false;
        };
        let parts: Vec<&str> = base_host.split('.').collect();
        if parts.len() >= 3 {
            let suffix = parts[1..].join(".");
            return suffix.len() >= 5 && (host_lc == suffix || host_lc.ends_with(&format!(".{suffix}")));
        }
        false
    };

    for entry in &candidates {
        if let Some(wb) = entry.get("webvpn_base").and_then(Value::as_str) {
            if domain_suffix_match(wb) {
                return Some(project_school_entry(entry));
            }
        }
    }
    for &(id, name, cn, kind, webvpn_base, _) in builtin_school_presets() {
        if domain_suffix_match(webvpn_base) {
            return Some(json!({
                "id": id,
                "name": name,
                "chinese_name": cn,
                "kind": kind,
                "webvpn_base": webvpn_base,
                "aliases": [],
            }));
        }
    }
    None
}

#[derive(Debug, Clone)]
pub(crate) struct GatewayProbeResult {
    pub(crate) http_status: Option<u16>,
    pub(crate) redirected_to_login: bool,
    pub(crate) latency_ms: Option<u64>,
    pub(crate) checked_at: Option<String>,
    pub(crate) reachable: bool,
    pub(crate) anti_bot_detected: bool,
    pub(crate) detail_zh: String,
}

#[derive(Debug, Clone)]
pub(crate) struct PublisherSignal {
    pub(crate) sample_outcome: Option<String>,
    pub(crate) anti_bot_detected: bool,
    pub(crate) detail_zh: String,
}

fn looks_like_login_url(location: &str) -> bool {
    let lc = location.to_ascii_lowercase();
    [
        "/login",
        "/signin",
        "/auth",
        "/cas/",
        "cas/login",
        "sso.",
        "/sso/",
        "idp/",
        "saml",
        "shibboleth",
        "wengine_vpn_ticket",
        "webvpn/login",
        "ticket=",
    ]
    .iter()
    .any(|m| lc.contains(m))
}

fn looks_like_login_html(body: &str) -> bool {
    let lc = body.to_ascii_lowercase();
    [
        "type=\"password\"",
        "type='password'",
        "name=\"password\"",
        "name='password'",
        "cas/login",
        "webvpn/login",
        "统一身份认证",
        "扫码登录",
        "请登录",
        "account login",
    ]
    .iter()
    .any(|m| lc.contains(m))
}

fn looks_like_anti_bot(status: Option<u16>, body: &str) -> bool {
    if status == Some(429) {
        return true;
    }
    let lc = body.to_ascii_lowercase();
    [
        "cloudflare",
        "cf-ray",
        "cf_chl",
        "just a moment",
        "attention required",
        "captcha",
        "turnstile",
        "recaptcha",
        "hcaptcha",
        "verify you are human",
        "bot protection",
    ]
    .iter()
    .any(|m| lc.contains(m))
}

fn read_bounded_body(resp: ureq::Response, max_bytes: u64) -> String {
    let mut buf = Vec::new();
    let _ = resp.into_reader().take(max_bytes).read_to_end(&mut buf);
    String::from_utf8_lossy(&buf).into_owned()
}

fn probe_gateway_live(target_url: &str) -> GatewayProbeResult {
    let checked_at = Some(crate::mcp::format_unix_iso_utc(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0),
    ));
    if !validate_http_url_basic(target_url) {
        return GatewayProbeResult {
            http_status: None,
            redirected_to_login: false,
            latency_ms: None,
            checked_at,
            reachable: false,
            anti_bot_detected: false,
            detail_zh: "探测 URL 格式无效，无法发起网关校验".to_string(),
        };
    }

    let started = Instant::now();
    let agent = crate::platform::http_agent_builder(Duration::from_secs(5), Some(target_url))
        .redirects(0)
        .build();
    let req = agent
        .get(target_url)
        .set("Accept", "text/html,application/xhtml+xml,*/*;q=0.8")
        .set("User-Agent", "PaperForge-Diagnostics/1.0");

    match req.call() {
        Ok(resp) => {
            let status = resp.status();
            let location = resp.header("location").map(ToOwned::to_owned);
            let latency_ms = Some(started.elapsed().as_millis() as u64);
            let body = if (200..300).contains(&status) {
                read_bounded_body(resp, 16 * 1024)
            } else {
                String::new()
            };
            if (300..400).contains(&status) {
                let is_login = location.as_deref().is_some_and(looks_like_login_url);
                let detail = if is_login {
                    format!("网关返回 HTTP {status}，重定向至登录/认证页面，说明当前会话未登录或已过期")
                } else {
                    format!("网关返回 HTTP {status} 重定向")
                };
                GatewayProbeResult {
                    http_status: Some(status),
                    redirected_to_login: is_login,
                    latency_ms,
                    checked_at,
                    reachable: true,
                    anti_bot_detected: false,
                    detail_zh: detail,
                }
            } else if looks_like_anti_bot(Some(status), &body) {
                GatewayProbeResult {
                    http_status: Some(status),
                    redirected_to_login: false,
                    latency_ms,
                    checked_at,
                    reachable: true,
                    anti_bot_detected: true,
                    detail_zh: format!("网关返回 HTTP {status}，检测到反爬/人机验证挑战"),
                }
            } else if looks_like_login_html(&body) {
                GatewayProbeResult {
                    http_status: Some(status),
                    redirected_to_login: true,
                    latency_ms,
                    checked_at,
                    reachable: true,
                    anti_bot_detected: false,
                    detail_zh: format!("网关返回 HTTP {status}，页面内容为登录表单，说明会话未登录或已过期"),
                }
            } else {
                GatewayProbeResult {
                    http_status: Some(status),
                    redirected_to_login: false,
                    latency_ms,
                    checked_at,
                    reachable: true,
                    anti_bot_detected: false,
                    detail_zh: format!("在线探测成功，网关响应 HTTP {status}（耗时 {} ms）", latency_ms.unwrap_or(0)),
                }
            }
        }
        Err(ureq::Error::Status(code, resp)) => {
            let latency_ms = Some(started.elapsed().as_millis() as u64);
            let location = resp.header("location").map(ToOwned::to_owned);
            let body = read_bounded_body(resp, 16 * 1024);
            let is_login = ((300..400).contains(&code)
                && location.as_deref().is_some_and(looks_like_login_url))
                || code == 401;
            let anti_bot = looks_like_anti_bot(Some(code), &body);
            let detail = if anti_bot {
                format!("网关返回 HTTP {code}，检测到反爬/限流挑战（Cloudflare/CAPTCHA/429）")
            } else if is_login {
                format!("网关返回 HTTP {code}，需要重新登录认证")
            } else {
                format!("网关返回 HTTP {code}，当前无法正常通过校验")
            };
            GatewayProbeResult {
                http_status: Some(code),
                redirected_to_login: is_login,
                latency_ms,
                checked_at,
                reachable: true,
                anti_bot_detected: anti_bot,
                detail_zh: detail,
            }
        }
        Err(ureq::Error::Transport(t)) => {
            let latency_ms = Some(started.elapsed().as_millis() as u64);
            let msg = sanitize_sensitive_tokens(&t.to_string());
            GatewayProbeResult {
                http_status: None,
                redirected_to_login: false,
                latency_ms,
                checked_at,
                reachable: false,
                anti_bot_detected: false,
                detail_zh: format!("在线探测失败，网络不可达或超时：{msg}"),
            }
        }
    }
}

fn extract_publisher_signal(
    doc: &Value,
    ses: &Value,
    gw: Option<&GatewayProbeResult>,
) -> Option<PublisherSignal> {
    if let Some(probe) = gw {
        if probe.anti_bot_detected {
            let code_str = probe
                .http_status
                .map(|c| format!("HTTP {c}"))
                .unwrap_or_else(|| "anti_bot".to_string());
            return Some(PublisherSignal {
                sample_outcome: Some(format!("{code_str} anti-bot/challenge")),
                anti_bot_detected: true,
                detail_zh: "在线探测遇到反爬/限流或人机验证，可能需要在浏览器中手动解锁".to_string(),
            });
        }
    }
    let sample_outcome = doc
        .get("sample_outcome")
        .or_else(|| ses.get("sample_outcome"))
        .or_else(|| doc.get("last_fetch_outcome"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let last_status = doc
        .get("last_fetch_status")
        .or_else(|| ses.get("last_fetch_status"))
        .and_then(Value::as_u64)
        .map(|n| n as u16);
    let anti_bot_flag = doc
        .get("anti_bot_detected")
        .or_else(|| ses.get("anti_bot_detected"))
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || sample_outcome
            .as_deref()
            .is_some_and(|s| looks_like_anti_bot(last_status, s))
        || last_status == Some(429);
    if sample_outcome.is_none() && !anti_bot_flag {
        return None;
    }
    let detail_zh = if anti_bot_flag {
        "最近出版社访问触发反爬/人机验证或限流（403/429/CAPTCHA）".to_string()
    } else {
        format!(
            "最近样本访问结果：{}",
            sample_outcome.as_deref().unwrap_or("unknown")
        )
    };
    Some(PublisherSignal {
        sample_outcome,
        anti_bot_detected: anti_bot_flag,
        detail_zh,
    })
}

pub(crate) fn build_verification_proof(
    ticket_present: bool,
    webvpn_unconfigured: bool,
    gateway_probe: Option<&GatewayProbeResult>,
    publisher_signal: Option<&PublisherSignal>,
    live_verify_requested: bool,
) -> Value {
    // Layer 1: local ticket existence (never claims live validity by itself)
    let (l1_status, l1_label, l1_detail) = if ticket_present {
        (
            "pass",
            "本地票据存在",
            "本地存在登录票据（仅代表曾经登录，不代表现在仍有效）",
        )
    } else if webvpn_unconfigured {
        (
            "unknown",
            "未配置机构登录",
            "尚未配置高校 WebVPN 或机构代理，当前仅使用开放获取通道",
        )
    } else {
        (
            "fail",
            "缺少本地票据",
            "未检测到本地登录票据，请先完成机构登录",
        )
    };

    // Layer 2: live gateway probe
    let (l2_status, l2_label, l2_detail, l2_http, l2_redirect, l2_latency, l2_checked_at) =
        if let Some(p) = gateway_probe {
            let status = if !p.reachable {
                "unknown"
            } else if p.redirected_to_login {
                "fail"
            } else if p.anti_bot_detected {
                "fail"
            } else if let Some(code) = p.http_status {
                if (200..300).contains(&code) {
                    "pass"
                } else {
                    "fail"
                }
            } else {
                "unknown"
            };
            let label = match status {
                "pass" => "网关在线校验通过",
                "fail" => "网关在线校验未通过",
                _ => "网关在线校验无法完成",
            };
            (
                status,
                label,
                p.detail_zh.clone(),
                p.http_status.map(Value::from).unwrap_or(Value::Null),
                p.redirected_to_login,
                p.latency_ms.map(Value::from).unwrap_or(Value::Null),
                p.checked_at
                    .as_deref()
                    .map(Value::from)
                    .unwrap_or(Value::Null),
            )
        } else {
            let detail = if live_verify_requested {
                "未配置可探测的机构网关地址，已跳过在线网关校验"
            } else {
                "未开启实时联网校验（live_verify=false），无法确认票据是否仍然有效"
            };
            (
                "skipped",
                "未执行在线网关探测",
                detail.to_string(),
                Value::Null,
                false,
                Value::Null,
                Value::Null,
            )
        };

    // Layer 3: publisher / anti-bot signal
    let (l3_status, l3_label, l3_detail, l3_outcome, l3_anti_bot) =
        if let Some(sig) = publisher_signal {
            let st = if sig.anti_bot_detected {
                "fail"
            } else if sig
                .sample_outcome
                .as_deref()
                .is_some_and(|s| s.eq_ignore_ascii_case("ok") || s.eq_ignore_ascii_case("pdf_ok"))
            {
                "pass"
            } else {
                "unknown"
            };
            let lbl = if sig.anti_bot_detected {
                "出版社触发反爬/限流"
            } else if st == "pass" {
                "出版社样本访问通过"
            } else {
                "出版社状态未知"
            };
            (
                st,
                lbl,
                sig.detail_zh.clone(),
                sig.sample_outcome
                    .as_deref()
                    .map(Value::from)
                    .unwrap_or(Value::Null),
                sig.anti_bot_detected,
            )
        } else {
            (
                "skipped",
                "未执行出版社样本校验",
                "尚未进行出版社 PDF 下载样本验证".to_string(),
                Value::Null,
                false,
            )
        };

    // Honest overall verdict (NEVER fake `verified` from local ticket alone!)
    let (verdict_level, headline_zh, explanation_zh, next_action_zh) = if l2_status == "pass"
        && l1_status == "pass"
        && l3_status != "fail"
    {
        (
            "verified",
            "网关在线校验已通过",
            "本地存在登录票据且实时网关探测返回正常响应，未重定向到登录页。",
            if l3_status == "pass" {
                "当前机构访问通道已验证可用，可直接检索与获取论文。"
            } else {
                "可直接尝试获取一篇论文以完成出版社端到端验证。"
            },
        )
    } else if l2_status == "pass" && l3_status == "fail" {
        (
            "partial",
            "网关可达，但出版社触发反爬/限制",
            "机构网关本身响应正常，但出版社返回了 Cloudflare/CAPTCHA/429 等反爬挑战。",
            "请使用浏览器解锁（unlock）完成人机验证后再重试下载。",
        )
    } else if l2_status == "fail" {
        (
            "not_working",
            if l3_anti_bot {
                "被反爬或限流拦截"
            } else {
                "网关校验未通过，会话可能已失效"
            },
            if l2_redirect {
                "实时探测被重定向至登录页或检测到登录表单，本地票据已过期或无效。"
            } else if l3_anti_bot {
                "实时探测遇到 403/429/CAPTCHA 反爬验证。"
            } else {
                "实时网关探测返回非 2xx 错误状态。"
            },
            if l3_anti_bot {
                "请在内置浏览器中打开出版社页面完成验证，或稍后重试。"
            } else {
                "请重新点击“登录学校账号”刷新 WebVPN 票据。"
            },
        )
    } else if l1_status == "fail" {
        (
            "not_working",
            "未检测到有效的机构登录票据",
            "已启用机构访问配置，但本地不存在可用登录票据。",
            "请先完成学校 WebVPN / 统一身份认证登录。",
        )
    } else if l1_status == "pass" {
        (
            "partial",
            "仅检测到本地票据，尚未在线验证",
            "本地存在登录票据（仅代表曾经登录，不代表现在仍有效），当前未完成在线网关校验。",
            "点击“立即在线验证”或发起带 live_verify=true 的诊断以确认票据有效性。",
        )
    } else {
        (
            "untested",
            "尚未配置或验证机构通道",
            "当前未配置高校 WebVPN/代理，也未执行在线网关探测；仍可正常使用开放获取来源。",
            "如需下载校园订阅论文，请粘贴学校 WebVPN 网址完成识别与登录。",
        )
    };

    json!({
        "layer1_ticket": {
            "status": l1_status,
            "label_zh": l1_label,
            "detail_zh": l1_detail,
            "ticket_present": ticket_present,
        },
        "layer2_gateway": {
            "status": l2_status,
            "label_zh": l2_label,
            "detail_zh": l2_detail,
            "http_status": l2_http,
            "redirected_to_login": l2_redirect,
            "latency_ms": l2_latency,
            "checked_at": l2_checked_at,
        },
        "layer3_publisher": {
            "status": l3_status,
            "label_zh": l3_label,
            "detail_zh": l3_detail,
            "sample_outcome": l3_outcome,
            "anti_bot_detected": l3_anti_bot,
        },
        "honest_verdict": {
            "level": verdict_level,
            "headline_zh": headline_zh,
            "explanation_zh": explanation_zh,
            "next_action_zh": next_action_zh,
        },
    })
}

/// Unified provider bridge for live model discovery and connectivity testing.
pub struct ProviderBridge;

impl ProviderBridge {
    /// Handle `native.provider.models`:
    /// `{ base_url, service ("trans"|"embed"), api_key?, profile? }`.
    pub fn handle_models(params: &Value) -> Value {
        let started = Instant::now();
        let service = params
            .get("service")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "trans".to_string());
        if !matches!(service.as_str(), "trans" | "embed") {
            return pf_err(
                "native.provider.models",
                "VALIDATION_ERROR",
                "service must be 'trans' or 'embed'",
                json!({ "service": service }),
                &[],
            );
        }
        let base_url = params
            .get("base_url")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if !validate_http_url_basic(base_url) {
            return pf_err(
                "native.provider.models",
                "VALIDATION_ERROR",
                "base_url must be a valid http(s) URL",
                json!({ "service": service }),
                &[],
            );
        }
        let keyring_kind = if service == "embed" {
            "embedding"
        } else {
            "trans"
        };
        let profile = params
            .get("profile")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let api_key = params
            .get("api_key")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| auth_ops::read_secret_with_fallback(keyring_kind, profile));

        match fetch_models_http(base_url, api_key.as_deref()) {
            Ok(all_models) => {
                let models = filter_models_for_service(all_models, &service);
                let total = models.len();
                pf_ok(
                    "native.provider.models",
                    json!({
                        "models": models,
                        "total": total,
                        "elapsed_ms": started.elapsed().as_millis() as u64,
                    }),
                )
            }
            Err((status, message)) => pf_err(
                "native.provider.models",
                "PROVIDER_UNREACHABLE",
                &message,
                json!({
                    "service": service,
                    "status": status,
                    "elapsed_ms": started.elapsed().as_millis() as u64,
                }),
                &[],
            ),
        }
    }

    /// Handle `native.provider.test`:
    /// `{ service ("trans"|"embed"|"ocr"|"easyscholar"), provider?, base_url?, model?, api_key? }`.
    pub fn handle_test(vault: Option<&Path>, params: &Value) -> Value {
        let service = params
            .get("service")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_ascii_lowercase())
            .unwrap_or_default();
        if !matches!(service.as_str(), "trans" | "embed" | "ocr" | "easyscholar") {
            return pf_err(
                "native.provider.test",
                "VALIDATION_ERROR",
                "service must be one of trans|embed|ocr|easyscholar",
                json!({ "service": service }),
                &[],
            );
        }

        let started = Instant::now();
        let explicit_empty_key = params
            .get("api_key")
            .and_then(Value::as_str)
            .is_some_and(|s| s.trim().is_empty());
        let override_key = params
            .get("api_key")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);

        match service.as_str() {
            "trans" | "embed" => {
                let default_base = if service == "embed" {
                    let configured = resolve_canonical_string(vault, "vector_db_api_base", "");
                    if configured.is_empty() {
                        "https://api.openai.com/v1".to_string()
                    } else {
                        configured
                    }
                } else {
                    resolve_canonical_string(vault, "trans_base_url", "https://api.deepseek.com/v1")
                };
                let base_url = params
                    .get("base_url")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&default_base);
                let provider = params
                    .get("provider")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or("");
                if service == "embed"
                    && (provider.eq_ignore_ascii_case("onnx_local")
                        || base_url.starts_with("local://"))
                {
                    let embed_bin = crate::embed_bridge::resolve_embed_binary();
                    let models_dir = crate::probe_ops::default_models_dir();
                    let has_models = models_dir
                        .as_deref()
                        .is_some_and(crate::probe_ops::has_local_model_files);
                    let latency_ms = started.elapsed().as_millis() as u64;
                    if embed_bin.is_some() && has_models {
                        return pf_ok(
                            "native.provider.test",
                            json!({
                                "reachable": true,
                                "latency_ms": latency_ms,
                                "local_ready": true,
                                "message": "Local embedding binary and model files ready",
                            }),
                        );
                    }
                    let msg = if embed_bin.is_none() {
                        "paperforge-embed binary not found for local embedding"
                    } else {
                        "Local embedding model files not found under ~/.paperforge/models"
                    };
                    return pf_ok(
                        "native.provider.test",
                        json!({
                            "reachable": false,
                            "latency_ms": latency_ms,
                            "local_ready": false,
                            "embed_binary_available": embed_bin.is_some(),
                            "local_model_ready": has_models,
                            "message": msg,
                        }),
                    );
                }
                if !validate_http_url_basic(base_url) {
                    return pf_ok(
                        "native.provider.test",
                        json!({
                            "reachable": false,
                            "latency_ms": 0,
                            "message": "Invalid base URL (expected http:// or https://)",
                        }),
                    );
                }
                let keyring_kind = if service == "embed" {
                    "embedding"
                } else {
                    "trans"
                };
                let emb_profile = if service == "embed" {
                    params
                        .get("profile")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned)
                        .unwrap_or_else(|| {
                            resolve_canonical_string(vault, "embedding_profile", "default")
                        })
                } else {
                    "default".to_string()
                };
                let keyless = if service == "trans" {
                    is_trans_provider_keyless(provider, base_url)
                } else {
                    matches!(provider.to_ascii_lowercase().as_str(), "ollama" | "mock")
                        || (matches!(provider.to_ascii_lowercase().as_str(), "custom" | "")
                            && (is_ollama_like_url(base_url) || is_loopback_base_url(base_url)))
                };
                let api_key = if explicit_empty_key {
                    None
                } else {
                    override_key.or_else(|| {
                        if keyless {
                            None
                        } else if service == "trans" {
                            resolve_trans_api_key()
                        } else {
                            auth_ops::read_secret_with_fallback(keyring_kind, Some(&emb_profile))
                        }
                    })
                };
                // Reject empty API keys on Cloud providers locally without sending a live 401 HTTP request (CN-08).
                if !keyless && api_key.as_deref().map(str::trim).unwrap_or("").is_empty() {
                    return pf_ok(
                        "native.provider.test",
                        json!({
                            "reachable": false,
                            "latency_ms": 0,
                            "message": "API key not configured",
                            "keyless": false,
                        }),
                    );
                }
                let req_model = params
                    .get("model")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());

                match fetch_models_http(base_url, api_key.as_deref()) {
                    Ok(models) => {
                        let latency_ms = started.elapsed().as_millis() as u64;
                        let count = models.len();
                        let model_found = req_model.map(|m| {
                            models
                                .iter()
                                .any(|x| x == m || x.strip_suffix(":latest") == Some(m))
                        });
                        // Never return green `reachable: true` when the user explicitly
                        // requested a model that is missing from the endpoint's model list (CN-08).
                        let missing_requested = matches!(model_found, Some(false));
                        let (reachable, message) = match (req_model, model_found) {
                            (Some(m), Some(true)) => {
                                (true, format!("Connected ({count} models; '{m}' available)"))
                            }
                            (Some(m), Some(false)) => (
                                false,
                                format!(
                                    "Model '{m}' not found on endpoint ({count} models available)"
                                ),
                            ),
                            _ => (true, format!("Connected ({count} models)")),
                        };
                        pf_ok(
                            "native.provider.test",
                            json!({
                                "reachable": reachable,
                                "endpoint_reachable": true,
                                "model_found": model_found,
                                "missing_model": missing_requested,
                                "latency_ms": latency_ms,
                                "message": message,
                                "model_count": count,
                                "keyless": keyless,
                            }),
                        )
                    }
                    Err((_status, msg)) => pf_ok(
                        "native.provider.test",
                        json!({
                            "reachable": false,
                            "endpoint_reachable": false,
                            "latency_ms": started.elapsed().as_millis() as u64,
                            "message": msg,
                            "keyless": keyless,
                        }),
                    ),
                }
            }
            "easyscholar" => {
                let api_key = if explicit_empty_key {
                    None
                } else {
                    override_key.or_else(|| auth_ops::read_secret_with_fallback("easyscholar", None))
                };
                let Some(key) = api_key else {
                    return pf_ok(
                        "native.provider.test",
                        json!({
                            "reachable": false,
                            "latency_ms": 0,
                            "message": "EasyScholar API key not configured",
                        }),
                    );
                };
                let url = format!(
                    "https://www.easyscholar.cc/open/getPublicationRank?secretKey={}&publicationName=Nature",
                    url_encode_query(&key)
                );
                let agent =
                    crate::platform::http_agent_builder(Duration::from_secs(8), Some(&url)).build();
                match agent.get(&url).set("Accept", "application/json").call() {
                    Ok(resp) => {
                        let latency_ms = started.elapsed().as_millis() as u64;
                        let text = resp.into_string().unwrap_or_default();
                        let parsed = serde_json::from_str::<Value>(&text).ok();
                        let api_code = parsed
                            .as_ref()
                            .and_then(|v| v.get("code"))
                            .and_then(Value::as_i64);
                        if parsed.is_none() {
                            pf_ok(
                                "native.provider.test",
                                json!({
                                    "reachable": false,
                                    "latency_ms": latency_ms,
                                    "message": "EasyScholar returned non-JSON response",
                                }),
                            )
                        } else if api_code == Some(200) {
                            pf_ok(
                                "native.provider.test",
                                json!({
                                    "reachable": true,
                                    "latency_ms": latency_ms,
                                    "message": "EasyScholar API connected",
                                }),
                            )
                        } else {
                            let api_msg = parsed
                                .as_ref()
                                .and_then(|v| v.get("msg").and_then(Value::as_str))
                                .unwrap_or("API rejected key or returned unexpected response");
                            pf_ok(
                                "native.provider.test",
                                json!({
                                    "reachable": false,
                                    "latency_ms": latency_ms,
                                    "message": redact_secret(
                                        &format!("EasyScholar error (code {:?}): {api_msg}", api_code),
                                        Some(&key),
                                    ),
                                }),
                            )
                        }
                    }
                    Err(ureq::Error::Status(code, _)) => pf_ok(
                        "native.provider.test",
                        json!({
                            "reachable": false,
                            "latency_ms": started.elapsed().as_millis() as u64,
                            "message": format!("EasyScholar returned HTTP {code}"),
                        }),
                    ),
                    Err(ureq::Error::Transport(t)) => pf_ok(
                        "native.provider.test",
                        json!({
                            "reachable": false,
                            "latency_ms": started.elapsed().as_millis() as u64,
                            "message": redact_secret(&format!("Connection failed: {t}"), Some(&key)),
                        }),
                    ),
                }
            }
            "ocr" => {
                let cfg_provider = resolve_canonical_string(vault, "ocr_provider", "paddleocr");
                let provider = params
                    .get("provider")
                    .and_then(Value::as_str)
                    .map(|s| s.trim().to_ascii_lowercase())
                    .filter(|s| !s.is_empty())
                    .unwrap_or(cfg_provider);
                if provider == "native_pdf" {
                    let ocr_bin = resolve_sibling_ocr_rs_bin(None);
                    return if let Some(bin_path) = ocr_bin {
                        pf_ok(
                            "native.provider.test",
                            json!({
                                "reachable": true,
                                "latency_ms": started.elapsed().as_millis() as u64,
                                "binary": bin_path.to_string_lossy(),
                                "message": "Native PDF extraction binary ready — no remote endpoint required",
                            }),
                        )
                    } else {
                        pf_ok(
                            "native.provider.test",
                            json!({
                                "reachable": false,
                                "latency_ms": started.elapsed().as_millis() as u64,
                                "message": "paperforge-ocr-rs binary not found for native_pdf OCR",
                            }),
                        )
                    };
                }
                let is_mineru = provider == "mineru";
                let endpoint_owned = if is_mineru {
                    let explicit_url = params
                        .get("base_url")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned)
                        .unwrap_or_else(|| {
                            let cfg_url = resolve_canonical_string(vault, "mineru_api_url", "");
                            if !cfg_url.is_empty() {
                                cfg_url
                            } else {
                                env::var("MINERU_API_URL")
                                    .or_else(|_| env::var("MINERU_API_BASE_URL"))
                                    .unwrap_or_default()
                            }
                        });
                    crate::probe_ops::resolve_mineru_probe_endpoint(&explicit_url)
                } else {
                    let default_url = resolve_canonical_string(
                        vault,
                        "paddleocr_job_url",
                        "https://paddleocr.aistudio-app.com/api/v2/ocr/jobs",
                    );
                    params
                        .get("base_url")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned)
                        .unwrap_or(default_url)
                };
                let endpoint = endpoint_owned.as_str();
                if !validate_http_url_basic(endpoint) {
                    return pf_ok(
                        "native.provider.test",
                        json!({
                            "reachable": false,
                            "latency_ms": 0,
                            "message": "Invalid OCR endpoint URL (expected http:// or https://)",
                        }),
                    );
                }
                let ocr_profile = resolve_canonical_string(vault, "ocr_profile", "default");
                let api_key = if explicit_empty_key {
                    None
                } else {
                    override_key
                        .or_else(|| {
                            if is_mineru {
                                ["MINERU_API_KEY", "MINERU_TOKEN", "PAPERFORGE_OCR_API_KEY"]
                                    .iter()
                                    .find_map(|k| {
                                        env::var(k)
                                            .ok()
                                            .map(|v| v.trim().to_string())
                                            .filter(|v| !v.is_empty())
                                    })
                            } else {
                                None
                            }
                        })
                        .or_else(|| auth_ops::read_secret_with_fallback("ocr", Some(&ocr_profile)))
                };
                let Some(token) = api_key else {
                    return pf_ok(
                        "native.provider.test",
                        json!({
                            "reachable": false,
                            "latency_ms": 0,
                            "message": if is_mineru {
                                "MinerU API token not configured"
                            } else {
                                "OCR API token not configured"
                            },
                        }),
                    );
                };
                let agent =
                    crate::platform::http_agent_builder(Duration::from_secs(8), Some(endpoint))
                        .build();
                let body = if is_mineru {
                    "{}".to_string()
                } else {
                    let ocr_model = params
                        .get("model")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned)
                        .unwrap_or_else(|| {
                            resolve_canonical_string(vault, "paddleocr_model", "PaddleOCR-VL-1.6")
                        });
                    json!({ "model": ocr_model }).to_string()
                };
                let resp = agent
                    .post(endpoint)
                    .set("Authorization", &format!("Bearer {token}"))
                    .set("Content-Type", "application/json")
                    .send_string(&body);
                let latency_ms = started.elapsed().as_millis() as u64;
                match resp {
                    Ok(r) => {
                        let status = r.status();
                        let body_text = r.into_string().unwrap_or_default();
                        if status >= 400 {
                            return pf_ok(
                                "native.provider.test",
                                json!({
                                    "reachable": false,
                                    "latency_ms": latency_ms,
                                    "message": format!("OCR endpoint returned HTTP {status}"),
                                }),
                            );
                        }
                        let parsed = serde_json::from_str::<Value>(&body_text).ok();
                        let api_code = parsed
                            .as_ref()
                            .and_then(|v| v.get("code").or_else(|| v.get("errorCode")))
                            .and_then(Value::as_i64);
                        let api_msg = parsed
                            .as_ref()
                            .and_then(|v| {
                                v.get("msg")
                                    .or_else(|| v.get("message"))
                                    .or_else(|| v.get("error"))
                                    .or_else(|| v.get("errorMsg"))
                            })
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        let is_ok_msg = matches!(
                            api_msg.trim().to_ascii_lowercase().as_str(),
                            "" | "ok" | "success"
                        );
                        if parsed.is_none() {
                            pf_ok(
                                "native.provider.test",
                                json!({
                                    "reachable": false,
                                    "latency_ms": latency_ms,
                                    "message": "OCR endpoint returned non-JSON HTTP 200 response",
                                }),
                            )
                        } else if (is_mineru && !matches!(api_code, Some(0) | Some(200)))
                            || (!is_mineru
                                && (api_code.is_some_and(|c| c != 0 && c != 200)
                                    || (api_code.is_none() && !is_ok_msg)))
                        {
                            pf_ok(
                                "native.provider.test",
                                json!({
                                    "reachable": false,
                                    "latency_ms": latency_ms,
                                    "api_code": api_code,
                                    "message": redact_secret(
                                        &format!(
                                            "{} API error (code {:?}): {}",
                                            if is_mineru { "MinerU" } else { "OCR" },
                                            api_code,
                                            if api_msg.is_empty() { "rejected probe" } else { api_msg }
                                        ),
                                        Some(&token),
                                    ),
                                }),
                            )
                        } else {
                            pf_ok(
                                "native.provider.test",
                                json!({
                                    "reachable": true,
                                    "latency_ms": latency_ms,
                                    "message": format!("OCR endpoint reachable (HTTP {status})"),
                                }),
                            )
                        }
                    }
                    Err(ureq::Error::Status(code, _)) => match code {
                        401 | 403 => pf_ok(
                            "native.provider.test",
                            json!({
                                "reachable": false,
                                "latency_ms": latency_ms,
                                "message": format!("Authentication failed (HTTP {code})"),
                            }),
                        ),
                        _ => pf_ok(
                            "native.provider.test",
                            json!({
                                "reachable": false,
                                "latency_ms": latency_ms,
                                "message": format!("OCR endpoint returned HTTP {code}"),
                            }),
                        ),
                    },
                    Err(ureq::Error::Transport(t)) => pf_ok(
                        "native.provider.test",
                        json!({
                            "reachable": false,
                            "latency_ms": latency_ms,
                            "message": redact_secret(&format!("Connection failed: {t}"), Some(&token)),
                        }),
                    ),
                }
            }
            _ => unreachable!(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = env::temp_dir().join(format!(
            "pf_tool_bridges_{tag}_{}_{nanos}",
            std::process::id()
        ));
        let _ = fs::create_dir_all(&dir);
        dir
    }

    fn write_dummy_exec(path: &Path) {
        if let Some(p) = path.parent() {
            let _ = fs::create_dir_all(p);
        }
        fs::write(path, b"dummy").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o755));
        }
    }

    #[test]
    fn binary_resolution_priority_env_then_sibling_then_path() {
        let root = make_temp_dir("resolve");
        let env_dir = root.join("env");
        let exe_dir = root.join("exe");
        let path_dir = root.join("path");
        let bin_name = if cfg!(windows) {
            "paperforge-trans.exe"
        } else {
            "paperforge-trans"
        };
        let env_bin = env_dir.join(bin_name);
        let sib_bin = exe_dir.join(bin_name);
        let path_bin = path_dir.join(bin_name);
        let fake_exe = exe_dir.join("paperforge-daemon");

        write_dummy_exec(&env_bin);
        write_dummy_exec(&sib_bin);
        write_dummy_exec(&path_bin);
        let path_os = env::join_paths([&path_dir]).unwrap();

        // 1. Env override wins
        let got = resolve_companion_binary_with(
            Some(env_bin.to_str().unwrap()),
            Some(&fake_exe),
            Some(&path_os),
            "paperforge-trans",
        );
        assert_eq!(got.as_deref(), Some(env_bin.as_path()));

        // 2. Sibling wins when env override absent or missing
        let got = resolve_companion_binary_with(
            Some(root.join("missing.exe").to_str().unwrap()),
            Some(&fake_exe),
            Some(&path_os),
            "paperforge-trans",
        );
        assert_eq!(got.as_deref(), Some(sib_bin.as_path()));

        // 3. PATH wins when env and sibling absent
        let _ = fs::remove_file(&sib_bin);
        let got = resolve_companion_binary_with(
            None,
            Some(&fake_exe),
            Some(&path_os),
            "paperforge-trans",
        );
        assert_eq!(got.as_deref(), Some(path_bin.as_path()));

        // 4. None when absent everywhere
        let _ = fs::remove_file(&path_bin);
        let got = resolve_companion_binary_with(
            None,
            Some(&fake_exe),
            Some(&path_os),
            "paperforge-trans",
        );
        assert!(got.is_none());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn absent_binaries_return_graceful_unavailable_status() {
        let _g = crate::platform::env_test_lock();
        let old_trans = env::var_os("PAPERFORGE_TRANS_BIN");
        let old_fetch = env::var_os("PAPERFORGE_FETCH_BIN");
        let old_path = env::var_os("PATH");
        env::remove_var("PAPERFORGE_TRANS_BIN");
        env::remove_var("PAPERFORGE_FETCH_BIN");
        env::set_var("PATH", "");

        let ts = TransBridge::status();
        assert_eq!(ts["ok"], true);
        assert_eq!(ts["data"]["available"], false);
        assert!(ts["data"]["program"].is_null());

        let fs_status = FetchBridge::status();
        assert_eq!(fs_status["ok"], true);
        assert_eq!(fs_status["data"]["available"], false);
        assert!(fs_status["data"]["program"].is_null());
        assert!(fs_status["data"]["chrome_session_ready"].is_boolean());

        let fr = FetchBridge::handle_run(None, &json!({ "query": "10.1000/test" }));
        assert_eq!(fr["ok"], false);
        assert_eq!(fr["error"]["code"], "FETCH_UNAVAILABLE");

        if let Some(v) = old_trans {
            env::set_var("PAPERFORGE_TRANS_BIN", v);
        }
        if let Some(v) = old_fetch {
            env::set_var("PAPERFORGE_FETCH_BIN", v);
        }
        if let Some(v) = old_path {
            env::set_var("PATH", v);
        }
    }

    #[test]
    fn trans_layout_cache_fast_path_returns_without_spawning() {
        let _g = crate::platform::env_test_lock();
        let old_trans = env::var_os("PAPERFORGE_TRANS_BIN");
        let old_path = env::var_os("PATH");
        env::remove_var("PAPERFORGE_TRANS_BIN");
        env::set_var("PATH", "");

        let vault = make_temp_dir("trans_cache");
        fs::write(
            vault.join("paperforge.json"),
            json!({
                "schema_version": 2,
                "vault_config": { "system_dir": ".paperforge" },
                "trans_target_lang": "zh"
            })
            .to_string(),
        )
        .unwrap();

        let (_ocr_dir, cache_path) = trans_layout_cache_path(&vault, "ABCD1234", "zh");
        fs::create_dir_all(cache_path.parent().unwrap()).unwrap();
        let cached_payload = json!({
            "schema_version": 1,
            "target_lang": "zh",
            "pages": [
                { "page": 1, "blocks": [{ "id": "b1", "text": "你好" }] },
                { "page": 2, "blocks": [{ "id": "b2", "text": "世界" }] }
            ]
        });
        fs::write(&cache_path, serde_json::to_vec(&cached_payload).unwrap()).unwrap();

        // Hit: requested pages [1, 2] are already cached -> succeeds even with binary absent!
        let hit = TransBridge::handle_layout(
            Some(&vault),
            &json!({ "paper_key": "ABCD1234", "pages": [1, 2] }),
        );
        assert_eq!(hit["ok"], true, "{hit}");
        assert_eq!(hit["data"]["cached"], true);
        assert_eq!(hit["data"]["target_lang"], "zh");
        assert_eq!(hit["data"]["layout"], cached_payload);

        // Miss: page 3 is not covered -> attempts companion binary -> graceful TRANS_UNAVAILABLE
        let miss = TransBridge::handle_layout(
            Some(&vault),
            &json!({ "paper_key": "ABCD1234", "pages": [1, 3] }),
        );
        assert_eq!(miss["ok"], false);
        assert_eq!(miss["error"]["code"], "TRANS_UNAVAILABLE");

        // Force bypasses cache -> graceful TRANS_UNAVAILABLE when binary absent
        let forced = TransBridge::handle_layout(
            Some(&vault),
            &json!({ "paper_key": "ABCD1234", "pages": [1], "force": true }),
        );
        assert_eq!(forced["ok"], false);
        assert_eq!(forced["error"]["code"], "TRANS_UNAVAILABLE");

        // Rejects path traversal in paper_key
        let bad = TransBridge::handle_layout(
            Some(&vault),
            &json!({ "paper_key": "../escape", "pages": [1] }),
        );
        assert_eq!(bad["ok"], false);
        assert_eq!(bad["error"]["code"], "VALIDATION_ERROR");

        if let Some(v) = old_trans {
            env::set_var("PAPERFORGE_TRANS_BIN", v);
        }
        if let Some(v) = old_path {
            env::set_var("PATH", v);
        }
        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn cache_covers_pages_supports_array_and_object_shapes() {
        let obj_layout = json!({ "pages": { "1": {}, "3": {} } });
        assert!(cache_covers_pages(&obj_layout, Some(&[1, 3])));
        assert!(!cache_covers_pages(&obj_layout, Some(&[1, 2])));

        let int_layout = json!({ "pages": [1, 2] });
        assert!(cache_covers_pages(&int_layout, Some(&[2])));
        assert!(!cache_covers_pages(&int_layout, Some(&[4])));

        let empty_layout = json!({ "pages": [] });
        assert!(!cache_covers_pages(&empty_layout, None));
        assert!(!cache_covers_pages(&empty_layout, Some(&[1])));

        // Exact paperforge-trans v0.2.0 trans-layout.zh.json schema
        let v020_layout = json!({
            "schema_version": 1,
            "doc_id": "DEMO1234",
            "target_lang": "zh",
            "page_count": 2,
            "translated_pages": [1],
            "blocks": [
                { "block_id": "b1", "page": 1, "translated_text": "你好" }
            ]
        });
        assert!(cache_covers_pages(&v020_layout, Some(&[1])));
        assert!(!cache_covers_pages(&v020_layout, Some(&[1, 2])));
        assert!(cache_covers_pages(&v020_layout, None));
    }

    #[test]
    fn parse_last_jsonl_object_extracts_final_result_line() {
        let sample = concat!(
            "{\"event\":\"resolving\",\"query\":\"10.1000/xyz\"}\n",
            "{\"event\":\"downloading\",\"bytes_done\":1024,\"bytes_total\":2048}\n",
            "{\"status\":\"ok\",\"zotero_key\":\"ABCD1234\",\"zotero_collection\":\"CERV1234\"}\n",
            "\n"
        );
        let parsed = parse_last_jsonl_object(sample.as_bytes()).expect("last JSONL object");
        assert_eq!(parsed["status"], "ok");
        assert_eq!(parsed["zotero_key"], "ABCD1234");
        assert_eq!(parsed["zotero_collection"], "CERV1234");

        let single = "{\"ok\":true}";
        assert_eq!(
            parse_last_jsonl_object(single.as_bytes()).unwrap()["ok"],
            true
        );

        let non_object = "[1,2,3]\nplain log line\n";
        assert!(parse_last_jsonl_object(non_object.as_bytes()).is_none());
    }

    #[test]
    fn trans_pdf_cache_fast_path_and_missing_binary_error() {
        let _g = crate::platform::env_test_lock();
        let old_trans = env::var_os("PAPERFORGE_TRANS_BIN");
        let old_path = env::var_os("PATH");
        env::remove_var("PAPERFORGE_TRANS_BIN");
        env::set_var("PATH", "");

        let vault = make_temp_dir("trans_pdf_cache");
        fs::write(
            vault.join("paperforge.json"),
            json!({
                "schema_version": 2,
                "vault_config": { "system_dir": ".paperforge" },
                "trans_target_lang": "zh"
            })
            .to_string(),
        )
        .unwrap();

        let (ocr_dir, canonical, _candidates) = trans_pdf_cache_paths(&vault, "PDFKEY01", "zh");
        fs::create_dir_all(&ocr_dir).unwrap();
        // Recompute canonical after ocr_dir exists -> <ocr_dir>/derived/translated.zh.pdf
        let (_ocr2, canonical_ocr, _cand2) = trans_pdf_cache_paths(&vault, "PDFKEY01", "zh");
        assert_eq!(
            canonical_ocr,
            ocr_dir.join("derived").join("translated.zh.pdf")
        );
        assert!(canonical.ends_with("translated.zh.pdf"));

        // Missing cache + missing binary -> graceful TRANS_UNAVAILABLE
        let miss = TransBridge::handle_pdf(Some(&vault), &json!({ "paper_key": "PDFKEY01" }));
        assert_eq!(miss["ok"], false);
        assert_eq!(miss["error"]["code"], "TRANS_UNAVAILABLE");

        // Tiny corrupt file (<= 100 bytes) is treated as a cache miss
        fs::create_dir_all(canonical_ocr.parent().unwrap()).unwrap();
        fs::write(&canonical_ocr, b"%PDF-tiny").unwrap();
        let tiny = TransBridge::handle_pdf(Some(&vault), &json!({ "paper_key": "PDFKEY01" }));
        assert_eq!(tiny["ok"], false);
        assert_eq!(tiny["error"]["code"], "TRANS_UNAVAILABLE");

        // Valid cached PDF (> 100 bytes) hits <1ms fast-path even with binary absent
        let fake_pdf = format!("%PDF-1.4\n{}", "x".repeat(200));
        fs::write(&canonical_ocr, fake_pdf.as_bytes()).unwrap();
        let hit = TransBridge::handle_pdf(Some(&vault), &json!({ "paper_key": "PDFKEY01" }));
        assert_eq!(hit["ok"], true, "{hit}");
        assert_eq!(hit["data"]["cached"], true);
        assert_eq!(hit["data"]["paper_key"], "PDFKEY01");
        assert_eq!(hit["data"]["target_lang"], "zh");
        assert_eq!(hit["data"]["size_bytes"], fake_pdf.len() as u64);
        assert!(hit["data"]["elapsed_ms"].as_u64().unwrap_or(9999) < 1000);
        assert_eq!(
            PathBuf::from(hit["data"]["pdf_path"].as_str().unwrap()),
            canonical_ocr
        );

        // Alternate legacy path <ocr_dir>/translated.zh.pdf also hits cache
        let _ = fs::remove_file(&canonical_ocr);
        let legacy_path = ocr_dir.join("translated.zh.pdf");
        fs::write(&legacy_path, fake_pdf.as_bytes()).unwrap();
        let legacy_hit = TransBridge::handle_pdf(Some(&vault), &json!({ "paper_key": "PDFKEY01" }));
        assert_eq!(legacy_hit["ok"], true, "{legacy_hit}");
        assert_eq!(legacy_hit["data"]["cached"], true);
        assert_eq!(
            PathBuf::from(legacy_hit["data"]["pdf_path"].as_str().unwrap()),
            legacy_path
        );

        // Force bypasses cache -> graceful TRANS_UNAVAILABLE when binary absent
        let forced = TransBridge::handle_pdf(
            Some(&vault),
            &json!({ "paper_key": "PDFKEY01", "force": true }),
        );
        assert_eq!(forced["ok"], false);
        assert_eq!(forced["error"]["code"], "TRANS_UNAVAILABLE");

        // Rejects path traversal
        let bad = TransBridge::handle_pdf(Some(&vault), &json!({ "paper_key": "../escape" }));
        assert_eq!(bad["ok"], false);
        assert_eq!(bad["error"]["code"], "VALIDATION_ERROR");

        if let Some(v) = old_trans {
            env::set_var("PAPERFORGE_TRANS_BIN", v);
        }
        if let Some(v) = old_path {
            env::set_var("PATH", v);
        }
        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn trans_paper_status_none_done_and_stale() {
        let _g = crate::platform::env_test_lock();
        let old_trans = env::var_os("PAPERFORGE_TRANS_BIN");
        let old_path = env::var_os("PATH");
        env::remove_var("PAPERFORGE_TRANS_BIN");
        env::set_var("PATH", "");

        let vault = make_temp_dir("trans_paper_status");
        fs::write(
            vault.join("paperforge.json"),
            json!({
                "schema_version": 2,
                "vault_config": { "system_dir": ".paperforge" },
                "trans_target_lang": "zh"
            })
            .to_string(),
        )
        .unwrap();
        let src_pdf = vault.join("paper.pdf");
        fs::write(&src_pdf, b"%PDF-1.4\nhello scheme A").unwrap();
        let actual_sha = crate::board_ops::stream_sha256_hex(&src_pdf).unwrap();

        let daemon = NativeControlDaemon::new(None, None);

        // 1. No cache -> status == "none"
        let s_none = TransBridge::handle_paper_status(
            &daemon,
            Some(&vault),
            &json!({ "paper_key": "STAT01", "pdf_path": src_pdf.to_string_lossy() }),
        );
        assert_eq!(s_none["ok"], true, "{s_none}");
        assert_eq!(s_none["data"]["status"], "none");
        assert_eq!(s_none["data"]["cache_bytes"], 0);
        assert_eq!(s_none["data"]["has_trans_bin"], false);
        assert!(s_none["data"]["has_api_key"].is_boolean());

        // 2. Cache WITHOUT OCR bundle -> MUST NOT report status == "done" (PF-P1-21)
        let (ocr_dir, _, _) = trans_cache_json_paths(&vault, "STAT01", "zh");
        fs::create_dir_all(ocr_dir.join("derived")).unwrap();
        let cache_path = ocr_dir.join("derived").join("trans-cache.zh.json");
        let cache_ok = json!({
            "schema_version": 1,
            "source_pdf_sha256": actual_sha,
            "target_lang": "zh",
            "model": "mock",
            "entries": { "h1": "译文" }
        });
        fs::write(&cache_path, serde_json::to_vec(&cache_ok).unwrap()).unwrap();

        let s_missing_bundle = TransBridge::handle_paper_status(
            &daemon,
            Some(&vault),
            &json!({ "paper_key": "STAT01", "pdf_path": src_pdf.to_string_lossy() }),
        );
        assert_eq!(s_missing_bundle["ok"], true, "{s_missing_bundle}");
        assert_eq!(s_missing_bundle["data"]["status"], "stale");
        assert_eq!(s_missing_bundle["data"]["has_ocr_bundle"], false);
        assert_eq!(s_missing_bundle["data"]["ocr_bundle_missing"], true);

        // 2b. Once OCR bundle exists + matching SHA-256 -> status == "done"
        let bundle_dir = ocr_dir.join(".pfocr-bundle");
        fs::create_dir_all(&bundle_dir).unwrap();
        fs::write(bundle_dir.join("bundle.manifest.json"), "{}").unwrap();

        let s_done = TransBridge::handle_paper_status(
            &daemon,
            Some(&vault),
            &json!({ "paper_key": "STAT01", "pdf_path": src_pdf.to_string_lossy() }),
        );
        assert_eq!(s_done["ok"], true, "{s_done}");
        assert_eq!(s_done["data"]["status"], "done");
        assert_eq!(s_done["data"]["has_ocr_bundle"], true);
        assert_eq!(s_done["data"]["ocr_bundle_missing"], false);
        assert!(s_done["data"]["cache_bytes"].as_u64().unwrap_or(0) > 20);
        assert_eq!(
            PathBuf::from(s_done["data"]["cache_path"].as_str().unwrap()),
            cache_path
        );

        // 3. Mismatched SHA-256 cache -> status == "stale"
        let cache_stale = json!({
            "schema_version": 1,
            "source_pdf_sha256": "0000000000000000000000000000000000000000000000000000000000000000",
            "target_lang": "zh",
            "model": "mock",
            "entries": { "h1": "旧译文" }
        });
        fs::write(&cache_path, serde_json::to_vec(&cache_stale).unwrap()).unwrap();

        let s_stale = TransBridge::handle_paper_status(
            &daemon,
            Some(&vault),
            &json!({ "paper_key": "STAT01", "pdf_path": src_pdf.to_string_lossy() }),
        );
        assert_eq!(s_stale["ok"], true, "{s_stale}");
        assert_eq!(s_stale["data"]["status"], "stale");

        // 4. Partial / incomplete cache (complete: false OR tasks_hit < tasks_total) -> status == "stale" + cache_incomplete
        let cache_partial = json!({
            "schema_version": 1,
            "source_pdf_sha256": actual_sha,
            "target_lang": "zh",
            "model": "mock",
            "complete": false,
            "tasks_hit": 12,
            "tasks_total": 40,
            "missing_units": 28,
            "entries": { "h1": "部分译文" }
        });
        fs::write(&cache_path, serde_json::to_vec(&cache_partial).unwrap()).unwrap();

        let s_partial = TransBridge::handle_paper_status(
            &daemon,
            Some(&vault),
            &json!({ "paper_key": "STAT01", "pdf_path": src_pdf.to_string_lossy() }),
        );
        assert_eq!(s_partial["ok"], true, "{s_partial}");
        assert_eq!(s_partial["data"]["status"], "stale");
        assert_eq!(s_partial["data"]["cache_incomplete"], true);
        assert_eq!(s_partial["data"]["tasks_hit"], 12);
        assert_eq!(s_partial["data"]["tasks_total"], 40);
        assert_eq!(s_partial["data"]["missing_units"], 28);

        if let Some(v) = old_trans {
            env::set_var("PAPERFORGE_TRANS_BIN", v);
        }
        if let Some(v) = old_path {
            env::set_var("PATH", v);
        }
        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn trans_render_not_translated_and_in_memory_zero_disk_writes() {
        let _g = crate::platform::env_test_lock();
        let old_trans = env::var_os("PAPERFORGE_TRANS_BIN");
        let old_path = env::var_os("PATH");
        env::remove_var("PAPERFORGE_TRANS_BIN");
        env::set_var("PATH", "");

        let vault = make_temp_dir("trans_render");
        fs::write(
            vault.join("paperforge.json"),
            json!({
                "schema_version": 2,
                "vault_config": { "system_dir": ".paperforge" },
                "trans_target_lang": "zh"
            })
            .to_string(),
        )
        .unwrap();
        let src_pdf = vault.join("paper.pdf");
        fs::write(&src_pdf, b"%PDF-1.4\nsource").unwrap();

        // 1. Uncached -> clean trans.not_translated error with status: "none"
        let missing = TransBridge::handle_render(
            Some(&vault),
            &json!({ "paper_key": "REND01", "pdf_path": src_pdf.to_string_lossy() }),
        );
        assert_eq!(missing["ok"], false);
        assert_eq!(missing["error"]["code"], "trans.not_translated");
        assert_eq!(missing["error"]["details"]["status"], "none");

        // 2. Cached + fake companion binary emitting %PDF- bytes on stdout -> zero disk writes
        let (ocr_dir, _, _) = trans_cache_json_paths(&vault, "REND01", "zh");
        let derived_dir = ocr_dir.join("derived");
        fs::create_dir_all(&derived_dir).unwrap();
        let nested_bundle = ocr_dir.join(".pfocr-bundle");
        fs::create_dir_all(&nested_bundle).unwrap();
        fs::write(nested_bundle.join("bundle.manifest.json"), "{}").unwrap();
        let cache_path = derived_dir.join("trans-cache.zh.json");
        fs::write(
            &cache_path,
            br#"{"schema_version":1,"source_pdf_sha256":"","target_lang":"zh","entries":{"a":"b"}}"#,
        )
        .unwrap();

        #[cfg(windows)]
        {
            let fake_bin = vault.join("fake_trans_render.cmd");
            fs::write(
                &fake_bin,
                "@echo off\r\necho %%PDF-1.4-INRAM\r\nexit /b 0\r\n",
            )
            .unwrap();
            env::set_var("PAPERFORGE_TRANS_BIN", &fake_bin);

            let ok = TransBridge::handle_render(
                Some(&vault),
                &json!({ "paper_key": "REND01", "pdf_path": src_pdf.to_string_lossy() }),
            );
            assert_eq!(ok["ok"], true, "{ok}");
            assert_eq!(ok["data"]["source"], "in_memory_render");
            assert_eq!(ok["data"]["paper_key"], "REND01");
            assert_eq!(ok["data"]["target_lang"], "zh");
            let b64 = ok["data"]["pdf_base64"].as_str().unwrap();
            assert!(b64.starts_with("JVBERi0")); // base64("%PDF-")
            assert!(ok["data"]["bytes"].as_u64().unwrap_or(0) >= 10);
            assert!(ok["data"]["cache_bytes"].as_u64().unwrap_or(0) > 20);

            // Ensure ZERO translated PDF or extra files were written inside derived_dir
            let entries: Vec<String> = fs::read_dir(&derived_dir)
                .unwrap()
                .flatten()
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .collect();
            assert_eq!(entries, vec!["trans-cache.zh.json".to_string()]);
        }

        if let Some(v) = old_trans {
            env::set_var("PAPERFORGE_TRANS_BIN", v);
        } else {
            env::remove_var("PAPERFORGE_TRANS_BIN");
        }
        if let Some(v) = old_path {
            env::set_var("PATH", v);
        }
        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn trans_provider_mapping_and_font_preset_validation() {
        assert_eq!(
            map_trans_cli_provider("deepseek", Some("https://api.deepseek.com/v1")),
            "openai"
        );
        assert_eq!(
            map_trans_cli_provider("siliconflow", Some("https://api.siliconflow.cn/v1")),
            "openai"
        );
        assert_eq!(map_trans_cli_provider("dashscope", None), "openai");
        assert_eq!(map_trans_cli_provider("zhipu", None), "openai");
        assert_eq!(map_trans_cli_provider("openrouter", None), "openai");
        assert_eq!(
            map_trans_cli_provider("custom", Some("http://localhost:11434/v1")),
            "ollama"
        );
        assert_eq!(map_trans_cli_provider("ollama", None), "ollama");
        assert_eq!(map_trans_cli_provider("mock", None), "mock");

        for valid in [
            "medium_serif",
            "editorial_serif",
            "classic_song",
            "modern_sans",
        ] {
            assert!(is_valid_trans_font_preset(valid), "expected valid: {valid}");
        }
        assert!(!is_valid_trans_font_preset("comic_sans"));
        assert!(!is_valid_trans_font_preset(""));
    }

    #[test]
    fn provider_models_and_test_with_mock_http_server() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock server");
        let addr = listener.local_addr().unwrap();
        let secret = "sk-test-super-secret-999";

        let handle = std::thread::spawn(move || {
            for _ in 0..4 {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req_str = String::from_utf8_lossy(&buf[..n]);
                let first_line = req_str.lines().next().unwrap_or("");
                let has_auth = req_str
                    .to_ascii_lowercase()
                    .contains(&format!("authorization: bearer {secret}").to_ascii_lowercase());

                let (status, body) = if first_line.starts_with("GET /v1/models ") {
                    if !has_auth {
                        (
                            "401 Unauthorized",
                            r#"{"error":{"message":"bad key sk-test-super-secret-999"}}"#,
                        )
                    } else {
                        (
                            "200 OK",
                            r#"{"data":[
                                {"id":"deepseek-chat"},
                                {"id":"gpt-4o-mini"},
                                {"id":"text-embedding-3-small"},
                                {"id":"BAAI/bge-m3"},
                                {"id":"whisper-1"},
                                {"id":"tts-1"},
                                {"id":"dall-e-3"},
                                {"id":"qwen3-embedding-8b"}
                            ]}"#,
                        )
                    }
                } else {
                    ("404 Not Found", r#"{"error":"not found"}"#)
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();
            }
        });

        let base_url = format!("http://{addr}/v1");

        // 1. trans models excludes embed/bge/whisper/tts/dall-e
        let trans_res = ProviderBridge::handle_models(&json!({
            "base_url": base_url,
            "service": "trans",
            "api_key": secret,
        }));
        assert_eq!(trans_res["ok"], true, "{trans_res}");
        let tmodels: Vec<&str> = trans_res["data"]["models"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        assert_eq!(tmodels, vec!["deepseek-chat", "gpt-4o-mini"]);
        assert_eq!(trans_res["data"]["total"], 2);
        assert!(!trans_res.to_string().contains(secret));

        // 2. embed models prioritizes/filters embedding models
        let embed_res = ProviderBridge::handle_models(&json!({
            "base_url": base_url,
            "service": "embed",
            "api_key": secret,
        }));
        assert_eq!(embed_res["ok"], true, "{embed_res}");
        let emodels: Vec<&str> = embed_res["data"]["models"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        assert_eq!(
            emodels,
            vec![
                "BAAI/bge-m3",
                "qwen3-embedding-8b",
                "text-embedding-3-small"
            ]
        );

        // 3. provider.test reachable == true with model_count
        let test_ok = ProviderBridge::handle_test(
            None,
            &json!({
                "service": "trans",
                "base_url": base_url,
                "model": "deepseek-chat",
                "api_key": secret,
            }),
        );
        assert_eq!(test_ok["ok"], true, "{test_ok}");
        assert_eq!(test_ok["data"]["reachable"], true);
        assert_eq!(test_ok["data"]["model_count"], 8);
        assert!(test_ok["data"]["message"]
            .as_str()
            .unwrap()
            .contains("deepseek-chat"));
        assert!(!test_ok.to_string().contains(secret));

        // 4. provider.test auth fail never leaks secret
        let test_401 = ProviderBridge::handle_test(
            None,
            &json!({
                "service": "trans",
                "base_url": base_url,
                "api_key": "wrong-key",
            }),
        );
        assert_eq!(test_401["ok"], true, "{test_401}");
        assert_eq!(test_401["data"]["reachable"], false);
        assert!(test_401["data"]["message"]
            .as_str()
            .unwrap()
            .contains("401"));
        assert!(!test_401.to_string().contains(secret));

        // 5. EasyScholar missing key + OCR native_pdf
        let es_missing =
            ProviderBridge::handle_test(None, &json!({ "service": "easyscholar", "api_key": "" }));
        assert_eq!(es_missing["ok"], true);
        assert_eq!(es_missing["data"]["reachable"], false);
        assert_eq!(es_missing["data"]["latency_ms"], 0);

        let old_ocr_bin = env::var_os("PAPERFORGE_OCR_BIN");
        let old_emb_bin = env::var_os("PAPERFORGE_EMBED_BIN");
        let old_pf_home = env::var_os("PAPERFORGE_HOME");
        let fake_dir = make_temp_dir("provider_honesty");
        env::remove_var("PAPERFORGE_OCR_BIN");
        env::remove_var("PAPERFORGE_EMBED_BIN");
        env::set_var("PAPERFORGE_HOME", &fake_dir);

        let ocr_native_missing = ProviderBridge::handle_test(
            None,
            &json!({ "service": "ocr", "provider": "native_pdf" }),
        );
        assert_eq!(ocr_native_missing["ok"], true);
        assert_eq!(ocr_native_missing["data"]["reachable"], false);

        let fake_ocr_bin = fake_dir.join(if cfg!(windows) {
            "paperforge-ocr-rs.exe"
        } else {
            "paperforge-ocr-rs"
        });
        write_dummy_exec(&fake_ocr_bin);
        env::set_var("PAPERFORGE_OCR_BIN", &fake_ocr_bin);

        let ocr_native = ProviderBridge::handle_test(
            None,
            &json!({ "service": "ocr", "provider": "native_pdf" }),
        );
        assert_eq!(ocr_native["ok"], true);
        assert_eq!(ocr_native["data"]["reachable"], true);

        let embed_local_missing = ProviderBridge::handle_test(
            None,
            &json!({ "service": "embed", "provider": "onnx_local", "base_url": "local://model2vec" }),
        );
        assert_eq!(embed_local_missing["ok"], true);
        assert_eq!(embed_local_missing["data"]["reachable"], false);

        if let Some(v) = old_ocr_bin { env::set_var("PAPERFORGE_OCR_BIN", v); } else { env::remove_var("PAPERFORGE_OCR_BIN"); }
        if let Some(v) = old_emb_bin { env::set_var("PAPERFORGE_EMBED_BIN", v); } else { env::remove_var("PAPERFORGE_EMBED_BIN"); }
        if let Some(v) = old_pf_home { env::set_var("PAPERFORGE_HOME", v); } else { env::remove_var("PAPERFORGE_HOME"); }
        let _ = fs::remove_dir_all(&fake_dir);

        let _ = handle.join();
    }

    #[test]
    fn fetch_schools_configure_and_diagnostics_roundtrip() {
        let _g = crate::platform::env_test_lock();
        let old_fetch = env::var_os("PAPERFORGE_FETCH_BIN");
        let old_data = env::var_os("PAPERFORGE_FETCH_DATA_DIR");
        let old_path = env::var_os("PATH");
        let old_http_proxy = env::var_os("HTTP_PROXY");
        let old_https_proxy = env::var_os("HTTPS_PROXY");
        let old_http_proxy_l = env::var_os("http_proxy");
        let old_https_proxy_l = env::var_os("https_proxy");
        let old_fetch_proxy = env::var_os("PAPERFORGE_FETCH_NETWORK_PROXY");
        env::remove_var("HTTP_PROXY");
        env::remove_var("HTTPS_PROXY");
        env::remove_var("http_proxy");
        env::remove_var("https_proxy");
        env::remove_var("PAPERFORGE_FETCH_NETWORK_PROXY");

        let root = make_temp_dir("fetch_cfg_diag");
        let data_dir = root.join("fetch-data");
        env::set_var("PAPERFORGE_FETCH_DATA_DIR", &data_dir);
        env::remove_var("PAPERFORGE_FETCH_BIN");
        env::set_var("PATH", "");

        // Clear cache so this test loads fresh
        {
            let mut c = SCHOOLS_CACHE.lock().unwrap_or_else(|e| e.into_inner());
            *c = None;
        }

        // Absent binary -> graceful diagnostics
        let diag_absent = FetchBridge::handle_diagnostics();
        assert_eq!(diag_absent["ok"], true);
        assert_eq!(diag_absent["data"]["available"], false);
        assert_eq!(diag_absent["data"]["network_mode"], "oa_only");

        // Configure writes config.env cleanly without echoing secrets
        let cfg_res = FetchBridge::handle_configure(&json!({
            "school_id": "zju",
            "school_name": "Zhejiang University",
            "institution_mode": "webvpn",
            "webvpn_base": "https://webvpn.zju.edu.cn/",
            "webvpn_kind": "wrd",
            "network_proxy": "http://127.0.0.1:7890",
            "unpaywall_email": "me@example.edu",
            "elsevier_api_key": "els-secret-token-xyz",
        }));
        assert_eq!(cfg_res["ok"], true, "{cfg_res}");
        assert!(!cfg_res.to_string().contains("els-secret-token-xyz"));
        assert_eq!(cfg_res["data"]["configured_keys"]["elsevier"], true);
        assert_eq!(cfg_res["data"]["configured_keys"]["openalex"], false);

        // Diagnostics reflects persisted config.env without leaking API key
        let diag_after = FetchBridge::handle_diagnostics();
        assert_eq!(diag_after["ok"], true, "{diag_after}");
        assert_eq!(diag_after["data"]["network_mode"], "proxy");
        assert_eq!(diag_after["data"]["school_id"], "zju");
        assert_eq!(diag_after["data"]["institution_mode"], "webvpn");
        assert_eq!(
            diag_after["data"]["webvpn_base"],
            "https://webvpn.zju.edu.cn"
        );
        assert_eq!(diag_after["data"]["proxy_url"], "http://127.0.0.1:7890");
        assert_eq!(diag_after["data"]["unpaywall_email"], "me@example.edu");
        assert_eq!(diag_after["data"]["configured_keys"]["elsevier"], true);
        assert!(!diag_after.to_string().contains("els-secret-token-xyz"));

        // Invalid institution_mode rejected
        let bad_mode = FetchBridge::handle_configure(&json!({ "institution_mode": "magic" }));
        assert_eq!(bad_mode["ok"], false);
        assert_eq!(bad_mode["error"]["code"], "VALIDATION_ERROR");

        // Login validation rejects bad kind and missing publisher URL
        let bad_login = FetchBridge::handle_login(&json!({ "kind": "unknown" }));
        assert_eq!(bad_login["ok"], false);
        let bad_pub = FetchBridge::handle_login(&json!({ "kind": "publisher" }));
        assert_eq!(bad_pub["ok"], false);

        #[cfg(windows)]
        {
            let fake_fetch = root.join("fake_fetch.cmd");
            let script = "@echo off\r\n\
                if \"%1\"==\"schools\" (\r\n\
                  echo [{\"id\":\"zju\",\"name\":\"Zhejiang University\",\"chinese_name\":\"浙江大学\",\"kind\":\"wrd\",\"webvpn_base\":\"https://webvpn.zju.edu.cn\",\"aliases\":[\"zju\",\"浙大\"]}]\r\n\
                  exit /b 0\r\n\
                )\r\n\
                exit /b 0\r\n";
            fs::write(&fake_fetch, script).unwrap();
            env::set_var("PAPERFORGE_FETCH_BIN", &fake_fetch);

            let s1 = FetchBridge::handle_schools(&json!({ "refresh": true }));
            assert_eq!(s1["ok"], true, "{s1}");
            assert_eq!(s1["data"]["cached"], false);
            assert_eq!(s1["data"]["schools"][0]["id"], "zju");
            assert_eq!(s1["data"]["schools"][0]["kind"], "wrd");

            // Second call hits in-memory cache
            let s2 = FetchBridge::handle_schools(&json!({}));
            assert_eq!(s2["ok"], true, "{s2}");
            assert_eq!(s2["data"]["cached"], true);
            assert_eq!(s2["data"]["schools"].as_array().unwrap().len(), 1);
        }

        // Clear cache so we don't pollute other tests
        {
            let mut c = SCHOOLS_CACHE.lock().unwrap_or_else(|e| e.into_inner());
            *c = None;
        }
        if let Some(v) = old_fetch {
            env::set_var("PAPERFORGE_FETCH_BIN", v);
        } else {
            env::remove_var("PAPERFORGE_FETCH_BIN");
        }
        if let Some(v) = old_data {
            env::set_var("PAPERFORGE_FETCH_DATA_DIR", v);
        } else {
            env::remove_var("PAPERFORGE_FETCH_DATA_DIR");
        }
        if let Some(v) = old_path {
            env::set_var("PATH", v);
        }
        if let Some(v) = old_http_proxy {
            env::set_var("HTTP_PROXY", v);
        }
        if let Some(v) = old_https_proxy {
            env::set_var("HTTPS_PROXY", v);
        }
        if let Some(v) = old_http_proxy_l {
            env::set_var("http_proxy", v);
        }
        if let Some(v) = old_https_proxy_l {
            env::set_var("https_proxy", v);
        }
        if let Some(v) = old_fetch_proxy {
            env::set_var("PAPERFORGE_FETCH_NETWORK_PROXY", v);
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(windows)]
    #[test]
    fn trans_render_forwards_font_preset_flag() {
        let _g = crate::platform::env_test_lock();
        let old_trans = env::var_os("PAPERFORGE_TRANS_BIN");
        let old_path = env::var_os("PATH");

        let vault = make_temp_dir("trans_render_preset");
        fs::write(
            vault.join("paperforge.json"),
            json!({
                "schema_version": 2,
                "vault_config": { "system_dir": ".paperforge" },
                "trans_target_lang": "zh",
                "trans_font_preset": "editorial_serif"
            })
            .to_string(),
        )
        .unwrap();
        let src_pdf = vault.join("paper.pdf");
        fs::write(&src_pdf, b"%PDF-1.4\nsource").unwrap();

        let (ocr_dir, _, _) = trans_cache_json_paths(&vault, "PRESET01", "zh");
        let derived_dir = ocr_dir.join("derived");
        fs::create_dir_all(&derived_dir).unwrap();
        let nested_bundle = ocr_dir.join(".pfocr-bundle");
        fs::create_dir_all(&nested_bundle).unwrap();
        fs::write(nested_bundle.join("bundle.manifest.json"), "{}").unwrap();
        fs::write(
            derived_dir.join("trans-cache.zh.json"),
            br#"{"schema_version":1,"source_pdf_sha256":"","target_lang":"zh","entries":{"a":"b"}}"#,
        )
        .unwrap();

        let args_log = vault.join("args.txt");
        let fake_bin = vault.join("fake_trans_args.cmd");
        fs::write(
            &fake_bin,
            format!(
                "@echo off\r\n> \"{}\" echo %*\r\necho %%PDF-1.4-PRESET\r\nexit /b 0\r\n",
                args_log.to_string_lossy()
            ),
        )
        .unwrap();
        env::set_var("PAPERFORGE_TRANS_BIN", &fake_bin);
        env::set_var("PATH", "");

        let ok = TransBridge::handle_render(
            Some(&vault),
            &json!({ "paper_key": "PRESET01", "pdf_path": src_pdf.to_string_lossy() }),
        );
        assert_eq!(ok["ok"], true, "{ok}");
        let captured = fs::read_to_string(&args_log).unwrap();
        assert!(
            captured.contains("--font-preset editorial_serif"),
            "expected --font-preset editorial_serif in: {captured}"
        );
        let expected_b = format!("-b {}", nested_bundle.to_string_lossy());
        assert!(
            captured.contains(&expected_b)
                || captured.contains(&format!("-b \"{}\"", nested_bundle.to_string_lossy())),
            "expected {expected_b} in: {captured}"
        );

        // Also verify wikilink explicit pdf_path resolves cleanly
        let wiki_res = resolve_source_pdf_for_trans(&vault, "PRESET01", Some("[[paper.pdf]]"));
        assert_eq!(wiki_res, Some(src_pdf.clone()));

        if let Some(v) = old_trans {
            env::set_var("PAPERFORGE_TRANS_BIN", v);
        } else {
            env::remove_var("PAPERFORGE_TRANS_BIN");
        }
        if let Some(v) = old_path {
            env::set_var("PATH", v);
        }
        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn trans_keyless_ollama_and_loopback_readiness() {
        let _guard = crate::platform::env_test_lock();
        assert!(is_loopback_base_url("http://127.0.0.1:11434/v1"));
        assert!(is_loopback_base_url("http://localhost:8080/v1"));
        assert!(is_loopback_base_url("http://[::1]:11434/v1"));
        assert!(!is_loopback_base_url("https://api.openai.com/v1"));

        assert!(is_trans_provider_keyless(
            "ollama",
            "http://10.0.0.5:11434/v1"
        ));
        assert!(is_trans_provider_keyless("mock", ""));
        assert!(is_trans_provider_keyless(
            "custom",
            "http://127.0.0.1:11434/v1"
        ));
        assert!(is_trans_provider_keyless(
            "custom",
            "http://localhost:8080/v1"
        ));
        assert!(is_trans_provider_keyless("", "http://[::1]:11434/v1"));
        assert!(!is_trans_provider_keyless(
            "custom",
            "https://api.openai.com/v1"
        ));
        assert!(!is_trans_provider_keyless(
            "deepseek",
            "http://127.0.0.1:11434/v1"
        ));

        let old_pf_key = env::var_os("PAPERFORGE_TRANS_API_KEY");
        let old_oa_key = env::var_os("OPENAI_API_KEY");
        env::remove_var("PAPERFORGE_TRANS_API_KEY");
        env::remove_var("OPENAI_API_KEY");

        let vault = make_temp_dir("keyless-ollama");
        fs::write(
            vault.join("paperforge.json"),
            json!({
                "schema_version": 2,
                "vault_config": { "system_dir": ".paperforge" },
                "trans_provider": "custom",
                "trans_base_url": "http://127.0.0.1:11434/v1",
                "trans_model": "hy-mt2-translate:latest",
                "trans_target_lang": "zh"
            })
            .to_string(),
        )
        .unwrap();

        let daemon = NativeControlDaemon::new(None, None);
        let st = TransBridge::handle_paper_status(
            &daemon,
            Some(&vault),
            &json!({ "paper_key": "OLLAMA01" }),
        );
        assert_eq!(st["ok"], true, "{st}");
        assert_eq!(st["data"]["keyless"], true, "{st}");
        assert_eq!(st["data"]["has_api_key"], true, "{st}");

        // ProviderBridge::handle_test against a real loopback HTTP server with NO key required.
        use std::io::{Read, Write};
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            for _ in 0..2 {
                if let Ok((mut stream, _)) = listener.accept() {
                    let mut buf = [0u8; 2048];
                    let n = stream.read(&mut buf).unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    assert!(
                        !req.to_ascii_lowercase().contains("authorization:"),
                        "keyless loopback request should not send Authorization header: {req}"
                    );
                    let body = r#"{"data":[{"id":"hy-mt2-translate:latest"}]}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = stream.write_all(resp.as_bytes());
                }
            }
        });
        let base_url = format!("http://{addr}/v1");

        let t_trans = ProviderBridge::handle_test(
            Some(&vault),
            &json!({
                "service": "trans",
                "provider": "custom",
                "base_url": base_url,
                "model": "hy-mt2-translate:latest"
            }),
        );
        assert_eq!(t_trans["ok"], true, "{t_trans}");
        assert_eq!(t_trans["data"]["reachable"], true, "{t_trans}");
        assert_eq!(t_trans["data"]["keyless"], true, "{t_trans}");
        assert_eq!(t_trans["data"]["model_count"], 1, "{t_trans}");

        let t_embed = ProviderBridge::handle_test(
            Some(&vault),
            &json!({
                "service": "embed",
                "provider": "custom",
                "base_url": base_url,
                "model": "hy-mt2-translate:latest"
            }),
        );
        assert_eq!(t_embed["ok"], true, "{t_embed}");
        assert_eq!(t_embed["data"]["reachable"], true, "{t_embed}");
        assert_eq!(t_embed["data"]["keyless"], true, "{t_embed}");
        assert_eq!(t_embed["data"]["model_count"], 1, "{t_embed}");

        let _ = server.join();
        if let Some(v) = old_pf_key {
            env::set_var("PAPERFORGE_TRANS_API_KEY", v);
        }
        if let Some(v) = old_oa_key {
            env::set_var("OPENAI_API_KEY", v);
        }
        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn parse_trans_render_cache_miss_extracts_missing_and_hit_counts() {
        let stderr = b"warning: block p4:1: protected\nwarning: render cache missed 151 unit(s) (13/107 tasks hit); fell back to source text\n";
        let parsed = parse_trans_render_cache_miss(stderr).expect("should detect cache miss");
        assert_eq!(parsed.0, 151);
        assert_eq!(parsed.1, 13);
        assert_eq!(parsed.2, 107);
        assert!(parsed.3.contains("151 unit(s)"));

        assert!(parse_trans_render_cache_miss(b"warning: block p4:1: protected\n").is_none());
    }

    #[test]
    fn provider_test_rejects_missing_model_and_empty_cloud_key_locally() {
        let _g = crate::platform::env_test_lock();
        let old_pf_key = env::var_os("PAPERFORGE_TRANS_API_KEY");
        let old_oa_key = env::var_os("OPENAI_API_KEY");
        env::remove_var("PAPERFORGE_TRANS_API_KEY");
        env::remove_var("OPENAI_API_KEY");

        // 1. Empty Cloud API key must fail locally (latency_ms == 0) without hitting HTTP.
        let cloud_no_key = ProviderBridge::handle_test(
            None,
            &json!({
                "service": "trans",
                "provider": "deepseek",
                "base_url": "http://127.0.0.1:1/v1",
                "api_key": "",
            }),
        );
        assert_eq!(cloud_no_key["ok"], true, "{cloud_no_key}");
        assert_eq!(cloud_no_key["data"]["reachable"], false);
        assert_eq!(cloud_no_key["data"]["latency_ms"], 0);
        assert!(cloud_no_key["data"]["message"]
            .as_str()
            .unwrap()
            .contains("API key not configured"));

        // 2. Missing model on live Ollama/OpenAI endpoint -> model_found: false & reachable: false.
        use std::io::{Read, Write};
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 2048];
                let _ = stream.read(&mut buf);
                let body = r#"{"data":[{"id":"hy-mt2-translate:latest"}]}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });
        let base_url = format!("http://{addr}/v1");
        let missing = ProviderBridge::handle_test(
            None,
            &json!({
                "service": "trans",
                "provider": "ollama",
                "base_url": base_url,
                "model": "no-such-model-xyz",
            }),
        );
        assert_eq!(missing["ok"], true, "{missing}");
        assert_eq!(missing["data"]["reachable"], false);
        assert_eq!(missing["data"]["model_found"], false);
        assert_eq!(missing["data"]["endpoint_reachable"], true);
        let _ = server.join();

        if let Some(v) = old_pf_key {
            env::set_var("PAPERFORGE_TRANS_API_KEY", v);
        }
        if let Some(v) = old_oa_key {
            env::set_var("OPENAI_API_KEY", v);
        }
    }

    #[test]
    fn fetch_diagnostics_reports_webvpn_expired_detects_http_proxy_and_isolates_cwd() {
        let _g = crate::platform::env_test_lock();
        let old_fetch = env::var_os("PAPERFORGE_FETCH_BIN");
        let old_data = env::var_os("PAPERFORGE_FETCH_DATA_DIR");
        let old_proxy = env::var_os("HTTP_PROXY");
        let old_https_proxy = env::var_os("HTTPS_PROXY");
        let old_fetch_proxy = env::var_os("PAPERFORGE_FETCH_NETWORK_PROXY");
        env::remove_var("HTTP_PROXY");
        env::remove_var("HTTPS_PROXY");
        env::remove_var("PAPERFORGE_FETCH_NETWORK_PROXY");

        let root = make_temp_dir("fetch_diag_webvpn");
        let data_dir = root.join("data");
        fs::create_dir_all(&data_dir).unwrap();
        env::set_var("PAPERFORGE_FETCH_DATA_DIR", &data_dir);

        #[cfg(windows)]
        {
            // Fake fetch script simulates expired ZJU WebVPN + creates `./out` in its CWD
            // to prove daemon isolates CWD and never pollutes daemon's working directory.
            let fake_fetch = root.join("fake_fetch_diag.cmd");
            let script = "@echo off\r\n\
                mkdir out 2>nul\r\n\
                if \"%1\"==\"doctor\" (\r\n\
                  echo {\"institution_enabled\":true,\"institution_mode\":\"auto\",\"institution_effective_mode\":\"direct\",\"school_id\":\"zju\",\"webvpn_base\":\"https://webvpn.zju.edu.cn\",\"webvpn_ticket_present\":true,\"webvpn_probe\":{\"session_valid\":false}}\r\n\
                  exit /b 0\r\n\
                )\r\n\
                if \"%1\"==\"sessions\" (\r\n\
                  echo {\"webvpn_valid\":false,\"webvpn_state\":\"expired\",\"campus_direct_ok\":true}\r\n\
                  exit /b 0\r\n\
                )\r\n\
                if \"%1\"==\"fetch\" (\r\n\
                  if \"%2\"==\"--output-dir\" (\r\n\
                    echo {\"status\":\"ready\",\"has_output_dir\":true}\r\n\
                  ) else if \"%3\"==\"--output-dir\" (\r\n\
                    echo {\"status\":\"ready\",\"has_output_dir\":true}\r\n\
                  ) else (\r\n\
                    echo {\"status\":\"ready\",\"has_output_dir\":false}\r\n\
                  )\r\n\
                  exit /b 0\r\n\
                )\r\n\
                exit /b 0\r\n";
            fs::write(&fake_fetch, script).unwrap();
            env::set_var("PAPERFORGE_FETCH_BIN", &fake_fetch);

            let cwd_before = env::current_dir().unwrap();
            let had_out_before = cwd_before.join("out").exists();

            let diag = FetchBridge::handle_diagnostics();
            assert_eq!(diag["ok"], true, "{diag}");
            assert_eq!(
                diag["data"]["network_mode"], "webvpn_expired",
                "must NEVER paint green campus_direct when WebVPN is expired: {diag}"
            );
            assert_eq!(diag["data"]["webvpn_valid"], false);
            assert_eq!(diag["data"]["webvpn_expired"], true);
            if !had_out_before {
                assert!(
                    !cwd_before.join("out").exists(),
                    "handle_diagnostics must never create ./out in daemon CWD"
                );
            }

            // Standard HTTP_PROXY must be detected alongside PAPERFORGE_FETCH_NETWORK_PROXY.
            env::set_var("HTTP_PROXY", "http://127.0.0.1:8888");
            let diag_proxy = FetchBridge::handle_diagnostics();
            assert_eq!(diag_proxy["data"]["network_mode"], "proxy");
            assert_eq!(diag_proxy["data"]["proxy_url"], "http://127.0.0.1:8888");
            env::remove_var("HTTP_PROXY");

            // FetchBridge::handle_run passes explicit --output-dir.
            let vault = root.join("vault");
            fs::create_dir_all(vault.join(".paperforge")).unwrap();
            let run_res = FetchBridge::handle_run(
                Some(&vault),
                &json!({ "query": "10.1000/test", "auto_sync": false }),
            );
            assert_eq!(run_res["ok"], true, "{run_res}");
            let out_dir = run_res["data"]["output_dir"].as_str().unwrap();
            assert!(
                out_dir.contains("fetch-out"),
                "expected explicit fetch-out output_dir: {out_dir}"
            );
            assert_eq!(
                run_res["data"]["fetch"]["has_output_dir"],
                json!(true),
                "handle_run must pass --output-dir: {run_res}"
            );
        }

        if let Some(v) = old_fetch {
            env::set_var("PAPERFORGE_FETCH_BIN", v);
        } else {
            env::remove_var("PAPERFORGE_FETCH_BIN");
        }
        if let Some(v) = old_data {
            env::set_var("PAPERFORGE_FETCH_DATA_DIR", v);
        } else {
            env::remove_var("PAPERFORGE_FETCH_DATA_DIR");
        }
        if let Some(v) = old_proxy {
            env::set_var("HTTP_PROXY", v);
        }
        if let Some(v) = old_https_proxy {
            env::set_var("HTTPS_PROXY", v);
        }
        if let Some(v) = old_fetch_proxy {
            env::set_var("PAPERFORGE_FETCH_NETWORK_PROXY", v);
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn persist_generated_trans_ocr_bundle_copies_atomically_before_cleanup() {
        let root = make_temp_dir("persist_ocr_bundle");
        let work_dir = root.join("work");
        let ocr_dir = root
            .join("vault")
            .join(".paperforge")
            .join("ocr")
            .join("KEY01");
        let generated = work_dir.join("ocr_bundle");
        fs::create_dir_all(generated.join("derived")).unwrap();
        fs::write(
            generated.join("bundle.manifest.json"),
            r#"{"schema_version":2}"#,
        )
        .unwrap();
        fs::write(
            generated.join("derived").join("resolved_document.json"),
            r#"{"blocks":[]}"#,
        )
        .unwrap();

        let persisted =
            crate::supervisor::persist_generated_trans_ocr_bundle(&work_dir, &ocr_dir, 42)
                .expect("persist bundle");
        assert!(persisted);
        let _ = fs::remove_dir_all(&work_dir);

        let resolved = crate::ocr_artifact::resolve_trans_bundle_dir(&ocr_dir);
        assert_eq!(resolved, Some(ocr_dir.join(".pfocr-bundle")));
        assert!(ocr_dir
            .join(".pfocr-bundle")
            .join("derived")
            .join("resolved_document.json")
            .is_file());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn fetch_diagnostics_unconfigured_institution_returns_calm_direct_never_webvpn_expired() {
        let _g = crate::platform::env_test_lock();
        let old_fetch = env::var_os("PAPERFORGE_FETCH_BIN");
        let old_data = env::var_os("PAPERFORGE_FETCH_DATA_DIR");
        let old_proxy = env::var_os("HTTP_PROXY");
        let old_https_proxy = env::var_os("HTTPS_PROXY");
        let old_fetch_proxy = env::var_os("PAPERFORGE_FETCH_NETWORK_PROXY");
        let old_school = env::var_os("PAPERFORGE_FETCH_SCHOOL_ID");
        let old_inst = env::var_os("PAPERFORGE_FETCH_INSTITUTION_ENABLED");
        env::remove_var("HTTP_PROXY");
        env::remove_var("HTTPS_PROXY");
        env::remove_var("PAPERFORGE_FETCH_NETWORK_PROXY");
        env::remove_var("PAPERFORGE_FETCH_SCHOOL_ID");
        env::remove_var("PAPERFORGE_FETCH_INSTITUTION_ENABLED");

        let root = make_temp_dir("fetch_diag_unconfigured");
        let data_dir = root.join("data");
        fs::create_dir_all(&data_dir).unwrap();
        env::set_var("PAPERFORGE_FETCH_DATA_DIR", &data_dir);

        #[cfg(windows)]
        {
            let fake_fetch = root.join("fake_fetch_unconf.cmd");
            let script = "@echo off\r\n\
                if \"%1\"==\"doctor\" (\r\n\
                  echo {\"institution_enabled\":false,\"institution_mode\":\"auto\",\"school_id\":null,\"webvpn_probe\":{\"session_valid\":false}}\r\n\
                  exit /b 0\r\n\
                )\r\n\
                if \"%1\"==\"sessions\" (\r\n\
                  echo {\"webvpn_valid\":false,\"webvpn_state\":\"unconfigured\",\"campus_direct_ok\":false}\r\n\
                  exit /b 0\r\n\
                )\r\n\
                exit /b 0\r\n";
            fs::write(&fake_fetch, script).unwrap();
            env::set_var("PAPERFORGE_FETCH_BIN", &fake_fetch);

            let diag = FetchBridge::handle_diagnostics();
            assert_eq!(diag["ok"], true, "{diag}");
            assert_eq!(diag["data"]["available"], true);
            assert_eq!(
                diag["data"]["network_mode"], "direct",
                "unconfigured user must get calm direct mode, NEVER webvpn_expired: {diag}"
            );
            assert_eq!(diag["data"]["webvpn_expired"], false);
            assert_eq!(diag["data"]["details"]["webvpn_state"], "unconfigured");
        }

        if let Some(v) = old_fetch {
            env::set_var("PAPERFORGE_FETCH_BIN", v);
        } else {
            env::remove_var("PAPERFORGE_FETCH_BIN");
        }
        if let Some(v) = old_data {
            env::set_var("PAPERFORGE_FETCH_DATA_DIR", v);
        } else {
            env::remove_var("PAPERFORGE_FETCH_DATA_DIR");
        }
        if let Some(v) = old_proxy {
            env::set_var("HTTP_PROXY", v);
        }
        if let Some(v) = old_https_proxy {
            env::set_var("HTTPS_PROXY", v);
        }
        if let Some(v) = old_fetch_proxy {
            env::set_var("PAPERFORGE_FETCH_NETWORK_PROXY", v);
        }
        if let Some(v) = old_school {
            env::set_var("PAPERFORGE_FETCH_SCHOOL_ID", v);
        }
        if let Some(v) = old_inst {
            env::set_var("PAPERFORGE_FETCH_INSTITUTION_ENABLED", v);
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn sibling_ocr_and_pdfium_resolvers_prefer_companion_then_exe_then_home_bin() {
        let root = make_temp_dir("sibling_resolvers");
        let comp_dir = root.join("comp");
        let exe_dir = root.join("exe");
        let home_bin = root.join("home_bin");
        fs::create_dir_all(&comp_dir).unwrap();
        fs::create_dir_all(&exe_dir).unwrap();
        fs::create_dir_all(&home_bin).unwrap();

        let ocr_name = if cfg!(windows) {
            "paperforge-ocr-rs.exe"
        } else {
            "paperforge-ocr-rs"
        };
        let pdfium_name = pdfium_candidate_filenames()[0];

        let home_ocr = home_bin.join(ocr_name);
        let exe_ocr = exe_dir.join(ocr_name);
        let comp_ocr = comp_dir.join(ocr_name);
        let home_pdfium = home_bin.join(pdfium_name);
        let comp_pdfium = comp_dir.join(pdfium_name);

        let mk_exec = |p: &Path| {
            fs::write(p, b"#!/bin/sh\nexit 0\n").unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mut perms = fs::metadata(p).unwrap().permissions();
                perms.set_mode(0o755);
                fs::set_permissions(p, perms).unwrap();
            }
        };

        let trans_bin = comp_dir.join("paperforge-trans");
        let cur_exe = exe_dir.join("paperforge-daemon");

        // Initially nothing exists
        assert_eq!(
            resolve_sibling_ocr_rs_bin_with(Some(&trans_bin), Some(&cur_exe), Some(&home_bin)),
            None
        );
        assert_eq!(
            resolve_sibling_pdfium_lib_with(Some(&trans_bin), Some(&cur_exe), Some(&home_bin)),
            None
        );

        // Falls back to home_bin
        mk_exec(&home_ocr);
        fs::write(&home_pdfium, b"fake-pdfium").unwrap();
        assert_eq!(
            resolve_sibling_ocr_rs_bin_with(Some(&trans_bin), Some(&cur_exe), Some(&home_bin)),
            Some(home_ocr.clone())
        );
        assert_eq!(
            resolve_sibling_pdfium_lib_with(Some(&trans_bin), Some(&cur_exe), Some(&home_bin)),
            Some(home_pdfium.clone())
        );

        // Prefers current_exe dir over home_bin
        mk_exec(&exe_ocr);
        assert_eq!(
            resolve_sibling_ocr_rs_bin_with(Some(&trans_bin), Some(&cur_exe), Some(&home_bin)),
            Some(exe_ocr.clone())
        );

        // Prefers companion dir over current_exe dir
        mk_exec(&comp_ocr);
        fs::write(&comp_pdfium, b"fake-pdfium-comp").unwrap();
        assert_eq!(
            resolve_sibling_ocr_rs_bin_with(Some(&trans_bin), Some(&cur_exe), Some(&home_bin)),
            Some(comp_ocr)
        );
        assert_eq!(
            resolve_sibling_pdfium_lib_with(Some(&trans_bin), Some(&cur_exe), Some(&home_bin)),
            Some(comp_pdfium)
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn summarize_stderr_prioritizes_error_lines_over_help_hint() {
        let clap_err = b"error: unrecognized subcommand 'layout'\n\nUsage: paperforge-trans <COMMAND>\n\nFor more information, try '--help'.\n";
        assert_eq!(
            summarize_stderr(clap_err, 2),
            "error: unrecognized subcommand 'layout'"
        );

        let anyhow_err = b"INFO starting worker\nError: missing OCR bundle\nFor more information, try '--help'.\n";
        assert_eq!(summarize_stderr(anyhow_err, 1), "Error: missing OCR bundle");

        let plain_err = b"connection refused\n";
        assert_eq!(summarize_stderr(plain_err, 1), "connection refused");
    }

    #[test]
    fn handle_layout_cache_miss_returns_structured_error_without_spawning_layout() {
        let _g = crate::platform::env_test_lock();
        let old_trans = env::var_os("PAPERFORGE_TRANS_BIN");
        let root = make_temp_dir("layout_cache_miss");
        let vault = root.join("vault");
        fs::create_dir_all(vault.join(".paperforge")).unwrap();
        fs::write(
            vault.join("paperforge.json"),
            json!({ "schema_version": 2, "vault_config": { "system_dir": ".paperforge" } })
                .to_string(),
        )
        .unwrap();

        let fake_trans = root.join(if cfg!(windows) {
            "fake_trans.cmd"
        } else {
            "fake_trans"
        });
        fs::write(
            &fake_trans,
            b"#!/bin/sh\necho SHOULD_NOT_RUN >&2\nexit 99\n",
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = fs::metadata(&fake_trans).unwrap().permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&fake_trans, perms).unwrap();
        }
        env::set_var("PAPERFORGE_TRANS_BIN", &fake_trans);

        let resp = TransBridge::handle_layout(
            Some(&vault),
            &json!({ "paper_key": "MISS0001", "pages": [1] }),
        );
        assert_eq!(resp["ok"], false, "{resp}");
        assert_eq!(resp["error"]["code"], "TRANS_LAYOUT_CACHE_MISS", "{resp}");

        if let Some(v) = old_trans {
            env::set_var("PAPERFORGE_TRANS_BIN", v);
        } else {
            env::remove_var("PAPERFORGE_TRANS_BIN");
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn fetch_diagnostics_missing_webvpn_without_ticket_never_reports_expired() {
        let _g = crate::platform::env_test_lock();
        let old_fetch = env::var_os("PAPERFORGE_FETCH_BIN");
        let old_data = env::var_os("PAPERFORGE_FETCH_DATA_DIR");
        let old_proxy = env::var_os("HTTP_PROXY");
        let old_https_proxy = env::var_os("HTTPS_PROXY");
        let old_fetch_proxy = env::var_os("PAPERFORGE_FETCH_NETWORK_PROXY");
        env::remove_var("HTTP_PROXY");
        env::remove_var("HTTPS_PROXY");
        env::remove_var("PAPERFORGE_FETCH_NETWORK_PROXY");

        let root = make_temp_dir("fetch_diag_missing_no_ticket");
        let data_dir = root.join("data");
        fs::create_dir_all(&data_dir).unwrap();
        env::set_var("PAPERFORGE_FETCH_DATA_DIR", &data_dir);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let fake_fetch = root.join("fake_fetch_missing.sh");
            let script = "#!/bin/sh\n\
                if [ \"$1\" = \"doctor\" ]; then\n\
                  echo '{\"institution_enabled\":true,\"institution_mode\":\"auto\",\"institution_effective_mode\":\"webvpn\",\"school_id\":\"tsinghua\",\"webvpn_base\":\"https://webvpn.tsinghua.edu.cn\",\"webvpn_ticket_present\":false,\"webvpn_probe\":{\"session_valid\":false}}'\n\
                  exit 0\n\
                fi\n\
                if [ \"$1\" = \"sessions\" ]; then\n\
                  echo '{\"webvpn_valid\":false,\"webvpn_state\":\"missing\",\"campus_direct_ok\":false}'\n\
                  exit 0\n\
                fi\n\
                exit 0\n";
            fs::write(&fake_fetch, script).unwrap();
            let mut perms = fs::metadata(&fake_fetch).unwrap().permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&fake_fetch, perms).unwrap();
            env::set_var("PAPERFORGE_FETCH_BIN", &fake_fetch);

            let diag = FetchBridge::handle_diagnostics();
            assert_eq!(diag["ok"], true, "{diag}");
            assert_eq!(diag["data"]["webvpn_expired"], false, "{diag}");
            assert_ne!(diag["data"]["network_mode"], "webvpn_expired", "{diag}");
            assert_eq!(diag["data"]["details"]["webvpn_state"], "missing");
        }

        if let Some(v) = old_fetch {
            env::set_var("PAPERFORGE_FETCH_BIN", v);
        } else {
            env::remove_var("PAPERFORGE_FETCH_BIN");
        }
        if let Some(v) = old_data {
            env::set_var("PAPERFORGE_FETCH_DATA_DIR", v);
        } else {
            env::remove_var("PAPERFORGE_FETCH_DATA_DIR");
        }
        if let Some(v) = old_proxy {
            env::set_var("HTTP_PROXY", v);
        }
        if let Some(v) = old_https_proxy {
            env::set_var("HTTPS_PROXY", v);
        }
        if let Some(v) = old_fetch_proxy {
            env::set_var("PAPERFORGE_FETCH_NETWORK_PROXY", v);
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn fetch_diagnostics_off_campus_direct_missing_webvpn_never_claims_campus_direct() {
        let _g = crate::platform::env_test_lock();
        let old_fetch = env::var_os("PAPERFORGE_FETCH_BIN");
        let old_data = env::var_os("PAPERFORGE_FETCH_DATA_DIR");
        let old_proxy = env::var_os("HTTP_PROXY");
        let old_https_proxy = env::var_os("HTTPS_PROXY");
        let old_fetch_proxy = env::var_os("PAPERFORGE_FETCH_NETWORK_PROXY");
        env::remove_var("HTTP_PROXY");
        env::remove_var("HTTPS_PROXY");
        env::remove_var("PAPERFORGE_FETCH_NETWORK_PROXY");

        let root = make_temp_dir("fetch_diag_off_campus_direct_missing");
        let data_dir = root.join("data");
        fs::create_dir_all(&data_dir).unwrap();
        env::set_var("PAPERFORGE_FETCH_DATA_DIR", &data_dir);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let fake_fetch = root.join("fake_fetch_off_campus.sh");
            let script = "#!/bin/sh\n\
                if [ \"$1\" = \"doctor\" ]; then\n\
                  echo '{\"institution_enabled\":true,\"institution_mode\":\"auto\",\"institution_effective_mode\":\"direct\",\"school_id\":\"zju\",\"webvpn_base\":\"https://webvpn.zju.edu.cn\",\"webvpn_ticket_present\":false}'\n\
                  exit 0\n\
                fi\n\
                if [ \"$1\" = \"sessions\" ]; then\n\
                  echo '{\"webvpn_valid\":false,\"webvpn_state\":\"missing\",\"campus_direct_verified\":false,\"campus_direct_ok\":false}'\n\
                  exit 0\n\
                fi\n\
                exit 0\n";
            fs::write(&fake_fetch, script).unwrap();
            let mut perms = fs::metadata(&fake_fetch).unwrap().permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&fake_fetch, perms).unwrap();
            env::set_var("PAPERFORGE_FETCH_BIN", &fake_fetch);

            let diag = FetchBridge::handle_diagnostics();
            assert_eq!(diag["ok"], true, "{diag}");
            assert_eq!(diag["data"]["webvpn_expired"], false, "{diag}");
            assert_ne!(
                diag["data"]["network_mode"], "campus_direct",
                "off-campus unverified direct mode must NOT claim campus_direct: {diag}"
            );
            assert_eq!(diag["data"]["network_mode"], "direct", "{diag}");

            // When campus_direct_ok is true, campus_direct IS honestly reported.
            let script_ok = "#!/bin/sh\n\
                if [ \"$1\" = \"doctor\" ]; then\n\
                  echo '{\"institution_enabled\":true,\"institution_mode\":\"auto\",\"institution_effective_mode\":\"direct\",\"school_id\":\"zju\",\"webvpn_base\":\"https://webvpn.zju.edu.cn\",\"webvpn_ticket_present\":false}'\n\
                  exit 0\n\
                fi\n\
                if [ \"$1\" = \"sessions\" ]; then\n\
                  echo '{\"webvpn_valid\":false,\"webvpn_state\":\"missing\",\"campus_direct_verified\":false,\"campus_direct_ok\":true}'\n\
                  exit 0\n\
                fi\n\
                exit 0\n";
            fs::write(&fake_fetch, script_ok).unwrap();
            let diag_ok = FetchBridge::handle_diagnostics();
            assert_eq!(
                diag_ok["data"]["network_mode"], "campus_direct",
                "{diag_ok}"
            );
        }

        if let Some(v) = old_fetch {
            env::set_var("PAPERFORGE_FETCH_BIN", v);
        } else {
            env::remove_var("PAPERFORGE_FETCH_BIN");
        }
        if let Some(v) = old_data {
            env::set_var("PAPERFORGE_FETCH_DATA_DIR", v);
        } else {
            env::remove_var("PAPERFORGE_FETCH_DATA_DIR");
        }
        if let Some(v) = old_proxy {
            env::set_var("HTTP_PROXY", v);
        }
        if let Some(v) = old_https_proxy {
            env::set_var("HTTPS_PROXY", v);
        }
        if let Some(v) = old_fetch_proxy {
            env::set_var("PAPERFORGE_FETCH_NETWORK_PROXY", v);
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn fetch_configure_enriches_zju_preset_even_with_webvpn_base_and_resets_on_custom() {
        let _g = crate::platform::env_test_lock();
        let old_data = env::var_os("PAPERFORGE_FETCH_DATA_DIR");
        let root = make_temp_dir("fetch_cfg_preset_enrich");
        let data_dir = root.join("data");
        fs::create_dir_all(&data_dir).unwrap();
        env::set_var("PAPERFORGE_FETCH_DATA_DIR", &data_dir);

        // Seed SCHOOLS_CACHE with a full ZJU preset.
        {
            let mut c = SCHOOLS_CACHE.lock().unwrap_or_else(|e| e.into_inner());
            *c = Some(vec![json!({
                "id": "zju",
                "name": "Zhejiang University",
                "webvpn_base": "https://webvpn.zju.edu.cn",
                "kind": "wrdvpn",
                "template": "https://webvpn.zju.edu.cn/{proto}/{host}/{path}",
                "carsi_idp": "https://idp.zju.edu.cn/idp/shibboleth",
                "url_style": "wrdvpn_aes",
                "rewrite_key": "wrdvpnisthebest!",
                "rewrite_iv": "wrdvpnisthebest!",
                "login_url": "https://zjuam.zju.edu.cn/cas/login"
            })]);
        }

        // 1. Passing BOTH school_id AND webvpn_base must STILL enrich all preset fields!
        let r1 = FetchBridge::handle_configure(&json!({
            "school_id": "zju",
            "webvpn_base": "https://webvpn.zju.edu.cn/",
        }));
        assert_eq!(r1["ok"], true, "{r1}");
        let env_path = fetch_config_env_path(&data_dir);
        let m1 = read_config_env_map(&env_path);
        assert_eq!(
            m1.get("PAPERFORGE_FETCH_SCHOOL_ID").map(String::as_str),
            Some("zju")
        );
        assert_eq!(
            m1.get("PAPERFORGE_FETCH_SCHOOL_NAME").map(String::as_str),
            Some("Zhejiang University")
        );
        assert_eq!(
            m1.get("PAPERFORGE_FETCH_WEBVPN_BASE").map(String::as_str),
            Some("https://webvpn.zju.edu.cn")
        );
        assert_eq!(
            m1.get("PAPERFORGE_FETCH_WEBVPN_KIND").map(String::as_str),
            Some("wrdvpn")
        );
        assert_eq!(
            m1.get("PAPERFORGE_FETCH_WEBVPN_URL_STYLE")
                .map(String::as_str),
            Some("wrdvpn_aes")
        );
        assert_eq!(
            m1.get("PAPERFORGE_FETCH_WEBVPN_REWRITE_KEY")
                .map(String::as_str),
            Some("wrdvpnisthebest!")
        );
        assert_eq!(
            m1.get("PAPERFORGE_FETCH_WEBVPN_REWRITE_IV")
                .map(String::as_str),
            Some("wrdvpnisthebest!")
        );
        assert_eq!(
            m1.get("PAPERFORGE_FETCH_WEBVPN_LOGIN_URL")
                .map(String::as_str),
            Some("https://zjuam.zju.edu.cn/cas/login")
        );
        assert_eq!(
            m1.get("PAPERFORGE_FETCH_CARSI_IDP").map(String::as_str),
            Some("https://idp.zju.edu.cn/idp/shibboleth")
        );
        assert_eq!(
            m1.get("PAPERFORGE_FETCH_INSTITUTION_ENABLED")
                .map(String::as_str),
            Some("1")
        );

        // 2. Passing school_id + custom overriding webvpn_base keeps all preset fields and overrides ONLY base.
        let r2 = FetchBridge::handle_configure(&json!({
            "school_id": "zju",
            "webvpn_base": "https://vpn2.zju.edu.cn/",
        }));
        assert_eq!(r2["ok"], true, "{r2}");
        let m2 = read_config_env_map(&env_path);
        assert_eq!(
            m2.get("PAPERFORGE_FETCH_WEBVPN_BASE").map(String::as_str),
            Some("https://vpn2.zju.edu.cn")
        );
        assert_eq!(
            m2.get("PAPERFORGE_FETCH_WEBVPN_REWRITE_KEY")
                .map(String::as_str),
            Some("wrdvpnisthebest!")
        );
        assert_eq!(
            m2.get("PAPERFORGE_FETCH_WEBVPN_URL_STYLE")
                .map(String::as_str),
            Some("wrdvpn_aes")
        );
        assert_eq!(
            m2.get("PAPERFORGE_FETCH_INSTITUTION_ENABLED")
                .map(String::as_str),
            Some("1")
        );

        // 3. Switching to Custom (school_id: "") with a custom URL clears ALL stale preset keys and keeps enabled=1.
        let r3 = FetchBridge::handle_configure(&json!({
            "school_id": "",
            "webvpn_base": "https://custom.uni.edu/",
        }));
        assert_eq!(r3["ok"], true, "{r3}");
        let m3 = read_config_env_map(&env_path);
        assert!(!m3.contains_key("PAPERFORGE_FETCH_SCHOOL_ID"));
        assert!(!m3.contains_key("PAPERFORGE_FETCH_SCHOOL_NAME"));
        assert!(!m3.contains_key("PAPERFORGE_FETCH_WEBVPN_TEMPLATE"));
        assert!(!m3.contains_key("PAPERFORGE_FETCH_CARSI_IDP"));
        assert!(!m3.contains_key("PAPERFORGE_FETCH_WEBVPN_URL_STYLE"));
        assert!(!m3.contains_key("PAPERFORGE_FETCH_WEBVPN_REWRITE_KEY"));
        assert!(!m3.contains_key("PAPERFORGE_FETCH_WEBVPN_REWRITE_IV"));
        assert!(!m3.contains_key("PAPERFORGE_FETCH_WEBVPN_LOGIN_URL"));
        assert!(!m3.contains_key("PAPERFORGE_FETCH_WEBVPN_KIND"));
        assert_eq!(
            m3.get("PAPERFORGE_FETCH_WEBVPN_BASE").map(String::as_str),
            Some("https://custom.uni.edu")
        );
        assert_eq!(
            m3.get("PAPERFORGE_FETCH_INSTITUTION_ENABLED")
                .map(String::as_str),
            Some("1")
        );

        // 4. Clearing school_id: "" with empty webvpn_base clears base and disables institution_enabled=0.
        let r4 = FetchBridge::handle_configure(&json!({
            "school_id": "",
            "webvpn_base": "",
        }));
        assert_eq!(r4["ok"], true, "{r4}");
        let m4 = read_config_env_map(&env_path);
        assert!(!m4.contains_key("PAPERFORGE_FETCH_WEBVPN_BASE"));
        assert_eq!(
            m4.get("PAPERFORGE_FETCH_INSTITUTION_ENABLED")
                .map(String::as_str),
            Some("0")
        );

        {
            let mut c = SCHOOLS_CACHE.lock().unwrap_or_else(|e| e.into_inner());
            *c = None;
        }
        if let Some(v) = old_data {
            env::set_var("PAPERFORGE_FETCH_DATA_DIR", v);
        } else {
            env::remove_var("PAPERFORGE_FETCH_DATA_DIR");
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn fetch_run_passes_attach_inbox_flags_archives_offline_pdf_and_assigns_org_folder() {
        let _g = crate::platform::env_test_lock();
        let old_fetch = env::var_os("PAPERFORGE_FETCH_BIN");
        let old_data = env::var_os("PAPERFORGE_FETCH_DATA_DIR");
        let root = make_temp_dir("fetch_run_inbox_archive_org");
        let data_dir = root.join("data");
        let vault = root.join("vault");
        let idx_dir = vault.join(".paperforge").join("indexes");
        fs::create_dir_all(&data_dir).unwrap();
        fs::create_dir_all(&idx_dir).unwrap();
        env::set_var("PAPERFORGE_FETCH_DATA_DIR", &data_dir);

        // Seed paperforge.json + paperforge.db with a paper and an org_folder.
        fs::write(
            vault.join("paperforge.json"),
            serde_json::to_string_pretty(&json!({
                "schema_version": 2,
                "vault_config": { "system_dir": ".paperforge", "resources_dir": "Resources", "literature_dir": "Literature" }
            }))
            .unwrap(),
        )
        .unwrap();
        let db_path = idx_dir.join("paperforge.db");
        {
            let conn = rusqlite::Connection::open(&db_path).unwrap();
            crate::index_ops::ensure_schema(&conn).unwrap();
            conn.execute(
                "INSERT INTO papers (zotero_key, title, doi, has_pdf, ocr_status) VALUES ('EXISTKEY1', 'Existing Paper', '10.1000/exist.2026', 0, 'pending')",
                [],
            )
            .unwrap();
        }
        let mk_folder = crate::org_ops::handle_org_folder_create(
            &vault,
            &json!({ "name": "Spine Review", "parent_id": Value::Null }),
        );
        assert_eq!(mk_folder["ok"], true, "{mk_folder}");
        let folder_id = mk_folder["data"]["folder"]["id"]
            .as_str()
            .unwrap()
            .to_string();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let args_log = root.join("args.log");
            let fake_fetch = root.join("fake_fetch_run.sh");
            let script = format!(
                "#!/bin/sh\n\
                 printf '%s\\n' \"$@\" > \"{}\"\n\
                 printf '%%PDF-1.4\\n1 0 obj << >> endobj\\n' > fetched_demo.pdf\n\
                 echo '{{\"schema\":1,\"status\":\"ready\",\"doi\":\"10.1000/exist.2026\",\"zotero_status\":\"staged_locally\",\"pdf_path\":\"fetched_demo.pdf\"}}'\n\
                 exit 0\n",
                args_log.to_string_lossy()
            );
            fs::write(&fake_fetch, script).unwrap();
            let mut perms = fs::metadata(&fake_fetch).unwrap().permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&fake_fetch, perms).unwrap();
            env::set_var("PAPERFORGE_FETCH_BIN", &fake_fetch);

            // 1. New paper fetch (no target_zotero_key) -> defaults to --zotero-attach, --zotero-collection pf-inbox, --ensure-pdf, --browser.
            let res_new = FetchBridge::handle_run(
                Some(&vault),
                &json!({
                    "query": "10.1000/exist.2026",
                    "auto_sync": false,
                    "browser": true,
                }),
            );
            assert_eq!(res_new["ok"], true, "{res_new}");
            assert_eq!(res_new["data"]["zotero_collection"], "pf-inbox");
            assert_eq!(res_new["data"]["zotero_status"], "staged_locally");
            assert_eq!(res_new["data"]["resolved_zotero_key"], "EXISTKEY1");
            let logged = fs::read_to_string(&args_log).unwrap();
            assert!(logged.contains("--zotero-attach"), "args={logged}");
            assert!(
                logged.contains("--zotero-collection\npf-inbox"),
                "args={logged}"
            );
            assert!(logged.contains("--ensure-pdf"), "args={logged}");
            assert!(logged.contains("--browser"), "args={logged}");

            // 2. Existing paper missing-PDF fill (target_zotero_key + org_folder_id) ->
            //    omits --zotero-collection, archives PDF to .paperforge/fetched-pdfs/EXISTKEY1.pdf,
            //    and assigns EXISTKEY1 to `org_folder_id`!
            let res_fill = FetchBridge::handle_run(
                Some(&vault),
                &json!({
                    "query": "10.1000/exist.2026",
                    "target_zotero_key": "EXISTKEY1",
                    "org_folder_id": folder_id,
                    "auto_sync": true,
                    "browser": false,
                }),
            );
            assert_eq!(res_fill["ok"], true, "{res_fill}");
            assert_eq!(res_fill["data"]["zotero_collection"], Value::Null);
            assert_eq!(res_fill["data"]["local_pdf_archived"], true, "{res_fill}");
            assert_eq!(res_fill["data"]["resolved_zotero_key"], "EXISTKEY1");
            assert_eq!(res_fill["data"]["assigned_folder_id"], folder_id);
            let archived = vault
                .join(".paperforge")
                .join("fetched-pdfs")
                .join("EXISTKEY1.pdf");
            assert!(
                archived.is_file(),
                "archived PDF must exist at {archived:?}"
            );
            let logged2 = fs::read_to_string(&args_log).unwrap();
            assert!(logged2.contains("--zotero-attach"), "args2={logged2}");
            assert!(!logged2.contains("--zotero-collection"), "args2={logged2}");
            assert!(!logged2.contains("--browser"), "args2={logged2}");

            // Verify org_memberships in SQLite contains EXISTKEY1 -> folder_id!
            let conn = rusqlite::Connection::open(&db_path).unwrap();
            let map = crate::org_ops::read_all_org_project_paths(&conn);
            let (_paths, fids) = map
                .get("EXISTKEY1")
                .expect("EXISTKEY1 assigned to org folder");
            assert!(fids.contains(&folder_id), "fids={fids:?}");
        }

        if let Some(v) = old_fetch {
            env::set_var("PAPERFORGE_FETCH_BIN", v);
        } else {
            env::remove_var("PAPERFORGE_FETCH_BIN");
        }
        if let Some(v) = old_data {
            env::set_var("PAPERFORGE_FETCH_DATA_DIR", v);
        } else {
            env::remove_var("PAPERFORGE_FETCH_DATA_DIR");
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn is_real_zotero_key_rejects_connector_synthetic_keys_and_accepts_8char_alnum() {
        assert!(is_real_zotero_key("ABCD1234"));
        assert!(is_real_zotero_key("7XK9PQ2M"));
        assert!(!is_real_zotero_key("item-a1b2c3d4e5f60718293a4b5c6d7e8f90"));
        assert!(!is_real_zotero_key("abcd1234"));
        assert!(!is_real_zotero_key("SHORT77"));
        assert!(!is_real_zotero_key("TOOLONG99"));
        assert!(!is_real_zotero_key(""));
    }

    #[test]
    fn fetch_run_ignores_connector_synthetic_key_resolves_pmid_sets_zotero_offline_and_handles_nonzero_jsonl(
    ) {
        let _g = crate::platform::env_test_lock();
        let old_fetch = env::var_os("PAPERFORGE_FETCH_BIN");
        let old_data = env::var_os("PAPERFORGE_FETCH_DATA_DIR");
        let root = make_temp_dir("fetch_connector_pmid_offline");
        let data_dir = root.join("data");
        let vault = root.join("vault");
        let idx_dir = vault.join(".paperforge").join("indexes");
        fs::create_dir_all(&data_dir).unwrap();
        fs::create_dir_all(&idx_dir).unwrap();
        env::set_var("PAPERFORGE_FETCH_DATA_DIR", &data_dir);

        fs::write(
            vault.join("paperforge.json"),
            serde_json::to_string_pretty(&json!({
                "schema_version": 2,
                "vault_config": { "system_dir": ".paperforge", "resources_dir": "Resources", "literature_dir": "Literature" }
            }))
            .unwrap(),
        )
        .unwrap();
        let db_path = idx_dir.join("paperforge.db");
        {
            let conn = rusqlite::Connection::open(&db_path).unwrap();
            crate::index_ops::ensure_schema(&conn).unwrap();
            conn.execute_batch(
                "INSERT INTO papers (zotero_key, title, doi, pmid, has_pdf, ocr_status) VALUES
                   ('PM8KEY01', 'Clinical Spine MRI Biomarkers', '', '38123456', 0, 'pending'),
                   ('TT8KEY02', 'Deep Learning for Lumbar Disc Herniation', '', '', 0, 'pending');",
            )
            .unwrap();
        }

        assert_eq!(
            lookup_zotero_key_by_pmid(&vault, "PMID:38123456").as_deref(),
            Some("PM8KEY01")
        );
        assert_eq!(
            lookup_zotero_key_by_title(&vault, "Deep Learning for Lumbar Disc Herniation!", None)
                .as_deref(),
            Some("TT8KEY02")
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let args_log = root.join("args.log");
            let fake_fetch = root.join("fake_fetch_connector.sh");

            // Case 1: attached_connector with synthetic `item-...` key ->
            //   rejects synthetic key, resolves real key via PMID, zotero_offline=false, local_pdf_archived=false,
            //   and passes `--` before positional query.
            let script1 = format!(
                "#!/bin/sh\n\
                 printf '%s\\n' \"$@\" > \"{}\"\n\
                 printf '%%PDF-1.4\\n1 0 obj << >> endobj\\n' > attached.pdf\n\
                 echo '{{\"status\":\"FETCHED_OA\",\"pmid\":\"38123456\",\"zotero_status\":\"attached_connector\",\"zotero_key\":\"item-0123456789abcdef0123456789abcdef\",\"pdf_path\":\"attached.pdf\"}}'\n\
                 exit 0\n",
                args_log.to_string_lossy()
            );
            fs::write(&fake_fetch, script1).unwrap();
            let mut perms = fs::metadata(&fake_fetch).unwrap().permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&fake_fetch, perms).unwrap();
            env::set_var("PAPERFORGE_FETCH_BIN", &fake_fetch);

            let res_conn = FetchBridge::handle_run(
                Some(&vault),
                &json!({
                    "query": "PMID:38123456",
                    "auto_sync": false,
                    "browser": false,
                }),
            );
            assert_eq!(res_conn["ok"], true, "{res_conn}");
            assert_eq!(
                res_conn["data"]["resolved_zotero_key"], "PM8KEY01",
                "{res_conn}"
            );
            assert_eq!(res_conn["data"]["zotero_offline"], false, "{res_conn}");
            assert_eq!(res_conn["data"]["local_pdf_archived"], false, "{res_conn}");
            let logged = fs::read_to_string(&args_log).unwrap();
            assert!(
                logged.contains("--\nPMID:38123456"),
                "expected `--` separator before query: {logged}"
            );

            // Case 2: non-zero exit with structured JSONL payload -> preserves `fetch` JSON instead of throwing generic FETCH_FAILED.
            let script2 = "#!/bin/sh\n\
                 echo '{\"status\":\"MANUAL_REQUIRED\",\"manual_download\":{\"open_url\":\"https://publisher.example/pdf/1\"}}'\n\
                 echo 'paywall hit' >&2\n\
                 exit 2\n";
            fs::write(&fake_fetch, script2).unwrap();
            let res_nz = FetchBridge::handle_run(
                Some(&vault),
                &json!({
                    "query": "-10dB Acoustic Study",
                    "auto_sync": true,
                    "browser": false,
                }),
            );
            assert_eq!(res_nz["ok"], true, "{res_nz}");
            assert_eq!(res_nz["data"]["exit_code"], 2, "{res_nz}");
            assert_eq!(
                res_nz["data"]["fetch"]["status"], "MANUAL_REQUIRED",
                "{res_nz}"
            );
            assert_eq!(
                res_nz["data"]["fetch"]["manual_download"]["open_url"],
                "https://publisher.example/pdf/1"
            );
            assert_eq!(res_nz["data"]["synced"], false);
        }

        if let Some(v) = old_fetch {
            env::set_var("PAPERFORGE_FETCH_BIN", v);
        } else {
            env::remove_var("PAPERFORGE_FETCH_BIN");
        }
        if let Some(v) = old_data {
            env::set_var("PAPERFORGE_FETCH_DATA_DIR", v);
        } else {
            env::remove_var("PAPERFORGE_FETCH_DATA_DIR");
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn fetch_login_validates_webvpn_base_and_reports_immediate_child_exit_failure() {
        let _g = crate::platform::env_test_lock();
        let old_fetch = env::var_os("PAPERFORGE_FETCH_BIN");
        let old_data = env::var_os("PAPERFORGE_FETCH_DATA_DIR");
        let old_base = env::var_os("PAPERFORGE_FETCH_WEBVPN_BASE");
        let old_login_url = env::var_os("PAPERFORGE_FETCH_WEBVPN_LOGIN_URL");
        env::remove_var("PAPERFORGE_FETCH_WEBVPN_BASE");
        env::remove_var("PAPERFORGE_FETCH_WEBVPN_LOGIN_URL");

        let root = make_temp_dir("fetch_login_validation");
        let data_dir = root.join("data");
        fs::create_dir_all(&data_dir).unwrap();
        env::set_var("PAPERFORGE_FETCH_DATA_DIR", &data_dir);

        // 1. Missing webvpn_base -> launched: false without spawning binary
        let r_missing = FetchBridge::handle_login(&json!({ "kind": "webvpn" }));
        assert_eq!(r_missing["ok"], true, "{r_missing}");
        assert_eq!(r_missing["data"]["launched"], false, "{r_missing}");
        assert!(
            r_missing["data"]["error"]
                .as_str()
                .unwrap_or("")
                .contains("WebVPN"),
            "{r_missing}"
        );

        // 2. Configured webvpn_base + child exits non-zero immediately -> launched: false + captured stderr
        write_config_env_updates(
            &fetch_config_env_path(&data_dir),
            &[(
                "PAPERFORGE_FETCH_WEBVPN_BASE".into(),
                Some("https://webvpn.example.edu".into()),
            )],
        )
        .unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let fake_fetch = root.join("fake_fetch_login_fail.sh");
            fs::write(
                &fake_fetch,
                "#!/bin/sh\necho 'Chrome executable not found' >&2\nexit 1\n",
            )
            .unwrap();
            let mut perms = fs::metadata(&fake_fetch).unwrap().permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&fake_fetch, perms).unwrap();
            env::set_var("PAPERFORGE_FETCH_BIN", &fake_fetch);

            let r_fail = FetchBridge::handle_login(&json!({ "kind": "webvpn" }));
            assert_eq!(r_fail["ok"], true, "{r_fail}");
            assert_eq!(r_fail["data"]["launched"], false, "{r_fail}");
            assert!(
                r_fail["data"]["error"]
                    .as_str()
                    .unwrap_or("")
                    .contains("Chrome executable not found"),
                "{r_fail}"
            );

            // 3. Long-running browser launcher stays alive >300ms -> launched: true
            let fake_ok = root.join("fake_fetch_login_ok.sh");
            fs::write(&fake_ok, "#!/bin/sh\nsleep 0.6\nexit 0\n").unwrap();
            let mut perms2 = fs::metadata(&fake_ok).unwrap().permissions();
            perms2.set_mode(0o755);
            fs::set_permissions(&fake_ok, perms2).unwrap();
            env::set_var("PAPERFORGE_FETCH_BIN", &fake_ok);

            let r_ok = FetchBridge::handle_login(&json!({ "kind": "webvpn" }));
            assert_eq!(r_ok["ok"], true, "{r_ok}");
            assert_eq!(r_ok["data"]["launched"], true, "{r_ok}");
        }

        if let Some(v) = old_fetch {
            env::set_var("PAPERFORGE_FETCH_BIN", v);
        } else {
            env::remove_var("PAPERFORGE_FETCH_BIN");
        }
        if let Some(v) = old_data {
            env::set_var("PAPERFORGE_FETCH_DATA_DIR", v);
        } else {
            env::remove_var("PAPERFORGE_FETCH_DATA_DIR");
        }
        if let Some(v) = old_base {
            env::set_var("PAPERFORGE_FETCH_WEBVPN_BASE", v);
        }
        if let Some(v) = old_login_url {
            env::set_var("PAPERFORGE_FETCH_WEBVPN_LOGIN_URL", v);
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn resolve_fetch_data_dir_respects_override_and_home_env() {
        let _g = crate::platform::env_test_lock();
        let old_data = env::var_os("PAPERFORGE_FETCH_DATA_DIR");
        let old_home = env::var_os("HOME");
        let old_up = env::var_os("USERPROFILE");

        env::set_var("PAPERFORGE_FETCH_DATA_DIR", "/tmp/custom-pf-fetch");
        assert_eq!(
            resolve_fetch_data_dir(),
            Some(PathBuf::from("/tmp/custom-pf-fetch"))
        );

        env::remove_var("PAPERFORGE_FETCH_DATA_DIR");
        env::set_var("HOME", "/tmp/unix-home");
        env::set_var("USERPROFILE", "/tmp/win-home");
        #[cfg(windows)]
        assert_eq!(
            resolve_fetch_data_dir(),
            Some(PathBuf::from("/tmp/win-home").join(".paperforge-fetch"))
        );
        #[cfg(not(windows))]
        assert_eq!(
            resolve_fetch_data_dir(),
            Some(PathBuf::from("/tmp/unix-home").join(".paperforge-fetch"))
        );

        if let Some(v) = old_data {
            env::set_var("PAPERFORGE_FETCH_DATA_DIR", v);
        } else {
            env::remove_var("PAPERFORGE_FETCH_DATA_DIR");
        }
        if let Some(v) = old_home {
            env::set_var("HOME", v);
        } else {
            env::remove_var("HOME");
        }
        if let Some(v) = old_up {
            env::set_var("USERPROFILE", v);
        } else {
            env::remove_var("USERPROFILE");
        }
    }

    #[cfg(unix)]
    #[test]
    fn fetch_search_and_unlock_bridges_delegate_to_standalone_cli_and_validate_inputs() {
        use std::os::unix::fs::PermissionsExt;

        let _g = crate::platform::env_test_lock();
        let old_fetch = env::var_os("PAPERFORGE_FETCH_BIN");

        let root = env::temp_dir().join(format!("pf_fetch_search_unlock_{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();

        let fake_bin = root.join("paperforge-fetch");
        let log_file = root.join("args.log");
        fs::write(
            &fake_bin,
            format!(
                "#!/bin/sh\necho \"$@\" >> \"{}\"\nif [ \"$1\" = \"search\" ]; then\n  cat <<'EOF'\n{{\"hits\":[{{\"doi\":\"10.1002/adma.202501234\",\"title\":\"Disrupting Biofilm Tolerance by Ionic Microbubble-Mediated Copper Ion Surge\",\"authors\":[\"Zhang Y\"],\"year\":2025,\"journal\":\"Advanced Materials\",\"is_oa\":true,\"availability\":\"oa_pdf\"}}],\"total_estimated\":1,\"elapsed_ms\":42,\"source_stats\":[]}}\nEOF\n  exit 0\nfi\nif [ \"$1\" = \"unlock\" ]; then\n  sleep 0.5\n  exit 0\nfi\nexit 1\n",
                log_file.display()
            ),
        )
        .unwrap();
        let mut perms = fs::metadata(&fake_bin).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&fake_bin, perms).unwrap();
        env::set_var("PAPERFORGE_FETCH_BIN", &fake_bin);

        // 1. handle_search rejects empty query
        let bad_search = FetchBridge::handle_search(None, &json!({ "query": "  " }));
        assert_eq!(bad_search["ok"], false);

        // 2. handle_search delegates to `paperforge-fetch search <q> --limit 5 --json`
        let res = FetchBridge::handle_search(
            None,
            &json!({ "query": "Disrupting Biofilm Tolerance", "limit": 5, "oa_only": true }),
        );
        assert_eq!(res["ok"], true, "res={res}");
        assert_eq!(res["data"]["count"], 1);
        assert_eq!(res["data"]["hits"][0]["doi"], "10.1002/adma.202501234");
        assert_eq!(res["data"]["hits"][0]["availability"], "oa_pdf");

        // 3. handle_unlock validates http(s) URL and launches detached unlock
        let bad_unlock = FetchBridge::handle_unlock(&json!({ "url": "javascript:alert(1)" }));
        assert_eq!(bad_unlock["ok"], false);

        let ok_unlock = FetchBridge::handle_unlock(&json!({
            "url": "https://onlinelibrary.wiley.com/doi/10.1002/adma.202501234",
            "doi": "10.1002/adma.202501234"
        }));
        assert_eq!(ok_unlock["ok"], true, "ok_unlock={ok_unlock}");
        assert_eq!(ok_unlock["data"]["launched"], true);

        let logged = fs::read_to_string(&log_file).unwrap_or_default();
        assert!(logged.contains("search --limit 5 --json --oa -- Disrupting Biofilm Tolerance"), "logged={logged}");
        assert!(!logged.contains("--sources openalex,crossref,europepmc"), "default search must not truncate to 3 sources: logged={logged}");
        assert!(logged.contains("unlock --url https://onlinelibrary.wiley.com/doi/10.1002/adma.202501234 --doi 10.1002/adma.202501234"), "logged={logged}");

        // Explicit --sources override is still forwarded verbatim
        let res_explicit = FetchBridge::handle_search(
            None,
            &json!({ "query": "Custom Sources", "limit": 3, "sources": "openalex,pubmed" }),
        );
        assert_eq!(res_explicit["ok"], true, "res_explicit={res_explicit}");
        let logged2 = fs::read_to_string(&log_file).unwrap_or_default();
        assert!(logged2.contains("search --limit 3 --sources openalex,pubmed --json -- Custom Sources"), "logged2={logged2}");

        if let Some(v) = old_fetch {
            env::set_var("PAPERFORGE_FETCH_BIN", v);
        } else {
            env::remove_var("PAPERFORGE_FETCH_BIN");
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn fetch_bridge_enforces_bounded_timeout_and_passes_widget_lang() {
        use std::os::unix::fs::PermissionsExt;

        let _g = crate::platform::env_test_lock();
        let old_fetch = env::var_os("PAPERFORGE_FETCH_BIN");
        let old_search_to = env::var_os("PAPERFORGE_FETCH_SEARCH_TIMEOUT_MS");
        let old_unlock_to = env::var_os("PAPERFORGE_FETCH_UNLOCK_TIMEOUT_MS");
        let old_lang = env::var_os("PAPERFORGE_WIDGET_LANG");

        let root = env::temp_dir().join(format!("pf_fetch_timeout_lang_{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();

        let fake_bin = root.join("paperforge-fetch");
        let lang_log = root.join("lang.log");
        fs::write(
            &fake_bin,
            format!(
                "#!/bin/sh\nif [ \"$1\" = \"search\" ]; then\n  sleep 10\n  exit 0\nfi\nif [ \"$1\" = \"unlock\" ]; then\n  printf '%s' \"$PAPERFORGE_WIDGET_LANG\" > \"{}\"\n  echo '{{\"unlocked\":true}}'\n  exit 0\nfi\nexit 0\n",
                lang_log.display()
            ),
        )
        .unwrap();
        let mut perms = fs::metadata(&fake_bin).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&fake_bin, perms).unwrap();
        env::set_var("PAPERFORGE_FETCH_BIN", &fake_bin);
        env::set_var("PAPERFORGE_FETCH_SEARCH_TIMEOUT_MS", "150");

        // 1. Hanging search process is bounded and reaped cleanly with TIMEOUT
        let started = Instant::now();
        let res = FetchBridge::handle_search(None, &json!({ "query": "hanging query" }));
        let elapsed = started.elapsed();
        assert_eq!(res["ok"], false, "{res}");
        assert_eq!(res["error"]["code"], "TIMEOUT", "{res}");
        assert!(elapsed < Duration::from_secs(3), "timeout took too long: {elapsed:?}");

        // 2. unlock(wait=true) honors explicit lang param (not hardcoded zh)
        env::set_var("PAPERFORGE_FETCH_UNLOCK_TIMEOUT_MS", "5000");
        let unlock_res = FetchBridge::handle_unlock(&json!({
            "url": "https://example.org/paper",
            "wait": true,
            "lang": "en-US"
        }));
        assert_eq!(unlock_res["ok"], true, "{unlock_res}");
        assert_eq!(unlock_res["data"]["unlocked"], true);
        assert_eq!(fs::read_to_string(&lang_log).unwrap_or_default(), "en");

        // 3. Fallback to PAPERFORGE_WIDGET_LANG env var when param omitted
        env::set_var("PAPERFORGE_WIDGET_LANG", "ja");
        let unlock_env = FetchBridge::handle_unlock(&json!({
            "url": "https://example.org/paper",
            "wait": true
        }));
        assert_eq!(unlock_env["ok"], true, "{unlock_env}");
        assert_eq!(fs::read_to_string(&lang_log).unwrap_or_default(), "ja");

        for (k, old) in [
            ("PAPERFORGE_FETCH_BIN", old_fetch),
            ("PAPERFORGE_FETCH_SEARCH_TIMEOUT_MS", old_search_to),
            ("PAPERFORGE_FETCH_UNLOCK_TIMEOUT_MS", old_unlock_to),
            ("PAPERFORGE_WIDGET_LANG", old_lang),
        ] {
            if let Some(v) = old {
                env::set_var(k, v);
            } else {
                env::remove_var(k);
            }
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn detect_chrome_session_ready_rejects_empty_profile_and_expired_metadata() {
        let root = env::temp_dir().join(format!("pf_fetch_chrome_ready_{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();

        // 1. Bare empty browser_profile directory must NOT report ready
        fs::create_dir_all(root.join("browser_profile")).unwrap();
        assert!(
            !detect_chrome_session_ready_in_dir(&root),
            "empty browser_profile dir alone must not claim chrome_session_ready=true"
        );

        // 2. Initialized Chrome profile with non-empty Cookies reports ready
        fs::create_dir_all(root.join("browser_profile").join("Default")).unwrap();
        fs::write(
            root.join("browser_profile").join("Default").join("Cookies"),
            b"SQLite format 3\0",
        )
        .unwrap();
        assert!(detect_chrome_session_ready_in_dir(&root));

        // 3. Explicit expired session metadata overrides profile directory and reports false
        fs::write(
            root.join("sessions.json"),
            r#"{"webvpn_expired":true,"sessions":[]}"#,
        )
        .unwrap();
        assert!(
            !detect_chrome_session_ready_in_dir(&root),
            "expired sessions.json must report chrome_session_ready=false"
        );

        // 4. Past-expiry entry also reports false
        fs::write(
            root.join("sessions.json"),
            r#"{"sessions":[{"domain":"wiley.com","expires_at":1000}]}"#,
        )
        .unwrap();
        assert!(!detect_chrome_session_ready_in_dir(&root));

        // 5. Active non-expired session reports true
        fs::write(
            root.join("sessions.json"),
            r#"{"sessions":[{"domain":"wiley.com","expires_at":4102444800,"cookies":[{"name":"sid"}]}]}"#,
        )
        .unwrap();
        assert!(detect_chrome_session_ready_in_dir(&root));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn read_bounded_to_eof_caps_capture_and_drains_all_bytes() {
        let payload = vec![b'x'; 25_000];
        let mut cursor = std::io::Cursor::new(payload.as_slice());
        let captured = read_bounded_to_eof(&mut cursor, 4096);
        assert_eq!(captured.len(), 4096);
        assert_eq!(cursor.position() as usize, payload.len());
    }

    #[test]
    fn test_sch004_sch005_fetch_dedup_rejects_ambiguous_title_and_conflicting_doi_and_non_pdf() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let vault = std::env::temp_dir().join(format!("pf_fetch_sch004_{nanos}"));
        let idx_dir = vault.join(".paperforge").join("indexes");
        fs::create_dir_all(&idx_dir).unwrap();
        let db_path = idx_dir.join("paperforge.db");
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE papers (
                zotero_key TEXT PRIMARY KEY,
                title TEXT,
                doi TEXT,
                url TEXT
            );
            INSERT INTO papers VALUES
              ('ARX00001', 'Unique Arxiv Paper', '10.48550/arXiv.2401.12345', ''),
              ('DUP00001', 'Shared Duplicate Title Study', '10.1000/dup.a', ''),
              ('DUP00002', 'Shared Duplicate Title Study', '10.1000/dup.b', ''),
              ('ONE00001', 'Distinct Single Title Paper', '10.1000/real.2024', '');",
        )
        .unwrap();
        drop(conn);

        // 1. arXiv normalization & lookup
        assert_eq!(
            normalize_arxiv_for_lookup("arXiv:2401.12345v2").as_deref(),
            Some("2401.12345")
        );
        assert_eq!(
            lookup_zotero_key_by_arxiv(&vault, "arXiv:2401.12345v2").as_deref(),
            Some("ARX00001")
        );

        // 2. Ambiguous multi-paper title MUST return None
        assert_eq!(
            lookup_zotero_key_by_title(&vault, "Shared Duplicate Title Study", None),
            None
        );

        // 3. Conflicting DOI on single title match MUST return None
        assert_eq!(
            lookup_zotero_key_by_title(
                &vault,
                "Distinct Single Title Paper",
                Some("10.1000/other.2025")
            ),
            None
        );
        assert_eq!(
            lookup_zotero_key_by_title(
                &vault,
                "Distinct Single Title Paper",
                Some("10.1000/real.2024")
            )
            .as_deref(),
            Some("ONE00001")
        );

        // 4. HTML login wall saved as `.pdf` MUST fail verification & flag rejection
        let out_dir = vault.join("out");
        fs::create_dir_all(&out_dir).unwrap();
        let fake_pdf = out_dir.join("fake.pdf");
        fs::write(&fake_pdf, b"<!DOCTYPE html><html><body>Login</body></html>").unwrap();
        assert!(!is_verified_pdf_file(&fake_pdf));
        assert!(detect_rejected_non_pdf_candidate(
            &json!({ "pdf_path": fake_pdf.to_string_lossy() }),
            &out_dir
        ));

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn test_sch005_webvpn_stderr_sanitizes_cookies_tickets_and_auth_headers() {
        let s1 = summarize_stderr(
            b"error: 403 (Cookie: wengine_vpn_ticket=secret999; JSESSIONID=sess123)\n",
            1,
        );
        assert!(!s1.contains("secret999"), "leaked ticket: {s1}");
        assert!(!s1.contains("sess123"), "leaked jsessionid: {s1}");
        assert!(s1.contains("[REDACTED]"), "missing redaction marker: {s1}");

        let s2 = summarize_stderr(b"error: auth failed Authorization: Bearer tok_abc123\n", 1);
        assert!(!s2.contains("tok_abc123"), "leaked bearer token: {s2}");
        assert!(s2.contains("[REDACTED]"), "missing redaction marker: {s2}");
    }

    #[test]
    fn detect_url_classifies_webvpn_ezproxy_carsi_custom_unknown_and_invalid() {
        // WRD WebVPN with built-in school match
        let r_wrd = FetchBridge::handle_detect_url(&json!({
            "url": "https://webvpn.zju.edu.cn/https/77726476706e69737468656265737421/"
        }));
        assert_eq!(r_wrd["ok"], true, "{r_wrd}");
        assert_eq!(r_wrd["data"]["detected_mode"], "webvpn");
        assert_eq!(r_wrd["data"]["confidence"], "high");
        assert_eq!(
            r_wrd["data"]["normalized_base_url"],
            "https://webvpn.zju.edu.cn"
        );
        assert_eq!(r_wrd["data"]["matched_school"]["id"], "zju");

        // EZproxy
        let r_ez = FetchBridge::handle_detect_url(&json!({
            "url": "https://ezproxy.example.edu/login?url=https://nature.com"
        }));
        assert_eq!(r_ez["ok"], true, "{r_ez}");
        assert_eq!(r_ez["data"]["detected_mode"], "ezproxy");
        assert_eq!(r_ez["data"]["confidence"], "high");
        assert_eq!(
            r_ez["data"]["normalized_base_url"],
            "https://ezproxy.example.edu"
        );

        // CARSI
        let r_carsi = FetchBridge::handle_detect_url(&json!({
            "url": "https://ds.carsi.edu.cn/discovery/idp"
        }));
        assert_eq!(r_carsi["ok"], true, "{r_carsi}");
        assert_eq!(r_carsi["data"]["detected_mode"], "carsi");
        assert_eq!(r_carsi["data"]["confidence"], "high");

        // CARSI school IdP match
        let r_idp = FetchBridge::handle_detect_url(&json!({
            "url": "https://idp.tsinghua.edu.cn/idp/shibboleth"
        }));
        assert_eq!(r_idp["ok"], true, "{r_idp}");
        assert_eq!(r_idp["data"]["detected_mode"], "carsi");
        assert_eq!(r_idp["data"]["matched_school"]["id"], "thu-carsi");

        // Custom university domain
        let r_custom = FetchBridge::handle_detect_url(&json!({
            "url": "https://portal.someuniv.edu.cn/entry"
        }));
        assert_eq!(r_custom["ok"], true, "{r_custom}");
        assert_eq!(r_custom["data"]["detected_mode"], "custom");
        assert_eq!(r_custom["data"]["confidence"], "low");

        // Unknown non-institutional URL
        let r_unknown = FetchBridge::handle_detect_url(&json!({
            "url": "https://example.com/about"
        }));
        assert_eq!(r_unknown["ok"], true, "{r_unknown}");
        assert_eq!(r_unknown["data"]["detected_mode"], "unknown");

        // Invalid URLs
        let r_empty = FetchBridge::handle_detect_url(&json!({ "url": "   " }));
        assert_eq!(r_empty["ok"], false);
        assert_eq!(r_empty["error"]["code"], "VALIDATION_ERROR");

        let r_bad = FetchBridge::handle_detect_url(&json!({ "url": "ftp://invalid host/foo" }));
        assert_eq!(r_bad["ok"], false);
        assert_eq!(r_bad["error"]["code"], "VALIDATION_ERROR");
    }

    #[test]
    fn verification_proof_is_honest_about_unverified_tickets_missing_and_anti_bot() {
        // 1. Ticket present, live_verify skipped -> MUST be partial, never verified!
        let p_partial = build_verification_proof(true, false, None, None, false);
        assert_eq!(p_partial["layer1_ticket"]["status"], "pass");
        assert_eq!(p_partial["layer1_ticket"]["ticket_present"], true);
        assert!(p_partial["layer1_ticket"]["detail_zh"]
            .as_str()
            .unwrap()
            .contains("仅代表曾经登录"));
        assert_eq!(p_partial["layer2_gateway"]["status"], "skipped");
        assert_eq!(p_partial["honest_verdict"]["level"], "partial");

        // 2. Ticket missing and configured -> not_working
        let p_missing = build_verification_proof(false, false, None, None, false);
        assert_eq!(p_missing["layer1_ticket"]["status"], "fail");
        assert_eq!(p_missing["honest_verdict"]["level"], "not_working");

        // 3. Unconfigured, no probe -> untested
        let p_untested = build_verification_proof(false, true, None, None, false);
        assert_eq!(p_untested["layer1_ticket"]["status"], "unknown");
        assert_eq!(p_untested["honest_verdict"]["level"], "untested");

        // 4. Gateway redirected to login -> not_working
        let gw_login = GatewayProbeResult {
            http_status: Some(302),
            redirected_to_login: true,
            latency_ms: Some(120),
            checked_at: Some("2027-01-01T00:00:00Z".to_string()),
            reachable: true,
            anti_bot_detected: false,
            detail_zh: "被重定向至登录页".to_string(),
        };
        let p_login = build_verification_proof(true, false, Some(&gw_login), None, true);
        assert_eq!(p_login["layer2_gateway"]["status"], "fail");
        assert_eq!(p_login["layer2_gateway"]["redirected_to_login"], true);
        assert_eq!(p_login["honest_verdict"]["level"], "not_working");

        // 5. Gateway ok, anti-bot detected -> partial with anti_bot flag
        let gw_ok = GatewayProbeResult {
            http_status: Some(200),
            redirected_to_login: false,
            latency_ms: Some(85),
            checked_at: Some("2027-01-01T00:00:00Z".to_string()),
            reachable: true,
            anti_bot_detected: false,
            detail_zh: "网关响应 HTTP 200".to_string(),
        };
        let pub_bot = PublisherSignal {
            sample_outcome: Some("HTTP 403 Cloudflare challenge".to_string()),
            anti_bot_detected: true,
            detail_zh: "出版社触发 Cloudflare 人机验证".to_string(),
        };
        let p_bot = build_verification_proof(true, false, Some(&gw_ok), Some(&pub_bot), true);
        assert_eq!(p_bot["layer2_gateway"]["status"], "pass");
        assert_eq!(p_bot["layer3_publisher"]["status"], "fail");
        assert_eq!(p_bot["layer3_publisher"]["anti_bot_detected"], true);
        assert_eq!(p_bot["honest_verdict"]["level"], "partial");

        // 6. Ticket pass + gateway pass + no anti-bot -> verified
        let p_ok = build_verification_proof(true, false, Some(&gw_ok), None, true);
        assert_eq!(p_ok["layer1_ticket"]["status"], "pass");
        assert_eq!(p_ok["layer2_gateway"]["status"], "pass");
        assert_eq!(p_ok["honest_verdict"]["level"], "verified");
    }
}

