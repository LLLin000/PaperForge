//! Native Rust Living Paper Memory Card mutations, append-only reading/project
//! logs, methodology archive writer, and PDF-annotation promotion.
//!
//! Matches the exact JSON contracts, file paths, advisory locks, and SQLite
//! tables used by:
//! - `paperforge/services/memory_card_service.py`
//! - `paperforge/memory/permanent.py`
//! - `paperforge/commands/reading_log.py`
//! - `paperforge/commands/project_log.py`
//! - `paperforge/services/annotations_service.py` (`promote_annotation`)

use crate::board_ops::{load_memory_card_native, resolve_paper_native, resolve_ws_dir};
use crate::config_ops::{load_canonical_config, pf_err, pf_ok, resolve_vault_paths, strip_verbatim_prefix};
use crate::index_ops::{ensure_schema, read_formal_library_envelope};
use crate::mcp::{bump_vault_state_seq, format_unix_iso_utc};
use crate::platform::{acquire_advisory_lock, atomic_write_bytes};
use crate::query_ops::{
    open_readonly_db, replay_active_annotations, resolve_engine_dir, resolve_pdf_for_key,
    sha256_file_hex, table_columns, table_exists,
};
use rusqlite::{params, Connection, OpenFlags};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use unicode_normalization::UnicodeNormalization;

const CANONICAL_FACETS: &[(&str, &str)] = &[
    ("overview", "文章概览"),
    ("idea_logic", "研究思路与逻辑链"),
    ("methods_params", "实验技术与关键参数"),
    ("research_craft", "研究技巧与巧思"),
    ("critique_limits", "硬伤、边界与存疑"),
    ("my_connection", "课题迁移与灵感"),
];

const MAX_FACET_CHARS: usize = 4000;
const MAX_HISTORY_ENTRIES: usize = 100;
const JSONL_LOCK_TIMEOUT_MS: u64 = 10_000;
const DB_WRITE_LOCK_TIMEOUT_MS: u64 = 2_000;

static ID_COUNTER: AtomicU64 = AtomicU64::new(1);

fn utc_now_parts() -> (String, String, String) {
    let dur = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or(Duration::ZERO);
    let base = format_unix_iso_utc(dur.as_secs());
    let micros = dur.subsec_micros();
    let date_iso = base[..10].to_string();
    let date_compact = date_iso.replace('-', "");
    let iso_micros = if let Some(stripped) = base.strip_suffix('Z') {
        format!("{stripped}.{micros:06}+00:00")
    } else {
        base
    };
    (date_compact, date_iso, iso_micros)
}

fn random_hex(tag: &str, bytes_len: usize) -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = ID_COUNTER.fetch_add(1, Ordering::Relaxed);
    let mut h = Sha256::new();
    h.update(nanos.to_le_bytes());
    h.update(std::process::id().to_le_bytes());
    h.update(seq.to_le_bytes());
    h.update(tag.as_bytes());
    let digest = h.finalize();
    let take = bytes_len.min(digest.len());
    let mut out = String::with_capacity(take * 2);
    for b in &digest[..take] {
        use std::fmt::Write as _;
        let _ = write!(out, "{b:02x}");
    }
    out
}

fn sha256_hex_bytes(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    let digest = h.finalize();
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(out, "{b:02x}");
    }
    out
}

fn facet_label(slug: &str) -> String {
    CANONICAL_FACETS
        .iter()
        .find(|(k, _)| *k == slug)
        .map(|(_, v)| (*v).to_string())
        .unwrap_or_else(|| slug.to_string())
}

fn is_valid_custom_facet(slug: &str) -> bool {
    let len = slug.len();
    (2..=32).contains(&len)
        && slug
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

fn normalize_facet_slug(raw: &str) -> Result<String, String> {
    let slug = raw.trim().to_ascii_lowercase().replace('-', "_");
    if CANONICAL_FACETS.iter().any(|(k, _)| *k == slug) || is_valid_custom_facet(&slug) {
        Ok(slug)
    } else {
        Err(format!(
            "Invalid facet '{raw}'; expected one of 6 canonical facets or ^[a-z0-9_]{{2,32}}$"
        ))
    }
}

fn validate_safe_project_name(project: &str) -> Result<String, String> {
    let trimmed = project.trim();
    if trimmed.is_empty() {
        return Err("project must be non-empty".to_string());
    }
    if trimmed.contains('\0')
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains("..")
    {
        return Err(format!("Invalid project name: '{trimmed}'"));
    }
    Ok(trimmed.to_string())
}

fn resolve_resources_dir(vault: &Path) -> PathBuf {
    if let Ok(cfg) = load_canonical_config(vault) {
        let paths = resolve_vault_paths(vault, &cfg.doc);
        if let Some(res) = paths.get("resources").and_then(Value::as_str) {
            return PathBuf::from(res);
        }
    }
    vault.join("Resources")
}

fn resolve_logs_dir(vault: &Path) -> PathBuf {
    resolve_engine_dir(vault).join("logs")
}

fn resolve_db_path(vault: &Path) -> PathBuf {
    resolve_engine_dir(vault)
        .join("indexes")
        .join("paperforge.db")
}

fn vault_paths_map(vault: &Path) -> Map<String, Value> {
    if let Ok(cfg) = load_canonical_config(vault) {
        return resolve_vault_paths(vault, &cfg.doc);
    }
    let clean = strip_verbatim_prefix(&fs::canonicalize(vault).unwrap_or_else(|_| vault.to_path_buf()));
    let engine = resolve_engine_dir(&clean);
    let mut m = Map::new();
    m.insert("vault".into(), Value::String(clean.to_string_lossy().into_owned()));
    m.insert("paperforge".into(), Value::String(engine.to_string_lossy().into_owned()));
    m.insert("ocr".into(), Value::String(engine.join("ocr").to_string_lossy().into_owned()));
    m.insert("resources".into(), Value::String(clean.join("Resources").to_string_lossy().into_owned()));
    m
}

fn append_jsonl_atomic(filepath: &Path, record: &mut Map<String, Value>) -> Result<(), String> {
    if let Some(parent) = filepath.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create log directory {}: {e}", parent.display()))?;
    }
    let lock_path = PathBuf::from(format!("{}.lock", filepath.to_string_lossy()));
    let _guard = acquire_advisory_lock(&lock_path, JSONL_LOCK_TIMEOUT_MS)
        .map_err(|e| format!("Failed to acquire log lock {}: {e}", lock_path.display()))?;
    record
        .entry("schema_version".to_string())
        .or_insert_with(|| json!(1));
    let mut line = serde_json::to_string(&Value::Object(record.clone()))
        .map_err(|e| format!("Failed to serialize JSONL record: {e}"))?;
    line.push('\n');
    let mut file = OpenOptions::new()
        .create(true)
        .read(true)
        .append(true)
        .open(filepath)
        .map_err(|e| format!("Failed to open {}: {e}", filepath.display()))?;
    let len = file
        .metadata()
        .map_err(|e| format!("Failed to stat {}: {e}", filepath.display()))?
        .len();
    if len > 0 {
        use std::io::{Read, Seek, SeekFrom};
        if file.seek(SeekFrom::End(-1)).is_ok() {
            let mut last = [0u8; 1];
            if file.read_exact(&mut last).is_ok() && last[0] != b'\n' && last[0] != b'\r' {
                file.write_all(b"\n")
                    .map_err(|e| format!("Failed to terminate previous line in {}: {e}", filepath.display()))?;
            }
        }
    }
    file.write_all(line.as_bytes())
        .map_err(|e| format!("Failed to write {}: {e}", filepath.display()))?;
    file.flush()
        .map_err(|e| format!("Failed to flush {}: {e}", filepath.display()))?;
    file.sync_all()
        .map_err(|e| format!("Failed to fsync {}: {e}", filepath.display()))?;
    Ok(())
}

fn read_jsonl_lenient(filepath: &Path) -> Vec<Value> {
    let Ok(raw) = fs::read_to_string(filepath) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
            if val.is_object() {
                out.push(val);
            }
        }
    }
    out
}

fn read_records_strict(filepath: &Path, required: &[&str]) -> Result<Vec<Map<String, Value>>, String> {
    if !filepath.exists() {
        return Ok(Vec::new());
    }
    let raw = fs::read_to_string(filepath)
        .map_err(|e| format!("Failed to read {}: {e}", filepath.display()))?;
    let fname = filepath
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("log.jsonl");
    let mut rows = Vec::new();
    let mut seen_ids: HashSet<String> = HashSet::new();
    for (idx, line) in raw.lines().enumerate() {
        let lineno = idx + 1;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let val: Value = serde_json::from_str(trimmed)
            .map_err(|_| format!("Incomplete record read: {fname} line {lineno}"))?;
        let obj = val
            .as_object()
            .ok_or_else(|| format!("Incomplete record: {fname} line {lineno}"))?;
        for req in required {
            match obj.get(*req).and_then(Value::as_str) {
                Some(s) if !s.trim().is_empty() => {}
                _ => return Err(format!("Incomplete record: {fname} line {lineno}")),
            }
        }
        let id = obj.get("id").and_then(Value::as_str).unwrap_or("");
        if !seen_ids.insert(id.to_string()) {
            return Err(format!("Duplicate record identity: {fname} line {lineno}"));
        }
        rows.push(obj.clone());
    }
    Ok(rows)
}

fn load_record_authority(
    vault: &Path,
) -> Result<(Vec<Map<String, Value>>, HashMap<String, Vec<Map<String, Value>>>), String> {
    let logs = resolve_logs_dir(vault);
    let notes = read_records_strict(
        &logs.join("reading-log.jsonl"),
        &["id", "paper_id", "created_at", "excerpt"],
    )?;
    let corrections = read_records_strict(
        &logs.join("correction-log.jsonl"),
        &["id", "paper_id", "created_at", "original_id", "correction"],
    )?;
    let mut identities: HashMap<String, String> = HashMap::new();
    for row in &notes {
        if let (Some(id), Some(pid)) = (
            row.get("id").and_then(Value::as_str),
            row.get("paper_id").and_then(Value::as_str),
        ) {
            identities.insert(id.to_string(), pid.to_string());
        }
    }
    let mut related: HashMap<String, Vec<Map<String, Value>>> = HashMap::new();
    for corr in corrections {
        let target = corr
            .get("original_id")
            .and_then(Value::as_str)
            .unwrap_or("");
        let pid = corr.get("paper_id").and_then(Value::as_str).unwrap_or("");
        if identities.get(target).map(String::as_str) != Some(pid) {
            return Err("Correction history contains a missing or cross-paper target".to_string());
        }
        related.entry(target.to_string()).or_default().push(corr);
    }
    Ok((notes, related))
}

