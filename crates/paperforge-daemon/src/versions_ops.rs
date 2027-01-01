//! Native Rust `versions` CLI handler — display-fulltext version authority.
//!
//! Strict `L4b` (`restore.display_only`) compliance:
//! - `restore` ONLY copies display Markdown from `<ocr_dir>/<K>/versions/<label>/fulltext.md`
//!   or a recognized legacy backup `<ocr_dir>/<K>/backups/fulltext.pre-rebuild.<stamp>[.<seq>].md`
//!   to `<ocr_dir>/<K>/render/fulltext.md` and updates `meta.json.restore_provenance`.
//! - `raw/` and `derived/` are NEVER modified.
//! - Authority-set matching + canonical path containment prevent any path traversal or
//!   symlink escape outside `<ocr_dir>/<K>`.

use crate::config_ops::{load_canonical_config, pf_err, pf_ok, resolve_vault_paths};
use crate::mcp::{bump_vault_state_seq, format_unix_iso_utc};
use crate::platform::{acquire_advisory_lock, atomic_write_bytes};
use crate::query_ops::resolve_engine_dir;
use serde_json::{json, Map, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const BACKUP_PREFIX: &str = "fulltext.pre-rebuild.";

fn now_utc_iso() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or(Duration::ZERO)
        .as_secs();
    format_unix_iso_utc(secs)
}

fn ocr_root_for_vault(vault: &Path) -> PathBuf {
    if let Ok(cfg) = load_canonical_config(vault) {
        let paths = resolve_vault_paths(vault, &cfg.doc);
        if let Some(ocr) = paths.get("ocr").and_then(Value::as_str) {
            return PathBuf::from(ocr);
        }
    }
    resolve_engine_dir(vault).join("ocr")
}

fn safe_segment(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains('\0')
}

/// Canonicalize a candidate path even if the leaf (or immediate parent) does not yet exist.
fn resolve_candidate(path: &Path) -> Option<PathBuf> {
    if let Ok(c) = fs::canonicalize(path) {
        return Some(c);
    }
    let mut suffix: Vec<std::ffi::OsString> = Vec::new();
    let mut cur = path;
    while !cur.exists() {
        let name = cur.file_name()?.to_os_string();
        suffix.push(name);
        cur = cur.parent()?;
    }
    let mut base = fs::canonicalize(cur).ok()?;
    for seg in suffix.into_iter().rev() {
        base.push(seg);
    }
    Some(base)
}

fn contained(root: &Path, candidate: &Path) -> bool {
    let (Ok(canon_root), Some(canon_cand)) = (fs::canonicalize(root), resolve_candidate(candidate))
    else {
        return false;
    };
    canon_cand.starts_with(&canon_root)
}

fn safe_artifact_path(paper_root: &Path, candidate: &Path) -> Option<String> {
    if contained(paper_root, candidate) {
        Some(candidate.to_string_lossy().into_owned())
    } else {
        None
    }
}

fn paper_root_for_key(vault: &Path, key: &str) -> Option<PathBuf> {
    if !safe_segment(key) {
        return None;
    }
    let ocr_root = ocr_root_for_vault(vault);
    let candidate = ocr_root.join(key);
    let canon_ocr = fs::canonicalize(&ocr_root).ok()?;
    let canon_cand = fs::canonicalize(&candidate).ok()?;
    if !canon_cand.starts_with(&canon_ocr) || canon_cand.parent() != Some(canon_ocr.as_path()) {
        return None;
    }
    Some(candidate)
}

fn read_manifest(paper_root: &Path) -> Option<Value> {
    let manifest_path = paper_root.join("versions").join("manifest.json");
    if !manifest_path.is_file() || !contained(&paper_root.join("versions"), &manifest_path) {
        return None;
    }
    let raw = fs::read_to_string(&manifest_path).ok()?;
    let parsed: Value = serde_json::from_str(&raw).ok()?;
    let obj = parsed.as_object()?;
    if obj.get("versions").and_then(Value::as_array).is_some()
        && obj
            .get("current")
            .and_then(Value::as_object)
            .and_then(|c| c.get("label"))
            .is_some()
    {
        Some(parsed)
    } else {
        None
    }
}

