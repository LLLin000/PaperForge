//! Native MCP stdio server (`paperforge-daemon --mcp`), stable binary routing,
//! Poki-style live Agent session presence, handshake auto-injection,
//! and safe vault-local Agent MCP installer / self-check commands.
//!
//! Zero external dependencies beyond `serde_json` + `rusqlite`:
//! - Dual-framing JSON-RPC 2.0 on stdin/stdout (`NDJSON` + `Content-Length` LSP framing)
//! - Exposes high-signal MCP tools backed by Rust `<5ms` queries and
//!   on-demand Python worker delegation
//! - Non-destructive vault-local MCP config installation (`.mcp.json`,
//!   `.cursor/mcp.json`, `opencode.json`) that never clobbers unrelated servers

use crate::board_ops::{
    build_paper_board_native, pull_paper_artifacts_native, try_read_indexed_paper_native,
    try_retrieve_bm25_native,
};
use crate::brief::{build_agent_brief, discover_vault_from_cwd, query_library_filtered};
use crate::config_ops::{load_canonical_config, pf_err, pf_ok, strip_verbatim_prefix, PF_VERSION};
use crate::platform::{
    acquire_advisory_lock, atomic_write_bytes, attach_child_to_job,
    is_pid_alive, kill_process_tree, now_unix_secs, panic_payload_message,
};
use crate::query_ops::{open_readonly_db, resolve_engine_dir, try_handle_annotations_cli, try_handle_search_cli};
use crate::supervisor::NativeControlDaemon;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::env;
use std::fs;
use std::io::{self, BufRead, BufReader, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FramingMode {
    Ndjson,
    ContentLength,
}

fn user_home_dir() -> Option<PathBuf> {
    env::var("HOME")
        .or_else(|_| env::var("USERPROFILE"))
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
}

/// Resolve `~/.paperforge` honoring `PAPERFORGE_HOME` (if set and non-empty),
/// otherwise falling back to `HOME` / `USERPROFILE` + `.paperforge`.
pub fn paperforge_home_dir() -> Option<PathBuf> {
    if let Ok(pf) = env::var("PAPERFORGE_HOME") {
        let trimmed = pf.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    Some(user_home_dir()?.join(".paperforge"))
}

pub fn agent_sessions_path() -> Option<PathBuf> {
    Some(paperforge_home_dir()?.join("state").join("agent-sessions.json"))
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let yr = y + if m <= 2 { 1 } else { 0 };
    (yr, m as u32, d as u32)
}

pub fn format_unix_iso_utc(secs_u64: u64) -> String {
    let days = (secs_u64 / 86_400) as i64;
    let rem = secs_u64 % 86_400;
    let hh = rem / 3600;
    let mm = (rem % 3600) / 60;
    let ss = rem % 60;
    let (yr, mo, dy) = civil_from_days(days);
    format!("{yr:04}-{mo:02}-{dy:02}T{hh:02}:{mm:02}:{ss:02}Z")
}

fn utc_iso8601_now() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format_unix_iso_utc(secs)
}

fn utc_date_today() -> String {
    let days = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| (d.as_secs() / 86_400) as i64)
        .unwrap_or(0);
    let (yr, mo, dy) = civil_from_days(days);
    format!("{yr:04}-{mo:02}-{dy:02}")
}

/// Atomically bump `<engine_dir>/indexes/.state-seq.json` so Obsidian refreshes live.
pub fn bump_vault_state_seq(vault: &Path, reason: &str, changed_keys: &[&str]) -> i64 {
    let engine = resolve_engine_dir(vault);
    if load_canonical_config(vault).is_err() && !engine.is_dir() {
        return 0;
    }
    let idx_dir = engine.join("indexes");
    if fs::create_dir_all(&idx_dir).is_err() {
        return 0;
    }
    let seq_path = idx_dir.join(".state-seq.json");
    let lock_path = idx_dir.join(".state-seq.json.lock");
    let _guard = acquire_advisory_lock(&lock_path, 3000).ok();

    let prev_seq = fs::read_to_string(&seq_path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|v| v.get("seq").and_then(|s| s.as_i64()))
        .unwrap_or(0);
    let next_seq = prev_seq + 1;

    let mut dedup: Vec<String> = Vec::new();
    for k in changed_keys {
        let s = k.trim();
        if !s.is_empty() && !dedup.iter().any(|x| x == s) {
            dedup.push(s.to_string());
        }
    }
    dedup.truncate(50);

    let payload = json!({
        "seq": next_seq,
        "updated_at": utc_iso8601_now(),
        "reason": reason.trim(),
        "changed_keys": dedup,
    });
    if let Ok(bytes) = serde_json::to_vec(&payload) {
        let _ = atomic_write_bytes(&seq_path, &bytes);
    }
    next_seq
}

pub fn stable_daemon_bin_path() -> Option<PathBuf> {
    let pf_home = paperforge_home_dir()?;
    let exe = if cfg!(windows) {
        "paperforge-daemon.exe"
    } else {
        "paperforge-daemon"
    };
    Some(pf_home.join("bin").join(exe))
}

fn daemon_meta_file_path() -> Option<PathBuf> {
    let pf_home = paperforge_home_dir()?;
    Some(pf_home.join("bin").join(".daemon-meta.json"))
}

/// Resolve the binary path to write into Agent MCP configurations.
/// Prefers the stable symlink/shim `~/.paperforge/bin/paperforge-daemon(.exe)` if
/// it exists, otherwise falls back to versioned `.daemon-meta.json` or `current_exe()`.
pub fn resolve_stable_binary_path(explicit_override: Option<&Path>) -> PathBuf {
    if let Some(p) = explicit_override {
        if !p.as_os_str().is_empty() {
            return strip_verbatim_prefix(&fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf()));
        }
    }
    if let Some(stable) = stable_daemon_bin_path() {
        if stable.is_file() {
            return strip_verbatim_prefix(&stable);
        }
    }
    if let Some(meta_path) = daemon_meta_file_path() {
        if let Some(bin_dir) = meta_path.parent() {
            if let Ok(raw) = fs::read_to_string(&meta_path) {
                if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                    if let Some(verified) = validate_meta_binary_for_reexec(bin_dir, &val, PF_VERSION)
                    {
                        return strip_verbatim_prefix(&verified);
                    }
                }
            }
        }
    }
    env::current_exe()
        .map(|p| strip_verbatim_prefix(&p))
        .unwrap_or_else(|_| PathBuf::from("paperforge-daemon"))
}

fn parse_semver_precedence(raw: &str) -> Option<(u64, u64, u64, i8, u64, u64, String)> {
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    if trimmed.is_empty() {
        return None;
    }
    // Split optional `.postN`
    let (without_post, post_num) = if let Some((left, right)) = trimmed.rsplit_once(".post") {
        if !right.is_empty() && right.bytes().all(|b| b.is_ascii_digit()) {
            (left, right.parse::<u64>().ok()?)
        } else {
            (trimmed, 0)
        }
    } else {
        (trimmed, 0)
    };

    // Split core and optional pre-release (either `2.0.6-rc.1` or PEP440 `2.0.6rc1`)
    let (core, pre_raw) = if let Some((c, p)) = without_post.split_once('-') {
        (c, p.to_string())
    } else {
        let lower = without_post.to_ascii_lowercase();
        let mut split_idx = None;
        for marker in ["alpha", "beta", "rc", "a", "b"] {
            if let Some(pos) = lower.find(marker) {
                if pos > 0 && without_post[..pos].ends_with(|ch: char| ch.is_ascii_digit()) {
                    split_idx = Some(pos);
                    break;
                }
            }
        }
        match split_idx {
            Some(pos) => (&without_post[..pos], without_post[pos..].to_string()),
            None => (without_post, String::new()),
        }
    };

    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    let patch = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }

    if pre_raw.is_empty() {
        return Some((major, minor, patch, 0, 0, post_num, String::new()));
    }

    let pre_lower = pre_raw.trim().to_ascii_lowercase();
    let (stage_rank, rest) = if let Some(r) = pre_lower.strip_prefix("alpha") {
        (-3i8, r)
    } else if let Some(r) = pre_lower.strip_prefix("beta") {
        (-2i8, r)
    } else if let Some(r) = pre_lower.strip_prefix("rc") {
        (-1i8, r)
    } else if let Some(r) = pre_lower.strip_prefix('a') {
        (-3i8, r)
    } else if let Some(r) = pre_lower.strip_prefix('b') {
        (-2i8, r)
    } else {
        (-4i8, pre_lower.as_str())
    };
    let num_str = rest.trim_start_matches(['.', '-']);
    let stage_num = if !num_str.is_empty() && num_str.bytes().all(|b| b.is_ascii_digit()) {
        num_str.parse::<u64>().unwrap_or(0)
    } else {
        0
    };
    Some((major, minor, patch, stage_rank, stage_num, post_num, pre_lower))
}

pub fn is_meta_tag_compatible_for_reexec(meta_tag: &str, current_version: &str) -> bool {
    let Some(m) = parse_semver_precedence(meta_tag) else {
        return false;
    };
    let Some(c) = parse_semver_precedence(current_version) else {
        return false;
    };
    m >= c
}

/// Validate `.daemon-meta.json` `binaryPath`:
/// 1. `tag` is present and `>= current_version` (rejecting pre-release downgrades).
/// 2. `sha256` is a valid 64-hex digest matching the on-disk file bytes.
/// 3. `binaryPath` canonicalizes strictly inside `managed_bin_dir` (no symlink/traversal escape)
///    and its file name starts with `paperforge-daemon`.
pub fn validate_meta_binary_for_reexec(
    managed_bin_dir: &Path,
    meta_val: &Value,
    current_version: &str,
) -> Option<PathBuf> {
    let tag = meta_val.get("tag").and_then(|v| v.as_str()).unwrap_or("").trim();
    if tag.is_empty() || !is_meta_tag_compatible_for_reexec(tag, current_version) {
        return None;
    }
    let expected_sha = meta_val
        .get("sha256")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if expected_sha.len() != 64 || !expected_sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let bp = meta_val.get("binaryPath").and_then(|v| v.as_str())?.trim();
    if bp.is_empty() {
        return None;
    }
    let target = PathBuf::from(bp);
    if !target.is_file() {
        return None;
    }
    let bin_canon = strip_verbatim_prefix(&fs::canonicalize(managed_bin_dir).ok()?);
    let tgt_canon = strip_verbatim_prefix(&fs::canonicalize(&target).ok()?);
    if tgt_canon.parent() != Some(bin_canon.as_path()) {
        return None;
    }
    let fname = tgt_canon
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !fname.starts_with("paperforge-daemon") {
        return None;
    }
    let bytes = fs::read(&tgt_canon).ok()?;
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    let actual_sha = format!("{:x}", hasher.finalize());
    if actual_sha != expected_sha {
        return None;
    }
    Some(tgt_canon)
}

/// When invoked via the stable shim `~/.paperforge/bin/paperforge-daemon(.exe)` while
/// `.daemon-meta.json` points to an equal-or-newer versioned binary in the same
/// managed bin dir, transparently forward execution with `PAPERFORGE_DAEMON_NO_REEXEC=1`
/// (prevents loops, never hijacks explicit `cargo`/`--binary` invocations, never
/// downgrades to an older/pre-release binary, and verifies containment + SHA-256).
pub fn maybe_reexec_latest_binary(raw_args: &[String]) -> Option<i32> {
    if env::var("PAPERFORGE_DAEMON_NO_REEXEC")
        .map(|v| v.trim() == "1")
        .unwrap_or(false)
    {
        return None;
    }
    let stable = stable_daemon_bin_path()?;
    let cur = env::current_exe().ok()?;
    let stable_canon = strip_verbatim_prefix(&fs::canonicalize(&stable).unwrap_or(stable.clone()));
    let cur_canon = strip_verbatim_prefix(&fs::canonicalize(&cur).unwrap_or(cur));
    if cur_canon != stable_canon {
        return None;
    }

    let meta_path = daemon_meta_file_path()?;
    let bin_dir = meta_path.parent()?;
    let raw = fs::read_to_string(&meta_path).ok()?;
    let val: Value = serde_json::from_str(&raw).ok()?;
    let tgt_canon = validate_meta_binary_for_reexec(bin_dir, &val, PF_VERSION)?;
    if cur_canon == tgt_canon {
        return None;
    }
    let mut cmd = Command::new(&tgt_canon);
    cmd.args(raw_args)
        .env("PAPERFORGE_DAEMON_NO_REEXEC", "1")
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    let mut child = cmd.spawn().ok()?;
    attach_child_to_job(&child);
    match child.wait() {
        Ok(st) => Some(st.code().unwrap_or(0)),
        Err(_) => None,
    }
}

fn normalize_platform(platform: &str) -> String {
    let p = platform.trim().to_ascii_lowercase();
    if p.is_empty() {
        "claude".to_string()
    } else {
        p
    }
}

fn mcp_target_relpath(platform: &str) -> &'static str {
    match platform {
        "opencode" => "opencode.json",
        "cursor" => ".cursor/mcp.json",
        _ => ".mcp.json",
    }
}

fn build_mcp_entry_and_snippet(
    vault: &Path,
    platform: &str,
    binary_path: &Path,
) -> (Value, Option<String>) {
    let bin_str = strip_verbatim_prefix(binary_path).to_string_lossy().into_owned();
    let vault_str = strip_verbatim_prefix(&fs::canonicalize(vault).unwrap_or_else(|_| vault.to_path_buf()))
        .to_string_lossy()
        .into_owned();

    if platform == "opencode" {
        let snippet = json!({
            "mcp": {
                "paperforge": {
                    "type": "local",
                    "command": [bin_str, "--mcp", "--vault", vault_str],
                    "enabled": true
                }
            }
        });
        return (snippet, None);
    }

    let snippet = json!({
        "mcpServers": {
            "paperforge": {
                "command": bin_str,
                "args": ["--mcp", "--vault", vault_str]
            }
        }
    });
    let toml_snippet = if platform == "codex" {
        let esc = |s: &str| s.replace('\\', "\\\\").replace('"', "\\\"");
        Some(format!(
            "[mcp_servers.paperforge]\ncommand = \"{}\"\nargs = [\"--mcp\", \"--vault\", \"{}\"]",
            esc(&bin_str),
            esc(&vault_str)
        ))
    } else {
        None
    };
    (snippet, toml_snippet)
}

pub fn handle_mcp_config(vault: &Path, platform: &str, binary_override: Option<&Path>) -> Value {
    let norm_plat = normalize_platform(platform);
    let clean_vault = strip_verbatim_prefix(&fs::canonicalize(vault).unwrap_or_else(|_| vault.to_path_buf()));
    let bin = resolve_stable_binary_path(binary_override);
    let rel = mcp_target_relpath(&norm_plat);
    let target_file = clean_vault.join(rel);
    let (snippet, toml_snippet) = build_mcp_entry_and_snippet(&clean_vault, &norm_plat, &bin);

    let mut data = json!({
        "platform": norm_plat,
        "vault": clean_vault.to_string_lossy(),
        "binary_path": bin.to_string_lossy(),
        "target_file": target_file.to_string_lossy(),
        "target_relpath": rel,
        "config_snippet": snippet,
    });
    if let Some(toml) = toml_snippet {
        if let Some(obj) = data.as_object_mut() {
            obj.insert("toml_snippet".into(), json!(toml));
        }
    }
    pf_ok("mcp-config", data)
}

pub fn handle_mcp_install(
    vault: &Path,
    platform: &str,
    binary_override: Option<&Path>,
) -> (i32, Value) {
    let norm_plat = normalize_platform(platform);
    let clean_vault = strip_verbatim_prefix(&fs::canonicalize(vault).unwrap_or_else(|_| vault.to_path_buf()));
    let bin = resolve_stable_binary_path(binary_override);
    let rel = mcp_target_relpath(&norm_plat);
    let target_file = clean_vault.join(rel);
    let (snippet, toml_snippet) = build_mcp_entry_and_snippet(&clean_vault, &norm_plat, &bin);

    if norm_plat == "codex" {
        return (
            1,
            pf_err(
                "mcp-install",
                "UNSUPPORTED_FORMAT",
                "Codex uses TOML config (~/.codex/config.toml); refusing to write JSON .mcp.json.",
                json!({
                    "platform": norm_plat,
                    "target_relpath": ".codex/config.toml",
                    "toml_snippet": toml_snippet,
                    "config_snippet": snippet,
                }),
                &["Add the provided `toml_snippet` to `~/.codex/config.toml` manually."],
            ),
        );
    }

    let mut created_new = true;
    let mut root_obj: Map<String, Value> = if target_file.exists() {
        created_new = false;
        match fs::read_to_string(&target_file) {
            Ok(raw) if raw.trim().is_empty() => Map::new(),
            Ok(raw) => match serde_json::from_str::<Value>(&raw) {
                Ok(Value::Object(obj)) => obj,
                Ok(_) => {
                    return (
                        1,
                        pf_err(
                            "mcp-install",
                            "VALIDATION_ERROR",
                            &format!(
                                "Existing {} is not a JSON object; refusing to overwrite.",
                                target_file.display()
                            ),
                            json!({ "target_file": target_file.to_string_lossy() }),
                            &["Fix the JSON syntax manually or copy the snippet via `paperforge-daemon mcp-config`."],
                        ),
                    );
                }
                Err(e) => {
                    return (
                        1,
                        pf_err(
                            "mcp-install",
                            "VALIDATION_ERROR",
                            &format!(
                                "Existing {} contains invalid JSON ({e}); refusing to overwrite.",
                                target_file.display()
                            ),
                            json!({ "target_file": target_file.to_string_lossy() }),
                            &["Fix the JSON syntax manually or copy the snippet via `paperforge-daemon mcp-config`."],
                        ),
                    );
                }
            },
            Err(e) => {
                return (
                    1,
                    pf_err(
                        "mcp-install",
                        "IO_ERROR",
                        &format!("Cannot read {}: {e}", target_file.display()),
                        json!({ "target_file": target_file.to_string_lossy() }),
                        &[],
                    ),
                );
            }
        }
    } else {
        Map::new()
    };

    let (top_key, entry_val) = if norm_plat == "opencode" {
        ("mcp", snippet["mcp"]["paperforge"].clone())
    } else {
        ("mcpServers", snippet["mcpServers"]["paperforge"].clone())
    };

    let section = root_obj
        .entry(top_key.to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    let Some(section_obj) = section.as_object_mut() else {
        return (
            1,
            pf_err(
                "mcp-install",
                "VALIDATION_ERROR",
                &format!(
                    "Existing key '{}' in {} is not an object; refusing to overwrite.",
                    top_key,
                    target_file.display()
                ),
                json!({ "target_file": target_file.to_string_lossy() }),
                &[],
            ),
        );
    };
    section_obj.insert("paperforge".to_string(), entry_val);

    let mut out_bytes = match serde_json::to_vec_pretty(&Value::Object(root_obj)) {
        Ok(b) => b,
        Err(e) => {
            return (
                1,
                pf_err(
                    "mcp-install",
                    "INTERNAL_ERROR",
                    &format!("Failed to serialize {}: {e}", target_file.display()),
                    json!({ "target_file": target_file.to_string_lossy() }),
                    &[],
                ),
            );
        }
    };
    out_bytes.push(b'\n');
    if let Err(e) = atomic_write_bytes(&target_file, &out_bytes) {
        return (
            1,
            pf_err(
                "mcp-install",
                "IO_ERROR",
                &format!("Failed to write {}: {e}", target_file.display()),
                json!({ "target_file": target_file.to_string_lossy() }),
                &[],
            ),
        );
    }

    let mut data = json!({
        "installed": true,
        "created_new": created_new,
        "platform": norm_plat,
        "vault": clean_vault.to_string_lossy(),
        "binary_path": bin.to_string_lossy(),
        "target_file": target_file.to_string_lossy(),
        "target_relpath": rel,
    });
    if let Some(toml) = toml_snippet {
        if let Some(obj) = data.as_object_mut() {
            obj.insert("toml_snippet".into(), json!(toml));
        }
    }
    (0, pf_ok("mcp-install", data))
}

fn platform_skill_relpath(platform: &str) -> &'static str {
    match platform {
        "opencode" => ".opencode/skills",
        "claude" => ".claude/skills",
        "codex" => ".codex/skills",
        "cursor" => ".cursor/skills",
        "windsurf" => ".windsurf/skills",
        "github_copilot" => ".github/skills",
        "gemini" => ".gemini/skills",
        "cline" => ".cline/skills",
        "kilo" => ".kilocode/skills",
        "kimi" => ".kimi/skills",
        "augment" => ".augment/skills",
        "trae" => ".trae/skills",
        _ => ".agents/skills",
    }
}

pub fn machine_skill_hub_dir() -> Option<PathBuf> {
    Some(paperforge_home_dir()?.join("skills").join("paperforge"))
}

pub fn agent_installs_registry_path() -> Option<PathBuf> {
    Some(paperforge_home_dir()?.join("agent-installs.json"))
}

/// Locate packaged `paperforge/skills/paperforge` source directory (Zero-Python):
/// 1. `PAPERFORGE_SKILL_SOURCE_DIR` env var
/// 2. Packaged sibling/repo `paperforge/skills/paperforge` (or `skills/paperforge` next to daemon binary)
/// 3. Existing machine Skill Hub `~/.paperforge/skills/paperforge`
pub fn resolve_packaged_skill_source_dir() -> Option<PathBuf> {
    if let Ok(env_dir) = env::var("PAPERFORGE_SKILL_SOURCE_DIR") {
        let trimmed = env_dir.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if p.join("SKILL.md").is_file() {
                return Some(strip_verbatim_prefix(&p));
            }
        }
    }
    if let Ok(exe) = env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            for rel in [
                exe_dir.join("skills").join("paperforge"),
                exe_dir.join("paperforge").join("skills").join("paperforge"),
            ] {
                if rel.join("SKILL.md").is_file() {
                    return Some(strip_verbatim_prefix(&rel));
                }
            }
            let mut cur = Some(exe_dir);
            for _ in 0..6 {
                let Some(dir) = cur else { break };
                let cand = dir.join("paperforge").join("skills").join("paperforge");
                if cand.join("SKILL.md").is_file() {
                    return Some(strip_verbatim_prefix(&cand));
                }
                cur = dir.parent();
            }
        }
    }
    if let Ok(cwd) = env::current_dir() {
        let mut cur = Some(cwd.as_path());
        for _ in 0..4 {
            let Some(dir) = cur else { break };
            let cand = dir.join("paperforge").join("skills").join("paperforge");
            if cand.join("SKILL.md").is_file() {
                return Some(strip_verbatim_prefix(&cand));
            }
            cur = dir.parent();
        }
    }
    if let Some(hub) = machine_skill_hub_dir() {
        if hub.join("SKILL.md").is_file() {
            return Some(strip_verbatim_prefix(&hub));
        }
    }
    None
}

pub fn resolve_skill_source_dir() -> Option<PathBuf> {
    if let Some(hub) = machine_skill_hub_dir() {
        if hub.join("SKILL.md").is_file() {
            return Some(strip_verbatim_prefix(&hub));
        }
    }
    resolve_packaged_skill_source_dir()
}

fn collect_skill_files(root: &Path, dir: &Path, out: &mut Vec<(String, PathBuf)>) {
    let Ok(rd) = fs::read_dir(dir) else {
        return;
    };
    for entry in rd.flatten() {
        let p = entry.path();
        let Ok(meta) = fs::symlink_metadata(&p) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str == "__pycache__" {
            continue;
        }
        if meta.is_dir() {
            collect_skill_files(root, &p, out);
        } else if meta.is_file() {
            if name_str.to_ascii_lowercase().ends_with(".pyc") {
                continue;
            }
            if let Ok(rel) = p.strip_prefix(root) {
                let rel_posix = rel
                    .components()
                    .map(|c| c.as_os_str().to_string_lossy().into_owned())
                    .collect::<Vec<_>>()
                    .join("/");
                out.push((rel_posix, p));
            }
        }
    }
}