fn canonical_py_json(val: &Value, out: &mut String) {
    match val {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => out.push_str(&n.to_string()),
        Value::String(s) => {
            if let Ok(enc) = serde_json::to_string(s) {
                out.push_str(&enc);
            } else {
                out.push_str("\"\"");
            }
        }
        Value::Array(arr) => {
            out.push('[');
            for (i, item) in arr.iter().enumerate() {
                if i > 0 {
                    out.push_str(", ");
                }
                canonical_py_json(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            out.push('{');
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            for (i, k) in keys.iter().enumerate() {
                if i > 0 {
                    out.push_str(", ");
                }
                if let Ok(enc) = serde_json::to_string(k) {
                    out.push_str(&enc);
                } else {
                    out.push_str("\"\"");
                }
                out.push_str(": ");
                canonical_py_json(&map[*k], out);
            }
            out.push('}');
        }
    }
}

fn compute_source_binding(excerpt: &str, source: &Map<String, Value>) -> String {
    let mut fields = BTreeMap::<&str, Value>::new();
    for key in [
        "anchor",
        "basis",
        "paper_id",
        "path",
        "physical_page",
        "printed_page",
        "sha256",
    ] {
        fields.insert(key, source.get(key).cloned().unwrap_or(Value::Null));
    }
    fields.insert("excerpt", Value::String(excerpt.to_string()));
    let mut map = Map::new();
    for (k, v) in fields {
        map.insert(k.to_string(), v);
    }
    let mut canon = String::new();
    canonical_py_json(&Value::Object(map), &mut canon);
    sha256_hex_bytes(canon.as_bytes())
}

fn normalize_text_nfc_ws(text: &str) -> String {
    let nfc: String = text.nfc().collect();
    nfc.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn validate_source_path(vault: &Path, paper_id: &str, raw_path: &str) -> Result<PathBuf, String> {
    if raw_path.is_empty() || raw_path.contains('\\') {
        return Err("Source must be a vault or Zotero PDF path using / separators".to_string());
    }
    if raw_path.contains("://")
        || raw_path.contains('#')
        || raw_path.contains('?')
        || raw_path.bytes().any(|b| b < 0x20)
        || raw_path.split('/').any(|s| s == "..")
    {
        return Err("URL, traversal and fragment source paths are forbidden".to_string());
    }
    let vault_root =
        strip_verbatim_prefix(&fs::canonicalize(vault).unwrap_or_else(|_| vault.to_path_buf()));
    let paths = vault_paths_map(vault);
    let resolved_opt = resolve_pdf_for_key(&vault_root, &paths, paper_id, raw_path)
        .map_err(|()| "Locator requires Zotero attachment preferences fallback".to_string())?;
    let Some((pdf_abs, _rel, _is_rel, _loc)) = resolved_opt else {
        // Check direct vault-relative PDF if canonical index does not yet list it.
        let p = Path::new(raw_path);
        let candidate = if p.is_absolute() {
            p.to_path_buf()
        } else {
            vault_root.join(raw_path)
        };
        if candidate
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("pdf"))
        {
            if let Ok(canon) = fs::canonicalize(&candidate) {
                let clean = strip_verbatim_prefix(&canon);
                if clean.starts_with(&vault_root) && clean.is_file() {
                    return Ok(clean);
                }
            }
        }
        return Err("Source must remain inside this vault or Zotero directory and identify a PDF".to_string());
    };
    Ok(pdf_abs)
}

fn capture_source(
    vault: &Path,
    paper_id: &str,
    excerpt: &str,
    raw_source: &Map<String, Value>,
) -> Result<Map<String, Value>, String> {
    let raw_path = raw_source
        .get("path")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let basis = raw_source
        .get("basis")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("recorded");
    if !matches!(basis, "recorded" | "user_confirmed" | "exact_text") {
        return Err(format!("Unsupported verification basis: {basis}"));
    }
    let page = raw_source
        .get("physical_page")
        .and_then(Value::as_i64)
        .ok_or_else(|| "Physical page must be a 1-based integer".to_string())?;
    if page < 1 {
        return Err("Physical page must be a 1-based integer".to_string());
    }
    let pdf_path = validate_source_path(vault, paper_id, raw_path)?;
    let digest = sha256_file_hex(&pdf_path);
    if digest.is_empty() {
        return Err(format!("PDF is missing or unreadable: {}", pdf_path.display()));
    }

    let mut out = Map::new();
    out.insert("paper_id".to_string(), json!(paper_id));
    out.insert("path".to_string(), json!(raw_path));
    out.insert("physical_page".to_string(), json!(page));
    if let Some(pp) = raw_source.get("printed_page") {
        out.insert("printed_page".to_string(), pp.clone());
    } else {
        out.insert("printed_page".to_string(), Value::Null);
    }
    out.insert("basis".to_string(), json!(basis));
    let anchor_val = raw_source.get("anchor").cloned().unwrap_or(Value::Null);
    if basis == "exact_text" {
        let anchor_str = anchor_val.as_str().unwrap_or("");
        let norm_anchor = normalize_text_nfc_ws(anchor_str);
        if norm_anchor.is_empty() || norm_anchor != normalize_text_nfc_ws(excerpt) {
            return Err(
                "Exact anchor must equal the record excerpt after NFC/whitespace normalization"
                    .to_string(),
            );
        }
    }
    out.insert("anchor".to_string(), anchor_val);
    out.insert("sha256".to_string(), json!(digest));
    let binding = compute_source_binding(excerpt, &out);
    out.insert("binding".to_string(), json!(binding));

    let status = match basis {
        "user_confirmed" => "confirmed",
        "exact_text" => "recorded", // Full PDF text match requires PyMuPDF; keep honest status.
        _ => "recorded",
    };
    let verification = json!({
        "status": status,
        "basis": basis,
        "evidence": {
            "sha256": digest,
            "physical_page": page,
        }
    });
    out.insert("verification".to_string(), verification);
    Ok(out)
}

fn source_provenance(
    vault: &Path,
    paper_id: &str,
    excerpt: &str,
    source_val: Option<&Value>,
) -> Value {
    let Some(val) = source_val else {
        return json!({ "status": "unknown", "basis": "none" });
    };
    if val.is_null() {
        return json!({ "status": "unknown", "basis": "none" });
    }
    let Some(src) = val.as_object() else {
        return json!({ "status": "invalid", "basis": "none", "reason": "Invalid source object" });
    };
    let basis = src
        .get("basis")
        .and_then(Value::as_str)
        .unwrap_or("recorded");
    if src.get("paper_id").and_then(Value::as_str) != Some(paper_id) {
        return json!({ "status": "invalid", "basis": basis, "reason": "Source paper linkage differs from the record" });
    }
    if !matches!(basis, "recorded" | "user_confirmed" | "exact_text") {
        return json!({ "status": "invalid", "basis": basis, "reason": "Unsupported verification basis" });
    }
    let raw_path = src.get("path").and_then(Value::as_str).unwrap_or("");
    let page = match src.get("physical_page").and_then(Value::as_i64) {
        Some(p) if p >= 1 => p,
        _ => {
            return json!({ "status": "invalid", "basis": basis, "reason": "Physical page must be a 1-based integer" });
        }
    };
    let expected_binding = compute_source_binding(excerpt, src);
    if src.get("binding").and_then(Value::as_str) != Some(expected_binding.as_str()) {
        return json!({
            "status": "changed",
            "basis": basis,
            "reason": "Excerpt or source position changed; recheck required"
        });
    }
    let pdf_path = match validate_source_path(vault, paper_id, raw_path) {
        Ok(p) => p,
        Err(reason) => {
            return json!({ "status": "unavailable", "basis": basis, "reason": reason });
        }
    };
    if !pdf_path.is_file() {
        return json!({ "status": "unavailable", "basis": basis, "reason": "PDF is missing; recheck required" });
    }
    let digest = sha256_file_hex(&pdf_path);
    if digest.is_empty() || src.get("sha256").and_then(Value::as_str) != Some(digest.as_str()) {
        return json!({
            "status": "changed",
            "basis": basis,
            "reason": "PDF hash differs or is unbound; recheck required"
        });
    }
    let status = if basis == "user_confirmed" {
        "confirmed"
    } else {
        "recorded"
    };
    json!({
        "status": status,
        "basis": basis,
        "evidence": {
            "sha256": digest,
            "physical_page": page,
        }
    })
}

// ---------------------------------------------------------------------------
// Living Paper Memory Cards (refine / clear / batch)
// ---------------------------------------------------------------------------

fn resolve_workspace_optional(vault: &Path, paper_key: &str) -> (Option<Value>, Option<PathBuf>) {
    let vault_root =
        strip_verbatim_prefix(&fs::canonicalize(vault).unwrap_or_else(|_| vault.to_path_buf()));
    if let Some((items, _hash, _path)) = read_formal_library_envelope(&vault_root) {
        for it in items {
            if it.get("zotero_key").and_then(Value::as_str) == Some(paper_key) {
                let ws = it
                    .get("paper_root")
                    .and_then(Value::as_str)
                    .and_then(|pr| resolve_ws_dir(&vault_root, pr));
                return (Some(it), ws);
            }
        }
    }
    if let Ok(resolved) = resolve_paper_native(&vault_root, paper_key) {
        if resolved.zotero_key == paper_key {
            return (None, resolved.ws_dir);
        }
    }
    // Check `papers.paper_root` and `workspace_registry` directly in case formal-library.json is absent.
    let db_path = resolve_db_path(&vault_root);
    if let Some(conn) = open_readonly_db(&db_path) {
        if table_exists(&conn, "papers") && table_columns(&conn, "papers").iter().any(|c| c == "paper_root") {
            if let Ok(rel) = conn.query_row(
                "SELECT COALESCE(CAST(paper_root AS TEXT), '') FROM papers WHERE zotero_key = ?1 LIMIT 1",
                [paper_key],
                |r| r.get::<_, String>(0),
            ) {
                if !rel.trim().is_empty() {
                    if let Some(ws) = resolve_ws_dir(&vault_root, rel.trim()) {
                        return (None, Some(ws));
                    }
                }
            }
        }
        if table_exists(&conn, "workspace_registry") {
            if let Ok(rel) = conn.query_row(
                "SELECT workspace_relpath FROM workspace_registry WHERE zotero_key = ?1 LIMIT 1",
                [paper_key],
                |r| r.get::<_, String>(0),
            ) {
                return (None, resolve_ws_dir(&vault_root, &rel));
            }
        }
    }
    (None, None)
}

fn card_file_for_workspace(ws_dir: &Path) -> PathBuf {
    ws_dir.join("ai").join("memory-card.json")
}

fn read_card_json_checked(card_path: &Path) -> Result<Option<Value>, String> {
    let bytes = match fs::read(card_path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => {
            return Err(format!(
                "Failed to read {} (refusing overwrite): {e}",
                card_path.display()
            ));
        }
    };
    let val: Value = serde_json::from_slice(&bytes).map_err(|e| {
        format!(
            "Corrupt memory-card.json at {} (refusing overwrite): {e}",
            card_path.display()
        )
    })?;
    Ok(Some(val))
}

fn read_card_facets_checked(card_path: &Path) -> Result<BTreeMap<String, Value>, String> {
    let mut map = BTreeMap::new();
    let Some(val) = read_card_json_checked(card_path)? else {
        return Ok(map);
    };
    match val.get("facets") {
        Some(Value::Array(arr)) => {
            for entry in arr {
                if let Some(slug) = entry.get("facet").and_then(Value::as_str) {
                    if !slug.is_empty() && entry.is_object() {
                        map.insert(slug.to_string(), entry.clone());
                    }
                }
            }
        }
        Some(Value::Object(obj)) => {
            for (k, v) in obj {
                if v.is_object() {
                    map.insert(k.clone(), v.clone());
                }
            }
        }
        _ => {}
    }
    Ok(map)
}

fn read_card_history_checked(card_path: &Path) -> Result<Vec<Value>, String> {
    let Some(val) = read_card_json_checked(card_path)? else {
        return Ok(Vec::new());
    };
    let Some(arr) = val.get("history").and_then(Value::as_array) else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    for entry in arr {
        let slug = entry
            .get("facet")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let content = entry
            .get("content")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if slug.is_empty() || content.is_empty() {
            continue;
        }
        let label = entry
            .get("label")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| facet_label(slug));
        let rev = entry.get("revision").and_then(Value::as_i64).unwrap_or(1);
        let created_at = entry
            .get("created_at")
            .or_else(|| entry.get("updated_at"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let mut obj = Map::new();
        obj.insert("facet".to_string(), json!(slug));
        obj.insert("label".to_string(), json!(label));
        obj.insert("content".to_string(), json!(content));
        obj.insert("revision".to_string(), json!(rev));
        obj.insert("created_at".to_string(), json!(created_at));
        if let Some(a) = entry
            .get("author")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
        {
            obj.insert("author".to_string(), json!(a));
        }
        if let Some(ck) = entry
            .get("content_kind")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
        {
            obj.insert("content_kind".to_string(), json!(ck));
        }
        out.push(Value::Object(obj));
    }
    Ok(out)
}

#[allow(dead_code)]
fn read_card_facets(card_path: &Path) -> BTreeMap<String, Value> {
    read_card_facets_checked(card_path).unwrap_or_default()
}

#[allow(dead_code)]
fn read_card_history(card_path: &Path) -> Vec<Value> {
    read_card_history_checked(card_path).unwrap_or_default()
}

fn sort_facets_list(raw_facets: &BTreeMap<String, Value>) -> Vec<Value> {
    let mut ordered_keys: Vec<String> = Vec::new();
    for (k, _) in CANONICAL_FACETS {
        if raw_facets.contains_key(*k) {
            ordered_keys.push((*k).to_string());
        }
    }
    for k in raw_facets.keys() {
        if !CANONICAL_FACETS.iter().any(|(c, _)| *c == k.as_str()) {
            ordered_keys.push(k.clone());
        }
    }
    let mut out = Vec::new();
    for k in ordered_keys {
        if let Some(entry) = raw_facets.get(&k) {
            let content = entry
                .get("content")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if content.is_empty() {
                continue;
            }
            let label = entry
                .get("label")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .unwrap_or_else(|| facet_label(&k));
            let rev = entry.get("revision").and_then(Value::as_i64).unwrap_or(1);
            let updated_at = entry.get("updated_at").and_then(Value::as_str).unwrap_or("");
            let mut obj = Map::new();
            obj.insert("facet".to_string(), json!(k));
            obj.insert("label".to_string(), json!(label));
            obj.insert("content".to_string(), json!(content));
            obj.insert("revision".to_string(), json!(rev));
            obj.insert("updated_at".to_string(), json!(updated_at));
            if let Some(a) = entry
                .get("author")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
            {
                obj.insert("author".to_string(), json!(a));
            }
            if let Some(ck) = entry
                .get("content_kind")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
            {
                obj.insert("content_kind".to_string(), json!(ck));
            }
            out.push(Value::Object(obj));
        }
    }
    out
}

fn facets_object_from_sorted(sorted: &[Value]) -> Value {
    let mut obj = Map::new();
    for f in sorted {
        if let Some(slug) = f.get("facet").and_then(Value::as_str) {
            obj.insert(slug.to_string(), f.clone());
        }
    }
    Value::Object(obj)
}

fn write_json_atomic(path: &Path, payload: &Value) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create directory {}: {e}", parent.display()))?;
    }
    let bytes = serde_json::to_vec_pretty(payload)
        .map_err(|e| format!("Failed to serialize JSON: {e}"))?;
    atomic_write_bytes(path, &bytes)
        .map_err(|e| format!("Failed to write {}: {e}", path.display()))
}

fn open_rw_db(db_path: &Path) -> Result<Connection, String> {
    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("Failed to open {}: {e}", db_path.display()))?;
    let _ = conn.busy_timeout(Duration::from_millis(DB_WRITE_LOCK_TIMEOUT_MS));
    let _ = conn.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;");
    ensure_schema(&conn).map_err(|e| format!("Schema sync failed: {e}"))?;
    Ok(conn)
}

#[allow(dead_code)]
fn refine_memory_facet_native(
    vault: &Path,
    paper_key: &str,
    facet: &str,
    content: &str,
) -> Result<Value, String> {
    refine_memory_facet_with_author(vault, paper_key, facet, content, "user")
}

