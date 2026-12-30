//! Native Rust `ocr conflicts` & `ocr resolve-conflict` CLI handler.
//!
//! Mirrors `paperforge/services/ocr_conflicts.py` and `paperforge/commands/ocr.py`
//! with zero Python cold-start:
//! - Lists papers with `source_conflict` (selection conflict, fingerprint drift, page mismatch)
//! - Resolves conflicts via `accept_existing`, `lock_pdf`, or `re_ocr`
//! - Updates `formal-library.json`, `ocr/<key>/meta.json`, `papers.ocr_status`, and
//!   calls `bump_vault_state_seq`.

use crate::board_ops::resolve_pdf_path_for_paper;
use crate::config_ops::{load_canonical_config, pf_err, pf_ok, resolve_vault_paths};
use crate::index_ops::read_formal_library_envelope;
use crate::mcp::{bump_vault_state_seq, format_unix_iso_utc};
use crate::ocr_artifact::read_ocr_manifest;
use crate::platform::{acquire_advisory_lock, atomic_write_bytes};
use crate::query_ops::resolve_engine_dir;
use rusqlite::{params, Connection, OpenFlags};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const INDEX_LOCK_TIMEOUT_MS: u64 = 10_000;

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

fn read_json_object(path: &Path) -> Map<String, Value> {
    fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| match v {
            Value::Object(m) => Some(m),
            _ => None,
        })
        .unwrap_or_default()
}

fn write_json_atomic(path: &Path, val: &Value) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(val).map_err(|e| e.to_string())?;
    atomic_write_bytes(path, &bytes).map_err(|e| e.to_string())
}

fn read_main_pdf_locks(vault: &Path) -> HashMap<String, String> {
    let cfg_path = vault.join("paperforge.json");
    let root = read_json_object(&cfg_path);
    let mut out = HashMap::new();
    if let Some(Value::Object(locks)) = root.get("ocr_main_pdfs") {
        for (k, v) in locks {
            let ks = k.trim();
            let vs = v.as_str().unwrap_or("").trim();
            if !ks.is_empty() && !vs.is_empty() {
                out.insert(ks.to_string(), vs.to_string());
            }
        }
    }
    out
}

fn set_main_pdf_lock(vault: &Path, key: &str, locator: &str) -> Result<(), String> {
    let cfg_path = vault.join("paperforge.json");
    let lock_path = PathBuf::from(format!("{}.lock", cfg_path.to_string_lossy()));
    let _guard = acquire_advisory_lock(&lock_path, INDEX_LOCK_TIMEOUT_MS)
        .map_err(|e| format!("failed to lock paperforge.json: {e}"))?;
    let mut root = read_json_object(&cfg_path);
    let entry = root
        .entry("ocr_main_pdfs".to_string())
        .or_insert_with(|| Value::Object(Map::new()));
    if !entry.is_object() {
        *entry = Value::Object(Map::new());
    }
    if let Some(obj) = entry.as_object_mut() {
        obj.insert(key.to_string(), Value::String(locator.to_string()));
    }
    write_json_atomic(&cfg_path, &Value::Object(root))
}

fn sha256_file_fingerprint(path: &Path) -> Result<String, String> {
    let mut file = File::open(path).map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    loop {
        let n = file.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(7 + 64);
    hex.push_str("sha256:");
    for b in digest {
        hex.push_str(&format!("{b:02x}"));
    }
    Ok(hex)
}

fn display_pdf_name(locator: &str) -> String {
    let raw = locator.trim();
    let inner = raw
        .strip_prefix("[[")
        .and_then(|s| s.strip_suffix("]]"))
        .map(str::trim)
        .unwrap_or(raw);
    if inner.is_empty() {
        return String::new();
    }
    Path::new(inner.replace('\\', "/").as_str())
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default()
}

fn stem_lower(name: &str) -> String {
    Path::new(name)
        .file_stem()
        .map(|s| s.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default()
}

fn as_pos_i64(val: Option<&Value>) -> i64 {
    val.and_then(|v| {
        v.as_i64()
            .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
    })
    .filter(|&n| n > 0)
    .unwrap_or(0)
}

/// Lightweight best-effort PDF page counter (scans for `/Type /Page` tokens excluding `/Pages`).
fn pdf_pages_fast(path: &Path) -> i64 {
    const MAX_FAST_PDF_BYTES: u64 = 64 * 1024 * 1024;
    let Ok(meta) = fs::metadata(path) else {
        return 0;
    };
    if meta.len() > MAX_FAST_PDF_BYTES {
        return 0;
    }
    let Ok(bytes) = fs::read(path) else {
        return 0;
    };
    let needle = b"/Type";
    let mut count = 0i64;
    let mut i = 0;
    while i + needle.len() < bytes.len() {
        if &bytes[i..i + needle.len()] == needle {
            let mut j = i + needle.len();
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if bytes[j..].starts_with(b"/Page") {
                let after = j + 5;
                let next_is_word = bytes
                    .get(after)
                    .map(|b| b.is_ascii_alphanumeric() || *b == b'_')
                    .unwrap_or(false);
                if !next_is_word {
                    count += 1;
                }
            }
            i = j;
        } else {
            i += 1;
        }
    }
    count
}

fn catalog_conflict_keys(vault: &Path) -> (bool, Vec<String>) {
    let db_path = resolve_engine_dir(vault)
        .join("indexes")
        .join("paperforge.db");
    if !db_path.is_file() {
        return (false, Vec::new());
    }
    let Ok(conn) = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY) else {
        return (false, Vec::new());
    };
    let _ = conn.busy_timeout(Duration::from_millis(1500));
    let has_row = conn
        .query_row(
            "SELECT 1 FROM ocr_catalog WHERE plan_facts_json != '' LIMIT 1",
            [],
            |r| r.get::<_, i64>(0),
        )
        .is_ok();
    if !has_row {
        return (false, Vec::new());
    }
    let Ok(mut stmt) = conn.prepare(
        "SELECT zotero_key, plan_facts_json FROM ocr_catalog WHERE plan_facts_json LIKE ?1",
    ) else {
        return (true, Vec::new());
    };
    let mut out = BTreeSet::new();
    if let Ok(rows) = stmt.query_map(params!["%source_conflict%"], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
    }) {
        for row in rows.flatten() {
            if let Ok(Value::Object(facts)) = serde_json::from_str::<Value>(&row.1) {
                if facts.get("source_issue").and_then(Value::as_str) == Some("source_conflict") {
                    let k = row.0.trim();
                    if !k.is_empty() {
                        out.insert(k.to_string());
                    }
                }
            }
        }
    }
    (true, out.into_iter().collect())
}