/// Deterministic SHA-256 digest matching `paperforge/services/skill_deploy.py::_skill_tree_digest`
/// byte-for-byte (sorted POSIX relative paths, `\x00`, CRLF -> LF normalized).
pub fn skill_tree_digest(root: &Path) -> Option<String> {
    if !root.is_dir() {
        return None;
    }
    let mut files = Vec::new();
    collect_skill_files(root, root, &mut files);
    if files.is_empty() {
        return None;
    }
    files.sort_by(|a, b| a.0.cmp(&b.0));
    let mut hasher = Sha256::new();
    for (rel, path) in files {
        let bytes = fs::read(&path).ok()?;
        hasher.update(rel.as_bytes());
        hasher.update([0u8]);
        let mut i = 0;
        while i < bytes.len() {
            if i + 1 < bytes.len() && bytes[i] == b'\r' && bytes[i + 1] == b'\n' {
                hasher.update([b'\n']);
                i += 2;
            } else {
                hasher.update([bytes[i]]);
                i += 1;
            }
        }
    }
    Some(format!("{:x}", hasher.finalize()))
}

fn is_link_to_dir(dst: &Path, hub: &Path) -> bool {
    match (fs::canonicalize(dst), fs::canonicalize(hub)) {
        (Ok(a), Ok(b)) => {
            let a_clean = strip_verbatim_prefix(&a);
            let b_clean = strip_verbatim_prefix(&b);
            a_clean == b_clean && strip_verbatim_prefix(dst) != b_clean
        }
        _ => false,
    }
}

fn is_symlink_or_reparse(p: &Path) -> bool {
    fs::symlink_metadata(p)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
}

fn is_known_skill_parent(parent: &Path) -> bool {
    let pname = parent
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    pname == "skills" || pname.ends_with("_skills") || pname.ends_with("-skills") || pname == ".skills"
}

fn is_safe_registered_skill_dir(dst: &Path, hub: &Path) -> Result<(), String> {
    if !dst.is_absolute() {
        return Err("skill_dir must be an absolute path".into());
    }
    if dst.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err("skill_dir must not contain '..' segments".into());
    }
    if dst.file_name().and_then(|n| n.to_str()) != Some("paperforge") {
        return Err("skill_dir leaf directory must be named 'paperforge'".into());
    }
    let Some(parent) = dst.parent() else {
        return Err("skill_dir must have a parent skills directory".into());
    };
    if parent.parent().is_none() {
        return Err("skill_dir cannot sit directly at filesystem root".into());
    }
    if let Some(home) = user_home_dir() {
        let home_canon = strip_verbatim_prefix(&fs::canonicalize(&home).unwrap_or(home));
        let parent_canon = strip_verbatim_prefix(&fs::canonicalize(parent).unwrap_or_else(|_| parent.to_path_buf()));
        if parent_canon == home_canon {
            return Err("skill_dir cannot sit directly under user home directory".into());
        }
    }
    if !is_known_skill_parent(parent) && !dst.join("SKILL.md").is_file() {
        return Err("skill_dir is outside known agent skills locations".into());
    }
    if is_symlink_or_reparse(dst) && !is_link_to_dir(dst, hub) {
        return Err("Refusing symlink pointing outside Skill Hub".into());
    }
    if let (Ok(dc), Ok(hc)) = (fs::canonicalize(dst), fs::canonicalize(hub)) {
        if strip_verbatim_prefix(&dc) == strip_verbatim_prefix(&hc) && !is_link_to_dir(dst, hub) {
            return Err("skill_dir cannot alias Skill Hub itself".into());
        }
    }
    Ok(())
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> io::Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let sp = entry.path();
        let meta = fs::symlink_metadata(&sp)?;
        if meta.file_type().is_symlink() {
            continue;
        }
        let dp = dst.join(entry.file_name());
        if meta.is_dir() {
            copy_dir_recursive(&sp, &dp)?;
        } else if meta.is_file() {
            fs::copy(&sp, &dp)?;
        }
    }
    Ok(())
}

fn rename_dir_with_retry(src: &Path, dst: &Path) -> io::Result<()> {
    let mut last_err = None;
    for attempt in 0..4u32 {
        match fs::rename(src, dst) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last_err = Some(e);
                if attempt < 3 {
                    std::thread::sleep(Duration::from_millis(15u64 << attempt));
                }
            }
        }
    }
    Err(last_err.unwrap_or_else(|| io::Error::other("rename failed")))
}

fn atomic_replace_dir(src: &Path, dst: &Path) -> Result<(), String> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SKILL_REPLACE_NONCE: AtomicU64 = AtomicU64::new(0);

    let parent = dst
        .parent()
        .ok_or_else(|| "Target skill dir has no parent".to_string())?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let seq = SKILL_REPLACE_NONCE.fetch_add(1, Ordering::Relaxed);
    let nonce = format!("{}_{}_{}", std::process::id(), now_unix_secs().to_bits(), seq);
    let stage = parent.join(format!(".paperforge-skill-stage-{nonce}"));
    let backup = parent.join(format!(".paperforge-skill-bak-{nonce}"));

    if let Err(e) = copy_dir_recursive(src, &stage) {
        let _ = fs::remove_dir_all(&stage);
        return Err(e.to_string());
    }
    if skill_tree_digest(&stage) != skill_tree_digest(src) {
        let _ = fs::remove_dir_all(&stage);
        return Err("Staged skill digest mismatch".into());
    }
    if dst.exists() {
        rename_dir_with_retry(dst, &backup).map_err(|e| {
            let _ = fs::remove_dir_all(&stage);
            e.to_string()
        })?;
        if let Err(e) = rename_dir_with_retry(&stage, dst) {
            let _ = rename_dir_with_retry(&backup, dst);
            let _ = fs::remove_dir_all(&stage);
            return Err(e.to_string());
        }
        let _ = fs::remove_dir_all(&backup);
    } else {
        rename_dir_with_retry(&stage, dst).map_err(|e| {
            let _ = fs::remove_dir_all(&stage);
            e.to_string()
        })?;
    }
    Ok(())
}

fn read_agent_installs_file(reg_path: &Path) -> Result<Vec<Value>, String> {
    let raw = match fs::read_to_string(reg_path) {
        Ok(s) => s,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => {
            return Err(format!(
                "Failed to read agent-installs.json ({}): {e}",
                reg_path.display()
            ));
        }
    };
    let val: Value = serde_json::from_str(&raw).map_err(|e| {
        format!(
            "Corrupt agent-installs.json ({}): {e}",
            reg_path.display()
        )
    })?;
    match val.get("installs") {
        Some(Value::Array(arr)) => Ok(arr.clone()),
        Some(_) => Err(format!(
            "Corrupt agent-installs.json ({}): 'installs' is not an array",
            reg_path.display()
        )),
        None => Err(format!(
            "Corrupt agent-installs.json ({}): missing 'installs' field",
            reg_path.display()
        )),
    }
}

fn write_agent_installs_file(reg_path: &Path, installs: &[Value]) -> Result<(), String> {
    let doc = json!({ "schema_version": 1, "installs": installs });
    let mut bytes = serde_json::to_vec_pretty(&doc).map_err(|e| e.to_string())?;
    bytes.push(b'\n');
    atomic_write_bytes(reg_path, &bytes).map_err(|e| e.to_string())
}

pub fn sync_all_registered_installs_with_paths(hub: &Path, reg_path: &Path) -> Value {
    let Some(hub_digest) = skill_tree_digest(hub) else {
        return pf_ok(
            "skill-sync-all",
            json!({
                "hub_exists": false,
                "hub_digest": Value::Null,
                "updated": 0,
                "up_to_date": 0,
                "customized_preserved": 0,
                "pruned": 0,
            }),
        );
    };

    let installs = match read_agent_installs_file(reg_path) {
        Ok(v) => v,
        Err(e) => {
            return pf_err(
                "skill-sync-all",
                "CORRUPT_REGISTRY",
                &e,
                json!({ "registry_path": reg_path.to_string_lossy() }),
                &["Inspect or repair agent-installs.json before syncing."],
            );
        }
    };
    let mut next_installs: Vec<Value> = Vec::with_capacity(installs.len());
    let mut updated = 0usize;
    let mut up_to_date = 0usize;
    let mut customized_preserved = 0usize;
    let mut pruned = 0usize;
    let mut errors: Vec<String> = Vec::new();

    for entry in installs {
        let Some(mut obj) = entry.as_object().cloned() else {
            continue;
        };
        let raw_dir = obj
            .get("skill_dir")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if raw_dir.is_empty() {
            pruned += 1;
            continue;
        }
        let dst = PathBuf::from(&raw_dir);
        if !dst.exists() && fs::symlink_metadata(&dst).is_err() {
            pruned += 1;
            continue;
        }

        if let Err(reason) = is_safe_registered_skill_dir(&dst, hub) {
            errors.push(format!("{raw_dir}: {reason}"));
            next_installs.push(Value::Object(obj));
            continue;
        }

        let recorded = obj
            .get("last_synced_digest")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();

        if is_link_to_dir(&dst, hub) {
            obj.insert("link_mode".into(), json!("link"));
            obj.insert("last_synced_digest".into(), json!(hub_digest));
            up_to_date += 1;
            next_installs.push(Value::Object(obj));
            continue;
        }
        if is_symlink_or_reparse(&dst) {
            errors.push(format!("{raw_dir}: Refusing symlink pointing outside Skill Hub"));
            next_installs.push(Value::Object(obj));
            continue;
        }
        if obj.get("link_mode").and_then(|v| v.as_str()) == Some("link") {
            obj.insert("link_mode".into(), json!("copy"));
        }

        let cur_digest = skill_tree_digest(&dst).unwrap_or_default();
        if cur_digest == hub_digest {
            obj.insert("last_synced_digest".into(), json!(hub_digest));
            up_to_date += 1;
        } else if !recorded.is_empty() && cur_digest == recorded {
            match atomic_replace_dir(hub, &dst) {
                Ok(()) => {
                    obj.insert("last_synced_digest".into(), json!(hub_digest));
                    obj.insert("updated_at".into(), json!(now_unix_secs()));
                    updated += 1;
                }
                Err(e) => {
                    errors.push(format!("{raw_dir}: {e}"));
                }
            }
        } else {
            customized_preserved += 1;
        }
        next_installs.push(Value::Object(obj));
    }

    if let Err(e) = write_agent_installs_file(reg_path, &next_installs) {
        errors.push(e);
    }

    pf_ok(
        "skill-sync-all",
        json!({
            "hub_exists": true,
            "hub_dir": strip_verbatim_prefix(hub).to_string_lossy(),
            "hub_digest": hub_digest,
            "updated": updated,
            "up_to_date": up_to_date,
            "customized_preserved": customized_preserved,
            "pruned": pruned,
            "total_registered": next_installs.len(),
            "errors": errors,
        }),
    )
}

pub fn handle_skill_sync_all() -> Value {
    let Some(hub) = machine_skill_hub_dir() else {
        return pf_err(
            "skill-sync-all",
            "PATH_NOT_FOUND",
            "Cannot determine home directory for ~/.paperforge/skills",
            json!({}),
            &[],
        );
    };
    let Some(reg) = agent_installs_registry_path() else {
        return pf_err(
            "skill-sync-all",
            "PATH_NOT_FOUND",
            "Cannot determine home directory for ~/.paperforge/agent-installs.json",
            json!({}),
            &[],
        );
    };
    sync_all_registered_installs_with_paths(&hub, &reg)
}

/// Sync packaged PaperForge skill files into `~/.paperforge/skills/paperforge`,
/// update `.skill-meta.json`, and propagate updates to registered Agent installs.
pub fn sync_skill_hub_with_paths(
    src_dir: Option<&Path>,
    hub: &Path,
    meta_path: &Path,
    reg_path: &Path,
) -> (i32, Value) {
    let resolved_src = src_dir
        .map(PathBuf::from)
        .or_else(resolve_packaged_skill_source_dir);
    let Some(src) = resolved_src.filter(|p| p.join("SKILL.md").is_file()) else {
        return (
            1,
            json!({
                "ok": false,
                "hub_updated": false,
                "hub_dir": strip_verbatim_prefix(hub).to_string_lossy(),
                "error": "Skills source not found",
            }),
        );
    };
    let Some(src_digest) = skill_tree_digest(&src) else {
        return (
            1,
            json!({
                "ok": false,
                "hub_updated": false,
                "hub_dir": strip_verbatim_prefix(hub).to_string_lossy(),
                "error": "Failed to compute skill tree digest",
            }),
        );
    };

    let same_dir = match (fs::canonicalize(&src), fs::canonicalize(hub)) {
        (Ok(a), Ok(b)) => strip_verbatim_prefix(&a) == strip_verbatim_prefix(&b),
        _ => false,
    };
    let mut hub_updated = false;
    if !same_dir && (!hub.is_dir() || skill_tree_digest(hub).as_deref() != Some(src_digest.as_str()))
    {
        if let Err(e) = atomic_replace_dir(&src, hub) {
            return (
                1,
                json!({
                    "ok": false,
                    "hub_updated": false,
                    "hub_dir": strip_verbatim_prefix(hub).to_string_lossy(),
                    "error": format!("Failed to sync Skill Hub: {e}"),
                }),
            );
        }
        hub_updated = true;
    }

    let hub_clean = strip_verbatim_prefix(hub).to_string_lossy().into_owned();
    let meta_payload = json!({
        "schema_version": 1,
        "digest": src_digest,
        "paperforge_version": PF_VERSION,
        "source_dir": hub_clean,
        "updated_at": format_unix_iso_utc(now_unix_secs() as u64),
    });
    match serde_json::to_vec_pretty(&meta_payload) {
        Ok(mut bytes) => {
            bytes.push(b'\n');
            if let Err(e) = atomic_write_bytes(meta_path, &bytes) {
                return (
                    1,
                    pf_err(
                        "skill sync-hub",
                        "WRITE_FAILED",
                        &format!("Failed to write .skill-meta.json: {e}"),
                        json!({
                            "hub_dir": hub_clean,
                            "hub_updated": hub_updated,
                            "meta_path": strip_verbatim_prefix(meta_path).to_string_lossy(),
                        }),
                        &["Check filesystem permissions under ~/.paperforge/skills and retry."],
                    ),
                );
            }
        }
        Err(e) => {
            return (
                1,
                pf_err(
                    "skill sync-hub",
                    "SERIALIZE_ERROR",
                    &format!("Failed to serialize .skill-meta.json: {e}"),
                    json!({ "hub_dir": hub_clean }),
                    &[],
                ),
            );
        }
    }

    let sync_env = sync_all_registered_installs_with_paths(hub, reg_path);
    let sync_data = sync_env.get("data").cloned().unwrap_or_else(|| json!({}));
    let errors_arr = sync_data
        .get("errors")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let ok = errors_arr.is_empty();

    let mut data_obj = Map::new();
    data_obj.insert("hub_dir".into(), json!(hub_clean));
    data_obj.insert("hub_updated".into(), json!(hub_updated));
    data_obj.insert("hub_exists".into(), json!(true));
    data_obj.insert("hub_digest".into(), json!(src_digest));
    for k in [
        "updated",
        "up_to_date",
        "customized_preserved",
        "pruned",
        "total_registered",
        "errors",
    ] {
        if let Some(v) = sync_data.get(k) {
            data_obj.insert(k.into(), v.clone());
        }
    }
    let data_val = Value::Object(data_obj.clone());

    let mut out = if ok {
        match pf_ok("skill sync-hub", data_val) {
            Value::Object(m) => m,
            _ => Map::new(),
        }
    } else {
        match pf_err(
            "skill sync-hub",
            "SKILL_SYNC_PARTIAL_FAILURE",
            &format!("Skill hub synced, but {} registered copy sync(s) failed.", errors_arr.len()),
            data_val,
            &["Inspect `errors` and verify permissions on registered agent skill directories."],
        ) {
            Value::Object(m) => m,
            _ => Map::new(),
        }
    };
    // Preserve top-level flat fields for existing callers alongside PFResult `data`.
    for (k, v) in data_obj {
        out.entry(k).or_insert(v);
    }
    (if ok { 0 } else { 1 }, Value::Object(out))
}

pub fn handle_skill_sync_hub() -> (i32, Value) {
    let Some(pf_home) = paperforge_home_dir() else {
        return (
            1,
            json!({
                "ok": false,
                "hub_updated": false,
                "error": "Cannot determine home directory for ~/.paperforge/skills",
            }),
        );
    };
    let hub = pf_home.join("skills").join("paperforge");
    let meta_path = pf_home.join("skills").join(".skill-meta.json");
    let reg_path = pf_home.join("agent-installs.json");
    sync_skill_hub_with_paths(None, &hub, &meta_path, &reg_path)
}

pub fn handle_agent_onboarding(
    vault: &Path,
    lang: &str,
    binary_override: Option<&Path>,
) -> Value {
    let clean_vault = strip_verbatim_prefix(&fs::canonicalize(vault).unwrap_or_else(|_| vault.to_path_buf()));
    let bin = resolve_stable_binary_path(binary_override);
    let bin_str = bin.to_string_lossy().into_owned();
    let vault_str = clean_vault.to_string_lossy().into_owned();
    let skill_src_opt = resolve_skill_source_dir();
    let skill_src_str = skill_src_opt
        .as_ref()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| {
            machine_skill_hub_dir()
                .map(|p| strip_verbatim_prefix(&p).to_string_lossy().into_owned())
                .unwrap_or_else(|| "~/.paperforge/skills/paperforge".into())
        });
    let is_zh = lang.trim().to_ascii_lowercase().starts_with("zh");
    let mcp_args = json!(["--mcp", "--vault", vault_str]);
    let self_check_tpl = format!(
        "\"{bin_str}\" mcp-check --vault \"{vault_str}\" --mcp-config \"<MCP_CONFIG_PATH>\" --probe-mcp --json"
    );

    let tool_count = mcp_tools_list()
        .get("tools")
        .and_then(|v| v.as_array())
        .map(|a| a.len())
        .unwrap_or(16);
    let prompt = if is_zh {
        format!(
            "请为当前 Agent 环境接入 PaperForge 全局轻量 MCP 服务（**推荐写入你自身平台的全局 MCP 配置**以便在任意科研/实验代码项目中随时调用；连接后在无关编程/闲聊中保持完全静默，**不要往用户的 Obsidian Vault 根目录写入 `.agents/` 或 `.mcp.json` 等杂项文件**）：\n\n\
### 本机真实路径（禁止猜测）\n\
- Vault 路径：`{vault_str}`\n\
- MCP 可执行文件：`{bin_str}`\n\
- MCP 启动参数：`[\"--mcp\", \"--vault\", \"{vault_str}\"]`\n\n\
### 操作步骤\n\
1. **非破坏性合并注册 `paperforge` 全局 stdio MCP 服务**（如 Claude/Cursor/Antigravity 的 `mcpServers` JSON、OpenCode 的 `mcp` JSON、Codex 的 `[mcp_servers.paperforge]` TOML），保留用户已有其他服务。连接后服务端会在握手时自动注入全部操作规程、{tool_count} 个 MCP 工具与提示模板（无需额外安装本地 Skill）。\n\
2. **运行握手自检**：\n\
   ```bash\n\
   {self_check_tpl}\n\
   ```\n\
   确认 `data.mcp_handshake_ok == true`；如当前会话支持热加载，立即调用 `paperforge_brief` 完成实时握手验证（Obsidian 设置页将同步显示实时在线状态）。"
        )
    } else {
        format!(
            "Connect your Agent harness to the PaperForge MCP server (**recommended: register in your harness's global MCP config** so it is available across projects while staying silent on unrelated coding chats; **do NOT write `.agents/` or `.mcp.json` clutter into the user's Obsidian Vault root**):\n\n\
### Verified Local Paths\n\
- Vault path: `{vault_str}`\n\
- MCP binary: `{bin_str}`\n\
- MCP args: `[\"--mcp\", \"--vault\", \"{vault_str}\"]`\n\n\
### Steps\n\
1. **Register the `paperforge` stdio MCP server globally** and non-destructively in your native config (`mcpServers` JSON, OpenCode `mcp` JSON, or Codex `[mcp_servers.paperforge]` TOML). On handshake, PaperForge auto-injects concise instructions, resources, prompts, and all {tool_count} tools (local Skill install is optional).\n\
2. **Verify MCP handshake**:\n\
   ```bash\n\
   {self_check_tpl}\n\
   ```\n\
   Confirm `data.mcp_handshake_ok == true`, then call `paperforge_brief` if hot-reload is active (or reload your session so Obsidian shows live connected status)."
        )
    };

    pf_ok(
        "agent-onboarding",
        json!({
            "vault": vault_str,
            "binary_path": bin_str,
            "binary_exists": bin.is_file(),
            "mcp_args": mcp_args,
            "skill_source_dir": skill_src_str,
            "skill_source_exists": skill_src_opt.is_some(),
            "self_check_template": self_check_tpl,
            "prompt": prompt,
        }),
    )
}

#[derive(Default)]
struct McpCheckResult {
    configured: bool,
    binary_valid: bool,
    configured_cmd: String,
    args_ok: bool,
    format: &'static str,
}

fn strip_toml_comment_quote_aware(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut in_double = false;
    let mut in_single = false;
    let mut escaped = false;
    for ch in line.chars() {
        if in_double {
            out.push(ch);
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_double = false;
            }
        } else if in_single {
            out.push(ch);
            if ch == '\'' {
                in_single = false;
            }
        } else {
            match ch {
                '#' => break,
                '"' => {
                    in_double = true;
                    out.push(ch);
                }
                '\'' => {
                    in_single = true;
                    out.push(ch);
                }
                _ => out.push(ch),
            }
        }
    }
    out
}

fn unquote_toml_string(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.starts_with('"') && trimmed.ends_with('"') && trimmed.len() >= 2 {
        let inner = &trimmed[1..trimmed.len() - 1];
        let mut out = String::with_capacity(inner.len());
        let mut chars = inner.chars();
        while let Some(ch) = chars.next() {
            if ch == '\\' {
                match chars.next() {
                    Some('\\') => out.push('\\'),
                    Some('"') => out.push('"'),
                    Some('n') => out.push('\n'),
                    Some('t') => out.push('\t'),
                    Some('r') => out.push('\r'),
                    Some(other) => {
                        out.push('\\');
                        out.push(other);
                    }
                    None => out.push('\\'),
                }
            } else {
                out.push(ch);
            }
        }
        return out;
    }
    if trimmed.starts_with('\'') && trimmed.ends_with('\'') && trimmed.len() >= 2 {
        return trimmed[1..trimmed.len() - 1].to_string();
    }
    trimmed.to_string()
}

fn parse_toml_string_array(raw: &str) -> Vec<String> {
    let mut items = Vec::new();
    let trimmed = raw.trim();
    let Some(start) = trimmed.find('[') else {
        return items;
    };
    let Some(end) = trimmed.rfind(']') else {
        return items;
    };
    if end <= start {
        return items;
    }
    let body = &trimmed[start + 1..end];
    let mut chars = body.chars().peekable();
    while let Some(&ch) = chars.peek() {
        if ch == '"' {
            let mut raw_str = String::from("\"");
            chars.next();
            let mut escaped = false;
            for c in chars.by_ref() {
                raw_str.push(c);
                if escaped {
                    escaped = false;
                } else if c == '\\' {
                    escaped = true;
                } else if c == '"' {
                    break;
                }
            }
            items.push(unquote_toml_string(&raw_str));
        } else if ch == '\'' {
            let mut raw_str = String::from("'");
            chars.next();
            for c in chars.by_ref() {
                raw_str.push(c);
                if c == '\'' {
                    break;
                }
            }
            items.push(unquote_toml_string(&raw_str));
        } else {
            chars.next();
        }
    }
    items
}

fn bracket_delta_outside_quotes(s: &str) -> i32 {
    let mut delta = 0i32;
    let mut in_double = false;
    let mut in_single = false;
    let mut escaped = false;
    for ch in s.chars() {
        if in_double {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_double = false;
            }
        } else if in_single {
            if ch == '\'' {
                in_single = false;
            }
        } else {
            match ch {
                '"' => in_double = true,
                '\'' => in_single = true,
                '[' => delta += 1,
                ']' => delta -= 1,
                _ => {}
            }
        }
    }
    delta
}

