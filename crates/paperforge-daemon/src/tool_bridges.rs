//! Optional companion bridges for `paperforge-trans` and `paperforge-fetch`.
//!
//! Strictly separate from [`crate::sdk_bridge::SdkBridge`], which remains
//! OCR-only (`["ocr"]`). All status checks are zero-spawn and non-blocking so
//! `kernel.state` stays sub-millisecond even when companion binaries are absent.

use crate::auth_ops;
use crate::config_ops::{load_canonical_config, pf_err, pf_ok, resolve_field_payload, FIELD_SPECS};
use crate::platform::configure_worker_command;
use crate::query_ops::resolve_engine_dir;
use crate::supervisor::{NativeControlDaemon, TranslateJobParams};
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::env;
use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Instant, UNIX_EPOCH};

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

fn resolve_trans_binary() -> Option<PathBuf> {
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

fn summarize_stderr(stderr: &[u8], exit_code: i32) -> String {
    let text = String::from_utf8_lossy(stderr);
    text.lines()
        .map(str::trim)
        .rev()
        .find(|l| !l.is_empty())
        .map(|l| l.chars().take(240).collect())
        .unwrap_or_else(|| format!("exit code {exit_code}"))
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

pub fn trans_layout_cache_path(vault: &Path, paper_key: &str, target_lang: &str) -> (PathBuf, PathBuf) {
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
    for p in [canonical.clone(), ocr_derived, ocr_legacy, ocr_subdir, fallback_path] {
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
        let candidate = PathBuf::from(raw);
        if candidate.is_file() {
            return Some(candidate);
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

        let (ocr_dir, cache_path) = trans_layout_cache_path(vp, paper_key, target_lang);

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

        let Some(bin) = resolve_trans_binary() else {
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

        if let Some(parent) = cache_path.parent() {
            let _ = fs::create_dir_all(parent);
        }

        let mut cmd = Command::new(&bin);
        cmd.arg("layout").arg("--bundle").arg(&ocr_dir);
        if let Some(ref pages) = requested_pages {
            let joined = pages
                .iter()
                .map(ToString::to_string)
                .collect::<Vec<_>>()
                .join(",");
            cmd.arg("--pages").arg(joined);
        }
        cmd.arg("--target-lang")
            .arg(target_lang)
            .arg("--out")
            .arg(&cache_path)
            .arg("--json")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        if let Some(api_key) = auth_ops::read_secret("trans", None) {
            cmd.env("PAPERFORGE_TRANS_API_KEY", api_key);
        }
        configure_worker_command(&mut cmd);

        let output = match cmd.output() {
            Ok(out) => out,
            Err(e) => {
                return pf_err(
                    "native.trans.layout",
                    "TRANS_SPAWN_FAILED",
                    &format!("failed to invoke paperforge-trans: {e}"),
                    json!({ "program": bin.to_string_lossy().into_owned() }),
                    &[],
                );
            }
        };

        if !output.status.success() {
            let rc = output.status.code().unwrap_or(1);
            let reason = summarize_stderr(&output.stderr, rc);
            return pf_err(
                "native.trans.layout",
                "TRANS_LAYOUT_FAILED",
                &reason,
                json!({
                    "exit_code": rc,
                    "paper_key": paper_key,
                    "target_lang": target_lang,
                }),
                &[],
            );
        }

        let layout_val = fs::read(&cache_path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .or_else(|| parse_json_stdout(&output.stdout))
            .unwrap_or_else(|| json!({}));

        pf_ok(
            "native.trans.layout",
            json!({
                "cached": false,
                "paper_key": paper_key,
                "target_lang": target_lang,
                "cache_path": cache_path.to_string_lossy().into_owned(),
                "layout": layout_val,
            }),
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
        if crate::ocr_artifact::resolve_structured_blocks(&ocr_dir).is_some() {
            cmd.arg("-b").arg(&ocr_dir);
        }
        cmd.arg("-o")
            .arg(&work_dir)
            .arg("--from")
            .arg(source_lang)
            .arg("--to")
            .arg(target_lang)
            .arg("--no-preview");

        if let Some(provider) = params
            .get("provider")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| matches!(*s, "openai" | "ollama" | "mock"))
        {
            cmd.arg("--provider").arg(provider);
        }
        if let Some(base_url) = params
            .get("base_url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            cmd.arg("--base-url").arg(base_url);
        }
        if let Some(model) = params
            .get("model")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            cmd.arg("--model").arg(model);
        }

        cmd.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        // Pass API keys exclusively via env (never argv).
        if let Some(api_key) = auth_ops::read_secret("trans", None) {
            cmd.env("PAPERFORGE_TRANS_API_KEY", &api_key);
            cmd.env("OPENAI_API_KEY", api_key);
        }
        cmd.env("PAPERFORGE_TRANS_NO_PROMPT", "1");
        configure_worker_command(&mut cmd);

        let output = match cmd.output() {
            Ok(out) => out,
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

        if !output.status.success() {
            let _ = fs::remove_dir_all(&work_dir);
            let rc = output.status.code().unwrap_or(1);
            let reason = summarize_stderr(&output.stderr, rc);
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
        let has_trans_bin = resolve_trans_binary().is_some();
        let has_api_key = resolve_trans_api_key().is_some();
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
            status = "done";
            let cached_sha = fs::read(hit_path)
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                .and_then(|v| {
                    v.get("source_pdf_sha256")
                        .and_then(Value::as_str)
                        .map(|s| s.trim().to_string())
                })
                .filter(|s| !s.is_empty());
            if let Some(expected_sha) = cached_sha {
                let explicit_pdf = params.get("pdf_path").and_then(Value::as_str);
                if let Some(source_pdf) = resolve_source_pdf_for_trans(vp, paper_key, explicit_pdf)
                {
                    if let Some(actual_sha) = crate::board_ops::stream_sha256_hex(&source_pdf) {
                        if !actual_sha.eq_ignore_ascii_case(&expected_sha) {
                            status = "stale";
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
        let provider = params
            .get("provider")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| matches!(*s, "openai" | "ollama" | "mock"))
            .map(ToOwned::to_owned);
        let base_url = params
            .get("base_url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let model = params
            .get("model")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);

        let submit = daemon.submit_translate_job(TranslateJobParams {
            vault: vp.to_path_buf(),
            paper_key: paper_key.to_string(),
            target_lang: target_lang.to_string(),
            source_lang: source_lang.to_string(),
            source_pdf,
            ocr_dir: ocr_dir.is_dir().then_some(ocr_dir),
            cache_path: canonical_cache,
            bin_path: bin,
            force,
            provider,
            base_url,
            model,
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
        let status = match submit.get("status").and_then(Value::as_str) {
            Some("translating" | "running" | "cancelling") => "translating",
            _ => "queued",
        };
        pf_ok(
            "native.trans.start",
            json!({
                "job_id": job_id,
                "status": status,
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

        if !ocr_dir.is_dir() {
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
        }

        let mut cmd = Command::new(&bin);
        cmd.arg("render")
            .arg(&source_pdf)
            .arg("-b")
            .arg(&ocr_dir)
            .arg("--cache")
            .arg(&cache_path)
            .arg("--from")
            .arg(source_lang)
            .arg("--to")
            .arg(target_lang)
            .arg("--stdout")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        configure_worker_command(&mut cmd);

        let output = match cmd.output() {
            Ok(out) => out,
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
            }),
        )
    }
}

fn detect_chrome_session_ready() -> bool {
    let data_dir = env::var("PAPERFORGE_FETCH_DATA_DIR")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            env::var("HOME")
                .or_else(|_| env::var("USERPROFILE"))
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .map(|h| PathBuf::from(h).join(".paperforge-fetch"))
        });
    let Some(dir) = data_dir else {
        return false;
    };
    if !dir.is_dir() {
        return false;
    }
    for name in [
        "session_vault.dpapi",
        "session_vault.json",
        "sessions.json",
    ] {
        if dir.join(name).is_file() {
            return true;
        }
    }
    dir.join("browser_profile").is_dir()
}

/// Companion bridge for `paperforge-fetch` Chrome-backed acquisition -> Zotero -> auto sync.
pub struct FetchBridge;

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
    /// `{ vault, query, zotero_collection?: "...", auto_sync?: true }`.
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
        let default_collection = resolve_canonical_string(vault, "fetch_default_collection", "");
        let zotero_collection = params
            .get("zotero_collection")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| {
                let c = default_collection.trim();
                (!c.is_empty()).then(|| c.to_string())
            });
        let unpaywall_email = resolve_canonical_string(vault, "fetch_unpaywall_email", "");
        let auto_sync = params
            .get("auto_sync")
            .and_then(Value::as_bool)
            .unwrap_or(true);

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

        let mut cmd = Command::new(&bin);
        cmd.arg("fetch").arg(query);
        if let Some(ref col) = zotero_collection {
            cmd.arg("--zotero-collection").arg(col);
        }
        cmd.arg("--jsonl")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if !unpaywall_email.trim().is_empty() {
            cmd.env("UNPAYWALL_EMAIL", unpaywall_email.trim());
        }
        configure_worker_command(&mut cmd);

        let output = match cmd.output() {
            Ok(out) => out,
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

        if !output.status.success() {
            let rc = output.status.code().unwrap_or(1);
            let reason = summarize_stderr(&output.stderr, rc);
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

        let fetch_val = parse_last_jsonl_object(&output.stdout)
            .or_else(|| parse_json_stdout(&output.stdout))
            .unwrap_or_else(|| json!({}));

        let (synced, sync_val) = if auto_sync {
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
                    None => (false, json!({ "skipped": true, "reason": "sync_not_applicable" })),
                }
            } else {
                (false, json!({ "skipped": true, "reason": "no_vault" }))
            }
        } else {
            (false, json!({ "skipped": true, "reason": "auto_sync_disabled" }))
        };

        pf_ok(
            "native.fetch.run",
            json!({
                "query": query,
                "zotero_collection": zotero_collection,
                "auto_sync": auto_sync,
                "synced": synced,
                "fetch": fetch_val,
                "sync": sync_val,
            }),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    use std::time::{SystemTime, UNIX_EPOCH};

    static ENV_LOCK: Mutex<()> = Mutex::new(());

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
        let _g = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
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
        let _g = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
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
        assert_eq!(parse_last_jsonl_object(single.as_bytes()).unwrap()["ok"], true);

        let non_object = "[1,2,3]\nplain log line\n";
        assert!(parse_last_jsonl_object(non_object.as_bytes()).is_none());
    }

    #[test]
    fn trans_pdf_cache_fast_path_and_missing_binary_error() {
        let _g = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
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
        assert_eq!(canonical_ocr, ocr_dir.join("derived").join("translated.zh.pdf"));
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
        let legacy_hit =
            TransBridge::handle_pdf(Some(&vault), &json!({ "paper_key": "PDFKEY01" }));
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
        let _g = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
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

        // 2. Matching SHA-256 cache -> status == "done"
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

        let s_done = TransBridge::handle_paper_status(
            &daemon,
            Some(&vault),
            &json!({ "paper_key": "STAT01", "pdf_path": src_pdf.to_string_lossy() }),
        );
        assert_eq!(s_done["ok"], true, "{s_done}");
        assert_eq!(s_done["data"]["status"], "done");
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
        let _g = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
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
        let cache_path = derived_dir.join("trans-cache.zh.json");
        fs::write(
            &cache_path,
            br#"{"schema_version":1,"source_pdf_sha256":"","target_lang":"zh","entries":{"a":"b"}}"#,
        )
        .unwrap();

        #[cfg(windows)]
        {
            let fake_bin = vault.join("fake_trans_render.cmd");
            fs::write(&fake_bin, "@echo off\r\necho %%PDF-1.4-INRAM\r\nexit /b 0\r\n").unwrap();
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
}