/// Match `^fulltext\.pre-rebuild\.(\d{8}T\d{6}Z)(?:\.(\d{3}))?\.md$`.
fn parse_pre_rebuild_backup_name(name: &str) -> Option<(String, String)> {
    let body = name.strip_prefix(BACKUP_PREFIX)?.strip_suffix(".md")?;
    let (stamp, seq) = match body.split_once('.') {
        Some((s, q)) => {
            if q.len() != 3 || !q.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            (s, q)
        }
        None => (body, ""),
    };
    let sb = stamp.as_bytes();
    if sb.len() != 16 || sb[8] != b'T' || sb[15] != b'Z' {
        return None;
    }
    if !sb[0..8].iter().all(|b| b.is_ascii_digit())
        || !sb[9..15].iter().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    Some((stamp.to_string(), seq.to_string()))
}

fn backup_stamp_to_iso(stamp: &str) -> String {
    let sb = stamp.as_bytes();
    if sb.len() == 16
        && sb[8] == b'T'
        && sb[15] == b'Z'
        && sb[0..8].iter().all(|b| b.is_ascii_digit())
        && sb[9..15].iter().all(|b| b.is_ascii_digit())
    {
        format!(
            "{}-{}-{}T{}:{}:{}Z",
            &stamp[0..4],
            &stamp[4..6],
            &stamp[6..8],
            &stamp[9..11],
            &stamp[11..13],
            &stamp[13..15],
        )
    } else {
        stamp.to_string()
    }
}

fn list_backups(paper_root: &Path) -> Vec<Value> {
    let backups_dir = paper_root.join("backups");
    if !backups_dir.is_dir() || !contained(paper_root, &backups_dir) {
        return Vec::new();
    }
    let Ok(rd) = fs::read_dir(&backups_dir) else {
        return Vec::new();
    };
    let mut entries: Vec<(String, PathBuf)> = rd
        .flatten()
        .map(|e| (e.file_name().to_string_lossy().into_owned(), e.path()))
        .collect();
    entries.sort_by(|a, b| a.0.cmp(&b.0));

    let mut out = Vec::new();
    for (name, path) in entries {
        let Some((stamp, seq)) = parse_pre_rebuild_backup_name(&name) else {
            continue;
        };
        if !contained(&backups_dir, &path) {
            continue;
        }
        let Some(safe_path) = safe_artifact_path(paper_root, &path) else {
            continue;
        };
        let label = if seq.is_empty() {
            format!("backup-{stamp}")
        } else {
            format!("backup-{stamp}.{seq}")
        };
        let size = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        out.push(json!({
            "label": label,
            "created_at": backup_stamp_to_iso(&stamp),
            "source": "pre-rebuild",
            "fulltext_size": size,
            "source_path": safe_path,
        }));
    }
    out
}

fn with_paths(paper_root: &Path, versions: &[Value]) -> Vec<Value> {
    let versions_dir = paper_root.join("versions");
    let mut out = Vec::new();
    for entry in versions {
        let Some(obj) = entry.as_object() else {
            continue;
        };
        let label = obj
            .get("label")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if !safe_segment(&label) {
            continue;
        }
        let source = versions_dir.join(&label).join("fulltext.md");
        if !contained(&versions_dir, &source) {
            continue;
        }
        let Some(safe_source) = safe_artifact_path(paper_root, &source) else {
            continue;
        };
        let mut enriched = obj.clone();
        enriched.insert("source_path".into(), Value::String(safe_source));
        out.push(Value::Object(enriched));
    }
    out
}

fn authority_source(paper_root: &Path, label: &str) -> Option<(PathBuf, &'static str)> {
    if !safe_segment(label) {
        return None;
    }
    let versions_dir = paper_root.join("versions");
    if let Some(manifest) = read_manifest(paper_root) {
        if let Some(arr) = manifest.get("versions").and_then(Value::as_array) {
            for entry in arr {
                let entry_label = entry.get("label").and_then(Value::as_str).unwrap_or("");
                if entry_label == label {
                    let source = versions_dir.join(label).join("fulltext.md");
                    if contained(&versions_dir, &source) && contained(paper_root, &source) {
                        return Some((source, "version"));
                    }
                    return None;
                }
            }
        }
    }
    let backups_dir = paper_root.join("backups");
    for backup in list_backups(paper_root) {
        if backup.get("label").and_then(Value::as_str) == Some(label) {
            let source_str = backup.get("source_path").and_then(Value::as_str)?;
            let source = PathBuf::from(source_str);
            if contained(&backups_dir, &source) && contained(paper_root, &source) {
                return Some((source, "legacy_backup"));
            }
            return None;
        }
    }
    None
}