fn is_toml_paperforge_section(header: &str) -> bool {
    let norm: String = header
        .split('.')
        .map(|seg| {
            let t = seg.trim();
            if (t.starts_with('"') && t.ends_with('"') && t.len() >= 2)
                || (t.starts_with('\'') && t.ends_with('\'') && t.len() >= 2)
            {
                &t[1..t.len() - 1]
            } else {
                t
            }
        })
        .collect::<Vec<_>>()
        .join(".");
    norm == "mcp_servers.paperforge"
}

fn parse_toml_paperforge_section(raw: &str) -> McpCheckResult {
    let mut in_section = false;
    let mut cmd = String::new();
    let mut args_raw = String::new();
    let mut pending_key: Option<String> = None;
    let mut pending_val = String::new();
    let mut bracket_depth: i32 = 0;

    for raw_line in raw.lines() {
        let clean = strip_toml_comment_quote_aware(raw_line);
        let line = clean.trim();
        if line.is_empty() {
            continue;
        }
        if let Some(ref pkey) = pending_key {
            pending_val.push(' ');
            pending_val.push_str(line);
            bracket_depth += bracket_delta_outside_quotes(line);
            if bracket_depth <= 0 {
                if pkey == "args" {
                    args_raw = std::mem::take(&mut pending_val);
                }
                pending_key = None;
                pending_val.clear();
                bracket_depth = 0;
            }
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            let sec = line[1..line.len() - 1].trim();
            in_section = is_toml_paperforge_section(sec);
            continue;
        }
        if !in_section {
            continue;
        }
        if let Some((k, v)) = line.split_once('=') {
            let key = k.trim();
            let val = v.trim();
            if key == "command" {
                cmd = unquote_toml_string(val);
            } else if key == "args" {
                let depth = bracket_delta_outside_quotes(val);
                if depth > 0 {
                    pending_key = Some("args".to_string());
                    pending_val = val.to_string();
                    bracket_depth = depth;
                } else {
                    args_raw = val.to_string();
                }
            }
        }
    }
    if cmd.is_empty() && args_raw.is_empty() {
        return McpCheckResult::default();
    }
    let parsed_args = parse_toml_string_array(&args_raw);
    McpCheckResult {
        configured: true,
        binary_valid: !cmd.is_empty() && Path::new(&cmd).is_file(),
        configured_cmd: cmd,
        args_ok: parsed_args.iter().any(|a| a == "--mcp"),
        format: "toml",
    }
}

fn inspect_mcp_config_file(path: &Path) -> McpCheckResult {
    let Ok(raw) = fs::read_to_string(path) else {
        return McpCheckResult::default();
    };
    if path.extension().and_then(|s| s.to_str()) == Some("toml") {
        return parse_toml_paperforge_section(&raw);
    }
    if let Ok(val) = serde_json::from_str::<Value>(&raw) {
        if let Some(entry) = val.get("mcp").and_then(|m| m.get("paperforge")) {
            let arr = entry
                .get("command")
                .and_then(|c| c.as_array())
                .cloned()
                .unwrap_or_default();
            let cmd0 = arr
                .first()
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let args_ok = arr.iter().any(|v| v.as_str() == Some("--mcp"));
            return McpCheckResult {
                configured: true,
                binary_valid: !cmd0.is_empty() && Path::new(&cmd0).is_file(),
                configured_cmd: cmd0,
                args_ok,
                format: "json_opencode",
            };
        }
        if let Some(entry) = val.get("mcpServers").and_then(|m| m.get("paperforge")) {
            let cmd0 = entry
                .get("command")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let args_ok = entry
                .get("args")
                .and_then(|a| a.as_array())
                .map(|arr| arr.iter().any(|v| v.as_str() == Some("--mcp")))
                .unwrap_or(false);
            return McpCheckResult {
                configured: true,
                binary_valid: !cmd0.is_empty() && Path::new(&cmd0).is_file(),
                configured_cmd: cmd0,
                args_ok,
                format: "json",
            };
        }
    }
    McpCheckResult::default()
}

fn normalize_installed_skill_dir(candidate: &Path) -> Option<PathBuf> {
    if candidate.join("SKILL.md").is_file() {
        return Some(strip_verbatim_prefix(candidate));
    }
    let nested = candidate.join("paperforge");
    if nested.join("SKILL.md").is_file() {
        return Some(strip_verbatim_prefix(&nested));
    }
    None
}

fn probe_configured_mcp_binary(cmd_path: &Path, vault: &Path) -> (bool, usize) {
    let mut cmd = Command::new(cmd_path);
    cmd.args(["--mcp", "--vault"])
        .arg(vault)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    crate::platform::configure_worker_command(&mut cmd);
    let Ok(mut child) = cmd.spawn() else {
        return (false, 0);
    };
    attach_child_to_job(&child);
    if let Some(mut sin) = child.stdin.take() {
        let init_line = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-03-26",
                "clientInfo": { "name": "paperforge-mcp-probe", "version": PF_VERSION }
            }
        })
        .to_string();
        let tools_line = json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/list"
        })
        .to_string();
        let _ = writeln!(sin, "{init_line}");
        let _ = writeln!(sin, "{tools_line}");
        let _ = sin.flush();
        drop(sin);
    }

    let stdout_pipe = child.stdout.take();
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut init_ok = false;
        let mut tool_len = 0usize;
        if let Some(pipe) = stdout_pipe {
            let mut reader = BufReader::new(pipe);
            for _ in 0..4 {
                match read_next_mcp_message(&mut reader) {
                    Ok(Some((msg, _))) => {
                        let id = msg.get("id").and_then(|v| v.as_i64());
                        if id == Some(1) && msg.get("result").is_some() {
                            init_ok = true;
                        } else if id == Some(2) {
                            tool_len = msg
                                .get("result")
                                .and_then(|r| r.get("tools"))
                                .and_then(|t| t.as_array())
                                .map(|a| a.len())
                                .unwrap_or(0);
                        }
                        if init_ok && tool_len > 0 {
                            break;
                        }
                    }
                    _ => break,
                }
            }
        }
        let _ = tx.send((init_ok, tool_len));
    });

    let expected_tools = mcp_tools_list()
        .get("tools")
        .and_then(|t| t.as_array())
        .map(|a| a.len())
        .unwrap_or(11);
    let wait_reap = |c: &mut std::process::Child| {
        let deadline = std::time::Instant::now() + Duration::from_secs(1);
        loop {
            match c.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) => {
                    if std::time::Instant::now() >= deadline {
                        kill_process_tree(c);
                        let _ = c.wait();
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(20));
                }
                Err(_) => {
                    kill_process_tree(c);
                    let _ = c.wait();
                    return;
                }
            }
        }
    };
    let res = match rx.recv_timeout(Duration::from_secs(5)) {
        Ok((init_ok, tool_len)) => {
            wait_reap(&mut child);
            (init_ok && tool_len >= expected_tools, tool_len)
        }
        Err(_) => {
            kill_process_tree(&mut child);
            wait_reap(&mut child);
            (false, 0)
        }
    };
    res
}

/// Resolve default `agent_platform` from the vault's `paperforge.json` when
/// `--platform` is not explicitly provided on CLI (`ON-10`). Falls back to `"claude"`.
pub fn resolve_default_agent_platform(vault: &Path) -> String {
    if let Ok(cfg) = load_canonical_config(vault) {
        if let Some(p) = cfg
            .doc
            .get("agent_platform")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return normalize_platform(p).to_string();
        }
    }
    "claude".to_string()
}

#[allow(clippy::too_many_arguments)]
/// Fast skill-drift check used by `VaultHealthEngine` (`FS-2026-008C`).
/// Computes only hub vs. installed skill directory digests without running
/// `build_agent_brief` or MCP config inspection (reduces check from ~2.2s to ~5ms).
pub fn check_skill_drift_fast(vault: &Path) -> Option<String> {
    let hub_opt = resolve_skill_source_dir()?;
    let hub_digest = skill_tree_digest(&hub_opt)?;
    let norm_plat = normalize_platform("opencode");
    let clean_vault = strip_verbatim_prefix(&fs::canonicalize(vault).unwrap_or_else(|_| vault.to_path_buf()));
    let clean_vault_str = clean_vault.to_string_lossy().into_owned();
    let existing_installs = agent_installs_registry_path()
        .and_then(|p| read_agent_installs_file(&p).ok())
        .unwrap_or_default();

    let mut resolved_skill_dir: Option<PathBuf> = None;
    for item in &existing_installs {
        let v_match = item
            .get("vault")
            .and_then(Value::as_str)
            .is_some_and(|v| vault_paths_equal(v, &clean_vault_str));
        let p_match = item
            .get("platform")
            .and_then(Value::as_str)
            .map(|p| normalize_platform(p) == norm_plat)
            .unwrap_or(true);
        if v_match && p_match {
            if let Some(sd) = item.get("skill_dir").and_then(|v| v.as_str()) {
                if let Some(norm) = normalize_installed_skill_dir(Path::new(sd)) {
                    resolved_skill_dir = Some(norm);
                    break;
                }
            }
        }
    }
    if resolved_skill_dir.is_none() {
        for item in &existing_installs {
            let v_match = item
                .get("vault")
                .and_then(Value::as_str)
                .is_some_and(|v| vault_paths_equal(v, &clean_vault_str));
            if v_match {
                if let Some(sd) = item.get("skill_dir").and_then(|v| v.as_str()) {
                    if let Some(norm) = normalize_installed_skill_dir(Path::new(sd)) {
                        resolved_skill_dir = Some(norm);
                        break;
                    }
                }
            }
        }
    }
    if resolved_skill_dir.is_none() {
        for cand in [
            clean_vault.join(platform_skill_relpath(&norm_plat)),
            clean_vault.join(".agents").join("skills"),
        ] {
            if let Some(norm) = normalize_installed_skill_dir(&cand) {
                resolved_skill_dir = Some(norm);
                break;
            }
        }
    }

    let sd = resolved_skill_dir?;
    if is_link_to_dir(&sd, &hub_opt) {
        return None;
    }
    let installed_digest = skill_tree_digest(&sd)?;
    if installed_digest == hub_digest {
        None
    } else {
        Some(installed_digest)
    }
}

pub fn handle_mcp_check_with_options(
    vault: &Path,
    platform: &str,
    skill_dir_override: Option<&Path>,
    mcp_config_override: Option<&Path>,
    probe_mcp: bool,
    register: bool,
    reg_path_override: Option<&Path>,
) -> Value {
    let norm_plat = normalize_platform(platform);
    let clean_vault = strip_verbatim_prefix(&fs::canonicalize(vault).unwrap_or_else(|_| vault.to_path_buf()));
    let bin = resolve_stable_binary_path(None);
    let binary_exists = bin.is_file();

    let cfg_ok = load_canonical_config(&clean_vault).is_ok();
    let engine_dir = resolve_engine_dir(&clean_vault);
    let db_exists = engine_dir.join("indexes").join("paperforge.db").is_file();

    let reg_path_opt = reg_path_override
        .map(PathBuf::from)
        .or_else(agent_installs_registry_path);
    let (existing_installs, registry_corrupt) = match reg_path_opt.as_ref() {
        Some(p) => match read_agent_installs_file(p) {
            Ok(v) => (v, false),
            Err(_) => (Vec::new(), true),
        },
        None => (Vec::new(), false),
    };

    let hub_opt = resolve_skill_source_dir();
    let hub_digest = hub_opt.as_ref().and_then(|h| skill_tree_digest(h));

    // Resolve installed skill directory: explicit -> vault/platform-matched registered -> vault-local fallback
    let clean_vault_str = clean_vault.to_string_lossy().into_owned();
    let mut resolved_skill_dir: Option<PathBuf> = skill_dir_override.and_then(normalize_installed_skill_dir);
    if resolved_skill_dir.is_none() {
        // First pass: exact vault + platform match (if platform field present)
        for item in &existing_installs {
            let v_match = item
                .get("vault")
                .and_then(Value::as_str)
                .is_some_and(|v| vault_paths_equal(v, &clean_vault_str));
            let p_match = item
                .get("platform")
                .and_then(Value::as_str)
                .map(|p| normalize_platform(p) == norm_plat)
                .unwrap_or(true);
            if v_match && p_match {
                if let Some(sd) = item.get("skill_dir").and_then(|v| v.as_str()) {
                    if let Some(norm) = normalize_installed_skill_dir(Path::new(sd)) {
                        resolved_skill_dir = Some(norm);
                        break;
                    }
                }
            }
        }
    }
    if resolved_skill_dir.is_none() {
        // Second pass: vault-only match
        for item in &existing_installs {
            let v_match = item
                .get("vault")
                .and_then(Value::as_str)
                .is_some_and(|v| vault_paths_equal(v, &clean_vault_str));
            if v_match {
                if let Some(sd) = item.get("skill_dir").and_then(|v| v.as_str()) {
                    if let Some(norm) = normalize_installed_skill_dir(Path::new(sd)) {
                        resolved_skill_dir = Some(norm);
                        break;
                    }
                }
            }
        }
    }
    if resolved_skill_dir.is_none() {
        for cand in [
            clean_vault.join(platform_skill_relpath(&norm_plat)),
            clean_vault.join(".agents").join("skills"),
        ] {
            if let Some(norm) = normalize_installed_skill_dir(&cand) {
                resolved_skill_dir = Some(norm);
                break;
            }
        }
    }

    let skill_deployed = resolved_skill_dir.is_some();
    let skill_link_mode = match (&resolved_skill_dir, &hub_opt) {
        (Some(sd), Some(hub)) if is_link_to_dir(sd, hub) => "link",
        (Some(_), _) => "copy",
        _ => "none",
    };
    let installed_skill_digest = resolved_skill_dir.as_ref().and_then(|sd| skill_tree_digest(sd));
    let skill_up_to_date = match (&installed_skill_digest, &hub_digest) {
        (Some(a), Some(b)) => a == b,
        (Some(_), None) => true,
        _ => false,
    };

    // Resolve MCP config file: explicit -> registered -> vault-local fallback
    let rel = mcp_target_relpath(&norm_plat);
    let mut config_file_used = mcp_config_override.map(PathBuf::from);
    if config_file_used.is_none() {
        for item in &existing_installs {
            let v_match = item
                .get("vault")
                .and_then(Value::as_str)
                .is_some_and(|v| vault_paths_equal(v, &clean_vault_str));
            let p_match = item
                .get("platform")
                .and_then(Value::as_str)
                .map(|p| normalize_platform(p) == norm_plat)
                .unwrap_or(true);
            if v_match && p_match {
                if let Some(mc) = item.get("mcp_config").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                    let p = PathBuf::from(mc);
                    if p.is_file() {
                        config_file_used = Some(p);
                        break;
                    }
                }
            }
        }
    }
    let target_file = config_file_used.unwrap_or_else(|| clean_vault.join(rel));
    let mcp_res = inspect_mcp_config_file(&target_file);

    let brief = build_agent_brief(&clean_vault, None);
    let brief_ok = brief.get("ok").and_then(|v| v.as_bool()) == Some(true)
        && brief
            .get("data")
            .and_then(|d| d.get("capabilities"))
            .and_then(|c| c.get("safe_read"))
            .and_then(|v| v.as_bool())
            == Some(true);

    // Optional live MCP JSON-RPC handshake probe (NEVER report fake-green when unconfigured)
    let mut mcp_handshake_ok: Option<bool> = None;
    let mut self_test_ok: Option<bool> = None;
    let mut mcp_tool_count: Option<usize> = None;
    if probe_mcp {
        if mcp_res.configured {
            if !mcp_res.binary_valid {
                mcp_handshake_ok = Some(false);
                mcp_tool_count = Some(0);
            } else {
                let (ok, cnt) = probe_configured_mcp_binary(
                    Path::new(&mcp_res.configured_cmd),
                    &clean_vault,
                );
                mcp_handshake_ok = Some(ok);
                mcp_tool_count = Some(cnt);
            }
        } else {
            // In-process self-test is strictly separated from external MCP handshake health.
            let daemon = NativeControlDaemon::new(None, None);
            let init_r = process_mcp_message(
                &daemon,
                Some(&clean_vault),
                &json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2025-03-26" } }),
            );
            let tools_r = process_mcp_message(
                &daemon,
                Some(&clean_vault),
                &json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }),
            );
            let tool_len = tools_r
                .as_ref()
                .and_then(|v| v.get("result"))
                .and_then(|r| r.get("tools"))
                .and_then(|t| t.as_array())
                .map(|a| a.len())
                .unwrap_or(0);
            let expected_tools = mcp_tools_list()
                .get("tools")
                .and_then(|t| t.as_array())
                .map(|a| a.len())
                .unwrap_or(11);
            mcp_tool_count = Some(tool_len);
            self_test_ok = Some(init_r.is_some() && tool_len >= expected_tools);
            mcp_handshake_ok = Some(false);
        }
    }

    // Optional registration in ~/.paperforge/agent-installs.json for zero-touch auto-updates
    let mut registered = false;
    if register && skill_deployed {
        if let (Some(reg_path), Some(sd)) = (reg_path_opt.as_ref(), resolved_skill_dir.as_ref()) {
            let sd_str = sd.to_string_lossy().into_owned();
            let mc_str = if target_file.is_file() {
                strip_verbatim_prefix(&target_file).to_string_lossy().into_owned()
            } else {
                String::new()
            };
            let prior_last_synced = existing_installs
                .iter()
                .find(|v| v.get("skill_dir").and_then(|s| s.as_str()) == Some(sd_str.as_str()))
                .and_then(|v| v.get("last_synced_digest"))
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .to_string();
            let reg_digest = if skill_link_mode == "link" {
                hub_digest.clone().unwrap_or_default()
            } else if let (Some(inst), Some(hub)) = (&installed_skill_digest, &hub_digest) {
                if inst == hub {
                    hub.clone()
                } else if !prior_last_synced.is_empty() && prior_last_synced != *inst {
                    prior_last_synced
                } else {
                    String::new()
                }
            } else {
                String::new()
            };
            let mut next: Vec<Value> = existing_installs
                .into_iter()
                .filter(|v| v.get("skill_dir").and_then(|s| s.as_str()) != Some(sd_str.as_str()))
                .collect();
            next.push(json!({
                "skill_dir": sd_str,
                "mcp_config": mc_str,
                "vault": clean_vault.to_string_lossy(),
                "platform": norm_plat,
                "link_mode": skill_link_mode,
                "last_synced_digest": reg_digest,
                "updated_at": now_unix_secs(),
            }));
            if !registry_corrupt && write_agent_installs_file(reg_path, &next).is_ok() {
                registered = true;
            }
        }
    }

    let skill_status = if !skill_deployed {
        "not_installed"
    } else if !skill_up_to_date {
        "outdated"
    } else {
        "installed"
    };

    let mut next_steps: Vec<String> = Vec::new();
    let status = if !mcp_res.configured || !mcp_res.args_ok {
        next_steps.push("Register the `paperforge` stdio MCP entry (`--mcp --vault <VAULT>`) in your Agent MCP config.".into());
        if !skill_deployed {
            next_steps.push("Optional: install PaperForge Skill into your Agent skills directory (see `agent-onboarding`).".into());
        }
        "needs_install"
    } else if !mcp_res.binary_valid {
        next_steps.push(format!(
            "Update `paperforge` MCP `command` to `{}`.",
            bin.display()
        ));
        "stale_binary"
    } else if skill_deployed && !skill_up_to_date {
        next_steps.push("Run `paperforge-daemon skill-sync-all --json` or re-link from Skill Hub.".into());
        "skill_outdated"
    } else if !cfg_ok || !db_exists || !brief_ok || mcp_handshake_ok == Some(false) {
        if !cfg_ok {
            next_steps.push("Run `paperforge config init` to initialize paperforge.json.".into());
        }
        if !db_exists {
            next_steps.push("Run `paperforge memory build` or Sync Library in Obsidian.".into());
        }
        "degraded"
    } else {
        "ready"
    };

    let mut data = json!({
        "status": status,
        "platform": norm_plat,
        "vault": clean_vault.to_string_lossy(),
        "binary_path": bin.to_string_lossy(),
        "binary_exists": binary_exists,
        "target_file": strip_verbatim_prefix(&target_file).to_string_lossy(),
        "config_format": mcp_res.format,
        "vault_config_ok": cfg_ok,
        "memory_db_exists": db_exists,
        "skill_deployed": skill_deployed,
        "skill_status": skill_status,
        "skill_dir": resolved_skill_dir.as_ref().map(|p| Value::String(p.to_string_lossy().into_owned())).unwrap_or(Value::Null),
        "skill_link_mode": skill_link_mode,
        "skill_up_to_date": skill_up_to_date,
        "skill_digest": installed_skill_digest,
        "mcp_configured": mcp_res.configured,
        "mcp_args_ok": mcp_res.args_ok,
        "mcp_binary_valid": mcp_res.binary_valid,
        "configured_command": mcp_res.configured_cmd,
        "brief_ok": brief_ok,
        "registered": registered,
        "next_steps": next_steps,
    });
    if let Some(ok) = mcp_handshake_ok {
        if let Some(obj) = data.as_object_mut() {
            obj.insert("mcp_handshake_ok".into(), json!(ok));
        }
    }
    if let Some(ok) = self_test_ok {
        if let Some(obj) = data.as_object_mut() {
            obj.insert("self_test_ok".into(), json!(ok));
        }
    }
    if let Some(cnt) = mcp_tool_count {
        if let Some(obj) = data.as_object_mut() {
            obj.insert("mcp_tool_count".into(), json!(cnt));
        }
    }
    pf_ok("mcp-check", data)
}

#[cfg(test)]
pub fn handle_mcp_check(vault: &Path, platform: &str) -> Value {
    handle_mcp_check_with_options(vault, platform, None, None, false, false, None)
}