fn detect_source_issue(
    vault: &Path,
    ocr_root: &Path,
    key: &str,
    entry: Option<&Value>,
    lock: Option<&str>,
) -> &'static str {
    let lock_str = lock.unwrap_or("").trim();
    if entry.is_none() && lock_str.is_empty() {
        return "source_unknown";
    }
    if lock_str.is_empty() {
        if let Some(e) = entry {
            if e.get("pdf_selection_conflict").and_then(Value::as_bool) == Some(true)
                && has_distinct_pdf_candidates_for_paper(vault, key, e)
            {
                return "source_conflict";
            }
        }
    }
    let entry_loc = entry
        .and_then(|e| {
            e.get("pdf_path")
                .or_else(|| e.get("pdf_relpath"))
                .and_then(Value::as_str)
        })
        .unwrap_or("")
        .trim();
    let locator = if !lock_str.is_empty() {
        lock_str
    } else {
        entry_loc
    };
    if locator.is_empty() {
        if let Some(e) = entry {
            if e.get("has_pdf").and_then(Value::as_bool) == Some(true) {
                return "source_unknown";
            }
            if e.get("has_pdf").is_some() {
                return "no_pdf";
            }
        }
        return "source_unknown";
    }

    let Some(pdf_path) = resolve_pdf_path_for_paper(vault, locator, None, key) else {
        return "pdf_missing";
    };

    if !lock_str.is_empty() && !entry_loc.is_empty() && entry_loc != lock_str {
        if let Some(other) = resolve_pdf_path_for_paper(vault, entry_loc, None, key) {
            if fs::canonicalize(&other).ok() != fs::canonicalize(&pdf_path).ok() {
                return "source_conflict";
            }
        }
    }

    let paper_dir = ocr_root.join(key);
    let meta = read_json_object(&paper_dir.join("meta.json"));
    let manifest_meta = read_ocr_manifest(&paper_dir);
    if meta.is_empty() && manifest_meta.is_none() {
        return "";
    }

    let mut recorded_fps = BTreeSet::new();
    if let Some(rv) = meta.get("raw_version").and_then(Value::as_object) {
        if let Some(fp) = rv.get("pdf_fingerprint").and_then(Value::as_str) {
            if fp.starts_with("sha256:") {
                recorded_fps.insert(fp.to_string());
            }
        }
    }
    if let Some(fp) = meta
        .get("submission_pdf_fingerprint")
        .and_then(Value::as_str)
    {
        if fp.starts_with("sha256:") {
            recorded_fps.insert(fp.to_string());
        }
    }
    let raw_meta = read_json_object(&paper_dir.join("raw").join("raw_meta.json"));
    if let Some(fp) = raw_meta.get("pdf_fingerprint").and_then(Value::as_str) {
        if fp.starts_with("sha256:") {
            recorded_fps.insert(fp.to_string());
        }
    }
    if let Some(mm) = manifest_meta.as_ref() {
        if mm.pdf_fingerprint.starts_with("sha256:") {
            recorded_fps.insert(mm.pdf_fingerprint.clone());
        }
    }
    if recorded_fps.len() > 1 {
        return "source_conflict";
    }
    if !recorded_fps.is_empty() {
        match sha256_file_fingerprint(&pdf_path) {
            Ok(cur_fp) => {
                if !recorded_fps.contains(&cur_fp) {
                    return "source_conflict";
                }
            }
            Err(_) => return "source_unknown",
        }
    }

    let pdf_pages = pdf_pages_fast(&pdf_path);
    if pdf_pages > 0 {
        let rec_src_pages = as_pos_i64(meta.get("source_page_count"));
        let bundle_meta = read_json_object(
            &paper_dir
                .join(".pfocr-bundle")
                .join("raw")
                .join("raw_meta.json"),
        );
        let bundle_pages = as_pos_i64(bundle_meta.get("page_count"));
        if rec_src_pages > 0 && bundle_pages > 0 && rec_src_pages != bundle_pages {
            return "source_conflict";
        }
        if rec_src_pages > 0 && rec_src_pages != pdf_pages {
            return "source_conflict";
        }
        if bundle_pages > 0 && bundle_pages != pdf_pages {
            return "source_conflict";
        }
        let status = manifest_meta
            .as_ref()
            .map(|m| m.status.as_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if status == "done" || status == "done_degraded" {
            let rec_pages = as_pos_i64(meta.get("page_count"));
            let health = read_json_object(&paper_dir.join("health").join("ocr_health.json"));
            let health_pages = as_pos_i64(health.get("page_count"));
            if rec_pages > 0 && rec_pages != pdf_pages {
                return "source_conflict";
            }
            if health_pages > 0 && health_pages != pdf_pages {
                return "source_conflict";
            }
        }
    }
    ""
}

fn update_db_after_conflict_resolution(vault: &Path, key: &str, mark_pending: bool) {
    let db_path = resolve_engine_dir(vault)
        .join("indexes")
        .join("paperforge.db");
    if !db_path.is_file() {
        return;
    }
    let lock_path = PathBuf::from(format!("{}.write.lock", db_path.to_string_lossy()));
    let Ok(_guard) = acquire_advisory_lock(&lock_path, 5000) else {
        return;
    };
    let Ok(conn) = Connection::open_with_flags(
        &db_path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) else {
        return;
    };
    let _ = conn.busy_timeout(Duration::from_millis(3000));
    if mark_pending {
        let _ = conn.execute(
            "UPDATE papers SET ocr_status = 'pending' WHERE zotero_key = ?1",
            params![key],
        );
    }
    let existing_facts: Option<String> = conn
        .query_row(
            "SELECT plan_facts_json FROM ocr_catalog WHERE zotero_key = ?1",
            params![key],
            |r| r.get(0),
        )
        .ok();
    if let Some(raw) = existing_facts {
        if let Ok(Value::Object(mut facts)) = serde_json::from_str::<Value>(&raw) {
            if facts.get("source_issue").and_then(Value::as_str) == Some("source_conflict") {
                facts.insert("source_issue".into(), Value::String(String::new()));
                if let Ok(updated) = serde_json::to_string(&Value::Object(facts)) {
                    let _ = conn.execute(
                        "UPDATE ocr_catalog SET plan_facts_json = ?1, updated_at = ?2 WHERE zotero_key = ?3",
                        params![updated, now_utc_iso(), key],
                    );
                }
            }
        }
    }
    if mark_pending {
        let _ = conn.execute(
            "UPDATE ocr_catalog SET ocr_status = 'pending', updated_at = ?1 WHERE zotero_key = ?2",
            params![now_utc_iso(), key],
        );
    }
}

fn resolve_zotero_dir_for_vault(vault: &Path) -> Option<PathBuf> {
    if let Ok(cfg) = load_canonical_config(vault) {
        if let Some(raw) = cfg.doc.get("zotero_data_dir").and_then(Value::as_str) {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                let expanded = crate::config_ops::expand_tilde(trimmed);
                if expanded.is_dir() {
                    return Some(expanded);
                }
            }
        }
    }
    crate::native_engines::env_or_auto_detect_zotero_data_dir().filter(|p| p.is_dir())
}

fn normalize_candidate_locator(vault: &Path, path: &Path) -> String {
    let clean = |p: &Path| {
        let c = fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
        let s = c.to_string_lossy().replace('\\', "/");
        s.strip_prefix("//?/").map(ToOwned::to_owned).unwrap_or(s)
    };
    let v_s = clean(vault);
    let p_s = clean(path);
    let v_prefix = format!("{}/", v_s.trim_end_matches('/'));
    if let Some(rest) = p_s.strip_prefix(&v_prefix) {
        return rest.to_string();
    }
    p_s
}