pub(crate) fn refine_memory_facet_with_author(
    vault: &Path,
    paper_key: &str,
    facet: &str,
    content: &str,
    author: &str,
) -> Result<Value, String> {
    let norm_author = if author.trim().is_empty() {
        "user"
    } else {
        author.trim()
    };
    let content_kind = if norm_author.eq_ignore_ascii_case("user") {
        "human_synthesis"
    } else {
        "ai_synthesis"
    };
    let key = paper_key.trim();
    if key.is_empty() {
        return Err("paper_key is required".to_string());
    }
    let slug = normalize_facet_slug(facet)?;
    let cleaned = content.trim();
    if cleaned.is_empty() {
        return Err("content must be non-empty".to_string());
    }
    if cleaned.chars().count() > MAX_FACET_CHARS {
        return Err(format!(
            "content exceeds {MAX_FACET_CHARS} chars; keep memory facets concise"
        ));
    }

    let vault_root =
        strip_verbatim_prefix(&fs::canonicalize(vault).unwrap_or_else(|_| vault.to_path_buf()));
    let (item_opt, ws_dir_opt) = resolve_workspace_optional(&vault_root, key);
    let (_d_compact, _d_iso, now) = utc_now_parts();

    let db_path = resolve_db_path(&vault_root);
    let mut in_db = false;
    if db_path.is_file() {
        if let Some(conn) = open_readonly_db(&db_path) {
            if table_exists(&conn, "papers") {
                in_db = conn
                    .query_row("SELECT 1 FROM papers WHERE zotero_key = ?1", [key], |_| Ok(()))
                    .is_ok();
            }
        }
    }

    if ws_dir_opt.is_none() && item_opt.is_none() && !in_db {
        return Err(format!("Unknown paper key: {key}"));
    }

    let record: Value;
    let revision: i64;
    if let Some(ref ws) = ws_dir_opt {
        let card_path = card_file_for_workspace(ws);
        if let Some(parent) = card_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create memory card dir: {e}"))?;
        }
        let lock_path = PathBuf::from(format!("{}.lock", card_path.to_string_lossy()));
        let _card_lock = acquire_advisory_lock(&lock_path, JSONL_LOCK_TIMEOUT_MS)
            .map_err(|e| format!("Failed to acquire memory-card.json.lock: {e}"))?;
        let mut current_map = read_card_facets_checked(&card_path)?;
        let mut history = read_card_history_checked(&card_path)?;
        let prev_rev = current_map
            .get(&slug)
            .and_then(|v| v.get("revision"))
            .and_then(Value::as_i64)
            .unwrap_or(0);
        revision = prev_rev + 1;
        let label = facet_label(&slug);
        record = json!({
            "facet": slug,
            "label": label,
            "content": cleaned,
            "revision": revision,
            "updated_at": now,
            "author": norm_author,
            "content_kind": content_kind,
        });
        current_map.insert(slug.clone(), record.clone());
        let sorted = sort_facets_list(&current_map);
        history.push(json!({
            "facet": slug,
            "label": label,
            "content": cleaned,
            "revision": revision,
            "created_at": now,
            "author": norm_author,
            "content_kind": content_kind,
        }));
        if history.len() > MAX_HISTORY_ENTRIES {
            let skip = history.len() - MAX_HISTORY_ENTRIES;
            history = history.split_off(skip);
        }
        let payload = json!({
            "paper_id": key,
            "updated_at": now,
            "facets": facets_object_from_sorted(&sorted),
            "history": history,
        });
        write_json_atomic(&card_path, &payload)?;
    } else {
        let mut current_map = BTreeMap::new();
        if in_db {
            if let Some(conn) = open_readonly_db(&db_path) {
                if table_exists(&conn, "paper_memory_cards") {
                    if let Ok(mut st) = conn.prepare(
                        "SELECT facet, COALESCE(content,''), COALESCE(revision,1), COALESCE(updated_at,'') \
                         FROM paper_memory_cards WHERE zotero_key = ?1",
                    ) {
                        if let Ok(rows) = st.query_map([key], |r| {
                            Ok((
                                r.get::<_, String>(0)?,
                                r.get::<_, String>(1)?,
                                r.get::<_, i64>(2)?,
                                r.get::<_, String>(3)?,
                            ))
                        }) {
                            for row in rows.flatten() {
                                let (f_slug, f_content, f_rev, f_upd) = row;
                                current_map.insert(
                                    f_slug.clone(),
                                    json!({
                                        "facet": f_slug,
                                        "label": facet_label(&f_slug),
                                        "content": f_content,
                                        "revision": f_rev,
                                        "updated_at": f_upd,
                                    }),
                                );
                            }
                        }
                    }
                }
            }
        }
        let prev_rev = current_map
            .get(&slug)
            .and_then(|v| v.get("revision"))
            .and_then(Value::as_i64)
            .unwrap_or(0);
        revision = prev_rev + 1;
        let label = facet_label(&slug);
        record = json!({
            "facet": slug,
            "label": label,
            "content": cleaned,
            "revision": revision,
            "updated_at": now,
            "author": norm_author,
            "content_kind": content_kind,
        });
    }

    let mut sqlite_warn: Option<String> = None;
    if db_path.is_file() {
        let lock_path = PathBuf::from(format!("{}.write.lock", db_path.to_string_lossy()));
        match acquire_advisory_lock(&lock_path, DB_WRITE_LOCK_TIMEOUT_MS) {
            Ok(_guard) => match open_rw_db(&db_path) {
                Ok(conn) => {
                    let paper_exists = conn
                        .query_row("SELECT 1 FROM papers WHERE zotero_key = ?1", [key], |_| Ok(()))
                        .is_ok();
                    if paper_exists {
                        if let Err(e) = conn.execute(
                            "INSERT OR REPLACE INTO paper_memory_cards (zotero_key, facet, content, revision, updated_at) \
                             VALUES (?1, ?2, ?3, ?4, ?5)",
                            params![key, slug, cleaned, revision, now],
                        ) {
                            sqlite_warn = Some(format!("Failed to upsert paper_memory_cards: {e}"));
                        } else if let Err(e) = conn.execute(
                            "INSERT INTO paper_memory_history (zotero_key, facet, content, revision, created_at) \
                             VALUES (?1, ?2, ?3, ?4, ?5)",
                            params![key, slug, cleaned, revision, now],
                        ) {
                            sqlite_warn = Some(format!("Failed to insert paper_memory_history: {e}"));
                        }
                    }
                }
                Err(e) => sqlite_warn = Some(e),
            },
            Err(_) => {
                sqlite_warn = Some(
                    "Database is busy (paperforge.db.write.lock timed out); sidecar memory-card.json was saved safely."
                        .to_string(),
                );
            }
        }
    }

    let _ = bump_vault_state_seq(&vault_root, "memory_card.refine", &[key]);
    let conn_ro = open_readonly_db(&db_path);
    let card = load_memory_card_native(ws_dir_opt.as_deref(), conn_ro.as_ref(), key);
    let mut out = json!({
        "paper_id": key,
        "updated": record,
        "card": card,
    });
    if let (Some(w), Some(obj)) = (sqlite_warn, out.as_object_mut()) {
        obj.insert("sqlite_sync_warning".to_string(), Value::String(w));
    }
    Ok(out)
}

fn clear_memory_facet_native(vault: &Path, paper_key: &str, facet: &str) -> Result<Value, String> {
    let key = paper_key.trim();
    if key.is_empty() {
        return Err("paper_key is required".to_string());
    }
    let slug = if facet.trim().is_empty() {
        String::new()
    } else {
        normalize_facet_slug(facet)?
    };
    let vault_root =
        strip_verbatim_prefix(&fs::canonicalize(vault).unwrap_or_else(|_| vault.to_path_buf()));
    let (_item, ws_dir_opt) = resolve_workspace_optional(&vault_root, key);
    let (_d_compact, _d_iso, now) = utc_now_parts();
    let mut removed: usize = 0;

    if let Some(ref ws) = ws_dir_opt {
        let card_path = card_file_for_workspace(ws);
        if let Some(parent) = card_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create memory card dir: {e}"))?;
        }
        let lock_path = PathBuf::from(format!("{}.lock", card_path.to_string_lossy()));
        let _card_lock = acquire_advisory_lock(&lock_path, JSONL_LOCK_TIMEOUT_MS)
            .map_err(|e| format!("Failed to acquire memory-card.json.lock: {e}"))?;
        let mut current_map = read_card_facets_checked(&card_path)?;
        let history = read_card_history_checked(&card_path)?;
        if slug.is_empty() {
            removed += current_map.len();
            current_map.clear();
        } else if current_map.remove(&slug).is_some() {
            removed += 1;
        }
        let sorted = sort_facets_list(&current_map);
        let mut payload = Map::new();
        payload.insert("paper_id".to_string(), json!(key));
        payload.insert("updated_at".to_string(), json!(now));
        payload.insert("facets".to_string(), facets_object_from_sorted(&sorted));
        if !history.is_empty() {
            payload.insert("history".to_string(), Value::Array(history));
        }
        write_json_atomic(&card_path, &Value::Object(payload))?;
    }

    let db_path = resolve_db_path(&vault_root);
    if db_path.is_file() {
        let lock_path = PathBuf::from(format!("{}.write.lock", db_path.to_string_lossy()));
        let _guard = acquire_advisory_lock(&lock_path, DB_WRITE_LOCK_TIMEOUT_MS)
            .map_err(|e| format!("Database is busy: {e}"))?;
        let conn = open_rw_db(&db_path)?;
        let db_removed = if slug.is_empty() {
            conn.execute("DELETE FROM paper_memory_cards WHERE zotero_key = ?1", [key])
        } else {
            conn.execute(
                "DELETE FROM paper_memory_cards WHERE zotero_key = ?1 AND facet = ?2",
                params![key, slug],
            )
        }
        .map_err(|e| format!("Failed to clear paper_memory_cards: {e}"))?;
        if db_removed > removed {
            removed = db_removed;
        }
    }

    let _ = bump_vault_state_seq(&vault_root, "memory_card.clear", &[key]);
    Ok(json!({
        "paper_id": key,
        "facet": slug,
        "removed": removed,
    }))
}

/// Batch refine multiple cognitive facets of a Living Paper Memory Card.
/// Designed for `mcp.rs::paperforge_memory_refine`.
pub fn refine_memory_card_batch(
    vault: &Path,
    paper_key: &str,
    items: &[(String, String)],
) -> Result<Value, String> {
    refine_memory_card_batch_with_author(vault, paper_key, items, "agent")
}

/// Batch refine multiple cognitive facets with explicit write attribution (`author`).
pub fn refine_memory_card_batch_with_author(
    vault: &Path,
    paper_key: &str,
    items: &[(String, String)],
    author: &str,
) -> Result<Value, String> {
    let key = paper_key.trim();
    if key.is_empty() {
        return Err("`paper_key` is required.".to_string());
    }
    if items.is_empty() {
        return Err("At least one (facet, content) item is required.".to_string());
    }
    let mut updated_facets = Vec::with_capacity(items.len());
    let mut last_data = Value::Null;
    for (facet, content) in items {
        match refine_memory_facet_with_author(vault, key, facet, content, author) {
            Ok(data) => {
                let norm = data
                    .get("updated")
                    .and_then(|u| u.get("facet"))
                    .and_then(Value::as_str)
                    .unwrap_or(facet.as_str())
                    .to_string();
                updated_facets.push(norm);
                last_data = data;
            }
            Err(msg) => {
                return Err(format!(
                    "memory-card refine failed for facet '{facet}' (updated {} before error): {msg}",
                    updated_facets.len()
                ));
            }
        }
    }
    Ok(json!({
        "paper_key": key,
        "updated_facets": updated_facets,
        "count": updated_facets.len(),
        "card": last_data,
    }))
}

/// Native CLI fast-path for `memory-card refine` and `memory-card clear` (`--json`).
pub fn try_handle_memory_card_mutation_cli(
    vault: &Path,
    argv: &[String],
    stdin_text: Option<&str>,
) -> Option<(i32, String, String)> {
    if argv.first().map(String::as_str) != Some("memory-card") {
        return None;
    }
    let verb = argv.get(1).map(String::as_str)?;
    if !matches!(verb, "refine" | "clear") {
        return None;
    }
    let json_mode = argv.iter().any(|a| a == "--json");
    if !json_mode {
        return None;
    }

    let mut facet = String::new();
    let mut content = String::new();
    let mut input_arg = String::new();
    let mut author = String::new();
    let mut pos: Vec<String> = Vec::new();
    let mut after_dd = false;
    let mut i = 2usize;
    while i < argv.len() {
        let a = argv[i].as_str();
        if !after_dd && a == "--" {
            after_dd = true;
            i += 1;
            continue;
        }
        if !after_dd {
            if a == "--json" {
                i += 1;
                continue;
            }
            if a == "--facet" {
                facet = argv.get(i + 1).cloned().unwrap_or_default();
                i += 2;
                continue;
            }
            if let Some(v) = a.strip_prefix("--facet=") {
                facet = v.to_string();
                i += 1;
                continue;
            }
            if a == "--content" {
                content = argv.get(i + 1).cloned().unwrap_or_default();
                i += 2;
                continue;
            }
            if let Some(v) = a.strip_prefix("--content=") {
                content = v.to_string();
                i += 1;
                continue;
            }
            if a == "--input" {
                input_arg = argv.get(i + 1).cloned().unwrap_or_default();
                i += 2;
                continue;
            }
            if let Some(v) = a.strip_prefix("--input=") {
                input_arg = v.to_string();
                i += 1;
                continue;
            }
            if a == "--author" {
                author = argv.get(i + 1).cloned().unwrap_or_default();
                i += 2;
                continue;
            }
            if let Some(v) = a.strip_prefix("--author=") {
                author = v.to_string();
                i += 1;
                continue;
            }
            if a.starts_with('-') {
                return None;
            }
        }
        pos.push(a.to_string());
        i += 1;
    }

    let paper_key = pos.first().map(String::as_str).unwrap_or("").trim();
    if paper_key.is_empty() {
        let err = pf_err(
            "memory-card",
            "VALIDATION_ERROR",
            "paper key is required",
            json!({}),
            &[],
        );
        return Some((1, format!("{err}\n"), String::new()));
    }

    if verb == "clear" {
        return match clear_memory_facet_native(vault, paper_key, &facet) {
            Ok(data) => Some((0, format!("{}\n", pf_ok("memory-card", data)), String::new())),
            Err(msg) => {
                let err = pf_err("memory-card", "VALIDATION_ERROR", &msg, json!({}), &[]);
                Some((1, format!("{err}\n"), String::new()))
            }
        };
    }

    // verb == "refine"
    if !input_arg.is_empty() {
        let raw_opt = if input_arg == "-" {
            stdin_text.map(String::from)
        } else {
            fs::read_to_string(&input_arg).ok()
        };
        let Some(raw) = raw_opt else {
            let msg = if input_arg == "-" {
                "stdin input was not provided for --input -".to_string()
            } else {
                format!("Failed to read --input file: {input_arg}")
            };
            let err = pf_err("memory-card", "VALIDATION_ERROR", &msg, json!({}), &[]);
            return Some((1, format!("{err}\n"), String::new()));
        };
        let trimmed = raw.trim_start_matches('\u{feff}').trim();
        let mut parsed_obj = false;
        if trimmed.starts_with('{') {
            if let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(trimmed) {
                if obj.contains_key("facet") || obj.contains_key("content") {
                    parsed_obj = true;
                    if facet.is_empty() {
                        if let Some(f) = obj.get("facet").and_then(Value::as_str) {
                            facet = f.trim().to_string();
                        }
                    }
                    if content.is_empty() {
                        if let Some(c) = obj.get("content").and_then(Value::as_str) {
                            content = c.trim().to_string();
                        }
                    }
                }
            }
        }
        if !parsed_obj && content.is_empty() {
            content = trimmed.to_string();
        }
    }

    if facet.trim().is_empty() {
        let err = pf_err(
            "memory-card",
            "VALIDATION_ERROR",
            "--facet is required (pass --facet or JSON {facet, content} via --input)",
            json!({}),
            &[],
        );
        return Some((1, format!("{err}\n"), String::new()));
    }
    if content.trim().is_empty() {
        let err = pf_err(
            "memory-card",
            "VALIDATION_ERROR",
            "--content is required (pass --content or --input <path|->)",
            json!({}),
            &[],
        );
        return Some((1, format!("{err}\n"), String::new()));
    }

    let effective_author = if author.trim().is_empty() {
        "user"
    } else {
        author.trim()
    };
    match refine_memory_facet_with_author(vault, paper_key, &facet, &content, effective_author) {
        Ok(data) => Some((0, format!("{}\n", pf_ok("memory-card", data)), String::new())),
        Err(msg) => {
            let err = pf_err("memory-card", "VALIDATION_ERROR", &msg, json!({}), &[]);
            Some((1, format!("{err}\n"), String::new()))
        }
    }
}

// ---------------------------------------------------------------------------
// Reading Log / Project Log / Methodology Archive
// ---------------------------------------------------------------------------

fn parse_tags_value(val: Option<&Value>) -> Vec<String> {
    match val {
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .collect(),
        Some(Value::String(s)) => s
            .split(',')
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .map(String::from)
            .collect(),
        _ => Vec::new(),
    }
}