pub fn mcp_tools_list() -> Value {
    let mut tools = vec![
            json!({
                "name": "paperforge_brief",
                "description": "Session preflight: vault paths, health, jobs, library stats, collections, capabilities, and optional paper snapshot. Auto-heals missing logs/index.",
                "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "vault": { "type": "string" },
                        "paper_key": { "type": "string", "description": "Zotero key, citation_key, or DOI." }
                    }
                }
            }),
            json!({
                "name": "paperforge_search",
                "description": "Metadata FTS5 search over title, abstract, authors, journal, domain, and collections.",
                "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
                "inputSchema": {
                    "type": "object",
                    "required": ["query"],
                    "properties": {
                        "query": { "type": "string" },
                        "vault": { "type": "string" },
                        "domain": { "type": "string" },
                        "org_folder": { "type": "string", "description": "Optional organizer folder ID, name, or hierarchical path prefix." },
                        "year_from": { "type": "integer" },
                        "year_to": { "type": "integer" },
                        "ocr": { "type": "string", "enum": ["done", "pending", "failed", "processing", "done_incomplete"] },
                        "deep": { "type": "string", "enum": ["done", "pending"] },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 100 },
                        "evidence": { "type": "boolean" }
                    }
                }
            }),
            json!({
                "name": "paperforge_library_query",
                "description": "Filtered, paginated SQLite library table snapshot.",
                "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "vault": { "type": "string" },
                        "domain": { "type": "string" },
                        "collection": { "type": "string", "description": "Collection path substring." },
                        "org_folder": { "type": "string", "description": "Optional organizer folder ID, name, or hierarchical path prefix." },
                        "ocr_status": { "type": "string" },
                        "deep_reading_status": { "type": "string" },
                        "needs_diagnostic": { "type": "boolean" },
                        "has_pdf": { "type": "boolean" },
                        "query": { "type": "string", "description": "Substring across key/title/author/journal." },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 100, "default": 30 },
                        "offset": { "type": "integer", "minimum": 0, "default": 0 }
                    }
                }
            }),
            json!({
                "name": "paperforge_paper_board",
                "description": "3-tier single-paper blackboard: Tier 1 primary inventory/structure/objects, Tier 2 user highlights/questions, Tier 3 folded AI artifact pointers (hydrate via paperforge_pull).",
                "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
                "inputSchema": {
                    "type": "object",
                    "required": ["paper_key"],
                    "properties": {
                        "paper_key": { "type": "string", "description": "Zotero key, citation_key, or DOI." },
                        "vault": { "type": "string" }
                    }
                }
            }),
            json!({
                "name": "paperforge_pull",
                "description": "Lazy-load folded Paper Board artifacts by ID (memory facets, annotations, reading_log, structure nodes, objects).",
                "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
                "inputSchema": {
                    "type": "object",
                    "required": ["paper_key", "kind"],
                    "properties": {
                        "paper_key": { "type": "string", "description": "Zotero key, citation_key, or DOI." },
                        "kind": { "type": "string", "enum": ["memory", "annotations", "reading_log", "structure", "objects"] },
                        "id": { "type": "string", "description": "Single item ID (facet slug, ann_id, log/node/object ID)." },
                        "ids": { "type": "array", "items": { "type": "string" }, "description": "List of item IDs to pull." },
                        "author": { "type": "string", "enum": ["user", "agent"] },
                        "lens": { "type": "string", "enum": ["skeleton", "methods", "critique", "custom"] },
                        "page": { "type": "integer", "minimum": 1 },
                        "vault": { "type": "string" }
                    }
                }
            }),
            json!({
                "name": "paperforge_paper_context",
                "description": "Load full single-paper context pack (structure, fulltext path, annotations, Living Memory Card).",
                "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
                "inputSchema": {
                    "type": "object",
                    "required": ["key"],
                    "properties": {
                        "key": { "type": "string", "description": "Zotero key, citation_key, or DOI." },
                        "vault": { "type": "string" },
                        "structure": { "type": "boolean", "default": true }
                    }
                }
            }),
            json!({
                "name": "paperforge_read_paper",
                "description": "Read paper text from OCR fulltext or native PDF with page/section filters, [p.N·anchor_id] tags, and object catalog.",
                "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
                "inputSchema": {
                    "type": "object",
                    "required": ["paper_key"],
                    "properties": {
                        "paper_key": { "type": "string", "description": "Zotero key, citation_key, or DOI." },
                        "pages": { "type": "string", "description": "1-based page or range, e.g. '1-3'." },
                        "section": { "type": "string", "description": "Section title substring." },
                        "max_chars": { "type": "integer", "minimum": 500, "maximum": 200000 },
                        "source": { "type": "string", "enum": ["auto", "fulltext", "pdf"], "default": "auto" },
                        "with_anchors": { "type": "boolean", "default": true },
                        "vault": { "type": "string" }
                    }
                }
            }),
            json!({
                "name": "paperforge_view_pdf",
                "description": "Visually inspect a figure, table, page bbox, or full PDF page as PNG.",
                "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
                "inputSchema": {
                    "type": "object",
                    "required": ["paper_key"],
                    "properties": {
                        "paper_key": { "type": "string", "description": "Zotero key, citation_key, or DOI." },
                        "object_id": { "type": "string", "description": "e.g. figure_001, table_001." },
                        "page": { "type": "integer", "minimum": 1 },
                        "bbox": {
                            "type": "array",
                            "minItems": 4,
                            "maxItems": 4,
                            "items": { "type": "number", "minimum": 0, "maximum": 1 },
                            "description": "Normalized [x0, y0, x1, y1]."
                        },
                        "dpi": { "type": "integer", "minimum": 72, "maximum": 300, "default": 150 },
                        "vault": { "type": "string" }
                    }
                }
            }),
            json!({
                "name": "paperforge_retrieve",
                "description": "Hybrid/BM25 fulltext retrieval across OCR body units and vectors (deep=true forces FTS5 BM25).",
                "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
                "inputSchema": {
                    "type": "object",
                    "required": ["query"],
                    "properties": {
                        "query": { "type": "string" },
                        "paper": { "type": "string", "description": "Optional single-paper scope (key/citation_key/DOI)." },
                        "vault": { "type": "string" },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 50 },
                        "offset": { "type": "integer", "minimum": 0 },
                        "deep": { "type": "boolean" },
                        "domain": { "type": "string" },
                        "org_folder": { "type": "string", "description": "Optional organizer folder ID, name, or hierarchical path prefix." }
                    }
                }
            }),
            json!({
                "name": "paperforge_related",
                "description": "Find related papers via centroid k-NN, citation mentions, and metadata affinity.",
                "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
                "inputSchema": {
                    "type": "object",
                    "required": ["paper"],
                    "properties": {
                        "paper": { "type": "string", "description": "Zotero key, citation_key, or DOI." },
                        "vault": { "type": "string" },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 30 },
                        "min_score": { "type": "number", "minimum": 0.0, "maximum": 1.0 },
                        "mode": { "type": "string", "enum": ["hybrid", "bm25"] },
                        "no_evidence": { "type": "boolean" }
                    }
                }
            }),
            json!({
                "name": "paperforge_annotate_batch",
                "description": "Ground and atomically save AI PDF sidecar annotations (supports dry_run, strict, linked_anchors, Mermaid/SVG visual cards).",
                "inputSchema": {
                    "type": "object",
                    "required": ["paper_key", "items"],
                    "properties": {
                        "paper_key": { "type": "string" },
                        "vault": { "type": "string" },
                        "lens": { "type": "string", "enum": ["skeleton", "methods", "critique", "custom"], "default": "skeleton" },
                        "replace_lens": { "type": "boolean", "default": false },
                        "dry_run": { "type": "boolean", "default": false },
                        "strict": { "type": "boolean", "default": false },
                        "max_items": { "type": "integer", "minimum": 1, "maximum": 25, "default": 15 },
                        "items": {
                            "type": "array",
                            "minItems": 1,
                            "maxItems": 25,
                            "items": {
                                "type": "object",
                                "required": ["comment"],
                                "properties": {
                                    "anchor_id": { "type": "string" },
                                    "quote": { "type": "string" },
                                    "figure_id": { "type": "string" },
                                    "kind": { "type": "string", "enum": ["highlight", "underline", "area", "margin", "visual"] },
                                    "visual_placement": { "type": "string", "enum": ["card", "inline"] },
                                    "visual_rect": { "type": "array", "minItems": 4, "maxItems": 4, "items": { "type": "number", "minimum": 0, "maximum": 1 } },
                                    "linked_anchors": {
                                        "type": "array",
                                        "items": {
                                            "type": "object",
                                            "properties": {
                                                "anchor_id": { "type": "string" },
                                                "quote": { "type": "string" },
                                                "figure_id": { "type": "string" },
                                                "page_hint": { "type": "integer", "minimum": 1 },
                                                "label": { "type": "string" }
                                            }
                                        }
                                    },
                                    "comment": { "type": "string" },
                                    "color": { "type": "string", "enum": ["yellow", "green", "blue", "red", "purple"] },
                                    "lens": { "type": "string", "enum": ["skeleton", "methods", "critique", "custom"] },
                                    "page_hint": { "type": "integer", "minimum": 1 },
                                    "section_hint": { "type": "string" },
                                    "tags": { "type": "array", "items": { "type": "string" } }
                                }
                            }
                        }
                    }
                }
            }),
            json!({
                "name": "paperforge_annotations",
                "description": "Manage PDF sidecar annotations: list, adopt AI mark, clear_agent by lens, or delete.",
                "annotations": { "readOnlyHint": false, "destructiveHint": true, "openWorldHint": false },
                "inputSchema": {
                    "type": "object",
                    "required": ["paper_key", "action"],
                    "properties": {
                        "paper_key": { "type": "string" },
                        "action": { "type": "string", "enum": ["list", "adopt", "clear_agent", "delete"] },
                        "ann_id": { "type": "string" },
                        "lens": { "type": "string", "enum": ["skeleton", "methods", "critique", "custom"] },
                        "vault": { "type": "string" }
                    }
                }
            }),
            json!({
                "name": "paperforge_memory_refine",
                "description": "Update one or multiple Living Paper Memory Card facets (6 canonical or custom ^[a-z0-9_]{2,32}$).",
                "annotations": { "readOnlyHint": false, "destructiveHint": false, "openWorldHint": false },
                "inputSchema": {
                    "type": "object",
                    "required": ["paper_key"],
                    "properties": {
                        "paper_key": { "type": "string" },
                        "facet": { "type": "string", "pattern": "^[a-zA-Z0-9_-]{2,32}$", "description": "Canonical (overview|idea_logic|methods_params|research_craft|critique_limits|my_connection) or custom slug." },
                        "content": { "type": "string" },
                        "facets": {
                            "type": "array",
                            "minItems": 1,
                            "maxItems": 20,
                            "items": {
                                "type": "object",
                                "required": ["facet", "content"],
                                "properties": {
                                    "facet": { "type": "string", "pattern": "^[a-zA-Z0-9_-]{2,32}$" },
                                    "content": { "type": "string" }
                                }
                            }
                        },
                        "vault": { "type": "string" }
                    }
                }
            }),
            json!({
                "name": "paperforge_log_write",
                "description": "Append reading_log (with optional PDF physical-page provenance), project_log, or methodology card.",
                "annotations": { "readOnlyHint": false, "destructiveHint": false, "openWorldHint": false },
                "inputSchema": {
                    "type": "object",
                    "required": ["kind"],
                    "properties": {
                        "kind": { "type": "string", "enum": ["reading_log", "project_log", "methodology"] },
                        "paper_key": { "type": "string" },
                        "section": { "type": "string" },
                        "excerpt": { "type": "string" },
                        "context": { "type": "string" },
                        "note": { "type": "string" },
                        "usage": { "type": "string" },
                        "page": { "type": "integer", "minimum": 1, "description": "1-based PDF physical page (alias for physical_page)." },
                        "physical_page": { "type": "integer", "minimum": 1 },
                        "printed_page": { "type": "string" },
                        "source_path": { "type": "string", "description": "Vault-relative or storage: PDF locator." },
                        "basis": { "type": "string", "enum": ["recorded", "user_confirmed", "exact_text"] },
                        "anchor": { "type": "string" },
                        "source": {
                            "type": "object",
                            "properties": {
                                "path": { "type": "string" },
                                "physical_page": { "type": "integer", "minimum": 1 },
                                "page": { "type": "integer", "minimum": 1 },
                                "printed_page": { "type": "string" },
                                "basis": { "type": "string", "enum": ["recorded", "user_confirmed", "exact_text"] },
                                "anchor": { "type": "string" }
                            }
                        },
                        "project": { "type": "string" },
                        "title": { "type": "string" },
                        "content": { "type": "string" },
                        "tags": { "type": "array", "items": { "type": "string" } },
                        "vault": { "type": "string" }
                    }
                }
            }),
            json!({
                "name": "paperforge_deep_read",
                "description": "Run 3-pass formal-note deep-reading steps without shell access: prepare scaffold/figure-map, validate note, or finalize status.",
                "annotations": { "readOnlyHint": false, "destructiveHint": false, "openWorldHint": false },
                "inputSchema": {
                    "type": "object",
                    "required": ["action", "key"],
                    "properties": {
                        "action": { "type": "string", "enum": ["prepare", "validate", "finalize"] },
                        "key": { "type": "string", "description": "Paper Zotero key." },
                        "force": { "type": "boolean", "default": false },
                        "figures": { "type": "string", "description": "Comma-separated figure numbers (validate)." },
                        "tables": { "type": "string", "description": "Comma-separated table numbers (validate)." },
                        "vault": { "type": "string" }
                    }
                }
            }),
            json!({
                "name": "paperforge_job",
                "description": "Inspect or control native Rust pipeline jobs: status, ocr (OCR->Memory->Auto-Embed), embed, sync, reconcile, or cancel.",
                "annotations": { "readOnlyHint": false, "destructiveHint": false, "openWorldHint": true },
                "inputSchema": {
                    "type": "object",
                    "required": ["action"],
                    "properties": {
                        "action": { "type": "string", "enum": ["status", "ocr", "embed", "sync", "reconcile", "cancel"] },
                        "paper_keys": { "type": "array", "items": { "type": "string" } },
                        "collection": { "type": "string" },
                        "domain": { "type": "string" },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 500 },
                        "force": { "type": "boolean" },
                        "embed_mode": { "type": "string", "enum": ["incremental", "rebuild"], "default": "incremental" },
                        "job_id": { "type": "string" },
                        "dry_run": { "type": "boolean" },
                        "vault": { "type": "string" }
                    }
                }
            }),
    ];
    for tool in &mut tools {
        if let Some(obj) = tool.as_object_mut() {
            let name = obj.get("name").and_then(|v| v.as_str()).unwrap_or("");
            if !obj.contains_key("annotations") && name == "paperforge_annotate_batch" {
                obj.insert(
                    "annotations".to_string(),
                    json!({ "readOnlyHint": false, "destructiveHint": false, "openWorldHint": false }),
                );
            }
        }
    }
    json!({ "tools": tools })
}

fn parse_iso_utc_unix(raw: &str) -> Option<f64> {
    let s = raw.trim();
    if s.len() < 19 {
        return None;
    }
    let bytes = s.as_bytes();
    if bytes[4] != b'-'
        || bytes[7] != b'-'
        || (bytes[10] != b'T' && bytes[10] != b' ')
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return None;
    }
    let yr: i64 = s[0..4].parse().ok()?;
    let mo: i64 = s[5..7].parse().ok()?;
    let dy: i64 = s[8..10].parse().ok()?;
    let hh: i64 = s[11..13].parse().ok()?;
    let mm: i64 = s[14..16].parse().ok()?;
    let ss: i64 = s[17..19].parse().ok()?;
    if !(1..=12).contains(&mo) || !(1..=31).contains(&dy) {
        return None;
    }
    let y = yr - if mo <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let doy = (153 * (mo + if mo > 2 { -3 } else { 9 }) + 2) / 5 + dy - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some((days * 86_400 + hh * 3600 + mm * 60 + ss) as f64)
}

const SESSION_STALE_SECS: f64 = 300.0;

fn vault_paths_equal(a: &str, b: &str) -> bool {
    let ta = a.trim();
    let tb = b.trim();
    if ta.is_empty() || tb.is_empty() {
        return false;
    }
    let ca = strip_verbatim_prefix(&fs::canonicalize(ta).unwrap_or_else(|_| PathBuf::from(ta)))
        .to_string_lossy()
        .into_owned();
    let cb = strip_verbatim_prefix(&fs::canonicalize(tb).unwrap_or_else(|_| PathBuf::from(tb)))
        .to_string_lossy()
        .into_owned();
    if cfg!(windows) {
        ca.eq_ignore_ascii_case(&cb)
    } else {
        ca == cb
    }
}

fn check_vault_reconciled(vault: &Path) -> bool {
    if load_canonical_config(vault).is_err() {
        return false;
    }
    let engine = resolve_engine_dir(vault);
    engine.join("indexes").join("paperforge.db").is_file() && engine.join("logs").is_dir()
}

fn check_skill_ready(vault: Option<&Path>) -> bool {
    if let Some(hub) = machine_skill_hub_dir() {
        if hub.join("SKILL.md").is_file() {
            return true;
        }
    }
    if let Some(reg_path) = agent_installs_registry_path() {
        for entry in read_agent_installs_file(&reg_path).unwrap_or_default() {
            if let Some(sd) = entry.get("skill_dir").and_then(|v| v.as_str()) {
                if normalize_installed_skill_dir(Path::new(sd)).is_some() {
                    return true;
                }
            }
        }
    }
    if let Some(vp) = vault {
        for cand in [
            vp.join(".agents").join("skills"),
            vp.join(".claude").join("skills"),
            vp.join(".cursor").join("skills"),
            vp.join(".opencode").join("skills"),
        ] {
            if normalize_installed_skill_dir(&cand).is_some() {
                return true;
            }
        }
    }
    false
}

fn is_session_entry_alive(entry: &Value, now_unix: f64) -> bool {
    let pid = entry.get("pid").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
    if pid == 0 || !is_pid_alive(pid, None) {
        return false;
    }
    if let Some(ts) = entry.get("last_seen_unix").and_then(|v| v.as_f64()) {
        return (now_unix - ts) <= SESSION_STALE_SECS;
    }
    if let Some(iso) = entry.get("last_seen_at").and_then(|v| v.as_str()) {
        if let Some(ts) = parse_iso_utc_unix(iso) {
            return (now_unix - ts) <= SESSION_STALE_SECS;
        }
    }
    false
}

fn load_sessions_doc(path: &Path) -> (Vec<Value>, Vec<Value>) {
    let Ok(raw) = fs::read_to_string(path) else {
        return (Vec::new(), Vec::new());
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return (Vec::new(), Vec::new());
    };
    let active = val
        .get("active_sessions")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let hist = val
        .get("historical_clients")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    (active, hist)
}

fn save_sessions_doc(path: &Path, active: &[Value], hist: &[Value]) {
    let doc = json!({
        "schema_version": 1,
        "active_sessions": active,
        "historical_clients": hist,
        "updated_at": utc_iso8601_now(),
    });
    if let Ok(mut bytes) = serde_json::to_vec_pretty(&doc) {
        bytes.push(b'\n');
        let _ = atomic_write_bytes(path, &bytes);
    }
}

fn upsert_historical_client(
    hist: &mut Vec<Value>,
    client_name: &str,
    client_version: &str,
    vault_str: &str,
    last_seen_at: &str,
) {
    hist.retain(|h| h.get("client_name").and_then(|v| v.as_str()) != Some(client_name));
    hist.insert(
        0,
        json!({
            "client_name": client_name,
            "client_version": client_version,
            "vault": vault_str,
            "last_seen_at": last_seen_at,
        }),
    );
    hist.truncate(20);
}

#[derive(Clone, Debug)]
pub struct McpSessionTracker {
    pub session_id: String,
    pub client_name: String,
    pub client_version: String,
    pub vault: Option<PathBuf>,
    pub connected_at: String,
    pub vault_reconciled: bool,
    pub skill_ready: bool,
    pub is_probe: bool,
    closed: bool,
}