/// Deduplicate candidate PDF paths by canonical path and, when two files share
/// the same non-zero `size_bytes`, by SHA-256 content fingerprint.
/// When `preferred` matches one of the byte-identical copies, that copy is kept.
pub(crate) fn dedup_byte_identical_pdfs(
    paths: Vec<PathBuf>,
    preferred: Option<&Path>,
) -> Vec<PathBuf> {
    let pref_canon = preferred.and_then(|p| fs::canonicalize(p).ok());
    let mut seen_canon: HashSet<PathBuf> = HashSet::new();
    let mut unique_paths: Vec<(PathBuf, PathBuf, u64, bool)> = Vec::new();
    let mut size_counts: HashMap<u64, usize> = HashMap::new();
    for path in paths {
        if !path.is_file() {
            continue;
        }
        let canon = fs::canonicalize(&path).unwrap_or_else(|_| path.clone());
        if !seen_canon.insert(canon.clone()) {
            continue;
        }
        let size_bytes = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        let is_pref = pref_canon.as_ref().is_some_and(|pc| pc == &canon);
        if size_bytes > 0 {
            *size_counts.entry(size_bytes).or_insert(0) += 1;
        }
        unique_paths.push((path, canon, size_bytes, is_pref));
    }

    // Put preferred copy first so byte-identical dedup keeps the active pdf_path.
    unique_paths.sort_by_key(|(_, _, _, is_pref)| if *is_pref { 0u8 } else { 1u8 });

    let mut seen_hashes: HashSet<(u64, String)> = HashSet::new();
    let mut out: Vec<PathBuf> = Vec::with_capacity(unique_paths.len());
    for (path, _canon, size_bytes, _is_pref) in unique_paths {
        if size_bytes > 0 && size_counts.get(&size_bytes).copied().unwrap_or(0) >= 2 {
            if let Ok(fp) = sha256_file_fingerprint(&path) {
                if !seen_hashes.insert((size_bytes, fp)) {
                    continue;
                }
            }
        }
        out.push(path);
    }
    out
}

/// Return `Some(true)` if Zotero SQLite holds >= 2 distinct PDFs (by content) for `key`,
/// `Some(false)` if all PDFs are byte-identical (or only 1 exists), or `None` if Zotero
/// returned no resolvable PDF attachments (caller should fall back conservatively).
pub(crate) fn has_distinct_zotero_pdf_attachments(zotero_dir: &Path, key: &str) -> Option<bool> {
    let raw = collect_zotero_pdf_attachments(zotero_dir, key);
    if raw.is_empty() {
        return None;
    }
    Some(dedup_byte_identical_pdfs(raw, None).len() >= 2)
}

pub(crate) fn has_distinct_pdf_candidates_for_paper(
    vault: &Path,
    key: &str,
    entry: &Value,
) -> bool {
    collect_pdf_candidates_for_paper(vault, key, entry).len() >= 2
}