fn entry_paths(paper_root: &Path, label: &str) -> Option<Value> {
    let (source, kind) = authority_source(paper_root, label)?;
    let target = paper_root.join("render").join("fulltext.md");
    let safe_target = safe_artifact_path(paper_root, &target)?;
    Some(json!({
        "label": label,
        "kind": kind,
        "source_path": source.to_string_lossy(),
        "current_path": safe_target,
    }))
}

fn build_sidecar_impact_summary(root: &Path, key: &str, restored_pinned: bool) -> Value {
    let current_sha = fs::read_to_string(root.join("meta.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| {
            v.get("pdf_sha256")
                .or_else(|| v.get("source_sha256"))
                .and_then(Value::as_str)
                .map(|s| s.trim().to_string())
        })
        .unwrap_or_default();
    let anns = crate::query_ops::replay_active_annotations(root, &current_sha);
    let ann_summary = crate::query_ops::compute_annotations_provenance_summary(&anns);
    let card = crate::board_ops::load_memory_card_native(Some(root), None, key);
    let facet_count = card
        .get("facet_count")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let changed = ann_summary
        .get("changed")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let total = ann_summary
        .get("total")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    json!({
        "scope": "display_only",
        "annotations": ann_summary,
        "memory_card_facets": facet_count,
        "drift_warning": changed > 0 || (restored_pinned && (total > 0 || facet_count > 0)),
    })
}

fn read_meta_provenance_label(paper_root: &Path) -> Option<String> {
    let meta_path = paper_root.join("meta.json");
    if !meta_path.is_file() || !contained(paper_root, &meta_path) {
        return None;
    }
    let raw = fs::read_to_string(&meta_path).ok()?;
    let val = serde_json::from_str::<Value>(&raw).ok()?;
    let lbl = val
        .get("restore_provenance")
        .and_then(|rp| rp.get("label"))
        .and_then(Value::as_str)?
        .trim();
    if lbl.is_empty() {
        None
    } else {
        Some(lbl.to_string())
    }
}