impl McpSessionTracker {
    pub fn start(default_vault: Option<&Path>, params: &Value) -> Self {
        let client_info = params.get("clientInfo");
        let client_name = client_info
            .and_then(|c| c.get("name"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("mcp-client")
            .to_string();
        let client_version = client_info
            .and_then(|c| c.get("version"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        let is_probe = client_name == "paperforge-mcp-probe";

        let vault = default_vault
            .map(|p| strip_verbatim_prefix(&fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf())))
            .or_else(|| discover_vault_from_cwd(None));

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let session_id = format!("mcp_{}_{}", std::process::id(), nanos);
        let connected_at = utc_iso8601_now();
        let vault_reconciled = vault.as_deref().is_some_and(check_vault_reconciled);
        let skill_ready = check_skill_ready(vault.as_deref());

        let tracker = Self {
            session_id,
            client_name,
            client_version,
            vault,
            connected_at,
            vault_reconciled,
            skill_ready,
            is_probe,
            closed: false,
        };
        if !tracker.is_probe {
            tracker.persist_upsert(None);
            if let Some(ref vp) = tracker.vault {
                bump_vault_state_seq(vp, "agent.connected", &[]);
            }
        }
        tracker
    }

    fn build_entry(&self, current_tool: Option<&str>) -> Value {
        let now_unix = now_unix_secs();
        let now_iso = utc_iso8601_now();
        let vault_str = self
            .vault
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default();
        let status = if self.vault_reconciled {
            "ready"
        } else {
            "connected"
        };
        json!({
            "session_id": self.session_id,
            "client_name": self.client_name,
            "client_version": self.client_version,
            "vault": vault_str,
            "pid": std::process::id(),
            "connected_at": self.connected_at,
            "last_seen_at": now_iso,
            "last_seen_unix": now_unix,
            "current_tool": current_tool.map(Value::from).unwrap_or(Value::Null),
            "setup_steps": {
                "connected": true,
                "instructions_injected": true,
                "vault_reconciled": self.vault_reconciled,
                "skill_ready": self.skill_ready,
            },
            "status": status,
        })
    }

    fn persist_upsert(&self, current_tool: Option<&str>) {
        if self.is_probe || self.closed {
            return;
        }
        let Some(sess_path) = agent_sessions_path() else {
            return;
        };
        let lock_path = sess_path.with_file_name("agent-sessions.json.lock");
        let _guard = acquire_advisory_lock(&lock_path, 3000).ok();
        let now_unix = now_unix_secs();
        let (mut active, mut hist) = load_sessions_doc(&sess_path);
        active.retain(|e| {
            e.get("session_id").and_then(|v| v.as_str()) != Some(self.session_id.as_str())
                && is_session_entry_alive(e, now_unix)
        });
        let entry = self.build_entry(current_tool);
        let vault_str = entry
            .get("vault")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let last_seen = entry
            .get("last_seen_at")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        active.push(entry);
        upsert_historical_client(
            &mut hist,
            &self.client_name,
            &self.client_version,
            &vault_str,
            &last_seen,
        );
        save_sessions_doc(&sess_path, &active, &hist);
    }

    pub fn update_activity(
        &mut self,
        current_tool: Option<&str>,
        resolved_vault: Option<&Path>,
        reconciled_now: Option<bool>,
    ) {
        let mut newly_bound_vault: Option<PathBuf> = None;
        if self.vault.is_none() {
            if let Some(vp) = resolved_vault {
                let clean =
                    strip_verbatim_prefix(&fs::canonicalize(vp).unwrap_or_else(|_| vp.to_path_buf()));
                self.vault_reconciled = check_vault_reconciled(&clean);
                self.skill_ready = check_skill_ready(Some(&clean));
                self.vault = Some(clean.clone());
                newly_bound_vault = Some(clean);
            }
        }
        if let Some(true) = reconciled_now {
            self.vault_reconciled = true;
        } else if !self.vault_reconciled {
            if let Some(ref vp) = self.vault {
                if check_vault_reconciled(vp) {
                    self.vault_reconciled = true;
                }
            }
        }
        if !self.is_probe {
            self.persist_upsert(current_tool);
            if let Some(ref vp) = newly_bound_vault {
                bump_vault_state_seq(vp, "agent.connected", &[]);
            }
        }
    }

    pub fn close(&mut self) {
        if self.closed {
            return;
        }
        self.closed = true;
        if self.is_probe {
            return;
        }
        if let Some(sess_path) = agent_sessions_path() {
            let lock_path = sess_path.with_file_name("agent-sessions.json.lock");
            let _guard = acquire_advisory_lock(&lock_path, 3000).ok();
            let now_unix = now_unix_secs();
            let (mut active, mut hist) = load_sessions_doc(&sess_path);
            active.retain(|e| {
                e.get("session_id").and_then(|v| v.as_str()) != Some(self.session_id.as_str())
                    && is_session_entry_alive(e, now_unix)
            });
            let vault_str = self
                .vault
                .as_ref()
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_default();
            upsert_historical_client(
                &mut hist,
                &self.client_name,
                &self.client_version,
                &vault_str,
                &utc_iso8601_now(),
            );
            save_sessions_doc(&sess_path, &active, &hist);
        }
        if let Some(ref vp) = self.vault {
            bump_vault_state_seq(vp, "agent.disconnected", &[]);
        }
    }
}

impl Drop for McpSessionTracker {
    fn drop(&mut self) {
        self.close();
    }
}

fn detect_configured_platforms(vault: Option<&Path>) -> Vec<String> {
    let mut plats: Vec<String> = Vec::new();
    if let Some(vp) = vault {
        for (plat, rel) in [
            ("claude", ".mcp.json"),
            ("cursor", ".cursor/mcp.json"),
            ("opencode", "opencode.json"),
        ] {
            let check = inspect_mcp_config_file(&vp.join(rel));
            if check.configured {
                plats.push(plat.to_string());
            }
        }
    }
    if let Some(reg_path) = agent_installs_registry_path() {
        for item in read_agent_installs_file(&reg_path).unwrap_or_default() {
            let iv = item.get("vault").and_then(|v| v.as_str()).unwrap_or("");
            let matches_vault = match vault {
                Some(vp) => iv.is_empty() || vault_paths_equal(iv, &vp.to_string_lossy()),
                None => true,
            };
            if matches_vault {
                if let Some(mc) = item.get("mcp_config").and_then(|v| v.as_str()) {
                    let p = Path::new(mc);
                    if p.is_file() && inspect_mcp_config_file(p).configured {
                        let lower = mc.to_ascii_lowercase();
                        let label = if lower.contains("cursor") {
                            "cursor"
                        } else if lower.contains("opencode") {
                            "opencode"
                        } else if lower.contains("codex") {
                            "codex"
                        } else {
                            "claude"
                        };
                        if !plats.iter().any(|x| x == label) {
                            plats.push(label.to_string());
                        }
                    }
                }
            }
        }
    }
    plats
}

/// Fast `<2ms` Poki-style live Agent session status for CLI (`agent-sessions`) & daemon RPC (`agent.sessions`).
pub fn handle_agent_sessions(vault: Option<&Path>) -> Value {
    let clean_vault = vault.map(|vp| {
        strip_verbatim_prefix(&fs::canonicalize(vp).unwrap_or_else(|_| vp.to_path_buf()))
    });
    let vault_str = clean_vault
        .as_ref()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();

    let (active_all, hist) = if let Some(sess_path) = agent_sessions_path() {
        if sess_path.is_file() {
            let lock_path = sess_path.with_file_name("agent-sessions.json.lock");
            let _guard = acquire_advisory_lock(&lock_path, 3000).ok();
            let now_unix = now_unix_secs();
            let (raw_active, hist) = load_sessions_doc(&sess_path);
            let before_len = raw_active.len();
            let pruned: Vec<Value> = raw_active
                .into_iter()
                .filter(|e| is_session_entry_alive(e, now_unix))
                .collect();
            if pruned.len() != before_len {
                save_sessions_doc(&sess_path, &pruned, &hist);
            }
            (pruned, hist)
        } else {
            (Vec::new(), Vec::new())
        }
    } else {
        (Vec::new(), Vec::new())
    };

    let active_sessions: Vec<Value> = active_all
        .into_iter()
        .filter(|entry| {
            if vault_str.is_empty() {
                return true;
            }
            let ev = entry.get("vault").and_then(|v| v.as_str()).unwrap_or("");
            ev.is_empty() || vault_paths_equal(ev, &vault_str)
        })
        .collect();

    let matching_history: Vec<Value> = hist
        .into_iter()
        .filter(|entry| {
            if vault_str.is_empty() {
                return true;
            }
            let ev = entry.get("vault").and_then(|v| v.as_str()).unwrap_or("");
            ev.is_empty() || vault_paths_equal(ev, &vault_str)
        })
        .collect();

    let configured_platforms = detect_configured_platforms(clean_vault.as_deref());
    let total_active = active_sessions.len();

    let any_ready = active_sessions.iter().any(|s| {
        s.get("status").and_then(|v| v.as_str()) == Some("ready")
            || (s.pointer("/setup_steps/connected").and_then(|v| v.as_bool()) == Some(true)
                && s.pointer("/setup_steps/instructions_injected")
                    .and_then(|v| v.as_bool())
                    == Some(true)
                && s.pointer("/setup_steps/vault_reconciled")
                    .and_then(|v| v.as_bool())
                    == Some(true))
    });

    let state = if total_active > 0 {
        if any_ready {
            "ready"
        } else {
            "connected"
        }
    } else if !configured_platforms.is_empty() || !matching_history.is_empty() {
        "configured_idle"
    } else {
        "unconnected"
    };

    let connected = total_active > 0;
    let instructions_injected = active_sessions.iter().any(|s| {
        s.pointer("/setup_steps/instructions_injected")
            .and_then(|v| v.as_bool())
            == Some(true)
    });
    let vault_reconciled = active_sessions.iter().any(|s| {
        s.pointer("/setup_steps/vault_reconciled")
            .and_then(|v| v.as_bool())
            == Some(true)
    }) || clean_vault.as_deref().is_some_and(check_vault_reconciled);
    let tools_ready = connected;

    let has_connected_before = !matching_history.is_empty();
    let last_client_name = matching_history
        .iter()
        .max_by_key(|e| {
            e.get("last_seen_at")
                .and_then(|v| v.as_str())
                .unwrap_or("")
        })
        .and_then(|e| e.get("client_name").and_then(|v| v.as_str()))
        .unwrap_or("")
        .to_string();

    pf_ok(
        "agent-sessions",
        json!({
            "state": state,
            "active_sessions": active_sessions,
            "total_active": total_active,
            "historical_clients": matching_history,
            "has_connected_before": has_connected_before,
            "last_client_name": last_client_name,
            "configured_platforms": configured_platforms,
            "setup_checklist": {
                "connected": connected,
                "instructions_injected": instructions_injected,
                "vault_reconciled": vault_reconciled,
                "tools_ready": tools_ready,
            },
        }),
    )
}

/// Transparently heal missing `logs/` directory and unbuilt `paperforge.db` (when
/// `formal-library.json` already contains items) in-place without destroying data.
fn self_heal_vault_in_place(daemon: &NativeControlDaemon, vault: &Path) -> bool {
    if load_canonical_config(vault).is_err() {
        return false;
    }
    let manifest_exists = vault
        .join(".paperforge")
        .join("vault-manifest.json")
        .is_file();
    if !manifest_exists
        && (vault.join("System").join("PaperForge").is_dir()
            || vault.join("99_System").join("PaperForge").is_dir())
    {
        return false;
    }
    let engine = resolve_engine_dir(vault);
    let logs_dir = engine.join("logs");
    if !logs_dir.is_dir() && (engine.is_dir() || vault.is_dir()) {
        let _ = fs::create_dir_all(&logs_dir);
    }

    let idx_dir = engine.join("indexes");
    let db_path = idx_dir.join("paperforge.db");
    let formal_path = idx_dir.join("formal-library.json");
    if !db_path.is_file() && formal_path.is_file() {
        let has_items = fs::read_to_string(&formal_path)
            .ok()
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
            .map(|val| {
                if let Some(arr) = val.as_array() {
                    !arr.is_empty()
                } else {
                    val.get("items")
                        .and_then(|v| v.as_array())
                        .is_some_and(|arr| !arr.is_empty())
                }
            })
            .unwrap_or(false);
        if has_items && active_exclusive_barrier(daemon, vault).is_none() {
            let _ = crate::index_ops::build_memory_db(vault, None);
            daemon.invalidate_vault(Some(vault));
        }
    }

    db_path.is_file() && logs_dir.is_dir()
}

fn call_native_cli_json_value(daemon: &NativeControlDaemon, vault: &Path, argv: &[String]) -> Value {
    let Some((rc, out, err)) =
        crate::kernel_router::try_dispatch_native_cli(daemon, vault, argv, None, false)
    else {
        let cmd = argv.first().map(String::as_str).unwrap_or("cli");
        return pf_err(
            cmd,
            "UNSUPPORTED_COMMAND",
            &format!("Unsupported native command: {cmd}"),
            json!({ "argv": argv }),
            &[],
        );
    };
    let trimmed = out.trim();
    if let Ok(parsed) = serde_json::from_str::<Value>(trimmed) {
        return parsed;
    }
    json!({
        "ok": rc == 0,
        "exit_code": rc,
        "stdout": trimmed,
        "stderr": err.trim(),
    })
}

fn resolve_tool_vault(args: &Value, default_vault: Option<&Path>) -> Result<PathBuf, String> {
    let arg_vault = args
        .get("vault")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    if let Some(def_vp) = default_vault {
        let def_canon = strip_verbatim_prefix(
            &fs::canonicalize(def_vp).unwrap_or_else(|_| def_vp.to_path_buf()),
        );
        if let Some(ref av) = arg_vault {
            let av_canon = strip_verbatim_prefix(
                &fs::canonicalize(av).unwrap_or_else(|_| av.to_path_buf()),
            );
            let same = if cfg!(windows) {
                av_canon
                    .to_string_lossy()
                    .eq_ignore_ascii_case(&def_canon.to_string_lossy())
            } else {
                av_canon == def_canon
            };
            if !same {
                return Err(format!(
                    "Access denied: tool `vault` argument ({}) must match pinned MCP `--vault` ({}).",
                    av_canon.display(),
                    def_canon.display()
                ));
            }
        }
        return Ok(def_canon);
    }
    if let Some(ref vp) = arg_vault {
        return Ok(strip_verbatim_prefix(
            &fs::canonicalize(vp).unwrap_or_else(|_| vp.to_path_buf()),
        ));
    }
    discover_vault_from_cwd(None)
        .ok_or_else(|| "Vault path not resolved. Pass `vault` or start `--mcp --vault <path>`.".to_string())
}

fn active_exclusive_barrier(daemon: &NativeControlDaemon, vault: &Path) -> Option<String> {
    if let Some(b) = daemon.has_exclusive_barrier(vault) {
        return Some(b);
    }
    let eng = resolve_engine_dir(vault);
    let hb_path = eng.join("indexes").join(".daemon-state.json");
    let raw = fs::read_to_string(hb_path).ok()?;
    let val: Value = serde_json::from_str(&raw).ok()?;
    let pid = val.get("pid").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
    if pid == 0 || !is_pid_alive(pid, None) {
        return None;
    }
    val.get("exclusive_barrier")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(String::from)
}

fn validate_enum(val: &str, allowed: &[&str], field: &str) -> Result<(), String> {
    if allowed.contains(&val) {
        Ok(())
    } else {
        Err(format!(
            "Invalid `{field}` value '{val}': expected one of {}",
            allowed.join(", ")
        ))
    }
}

fn validate_no_nul(val: &str, field: &str) -> Result<(), String> {
    if val.contains('\0') {
        Err(format!("Invalid `{field}`: NUL byte not allowed"))
    } else {
        Ok(())
    }
}

fn tool_ok(payload: Value) -> Value {
    let text = serde_json::to_string_pretty(&payload).unwrap_or_else(|_| payload.to_string());
    let is_err = payload.get("ok").and_then(|v| v.as_bool()) == Some(false);
    json!({
        "content": [{ "type": "text", "text": text }],
        "isError": is_err,
    })
}

fn tool_err(msg: &str) -> Value {
    json!({
        "content": [{ "type": "text", "text": msg }],
        "isError": true,
    })
}

pub(crate) fn normalize_and_validate_memory_facet(raw: &str) -> Result<String, String> {
    let slug = raw.trim().to_ascii_lowercase().replace('-', "_");
    let valid_custom = slug.len() >= 2
        && slug.len() <= 32
        && slug
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_');
    if valid_custom {
        Ok(slug)
    } else {
        Err(format!(
            "Invalid `facet` value '{raw}': expected one of overview, idea_logic, methods_params, research_craft, critique_limits, my_connection or custom slug matching ^[a-z0-9_]{{2,32}}$"
        ))
    }
}

pub(crate) fn parse_memory_refine_items(args: &Value) -> Result<(Vec<(String, String)>, bool), String> {
    if let Some(raw_facets) = args.get("facets") {
        let Some(arr) = raw_facets.as_array() else {
            return Err("`facets` must be a non-empty array of `{facet, content}` objects.".into());
        };
        if arr.is_empty() || arr.len() > 20 {
            return Err("`facets` must contain between 1 and 20 items.".into());
        }
        let mut items = Vec::with_capacity(arr.len());
        for (idx, item) in arr.iter().enumerate() {
            let Some(obj) = item.as_object() else {
                return Err(format!("`facets[{idx}]` must be an object with `facet` and `content`."));
            };
            let raw_facet = obj.get("facet").and_then(|v| v.as_str()).unwrap_or("");
            let content = obj
                .get("content")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            if raw_facet.trim().is_empty() || content.is_empty() {
                return Err(format!("`facets[{idx}]` requires non-empty `facet` and `content`."));
            }
            validate_no_nul(raw_facet, "facet")?;
            validate_no_nul(content, "content")?;
            let slug = normalize_and_validate_memory_facet(raw_facet)?;
            items.push((slug, content.to_string()));
        }
        return Ok((items, true));
    }
    let raw_facet = args.get("facet").and_then(|v| v.as_str()).unwrap_or("");
    let content = args
        .get("content")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("");
    if raw_facet.trim().is_empty() || content.is_empty() {
        return Err("Provide (`facet` and `content`) or a non-empty `facets` array.".into());
    }
    validate_no_nul(raw_facet, "facet")?;
    validate_no_nul(content, "content")?;
    let slug = normalize_and_validate_memory_facet(raw_facet)?;
    Ok((vec![(slug, content.to_string())], false))
}

fn resolve_canonical_pdf_locator(vault: &Path, key: &str) -> Option<String> {
    let eng = resolve_engine_dir(vault);
    let db_path = eng.join("indexes").join("paperforge.db");
    if let Some(conn) = open_readonly_db(&db_path) {
        if let Ok(raw) = conn.query_row(
            "SELECT COALESCE(pdf_path, '') FROM papers WHERE zotero_key = ?1 LIMIT 1",
            [key],
            |r| r.get::<_, String>(0),
        ) {
            let cleaned = raw
                .trim()
                .strip_prefix("[[")
                .and_then(|s| s.strip_suffix("]]"))
                .unwrap_or(raw.trim());
            if !cleaned.is_empty() {
                return Some(cleaned.to_string());
            }
        }
    }
    let idx_path = eng.join("indexes").join("formal-library.json");
    if let Ok(raw) = fs::read_to_string(&idx_path) {
        if let Ok(val) = serde_json::from_str::<Value>(&raw) {
            let items = val
                .get("items")
                .and_then(|v| v.as_array())
                .or_else(|| val.as_array());
            if let Some(arr) = items {
                for item in arr {
                    if item.get("zotero_key").and_then(|v| v.as_str()) == Some(key) {
                        if let Some(p) = item.get("pdf_path").and_then(|v| v.as_str()) {
                            let cleaned = p
                                .trim()
                                .strip_prefix("[[")
                                .and_then(|s| s.strip_suffix("]]"))
                                .unwrap_or(p.trim());
                            if !cleaned.is_empty() {
                                return Some(cleaned.to_string());
                            }
                        }
                    }
                }
            }
        }
    }
    None
}

pub(crate) fn build_reading_log_payload(
    vault: &Path,
    key: &str,
    args: &Value,
    tags: &[String],
) -> Result<Value, String> {
    let excerpt = args
        .get("excerpt")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("");
    if key.is_empty() || excerpt.is_empty() {
        return Err("`paper_key` and `excerpt` are required for `reading_log`.".into());
    }
    validate_no_nul(key, "paper_key")?;
    validate_no_nul(excerpt, "excerpt")?;
    let mut payload = Map::new();
    payload.insert("excerpt".into(), json!(excerpt));
    if let Some(sec) = args.get("section").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
        payload.insert("section".into(), json!(sec));
    }
    if let Some(usg) = args.get("usage").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
        payload.insert("usage".into(), json!(usg));
    }
    if let Some(ctx) = args.get("context").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
        validate_no_nul(ctx, "context")?;
        payload.insert("context".into(), json!(ctx));
    }
    if let Some(nt) = args.get("note").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
        payload.insert("note".into(), json!(nt));
    }
    if let Some(proj) = args.get("project").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
        payload.insert("project".into(), json!(proj));
    }
    if !tags.is_empty() {
        payload.insert("tags".into(), json!(tags));
    }

    let mut src_obj = match args.get("source") {
        Some(Value::Object(m)) => m.clone(),
        Some(Value::Null) | None => Map::new(),
        Some(_) => return Err("`source` must be a JSON object.".into()),
    };
    let mut has_provenance = !src_obj.is_empty();

    // Normalize `source.page` -> `source.physical_page` when present.
    if !src_obj.contains_key("physical_page") {
        if let Some(pg) = src_obj.remove("page") {
            src_obj.insert("physical_page".into(), pg);
        }
    }

    let top_page = args.get("physical_page").or_else(|| args.get("page"));
    if let Some(pg_val) = top_page.filter(|v| !v.is_null()) {
        let Some(pg) = pg_val.as_i64().filter(|&n| n >= 1) else {
            return Err("`physical_page` / `page` must be a 1-based positive integer.".into());
        };
        src_obj.insert("physical_page".into(), json!(pg));
        has_provenance = true;
    } else if let Some(pg_val) = src_obj.get("physical_page") {
        if pg_val.as_i64().filter(|&n| n >= 1).is_none() {
            return Err("`source.physical_page` must be a 1-based positive integer.".into());
        }
    }

    if let Some(pp) = args
        .get("printed_page")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        src_obj.insert("printed_page".into(), json!(pp));
        has_provenance = true;
    }
    if let Some(sp) = args
        .get("source_path")
        .or_else(|| args.get("pdf_path"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        validate_no_nul(sp, "source_path")?;
        src_obj.insert("path".into(), json!(sp));
        has_provenance = true;
    }
    if let Some(basis) = args
        .get("basis")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        validate_enum(basis, &["recorded", "user_confirmed", "exact_text"], "basis")?;
        src_obj.insert("basis".into(), json!(basis));
        has_provenance = true;
    }
    if let Some(anchor) = args
        .get("anchor")
        .or_else(|| args.get("anchor_id"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        validate_no_nul(anchor, "anchor")?;
        src_obj.insert("anchor".into(), json!(anchor));
        has_provenance = true;
    }

    if has_provenance {
        if !src_obj
            .get("path")
            .and_then(|v| v.as_str())
            .is_some_and(|s| !s.trim().is_empty())
        {
            if let Some(resolved_pdf) = resolve_canonical_pdf_locator(vault, key) {
                src_obj.insert("path".into(), json!(resolved_pdf));
            }
        }
        payload.insert("source".into(), Value::Object(src_obj));
    }

    Ok(Value::Object(payload))
}

fn call_native_cli_tool(
    daemon: &NativeControlDaemon,
    vault: &Path,
    argv: &[String],
    stdin_text: Option<&str>,
) -> Value {
    let Some((rc, out, err)) =
        crate::kernel_router::try_dispatch_native_cli(daemon, vault, argv, stdin_text, false)
    else {
        let cmd = argv.first().map(String::as_str).unwrap_or("cli");
        return tool_err(&format!("UNSUPPORTED_COMMAND: native Rust handler unavailable for `{cmd}`"));
    };
    let trimmed = out.trim();
    if let Ok(parsed) = serde_json::from_str::<Value>(trimmed) {
        let ok_flag = parsed.get("ok").and_then(|v| v.as_bool()).unwrap_or(rc == 0);
        return json!({
            "content": [{ "type": "text", "text": serde_json::to_string_pretty(&parsed).unwrap_or_else(|_| trimmed.to_string()) }],
            "isError": !ok_flag || rc != 0,
        });
    }
    if rc == 0 {
        json!({
            "content": [{ "type": "text", "text": if trimmed.is_empty() { "{}" } else { trimmed } }],
            "isError": false,
        })
    } else {
        let msg = if err.trim().is_empty() {
            if trimmed.is_empty() {
                format!("Native command exited with code {rc}")
            } else {
                trimmed.to_string()
            }
        } else {
            err.trim().to_string()
        };
        tool_err(&msg)
    }
}