pub(crate) fn collect_zotero_pdf_attachments(zotero_dir: &Path, key: &str) -> Vec<PathBuf> {
    let db_path = zotero_dir.join("zotero.sqlite");
    if !db_path.is_file() {
        return Vec::new();
    }
    let base_att_dir =
        paperforge_zotero::discover::read_zotero_base_attachment_path(Some(zotero_dir));
    let rows_res = crate::native_engines::with_zotero_sqlite_readonly(zotero_dir, |conn| {
        let has_deleted = conn
            .query_row(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='deletedItems'",
                [],
                |r| r.get::<_, i64>(0),
            )
            .is_ok();
        let sql = if has_deleted {
            "SELECT i.key, ia.path, ia.contentType \
             FROM items parent \
             JOIN itemAttachments ia ON ia.parentItemID = parent.itemID \
             JOIN items i ON ia.itemID = i.itemID \
             WHERE parent.key = ?1 \
               AND i.itemID NOT IN (SELECT itemID FROM deletedItems)"
        } else {
            "SELECT i.key, ia.path, ia.contentType \
             FROM items parent \
             JOIN itemAttachments ia ON ia.parentItemID = parent.itemID \
             JOIN items i ON ia.itemID = i.itemID \
             WHERE parent.key = ?1"
        };
        let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        let mapped = stmt
            .query_map(params![key], |r| {
                Ok((
                    r.get::<_, Option<String>>(0)?.unwrap_or_default(),
                    r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                    r.get::<_, Option<String>>(2)?.unwrap_or_default(),
                ))
            })
            .map_err(|e| e.to_string())?;
        for row in mapped.flatten() {
            out.push(row);
        }
        Ok(out)
    });
    let Ok(rows) = rows_res else {
        return Vec::new();
    };
    let mut paths = Vec::new();
    for (att_key, raw_path, content_type) in rows {
        let trimmed = raw_path.trim();
        let is_pdf = content_type.eq_ignore_ascii_case("application/pdf")
            || trimmed.to_ascii_lowercase().ends_with(".pdf");
        if !is_pdf && !trimmed.is_empty() {
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("storage:") {
            let clean_rest = rest.trim_start_matches(['/', '\\']);
            let cand = if !att_key.is_empty() && !clean_rest.starts_with(&format!("{att_key}/")) {
                zotero_dir.join("storage").join(&att_key).join(clean_rest)
            } else {
                zotero_dir.join("storage").join(clean_rest)
            };
            if cand.is_file() {
                paths.push(cand);
            }
        } else if let Some(rel) = trimmed.strip_prefix("attachments:") {
            let clean_rel = rel.trim_start_matches(['/', '\\']);
            let cand = base_att_dir
                .as_deref()
                .unwrap_or(zotero_dir)
                .join(clean_rel);
            if cand.is_file() {
                paths.push(cand);
            }
        } else if trimmed.is_empty() {
            if !att_key.is_empty() {
                let sdir = zotero_dir.join("storage").join(&att_key);
                if let Ok(rd) = fs::read_dir(&sdir) {
                    for ent in rd.flatten() {
                        let p = ent.path();
                        if p.is_file()
                            && p.extension()
                                .and_then(|e| e.to_str())
                                .is_some_and(|e| e.eq_ignore_ascii_case("pdf"))
                        {
                            paths.push(p);
                        }
                    }
                }
            }
        } else {
            let p = PathBuf::from(trimmed);
            if p.is_file() {
                paths.push(p);
            }
        }
    }
    paths
}

fn collect_pdf_candidates_for_paper(vault: &Path, key: &str, entry: &Value) -> Vec<Value> {
    let mut raw_paths: Vec<PathBuf> = Vec::new();

    // 1. Zotero SQLite attachments for this paper key
    if let Some(zdir) = resolve_zotero_dir_for_vault(vault) {
        raw_paths.extend(collect_zotero_pdf_attachments(&zdir, key));
    }

    // Resolve paper workspace dir if recorded on entry
    let ws_dir = entry
        .get("paper_root")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|rel| {
            let p = Path::new(rel);
            if p.is_absolute() {
                p.to_path_buf()
            } else {
                vault.join(rel.trim_end_matches(['/', '\\']))
            }
        })
        .or_else(|| {
            entry
                .get("main_note_path")
                .or_else(|| entry.get("note_path"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .and_then(|rel| {
                    let p = Path::new(rel);
                    let full = if p.is_absolute() {
                        p.to_path_buf()
                    } else {
                        vault.join(rel)
                    };
                    full.parent().map(Path::to_path_buf)
                })
        })
        .filter(|d| d.is_dir() && fs::canonicalize(d).ok() != fs::canonicalize(vault).ok());

    // 2. Entry-declared candidate lists (`pdf_candidates`, `pdf_paths`, `supplementary_pdfs`, `attachments`)
    for field in [
        "pdf_candidates",
        "pdf_paths",
        "supplementary_pdfs",
        "attachments",
    ] {
        if let Some(arr) = entry.get(field).and_then(Value::as_array) {
            for item in arr {
                let raw_loc = item.as_str().or_else(|| {
                    item.get("locator")
                        .or_else(|| item.get("path"))
                        .or_else(|| item.get("pdf_path"))
                        .and_then(Value::as_str)
                });
                if let Some(loc) = raw_loc.map(str::trim).filter(|s| !s.is_empty()) {
                    if let Some(resolved) =
                        resolve_pdf_path_for_paper(vault, loc, ws_dir.as_deref(), key)
                    {
                        raw_paths.push(resolved);
                    }
                }
            }
        }
    }

    // 3. Current `pdf_path` on the entry
    if let Some(cur_loc) = entry
        .get("pdf_path")
        .or_else(|| entry.get("pdf_relpath"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Some(resolved) = resolve_pdf_path_for_paper(vault, cur_loc, ws_dir.as_deref(), key) {
            raw_paths.push(resolved);
        }
    }

    // 4. PDFs stored directly in this paper's dedicated workspace directory
    if let Some(ref ws) = ws_dir {
        if let Ok(rd) = fs::read_dir(ws) {
            for ent in rd.flatten() {
                let p = ent.path();
                if p.is_file()
                    && p.extension()
                        .and_then(|e| e.to_str())
                        .is_some_and(|e| e.eq_ignore_ascii_case("pdf"))
                {
                    raw_paths.push(p);
                }
            }
        }
    }

    // 5. Locally fetched PDF fallback (`<engine>/fetched-pdfs/<key>.pdf`)
    let fetched = resolve_engine_dir(vault)
        .join("fetched-pdfs")
        .join(format!("{key}.pdf"));
    if fetched.is_file() {
        raw_paths.push(fetched);
    }

    // Deduplicate by canonical path + SHA-256 content fingerprint (when size_bytes collides)
    let cur_pref = entry
        .get("pdf_path")
        .or_else(|| entry.get("pdf_relpath"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|loc| resolve_pdf_path_for_paper(vault, loc, ws_dir.as_deref(), key));
    let deduped_paths = dedup_byte_identical_pdfs(raw_paths, cur_pref.as_deref());

    // Build structured candidate records
    let paper_title = entry.get("title").and_then(Value::as_str).unwrap_or("");
    let paper_doi = entry.get("doi").and_then(Value::as_str).unwrap_or("");
    let role_model = crate::pdf_role_model::PdfRoleModel::load_for_vault(vault);
    let mut records: Vec<(u8, i64, u64, String, Value)> = Vec::new();
    for path in deduped_paths {
        let filename = path
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_default();
        let pages = pdf_pages_fast(&path);
        let size_bytes = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        let locator = normalize_candidate_locator(vault, &path);
        let path_str = path.to_string_lossy().into_owned();
        let pred = role_model.classify_pdf(&path, &filename, paper_title, paper_doi, pages);
        let role_rank: u8 = match pred.pdf_role {
            "main_candidate" => 0,
            "uncertain" => 1,
            _ => 2,
        };
        let conf = (pred.role_confidence * 1000.0).round() / 1000.0;
        let obj = json!({
            "locator": locator,
            "filename": filename,
            "name": filename,
            "path": path_str,
            "pages": pages,
            "size_bytes": size_bytes,
            "pdf_role": pred.pdf_role,
            "is_supplementary": pred.is_supplementary,
            "role_confidence": conf,
            "role_model_version": pred.model_version,
        });
        records.push((
            role_rank,
            pages,
            size_bytes,
            filename.to_ascii_lowercase(),
            obj,
        ));
    }

    // Sort: main_candidate (0) -> uncertain (1) -> supplementary (2), then pages desc, size desc, filename asc
    records.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| b.1.cmp(&a.1))
            .then_with(|| b.2.cmp(&a.2))
            .then_with(|| a.3.cmp(&b.3))
    });
    records.into_iter().map(|(_, _, _, _, v)| v).collect()
}

pub fn list_ocr_conflicts(vault: &Path, keys: Option<&[String]>) -> Value {
    let ocr_root = ocr_root_for_vault(vault);
    let locks = read_main_pdf_locks(vault);
    let items = read_formal_library_envelope(vault)
        .map(|(its, _, _)| its)
        .unwrap_or_default();
    let mut by_key: HashMap<String, Value> = HashMap::new();
    for item in items {
        let k = item
            .get("zotero_key")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        if !k.is_empty() {
            by_key.insert(k, item);
        }
    }

    let (has_catalog, cached_keys) = catalog_conflict_keys(vault);
    let cached_set: HashSet<String> = cached_keys.iter().cloned().collect();
    let target_keys: Vec<String> = if let Some(filter) = keys {
        filter
            .iter()
            .map(|k| k.trim().to_string())
            .filter(|k| by_key.contains_key(k))
            .collect()
    } else if has_catalog {
        let mut s: BTreeSet<String> = cached_keys
            .into_iter()
            .filter(|k| by_key.contains_key(k))
            .collect();
        for (k, e) in &by_key {
            if e.get("pdf_selection_conflict").and_then(Value::as_bool) == Some(true) {
                s.insert(k.clone());
            }
        }
        s.into_iter().collect()
    } else {
        let mut s: Vec<String> = by_key.keys().cloned().collect();
        s.sort();
        s
    };

    let mut stale_reconciled: Vec<String> = Vec::new();
    let mut conflicts: Vec<Value> = Vec::new();
    for k in &target_keys {
        let entry = by_key.get(k);
        let lock = locks.get(k).map(String::as_str);
        let issue = detect_source_issue(vault, &ocr_root, k, entry, lock);
        if issue != "source_conflict" {
            let had_stale_flag = entry
                .and_then(|e| e.get("pdf_selection_conflict"))
                .and_then(Value::as_bool)
                == Some(true)
                && lock.unwrap_or("").trim().is_empty();
            if had_stale_flag {
                let _ = update_formal_library_entry(vault, k, |obj| {
                    obj.insert("pdf_selection_conflict".into(), Value::Bool(false));
                });
                stale_reconciled.push(k.clone());
                update_db_after_conflict_resolution(vault, k, false);
            } else if cached_set.contains(k) {
                stale_reconciled.push(k.clone());
                let mark_pending = !ocr_root.join(k).join("meta.json").is_file();
                update_db_after_conflict_resolution(vault, k, mark_pending);
            }
            continue;
        }
        let Some(e) = entry else {
            continue;
        };
        let cur_loc = e
            .get("pdf_path")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let cur_resolved = resolve_pdf_path_for_paper(vault, cur_loc, None, k);
        let cur_pages = cur_resolved.as_deref().map(pdf_pages_fast).unwrap_or(0);
        let cur_name = cur_resolved
            .as_ref()
            .and_then(|p| p.file_name().map(|s| s.to_string_lossy().into_owned()))
            .unwrap_or_else(|| display_pdf_name(cur_loc));
        let cur_pdf_path = cur_resolved
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|| cur_loc.to_string());

        let meta = read_json_object(&ocr_root.join(k).join("meta.json"));
        let rec_loc = meta.get("source_pdf").and_then(Value::as_str).unwrap_or("");
        let rec_name = display_pdf_name(rec_loc);
        let rec_pages =
            as_pos_i64(meta.get("page_count")).max(as_pos_i64(meta.get("source_page_count")));

        let (kind, rec_action) =
            if e.get("pdf_selection_conflict").and_then(Value::as_bool) == Some(true) {
                ("pdf_selection_conflict", "lock_pdf")
            } else if !cur_name.is_empty()
                && !rec_name.is_empty()
                && stem_lower(&cur_name) == stem_lower(&rec_name)
                && cur_pages > 0
                && rec_pages > 0
                && cur_pages == rec_pages
            {
                ("fingerprint_drift", "accept_existing")
            } else {
                ("content_mismatch", "re_ocr")
            };

        let candidates = if kind == "pdf_selection_conflict" {
            collect_pdf_candidates_for_paper(vault, k, e)
        } else {
            Vec::new()
        };
        if kind == "pdf_selection_conflict" && candidates.len() <= 1 {
            let _ = update_formal_library_entry(vault, k, |obj| {
                obj.insert("pdf_selection_conflict".into(), Value::Bool(false));
            });
            update_db_after_conflict_resolution(vault, k, false);
            stale_reconciled.push(k.clone());
            continue;
        }

        conflicts.push(json!({
            "zotero_key": k,
            "title": e.get("title").and_then(Value::as_str).unwrap_or(k),
            "conflict_kind": kind,
            "current_pdf_name": cur_name,
            "current_pdf_path": cur_pdf_path,
            "current_pages": cur_pages,
            "recorded_pdf_name": rec_name,
            "recorded_pages": rec_pages,
            "note_path": e.get("main_note_path").or_else(|| e.get("note_path")).and_then(Value::as_str).unwrap_or(""),
            "recommended_action": rec_action,
            "candidates": candidates,
        }));
    }

    if !stale_reconciled.is_empty() {
        let refs: Vec<&str> = stale_reconciled.iter().map(String::as_str).collect();
        let _ = bump_vault_state_seq(vault, "ocr.conflicts_reconcile", &refs);
    }

    json!({
        "total": conflicts.len(),
        "conflicts": conflicts,
        "stale_reconciled": stale_reconciled,
    })
}