fn paper_info(paper_root: &Path) -> Option<Value> {
    let manifest_opt = read_manifest(paper_root);
    let versions: Vec<Value> = if let Some(ref manifest) = manifest_opt {
        manifest
            .get("versions")
            .and_then(Value::as_array)
            .map(|arr| with_paths(paper_root, arr))
            .unwrap_or_default()
    } else {
        Vec::new()
    };
    let backups = list_backups(paper_root);
    if manifest_opt.is_none() && backups.is_empty() {
        return None;
    }
    let mut total_size: u64 = 0;
    for entry in &versions {
        if let Some(p) = entry.get("source_path").and_then(Value::as_str) {
            total_size += fs::metadata(p).map(|m| m.len()).unwrap_or(0);
        }
    }
    for entry in &backups {
        total_size += entry
            .get("fulltext_size")
            .and_then(Value::as_u64)
            .unwrap_or(0);
    }
    let key = paper_root.file_name()?.to_string_lossy().into_owned();
    let title = key.replace('_', " ");
    let manifest_current = manifest_opt
        .as_ref()
        .and_then(|m| m.get("current"))
        .and_then(|c| c.get("label"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let current_label = read_meta_provenance_label(paper_root).unwrap_or(manifest_current);
    let current_path =
        safe_artifact_path(paper_root, &paper_root.join("render").join("fulltext.md"))
            .unwrap_or_default();
    Some(json!({
        "key": key,
        "title": title,
        "versions": versions,
        "backups_count": backups.len(),
        "has_legacy_backups_only": manifest_opt.is_none() && !backups.is_empty(),
        "current_label": current_label,
        "current_path": current_path,
        "total_size": total_size,
    }))
}

fn update_meta_provenance(paper_root: &Path, provenance: Option<&Value>) -> bool {
    let meta_path = paper_root.join("meta.json");
    if !meta_path.is_file() || !contained(paper_root, &meta_path) {
        return false;
    }
    let Ok(raw) = fs::read_to_string(&meta_path) else {
        return false;
    };
    // Refuse to replace unreadable or non-object meta.json.
    let Ok(Value::Object(mut obj)) = serde_json::from_str::<Value>(&raw) else {
        return false;
    };
    match provenance {
        Some(prov) => {
            obj.insert("restore_provenance".into(), prov.clone());
        }
        None => {
            obj.remove("restore_provenance");
        }
    }
    let Ok(bytes) = serde_json::to_vec_pretty(&Value::Object(obj)) else {
        return false;
    };
    atomic_write_bytes(&meta_path, &bytes).is_ok()
}

fn emit_ok(data: Value, json_out: bool) -> (i32, String, String) {
    let env = pf_ok("versions", data.clone());
    let stdout = if json_out {
        format!("{env}\n")
    } else {
        format!("{}\n", serde_json::to_string_pretty(&data).unwrap_or_default())
    };
    (0, stdout, String::new())
}

fn emit_err(msg: &str, json_out: bool) -> (i32, String, String) {
    let env = pf_err("versions", "VALIDATION_ERROR", msg, Value::Null, &[]);
    let stdout = if json_out {
        format!("{env}\n")
    } else {
        format!("versions: {msg}\n")
    };
    (1, stdout, String::new())
}

fn parse_key_label_flags(argv: &[String], start: usize) -> Option<(String, String, bool)> {
    let mut key = String::new();
    let mut label = String::new();
    let mut json_out = false;
    let mut i = start;
    while i < argv.len() {
        match argv[i].as_str() {
            "--json" => json_out = true,
            "--key" => {
                key = argv.get(i + 1)?.trim().to_string();
                i += 1;
            }
            s if s.starts_with("--key=") => {
                key = s.strip_prefix("--key=")?.trim().to_string();
            }
            "--label" => {
                label = argv.get(i + 1)?.trim().to_string();
                i += 1;
            }
            s if s.starts_with("--label=") => {
                label = s.strip_prefix("--label=")?.trim().to_string();
            }
            s if !s.starts_with('-') && key.is_empty() => {
                key = s.trim().to_string();
            }
            _ => return None,
        }
        i += 1;
    }
    Some((key, label, json_out))
}

/// Native CLI fast-path for `paperforge versions <list|show|backups|paths|restore|reset-live> --json`.
///
/// Strict `L4b` (`restore.display_only`): never mutates `raw/` or `derived/`.
pub fn try_handle_versions_cli(vault: &Path, argv: &[String]) -> Option<(i32, String, String)> {
    if argv.first().map(String::as_str) != Some("versions") {
        return None;
    }
    let sub = argv.get(1).map(String::as_str)?;
    match sub {
        "list" => {
            let mut json_out = false;
            for arg in &argv[2..] {
                match arg.as_str() {
                    "--json" => json_out = true,
                    _ => return None,
                }
            }
            let root = ocr_root_for_vault(vault);
            let mut papers: Vec<Value> = Vec::new();
            if root.is_dir() {
                if let Ok(rd) = fs::read_dir(&root) {
                    let mut names: Vec<String> = rd
                        .flatten()
                        .map(|e| e.file_name().to_string_lossy().into_owned())
                        .collect();
                    names.sort();
                    for name in names {
                        if let Some(paper_root) = paper_root_for_key(vault, &name) {
                            if paper_root.is_dir() {
                                if let Some(info) = paper_info(&paper_root) {
                                    papers.push(info);
                                }
                            }
                        }
                    }
                }
            }
            papers.sort_by(|a, b| {
                let ta = a.get("title").and_then(Value::as_str).unwrap_or("").to_ascii_lowercase();
                let tb = b.get("title").and_then(Value::as_str).unwrap_or("").to_ascii_lowercase();
                ta.cmp(&tb)
            });
            Some(emit_ok(
                json!({ "intent": "versions-list", "papers": papers }),
                json_out,
            ))
        }
        "show" => {
            let (key, _label, json_out) = parse_key_label_flags(argv, 2)?;
            let Some(root) = paper_root_for_key(vault, &key) else {
                return Some(emit_err(&format!("unknown paper key: {key}"), json_out));
            };
            if !root.is_dir() {
                return Some(emit_err(&format!("unknown paper key: {key}"), json_out));
            }
            let current_path =
                safe_artifact_path(&root, &root.join("render").join("fulltext.md"))
                    .unwrap_or_default();
            match read_manifest(&root) {
                None => {
                    let current_label = read_meta_provenance_label(&root).unwrap_or_default();
                    let restored_pinned = !current_label.is_empty();
                    let sidecar_impact =
                        build_sidecar_impact_summary(&root, &key, restored_pinned);
                    Some(emit_ok(
                        json!({
                            "intent": "versions-show",
                            "key": key,
                            "versions": [],
                            "current_label": current_label,
                            "current_path": current_path,
                            "restored_pinned": restored_pinned,
                            "sidecar_impact": sidecar_impact,
                        }),
                        json_out,
                    ))
                }
                Some(manifest) => {
                    let versions_arr = manifest
                        .get("versions")
                        .and_then(Value::as_array)
                        .map(|v| v.as_slice())
                        .unwrap_or(&[]);
                    let manifest_label = manifest
                        .get("current")
                        .and_then(|c| c.get("label"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let prov_label = read_meta_provenance_label(&root);
                    let restored_pinned = prov_label.is_some();
                    let current_label = prov_label.unwrap_or(manifest_label);
                    let sidecar_impact =
                        build_sidecar_impact_summary(&root, &key, restored_pinned);
                    Some(emit_ok(
                        json!({
                            "intent": "versions-show",
                            "key": key,
                            "versions": with_paths(&root, versions_arr),
                            "current_label": current_label,
                            "current_path": current_path,
                            "restored_pinned": restored_pinned,
                            "sidecar_impact": sidecar_impact,
                        }),
                        json_out,
                    ))
                }
            }
        }
        "backups" => {
            let (key, _label, json_out) = parse_key_label_flags(argv, 2)?;
            let Some(root) = paper_root_for_key(vault, &key) else {
                return Some(emit_err(&format!("unknown paper key: {key}"), json_out));
            };
            if !root.is_dir() {
                return Some(emit_err(&format!("unknown paper key: {key}"), json_out));
            }
            Some(emit_ok(
                json!({
                    "intent": "versions-backups",
                    "key": key,
                    "backups": list_backups(&root),
                }),
                json_out,
            ))
        }
        "paths" => {
            let (key, mut label, json_out) = parse_key_label_flags(argv, 2)?;
            let Some(root) = paper_root_for_key(vault, &key) else {
                return Some(emit_err(&format!("unknown paper key: {key}"), json_out));
            };
            if !root.is_dir() {
                return Some(emit_err(&format!("unknown paper key: {key}"), json_out));
            }
            if label.is_empty() {
                let Some(manifest) = read_manifest(&root) else {
                    return Some(emit_err(&format!("no version manifest for {key}"), json_out));
                };
                label = manifest
                    .get("current")
                    .and_then(|c| c.get("label"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
            }
            let Some(paths_val) = entry_paths(&root, &label) else {
                return Some(emit_err(
                    &format!("unknown version label for {key}: {label}"),
                    json_out,
                ));
            };
            let source_str = paths_val
                .get("source_path")
                .and_then(Value::as_str)
                .unwrap_or("");
            if !Path::new(source_str).exists() {
                return Some(emit_err(
                    &format!("version artifact not found for {key}/{label}"),
                    json_out,
                ));
            }
            let mut data = Map::new();
            data.insert("intent".into(), Value::String("versions-paths".into()));
            data.insert("key".into(), Value::String(key));
            if let Value::Object(pobj) = paths_val {
                for (k, v) in pobj {
                    data.insert(k, v);
                }
            }
            Some(emit_ok(Value::Object(data), json_out))
        }
        "restore" => {
            let (key, label, json_out) = parse_key_label_flags(argv, 2)?;
            let Some(root) = paper_root_for_key(vault, &key) else {
                return Some(emit_err(&format!("unknown paper key: {key}"), json_out));
            };
            if !root.is_dir() {
                return Some(emit_err(&format!("unknown paper key: {key}"), json_out));
            }
            if label.is_empty() {
                return Some(emit_err("restore requires --label", json_out));
            }
            let Some(paths_val) = entry_paths(&root, &label) else {
                return Some(emit_err(
                    &format!("unknown version label for {key}: {label}"),
                    json_out,
                ));
            };
            let source = PathBuf::from(
                paths_val
                    .get("source_path")
                    .and_then(Value::as_str)
                    .unwrap_or(""),
            );
            let target = PathBuf::from(
                paths_val
                    .get("current_path")
                    .and_then(Value::as_str)
                    .unwrap_or(""),
            );
            let kind = paths_val.get("kind").and_then(Value::as_str).unwrap_or("");
            if !source.is_file() {
                return Some(emit_err(
                    &format!("version artifact not found for {key}/{label}"),
                    json_out,
                ));
            }
            let allowed_src_dir = if kind == "legacy_backup" {
                root.join("backups")
            } else {
                root.join("versions")
            };
            if !contained(&allowed_src_dir, &source) || !contained(&root, &target) {
                return Some(emit_err(
                    &format!("unsafe artifact path for {key}/{label}"),
                    json_out,
                ));
            }

            let mut version_created_at = String::new();
            if kind == "version" {
                if let Some(manifest) = read_manifest(&root) {
                    if let Some(arr) = manifest.get("versions").and_then(Value::as_array) {
                        for entry in arr {
                            if entry.get("label").and_then(Value::as_str) == Some(label.as_str()) {
                                version_created_at = entry
                                    .get("created_at")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_string();
                                break;
                            }
                        }
                    }
                }
            }

            let lock_path = root.join("versions.lock");
            let _vlock = match acquire_advisory_lock(&lock_path, 10_000) {
                Ok(g) => g,
                Err(e) => {
                    let env = pf_err("versions", "LOCK_TIMEOUT", &format!("versions.lock timed out: {e}"), Value::Null, &[]);
                    let out = if json_out { format!("{env}\n") } else { format!("versions: {e}\n") };
                    return Some((1, out, String::new()));
                }
            };
            let payload = match fs::read(&source) {
                Ok(b) => b,
                Err(e) => return Some(emit_err(&format!("restore failed: {e}"), json_out)),
            };
            if let Err(e) = atomic_write_bytes(&target, &payload) {
                return Some(emit_err(&format!("restore failed: {e}"), json_out));
            }

            let provenance = json!({
                "label": label,
                "restored_at": now_utc_iso(),
                "version_created_at": version_created_at,
            });
            let provenance_persisted = update_meta_provenance(&root, Some(&provenance));
            drop(_vlock);
            let _ = bump_vault_state_seq(vault, "versions.restore", &[key.as_str()]);
            let sidecar_impact = build_sidecar_impact_summary(&root, &key, true);
            Some(emit_ok(
                json!({
                    "intent": "versions-restore",
                    "key": key,
                    "label": label,
                    "target_path": target.to_string_lossy(),
                    "provenance": provenance,
                    "provenance_persisted": provenance_persisted,
                    "sidecar_impact": sidecar_impact,
                }),
                json_out,
            ))
        }
        "reset-live" => {
            let (key, _label, json_out) = parse_key_label_flags(argv, 2)?;
            if key.is_empty() {
                return Some(emit_err("reset-live requires --key", json_out));
            }
            let Some(root) = paper_root_for_key(vault, &key) else {
                return Some(emit_err(&format!("unknown paper key: {key}"), json_out));
            };
            if !root.is_dir() {
                return Some(emit_err(&format!("unknown paper key: {key}"), json_out));
            }
            // Canonical fulltext is `exports/fulltext.md` (v2) or root `fulltext.md` (legacy),
            // NEVER `render/fulltext.md` itself.
            let canonical_cand = if root.join("exports").join("fulltext.md").is_file() {
                root.join("exports").join("fulltext.md")
            } else {
                root.join("fulltext.md")
            };
            let target_cand = root.join("render").join("fulltext.md");
            let (Some(canonical_str), Some(target_str)) = (
                safe_artifact_path(&root, &canonical_cand),
                safe_artifact_path(&root, &target_cand),
            ) else {
                return Some(emit_err(&format!("unsafe artifact path for {key}"), json_out));
            };
            let canonical = PathBuf::from(&canonical_str);
            let target = PathBuf::from(&target_str);
            if !canonical.is_file() {
                return Some(emit_err(
                    &format!("canonical fulltext not found for {key}"),
                    json_out,
                ));
            }
            let lock_path = root.join("versions.lock");
            let _vlock = match acquire_advisory_lock(&lock_path, 10_000) {
                Ok(g) => g,
                Err(e) => {
                    let env = pf_err("versions", "LOCK_TIMEOUT", &format!("versions.lock timed out: {e}"), Value::Null, &[]);
                    let out = if json_out { format!("{env}\n") } else { format!("versions: {e}\n") };
                    return Some((1, out, String::new()));
                }
            };
            let payload = match fs::read(&canonical) {
                Ok(b) => b,
                Err(e) => return Some(emit_err(&format!("reset-live failed: {e}"), json_out)),
            };
            if let Err(e) = atomic_write_bytes(&target, &payload) {
                return Some(emit_err(&format!("reset-live failed: {e}"), json_out));
            }
            let provenance_cleared = update_meta_provenance(&root, None);
            drop(_vlock);
            let _ = bump_vault_state_seq(vault, "versions.reset_live", &[key.as_str()]);
            let sidecar_impact = build_sidecar_impact_summary(&root, &key, false);
            Some(emit_ok(
                json!({
                    "intent": "versions-reset-live",
                    "key": key,
                    "source_path": canonical_str,
                    "target_path": target_str,
                    "provenance_cleared": provenance_cleared,
                    "sidecar_impact": sidecar_impact,
                }),
                json_out,
            ))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_temp_vault(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let vault = std::env::temp_dir().join(format!("pf_versions_test_{name}_{nanos}"));
        let _ = fs::remove_dir_all(&vault);
        let ocr = vault.join(".paperforge").join("ocr").join("KEY00001");
        fs::create_dir_all(ocr.join("versions").join("v1")).unwrap();
        fs::create_dir_all(ocr.join("backups")).unwrap();
        fs::create_dir_all(ocr.join("render")).unwrap();
        fs::create_dir_all(ocr.join("raw")).unwrap();
        fs::create_dir_all(ocr.join("derived")).unwrap();
        fs::create_dir_all(ocr.join("exports")).unwrap();

        fs::write(ocr.join("raw").join("raw_document.json"), r#"{"raw":true}"#).unwrap();
        fs::write(ocr.join("derived").join("blocks.structured.jsonl"), "{\"id\":1}\n").unwrap();
        fs::write(ocr.join("exports").join("fulltext.md"), "# Canonical V2\n").unwrap();
        fs::write(ocr.join("render").join("fulltext.md"), "# Live Render\n").unwrap();
        fs::write(ocr.join("versions").join("v1").join("fulltext.md"), "# Version 1\n").unwrap();
        fs::write(
            ocr.join("backups")
                .join("fulltext.pre-rebuild.20260101T120000Z.md"),
            "# Legacy Backup\n",
        )
        .unwrap();
        fs::write(
            ocr.join("versions").join("manifest.json"),
            r#"{"versions":[{"label":"v1","created_at":"2026-01-01T00:00:00Z"}],"current":{"label":"v1"}}"#,
        )
        .unwrap();
        fs::write(ocr.join("meta.json"), r#"{"ocr_status":"done"}"#).unwrap();
        vault
    }

    #[test]
    fn restore_is_display_only_and_updates_provenance() {
        let vault = make_temp_vault("display_only");
        let ocr = vault.join(".paperforge").join("ocr").join("KEY00001");

        let (rc, out, _) = try_handle_versions_cli(
            &vault,
            &[
                "versions".into(),
                "restore".into(),
                "--key".into(),
                "KEY00001".into(),
                "--label".into(),
                "v1".into(),
                "--json".into(),
            ],
        )
        .unwrap();
        assert_eq!(rc, 0, "out={out}");
        let parsed: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["data"]["provenance_persisted"], true);
        assert_eq!(
            fs::read_to_string(ocr.join("render").join("fulltext.md")).unwrap(),
            "# Version 1\n"
        );
        // L4b invariant: raw/ and derived/ MUST remain untouched.
        assert_eq!(
            fs::read_to_string(ocr.join("raw").join("raw_document.json")).unwrap(),
            r#"{"raw":true}"#
        );
        assert_eq!(
            fs::read_to_string(ocr.join("derived").join("blocks.structured.jsonl")).unwrap(),
            "{\"id\":1}\n"
        );
        let meta: Value =
            serde_json::from_str(&fs::read_to_string(ocr.join("meta.json")).unwrap()).unwrap();
        assert_eq!(meta["restore_provenance"]["label"], "v1");

        // Reset live restores from canonical exports/fulltext.md and clears provenance.
        let (rc2, out2, _) = try_handle_versions_cli(
            &vault,
            &[
                "versions".into(),
                "reset-live".into(),
                "--key".into(),
                "KEY00001".into(),
                "--json".into(),
            ],
        )
        .unwrap();
        assert_eq!(rc2, 0, "out2={out2}");
        assert_eq!(
            fs::read_to_string(ocr.join("render").join("fulltext.md")).unwrap(),
            "# Canonical V2\n"
        );
        let meta2: Value =
            serde_json::from_str(&fs::read_to_string(ocr.join("meta.json")).unwrap()).unwrap();
        assert!(meta2.get("restore_provenance").is_none());

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn restore_rejects_path_traversal_and_unknown_label() {
        let vault = make_temp_vault("traversal");
        let (rc_key, out_key, _) = try_handle_versions_cli(
            &vault,
            &[
                "versions".into(),
                "restore".into(),
                "--key".into(),
                "../evil".into(),
                "--label".into(),
                "v1".into(),
                "--json".into(),
            ],
        )
        .unwrap();
        assert_eq!(rc_key, 1);
        assert_eq!(serde_json::from_str::<Value>(&out_key).unwrap()["ok"], false);

        let (rc_lbl, out_lbl, _) = try_handle_versions_cli(
            &vault,
            &[
                "versions".into(),
                "restore".into(),
                "--key".into(),
                "KEY00001".into(),
                "--label".into(),
                "../../secret".into(),
                "--json".into(),
            ],
        )
        .unwrap();
        assert_eq!(rc_lbl, 1);
        assert_eq!(serde_json::from_str::<Value>(&out_lbl).unwrap()["ok"], false);

        let (rc_b, out_b, _) = try_handle_versions_cli(
            &vault,
            &[
                "versions".into(),
                "backups".into(),
                "--key".into(),
                "KEY00001".into(),
                "--json".into(),
            ],
        )
        .unwrap();
        assert_eq!(rc_b, 0);
        let bjson: Value = serde_json::from_str(&out_b).unwrap();
        assert_eq!(bjson["data"]["backups"].as_array().unwrap().len(), 1);
        assert_eq!(
            bjson["data"]["backups"][0]["label"],
            "backup-20260101T120000Z"
        );

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn test_sch002_versions_show_and_restore_report_sidecar_impact_and_drift() {
        let vault = make_temp_vault("sch002_sidecar_impact");
        let ocr = vault.join(".paperforge").join("ocr").join("KEY00001");
        fs::write(
            ocr.join("meta.json"),
            r#"{"ocr_status":"done","pdf_sha256":"new_sha_999"}"#,
        )
        .unwrap();
        let ann_line = json!({
            "op": "add",
            "ann_id": "ann_drift_1",
            "record": {
                "ann_id": "ann_drift_1",
                "page": 2,
                "author": "user",
                "exact_text": "Original result",
                "pdf_sha256": "old_sha_111",
            }
        });
        fs::write(ocr.join("annotations.jsonl"), format!("{ann_line}\n")).unwrap();
        fs::create_dir_all(ocr.join("ai")).unwrap();
        fs::write(
            ocr.join("ai").join("memory-card.json"),
            serde_json::to_vec(&json!({
                "paper_id": "KEY00001",
                "facets": {
                    "overview": {
                        "facet": "overview",
                        "content": "Concise synthesis",
                        "revision": 1,
                        "author": "user",
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let (rc_s, out_s, _) = try_handle_versions_cli(
            &vault,
            &[
                "versions".into(),
                "show".into(),
                "--key".into(),
                "KEY00001".into(),
                "--json".into(),
            ],
        )
        .unwrap();
        assert_eq!(rc_s, 0, "out_s={out_s}");
        let parsed_s: Value = serde_json::from_str(&out_s).unwrap();
        assert_eq!(parsed_s["data"]["sidecar_impact"]["scope"], "display_only");
        assert_eq!(parsed_s["data"]["sidecar_impact"]["annotations"]["total"], 1);
        assert_eq!(parsed_s["data"]["sidecar_impact"]["annotations"]["changed"], 1);
        assert_eq!(parsed_s["data"]["sidecar_impact"]["memory_card_facets"], 1);
        assert_eq!(parsed_s["data"]["sidecar_impact"]["drift_warning"], true);

        let (rc_r, out_r, _) = try_handle_versions_cli(
            &vault,
            &[
                "versions".into(),
                "restore".into(),
                "--key".into(),
                "KEY00001".into(),
                "--label".into(),
                "v1".into(),
                "--json".into(),
            ],
        )
        .unwrap();
        assert_eq!(rc_r, 0, "out_r={out_r}");
        let parsed_r: Value = serde_json::from_str(&out_r).unwrap();
        assert_eq!(parsed_r["data"]["sidecar_impact"]["scope"], "display_only");
        assert_eq!(parsed_r["data"]["sidecar_impact"]["annotations"]["total"], 1);
        assert_eq!(parsed_r["data"]["sidecar_impact"]["annotations"]["changed"], 1);
        assert_eq!(parsed_r["data"]["sidecar_impact"]["memory_card_facets"], 1);
        assert_eq!(parsed_r["data"]["sidecar_impact"]["drift_warning"], true);

        let _ = fs::remove_dir_all(&vault);
    }
}