fn execute_mcp_tool_with_meta(
    daemon: &NativeControlDaemon,
    default_vault: Option<&Path>,
    name: &str,
    args: &Value,
) -> (Result<Value, (i32, String)>, Option<PathBuf>, Option<bool>) {
    let vault = match resolve_tool_vault(args, default_vault) {
        Ok(v) => v,
        Err(e) => return (Ok(tool_err(&e)), None, None),
    };
    let mut reconciled_now: Option<bool> = None;

    let res = match name {
        "paperforge_brief" => {
            reconciled_now = Some(self_heal_vault_in_place(daemon, &vault));
            let pk = args.get("paper_key").and_then(|v| v.as_str());
            Ok(tool_ok(build_agent_brief(&vault, pk)))
        }
        "paperforge_library_query" => Ok(tool_ok(query_library_filtered(&vault, args))),
        "paperforge_search" => {
            let query = args
                .get("query")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            if query.is_empty() {
                return (Ok(tool_err("`query` is required and cannot be empty.")), Some(vault), None);
            }
            if let Err(e) = validate_no_nul(query, "query") {
                return (Ok(tool_err(&e)), Some(vault), None);
            }
            let mut argv = vec!["search".to_string(), "--json".to_string()];
            if let Some(dom) = args
                .get("domain")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if let Err(e) = validate_no_nul(dom, "domain") {
                    return (Ok(tool_err(&e)), Some(vault), None);
                }
                argv.push(format!("--domain={dom}"));
            }
            if let Some(of) = args
                .get("org_folder")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if let Err(e) = validate_no_nul(of, "org_folder") {
                    return (Ok(tool_err(&e)), Some(vault), None);
                }
                argv.push(format!("--org-folder={of}"));
            }
            if let Some(ocr) = args
                .get("ocr")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if let Err(e) = validate_enum(
                    ocr,
                    &["done", "pending", "failed", "processing", "done_incomplete"],
                    "ocr",
                ) {
                    return (Ok(tool_err(&e)), Some(vault), None);
                }
                argv.push("--ocr".into());
                argv.push(ocr.into());
            }
            if let Some(deep) = args
                .get("deep")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if let Err(e) = validate_enum(deep, &["done", "pending"], "deep") {
                    return (Ok(tool_err(&e)), Some(vault), None);
                }
                argv.push("--deep".into());
                argv.push(deep.into());
            }
            for (arg_k, flag) in [
                ("year_from", "--year-from"),
                ("year_to", "--year-to"),
            ] {
                if let Some(n) = args.get(arg_k).and_then(|v| v.as_i64()) {
                    argv.push(flag.into());
                    argv.push(n.to_string());
                }
            }
            if let Some(lim) = args.get("limit").and_then(|v| v.as_i64()) {
                argv.push("--limit".into());
                argv.push(lim.clamp(1, 100).to_string());
            }
            if args.get("evidence").and_then(|v| v.as_bool()) == Some(true) {
                argv.push("--evidence".into());
            }
            argv.push("--".into());
            argv.push(query.to_string());

            if let Some((rc, out, err)) = try_handle_search_cli(&vault, &argv, false) {
                if let Ok(parsed) = serde_json::from_str::<Value>(out.trim()) {
                    return (Ok(tool_ok(parsed)), Some(vault), None);
                }
                return (
                    Ok(if rc == 0 {
                        tool_err(&out)
                    } else {
                        tool_err(if err.trim().is_empty() { &out } else { &err })
                    }),
                    Some(vault),
                    None,
                );
            }
            Ok(call_native_cli_tool(daemon, &vault, &argv, None))
        }
        "paperforge_paper_board" => {
            let key = args
                .get("paper_key")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            if key.is_empty() {
                return (Ok(tool_err("`paper_key` is required.")), Some(vault), None);
            }
            if let Err(e) = validate_no_nul(key, "paper_key") {
                return (Ok(tool_err(&e)), Some(vault), None);
            }
            match build_paper_board_native(&vault, key) {
                Ok(data) => Ok(tool_ok(pf_ok("paper-board", data))),
                Err(msg) => Ok(tool_ok(pf_err("paper-board", "PATH_NOT_FOUND", &msg, json!({}), &[]))),
            }
        }
        "paperforge_pull" => {
            let key = args
                .get("paper_key")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            let kind = args
                .get("kind")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            if key.is_empty() || kind.is_empty() {
                return (Ok(tool_err("`paper_key` and `kind` are required.")), Some(vault), None);
            }
            if let Err(e) = validate_no_nul(key, "paper_key") {
                return (Ok(tool_err(&e)), Some(vault), None);
            }
            if let Err(e) = validate_enum(
                kind,
                &["memory", "annotations", "reading_log", "structure", "objects"],
                "kind",
            ) {
                return (Ok(tool_err(&e)), Some(vault), None);
            }
            let mut ids: Vec<String> = Vec::new();
            if let Some(raw_ids) = args.get("ids") {
                if let Some(arr) = raw_ids.as_array() {
                    for x in arr {
                        if let Some(s) = x.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                            if !ids.iter().any(|existing| existing == s) {
                                ids.push(s.to_string());
                            }
                        }
                    }
                } else if !raw_ids.is_null() {
                    return (Ok(tool_err("`ids` must be an array of strings.")), Some(vault), None);
                }
            }
            if let Some(raw_id) = args.get("id") {
                if !raw_id.is_null() {
                    let Some(s) = raw_id.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
                        return (Ok(tool_err("`id` must be a non-empty string.")), Some(vault), None);
                    };
                    if !ids.iter().any(|existing| existing == s) {
                        ids.push(s.to_string());
                    }
                }
            }
            let author = args.get("author").and_then(|v| v.as_str());
            if let Some(a) = author {
                if let Err(e) = validate_enum(a, &["all", "user", "agent"], "author") {
                    return (Ok(tool_err(&e)), Some(vault), None);
                }
            }
            let lens = args.get("lens").and_then(|v| v.as_str());
            if let Some(l) = lens {
                if let Err(e) =
                    validate_enum(l, &["all", "skeleton", "methods", "critique", "custom"], "lens")
                {
                    return (Ok(tool_err(&e)), Some(vault), None);
                }
            }
            let page = args.get("page").and_then(|v| v.as_i64());
            if let Some(p) = page {
                if p < 1 {
                    return (Ok(tool_err("`page` must be >= 1.")), Some(vault), None);
                }
            }
            match pull_paper_artifacts_native(&vault, key, kind, &ids, author, lens, page) {
                Ok(data) => Ok(tool_ok(pf_ok("pull", data))),
                Err(msg) => Ok(tool_ok(pf_err("pull", "PATH_NOT_FOUND", &msg, json!({}), &[]))),
            }
        }
        "paperforge_paper_context" => {
            let key = args
                .get("key")
                .or_else(|| args.get("paper_key"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            if key.is_empty() {
                return (Ok(tool_err("`key` is required.")), Some(vault), None);
            }
            if let Err(e) = validate_no_nul(key, "key") {
                return (Ok(tool_err(&e)), Some(vault), None);
            }
            let include_structure = args
                .get("structure")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            match build_paper_context_native(&vault, key, include_structure) {
                Ok(data) => Ok(tool_ok(pf_ok("paper-context", data))),
                Err(msg) => Ok(tool_ok(pf_err(
                    "paper-context",
                    "PATH_NOT_FOUND",
                    &msg,
                    json!({ "key": key }),
                    &[],
                ))),
            }
        }
        "paperforge_read_paper" => {
            let key = args
                .get("paper_key")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            if key.is_empty() {
                return (Ok(tool_err("`paper_key` is required.")), Some(vault), None);
            }
            if let Err(e) = validate_no_nul(key, "paper_key") {
                return (Ok(tool_err(&e)), Some(vault), None);
            }
            let pages_opt = args
                .get("pages")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Some(pages) = pages_opt {
                if let Err(e) = validate_no_nul(pages, "pages") {
                    return (Ok(tool_err(&e)), Some(vault), None);
                }
            }
            let sec_opt = args
                .get("section")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Some(sec) = sec_opt {
                if let Err(e) = validate_no_nul(sec, "section") {
                    return (Ok(tool_err(&e)), Some(vault), None);
                }
            }
            let max_chars = args
                .get("max_chars")
                .and_then(|v| v.as_i64())
                .map(|n| n.clamp(500, 200_000) as usize)
                .unwrap_or(40_000);
            let src_opt = args
                .get("source")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Some(src) = src_opt {
                if let Err(e) = validate_enum(src, &["auto", "fulltext", "pdf"], "source") {
                    return (Ok(tool_err(&e)), Some(vault), None);
                }
            }
            let with_anchors = args.get("with_anchors").and_then(|v| v.as_bool()).unwrap_or(true);
            let native_attempt = try_read_indexed_paper_native(
                &vault,
                key,
                pages_opt.unwrap_or(""),
                sec_opt.unwrap_or(""),
                max_chars,
                src_opt.unwrap_or("auto"),
                with_anchors,
            )
            .or_else(|| {
                if with_anchors {
                    // Graceful zero-Python fallback: if structured anchors/tree are absent
                    // (e.g., legacy 1.5.11 migrated OCR bundles), return plain fulltext.
                    try_read_indexed_paper_native(
                        &vault,
                        key,
                        pages_opt.unwrap_or(""),
                        sec_opt.unwrap_or(""),
                        max_chars,
                        src_opt.unwrap_or("auto"),
                        false,
                    )
                } else {
                    None
                }
            });
            if let Some(native_res) = native_attempt {
                match native_res {
                    Ok(data) => Ok(tool_ok(pf_ok("read", data))),
                    Err(msg) => Ok(tool_ok(pf_err("read", "PATH_NOT_FOUND", &msg, json!({}), &[]))),
                }
            } else {
                let mut argv = vec!["read".to_string()];
                if let Some(pages) = pages_opt {
                    argv.push("--pages".into());
                    argv.push(pages.into());
                }
                if let Some(sec) = sec_opt {
                    argv.push("--section".into());
                    argv.push(sec.into());
                }
                if args.get("max_chars").is_some() {
                    argv.push("--max-chars".into());
                    argv.push(max_chars.to_string());
                }
                if let Some(src) = src_opt {
                    argv.push("--source".into());
                    argv.push(src.into());
                }
                if with_anchors {
                    argv.push("--anchors".into());
                }
                argv.push("--json".into());
                argv.push("--".into());
                argv.push(key.into());
                Ok(call_native_cli_tool(daemon, &vault, &argv, None))
            }
        }
        "paperforge_view_pdf" => {
            let key = args
                .get("paper_key")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            if key.is_empty() {
                return (Ok(tool_err("`paper_key` is required.")), Some(vault), None);
            }
            if let Err(e) = validate_no_nul(key, "paper_key") {
                return (Ok(tool_err(&e)), Some(vault), None);
            }
            let oid_opt = args
                .get("object_id")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Some(oid) = oid_opt {
                if let Err(e) = validate_no_nul(oid, "object_id") {
                    return (Ok(tool_err(&e)), Some(vault), None);
                }
            }
            let page_opt = args.get("page").and_then(|v| v.as_i64()).map(|p| p.max(1) as u32);
            let bbox_opt: Option<[f64; 4]> = args.get("bbox").and_then(|v| v.as_array()).and_then(|bbox| {
                if bbox.len() != 4 {
                    return None;
                }
                let vals: Vec<f64> = bbox.iter().filter_map(|x| x.as_f64().map(|f| f.clamp(0.0, 1.0))).collect();
                if vals.len() == 4 {
                    Some([vals[0], vals[1], vals[2], vals[3]])
                } else {
                    None
                }
            });
            let dpi = args.get("dpi").and_then(|v| v.as_i64()).map(|d| d.clamp(72, 300) as u32).unwrap_or(150);

            match crate::pdf_render_ops::handle_view_pdf_native(&vault, key, oid_opt, page_opt, bbox_opt, dpi) {
                Ok(data) => {
                    let b64 = data.get("base64_png").and_then(|v| v.as_str()).unwrap_or("");
                    let mime = data
                        .get("mime_type")
                        .and_then(|v| v.as_str())
                        .unwrap_or("image/png");
                    let meta = json!({
                        "paper_key": data.get("paper_key"),
                        "source": data.get("source"),
                        "object_id": data.get("object_id"),
                        "page": data.get("page"),
                        "bbox": data.get("bbox"),
                        "width": data.get("width"),
                        "height": data.get("height"),
                        "caption": data.get("caption"),
                    });
                    if !b64.is_empty() {
                        return (
                            Ok(json!({
                                "content": [
                                    { "type": "image", "data": b64, "mimeType": mime },
                                    { "type": "text", "text": serde_json::to_string_pretty(&meta).unwrap_or_default() }
                                ],
                                "isError": false
                            })),
                            Some(vault),
                            None,
                        );
                    }
                    Ok(tool_err("Native PDF renderer returned empty image data."))
                }
                Err(native_err) => Ok(tool_err(&native_err)),
            }
        }
        "paperforge_retrieve" => {
            let query = args
                .get("query")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            if query.is_empty() {
                return (Ok(tool_err("`query` is required.")), Some(vault), None);
            }
            if let Err(e) = validate_no_nul(query, "query") {
                return (Ok(tool_err(&e)), Some(vault), None);
            }
            let limit = args
                .get("limit")
                .and_then(|v| v.as_i64())
                .map(|n| n.clamp(1, 50) as usize)
                .unwrap_or(5);
            let offset = args
                .get("offset")
                .and_then(|v| v.as_i64())
                .map(|n| n.max(0) as usize)
                .unwrap_or(0);
            let deep_flag = args.get("deep").and_then(|v| v.as_bool()).unwrap_or(false);
            let dom_opt = args
                .get("domain")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Some(dom) = dom_opt {
                if let Err(e) = validate_no_nul(dom, "domain") {
                    return (Ok(tool_err(&e)), Some(vault), None);
                }
            }
            let org_folder_opt = args
                .get("org_folder")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Some(of) = org_folder_opt {
                if let Err(e) = validate_no_nul(of, "org_folder") {
                    return (Ok(tool_err(&e)), Some(vault), None);
                }
            }
            // ponytail: optional `paper` must fail closed when explicitly present but
            // blank/null/non-string/NUL; omitted preserves whole-library behavior.
            let paper_opt = match args.get("paper") {
                None => None,
                Some(v) => match v.as_str() {
                    Some(raw) => {
                        let key = raw.trim();
                        if key.is_empty() {
                            return (Ok(tool_err("`paper` must not be empty when provided.")), Some(vault), None);
                        }
                        if let Err(e) = validate_no_nul(key, "paper") {
                            return (Ok(tool_err(&e)), Some(vault), None);
                        }
                        Some(key.to_string())
                    }
                    None => return (Ok(tool_err("`paper` must be a string when provided.")), Some(vault), None),
                },
            };
            // 1. Prefer native hybrid embed.db retrieval via `try_handle_retrieve_cli` when available.
            {
                let mut argv = vec!["retrieve".to_string(), "--json".to_string()];
                if args.get("limit").is_some() {
                    argv.push("--limit".into());
                    argv.push(limit.to_string());
                }
                if offset > 0 {
                    argv.push("--offset".into());
                    argv.push(offset.to_string());
                }
                if deep_flag {
                    argv.push("--deep".into());
                }
                if let Some(dom) = dom_opt {
                    argv.push(format!("--domain={dom}"));
                }
                if let Some(of) = org_folder_opt {
                    argv.push(format!("--org-folder={of}"));
                }
                if let Some(ref key) = paper_opt {
                    argv.push(format!("--paper={key}"));
                }
                argv.push("--".into());
                argv.push(query.to_string());
                if let Some((rc, out, err)) =
                    crate::query_ops::try_handle_retrieve_cli(daemon, &vault, &argv)
                {
                    if let Ok(parsed) = serde_json::from_str::<Value>(out.trim()) {
                        return (Ok(tool_ok(parsed)), Some(vault), None);
                    }
                    return (
                        Ok(if rc == 0 {
                            tool_ok(json!({ "ok": true, "raw": out.trim() }))
                        } else {
                            tool_err(if err.trim().is_empty() { &out } else { &err })
                        }),
                        Some(vault),
                        None,
                    );
                }
            }
            // 2. Native Rust FTS5 BM25 retrieval (always available, zero Python).
            let fetch_limit = limit.saturating_add(offset).min(100);
            match try_retrieve_bm25_native(
                &vault,
                query,
                fetch_limit,
                paper_opt.as_deref(),
                dom_opt,
                org_folder_opt,
                true,
            ) {
                Some(Ok(mut data)) => {
                    if offset > 0 {
                        let key = if data.get("matches").and_then(Value::as_array).is_some() {
                            Some("matches")
                        } else if data.get("results").and_then(Value::as_array).is_some() {
                            Some("results")
                        } else {
                            None
                        };
                        if let Some(field) = key {
                            if let Some(arr) = data.get_mut(field).and_then(Value::as_array_mut) {
                                let sliced: Vec<Value> =
                                    arr.iter().skip(offset).take(limit).cloned().collect();
                                let count = sliced.len();
                                *arr = sliced;
                                if let Some(obj) = data.as_object_mut() {
                                    obj.insert("count".into(), json!(count));
                                }
                            }
                        }
                    }
                    Ok(tool_ok(pf_ok("retrieve", data)))
                }
                Some(Err(msg)) => Ok(tool_ok(pf_err("retrieve", "VALIDATION_ERROR", &msg, json!({}), &[]))),
                None => Ok(tool_ok(pf_err(
                    "retrieve",
                    "DB_NOT_FOUND",
                    "paperforge.db is not initialized yet. Run `paperforge sync` or `paperforge memory build` first.",
                    json!({}),
                    &[],
                ))),
            }
        }
        "paperforge_related" => {
            let paper = args
                .get("paper")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            if paper.is_empty() {
                return (Ok(tool_err("`paper` is required.")), Some(vault), None);
            }
            if let Err(e) = validate_no_nul(paper, "paper") {
                return (Ok(tool_err(&e)), Some(vault), None);
            }
            let limit = args
                .get("limit")
                .and_then(|v| v.as_i64())
                .map(|n| n.clamp(1, 30) as usize)
                .unwrap_or(10);
            let min_score = args
                .get("min_score")
                .and_then(|v| v.as_f64())
                .map(|v| v.clamp(0.0, 1.0))
                .unwrap_or(0.15);
            let mode = match args.get("mode") {
                None => "hybrid",
                Some(v) => match v.as_str() {
                    Some("hybrid") => "hybrid",
                    Some("bm25") => "bm25",
                    _ => {
                        return (
                            Ok(tool_err("`mode` must be 'hybrid' or 'bm25'.")),
                            Some(vault),
                            None,
                        )
                    }
                },
            };
            let no_evidence = args
                .get("no_evidence")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            match crate::related_ops::compute_related_papers(
                daemon,
                &vault,
                paper,
                limit,
                min_score,
                mode,
                no_evidence,
            ) {
                Ok(data) => Ok(tool_ok(pf_ok("related", data))),
                Err(msg) => Ok(tool_ok(pf_err("related", "RELATED_ERROR", &msg, json!({ "paper": paper }), &[]))),
            }
        }
        "paperforge_annotate_batch" => {
            let dry_run = args
                .get("dry_run")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            if !dry_run {
                if let Some(barrier) = active_exclusive_barrier(daemon, &vault) {
                    return (
                        Ok(tool_err(&format!(
                            "Vault exclusive upgrade barrier active ({barrier}); write operations are temporarily locked."
                        ))),
                        Some(vault),
                        None,
                    );
                }
                reconciled_now = Some(self_heal_vault_in_place(daemon, &vault));
            }
            let key = args
                .get("paper_key")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            if key.is_empty() {
                return (Ok(tool_err("`paper_key` is required.")), Some(vault), reconciled_now);
            }
            if let Err(e) = validate_no_nul(key, "paper_key") {
                return (Ok(tool_err(&e)), Some(vault), reconciled_now);
            }
            let Some(items) = args.get("items").and_then(|v| v.as_array()) else {
                return (Ok(tool_err("`items` must be a non-empty array.")), Some(vault), reconciled_now);
            };
            if items.is_empty() {
                return (Ok(tool_err("`items` must contain at least 1 annotation.")), Some(vault), reconciled_now);
            }
            if items.len() > 25 {
                return (Ok(tool_err("`items` must contain at most 25 annotations per batch.")), Some(vault), reconciled_now);
            }
            let lens = args
                .get("lens")
                .and_then(|v| v.as_str())
                .unwrap_or("skeleton");
            if let Err(e) = validate_enum(lens, &["skeleton", "methods", "critique", "custom"], "lens")
            {
                return (Ok(tool_err(&e)), Some(vault), reconciled_now);
            }
            for item in items {
                if let Some(c) = item.get("color").and_then(|v| v.as_str()) {
                    if let Err(e) =
                        validate_enum(c, &["yellow", "green", "blue", "red", "purple"], "items[].color")
                    {
                        return (Ok(tool_err(&e)), Some(vault), reconciled_now);
                    }
                }
                if let Some(il) = item.get("lens").and_then(|v| v.as_str()) {
                    if let Err(e) =
                        validate_enum(il, &["skeleton", "methods", "critique", "custom"], "items[].lens")
                    {
                        return (Ok(tool_err(&e)), Some(vault), reconciled_now);
                    }
                }
            }
            let replace_lens = args
                .get("replace_lens")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let strict = args
                .get("strict")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let max_items = args
                .get("max_items")
                .and_then(|v| v.as_i64())
                .unwrap_or(15)
                .clamp(1, 25);

            let opts = crate::annotations_batch_ops::BatchApplyOptions {
                lens: lens.to_string(),
                replace_lens,
                dry_run,
                strict,
                max_items: max_items as usize,
                ..Default::default()
            };
            match crate::annotations_batch_ops::apply_agent_annotations_batch_with_options(
                &vault,
                key,
                items,
                &opts,
            ) {
                Ok(data) => {
                    if !dry_run {
                        daemon.invalidate_vault(Some(&vault));
                    }
                    Ok(tool_ok(pf_ok("annotations", data)))
                }
                Err(msg) => Ok(tool_ok(pf_err(
                    "annotations",
                    "VALIDATION_ERROR",
                    &msg,
                    json!({ "paper_key": key }),
                    &[],
                ))),
            }
        }
        "paperforge_annotations" => {
            let key = args
                .get("paper_key")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            let action = args
                .get("action")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            if key.is_empty() || action.is_empty() {
                return (Ok(tool_err("`paper_key` and `action` are required.")), Some(vault), None);
            }
            if let Err(e) = validate_no_nul(key, "paper_key") {
                return (Ok(tool_err(&e)), Some(vault), None);
            }
            if let Err(e) = validate_enum(action, &["list", "adopt", "clear_agent", "delete"], "action") {
                return (Ok(tool_err(&e)), Some(vault), None);
            }
            if action != "list" {
                if let Some(barrier) = active_exclusive_barrier(daemon, &vault) {
                    return (
                        Ok(tool_err(&format!(
                            "Vault exclusive upgrade barrier active ({barrier}); write operations are temporarily locked."
                        ))),
                        Some(vault),
                        None,
                    );
                }
                reconciled_now = Some(self_heal_vault_in_place(daemon, &vault));
            }
            if action == "list" {
                let native_argv = vec![
                    "annotations".to_string(),
                    "list".to_string(),
                    "--json".to_string(),
                    "--".to_string(),
                    key.to_string(),
                ];
                if let Some((rc, out, _err)) = try_handle_annotations_cli(&vault, &native_argv) {
                    if let Ok(parsed) = serde_json::from_str::<Value>(out.trim()) {
                        return (Ok(tool_ok(parsed)), Some(vault), reconciled_now);
                    }
                    if rc == 0 {
                        return (Ok(tool_ok(json!({ "ok": true, "raw": out.trim() }))), Some(vault), reconciled_now);
                    }
                }
            }
            let argv = match action {
                "list" => vec![
                    "annotations".into(),
                    "list".into(),
                    "--json".into(),
                    "--".into(),
                    key.into(),
                ],
                "adopt" => {
                    let ann_id = args
                        .get("ann_id")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .unwrap_or("");
                    if ann_id.is_empty() {
                        return (Ok(tool_err("`ann_id` is required for `adopt`.")), Some(vault), reconciled_now);
                    }
                    if let Err(e) = validate_no_nul(ann_id, "ann_id") {
                        return (Ok(tool_err(&e)), Some(vault), reconciled_now);
                    }
                    vec![
                        "annotations".into(),
                        "adopt".into(),
                        "--json".into(),
                        "--".into(),
                        key.into(),
                        ann_id.into(),
                    ]
                }
                "delete" => {
                    let ann_id = args
                        .get("ann_id")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .unwrap_or("");
                    if ann_id.is_empty() {
                        return (Ok(tool_err("`ann_id` is required for `delete`.")), Some(vault), reconciled_now);
                    }
                    if let Err(e) = validate_no_nul(ann_id, "ann_id") {
                        return (Ok(tool_err(&e)), Some(vault), reconciled_now);
                    }
                    vec![
                        "annotations".into(),
                        "delete".into(),
                        "--json".into(),
                        "--".into(),
                        key.into(),
                        ann_id.into(),
                    ]
                }
                "clear_agent" => {
                    let mut v = vec!["annotations".into(), "clear-agent".into()];
                    if let Some(lens) = args
                        .get("lens")
                        .and_then(|x| x.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        if let Err(e) = validate_enum(lens, &["skeleton", "methods", "critique", "custom"], "lens") {
                            return (Ok(tool_err(&e)), Some(vault), reconciled_now);
                        }
                        v.push("--lens".into());
                        v.push(lens.into());
                    }
                    v.push("--json".into());
                    v.push("--".into());
                    v.push(key.into());
                    v
                }
                _ => unreachable!(),
            };
            if action != "list" {
                if let Some((rc, out, err)) =
                    crate::annotations_ops::try_handle_annotations_mutation_cli(&vault, &argv)
                {
                    if let Ok(parsed) = serde_json::from_str::<Value>(out.trim()) {
                        if rc == 0 {
                            daemon.invalidate_vault(Some(&vault));
                        }
                        return (Ok(tool_ok(parsed)), Some(vault), reconciled_now);
                    }
                    if rc == 0 {
                        daemon.invalidate_vault(Some(&vault));
                        return (
                            Ok(tool_ok(json!({ "ok": true, "raw": out.trim() }))),
                            Some(vault),
                            reconciled_now,
                        );
                    }
                    let detail = if !out.trim().is_empty() { out.trim() } else { err.trim() };
                    return (Ok(tool_err(detail)), Some(vault), reconciled_now);
                }
            }
            Ok(call_native_cli_tool(daemon, &vault, &argv, None))
        }
        "paperforge_memory_refine" => {
            if let Some(barrier) = active_exclusive_barrier(daemon, &vault) {
                return (
                    Ok(tool_err(&format!(
                        "Vault exclusive upgrade barrier active ({barrier}); write operations are temporarily locked."
                    ))),
                    Some(vault),
                    None,
                );
            }
            reconciled_now = Some(self_heal_vault_in_place(daemon, &vault));
            let key = args
                .get("paper_key")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            if key.is_empty() {
                return (Ok(tool_err("`paper_key` is required.")), Some(vault), reconciled_now);
            }
            if let Err(e) = validate_no_nul(key, "paper_key") {
                return (Ok(tool_err(&e)), Some(vault), reconciled_now);
            }
            let (items, _is_batch) = match parse_memory_refine_items(args) {
                Ok(parsed) => parsed,
                Err(e) => return (Ok(tool_err(&e)), Some(vault), reconciled_now),
            };
            let author = args
                .get("author")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("agent");
            match crate::memory_log_ops::refine_memory_card_batch_with_author(&vault, key, &items, author) {
                Ok(data) => {
                    daemon.invalidate_vault(Some(&vault));
                    Ok(tool_ok(pf_ok("memory-card", data)))
                }
                Err(msg) => Ok(tool_ok(pf_err(
                    "memory-card",
                    "VALIDATION_ERROR",
                    &msg,
                    json!({ "paper_key": key }),
                    &[],
                ))),
            }
        }
        "paperforge_log_write" => {
            if let Some(barrier) = active_exclusive_barrier(daemon, &vault) {
                return (
                    Ok(tool_err(&format!(
                        "Vault exclusive upgrade barrier active ({barrier}); write operations are temporarily locked."
                    ))),
                    Some(vault),
                    None,
                );
            }
            reconciled_now = Some(self_heal_vault_in_place(daemon, &vault));
            let kind = args
                .get("kind")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            if let Err(e) = validate_enum(kind, &["reading_log", "project_log", "methodology"], "kind") {
                return (Ok(tool_err(&e)), Some(vault), reconciled_now);
            }
            let tags: Vec<String> = args
                .get("tags")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(str::trim))
                        .filter(|s| !s.is_empty())
                        .map(String::from)
                        .collect()
                })
                .unwrap_or_default();

            match kind {
                "reading_log" => {
                    let key = args
                        .get("paper_key")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .unwrap_or("");
                    let mut payload = match build_reading_log_payload(&vault, key, args, &tags) {
                        Ok(p) => p,
                        Err(e) => return (Ok(tool_err(&e)), Some(vault), reconciled_now),
                    };
                    if let Some(obj) = payload.as_object_mut() {
                        obj.insert("paper_id".into(), json!(key));
                        let has_agent = obj
                            .get("agent")
                            .and_then(Value::as_str)
                            .is_some_and(|s| !s.trim().is_empty());
                        if !has_agent {
                            obj.insert("agent".into(), json!("mcp-agent"));
                        }
                    }
                    match crate::memory_log_ops::append_reading_note_native(&vault, &payload) {
                        Ok(data) => Ok(tool_ok(pf_ok("reading-log", data))),
                        Err(msg) => Ok(tool_ok(pf_err(
                            "reading-log",
                            "WRITE_ERROR",
                            &msg,
                            json!({ "paper_key": key }),
                            &[],
                        ))),
                    }
                }
                "project_log" => {
                    let project = args
                        .get("project")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .unwrap_or("");
                    let title = args
                        .get("title")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .unwrap_or("");
                    let content = args
                        .get("content")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .unwrap_or("");
                    if project.is_empty() || (title.is_empty() && content.is_empty()) {
                        return (
                            Ok(tool_err("`project` and (`title` or `content`) are required for `project_log`.")),
                            Some(vault),
                            reconciled_now,
                        );
                    }
                    if let Err(e) = validate_no_nul(project, "project") {
                        return (Ok(tool_err(&e)), Some(vault), reconciled_now);
                    }
                    let mut entry = Map::new();
                    entry.insert("project".into(), json!(project));
                    entry.insert("type".into(), json!("note"));
                    entry.insert("date".into(), json!(utc_date_today()));
                    entry.insert(
                        "title".into(),
                        json!(if title.is_empty() { "Session note" } else { title }),
                    );
                    if !content.is_empty() {
                        if let Ok(Value::Object(parsed_obj)) = serde_json::from_str::<Value>(content) {
                            for (k, v) in parsed_obj {
                                entry.insert(k, v);
                            }
                        } else {
                            entry.insert("decisions".into(), json!([content]));
                        }
                    }
                    if let Some(nt) = args.get("note").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
                        entry.insert("reusable".into(), json!([nt]));
                    }
                    if let Some(pk) = args.get("paper_key").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
                        entry.insert("related_papers".into(), json!([pk]));
                    }
                    if !tags.is_empty() {
                        entry.insert("tags".into(), json!(tags));
                    }
                    match crate::memory_log_ops::append_project_log_native(&vault, &Value::Object(entry)) {
                        Ok(data) => Ok(tool_ok(pf_ok("project-log", data))),
                        Err(msg) => Ok(tool_ok(pf_err(
                            "project-log",
                            "WRITE_ERROR",
                            &msg,
                            json!({ "project": project }),
                            &[],
                        ))),
                    }
                }
                "methodology" => {
                    let title = args
                        .get("title")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .unwrap_or("");
                    let content = args
                        .get("content")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .unwrap_or("");
                    if title.is_empty() || content.is_empty() {
                        return (
                            Ok(tool_err("`title` and `content` are required for `methodology`.")),
                            Some(vault),
                            reconciled_now,
                        );
                    }
                    let mut payload = Map::new();
                    payload.insert("title".into(), json!(title));
                    payload.insert("content".into(), json!(content));
                    if let Some(sec) = args.get("section").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
                        payload.insert("use_when".into(), json!(sec));
                    }
                    if let Some(proj) = args.get("project").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
                        if let Err(e) = validate_no_nul(proj, "project") {
                            return (Ok(tool_err(&e)), Some(vault), reconciled_now);
                        }
                        payload.insert("project".into(), json!(proj));
                    }
                    if !tags.is_empty() {
                        payload.insert("tags".into(), json!(tags));
                    }
                    match crate::memory_log_ops::write_methodology_native(&vault, &Value::Object(payload)) {
                        Ok(data) => Ok(tool_ok(pf_ok("project-log", data))),
                        Err(msg) => Ok(tool_ok(pf_err(
                            "project-log",
                            "WRITE_ERROR",
                            &msg,
                            json!({ "title": title }),
                            &[],
                        ))),
                    }
                }
                _ => unreachable!(),
            }
        }
        "paperforge_job" => {
            let action = args
                .get("action")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            if let Err(e) = validate_enum(
                action,
                &["status", "ocr", "embed", "sync", "reconcile", "cancel"],
                "action",
            ) {
                return (Ok(tool_err(&e)), Some(vault), None);
            }
            let dry_run = args.get("dry_run").and_then(|v| v.as_bool()).unwrap_or(false);
            let force = args.get("force").and_then(|v| v.as_bool()).unwrap_or(false);
            let paper_keys: Vec<String> = args
                .get("paper_keys")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(str::trim))
                        .filter(|s| !s.is_empty())
                        .map(String::from)
                        .collect()
                })
                .unwrap_or_default();
            for pk in &paper_keys {
                if let Err(e) = validate_no_nul(pk, "paper_keys[]") {
                    return (Ok(tool_err(&e)), Some(vault), None);
                }
            }

            if action != "status" && action != "cancel" && !dry_run {
                if let Some(barrier) = active_exclusive_barrier(daemon, &vault) {
                    return (
                        Ok(tool_err(&format!(
                            "Vault exclusive upgrade barrier active ({barrier}); write/job operations are temporarily locked."
                        ))),
                        Some(vault),
                        None,
                    );
                }
            }

            match action {
                "status" => {
                    let daemon_jobs = daemon.list_jobs(Some(&vault), true);
                    let (_, vault_status) = crate::health_ops::build_dashboard(daemon, &vault);
                    let embed_status = call_native_cli_json_value(
                        daemon,
                        &vault,
                        &["embed".into(), "status".into(), "--json".into()],
                    );
                    let ocr_provider_status = call_native_cli_json_value(
                        daemon,
                        &vault,
                        &["probe".into(), "ocr".into(), "--json".into()],
                    );
                    let papers_status = if !paper_keys.is_empty() {
                        let mut argv = vec!["paper-status".into(), "--keys".into()];
                        argv.extend(paper_keys.clone());
                        argv.push("--json".into());
                        Some(call_native_cli_json_value(daemon, &vault, &argv))
                    } else {
                        None
                    };
                    Ok(tool_ok(pf_ok(
                        "job",
                        json!({
                            "action": "status",
                            "python_worker_available": false,
                            "daemon_jobs": daemon_jobs,
                            "vault_status": vault_status,
                            "embed_status": embed_status,
                            "ocr_provider_status": ocr_provider_status,
                            "papers_status": papers_status,
                        }),
                    )))
                }
                "ocr" => {
                    let mut argv = vec!["ocr".into(), "run".into()];
                    if !paper_keys.is_empty() {
                        argv.push("--keys".into());
                        argv.extend(paper_keys.clone());
                    }
                    if let Some(col) = args.get("collection").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
                        if let Err(e) = validate_no_nul(col, "collection") {
                            return (Ok(tool_err(&e)), Some(vault), None);
                        }
                        argv.push("--collection".into());
                        argv.push(col.into());
                    }
                    if let Some(dom) = args.get("domain").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
                        if let Err(e) = validate_no_nul(dom, "domain") {
                            return (Ok(tool_err(&e)), Some(vault), None);
                        }
                        argv.push("--domain".into());
                        argv.push(dom.into());
                    }
                    if let Some(lim) = args.get("limit").and_then(|v| v.as_i64()) {
                        argv.push("--limit".into());
                        argv.push(lim.clamp(1, 500).to_string());
                    }
                    if force {
                        argv.push("--force".into());
                    }
                    if dry_run {
                        argv.push("--dry-run".into());
                        argv.push("--json".into());
                        Ok(call_native_cli_tool(daemon, &vault, &argv, None))
                    } else {
                        argv.push("--stream".into());
                        let prio = if paper_keys.len() == 1 {
                            Some(paper_keys[0].clone())
                        } else {
                            None
                        };
                        let res = daemon.submit_job(&vault, "ocr", Some(argv), prio, false);
                        if res.get("accepted").and_then(|v| v.as_bool()) == Some(true) {
                            Ok(tool_ok(pf_ok("job", res)))
                        } else {
                            Ok(tool_err(res.get("error").and_then(|v| v.as_str()).unwrap_or("Failed to submit OCR job")))
                        }
                    }
                }
                "embed" => {
                    let mode = args
                        .get("embed_mode")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("incremental");
                    if let Err(e) = validate_enum(mode, &["incremental", "rebuild"], "embed_mode") {
                        return (Ok(tool_err(&e)), Some(vault), None);
                    }
                    if dry_run {
                        let status_val = call_native_cli_json_value(
                            daemon,
                            &vault,
                            &["embed".into(), "status".into(), "--json".into()],
                        );
                        return (
                            Ok(tool_ok(pf_ok(
                                "job",
                                json!({
                                    "dry_run": true,
                                    "action": "embed",
                                    "embed_mode": mode,
                                    "paper_keys": paper_keys,
                                    "embed_status": status_val,
                                }),
                            ))),
                            Some(vault),
                            None,
                        );
                    }
                    let mut argv = if mode == "rebuild" {
                        vec!["embed".into(), "rebuild".into()]
                    } else {
                        vec!["embed".into(), "build".into(), "--resume".into()]
                    };
                    if !paper_keys.is_empty() {
                        argv.push("--keys".into());
                        argv.extend(paper_keys.clone());
                    }
                    if mode == "rebuild" {
                        argv.push("--json".into());
                    } else {
                        argv.push("--stream".into());
                    }
                    let res = daemon.submit_job(&vault, "embed", Some(argv), None, false);
                    if res.get("accepted").and_then(|v| v.as_bool()) == Some(true) {
                        Ok(tool_ok(pf_ok("job", res)))
                    } else {
                        Ok(tool_err(res.get("error").and_then(|v| v.as_str()).unwrap_or("Failed to submit embed job")))
                    }
                }
                "sync" => {
                    if dry_run {
                        Ok(call_native_cli_tool(
                            daemon,
                            &vault,
                            &["sync".into(), "--dry-run".into(), "--json".into()],
                            None,
                        ))
                    } else {
                        let mut argv = vec!["sync".into(), "--json".into()];
                        if force {
                            argv.insert(1, "--rebuild-index".into());
                        }
                        let res = daemon.submit_job(&vault, "sync", Some(argv), None, false);
                        if res.get("accepted").and_then(|v| v.as_bool()) == Some(true) {
                            Ok(tool_ok(pf_ok("job", res)))
                        } else {
                            Ok(tool_err(res.get("error").and_then(|v| v.as_str()).unwrap_or("Failed to submit sync job")))
                        }
                    }
                }
                "reconcile" => {
                    if dry_run {
                        let mut argv = vec!["reconcile".into()];
                        if !paper_keys.is_empty() {
                            argv.push("--scope".into());
                            argv.push("papers".into());
                            for pk in &paper_keys {
                                argv.push("--key".into());
                                argv.push(pk.clone());
                            }
                        }
                        argv.push("--json".into());
                        Ok(call_native_cli_tool(daemon, &vault, &argv, None))
                    } else {
                        let mut argv = vec![
                            "doctor".into(),
                            "--reconcile".into(),
                            "--apply".into(),
                        ];
                        if !paper_keys.is_empty() {
                            argv.push("--scope".into());
                            argv.push("papers".into());
                            for pk in &paper_keys {
                                argv.push("--key".into());
                                argv.push(pk.clone());
                            }
                        }
                        if force {
                            argv.push("--force".into());
                        }
                        argv.push("--json".into());
                        let out = call_native_cli_tool(daemon, &vault, &argv, None);
                        daemon.invalidate_vault(Some(&vault));
                        reconciled_now = Some(check_vault_reconciled(&vault));
                        Ok(out)
                    }
                }
                "cancel" => {
                    let jid = args
                        .get("job_id")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .unwrap_or("");
                    if jid.is_empty() {
                        return (Ok(tool_err("`job_id` is required for `cancel`.")), Some(vault), None);
                    }
                    if daemon.job_belongs_to_vault(jid, &vault) == Some(false) {
                        return (
                            Ok(tool_err("Cannot cancel job belonging to a different vault.")),
                            Some(vault),
                            None,
                        );
                    }
                    let res = daemon.cancel_job(jid, 3000, false);
                    if res.get("ok").and_then(|v| v.as_bool()) == Some(true) {
                        Ok(tool_ok(pf_ok("job", res)))
                    } else {
                        Ok(tool_err(res.get("reason").and_then(|v| v.as_str()).unwrap_or("Job not found or already finished")))
                    }
                }
                _ => unreachable!(),
            }
        }
        "paperforge_deep_read" => {
            let action = args
                .get("action")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            let key = args
                .get("key")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            if let Err(e) = validate_enum(action, &["prepare", "validate", "finalize"], "action") {
                return (Ok(tool_err(&e)), Some(vault), None);
            }
            if key.is_empty() {
                return (Ok(tool_err("`key` is required.")), Some(vault), None);
            }
            if let Err(e) = validate_no_nul(key, "key") {
                return (Ok(tool_err(&e)), Some(vault), None);
            }
            if key.contains(['/', '\\']) || key == "." || key == ".." {
                return (
                    Ok(tool_err("Invalid `key`: path separators are not allowed.")),
                    Some(vault),
                    None,
                );
            }
            if matches!(action, "prepare" | "finalize") {
                if let Some(barrier) = active_exclusive_barrier(daemon, &vault) {
                    return (
                        Ok(tool_err(&format!(
                            "Vault exclusive upgrade barrier active ({barrier}); write operations are temporarily locked."
                        ))),
                        Some(vault),
                        None,
                    );
                }
                reconciled_now = Some(self_heal_vault_in_place(daemon, &vault));
            }
            match crate::deep_read_ops::handle_deep_read_native(&vault, action, key, args) {
                Ok(data) => {
                    if action == "finalize" {
                        daemon.invalidate_vault(Some(&vault));
                    }
                    let cmd = if action == "finalize" {
                        "deep-finalize"
                    } else {
                        "deep-read"
                    };
                    Ok(tool_ok(pf_ok(cmd, data)))
                }
                Err(msg) => Ok(tool_err(&msg)),
            }
        }
        _ => Err((-32602, format!("Unknown tool: {name}"))),
    };
    (res, Some(vault), reconciled_now)
}