fn update_formal_library_entry<F>(vault: &Path, key: &str, mutator: F) -> Result<(), String>
where
    F: FnOnce(&mut Map<String, Value>),
{
    let idx_path = resolve_engine_dir(vault)
        .join("indexes")
        .join("formal-library.json");
    if !idx_path.is_file() {
        return Ok(());
    }
    let lock_path = PathBuf::from(format!("{}.lock", idx_path.to_string_lossy()));
    let _guard = acquire_advisory_lock(&lock_path, INDEX_LOCK_TIMEOUT_MS)
        .map_err(|e| format!("failed to lock formal-library.json: {e}"))?;
    let raw = fs::read_to_string(&idx_path).map_err(|e| e.to_string())?;
    let mut doc: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    let mut changed = false;
    if let Some(items) = doc.get_mut("items").and_then(Value::as_array_mut) {
        for item in items.iter_mut() {
            if let Some(obj) = item.as_object_mut() {
                if obj.get("zotero_key").and_then(Value::as_str).map(str::trim) == Some(key) {
                    mutator(obj);
                    changed = true;
                    break;
                }
            }
        }
    }
    if changed {
        write_json_atomic(&idx_path, &doc)?;
    }
    Ok(())
}

pub fn resolve_ocr_conflict(
    vault: &Path,
    key: &str,
    action: &str,
    locator: &str,
) -> Result<Value, String> {
    let key = key.trim();
    let action = action.trim().to_ascii_lowercase();
    if key.is_empty() || key.contains(['/', '\\', ':']) || matches!(key, "." | "..") {
        return Err("Invalid or unsafe paper key".into());
    }
    if !matches!(action.as_str(), "accept_existing" | "lock_pdf" | "re_ocr") {
        return Err(format!("Unsupported conflict resolution action: {action}"));
    }
    let engine_root = resolve_engine_dir(vault);
    let ocr_root = ocr_root_for_vault(vault);
    let paper_ocr_dir = ocr_root.join(key);

    match action.as_str() {
        "lock_pdf" => {
            if locator.trim().is_empty() {
                return Err("lock_pdf requires --locator".into());
            }
            let loc = locator.trim();
            set_main_pdf_lock(vault, key, loc)?;
            update_formal_library_entry(vault, key, |obj| {
                obj.insert("pdf_path".into(), Value::String(loc.to_string()));
                obj.insert("pdf_selection_conflict".into(), Value::Bool(false));
            })?;
            update_db_after_conflict_resolution(vault, key, false);
            let _ = bump_vault_state_seq(vault, "ocr.resolve_conflict", &[key]);
            let entry = read_formal_library_envelope(vault).and_then(|(items, _, _)| {
                items.into_iter().find(|e| {
                    e.get("zotero_key").and_then(Value::as_str).map(str::trim) == Some(key)
                })
            });
            let remaining = detect_source_issue(vault, &ocr_root, key, entry.as_ref(), Some(loc));
            Ok(json!({
                "zotero_key": key,
                "action": action,
                "resolved": remaining.is_empty(),
                "source_issue": remaining,
            }))
        }
        "accept_existing" => {
            let entry = read_formal_library_envelope(vault).and_then(|(items, _, _)| {
                items.into_iter().find(|e| {
                    e.get("zotero_key").and_then(Value::as_str).map(str::trim) == Some(key)
                })
            });
            let cur_loc = entry
                .as_ref()
                .and_then(|e| e.get("pdf_path").and_then(Value::as_str))
                .unwrap_or("")
                .trim()
                .to_string();
            let pdf_path = resolve_pdf_path_for_paper(vault, &cur_loc, None, key)
                .ok_or_else(|| format!("Cannot resolve current PDF for {key}"))?;
            let cur_pages = pdf_pages_fast(&pdf_path);
            let cur_fp = sha256_file_fingerprint(&pdf_path)?;
            let now_ts = now_utc_iso();

            let meta_path = paper_ocr_dir.join("meta.json");
            let mut meta = read_json_object(&meta_path);
            if !meta.is_empty() {
                meta.insert("source_pdf".into(), Value::String(cur_loc.clone()));
                if cur_pages > 0 {
                    meta.insert("source_page_count".into(), json!(cur_pages));
                    meta.insert("page_count".into(), json!(cur_pages));
                }
                meta.insert(
                    "submission_pdf_fingerprint".into(),
                    Value::String(cur_fp.clone()),
                );
                let rv = meta
                    .entry("raw_version".to_string())
                    .or_insert_with(|| Value::Object(Map::new()));
                if !rv.is_object() {
                    *rv = Value::Object(Map::new());
                }
                if let Some(rv_obj) = rv.as_object_mut() {
                    rv_obj.insert("pdf_fingerprint".into(), Value::String(cur_fp.clone()));
                }
                meta.insert("conflict_accepted_at".into(), Value::String(now_ts));
                meta.insert("conflict_accepted_by".into(), Value::String("user".into()));
                write_json_atomic(&meta_path, &Value::Object(meta))?;
            }

            for rel in [
                paper_ocr_dir.join("raw").join("raw_meta.json"),
                paper_ocr_dir
                    .join(".pfocr-bundle")
                    .join("raw")
                    .join("raw_meta.json"),
            ] {
                let mut rm = read_json_object(&rel);
                if !rm.is_empty() {
                    rm.insert("pdf_fingerprint".into(), Value::String(cur_fp.clone()));
                    if rm.contains_key("page_count") && cur_pages > 0 {
                        rm.insert("page_count".into(), json!(cur_pages));
                    }
                    let _ = write_json_atomic(&rel, &Value::Object(rm));
                }
            }

            let health_path = paper_ocr_dir.join("health").join("ocr_health.json");
            let mut health = read_json_object(&health_path);
            if !health.is_empty() && cur_pages > 0 {
                health.insert("page_count".into(), json!(cur_pages));
                let _ = write_json_atomic(&health_path, &Value::Object(health));
            }

            update_db_after_conflict_resolution(vault, key, false);
            let _ = bump_vault_state_seq(vault, "ocr.resolve_conflict", &[key]);
            let locks = read_main_pdf_locks(vault);
            let remaining = detect_source_issue(
                vault,
                &ocr_root,
                key,
                entry.as_ref(),
                locks.get(key).map(String::as_str),
            );
            Ok(json!({
                "zotero_key": key,
                "action": action,
                "resolved": remaining.is_empty(),
                "source_issue": remaining,
            }))
        }
        "re_ocr" => {
            if paper_ocr_dir.exists() {
                let secs = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or(Duration::ZERO)
                    .as_secs();
                let trash_dir = engine_root
                    .join("trash")
                    .join(format!("conflict_reocr_{secs}_{key}"));
                if let Some(parent) = trash_dir.parent() {
                    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                }
                let dest = trash_dir.join(key);
                fs::create_dir_all(&trash_dir).map_err(|e| e.to_string())?;
                fs::rename(&paper_ocr_dir, &dest).map_err(|e| e.to_string())?;
                let manifest = json!({
                    "trash_id": format!("conflict_reocr_{secs}_{key}"),
                    "operation": "ocr_conflict_reocr",
                    "paper_key": key,
                    "original_path": paper_ocr_dir.to_string_lossy(),
                    "trash_path": dest.to_string_lossy(),
                    "trashed_at": now_utc_iso(),
                });
                let _ = write_json_atomic(&trash_dir.join("manifest.json"), &manifest);
            }
            update_formal_library_entry(vault, key, |obj| {
                obj.insert("ocr_status".into(), Value::String("pending".into()));
            })?;
            update_db_after_conflict_resolution(vault, key, true);
            let _ = bump_vault_state_seq(vault, "ocr.resolve_conflict", &[key]);
            let entry = read_formal_library_envelope(vault).and_then(|(items, _, _)| {
                items.into_iter().find(|e| {
                    e.get("zotero_key").and_then(Value::as_str).map(str::trim) == Some(key)
                })
            });
            let locks = read_main_pdf_locks(vault);
            let remaining = detect_source_issue(
                vault,
                &ocr_root,
                key,
                entry.as_ref(),
                locks.get(key).map(String::as_str),
            );
            Ok(json!({
                "zotero_key": key,
                "action": action,
                "resolved": remaining != "source_conflict",
                "source_issue": remaining,
            }))
        }
        _ => unreachable!(),
    }
}