fn project_reading_record(
    vault: &Path,
    row: &Map<String, Value>,
    history: &[Map<String, Value>],
) -> Value {
    let mut out = row.clone();
    for field in ["excerpt", "usage", "note", "context", "section"] {
        if !out.contains_key(field) {
            out.insert(field.to_string(), json!(""));
        }
    }
    let verified = row.get("verified").cloned().unwrap_or(json!(false));
    out.insert("verified".to_string(), verified);
    out.insert(
        "record_status".to_string(),
        json!(if history.is_empty() {
            "active"
        } else {
            "corrected"
        }),
    );
    let mut sorted_hist: Vec<Map<String, Value>> = history.to_vec();
    sorted_hist.sort_by(|a, b| {
        let ta = a.get("created_at").and_then(Value::as_str).unwrap_or("");
        let tb = b.get("created_at").and_then(Value::as_str).unwrap_or("");
        ta.cmp(tb).then_with(|| {
            a.get("id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .cmp(b.get("id").and_then(Value::as_str).unwrap_or(""))
        })
    });
    out.insert(
        "corrections".to_string(),
        Value::Array(sorted_hist.into_iter().map(Value::Object).collect()),
    );
    let pid = row.get("paper_id").and_then(Value::as_str).unwrap_or("");
    let excerpt = row.get("excerpt").and_then(Value::as_str).unwrap_or("");
    let prov = source_provenance(vault, pid, excerpt, row.get("source"));
    out.insert("provenance".to_string(), prov);
    Value::Object(out)
}

fn render_reading_log_md(vault: &Path, project: &str) -> Result<Option<PathBuf>, String> {
    let (notes, related) = load_record_authority(vault)?;
    let mut projected: Vec<Value> = notes
        .iter()
        .map(|n| {
            let id = n.get("id").and_then(Value::as_str).unwrap_or("");
            let hist = related.get(id).map(Vec::as_slice).unwrap_or(&[]);
            project_reading_record(vault, n, hist)
        })
        .collect();
    if !project.is_empty() {
        let safe_proj = validate_safe_project_name(project)?;
        projected.retain(|n| n.get("project").and_then(Value::as_str) == Some(safe_proj.as_str()));
    }
    if projected.is_empty() {
        return Ok(None);
    }

    let mut grouped: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    for entry in &projected {
        let pid = entry
            .get("paper_id")
            .and_then(Value::as_str)
            .unwrap_or("unknown")
            .to_string();
        grouped.entry(pid).or_default().push(entry.clone());
    }

    let (_d_compact, today_iso, _now) = utc_now_parts();
    let heading = if project.is_empty() {
        "Reading Log — All Projects".to_string()
    } else {
        format!("Reading Log — {project}")
    };
    let mut lines: Vec<String> = Vec::new();
    lines.push(format!("# {heading}\n"));
    lines.push(format!(
        "*Generated: {today_iso} | Total entries: {}*\n",
        projected.len()
    ));

    for (pid, mut entries) in grouped {
        entries.sort_by(|a, b| {
            let sa = a.get("section").and_then(Value::as_str).unwrap_or("");
            let sb = b.get("section").and_then(Value::as_str).unwrap_or("");
            sa.cmp(sb)
                .then_with(|| {
                    a.get("created_at")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .cmp(b.get("created_at").and_then(Value::as_str).unwrap_or(""))
                })
                .then_with(|| {
                    a.get("id")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .cmp(b.get("id").and_then(Value::as_str).unwrap_or(""))
                })
        });
        lines.push(format!("## {pid}\n"));
        for e in entries {
            let section = e
                .get("section")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or("Untitled");
            let excerpt = e.get("excerpt").and_then(Value::as_str).unwrap_or("");
            lines.push(format!("### {section}"));
            lines.push(format!("> {excerpt}"));
            let ctx = e.get("context").and_then(Value::as_str).unwrap_or("");
            if !ctx.is_empty() {
                lines.push(">".to_string());
                lines.push(format!("> {ctx}"));
            }
            lines.push(String::new());
            let usage = e.get("usage").and_then(Value::as_str).unwrap_or("");
            if !usage.is_empty() {
                lines.push(format!("- **Usage:** {usage}"));
            }
            let note = e.get("note").and_then(Value::as_str).unwrap_or("");
            if !note.is_empty() {
                lines.push(format!("- **Note:** {note}"));
            }
            if let Some(tags) = e.get("tags").and_then(Value::as_array) {
                let tag_strs: Vec<&str> = tags.iter().filter_map(Value::as_str).collect();
                if !tag_strs.is_empty() {
                    lines.push(format!("- **Tags:** {}", tag_strs.join(", ")));
                }
            }
            let rec_status = e
                .get("record_status")
                .and_then(Value::as_str)
                .unwrap_or("active");
            let p_status = e
                .get("provenance")
                .and_then(|p| p.get("status"))
                .and_then(Value::as_str)
                .unwrap_or("unknown");
            let p_basis = e
                .get("provenance")
                .and_then(|p| p.get("basis"))
                .and_then(Value::as_str)
                .unwrap_or("none");
            lines.push(format!(
                "- **Status:** {rec_status} (verification: {p_status}/{p_basis})"
            ));
            if let Some(corrs) = e.get("corrections").and_then(Value::as_array) {
                if !corrs.is_empty() {
                    lines.push(format!(
                        "- **Corrections:** {} (see correction history)",
                        corrs.len()
                    ));
                }
            }
            lines.push(String::new());
        }
        lines.push("---\n".to_string());
    }

    let output_path = if !project.is_empty() {
        let safe_proj = validate_safe_project_name(project)?;
        let out_dir = resolve_resources_dir(vault).join("Projects").join(safe_proj);
        fs::create_dir_all(&out_dir)
            .map_err(|e| format!("Failed to create {}: {e}", out_dir.display()))?;
        // Never overwrite human/agent narrative reading-log.md.
        out_dir.join("reading-log.index.md")
    } else {
        let out_dir = resolve_logs_dir(vault).join("rendered");
        fs::create_dir_all(&out_dir)
            .map_err(|e| format!("Failed to create {}: {e}", out_dir.display()))?;
        out_dir.join("reading-log.md")
    };
    atomic_write_bytes(&output_path, lines.join("\n").as_bytes())
        .map_err(|e| format!("Failed to write {}: {e}", output_path.display()))?;
    Ok(Some(output_path))
}

fn sync_reading_log_row_sqlite(vault: &Path, entry: &Map<String, Value>) -> Result<(), String> {
    let db_path = resolve_db_path(vault);
    if !db_path.is_file() {
        return Ok(());
    }
    let lock_path = PathBuf::from(format!("{}.write.lock", db_path.to_string_lossy()));
    let _guard = acquire_advisory_lock(&lock_path, DB_WRITE_LOCK_TIMEOUT_MS)
        .map_err(|e| format!("paperforge.db.write.lock timed out: {e}"))?;
    let conn = open_rw_db(&db_path)?;
    if !table_exists(&conn, "reading_log") {
        return Ok(());
    }
    let paper_id = entry.get("paper_id").and_then(Value::as_str).unwrap_or("");
    let has_paper = conn
        .query_row("SELECT 1 FROM papers WHERE zotero_key = ?1 LIMIT 1", [paper_id], |_| Ok(()))
        .is_ok();
    if !has_paper {
        return Ok(());
    }
    let tags_json = serde_json::to_string(entry.get("tags").unwrap_or(&json!([])))
        .unwrap_or_else(|_| "[]".to_string());
    let verified_int: i64 = if entry.get("verified").and_then(Value::as_bool).unwrap_or(false) {
        1
    } else {
        0
    };
    conn.execute(
        "INSERT OR REPLACE INTO reading_log (
            id, paper_id, project, section, excerpt, context, usage, note,
            tags_json, created_at, agent, verified
        ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
        params![
            entry.get("id").and_then(Value::as_str).unwrap_or(""),
            paper_id,
            entry.get("project").and_then(Value::as_str).unwrap_or(""),
            entry.get("section").and_then(Value::as_str).unwrap_or(""),
            entry.get("excerpt").and_then(Value::as_str).unwrap_or(""),
            entry.get("context").and_then(Value::as_str).unwrap_or(""),
            entry.get("usage").and_then(Value::as_str).unwrap_or(""),
            entry.get("note").and_then(Value::as_str).unwrap_or(""),
            tags_json,
            entry.get("created_at").and_then(Value::as_str).unwrap_or(""),
            entry.get("agent").and_then(Value::as_str).unwrap_or(""),
            verified_int,
        ],
    )
    .map_err(|e| format!("Failed to upsert reading_log row: {e}"))?;
    Ok(())
}

fn sync_project_log_row_sqlite(vault: &Path, record: &Map<String, Value>) -> Result<(), String> {
    let db_path = resolve_db_path(vault);
    if !db_path.is_file() {
        return Ok(());
    }
    let lock_path = PathBuf::from(format!("{}.write.lock", db_path.to_string_lossy()));
    let _guard = acquire_advisory_lock(&lock_path, DB_WRITE_LOCK_TIMEOUT_MS)
        .map_err(|e| format!("paperforge.db.write.lock timed out: {e}"))?;
    let conn = open_rw_db(&db_path)?;
    if !table_exists(&conn, "project_log") {
        return Ok(());
    }
    let enc = |k: &str| {
        serde_json::to_string(record.get(k).unwrap_or(&json!([])))
            .unwrap_or_else(|_| "[]".to_string())
    };
    conn.execute(
        "INSERT OR REPLACE INTO project_log (
            id, project, date, type, title, decisions_json, detours_json,
            reusable_json, todos_json, related_papers_json, tags_json, created_at, agent
        ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
        params![
            record.get("id").and_then(Value::as_str).unwrap_or(""),
            record.get("project").and_then(Value::as_str).unwrap_or(""),
            record.get("date").and_then(Value::as_str).unwrap_or(""),
            record.get("type").and_then(Value::as_str).unwrap_or(""),
            record.get("title").and_then(Value::as_str).unwrap_or(""),
            enc("decisions"),
            enc("detours"),
            enc("reusable"),
            enc("todos"),
            enc("related_papers"),
            enc("tags"),
            record.get("created_at").and_then(Value::as_str).unwrap_or(""),
            record.get("agent").and_then(Value::as_str).unwrap_or(""),
        ],
    )
    .map_err(|e| format!("Failed to upsert project_log row: {e}"))?;
    Ok(())
}

/// Append one schema-stamped reading note to `<engine>/logs/reading-log.jsonl`
/// atomically under lock, deduplicated on `(paper_id, excerpt)` (READ-005),
/// mirrored to SQLite `reading_log`, and bumping `.state-seq.json`.
/// If `project` is set, updates `<resources>/Projects/<proj>/reading-log.index.md`
/// (NEVER overwrites `reading-log.md`).
pub fn append_reading_note_native(vault: &Path, params: &Value) -> Result<Value, String> {
    let obj = params
        .as_object()
        .ok_or_else(|| "params must be a JSON object".to_string())?;
    let paper_id = obj
        .get("paper_id")
        .or_else(|| obj.get("paper_key"))
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if paper_id.is_empty() {
        return Err("paper_id is required".to_string());
    }
    let excerpt = obj
        .get("excerpt")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if excerpt.trim().is_empty() {
        return Err("excerpt is required".to_string());
    }
    let section = obj
        .get("section")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let usage = obj
        .get("usage")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let context = obj
        .get("context")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let note = obj
        .get("note")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let project_raw = obj
        .get("project")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let project = if project_raw.is_empty() {
        String::new()
    } else {
        validate_safe_project_name(project_raw)?
    };
    let tags = parse_tags_value(obj.get("tags"));
    let agent = obj
        .get("agent")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();

    let filepath = resolve_logs_dir(vault).join("reading-log.jsonl");
    let norm_excerpt = excerpt.trim();
    if filepath.is_file() {
        for existing in read_jsonl_lenient(&filepath) {
            if existing.get("supersedes").is_some() {
                continue;
            }
            let ex_pid = existing.get("paper_id").and_then(Value::as_str).unwrap_or("");
            let ex_exc = existing
                .get("excerpt")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if ex_pid == paper_id && ex_exc == norm_excerpt {
                let existing_id = existing
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let mut dup_prov = json!({ "status": "unknown", "basis": "none" });
                if let Some(v) = existing
                    .get("source")
                    .and_then(|s| s.get("verification"))
                {
                    dup_prov = v.clone();
                }
                return Ok(json!({
                    "ok": true,
                    "written": false,
                    "duplicate": true,
                    "id": existing_id,
                    "path": filepath.to_string_lossy().into_owned(),
                    "provenance": dup_prov,
                }));
            }
        }
    }

    let (date_compact, _date_iso, now) = utc_now_parts();
    let entry_id = format!("rln_{date_compact}_{}", random_hex("rln", 4));

    let mut entry = Map::new();
    entry.insert("id".to_string(), json!(entry_id));
    entry.insert("created_at".to_string(), json!(now));
    entry.insert("paper_id".to_string(), json!(paper_id));
    entry.insert("section".to_string(), json!(section));
    entry.insert("excerpt".to_string(), json!(excerpt));
    entry.insert("usage".to_string(), json!(usage));
    entry.insert("context".to_string(), json!(context));
    entry.insert("note".to_string(), json!(note));
    entry.insert("project".to_string(), json!(project));
    entry.insert("tags".to_string(), json!(tags));
    entry.insert("agent".to_string(), json!(agent));
    entry.insert("verified".to_string(), json!(false));

    let mut provenance = json!({ "status": "unknown", "basis": "none" });
    if let Some(src_val) = obj.get("source").filter(|v| !v.is_null()) {
        let src_obj = src_val
            .as_object()
            .ok_or_else(|| "source must be a JSON object".to_string())?;
        let captured = capture_source(vault, paper_id, &excerpt, src_obj)?;
        if let Some(v) = captured.get("verification") {
            provenance = v.clone();
        }
        entry.insert("source".to_string(), Value::Object(captured));
    }

    append_jsonl_atomic(&filepath, &mut entry)?;
    let sqlite_warn = sync_reading_log_row_sqlite(vault, &entry).err();

    if !project.is_empty() {
        let _ = render_reading_log_md(vault, &project);
    }
    let _ = bump_vault_state_seq(vault, "reading_log.write", &[paper_id]);

    let mut out = json!({
        "ok": true,
        "written": true,
        "id": entry_id,
        "path": filepath.to_string_lossy().into_owned(),
        "provenance": provenance,
    });
    if let (Some(w), Some(o)) = (sqlite_warn, out.as_object_mut()) {
        o.insert("sqlite_sync_warning".to_string(), Value::String(w));
    }
    Ok(out)
}

fn render_project_log_md(vault: &Path, project: &str) -> Result<Option<PathBuf>, String> {
    let safe_proj = validate_safe_project_name(project)?;
    let filepath = resolve_logs_dir(vault).join("project-log.jsonl");
    let mut entries: Vec<Value> = read_jsonl_lenient(&filepath)
        .into_iter()
        .filter(|e| e.get("project").and_then(Value::as_str) == Some(safe_proj.as_str()))
        .collect();
    if entries.is_empty() {
        return Ok(None);
    }
    entries.sort_by(|a, b| {
        let ta = a.get("created_at").and_then(Value::as_str).unwrap_or("");
        let tb = b.get("created_at").and_then(Value::as_str).unwrap_or("");
        tb.cmp(ta)
    });

    let mut lines: Vec<String> = Vec::new();
    lines.push(format!("# Project Log — {safe_proj}"));
    lines.push(String::new());
    lines.push("> Auto-generated from project-log.jsonl. Do not edit manually.".to_string());
    lines.push(String::new());

    for entry in &entries {
        let date = entry.get("date").and_then(Value::as_str).unwrap_or("");
        let title = entry
            .get("title")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or("(untitled)");
        let typ = entry.get("type").and_then(Value::as_str).unwrap_or("");
        lines.push(format!("## {date} — {title}"));
        lines.push(format!("**Type:** {typ}"));
        lines.push(String::new());

        if let Some(decisions) = entry.get("decisions").and_then(Value::as_array) {
            if !decisions.is_empty() {
                lines.push("### Core Decisions".to_string());
                for d in decisions {
                    lines.push(format!("- {}", d.as_str().unwrap_or_default()));
                }
                lines.push(String::new());
            }
        }
        if let Some(detours) = entry.get("detours").and_then(Value::as_array) {
            if !detours.is_empty() {
                lines.push("### Detours & Corrections".to_string());
                for dt in detours {
                    if let Some(obj) = dt.as_object() {
                        lines.push(format!(
                            "- **Wrong:** {}",
                            obj.get("wrong").and_then(Value::as_str).unwrap_or("")
                        ));
                        lines.push(format!(
                            "  **Correction:** {}",
                            obj.get("correction").and_then(Value::as_str).unwrap_or("")
                        ));
                        lines.push(format!(
                            "  **Resolution:** {}",
                            obj.get("resolution").and_then(Value::as_str).unwrap_or("")
                        ));
                    } else {
                        lines.push(format!("- {}", dt.as_str().unwrap_or_default()));
                    }
                }
                lines.push(String::new());
            }
        }
        if let Some(reusable) = entry.get("reusable").and_then(Value::as_array) {
            if !reusable.is_empty() {
                lines.push("### Reusable Methods".to_string());
                for r in reusable {
                    lines.push(format!("- {}", r.as_str().unwrap_or_default()));
                }
                lines.push(String::new());
            }
        }
        if let Some(todos) = entry.get("todos").and_then(Value::as_array) {
            if !todos.is_empty() {
                lines.push("### Todos".to_string());
                for t in todos {
                    let done = t.get("done").and_then(Value::as_bool).unwrap_or(false);
                    let mark = if done { "x" } else { " " };
                    let content = t.get("content").and_then(Value::as_str).unwrap_or("");
                    lines.push(format!("- [{mark}] {content}"));
                }
                lines.push(String::new());
            }
        }
        if let Some(tags) = entry.get("tags").and_then(Value::as_array) {
            let tag_strs: Vec<&str> = tags.iter().filter_map(Value::as_str).collect();
            if !tag_strs.is_empty() {
                lines.push(format!("**Tags:** {}", tag_strs.join(", ")));
            }
        }
        lines.push("---".to_string());
        lines.push(String::new());
    }

    let out_dir = resolve_resources_dir(vault).join("Projects").join(safe_proj);
    fs::create_dir_all(&out_dir)
        .map_err(|e| format!("Failed to create {}: {e}", out_dir.display()))?;
    let out_path = out_dir.join("project-log.md");
    atomic_write_bytes(&out_path, lines.join("\n").as_bytes())
        .map_err(|e| format!("Failed to write {}: {e}", out_path.display()))?;
    Ok(Some(out_path))
}

/// Append one entry to `<engine>/logs/project-log.jsonl`, mirror into SQLite
/// `project_log`, bump `.state-seq.json`, and render `<resources>/Projects/<proj>/project-log.md`.
pub fn append_project_log_native(vault: &Path, params: &Value) -> Result<Value, String> {
    let obj = params
        .as_object()
        .ok_or_else(|| "params must be a JSON object".to_string())?;
    let project_raw = obj
        .get("project")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let project = validate_safe_project_name(project_raw)?;

    let (date_compact, date_iso, now) = utc_now_parts();
    let entry_id = format!("plog_{date_compact}_{}", random_hex("plog", 4));

    let mut record = Map::new();
    record.insert("id".to_string(), json!(entry_id));
    record.insert("created_at".to_string(), json!(now));
    record.insert("project".to_string(), json!(project));
    record.insert(
        "date".to_string(),
        obj.get("date")
            .filter(|v| v.as_str().is_some_and(|s| !s.is_empty()))
            .cloned()
            .unwrap_or_else(|| json!(date_iso)),
    );
    record.insert(
        "type".to_string(),
        obj.get("type").cloned().unwrap_or_else(|| json!("")),
    );
    record.insert(
        "title".to_string(),
        obj.get("title").cloned().unwrap_or_else(|| json!("")),
    );
    for arr_key in [
        "decisions",
        "detours",
        "reusable",
        "todos",
        "related_papers",
        "tags",
    ] {
        record.insert(
            arr_key.to_string(),
            obj.get(arr_key).cloned().unwrap_or_else(|| json!([])),
        );
    }
    record.insert(
        "agent".to_string(),
        obj.get("agent").cloned().unwrap_or_else(|| json!("")),
    );

    let filepath = resolve_logs_dir(vault).join("project-log.jsonl");
    append_jsonl_atomic(&filepath, &mut record)?;
    let sqlite_warn = sync_project_log_row_sqlite(vault, &record).err();
    let _ = render_project_log_md(vault, &project)?;
    let _ = bump_vault_state_seq(vault, "project_log.write", &[]);

    let mut out = json!({
        "ok": true,
        "id": entry_id,
        "path": filepath.to_string_lossy().into_owned(),
    });
    if let (Some(w), Some(o)) = (sqlite_warn, out.as_object_mut()) {
        o.insert("sqlite_sync_warning".to_string(), Value::String(w));
    }
    Ok(out)
}

fn slugify_ascii(input: &str, allow_underscore: bool) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in input.trim().to_ascii_lowercase().chars() {
        let keep = ch.is_ascii_alphanumeric() || (allow_underscore && ch == '_');
        if keep {
            out.push(ch);
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
    }
    let trim_chars: &[char] = if allow_underscore {
        &['-', '_']
    } else {
        &['-']
    };
    out.trim_matches(trim_chars).to_string()
}

/// Write a reusable methodology card to `<engine>/methodology/archive/<slug>.md`
/// and bump vault state sequence (`"methodology.write"`).
pub fn write_methodology_native(vault: &Path, params: &Value) -> Result<Value, String> {
    let obj = params
        .as_object()
        .ok_or_else(|| "params must be a JSON object".to_string())?;
    let title = obj
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let content = obj
        .get("content")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if title.is_empty() {
        return Err("methodology card requires non-empty 'title'".to_string());
    }
    if content.is_empty() {
        return Err("methodology card requires non-empty 'content'".to_string());
    }

    let (date_compact, _date_iso, _now) = utc_now_parts();
    let raw_id = obj
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let mut slug = if !raw_id.is_empty() {
        slugify_ascii(raw_id, true)
    } else {
        slugify_ascii(title, false)
    };
    if slug.is_empty() {
        slug = format!("method-{date_compact}-{}", random_hex("method", 3));
    }

    let use_when = obj
        .get("use_when")
        .or_else(|| obj.get("description"))
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let project = obj
        .get("project")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let tags = parse_tags_value(obj.get("tags"));
    let tags_json = serde_json::to_string(&tags).unwrap_or_else(|_| "[]".to_string());

    let archive_dir = resolve_engine_dir(vault).join("methodology").join("archive");
    fs::create_dir_all(&archive_dir)
        .map_err(|e| format!("Failed to create {}: {e}", archive_dir.display()))?;
    let out_path = archive_dir.join(format!("{slug}.md"));

    let mut lines = vec![
        "---".to_string(),
        format!("id: {slug}"),
        format!("tags: {tags_json}"),
        format!("source_project: {project}"),
        "status: active".to_string(),
        "---".to_string(),
        String::new(),
        format!("# {title}"),
        String::new(),
    ];
    if !use_when.is_empty() {
        lines.push("## Use when".to_string());
        lines.push(use_when.to_string());
        lines.push(String::new());
    }
    lines.push(content.to_string());
    lines.push(String::new());

    atomic_write_bytes(&out_path, lines.join("\n").as_bytes())
        .map_err(|e| format!("Failed to write {}: {e}", out_path.display()))?;
    let _ = bump_vault_state_seq(vault, "methodology.write", &[]);

    Ok(json!({
        "written": true,
        "id": slug,
        "title": title,
        "path": out_path.to_string_lossy().into_owned(),
    }))
}

/// Promote one active PDF annotation from `<ws>/annotations.jsonl` into
/// `<engine>/logs/reading-log.jsonl` with `agent="pdf-annotator"` and recorded
/// PDF provenance.
pub fn promote_annotation_native(
    vault: &Path,
    paper_key: &str,
    ann_id: &str,
    usage: Option<&str>,
    project: Option<&str>,
) -> Result<Value, String> {
    let key = paper_key.trim();
    let aid = ann_id.trim();
    if key.is_empty() {
        return Err("paper_key is required".to_string());
    }
    if aid.is_empty() {
        return Err("ann_id is required".to_string());
    }

    let vault_root =
        strip_verbatim_prefix(&fs::canonicalize(vault).unwrap_or_else(|_| vault.to_path_buf()));
    let (item_opt, ws_opt) = resolve_workspace_optional(&vault_root, key);
    let ws_dir = ws_opt.ok_or_else(|| format!("Workspace not found for paper: {key}"))?;
    let active = replay_active_annotations(&ws_dir, "");
    let ann = active
        .into_iter()
        .find(|a| a.get("ann_id").and_then(Value::as_str) == Some(aid))
        .ok_or_else(|| format!("Annotation not found: {aid}"))?;

    let page = ann.get("page").and_then(Value::as_i64).unwrap_or(1).max(1);
    let embed_link = ann
        .get("embed_wikilink")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let comment = ann
        .get("comment")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let exact_text = ann
        .get("exact_text")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let excerpt = if !exact_text.is_empty() {
        exact_text.to_string()
    } else if !comment.is_empty() {
        comment.to_string()
    } else {
        let label = if embed_link.is_empty() { aid } else { embed_link };
        format!("Area annotation on page {page} ({label})")
    };
    let section_raw = ann
        .get("section_path")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let section = if !section_raw.is_empty() {
        section_raw.to_string()
    } else {
        format!("Page {page}")
    };

    let raw_pdf_locator = item_opt
        .as_ref()
        .and_then(|it| it.get("pdf_path"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let paths = vault_paths_map(&vault_root);
    let src_locator = match resolve_pdf_for_key(&vault_root, &paths, key, &raw_pdf_locator) {
        Ok(Some((pdf_abs, rel, is_rel, _raw))) => {
            if is_rel && !rel.is_empty() {
                rel.replace('\\', "/")
            } else {
                pdf_abs.to_string_lossy().replace('\\', "/")
            }
        }
        _ => raw_pdf_locator
            .trim()
            .trim_start_matches("[[")
            .trim_end_matches("]]")
            .replace('\\', "/"),
    };

    let mut params = Map::new();
    params.insert("paper_id".to_string(), json!(key));
    params.insert("section".to_string(), json!(section));
    params.insert("excerpt".to_string(), json!(excerpt));
    params.insert("usage".to_string(), json!(usage.unwrap_or("evidence")));
    params.insert("context".to_string(), json!(embed_link));
    params.insert("note".to_string(), json!(comment));
    params.insert("project".to_string(), json!(project.unwrap_or("")));
    params.insert(
        "tags".to_string(),
        ann.get("tags").cloned().unwrap_or_else(|| json!([])),
    );
    params.insert("agent".to_string(), json!("pdf-annotator"));
    if !src_locator.is_empty() {
        params.insert(
            "source".to_string(),
            json!({
                "path": src_locator,
                "physical_page": page,
                "basis": "recorded",
            }),
        );
    }

    let res = append_reading_note_native(&vault_root, &Value::Object(params))?;
    Ok(json!({
        "promoted": true,
        "ann_id": aid,
        "paper_id": key,
        "reading_log_id": res.get("id").cloned().unwrap_or(json!("")),
        "provenance": res.get("provenance").cloned().unwrap_or(json!({})),
    }))
}

fn validate_reading_log_md(filepath: &Path) -> Value {
    if !filepath.exists() {
        return json!({
            "ok": false,
            "file": filepath.to_string_lossy().into_owned(),
            "errors": [{"line": 0, "field": "file", "message": "File not found"}],
            "papers_found": 0,
            "entries_found": 0,
        });
    }
    let Ok(content) = fs::read_to_string(filepath) else {
        return json!({
            "ok": false,
            "file": filepath.to_string_lossy().into_owned(),
            "errors": [{"line": 0, "field": "file", "message": "File unreadable"}],
            "papers_found": 0,
            "entries_found": 0,
        });
    };

    let mut papers_found = 0usize;
    let mut entries_found = 0usize;
    let mut errors: Vec<Value> = Vec::new();
    let mut in_paper = false;
    let mut current_section: Option<String> = None;
    let mut has_info = false;
    let mut has_use = false;

    let flush_section = |ln: usize,
                         current_section: &mut Option<String>,
                         has_info: &mut bool,
                         has_use: &mut bool,
                         entries_found: &mut usize,
                         errors: &mut Vec<Value>| {
        if let Some(sec) = current_section.take() {
            if !*has_info {
                errors.push(json!({
                    "line": ln,
                    "field": "entry.info",
                    "message": format!("Missing **Info:** in section '{sec}'"),
                }));
            }
            if !*has_use {
                errors.push(json!({
                    "line": ln,
                    "field": "entry.use",
                    "message": format!("Missing **Use:** in section '{sec}'"),
                }));
            }
            *entries_found += 1;
        }
        *has_info = false;
        *has_use = false;
    };

    for (idx, line) in content.lines().enumerate() {
        let ln = idx + 1;
        let stripped = line.trim();
        if stripped.is_empty() {
            continue;
        }
        if let Some(rest) = stripped.strip_prefix("## ") {
            let key_part = rest.split_whitespace().next().unwrap_or("");
            if key_part.len() == 8
                && key_part
                    .bytes()
                    .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
                && rest.contains('\u{2014}')
            {
                flush_section(
                    ln,
                    &mut current_section,
                    &mut has_info,
                    &mut has_use,
                    &mut entries_found,
                    &mut errors,
                );
                in_paper = true;
                papers_found += 1;
                continue;
            }
        }
        if let Some(sec) = stripped.strip_prefix("### ") {
            if in_paper {
                flush_section(
                    ln,
                    &mut current_section,
                    &mut has_info,
                    &mut has_use,
                    &mut entries_found,
                    &mut errors,
                );
                current_section = Some(sec.trim().to_string());
                continue;
            }
        }
        if !in_paper || current_section.is_none() {
            continue;
        }
        if stripped.starts_with("**Info:**") || stripped.starts_with("**信息:**") {
            let val = stripped
                .split_once(":**")
                .map(|(_, r)| r.trim().trim_matches('"').trim_matches(['\u{201c}', '\u{201d}']))
                .unwrap_or("");
            if !val.is_empty() {
                has_info = true;
            }
        } else if stripped.starts_with("**Use:**") || stripped.starts_with("**用途:**") {
            let val = stripped
                .split_once(":**")
                .map(|(_, r)| r.trim().trim_matches('"').trim_matches(['\u{201c}', '\u{201d}']))
                .unwrap_or("");
            if !val.is_empty() {
                has_use = true;
            }
        }
    }
    flush_section(
        content.lines().count() + 1,
        &mut current_section,
        &mut has_info,
        &mut has_use,
        &mut entries_found,
        &mut errors,
    );
    let ok = errors.is_empty();
    json!({
        "ok": ok,
        "file": filepath.to_string_lossy().into_owned(),
        "errors": errors,
        "papers_found": papers_found,
        "entries_found": entries_found,
    })
}

fn order_records_desc(rows: &mut [Map<String, Value>]) {
    rows.sort_by(|a, b| {
        let ta = a.get("created_at").and_then(Value::as_str).unwrap_or("");
        let tb = b.get("created_at").and_then(Value::as_str).unwrap_or("");
        tb.cmp(ta).then_with(|| {
            a.get("id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .cmp(b.get("id").and_then(Value::as_str).unwrap_or(""))
        })
    });
}

fn search_reading_records(
    vault: &Path,
    query: &str,
    limit: usize,
    paper_id: Option<&str>,
    include_history: bool,
) -> Result<Value, String> {
    let q = query.trim();
    let tokens: Vec<String> = q.to_lowercase().split_whitespace().map(String::from).collect();
    if tokens.is_empty() {
        return Err("Search query must not be blank".to_string());
    }
    if !(1..=100).contains(&limit) {
        return Err("Search limit must be between 1 and 100".to_string());
    }
    let (notes, related) = load_record_authority(vault)?;
    let fields = ["excerpt", "usage", "note", "context", "section"];
    let mut matches: Vec<Value> = Vec::new();
    for row in &notes {
        let pid = row.get("paper_id").and_then(Value::as_str).unwrap_or("");
        if let Some(filter_pid) = paper_id {
            if pid != filter_pid {
                continue;
            }
        }
        let id = row.get("id").and_then(Value::as_str).unwrap_or("");
        let hist = related.get(id).map(Vec::as_slice).unwrap_or(&[]);
        if !hist.is_empty() && !include_history {
            continue;
        }
        let lowered: Vec<(&str, String)> = fields
            .iter()
            .map(|f| {
                let s = row
                    .get(*f)
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_lowercase();
                (*f, s)
            })
            .collect();
        if !tokens
            .iter()
            .all(|tok| lowered.iter().any(|(_, v)| v.contains(tok.as_str())))
        {
            continue;
        }
        let mut projected = project_reading_record(vault, row, hist);
        let matched_fields: Vec<&str> = lowered
            .iter()
            .filter(|(_, v)| tokens.iter().any(|tok| v.contains(tok.as_str())))
            .map(|(f, _)| *f)
            .collect();
        if let Some(obj) = projected.as_object_mut() {
            obj.insert("matched_fields".to_string(), json!(matched_fields));
        }
        matches.push(projected);
    }
    matches.sort_by(|a, b| {
        let ta = a.get("created_at").and_then(Value::as_str).unwrap_or("");
        let tb = b.get("created_at").and_then(Value::as_str).unwrap_or("");
        tb.cmp(ta).then_with(|| {
            a.get("id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .cmp(b.get("id").and_then(Value::as_str).unwrap_or(""))
        })
    });
    matches.truncate(limit);
    Ok(json!({
        "query": q,
        "matches": matches,
        "count": matches.len(),
        "freshness": { "authority": "jsonl", "mode": "read_on_query" },
    }))
}

fn lookup_reading_notes(vault: &Path, key: &str) -> Result<Value, String> {
    let (notes, related) = load_record_authority(vault)?;
    let mut scoped: Vec<Map<String, Value>> = notes
        .into_iter()
        .filter(|n| n.get("paper_id").and_then(Value::as_str) == Some(key))
        .collect();
    order_records_desc(&mut scoped);

    let mut title = String::new();
    let db_path = resolve_db_path(vault);
    if let Some(conn) = open_readonly_db(&db_path) {
        if table_exists(&conn, "papers") {
            if let Ok(t) = conn.query_row(
                "SELECT COALESCE(title, '') FROM papers WHERE zotero_key = ?1",
                [key],
                |r| r.get::<_, String>(0),
            ) {
                title = t;
            }
        }
    }

    let entries: Vec<Value> = scoped
        .iter()
        .map(|n| {
            let id = n.get("id").and_then(Value::as_str).unwrap_or("");
            let hist = related.get(id).map(Vec::as_slice).unwrap_or(&[]);
            project_reading_record(vault, n, hist)
        })
        .collect();
    Ok(json!({
        "ok": true,
        "zotero_key": key,
        "title": title,
        "entries": entries,
        "count": entries.len(),
    }))
}

fn export_reading_notes(vault: &Path, since: &str, limit: usize) -> Result<Value, String> {
    let (mut notes, related) = load_record_authority(vault)?;
    order_records_desc(&mut notes);
    if !since.is_empty() {
        notes.retain(|n| n.get("created_at").and_then(Value::as_str).unwrap_or("") >= since);
    }
    notes.truncate(limit);

    let mut meta_map: HashMap<String, (String, String, String, String)> = HashMap::new();
    let db_path = resolve_db_path(vault);
    if let Some(conn) = open_readonly_db(&db_path) {
        if table_exists(&conn, "papers") {
            let mut ids: Vec<String> = notes
                .iter()
                .filter_map(|n| n.get("paper_id").and_then(Value::as_str).map(String::from))
                .collect();
            ids.sort();
            ids.dedup();
            for pid in ids {
                if let Ok(row) = conn.query_row(
                    "SELECT COALESCE(citation_key,''), COALESCE(title,''), COALESCE(year,''), COALESCE(first_author,'') \
                     FROM papers WHERE zotero_key = ?1",
                    [pid.as_str()],
                    |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, String>(3)?,
                        ))
                    },
                ) {
                    meta_map.insert(pid, row);
                }
            }
        }
    }

    let out_notes: Vec<Value> = notes
        .iter()
        .map(|n| {
            let id = n.get("id").and_then(Value::as_str).unwrap_or("");
            let hist = related.get(id).map(Vec::as_slice).unwrap_or(&[]);
            let mut projected = project_reading_record(vault, n, hist);
            let pid = n.get("paper_id").and_then(Value::as_str).unwrap_or("");
            let (ck, title, year, author) = meta_map
                .get(pid)
                .cloned()
                .unwrap_or_else(|| (pid.to_string(), String::new(), String::new(), String::new()));
            if let Some(obj) = projected.as_object_mut() {
                obj.insert("citation_key".to_string(), json!(ck));
                obj.insert("title".to_string(), json!(title));
                obj.insert("year".to_string(), json!(year));
                obj.insert("first_author".to_string(), json!(author));
            }
            projected
        })
        .collect();
    Ok(json!({ "notes": out_notes, "count": out_notes.len() }))
}

fn read_input_json_object(input_arg: &str, payload_str: &str) -> Result<Map<String, Value>, String> {
    let raw = if !input_arg.is_empty() {
        if input_arg == "-" {
            return Err("--input - is not supported without stdin payload".to_string());
        }
        fs::read_to_string(input_arg)
            .map_err(|e| format!("Failed to read --input {input_arg}: {e}"))?
    } else if !payload_str.is_empty() {
        payload_str.to_string()
    } else {
        return Err("--payload or --input <path|-> is required".to_string());
    };
    let parsed: Value = serde_json::from_str(raw.trim_start_matches('\u{feff}'))
        .map_err(|e| format!("Invalid JSON: {e}"))?;
    parsed
        .as_object()
        .cloned()
        .ok_or_else(|| "JSON payload must be an object".to_string())
}

fn correct_reading_record_native(
    vault: &Path,
    record_id: &str,
    paper_filter: Option<&str>,
    correction: &str,
    reason: &str,
) -> Result<Value, String> {
    let target_id = record_id.trim();
    if target_id.is_empty() {
        return Err("record id is required for --correct".to_string());
    }
    let corr_text = correction.trim();
    if corr_text.is_empty() {
        return Err("--correction text is required".to_string());
    }
    let reason_text = reason.trim();
    let filepath = resolve_logs_dir(vault).join("reading-log.jsonl");
    let existing = read_jsonl_lenient(&filepath);
    let orig = existing
        .iter()
        .find(|e| {
            let id_ok = e.get("id").and_then(Value::as_str) == Some(target_id);
            let paper_ok = paper_filter
                .filter(|s| !s.trim().is_empty())
                .is_none_or(|p| e.get("paper_id").and_then(Value::as_str) == Some(p.trim()));
            id_ok && paper_ok
        })
        .cloned();
    let paper_id = orig
        .as_ref()
        .and_then(|o| o.get("paper_id").and_then(Value::as_str))
        .or_else(|| paper_filter.filter(|s| !s.trim().is_empty()))
        .unwrap_or("")
        .to_string();
    if orig.is_none() && paper_id.is_empty() {
        return Err(format!("Reading record not found: {target_id}"));
    }

    let (date_compact, _date_iso, now) = utc_now_parts();
    let new_id = format!("rln_{date_compact}_{}", random_hex("rlc", 4));
    let mut entry = Map::new();
    entry.insert("id".to_string(), json!(new_id));
    entry.insert("created_at".to_string(), json!(now));
    entry.insert("paper_id".to_string(), json!(paper_id));
    entry.insert("supersedes".to_string(), json!(target_id));
    entry.insert(
        "section".to_string(),
        orig.as_ref()
            .and_then(|o| o.get("section").cloned())
            .unwrap_or_else(|| json!("")),
    );
    entry.insert("excerpt".to_string(), json!(corr_text));
    entry.insert(
        "usage".to_string(),
        orig.as_ref()
            .and_then(|o| o.get("usage").cloned())
            .unwrap_or_else(|| json!("correction")),
    );
    entry.insert(
        "context".to_string(),
        orig.as_ref()
            .and_then(|o| o.get("context").cloned())
            .unwrap_or_else(|| json!("")),
    );
    entry.insert("note".to_string(), json!(reason_text));
    entry.insert("correction".to_string(), json!(corr_text));
    entry.insert("reason".to_string(), json!(reason_text));
    entry.insert(
        "project".to_string(),
        orig.as_ref()
            .and_then(|o| o.get("project").cloned())
            .unwrap_or_else(|| json!("")),
    );
    entry.insert(
        "tags".to_string(),
        orig.as_ref()
            .and_then(|o| o.get("tags").cloned())
            .unwrap_or_else(|| json!(["correction"])),
    );
    entry.insert("agent".to_string(), json!("user"));
    entry.insert("verified".to_string(), json!(false));
    if let Some(src) = orig.as_ref().and_then(|o| o.get("source")) {
        entry.insert("source".to_string(), src.clone());
    }

    append_jsonl_atomic(&filepath, &mut entry)?;
    let sqlite_warn = sync_reading_log_row_sqlite(vault, &entry).err();
    let project_str = entry
        .get("project")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if !project_str.is_empty() {
        let _ = render_reading_log_md(vault, &project_str);
    }
    let _ = bump_vault_state_seq(vault, "reading_log.correct", &[paper_id.as_str()]);

    let mut out = json!({
        "ok": true,
        "jsonl_id": new_id,
        "id": new_id,
        "supersedes": target_id,
        "paper_id": paper_id,
        "correction": corr_text,
        "reason": reason_text,
        "path": filepath.to_string_lossy().into_owned(),
    });
    if let (Some(w), Some(o)) = (sqlite_warn, out.as_object_mut()) {
        o.insert("sqlite_sync_warning".to_string(), Value::String(w));
    }
    Ok(out)
}

fn source_check_reading_record_native(
    vault: &Path,
    record_id: &str,
    paper_filter: Option<&str>,
) -> Result<Value, String> {
    let target_id = record_id.trim();
    if target_id.is_empty() {
        return Err("record id is required for --source-check".to_string());
    }
    let filepath = resolve_logs_dir(vault).join("reading-log.jsonl");
    let existing = read_jsonl_lenient(&filepath);
    let rec = existing
        .into_iter()
        .find(|e| {
            let id_ok = e.get("id").and_then(Value::as_str) == Some(target_id);
            let paper_ok = paper_filter
                .filter(|s| !s.trim().is_empty())
                .is_none_or(|p| e.get("paper_id").and_then(Value::as_str) == Some(p.trim()));
            id_ok && paper_ok
        })
        .ok_or_else(|| format!("Reading record not found: {target_id}"))?;

    let mut out_obj = rec
        .get("source")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let stored_sha = out_obj
        .get("file_sha256")
        .or_else(|| out_obj.get("pdf_sha256"))
        .or_else(|| out_obj.get("sha256"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let rel_or_abs = out_obj
        .get("pdf_path")
        .or_else(|| out_obj.get("path"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let mut status = out_obj
        .get("verification")
        .and_then(|v| v.get("status"))
        .and_then(Value::as_str)
        .unwrap_or("unknown")
        .to_string();
    let mut basis = out_obj
        .get("verification")
        .and_then(|v| v.get("basis"))
        .and_then(Value::as_str)
        .unwrap_or("none")
        .to_string();

    if !rel_or_abs.is_empty() {
        let p = Path::new(&rel_or_abs);
        let cand = if p.is_absolute() {
            p.to_path_buf()
        } else {
            vault.join(rel_or_abs.replace('\\', "/"))
        };
        if cand.is_file() {
            if !stored_sha.is_empty() {
                let cur_sha = crate::query_ops::sha256_file_hex(&cand);
                if !cur_sha.is_empty() {
                    if cur_sha == stored_sha {
                        status = "verified".to_string();
                        basis = "sha256_match".to_string();
                    } else {
                        status = "changed".to_string();
                        basis = "sha256_mismatch".to_string();
                    }
                }
            } else if status == "unknown" {
                status = "verified".to_string();
                basis = "file_exists".to_string();
            }
        } else if !stored_sha.is_empty() || status != "unknown" {
            status = "changed".to_string();
            basis = "source_missing".to_string();
        }
    }

    let prov = json!({
        "status": status,
        "basis": basis,
    });
    out_obj.insert("id".to_string(), json!(target_id));
    if let Some(pid) = rec.get("paper_id") {
        out_obj.entry("paper_id".to_string()).or_insert_with(|| pid.clone());
    }
    out_obj.insert("provenance".to_string(), prov);
    Ok(Value::Object(out_obj))
}

fn handle_reading_log_cli(vault: &Path, argv: &[String]) -> Option<(i32, String, String)> {
    let json_mode = argv.iter().any(|a| a == "--json");
    if !json_mode {
        return None;
    }
    let mut write_paper: Option<String> = None;
    let mut input_arg = String::new();
    let mut section = String::new();
    let mut excerpt = String::new();
    let mut usage = String::new();
    let mut context = String::new();
    let mut note = String::new();
    let mut project = String::new();
    let mut tags: Option<String> = None;
    let mut source_json: Option<String> = None;
    let mut search_query: Option<String> = None;
    let mut paper_filter: Option<String> = None;
    let mut include_history = false;
    let mut lookup_key: Option<String> = None;
    let mut validate_path: Option<String> = None;
    let mut correct_id: Option<String> = None;
    let mut correction_text = String::new();
    let mut reason_text = String::new();
    let mut source_check_id: Option<String> = None;
    let mut do_render = false;
    let mut since = String::new();
    let mut limit: Option<usize> = None;

    let mut i = 1usize;
    while i < argv.len() {
        let a = argv[i].as_str();
        match a {
            "--json" => {
                i += 1;
            }
            "--include-history" => {
                include_history = true;
                i += 1;
            }
            "--render" => {
                do_render = true;
                i += 1;
            }
            "--write" => {
                write_paper = Some(argv.get(i + 1).cloned().unwrap_or_default());
                i += 2;
            }
            "--input" => {
                input_arg = argv.get(i + 1).cloned().unwrap_or_default();
                i += 2;
            }
            "--section" => {
                section = argv.get(i + 1).cloned().unwrap_or_default();
                i += 2;
            }
            "--excerpt" => {
                excerpt = argv.get(i + 1).cloned().unwrap_or_default();
                i += 2;
            }
            "--usage" => {
                usage = argv.get(i + 1).cloned().unwrap_or_default();
                i += 2;
            }
            "--context" => {
                context = argv.get(i + 1).cloned().unwrap_or_default();
                i += 2;
            }
            "--note" => {
                note = argv.get(i + 1).cloned().unwrap_or_default();
                i += 2;
            }
            "--project" => {
                project = argv.get(i + 1).cloned().unwrap_or_default();
                i += 2;
            }
            "--tags" => {
                tags = Some(argv.get(i + 1).cloned().unwrap_or_default());
                i += 2;
            }
            "--source-json" => {
                source_json = Some(argv.get(i + 1).cloned().unwrap_or_default());
                i += 2;
            }
            "--search" => {
                search_query = Some(argv.get(i + 1).cloned().unwrap_or_default());
                i += 2;
            }
            "--paper" => {
                paper_filter = Some(argv.get(i + 1).cloned().unwrap_or_default());
                i += 2;
            }
            "--lookup" => {
                lookup_key = Some(argv.get(i + 1).cloned().unwrap_or_default());
                i += 2;
            }
            "--validate" => {
                validate_path = Some(argv.get(i + 1).cloned().unwrap_or_default());
                i += 2;
            }
            "--correct" => {
                correct_id = Some(argv.get(i + 1).cloned().unwrap_or_default());
                i += 2;
            }
            "--correction" => {
                correction_text = argv.get(i + 1).cloned().unwrap_or_default();
                i += 2;
            }
            "--reason" => {
                reason_text = argv.get(i + 1).cloned().unwrap_or_default();
                i += 2;
            }
            "--source-check" => {
                source_check_id = Some(argv.get(i + 1).cloned().unwrap_or_default());
                i += 2;
            }
            "--since" => {
                since = argv.get(i + 1).cloned().unwrap_or_default();
                i += 2;
            }
            "--limit" => {
                limit = argv.get(i + 1).and_then(|v| v.parse::<usize>().ok());
                i += 2;
            }
            "--import" | "--output" => {
                return None;
            }
            _ if a.starts_with("--") => {
                if let Some((flag, val)) = a.split_once('=') {
                    match flag {
                        "--write" => write_paper = Some(val.to_string()),
                        "--input" => input_arg = val.to_string(),
                        "--section" => section = val.to_string(),
                        "--excerpt" => excerpt = val.to_string(),
                        "--usage" => usage = val.to_string(),
                        "--context" => context = val.to_string(),
                        "--note" => note = val.to_string(),
                        "--project" => project = val.to_string(),
                        "--tags" => tags = Some(val.to_string()),
                        "--source-json" => source_json = Some(val.to_string()),
                        "--search" => search_query = Some(val.to_string()),
                        "--paper" => paper_filter = Some(val.to_string()),
                        "--lookup" => lookup_key = Some(val.to_string()),
                        "--validate" => validate_path = Some(val.to_string()),
                        "--correct" => correct_id = Some(val.to_string()),
                        "--correction" => correction_text = val.to_string(),
                        "--reason" => reason_text = val.to_string(),
                        "--source-check" => source_check_id = Some(val.to_string()),
                        "--since" => since = val.to_string(),
                        "--limit" => limit = val.parse::<usize>().ok(),
                        _ => return None,
                    }
                    i += 1;
                } else {
                    return None;
                }
            }
            _ => {
                i += 1;
            }
        }
    }

    if let Some(cid) = correct_id {
        return match correct_reading_record_native(
            vault,
            &cid,
            paper_filter.as_deref(),
            &correction_text,
            &reason_text,
        ) {
            Ok(data) => Some((0, format!("{}\n", pf_ok("reading-log", data)), String::new())),
            Err(msg) => {
                let err = pf_err("reading-log", "VALIDATION_ERROR", &msg, json!({}), &[]);
                Some((1, format!("{err}\n"), String::new()))
            }
        };
    }

    if let Some(sid) = source_check_id {
        return match source_check_reading_record_native(vault, &sid, paper_filter.as_deref()) {
            Ok(data) => Some((0, format!("{}\n", pf_ok("reading-log", data)), String::new())),
            Err(msg) => {
                let err = pf_err("reading-log", "VALIDATION_ERROR", &msg, json!({}), &[]);
                Some((1, format!("{err}\n"), String::new()))
            }
        };
    }

    if let Some(q) = search_query {
        return match search_reading_records(
            vault,
            &q,
            limit.unwrap_or(20),
            paper_filter.as_deref(),
            include_history,
        ) {
            Ok(data) => Some((0, format!("{}\n", pf_ok("reading-log", data)), String::new())),
            Err(msg) => {
                let err = pf_err("reading-log", "VALIDATION_ERROR", &msg, json!({}), &[]);
                Some((1, format!("{err}\n"), String::new()))
            }
        };
    }

    if let Some(vp) = validate_path {
        let data = validate_reading_log_md(Path::new(&vp));
        let ok = data.get("ok").and_then(Value::as_bool).unwrap_or(false);
        let env = pf_ok("reading-log", data);
        return Some((if ok { 0 } else { 1 }, format!("{env}\n"), String::new()));
    }

    if let Some(lk) = lookup_key {
        return match lookup_reading_notes(vault, &lk) {
            Ok(data) => Some((0, format!("{}\n", pf_ok("reading-log", data)), String::new())),
            Err(msg) => {
                let err = pf_err("reading-log", "VALIDATION_ERROR", &msg, json!({}), &[]);
                Some((1, format!("{err}\n"), String::new()))
            }
        };
    }

    if do_render {
        return match render_reading_log_md(vault, &project) {
            Ok(path_opt) => {
                let data = json!({
                    "rendered": path_opt.is_some(),
                    "project": project,
                    "path": path_opt.map(|p| p.to_string_lossy().into_owned()),
                });
                Some((0, format!("{}\n", pf_ok("reading-log", data)), String::new()))
            }
            Err(msg) => {
                let err = pf_err("reading-log", "VALIDATION_ERROR", &msg, json!({}), &[]);
                Some((1, format!("{err}\n"), String::new()))
            }
        };
    }

    if let Some(paper_id) = write_paper {
        if input_arg == "-" {
            // Stdin not passed in try_handle_log_cli signature; fall through to Python/caller.
            return None;
        }
        let mut params = Map::new();
        params.insert("paper_id".to_string(), json!(paper_id));
        if !input_arg.is_empty() {
            match read_input_json_object(&input_arg, "") {
                Ok(parsed) => {
                    for (k, v) in parsed {
                        params.insert(k, v);
                    }
                }
                Err(msg) => {
                    let err = pf_err("reading-log", "VALIDATION_ERROR", &msg, json!({}), &[]);
                    return Some((1, format!("{err}\n"), String::new()));
                }
            }
        }
        if !section.is_empty() {
            params.insert("section".to_string(), json!(section));
        }
        if !excerpt.is_empty() {
            params.insert("excerpt".to_string(), json!(excerpt));
        }
        if !usage.is_empty() {
            params.insert("usage".to_string(), json!(usage));
        }
        if !context.is_empty() {
            params.insert("context".to_string(), json!(context));
        }
        if !note.is_empty() {
            params.insert("note".to_string(), json!(note));
        }
        if !project.is_empty() {
            params.insert("project".to_string(), json!(project));
        }
        if let Some(t) = tags {
            params.insert("tags".to_string(), json!(t));
        }
        if let Some(sj) = source_json {
            match serde_json::from_str::<Value>(&sj) {
                Ok(v) => {
                    params.insert("source".to_string(), v);
                }
                Err(e) => {
                    let err = pf_err(
                        "reading-log",
                        "VALIDATION_ERROR",
                        &format!("Invalid --source-json: {e}"),
                        json!({}),
                        &[],
                    );
                    return Some((1, format!("{err}\n"), String::new()));
                }
            }
        }
        return match append_reading_note_native(vault, &Value::Object(params)) {
            Ok(data) => Some((0, format!("{}\n", pf_ok("reading-log", data)), String::new())),
            Err(msg) => {
                let err = pf_err("reading-log", "VALIDATION_ERROR", &msg, json!({}), &[]);
                Some((1, format!("{err}\n"), String::new()))
            }
        };
    }

    match export_reading_notes(vault, &since, limit.unwrap_or(50)) {
        Ok(data) => Some((0, format!("{}\n", pf_ok("reading-log", data)), String::new())),
        Err(msg) => {
            let err = pf_err("reading-log", "VALIDATION_ERROR", &msg, json!({}), &[]);
            Some((1, format!("{err}\n"), String::new()))
        }
    }
}

fn handle_project_log_cli(vault: &Path, argv: &[String]) -> Option<(i32, String, String)> {
    let json_mode = argv.iter().any(|a| a == "--json");
    if !json_mode {
        return None;
    }
    let mut do_write = false;
    let mut do_write_method = false;
    let mut do_list = false;
    let mut do_render = false;
    let mut input_arg = String::new();
    let mut payload_str = String::new();
    let mut project = String::new();
    let mut title = String::new();
    let mut limit: usize = 50;

    let mut i = 1usize;
    while i < argv.len() {
        let a = argv[i].as_str();
        match a {
            "--json" => i += 1,
            "--write" => {
                do_write = true;
                i += 1;
            }
            "--write-methodology" => {
                do_write_method = true;
                i += 1;
            }
            "--list" => {
                do_list = true;
                i += 1;
            }
            "--render" => {
                do_render = true;
                i += 1;
            }
            "--input" => {
                input_arg = argv.get(i + 1).cloned().unwrap_or_default();
                i += 2;
            }
            "--payload" => {
                payload_str = argv.get(i + 1).cloned().unwrap_or_default();
                i += 2;
            }
            "--project" => {
                project = argv.get(i + 1).cloned().unwrap_or_default();
                i += 2;
            }
            "--title" => {
                title = argv.get(i + 1).cloned().unwrap_or_default();
                i += 2;
            }
            "--limit" => {
                limit = argv
                    .get(i + 1)
                    .and_then(|v| v.parse::<usize>().ok())
                    .unwrap_or(50);
                i += 2;
            }
            _ if a.starts_with("--") => {
                if let Some((flag, val)) = a.split_once('=') {
                    match flag {
                        "--input" => input_arg = val.to_string(),
                        "--payload" => payload_str = val.to_string(),
                        "--project" => project = val.to_string(),
                        "--title" => title = val.to_string(),
                        "--limit" => limit = val.parse::<usize>().unwrap_or(50),
                        _ => return None,
                    }
                    i += 1;
                } else {
                    return None;
                }
            }
            _ => i += 1,
        }
    }

    if do_write_method {
        if input_arg == "-" {
            return None;
        }
        let mut parsed = match read_input_json_object(&input_arg, &payload_str) {
            Ok(p) => p,
            Err(msg) => {
                let err = pf_err("project-log", "VALIDATION_ERROR", &msg, json!({}), &[]);
                return Some((1, format!("{err}\n"), String::new()));
            }
        };
        if !title.is_empty() && !parsed.contains_key("title") {
            parsed.insert("title".to_string(), json!(title));
        }
        if !project.is_empty() && !parsed.contains_key("project") {
            parsed.insert("project".to_string(), json!(project));
        }
        return match write_methodology_native(vault, &Value::Object(parsed)) {
            Ok(data) => Some((0, format!("{}\n", pf_ok("project-log", data)), String::new())),
            Err(msg) => {
                let err = pf_err("project-log", "VALIDATION_ERROR", &msg, json!({}), &[]);
                Some((1, format!("{err}\n"), String::new()))
            }
        };
    }

    if do_write {
        if project.trim().is_empty() {
            let err = pf_err(
                "project-log",
                "VALIDATION_ERROR",
                "--project is required for --write",
                json!({}),
                &[],
            );
            return Some((1, format!("{err}\n"), String::new()));
        }
        if input_arg == "-" {
            return None;
        }
        let mut parsed = match read_input_json_object(&input_arg, &payload_str) {
            Ok(p) => p,
            Err(msg) => {
                let err = pf_err(
                    "project-log",
                    "VALIDATION_ERROR",
                    &format!("Invalid JSON or input: {msg}"),
                    json!({}),
                    &[],
                );
                return Some((1, format!("{err}\n"), String::new()));
            }
        };
        parsed.insert("project".to_string(), json!(project));
        return match append_project_log_native(vault, &Value::Object(parsed)) {
            Ok(data) => Some((0, format!("{}\n", pf_ok("project-log", data)), String::new())),
            Err(msg) => {
                let err = pf_err("project-log", "VALIDATION_ERROR", &msg, json!({}), &[]);
                Some((1, format!("{err}\n"), String::new()))
            }
        };
    }

    if do_list {
        if project.trim().is_empty() {
            let err = pf_err(
                "project-log",
                "VALIDATION_ERROR",
                "--project is required for --list",
                json!({}),
                &[],
            );
            return Some((1, format!("{err}\n"), String::new()));
        }
        let filepath = resolve_logs_dir(vault).join("project-log.jsonl");
        let entries: Vec<Value> = read_jsonl_lenient(&filepath)
            .into_iter()
            .filter(|e| e.get("project").and_then(Value::as_str) == Some(project.trim()))
            .collect();
        let total = entries.len();
        let limited: Vec<Value> = entries.into_iter().take(limit).collect();
        let data = json!({
            "project": project.trim(),
            "entries": limited,
            "count": total,
        });
        return Some((0, format!("{}\n", pf_ok("project-log", data)), String::new()));
    }

    if do_render {
        if project.trim().is_empty() {
            let err = pf_err(
                "project-log",
                "VALIDATION_ERROR",
                "--project is required for --render",
                json!({}),
                &[],
            );
            return Some((1, format!("{err}\n"), String::new()));
        }
        return match render_project_log_md(vault, project.trim()) {
            Ok(_) => {
                let data = json!({ "rendered": true, "project": project.trim() });
                Some((0, format!("{}\n", pf_ok("project-log", data)), String::new()))
            }
            Err(msg) => {
                let err = pf_err("project-log", "VALIDATION_ERROR", &msg, json!({}), &[]);
                Some((1, format!("{err}\n"), String::new()))
            }
        };
    }

    // Default: show all projects with entry counts.
    let filepath = resolve_logs_dir(vault).join("project-log.jsonl");
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    for entry in read_jsonl_lenient(&filepath) {
        if let Some(proj) = entry.get("project").and_then(Value::as_str) {
            if !proj.is_empty() {
                *counts.entry(proj.to_string()).or_insert(0) += 1;
            }
        }
    }
    let mut projects_map = Map::new();
    for (k, v) in counts {
        projects_map.insert(k, json!(v));
    }
    let data = json!({ "projects": Value::Object(projects_map) });
    Some((0, format!("{}\n", pf_ok("project-log", data)), String::new()))
}

/// Native CLI fast-path for `reading-log` and `project-log`.
pub fn try_handle_log_cli(vault: &Path, argv: &[String]) -> Option<(i32, String, String)> {
    match argv.first().map(String::as_str) {
        Some("reading-log") => handle_reading_log_cli(vault, argv),
        Some("project-log") => handle_project_log_cli(vault, argv),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    static TEST_SEQ: AtomicUsize = AtomicUsize::new(1);

    fn temp_vault(prefix: &str) -> PathBuf {
        let id = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "pf_mem_log_test_{prefix}_{}_{id}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join(".paperforge").join("indexes")).unwrap();
        fs::write(
            dir.join("paperforge.json"),
            r#"{"schema_version":2,"system_dir":".paperforge","resources_dir":"Resources","literature_dir":"Literature"}"#,
        )
        .unwrap();
        dir
    }

    fn seed_db_with_paper(vault: &Path, key: &str, title: &str, ws_rel: &str) {
        let db_path = vault.join(".paperforge").join("indexes").join("paperforge.db");
        let conn = Connection::open(&db_path).unwrap();
        ensure_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO papers (zotero_key, citation_key, title, year, first_author, paper_root) \
             VALUES (?1, ?2, ?3, '2024', 'Lin', ?4)",
            params![key, "lin2024test", title, ws_rel],
        )
        .unwrap();
        let ws = vault.join(ws_rel);
        fs::create_dir_all(ws.join("ai")).unwrap();
        let index = json!({
            "items": [{
                "zotero_key": key,
                "citation_key": "lin2024test",
                "title": title,
                "paper_root": ws_rel,
            }]
        });
        fs::write(
            vault.join(".paperforge").join("indexes").join("formal-library.json"),
            serde_json::to_vec(&index).unwrap(),
        )
        .unwrap();
    }

    #[test]
    fn memory_card_refine_history_cap_and_clear() {
        let vault = temp_vault("mc");
        let key = "ABCD1234";
        seed_db_with_paper(&vault, key, "Test Paper", "Resources/Literature/Domain/ABCD1234 - Test");

        // Refine via CLI with --facet / --content
        let argv = vec![
            "memory-card".into(),
            "refine".into(),
            key.into(),
            "--facet".into(),
            "overview".into(),
            "--content".into(),
            "Initial overview".into(),
            "--json".into(),
        ];
        let (rc, out, _err) = try_handle_memory_card_mutation_cli(&vault, &argv, None).unwrap();
        assert_eq!(rc, 0, "out={out}");
        let parsed: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["data"]["updated"]["revision"], 1);
        assert_eq!(parsed["data"]["updated"]["label"], "文章概览");

        // Refine via batch API including a custom facet
        let batch_res = refine_memory_card_batch(
            &vault,
            key,
            &[
                ("overview".into(), "Updated overview".into()),
                ("custom_axis".into(), "Custom insight".into()),
            ],
        )
        .unwrap();
        assert_eq!(batch_res["count"], 2);

        // Verify SQLite sync and history
        let db_path = resolve_db_path(&vault);
        let conn = open_readonly_db(&db_path).unwrap();
        let rev: i64 = conn
            .query_row(
                "SELECT revision FROM paper_memory_cards WHERE zotero_key = ?1 AND facet = 'overview'",
                [key],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(rev, 2);
        let hist_cnt: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM paper_memory_history WHERE zotero_key = ?1",
                [key],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(hist_cnt, 3);

        // Refine via CLI --input -
        let argv_stdin = vec![
            "memory-card".into(),
            "refine".into(),
            "--input".into(),
            "-".into(),
            "--json".into(),
            "--".into(),
            key.into(),
        ];
        let stdin_json = r#"{"facet":"critique_limits","content":"Small cohort"}"#;
        let (rc2, out2, _) =
            try_handle_memory_card_mutation_cli(&vault, &argv_stdin, Some(stdin_json)).unwrap();
        assert_eq!(rc2, 0, "out={out2}");

        // Clear single facet
        let clr_argv = vec![
            "memory-card".into(),
            "clear".into(),
            key.into(),
            "--facet".into(),
            "custom_axis".into(),
            "--json".into(),
        ];
        let (rc3, out3, _) = try_handle_memory_card_mutation_cli(&vault, &clr_argv, None).unwrap();
        assert_eq!(rc3, 0, "out={out3}");
        let clr_val: Value = serde_json::from_str(&out3).unwrap();
        assert_eq!(clr_val["data"]["removed"], 1);

        // Verify sidecar history capped at 100
        let card_path = vault
            .join("Resources/Literature/Domain/ABCD1234 - Test")
            .join("ai/memory-card.json");
        let mut fake_hist: Vec<Value> = (0..105)
            .map(|i| json!({"facet":"overview","content":format!("rev {i}"),"revision":i+1,"created_at":"2026-01-01T00:00:00Z"}))
            .collect();
        let mut doc = serde_json::from_str::<Value>(&fs::read_to_string(&card_path).unwrap()).unwrap();
        doc["history"] = Value::Array(fake_hist.drain(..).collect());
        fs::write(&card_path, serde_json::to_vec(&doc).unwrap()).unwrap();
        refine_memory_facet_native(&vault, key, "overview", "Latest").unwrap();
        let after = serde_json::from_str::<Value>(&fs::read_to_string(&card_path).unwrap()).unwrap();
        assert_eq!(after["history"].as_array().unwrap().len(), MAX_HISTORY_ENTRIES);

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn reading_log_append_search_lookup_validate_and_index_md() {
        let vault = temp_vault("rl");
        let key = "EFGH5678";
        seed_db_with_paper(&vault, key, "Sepsis Biomarkers", "Resources/Literature/Med/EFGH5678 - Sepsis");

        // Pre-create human reading-log.md and verify it is NEVER overwritten.
        let proj_dir = vault.join("Resources").join("Projects").join("Alpha");
        fs::create_dir_all(&proj_dir).unwrap();
        let human_md = proj_dir.join("reading-log.md");
        fs::write(&human_md, "# My Human Narrative\nKeep me intact.\n").unwrap();

        let res = append_reading_note_native(
            &vault,
            &json!({
                "paper_id": key,
                "section": "Results",
                "excerpt": "AUROC reached 0.91 in external validation.",
                "usage": "benchmark comparison",
                "project": "Alpha",
                "tags": ["auc", "validation"],
            }),
        )
        .unwrap();
        let id = res["id"].as_str().unwrap();
        assert!(id.starts_with("rln_"));
        assert_eq!(fs::read_to_string(&human_md).unwrap(), "# My Human Narrative\nKeep me intact.\n");
        let index_md = proj_dir.join("reading-log.index.md");
        assert!(index_md.is_file());
        assert!(fs::read_to_string(&index_md).unwrap().contains("AUROC reached 0.91"));

        // Search via CLI
        let (rc_s, out_s, _) = try_handle_log_cli(
            &vault,
            &["reading-log".into(), "--search".into(), "auroc 0.91".into(), "--json".into()],
        )
        .unwrap();
        assert_eq!(rc_s, 0, "out={out_s}");
        let sv: Value = serde_json::from_str(&out_s).unwrap();
        assert_eq!(sv["data"]["count"], 1);

        // Lookup via CLI
        let (rc_l, out_l, _) = try_handle_log_cli(
            &vault,
            &["reading-log".into(), "--lookup".into(), key.into(), "--json".into()],
        )
        .unwrap();
        assert_eq!(rc_l, 0, "out={out_l}");
        let lv: Value = serde_json::from_str(&out_l).unwrap();
        assert_eq!(lv["data"]["title"], "Sepsis Biomarkers");
        assert_eq!(lv["data"]["count"], 1);

        // Default export
        let (rc_e, out_e, _) =
            try_handle_log_cli(&vault, &["reading-log".into(), "--json".into()]).unwrap();
        assert_eq!(rc_e, 0, "out={out_e}");
        let ev: Value = serde_json::from_str(&out_e).unwrap();
        assert_eq!(ev["data"]["count"], 1);

        // Validate markdown
        let md_path = vault.join("sample-rl.md");
        fs::write(
            &md_path,
            "## EFGH5678 \u{2014} Lin 2024\n### Results\n**Info:** \"Test excerpt\"\n**Use:** cite\n",
        )
        .unwrap();
        let (rc_v, out_v, _) = try_handle_log_cli(
            &vault,
            &[
                "reading-log".into(),
                "--validate".into(),
                md_path.to_string_lossy().into_owned(),
                "--json".into(),
            ],
        )
        .unwrap();
        assert_eq!(rc_v, 0, "out={out_v}");

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn project_log_methodology_and_promote_annotation() {
        let vault = temp_vault("pl_m_p");
        let key = "IJKL9012";
        let ws_rel = "Resources/Literature/Med/IJKL9012 - Study";
        seed_db_with_paper(&vault, key, "Imaging Study", ws_rel);

        let pl = append_project_log_native(
            &vault,
            &json!({
                "project": "Beta",
                "type": "milestone",
                "title": "Completed cohort freeze",
                "decisions": ["Excluded missing scans"],
                "tags": ["cohort"],
            }),
        )
        .unwrap();
        assert!(pl["id"].as_str().unwrap().starts_with("plog_"));
        assert!(vault.join("Resources/Projects/Beta/project-log.md").is_file());

        // List + default counts via CLI
        let (rc_l, out_l, _) = try_handle_log_cli(
            &vault,
            &["project-log".into(), "--list".into(), "--project".into(), "Beta".into(), "--json".into()],
        )
        .unwrap();
        assert_eq!(rc_l, 0, "out={out_l}");
        let lv: Value = serde_json::from_str(&out_l).unwrap();
        assert_eq!(lv["data"]["count"], 1);

        let (rc_c, out_c, _) =
            try_handle_log_cli(&vault, &["project-log".into(), "--json".into()]).unwrap();
        assert_eq!(rc_c, 0, "out={out_c}");
        let cv: Value = serde_json::from_str(&out_c).unwrap();
        assert_eq!(cv["data"]["projects"]["Beta"], 1);

        // Write methodology card
        let mc = write_methodology_native(
            &vault,
            &json!({
                "title": "Nested CV Protocol",
                "use_when": "When features exceed events",
                "content": "Perform feature selection inside outer folds.",
                "project": "Beta",
                "tags": ["ml", "validation"],
            }),
        )
        .unwrap();
        assert_eq!(mc["written"], true);
        assert_eq!(mc["id"], "nested-cv-protocol");
        assert!(Path::new(mc["path"].as_str().unwrap()).is_file());

        // Promote annotation
        let pdf_path = vault.join(ws_rel).join("paper.pdf");
        fs::write(&pdf_path, b"%PDF-1.4\nfake pdf content\n").unwrap();
        let idx_path = vault.join(".paperforge/indexes/formal-library.json");
        let idx = json!({
            "items": [{
                "zotero_key": key,
                "citation_key": "lin2024test",
                "title": "Imaging Study",
                "paper_root": ws_rel,
                "pdf_path": format!("{ws_rel}/paper.pdf"),
            }]
        });
        fs::write(&idx_path, serde_json::to_vec(&idx).unwrap()).unwrap();
        let ann_path = vault.join(ws_rel).join("annotations.jsonl");
        let ann_ev = json!({
            "op": "add",
            "ann_id": "ann_aabbccddeeff",
            "record": {
                "ann_id": "ann_aabbccddeeff",
                "page": 3,
                "exact_text": "Sensitivity was 94.2% at specificity 90%.",
                "comment": "Strong screening performance",
                "section_path": "Results > Primary Endpoint",
                "tags": ["primary"],
            }
        });
        fs::write(&ann_path, format!("{ann_ev}\n")).unwrap();

        let promoted = promote_annotation_native(&vault, key, "ann_aabbccddeeff", Some("evidence"), Some("Beta")).unwrap();
        assert_eq!(promoted["promoted"], true);
        assert_eq!(promoted["ann_id"], "ann_aabbccddeeff");
        assert!(promoted["reading_log_id"].as_str().unwrap().starts_with("rln_"));
        assert_eq!(promoted["provenance"]["status"], "recorded");
        assert_eq!(promoted["provenance"]["basis"], "recorded");

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn test_sch002_sch005_memory_card_attribution_and_synthesis_isolation() {
        let vault = temp_vault("sch002_attr");
        let db_path = resolve_db_path(&vault);
        let key = "MEMATTR1";
        let ws_rel = "Resources/Literature/Domain/MEMATTR1 - Attr";
        let ws_dir = vault.join(ws_rel);
        fs::create_dir_all(&ws_dir).unwrap();

        let conn = Connection::open(&db_path).unwrap();
        ensure_schema(&conn).unwrap();
        conn.execute(
            "INSERT INTO papers (zotero_key, citation_key, title, year, first_author, paper_root) \
             VALUES (?1, 'chen2025attr', 'Attribution Study', '2025', 'Chen', ?2)",
            params![key, ws_rel],
        )
        .unwrap();
        drop(conn);

        let idx_path = vault.join(".paperforge/indexes/formal-library.json");
        let idx = json!({
            "items": [{
                "zotero_key": key,
                "citation_key": "chen2025attr",
                "title": "Attribution Study",
                "paper_root": ws_rel,
            }]
        });
        fs::write(&idx_path, serde_json::to_vec(&idx).unwrap()).unwrap();

        // Human write via CLI default author ("user")
        let (rc, out, _) = try_handle_memory_card_mutation_cli(
            &vault,
            &[
                "memory-card".into(),
                "refine".into(),
                key.into(),
                "--facet".into(),
                "overview".into(),
                "--content".into(),
                "Human summary of primary cohort findings.".into(),
                "--json".into(),
            ],
            None,
        )
        .unwrap();
        assert_eq!(rc, 0, "out={out}");

        // AI batch write (default author "agent")
        refine_memory_card_batch(
            &vault,
            key,
            &[(
                "critique_limits".into(),
                "AI critique: single-center retrospective cohort.".into(),
            )],
        )
        .unwrap();

        let conn_ro = open_readonly_db(&db_path);
        let card = load_memory_card_native(Some(&ws_dir), conn_ro.as_ref(), key);
        assert_eq!(card["content_kind"], "synthesis_card");
        assert_eq!(
            card["attribution_summary"],
            json!({ "total": 2, "human": 1, "ai": 1, "unknown": 0 })
        );
        let facets = card["facets"].as_array().unwrap();
        let overview = facets.iter().find(|f| f["facet"] == "overview").unwrap();
        assert_eq!(overview["author"], "user");
        assert_eq!(overview["content_kind"], "human_synthesis");
        let critique = facets
            .iter()
            .find(|f| f["facet"] == "critique_limits")
            .unwrap();
        assert_eq!(critique["author"], "agent");
        assert_eq!(critique["content_kind"], "ai_synthesis");

        let history =
            crate::board_ops::load_memory_history_native(Some(&ws_dir), conn_ro.as_ref(), key, "");
        let entries = history["entries"].as_array().unwrap();
        assert_eq!(entries.len(), 2);
        assert!(entries.iter().any(|e| e["facet"] == "overview" && e["author"] == "user"));
        assert!(entries
            .iter()
            .any(|e| e["facet"] == "critique_limits" && e["author"] == "agent"));

        let _ = fs::remove_dir_all(&vault);
    }
}