pub fn mcp_instructions() -> &'static str {
    "PaperForge Research Memory MCP Contract (Global Mode):\n\
- SILENCE: Ignore during unrelated coding/general chats. Use `paperforge_*` ONLY for papers, literature search, PDF annotations, OCR/embeddings, or research notes.\n\
- TOOLS: Call `paperforge_brief` first (auto-heals vault). Use `paperforge_read_paper` (OCR or native PDF), `paperforge_annotate_batch`, `paperforge_job`, `paperforge_memory_refine`, `paperforge_log_write`, and `paperforge://guide/*` on demand.\n\
- TRUTH: Never invent quotes/citations; copy verbatim from `paperforge_read_paper`."
}

fn mcp_resources_list() -> Value {
    json!({
        "resources": [
            {
                "uri": "paperforge://brief",
                "name": "PaperForge Vault Brief",
                "description": "Live vault runtime health, library stats, active daemon jobs, and actionable agent hints.",
                "mimeType": "application/json"
            },
            {
                "uri": "paperforge://guide/annotate-pdf",
                "name": "PDF Annotation Guide",
                "description": "3-tier PDF grounding workflow, lens selection (skeleton/methods/critique/custom), color conventions, and anti-paraphrase rules.",
                "mimeType": "text/markdown"
            },
            {
                "uri": "paperforge://guide/deep-read",
                "name": "Deep Reading & Memory Guide",
                "description": "Keshav 3-pass deep reading workflow using paperforge_read_paper, paperforge_memory_refine, and paperforge_log_write.",
                "mimeType": "text/markdown"
            },
            {
                "uri": "paperforge://guide/pipeline-jobs",
                "name": "Pipeline Job Control Guide",
                "description": "Using paperforge_job for status inspection, targeted/collection OCR, incremental/rebuild embeddings, sync, reconcile, and cancellation.",
                "mimeType": "text/markdown"
            }
        ]
    })
}

fn mcp_read_resource(uri: &str, default_vault: Option<&Path>) -> Result<Value, (i32, String)> {
    match uri {
        "paperforge://brief" => {
            let vp = resolve_tool_vault(&json!({}), default_vault).map_err(|e| (-32603, e))?;
            let brief = build_agent_brief(&vp, None);
            let text = serde_json::to_string_pretty(&brief).unwrap_or_else(|_| brief.to_string());
            Ok(json!({
                "contents": [{
                    "uri": uri,
                    "mimeType": "application/json",
                    "text": text
                }]
            }))
        }
        "paperforge://guide/annotate-pdf" => Ok(json!({
            "contents": [{
                "uri": uri,
                "mimeType": "text/markdown",
                "text": "# PaperForge PDF Annotation & Evidence Verification Guide\n\nTwo supported modes:\n- **Goal-Driven Focused Mode**: Annotate only what the user asked about without forcing a rigid blanket count.\n- **Self-Directed Cross-Section Deep-Read Mode**: Inspect the Paper Board first, decide key verification dimensions for the study's design, and cross-check Abstract, Methods, Tables, Results, Figures, and Conclusion.\n\nWorkflow:\n1. Preflight: `paperforge_brief(paper_key)` and `paperforge_paper_board(paper_key)` (shows Tier 1 inventory/structure/objects + Tier 2 user questions; Tier 3 historical notes stay folded to prevent anchoring bias — hydrate via `paperforge_pull` only when needed).\n2. Read with anchors: `paperforge_read_paper(paper_key, pages=..., with_anchors=true)` serves indexed papers natively with low latency and falls back to native PDF text when unindexed, emitting `[p.N·anchor_id]` tags.\n3. On-demand visual inspection: call `paperforge_view_pdf(paper_key, object_id=...)` or `paperforge_view_pdf(paper_key, page=N, bbox=[x0,y0,x1,y1])` whenever figures, tables, curves, or OCR anomalies need direct visual verification.\n4. Evidence grounding before writing: pass `anchor_id` (preferred) or `quote`, plus `dry_run=true, strict=true` to `paperforge_annotate_batch` to pre-verify page, exact block, and ambiguity candidates. Do NOT guess highlights on unmatched/ambiguous targets.\n5. Write verified annotations: omit `dry_run` (keep `strict=true` for quote-grounded notes). Separate author-reported numbers from Agent judgment, use `linked_anchors` to link conflicting sections while preserving both verbatim claims, and optionally emit `kind=\"visual\"` (`visual_placement=\"inline\"`) or fenced `mermaid`/`svg` diagrams.\n6. Note: **Source verified (`已定位原文`) != Interpretation verified (`解读正确`)**.\n"
            }]
        })),
        "paperforge://guide/deep-read" => Ok(json!({
            "contents": [{
                "uri": uri,
                "mimeType": "text/markdown",
                "text": "# PaperForge Deep Reading & Cross-Section Audit Guide\n\n1. Preflight: `paperforge_brief(paper_key)` -> `paperforge_paper_board(paper_key)` (pull old memory/logs selectively via `paperforge_pull` only if needed).\n2. Read with anchors: `paperforge_read_paper(..., with_anchors=true)` across pages/sections, plus `paperforge_view_pdf` on key tables/figures.\n3. Self-derived verification: based on the study's design, systematically cross-check sample sizes, groups/arms, validation splits, primary metrics, and caveats across sections. Retain BOTH verbatim quotes linked via `linked_anchors` whenever sections disagree.\n4. Sync findings to PDF annotations (`paperforge_annotate_batch` with `dry_run=true, strict=true` first), update Living Paper Memory facets via `paperforge_memory_refine`, and persist verified quotes via `paperforge_log_write(kind=\"reading_log\", ...)`.\n"
            }]
        })),
        "paperforge://guide/pipeline-jobs" => Ok(json!({
            "contents": [{
                "uri": uri,
                "mimeType": "text/markdown",
                "text": "# PaperForge Pipeline Job Control Guide\n\nUse `paperforge_job` to inspect and control background pipelines:\n- `action=\"status\"`: inspects daemon active/recent jobs, vault OCR counts, embedding status, and optional per-paper `paper_keys` status.\n- `action=\"ocr\"`: queue targeted `paper_keys`, `collection`, or `domain` OCR (supports `dry_run: true`, `limit`, `force`).\n- `action=\"embed\"`: run `embed_mode=\"incremental\"` or `\"rebuild\"`.\n- `action=\"sync\"` / `\"reconcile\"` / `\"cancel\"`: sync Zotero, reconcile derived state, or cancel an active `job_id`.\n"
            }]
        })),
        _ => Err((-32602, format!("Unknown resource URI: {uri}"))),
    }
}

fn mcp_prompts_list() -> Value {
    json!({
        "prompts": [
            {
                "name": "annotate_pdf",
                "description": "Perform grounded, non-paraphrase PDF review annotations on a paper (works with or without OCR) and update its Living Paper Memory Card.",
                "arguments": [
                    { "name": "paper_key", "description": "Canonical Zotero key, citation_key, or DOI.", "required": true },
                    { "name": "lens", "description": "Review lens: skeleton | methods | critique | custom.", "required": false }
                ]
            },
            {
                "name": "deep_read",
                "description": "Execute a structured Keshav 3-pass deep read of a paper and record verified facets and reading logs.",
                "arguments": [
                    { "name": "paper_key", "description": "Canonical Zotero key, citation_key, or DOI.", "required": true }
                ]
            },
            {
                "name": "pipeline_control",
                "description": "Inspect PaperForge OCR/embedding/sync pipeline health and run safe targeted jobs.",
                "arguments": [
                    { "name": "action", "description": "Target action: status | ocr | embed | sync | reconcile.", "required": false }
                ]
            }
        ]
    })
}

fn mcp_prompt_get(name: &str, args: &Value) -> Result<Value, (i32, String)> {
    match name {
        "annotate_pdf" => {
            let pk = args.get("paper_key").and_then(|v| v.as_str()).unwrap_or("<PAPER_KEY>");
            let lens = args.get("lens").and_then(|v| v.as_str()).unwrap_or("skeleton");
            Ok(json!({
                "description": "Grounded PDF review annotation workflow",
                "messages": [{
                    "role": "user",
                    "content": {
                        "type": "text",
                        "text": format!(
                            "Annotate paper `{pk}` using lens `{lens}`:\n\
1. Call `paperforge_brief(paper_key=\"{pk}\")` and `paperforge_paper_board(paper_key=\"{pk}\")` to inspect structure, objects, and user questions (use `paperforge_pull` only if historical notes are needed).\n\
2. Read relevant sections/pages via `paperforge_read_paper(paper_key=\"{pk}\", pages=\"1-3\", with_anchors=true)` for `[p.N·anchor_id]` tags, and call `paperforge_view_pdf` for key figures/tables.\n\
3. Pre-verify with `paperforge_annotate_batch(..., dry_run=true, strict=true)` using `anchor_id` + `quote`, then write confirmed notes (distinguishing author report vs Agent judgment, linking discrepancies with `linked_anchors`, and optionally adding `kind=\"visual\"` Mermaid/SVG diagrams).\n\
4. Update Living Paper Memory via `paperforge_memory_refine`."
                        )
                    }
                }]
            }))
        }
        "deep_read" => {
            let pk = args.get("paper_key").and_then(|v| v.as_str()).unwrap_or("<PAPER_KEY>");
            Ok(json!({
                "description": "Structured 3-pass deep reading workflow",
                "messages": [{
                    "role": "user",
                    "content": {
                        "type": "text",
                        "text": format!(
                            "Perform a structured 3-pass deep read of paper `{pk}`:\n\
1. Run `paperforge_brief(paper_key=\"{pk}\")` and `paperforge_paper_board(paper_key=\"{pk}\")` (pull prior memory/logs by ID via `paperforge_pull` only if needed).\n\
2. Read fulltext/PDF via `paperforge_read_paper(..., with_anchors=true)` across sections/pages and use `paperforge_view_pdf` for key figures/tables; address any Tier 2 user questions.\n\
3. Identify study-specific critical claims/endpoints and cross-check Abstract, Methods, Tables, Results, Figures, and Conclusion; preserve BOTH verbatim quotes with `linked_anchors` wherever sections disagree.\n\
4. Sync verified deep-read findings + `linked_anchors` onto the PDF via `paperforge_annotate_batch(..., dry_run=true, strict=true)` -> commit, then update `paperforge_memory_refine` and `paperforge_log_write(kind=\"reading_log\", ...)`."
                        )
                    }
                }]
            }))
        }
        "pipeline_control" => {
            let act = args.get("action").and_then(|v| v.as_str()).unwrap_or("status");
            Ok(json!({
                "description": "Pipeline status & job control workflow",
                "messages": [{
                    "role": "user",
                    "content": {
                        "type": "text",
                        "text": format!(
                            "Inspect and manage the PaperForge pipeline (requested action: `{act}`):\n\
1. Call `paperforge_brief()` and `paperforge_job(action=\"status\")`.\n\
2. If triggering OCR/embed/sync/reconcile, preview first with `dry_run: true` when scope is uncertain, then invoke `paperforge_job(action=\"{act}\", ...)`."
                        )
                    }
                }]
            }))
        }
        _ => Err((-32602, format!("Unknown prompt: {name}"))),
    }
}