/// Native CLI fast-path for `paperforge ocr conflicts` and `paperforge ocr resolve-conflict`.
pub fn try_handle_ocr_conflicts_cli(
    vault: &Path,
    argv: &[String],
) -> Option<(i32, String, String)> {
    if argv.first().map(String::as_str) != Some("ocr") {
        return None;
    }
    let sub = argv.get(1).map(String::as_str)?;
    match sub {
        "conflicts" => {
            let mut json_out = false;
            let mut keys: Vec<String> = Vec::new();
            let mut i = 2;
            while i < argv.len() {
                match argv[i].as_str() {
                    "--json" => json_out = true,
                    "--keys" | "--key" => {
                        let next = argv.get(i + 1)?;
                        for tok in next.split(',') {
                            let k = tok.trim();
                            if !k.is_empty() {
                                keys.push(k.to_string());
                            }
                        }
                        i += 1;
                    }
                    s if s.starts_with("--keys=") || s.starts_with("--key=") => {
                        let val = s.split_once('=')?.1;
                        for tok in val.split(',') {
                            let k = tok.trim();
                            if !k.is_empty() {
                                keys.push(k.to_string());
                            }
                        }
                    }
                    s if !s.starts_with('-') => {
                        for tok in s.split(',') {
                            let k = tok.trim();
                            if !k.is_empty() {
                                keys.push(k.to_string());
                            }
                        }
                    }
                    _ => return None,
                }
                i += 1;
            }
            let filter = if keys.is_empty() {
                None
            } else {
                Some(keys.as_slice())
            };
            let data = list_ocr_conflicts(vault, filter);
            let env = pf_ok("ocr conflicts", data.clone());
            let total = data.get("total").and_then(Value::as_u64).unwrap_or(0);
            let stdout = if json_out {
                format!("{env}\n")
            } else {
                format!("{total} conflict(s)\n")
            };
            Some((0, stdout, String::new()))
        }
        "resolve-conflict" => {
            let mut json_out = false;
            let mut key = String::new();
            let mut action = String::new();
            let mut locator = String::new();
            let mut i = 2;
            while i < argv.len() {
                match argv[i].as_str() {
                    "--json" => json_out = true,
                    "--action" => {
                        action = argv.get(i + 1)?.trim().to_string();
                        i += 1;
                    }
                    s if s.starts_with("--action=") => {
                        action = s.strip_prefix("--action=")?.trim().to_string();
                    }
                    "--locator" => {
                        locator = argv.get(i + 1)?.trim().to_string();
                        i += 1;
                    }
                    s if s.starts_with("--locator=") => {
                        locator = s.strip_prefix("--locator=")?.trim().to_string();
                    }
                    "--key" => {
                        key = argv.get(i + 1)?.trim().to_string();
                        i += 1;
                    }
                    s if s.starts_with("--key=") => {
                        key = s.strip_prefix("--key=")?.trim().to_string();
                    }
                    s if !s.starts_with('-') && key.is_empty() => {
                        key = s.trim().to_string();
                    }
                    _ => return None,
                }
                i += 1;
            }
            match resolve_ocr_conflict(vault, &key, &action, &locator) {
                Ok(data) => {
                    let env = pf_ok("ocr resolve-conflict", data);
                    let stdout = if json_out {
                        format!("{env}\n")
                    } else {
                        format!("Resolved {key} ({action})\n")
                    };
                    Some((0, stdout, String::new()))
                }
                Err(e) => {
                    let env = pf_err(
                        "ocr resolve-conflict",
                        "VALIDATION_ERROR",
                        &e,
                        Value::Null,
                        &[],
                    );
                    let stdout = if json_out {
                        format!("{env}\n")
                    } else {
                        format!("Error: {e}\n")
                    };
                    Some((1, stdout, String::new()))
                }
            }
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
        let vault = std::env::temp_dir().join(format!("pf_conflicts_test_{name}_{nanos}"));
        let _ = fs::remove_dir_all(&vault);
        fs::create_dir_all(vault.join(".paperforge").join("indexes")).unwrap();
        fs::create_dir_all(vault.join(".paperforge").join("ocr").join("KEY00001")).unwrap();
        fs::create_dir_all(vault.join("pdfs")).unwrap();
        fs::write(
            vault.join("pdfs").join("paper.pdf"),
            b"%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n",
        )
        .unwrap();
        fs::write(
            vault
                .join(".paperforge")
                .join("indexes")
                .join("formal-library.json"),
            serde_json::to_string_pretty(&json!({
                "items": [{
                    "zotero_key": "KEY00001",
                    "title": "Sample Paper",
                    "pdf_path": "pdfs/paper.pdf",
                    "ocr_status": "done",
                    "pdf_selection_conflict": false
                }]
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(
            vault.join(".paperforge").join("ocr").join("KEY00001").join("meta.json"),
            serde_json::to_string_pretty(&json!({
                "ocr_status": "done",
                "source_pdf": "pdfs/paper.pdf",
                "page_count": 1,
                "raw_version": {
                    "pdf_fingerprint": "sha256:0000000000000000000000000000000000000000000000000000000000000000"
                }
            }))
            .unwrap(),
        )
        .unwrap();
        let db_path = vault
            .join(".paperforge")
            .join("indexes")
            .join("paperforge.db");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE papers (zotero_key TEXT PRIMARY KEY, ocr_status TEXT);
             CREATE TABLE ocr_catalog (zotero_key TEXT PRIMARY KEY, ocr_status TEXT, plan_facts_json TEXT, updated_at TEXT);
             INSERT INTO papers VALUES ('KEY00001', 'done');
             INSERT INTO ocr_catalog VALUES ('KEY00001', 'done', '{\"source_issue\":\"source_conflict\"}', '');",
        )
        .unwrap();
        vault
    }

    #[test]
    fn lists_and_resolves_fingerprint_conflict_via_accept_existing() {
        let vault = make_temp_vault("accept");
        let (rc, out, _) = try_handle_ocr_conflicts_cli(
            &vault,
            &["ocr".into(), "conflicts".into(), "--json".into()],
        )
        .unwrap();
        assert_eq!(rc, 0);
        let parsed: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["data"]["total"], 1);
        assert_eq!(
            parsed["data"]["conflicts"][0]["conflict_kind"],
            "fingerprint_drift"
        );
        assert_eq!(
            parsed["data"]["conflicts"][0]["recommended_action"],
            "accept_existing"
        );

        let (rc2, out2, _) = try_handle_ocr_conflicts_cli(
            &vault,
            &[
                "ocr".into(),
                "resolve-conflict".into(),
                "KEY00001".into(),
                "--action".into(),
                "accept_existing".into(),
                "--json".into(),
            ],
        )
        .unwrap();
        assert_eq!(rc2, 0, "out2={out2}");
        let res2: Value = serde_json::from_str(&out2).unwrap();
        assert_eq!(res2["data"]["resolved"], true);

        let after = list_ocr_conflicts(&vault, None);
        assert_eq!(after["total"], 0);

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn re_ocr_moves_dir_to_trash_and_marks_db_pending() {
        let vault = make_temp_vault("reocr");
        let (rc, out, _) = try_handle_ocr_conflicts_cli(
            &vault,
            &[
                "ocr".into(),
                "resolve-conflict".into(),
                "KEY00001".into(),
                "--action".into(),
                "re_ocr".into(),
                "--json".into(),
            ],
        )
        .unwrap();
        assert_eq!(rc, 0, "out={out}");
        assert!(!vault
            .join(".paperforge")
            .join("ocr")
            .join("KEY00001")
            .exists());
        let db_path = vault
            .join(".paperforge")
            .join("indexes")
            .join("paperforge.db");
        let conn = Connection::open(&db_path).unwrap();
        let status: String = conn
            .query_row(
                "SELECT ocr_status FROM papers WHERE zotero_key = 'KEY00001'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(status, "pending");
        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn pdf_selection_conflict_populates_candidates_and_resolves_via_lock_pdf() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("pf_conflicts_multi_{nanos}"));
        let _ = fs::remove_dir_all(&root);
        let vault = root.join("vault");
        let zotero_dir = root.join("zotero");
        fs::create_dir_all(vault.join(".paperforge").join("indexes")).unwrap();
        fs::create_dir_all(zotero_dir.join("storage").join("ATTMAIN1")).unwrap();
        fs::create_dir_all(zotero_dir.join("storage").join("ATTSUPP2")).unwrap();

        let main_pdf = zotero_dir
            .join("storage")
            .join("ATTMAIN1")
            .join("manuscript.pdf");
        let supp_pdf = zotero_dir
            .join("storage")
            .join("ATTSUPP2")
            .join("supplement.pdf");
        fs::write(
            &main_pdf,
            b"%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n2 0 obj << /Type /Page >> endobj\n3 0 obj << /Type /Page >> endobj\n",
        )
        .unwrap();
        fs::write(&supp_pdf, b"%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n").unwrap();

        // Populate minimal Zotero SQLite with 2 PDF attachments for MULTI001
        let zdb = Connection::open(zotero_dir.join("zotero.sqlite")).unwrap();
        zdb.execute_batch(
            "CREATE TABLE items (itemID INTEGER PRIMARY KEY, key TEXT NOT NULL);
             CREATE TABLE itemAttachments (itemID INTEGER PRIMARY KEY, parentItemID INTEGER, contentType TEXT, path TEXT);
             CREATE TABLE deletedItems (itemID INTEGER PRIMARY KEY);
             INSERT INTO items VALUES (1, 'MULTI001'), (2, 'ATTMAIN1'), (3, 'ATTSUPP2');
             INSERT INTO itemAttachments VALUES
               (2, 1, 'application/pdf', 'storage:manuscript.pdf'),
               (3, 1, 'application/pdf', 'storage:supplement.pdf');",
        )
        .unwrap();
        drop(zdb);

        fs::write(
            vault.join("paperforge.json"),
            serde_json::to_string_pretty(&json!({
                "schema_version": 2,
                "vault_config": { "system_dir": ".paperforge" },
                "zotero_data_dir": zotero_dir.to_string_lossy()
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(
            vault
                .join(".paperforge")
                .join("indexes")
                .join("formal-library.json"),
            serde_json::to_string_pretty(&json!({
                "items": [{
                    "zotero_key": "MULTI001",
                    "title": "Ambiguous Multi-PDF Paper",
                    "pdf_path": main_pdf.to_string_lossy(),
                    "ocr_status": "pending",
                    "pdf_selection_conflict": true
                }]
            }))
            .unwrap(),
        )
        .unwrap();

        let (rc, out, _) = try_handle_ocr_conflicts_cli(
            &vault,
            &[
                "ocr".into(),
                "conflicts".into(),
                "MULTI001".into(),
                "--json".into(),
            ],
        )
        .unwrap();
        assert_eq!(rc, 0, "out={out}");
        let parsed: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["data"]["total"], 1);
        let conflict = &parsed["data"]["conflicts"][0];
        assert_eq!(conflict["conflict_kind"], "pdf_selection_conflict");
        assert_eq!(conflict["recommended_action"], "lock_pdf");

        let cands = conflict["candidates"]
            .as_array()
            .expect("candidates must be array");
        assert_eq!(cands.len(), 2, "expected 2 PDF candidates: {cands:?}");
        // Sorted by pages desc: manuscript.pdf (3p) first, supplement.pdf (1p) second
        assert_eq!(cands[0]["filename"], "manuscript.pdf");
        assert_eq!(cands[0]["pages"], 3);
        assert!(cands[0]["size_bytes"].as_u64().unwrap_or(0) > 0);
        let chosen_locator = cands[0]["locator"].as_str().unwrap().to_string();
        assert!(!chosen_locator.is_empty());
        assert_eq!(cands[1]["filename"], "supplement.pdf");
        assert_eq!(cands[1]["pages"], 1);

        // Lock the selected candidate and verify conflict is resolved
        let (rc2, out2, _) = try_handle_ocr_conflicts_cli(
            &vault,
            &[
                "ocr".into(),
                "resolve-conflict".into(),
                "MULTI001".into(),
                "--action".into(),
                "lock_pdf".into(),
                "--locator".into(),
                chosen_locator,
                "--json".into(),
            ],
        )
        .unwrap();
        assert_eq!(rc2, 0, "out2={out2}");
        let res2: Value = serde_json::from_str(&out2).unwrap();
        assert_eq!(res2["data"]["resolved"], true);

        let after = list_ocr_conflicts(&vault, Some(&["MULTI001".into()]));
        assert_eq!(after["total"], 0);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn resolve_ocr_conflict_rejects_unsafe_keys() {
        let vault = std::env::temp_dir().join("pf-conflict-unsafe-key");
        for bad in ["", ".", "..", "../escape", "a/b", r"a\b", "C:evil"] {
            let err = resolve_ocr_conflict(&vault, bad, "accept_existing", "")
                .expect_err("unsafe key must be rejected");
            assert!(err.contains("Invalid or unsafe"), "bad={bad} err={err}");
        }
    }

    #[test]
    fn test_sch004_si_pdf_is_isolated_and_never_outranks_shorter_main_manuscript() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("pf_conflicts_sch004_si_{nanos}"));
        let _ = fs::remove_dir_all(&root);
        let vault = root.join("vault");
        let ws = vault
            .join("Literature")
            .join("Ortho")
            .join("SIKEY001 - Paper");
        fs::create_dir_all(vault.join(".paperforge").join("indexes")).unwrap();
        fs::create_dir_all(&ws).unwrap();

        let mk_pdf = |pages: usize, stream_text: &str| -> Vec<u8> {
            use flate2::write::ZlibEncoder;
            use flate2::Compression;
            use std::io::Write;
            let mut pdf = Vec::from(b"%PDF-1.4\n".as_slice());
            for i in 1..=pages {
                pdf.extend_from_slice(format!("{i} 0 obj << /Type /Page >> endobj\n").as_bytes());
            }
            if !stream_text.is_empty() {
                let content = format!("BT ({stream_text}) Tj ET");
                let mut enc = ZlibEncoder::new(Vec::new(), Compression::default());
                enc.write_all(content.as_bytes()).unwrap();
                let compressed = enc.finish().unwrap();
                let obj_id = pages + 1;
                pdf.extend_from_slice(
                    format!("{obj_id} 0 obj << /Filter /FlateDecode >>\nstream\n").as_bytes(),
                );
                pdf.extend_from_slice(&compressed);
                pdf.extend_from_slice(b"\nendstream\nendobj\n");
            }
            pdf
        };
        let main_pdf = ws.join("manuscript.pdf");
        let zh_si_pdf = ws.join("补充材料.pdf");
        let moesm_pdf = ws.join("41586_2024_MOESM1_ESM.pdf");
        let plos_si_pdf = ws.join("pone.0310001.s001.pdf");
        fs::write(
            &main_pdf,
            mk_pdf(
                2,
                "Main Paper with Longer SI Abstract Introduction Conclusions doi:10.1038/s41586-024-00001-1",
            ),
        )
        .unwrap();
        // Unseen-language empty PDF stays conservatively `uncertain` and ranks after `main_candidate`
        fs::write(&zh_si_pdf, mk_pdf(4, "")).unwrap();
        fs::write(
            &moesm_pdf,
            mk_pdf(6, "Supplementary Information Figure S1 Table S1"),
        )
        .unwrap();
        fs::write(&plos_si_pdf, mk_pdf(4, "Supplementary Data Table S1")).unwrap();

        fs::write(
            vault.join("paperforge.json"),
            serde_json::to_string_pretty(&json!({
                "schema_version": 2,
                "vault_config": { "system_dir": ".paperforge", "literature_dir": "Literature" }
            }))
            .unwrap(),
        )
        .unwrap();
        let entry = json!({
            "zotero_key": "SIKEY001",
            "title": "Main Paper with Longer SI",
            "doi": "10.1038/s41586-024-00001-1",
            "paper_root": "Literature/Ortho/SIKEY001 - Paper",
            "pdf_path": main_pdf.to_string_lossy(),
            "pdf_selection_conflict": true
        });
        let cands = collect_pdf_candidates_for_paper(&vault, "SIKEY001", &entry);
        assert_eq!(cands.len(), 4);
        assert_eq!(cands[0]["filename"], "manuscript.pdf");
        assert_eq!(cands[0]["pdf_role"], "main_candidate");
        assert_eq!(cands[0]["is_supplementary"], false);
        assert_eq!(cands[0]["pages"], 2);
        assert_eq!(cands[1]["filename"], "补充材料.pdf");
        assert_eq!(cands[1]["pdf_role"], "uncertain");
        assert_eq!(cands[1]["is_supplementary"], false);
        for si in &cands[2..] {
            assert_eq!(si["pdf_role"], "supplementary");
            assert_eq!(si["is_supplementary"], true);
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn byte_identical_duplicate_zotero_pdfs_collapse_and_auto_reconcile() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("pf_conflicts_dup_sha_{nanos}"));
        let _ = fs::remove_dir_all(&root);
        let vault = root.join("vault");
        let zotero_dir = root.join("zotero");
        fs::create_dir_all(vault.join(".paperforge").join("indexes")).unwrap();
        fs::create_dir_all(zotero_dir.join("storage").join("ATTA0001")).unwrap();
        fs::create_dir_all(zotero_dir.join("storage").join("ATTB0002")).unwrap();

        let bytes = b"%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n2 0 obj << /Type /Page >> endobj\n% identical copy\n";
        let pdf_a = zotero_dir
            .join("storage")
            .join("ATTA0001")
            .join("paper.pdf");
        let pdf_b = zotero_dir
            .join("storage")
            .join("ATTB0002")
            .join("paper.pdf");
        fs::write(&pdf_a, bytes).unwrap();
        fs::write(&pdf_b, bytes).unwrap();

        let zdb = Connection::open(zotero_dir.join("zotero.sqlite")).unwrap();
        zdb.execute_batch(
            "CREATE TABLE items (itemID INTEGER PRIMARY KEY, key TEXT NOT NULL);
             CREATE TABLE itemAttachments (itemID INTEGER PRIMARY KEY, parentItemID INTEGER, contentType TEXT, path TEXT);
             CREATE TABLE deletedItems (itemID INTEGER PRIMARY KEY);
             INSERT INTO items VALUES (1, 'DUPKEY01'), (2, 'ATTA0001'), (3, 'ATTB0002');
             INSERT INTO itemAttachments VALUES
               (2, 1, 'application/pdf', 'storage:paper.pdf'),
               (3, 1, 'application/pdf', 'storage:paper.pdf');",
        )
        .unwrap();
        drop(zdb);

        fs::write(
            vault.join("paperforge.json"),
            serde_json::to_string_pretty(&json!({
                "schema_version": 2,
                "vault_config": { "system_dir": ".paperforge" },
                "zotero_data_dir": zotero_dir.to_string_lossy()
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(
            vault
                .join(".paperforge")
                .join("indexes")
                .join("formal-library.json"),
            serde_json::to_string_pretty(&json!({
                "items": [{
                    "zotero_key": "DUPKEY01",
                    "title": "Duplicate Identical PDF Paper",
                    "pdf_path": pdf_b.to_string_lossy(),
                    "ocr_status": "done",
                    "pdf_selection_conflict": true
                }]
            }))
            .unwrap(),
        )
        .unwrap();

        let res = list_ocr_conflicts(&vault, Some(&["DUPKEY01".into()]));
        assert_eq!(res["total"], 0, "identical copies must not conflict: {res}");
        assert_eq!(
            res["stale_reconciled"],
            json!(["DUPKEY01"]),
            "stale conflict flag must auto-reconcile"
        );
        assert_eq!(
            has_distinct_zotero_pdf_attachments(&zotero_dir, "DUPKEY01"),
            Some(false)
        );
        // Preferred active pdf_path (pdf_b) should be preserved
        let entry = json!({
            "zotero_key": "DUPKEY01",
            "pdf_path": pdf_b.to_string_lossy(),
            "pdf_selection_conflict": true
        });
        let cands = collect_pdf_candidates_for_paper(&vault, "DUPKEY01", &entry);
        assert_eq!(cands.len(), 1);
        assert!(
            cands[0]["path"].as_str().unwrap_or("").contains("ATTB0002"),
            "preferred active copy must win dedup: {cands:?}"
        );

        let lib_after: Value = serde_json::from_str(
            &fs::read_to_string(
                vault
                    .join(".paperforge")
                    .join("indexes")
                    .join("formal-library.json"),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(lib_after["items"][0]["pdf_selection_conflict"], false);

        let _ = fs::remove_dir_all(&root);
    }
}