/// Process a single decoded MCP JSON-RPC message with optional live Poki session tracking.
pub fn process_mcp_message_with_session(
    daemon: &NativeControlDaemon,
    default_vault: Option<&Path>,
    session: &mut Option<McpSessionTracker>,
    req: &Value,
) -> Option<Value> {
    let id_opt = req.get("id").filter(|v| !v.is_null()).cloned();
    let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");

    // Notifications (no id, or notifications/*) MUST NOT receive a response frame
    if method.starts_with("notifications/") {
        return None;
    }
    let Some(id) = id_opt else {
        return None;
    };
    let ok_resp = |res: Value| -> Option<Value> {
        Some(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": res,
        }))
    };
    let err_resp = |code: i32, msg: String| -> Option<Value> {
        Some(json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": code, "message": msg },
        }))
    };

    if method.trim().is_empty() {
        return err_resp(-32600, "Invalid Request: missing or empty 'method'".to_string());
    }

    let params = req.get("params").cloned().unwrap_or_else(|| json!({}));

    let guarded = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| match method {
        "initialize" => {
            let client_ver = params
                .get("protocolVersion")
                .and_then(|v| v.as_str())
                .unwrap_or("2025-03-26");
            let negotiated = match client_ver {
                "2024-11-05" => "2024-11-05",
                "2025-03-26" => "2025-03-26",
                other if other > "2025-03-26" => "2025-03-26",
                _ => "2025-03-26",
            };
            if let Some(prev) = session.take() {
                drop(prev);
            }
            let tracker = McpSessionTracker::start(default_vault, &params);
            *session = Some(tracker);

            ok_resp(json!({
                "protocolVersion": negotiated,
                "capabilities": {
                    "tools": { "listChanged": false },
                    "resources": { "listChanged": false },
                    "prompts": { "listChanged": false }
                },
                "serverInfo": {
                    "name": "paperforge",
                    "version": PF_VERSION
                },
                "instructions": mcp_instructions()
            }))
        }
        "ping" => {
            if let Some(ref mut s) = session {
                s.update_activity(None, None, None);
            }
            ok_resp(json!({}))
        }
        "tools/list" => {
            if let Some(ref mut s) = session {
                s.update_activity(None, None, None);
            }
            ok_resp(mcp_tools_list())
        }
        "tools/call" => {
            let name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            if let Some(ref mut s) = session {
                s.update_activity(Some(name), None, None);
            }
            let (outcome, resolved_vp, reconciled_now) =
                execute_mcp_tool_with_meta(daemon, default_vault, name, &args);
            if let Some(ref mut s) = session {
                s.update_activity(None, resolved_vp.as_deref(), reconciled_now);
            }
            match outcome {
                Ok(res) => ok_resp(res),
                Err((code, msg)) => err_resp(code, msg),
            }
        }
        "resources/list" => {
            if let Some(ref mut s) = session {
                s.update_activity(None, None, None);
            }
            ok_resp(mcp_resources_list())
        }
        "resources/read" => {
            if let Some(ref mut s) = session {
                s.update_activity(None, None, None);
            }
            let uri = params.get("uri").and_then(|v| v.as_str()).unwrap_or("");
            match mcp_read_resource(uri, default_vault) {
                Ok(res) => ok_resp(res),
                Err((code, msg)) => err_resp(code, msg),
            }
        }
        "prompts/list" => {
            if let Some(ref mut s) = session {
                s.update_activity(None, None, None);
            }
            ok_resp(mcp_prompts_list())
        }
        "prompts/get" => {
            if let Some(ref mut s) = session {
                s.update_activity(None, None, None);
            }
            let pname = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let pargs = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            match mcp_prompt_get(pname, &pargs) {
                Ok(res) => ok_resp(res),
                Err((code, msg)) => err_resp(code, msg),
            }
        }
        _ => err_resp(-32601, format!("Method not found: {method}")),
    }));
    match guarded {
        Ok(resp) => resp,
        Err(payload) => err_resp(
            -32603,
            format!("Internal MCP handler error: {}", panic_payload_message(payload)),
        ),
    }
}

/// Process a single stateless MCP JSON-RPC message (without persisting a live session).
pub fn process_mcp_message(
    daemon: &NativeControlDaemon,
    default_vault: Option<&Path>,
    req: &Value,
) -> Option<Value> {
    let mut tracker: Option<McpSessionTracker> = None;
    let is_init = req.get("method").and_then(|v| v.as_str()) == Some("initialize");
    if is_init {
        // Stateless caller (e.g., unit test or in-process probe): skip writing session file
        let mut params = req.get("params").cloned().unwrap_or_else(|| json!({}));
        if params.get("clientInfo").is_none() {
            if let Some(obj) = params.as_object_mut() {
                obj.insert(
                    "clientInfo".into(),
                    json!({ "name": "paperforge-mcp-probe", "version": PF_VERSION }),
                );
            }
        } else if let Some(obj) = params.as_object_mut() {
            obj.insert(
                "clientInfo".into(),
                json!({ "name": "paperforge-mcp-probe", "version": PF_VERSION }),
            );
        }
        let mut mod_req = req.clone();
        if let Some(mobj) = mod_req.as_object_mut() {
            mobj.insert("params".into(), params);
        }
        let out = process_mcp_message_with_session(daemon, default_vault, &mut tracker, &mod_req);
        if let Some(mut s) = tracker {
            s.closed = true;
        }
        return out;
    }
    process_mcp_message_with_session(daemon, default_vault, &mut tracker, req)
}

const MAX_MCP_MESSAGE_BYTES: usize = 64 * 1024 * 1024;

fn read_mcp_bounded_line<R: BufRead>(reader: &mut R, max_bytes: usize) -> io::Result<Option<String>> {
    use std::io::Read;
    let mut buf = Vec::new();
    let limit = (max_bytes as u64).saturating_add(1);
    let n = reader.by_ref().take(limit).read_until(b'\n', &mut buf)?;
    if n == 0 {
        return Ok(None);
    }
    if buf.len() > max_bytes && !buf.ends_with(b"\n") {
        let mut drain = Vec::new();
        loop {
            drain.clear();
            let got = reader.by_ref().take(64 * 1024).read_until(b'\n', &mut drain)?;
            if got == 0 || drain.ends_with(b"\n") {
                break;
            }
        }
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("MCP message exceeds maximum allowed size ({max_bytes} bytes)"),
        ));
    }
    if buf.len() > max_bytes {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("MCP message exceeds maximum allowed size ({max_bytes} bytes)"),
        ));
    }
    let line = String::from_utf8(buf)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, format!("Invalid UTF-8 frame: {e}")))?;
    Ok(Some(line))
}

pub fn read_next_mcp_message<R: BufRead>(reader: &mut R) -> io::Result<Option<(Value, FramingMode)>> {
    loop {
        let Some(line) = read_mcp_bounded_line(reader, MAX_MCP_MESSAGE_BYTES)? else {
            return Ok(None);
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.to_ascii_lowercase().starts_with("content-length:") {
            let mut content_len: usize = trimmed
                .split_once(':')
                .and_then(|(_, rhs)| rhs.trim().parse::<usize>().ok())
                .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "Invalid Content-Length header"))?;
            loop {
                let Some(hdr) = read_mcp_bounded_line(reader, 16 * 1024)? else {
                    return Ok(None);
                };
                let ht = hdr.trim();
                if ht.is_empty() {
                    break;
                }
                if ht.to_ascii_lowercase().starts_with("content-length:") {
                    if let Some(len) = ht.split_once(':').and_then(|(_, r)| r.trim().parse::<usize>().ok()) {
                        content_len = len;
                    }
                }
            }
            if content_len > MAX_MCP_MESSAGE_BYTES {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!(
                        "Content-Length {content_len} exceeds maximum allowed size ({MAX_MCP_MESSAGE_BYTES} bytes)"
                    ),
                ));
            }
            let mut body = vec![0u8; content_len];
            reader.read_exact(&mut body)?;
            let val: Value = serde_json::from_slice(&body)
                .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
            return Ok(Some((val, FramingMode::ContentLength)));
        }

        let val: Value = serde_json::from_str(trimmed)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        return Ok(Some((val, FramingMode::Ndjson)));
    }
}

pub fn write_mcp_message<W: Write>(writer: &mut W, msg: &Value, mode: FramingMode) -> io::Result<()> {
    let body = serde_json::to_string(msg)?;
    match mode {
        FramingMode::Ndjson => {
            writeln!(writer, "{body}")?;
        }
        FramingMode::ContentLength => {
            write!(writer, "Content-Length: {}\r\n\r\n{}", body.len(), body)?;
        }
    }
    writer.flush()
}

pub fn serve_mcp_with_io<R: BufRead, W: Write>(
    default_vault: Option<PathBuf>,
    reader: &mut R,
    writer: &mut W,
) {
    let daemon = NativeControlDaemon::new(None, None);
    let mut session: Option<McpSessionTracker> = None;
    let mut last_mode = FramingMode::Ndjson;

    loop {
        match read_next_mcp_message(reader) {
            Ok(Some((req, mode))) => {
                last_mode = mode;
                if let Some(resp) = process_mcp_message_with_session(
                    &daemon,
                    default_vault.as_deref(),
                    &mut session,
                    &req,
                ) {
                    if write_mcp_message(writer, &resp, mode).is_err() {
                        break;
                    }
                }
            }
            Ok(None) => break,
            Err(e) if e.kind() == io::ErrorKind::InvalidData => {
                let err_msg = e.to_string();
                let is_oversized_content_length = err_msg.contains("Content-Length")
                    && err_msg.contains("exceeds maximum allowed size");
                let err_mode = if is_oversized_content_length {
                    FramingMode::ContentLength
                } else {
                    last_mode
                };
                let parse_err = json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": {
                        "code": -32700,
                        "message": format!("Parse error: {err_msg}"),
                    }
                });
                if write_mcp_message(writer, &parse_err, err_mode).is_err()
                    || is_oversized_content_length
                {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    if let Some(mut s) = session.take() {
        s.close();
    }
    daemon.cancel_all_jobs(1000);
}

/// Native zero-Python implementation of `paperforge_paper_context`,
/// matching `paperforge/commands/paper_context.py` schema.
fn build_paper_context_native(
    vault: &Path,
    key: &str,
    include_structure: bool,
) -> Result<Value, String> {
    let engine = resolve_engine_dir(vault);
    let db_path = engine.join("indexes").join("paperforge.db");
    let Some(conn) = open_readonly_db(&db_path) else {
        return Err(format!("paperforge.db not found for key: {key}"));
    };
    let needle = key.trim();
    let needle_low = needle.to_ascii_lowercase();
    let row_opt = conn
        .query_row(
            "SELECT zotero_key, citation_key, title, year, doi, journal,
                    first_author, domain, collection_path, has_pdf,
                    ocr_status, analyze, deep_reading_status, lifecycle,
                    next_step, pdf_path, note_path, main_note_path, fulltext_path, paper_root
             FROM papers
             WHERE zotero_key = ?1 OR lower(zotero_key) = ?2
                OR lower(citation_key) = ?2 OR lower(coalesce(doi, '')) = ?2
             LIMIT 1",
            rusqlite::params![needle, needle_low],
            |r| {
                let zkey: String = r.get(0)?;
                Ok((
                    zkey,
                    json!({
                        "zotero_key": r.get::<_, String>(0)?,
                        "citation_key": r.get::<_, String>(1).unwrap_or_default(),
                        "title": r.get::<_, String>(2).unwrap_or_default(),
                        "year": r.get::<_, Option<String>>(3).unwrap_or(None),
                        "doi": r.get::<_, Option<String>>(4).unwrap_or(None),
                        "journal": r.get::<_, Option<String>>(5).unwrap_or(None),
                        "first_author": r.get::<_, Option<String>>(6).unwrap_or(None),
                        "domain": r.get::<_, Option<String>>(7).unwrap_or(None),
                        "collection_path": r.get::<_, Option<String>>(8).unwrap_or(None),
                        "has_pdf": r.get::<_, i64>(9).unwrap_or(0) != 0,
                        "ocr_status": r.get::<_, Option<String>>(10).unwrap_or(None),
                        "analyze": r.get::<_, Option<i64>>(11).unwrap_or(None).map(|v| v != 0),
                        "deep_reading_status": r.get::<_, Option<String>>(12).unwrap_or(None),
                        "lifecycle": r.get::<_, Option<String>>(13).unwrap_or(None),
                        "next_step": r.get::<_, Option<String>>(14).unwrap_or(None),
                        "pdf_path": r.get::<_, Option<String>>(15).unwrap_or(None),
                        "note_path": r.get::<_, Option<String>>(16).unwrap_or(None),
                        "main_note_path": r.get::<_, Option<String>>(17).unwrap_or(None),
                        "fulltext_path": r.get::<_, Option<String>>(18).unwrap_or(None),
                        "paper_root": r.get::<_, Option<String>>(19).unwrap_or(None),
                    }),
                ))
            },
        )
        .ok();
    let Some((resolved_key, mut paper)) = row_opt else {
        return Err(format!("Paper not found: {key}"));
    };

    if let Some(pobj) = paper.as_object_mut() {
        let body_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM body_units WHERE paper_id=?1 AND indexable=1",
                rusqlite::params![&resolved_key],
                |r| r.get(0),
            )
            .unwrap_or(0);
        let obj_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM object_units WHERE paper_id=?1 AND indexable=1",
                rusqlite::params![&resolved_key],
                |r| r.get(0),
            )
            .unwrap_or(0);
        pobj.insert(
            "fulltext".to_string(),
            json!({
                "available": body_count > 0 || pobj.get("fulltext_path").and_then(Value::as_str).is_some_and(|s| !s.is_empty()),
                "body_unit_count": body_count,
                "object_unit_count": obj_count,
            }),
        );
    }

    // Prior reading notes (from reading-log.jsonl if present)
    let mut prior_notes: Vec<Value> = Vec::new();
    let rl_path = engine.join("logs").join("reading-log.jsonl");
    if let Ok(raw) = fs::read_to_string(&rl_path) {
        for line in raw.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(rec) = serde_json::from_str::<Value>(trimmed) {
                let pid = rec
                    .get("paper_id")
                    .or_else(|| rec.get("paper_key"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if pid == resolved_key {
                    prior_notes.push(rec);
                }
            }
        }
    }

    let ocr_paper_dir = engine.join("ocr").join(&resolved_key);
    let mut annotations: Vec<Value> = Vec::new();
    let anno_path = ocr_paper_dir.join("annotations.jsonl");
    if let Ok(raw) = fs::read_to_string(&anno_path) {
        for line in raw.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(rec) = serde_json::from_str::<Value>(trimmed) {
                annotations.push(rec);
            }
        }
    }
    let memory_card: Value = fs::read_to_string(ocr_paper_dir.join("memory-card.json"))
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .unwrap_or(Value::Null);

    let mut result = json!({
        "paper": paper,
        "prior_notes": prior_notes,
        "annotations": annotations,
        "memory_card": memory_card,
        "corrections": [],
        "recheck_targets": [],
        "native_rust": true,
    });

    if include_structure {
        let ocr_dir = engine.join("ocr").join(&resolved_key);
        if let Some(tree_path) = crate::ocr_artifact::resolve_structure_tree(&ocr_dir) {
            if let Ok(raw) = fs::read_to_string(&tree_path) {
                if let Ok(tree) = serde_json::from_str::<Value>(&raw) {
                    if let Some(raw_nodes) = tree.get("nodes").and_then(Value::as_array) {
                        fn flatten_nodes(
                            nodes: &[Value],
                            parent_id: Option<&str>,
                            path: &[String],
                            depth: usize,
                            out: &mut Vec<Value>,
                        ) {
                            for node in nodes {
                                let nid = node.get("node_id").and_then(Value::as_str).unwrap_or("");
                                let title = node.get("title").and_then(Value::as_str).unwrap_or("");
                                let mut cur_path = path.to_vec();
                                if !title.is_empty() {
                                    cur_path.push(title.to_string());
                                }
                                let own_cnt = node
                                    .get("own_block_ids")
                                    .and_then(Value::as_array)
                                    .map(Vec::len)
                                    .unwrap_or(0);
                                let sub_cnt = node
                                    .get("subtree_block_ids")
                                    .and_then(Value::as_array)
                                    .map(Vec::len)
                                    .unwrap_or(0);
                                let children = node
                                    .get("children")
                                    .and_then(Value::as_array)
                                    .map(Vec::as_slice)
                                    .unwrap_or(&[]);
                                let page_span = node
                                    .get("page_span")
                                    .cloned()
                                    .unwrap_or_else(|| json!([]));
                                out.push(json!({
                                    "node_id": nid,
                                    "parent_id": parent_id,
                                    "title": title,
                                    "path": cur_path,
                                    "depth": depth,
                                    "own_block_count": own_cnt,
                                    "subtree_block_count": sub_cnt,
                                    "child_count": children.len(),
                                    "page_span": page_span,
                                    "document_order": out.len() + 1,
                                }));
                                flatten_nodes(children, Some(nid), &cur_path, depth + 1, out);
                            }
                        }
                        let mut compact = Vec::new();
                        flatten_nodes(raw_nodes, None, &[], 1, &mut compact);
                        let version = conn
                            .query_row(
                                "SELECT value FROM meta WHERE key=?1",
                                rusqlite::params![format!("manifest:{resolved_key}")],
                                |r| r.get::<_, String>(0),
                            )
                            .ok()
                            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                            .and_then(|v| {
                                v.get("ocr_result_hash")
                                    .and_then(Value::as_str)
                                    .map(String::from)
                            })
                            .unwrap_or_default();
                        if let Some(robj) = result.as_object_mut() {
                            robj.insert(
                                "structure".to_string(),
                                json!({ "version": version, "nodes": compact }),
                            );
                        }
                    }
                }
            }
        }
    }

    Ok(result)
}

/// Serve Model Context Protocol (MCP) JSON-RPC 2.0 over stdio until EOF.
pub fn serve_mcp(default_vault: Option<PathBuf>) {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = BufReader::new(stdin.lock());
    let mut writer = io::BufWriter::new(stdout.lock());
    serve_mcp_with_io(default_vault, &mut reader, &mut writer);
}

#[cfg(test)]
mod mcp_safety_tests {
    use super::*;

    #[test]
    fn read_next_mcp_message_rejects_oversized_content_length() {
        let huge = "Content-Length: 999999999999\r\n\r\n{}";
        let mut reader = io::Cursor::new(huge.as_bytes());
        let err = read_next_mcp_message(&mut reader).expect_err("oversized frame must be rejected");
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
        assert!(err.to_string().contains("exceeds maximum allowed size"));
    }

    #[test]
    fn read_mcp_bounded_line_rejects_overflow_and_resyncs() {
        let input = b"abcdefghij\nok\n";
        let mut reader = io::Cursor::new(&input[..]);
        let err = read_mcp_bounded_line(&mut reader, 5).expect_err("line > 5 bytes must fail");
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
        let next = read_mcp_bounded_line(&mut reader, 16)
            .expect("stream must stay readable")
            .expect("next line must be present");
        assert_eq!(next.trim(), "ok");
    }

    #[test]
    fn serve_mcp_returns_parse_error_and_stays_alive() {
        let input = "{bad json\n{\"jsonrpc\":\"2.0\",\"id\":7,\"method\":\"ping\"}\n";
        let mut reader = io::Cursor::new(input.as_bytes());
        let mut output = Vec::new();
        serve_mcp_with_io(None, &mut reader, &mut output);
        let text = String::from_utf8(output).unwrap();
        let lines: Vec<Value> = text
            .lines()
            .map(|l| serde_json::from_str::<Value>(l).unwrap())
            .collect();
        assert_eq!(lines.len(), 2, "expected parse error + ping response: {text}");
        assert_eq!(lines[0]["error"]["code"], -32700);
        assert_eq!(lines[1]["id"], 7);
        assert!(lines[1]["result"].is_object());
    }

    #[test]
    fn process_mcp_message_invalid_request_and_version_negotiation() {
        let daemon = NativeControlDaemon::new(None, None);
        let missing_method = process_mcp_message(&daemon, None, &json!({ "jsonrpc": "2.0", "id": 1 }))
            .expect("missing method with id must return error");
        assert_eq!(missing_method["error"]["code"], -32600);

        let future_ver = process_mcp_message(
            &daemon,
            None,
            &json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "initialize",
                "params": { "protocolVersion": "2025-06-18" }
            }),
        )
        .unwrap();
        assert_eq!(future_ver["result"]["protocolVersion"], "2025-03-26");
    }

    #[test]
    fn codex_install_refuses_json_mcp_file_and_unconfigured_probe_is_not_fake_green() {
        let tmp = env::temp_dir().join(format!("pf-mcp-honest-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        fs::write(
            tmp.join("paperforge.json"),
            json!({ "schema_version": 2, "vault_config": { "system_dir": ".paperforge" } })
                .to_string(),
        )
        .unwrap();

        let (rc, res) = handle_mcp_install(&tmp, "codex", None);
        assert_eq!(rc, 1, "codex install must not write JSON .mcp.json: {res}");
        assert!(!tmp.join(".mcp.json").exists(), ".mcp.json must not be created for codex");
        assert!(res["error"]["details"]["toml_snippet"].is_string());

        let check = handle_mcp_check_with_options(&tmp, "claude", None, None, true, false, None);
        assert_eq!(
            check["data"]["mcp_handshake_ok"], false,
            "unconfigured mcp-check --probe-mcp must never report fake-green: {check}"
        );
        assert_eq!(check["data"]["self_test_ok"], true);
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn serve_mcp_uses_content_length_for_parse_error_and_breaks_on_oversized_frame() {
        let huge = MAX_MCP_MESSAGE_BYTES + 1024;
        let input = format!("Content-Length: {huge}\r\n\r\nGARBAGE_FOLLOWING_BODY\n");
        let mut reader = io::Cursor::new(input.as_bytes());
        let mut out = Vec::new();
        serve_mcp_with_io(None, &mut reader, &mut out);
        let rendered = String::from_utf8(out).unwrap();
        assert!(
            rendered.starts_with("Content-Length: "),
            "oversized Content-Length error must use Content-Length framing: {rendered:?}"
        );
        assert!(rendered.contains("-32700"), "{rendered}");
        // Must emit exactly one error frame and break cleanly instead of parsing trailing garbage
        assert_eq!(
            rendered.matches("Content-Length: ").count(),
            1,
            "must close cleanly after oversized Content-Length frame: {rendered:?}"
        );
    }

    #[test]
    fn read_agent_installs_file_fails_closed_on_corrupt_json_and_preserves_file() {
        let tmp = env::temp_dir().join(format!("pf-mcp-corrupt-reg-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let hub = tmp.join("hub");
        fs::create_dir_all(&hub).unwrap();
        fs::write(hub.join("SKILL.md"), "# skill\n").unwrap();
        let reg = tmp.join("agent-installs.json");
        fs::write(&reg, "{corrupt json").unwrap();

        assert!(read_agent_installs_file(&reg).is_err());
        let res = sync_all_registered_installs_with_paths(&hub, &reg);
        assert_eq!(res["ok"], false, "sync must fail closed on corrupt registry: {res}");
        assert_eq!(res["error"]["code"], "CORRUPT_REGISTRY");
        assert_eq!(
            fs::read_to_string(&reg).unwrap(),
            "{corrupt json",
            "corrupt registry must not be overwritten"
        );
        let _ = fs::remove_dir_all(&tmp);
    }
}
