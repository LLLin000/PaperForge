//! Native Rust handlers for `reconcile`, `action`, `render`, and `repair` CLIs.
//!
//! Wire-format contracts:
//! - `reconcile` / `doctor --reconcile`: `PFResult` envelope with top-level `next_actions`.
//! - `action list` / `action describe`: `PFResult` envelope matching `ACTION_REGISTRY` (10 actions).
//! - `action preflight`: RAW JSON schema v1 (NOT `PFResult`).
//! - `render audit` / `render promote-r`: RAW JSON (NOT `PFResult`), `rc=1` on failure.
//! - `repair`: `PFResult` envelope, `rc=1` when divergences or path errors remain.

use crate::config_ops::{
    load_canonical_config, pf_err, pf_ok, resolve_vault_paths, strip_verbatim_prefix, PF_VERSION,
};
use crate::index_ops::{build_memory_db, read_formal_library_envelope};
use crate::mcp::{bump_vault_state_seq, format_unix_iso_utc};
use crate::ocr_artifact::{has_nonempty_fulltext, read_ocr_manifest, resolve_fulltext_md, resolve_raw_truth};
use crate::platform::{acquire_advisory_lock, atomic_write_bytes};
use crate::query_ops::{
    open_readonly_db, resolve_engine_dir, resolve_pdf_for_key, table_columns, table_exists,
};
use crate::supervisor::NativeControlDaemon;
use rusqlite::{params, Connection, OpenFlags};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const CURRENT_RECONCILE_EPOCH: i64 = 2;
const CURRENT_SCHEMA_VERSION: i64 = 7;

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

fn normalize_relpath_value(raw: &str) -> String {
    if raw.is_empty() {
        return String::new();
    }
    let is_wiki = raw.starts_with("[[") && raw.ends_with("]]");
    let inner = if is_wiki {
        &raw[2..raw.len() - 2]
    } else {
        raw
    };
    let mut norm = inner.replace('\\', "/").trim().to_string();
    while let Some(s) = norm.strip_prefix("./") {
        norm = s.to_string();
    }
    while norm.contains("//") {
        norm = norm.replace("//", "/");
    }
    norm = norm.replace(".paperforge/.paperforge/", ".paperforge/");
    for dup in [
        "Resources/Literature/Literature/",
        "03_Resources/Literature/Literature/",
    ] {
        let single = dup.replacen("/Literature/", "/", 1);
        while norm.contains(dup) {
            norm = norm.replace(dup, &single);
        }
    }
    if is_wiki {
        format!("[[{norm}]]")
    } else {
        norm
    }
}

fn path_exists_in_vault(vault: &Path, raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return false;
    }
    let inner = trimmed
        .strip_prefix("[[")
        .and_then(|s| s.strip_suffix("]]"))
        .map(str::trim)
        .unwrap_or(trimmed);
    let p = Path::new(inner);
    if p.is_absolute() {
        p.exists()
    } else {
        vault.join(p).exists()
    }
}

// ---------------------------------------------------------------------------
// Reconcile (epoch-2 derived-state reconciliation; never touches user notes/JSONL)
// ---------------------------------------------------------------------------

pub fn handle_reconcile_native(vault: &Path, scope: Option<&str>, apply: bool) -> Value {
    let engine_root = resolve_engine_dir(vault);
    let ocr_root = ocr_root_for_vault(vault);
    let db_path = engine_root.join("indexes").join("paperforge.db");
    let idx_path = engine_root.join("indexes").join("formal-library.json");
    let manifest_path = engine_root.join("vault-manifest.json");

    let key_filter: Option<BTreeSet<String>> = scope
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("all"))
        .map(|s| {
            s.split(',')
                .map(str::trim)
                .filter(|k| !k.is_empty())
                .map(String::from)
                .collect()
        });

    let mut global_reasons: Vec<String> = Vec::new();
    let mut memory_ok = true;
    if !db_path.is_file() {
        memory_ok = false;
        global_reasons.push("memory.db_missing".to_string());
    } else if let Ok(conn) = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
    {
        let _ = conn.busy_timeout(Duration::from_millis(1500));
        let ver: i64 = conn
            .query_row("SELECT value FROM meta WHERE key = 'schema_version'", [], |r| {
                r.get::<_, String>(0)
            })
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        if ver != CURRENT_SCHEMA_VERSION {
            memory_ok = false;
            global_reasons.push(format!(
                "memory.schema_mismatch({ver}->{CURRENT_SCHEMA_VERSION})"
            ));
        }
    } else {
        memory_ok = false;
        global_reasons.push("memory.unreadable".to_string());
    }

    let items = read_formal_library_envelope(vault)
        .map(|(its, _, _)| its)
        .unwrap_or_default();

    let mut index_paths_healed = 0usize;
    let mut papers_paths_healed = 0usize;
    let mut zombie_running_healed = 0usize;
    let mut catalog_synced = 0usize;
    let mut epoch_updated = false;
    let mut diagnostics: Vec<String> = Vec::new();
    let mut per_paper: Map<String, Value> = Map::new();
    let mut facet_summary: BTreeMap<String, i64> = BTreeMap::from([
        ("current".to_string(), 0),
        ("stale".to_string(), 0),
        ("missing".to_string(), 0),
        ("unknown".to_string(), 0),
    ]);

    let db_ocr_status: HashMap<String, String> = if db_path.is_file() {
        Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .ok()
            .and_then(|conn| {
                let mut stmt = conn
                    .prepare("SELECT zotero_key, coalesce(ocr_status, '') FROM papers")
                    .ok()?;
                let rows = stmt
                    .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                    .ok()?;
                Some(rows.flatten().collect())
            })
            .unwrap_or_default()
    } else {
        HashMap::new()
    };

    let mut needed_ocr_keys = Vec::new();
    let mut needed_memory_keys = Vec::new();

    for item in &items {
        let key = item
            .get("zotero_key")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if key.is_empty() {
            continue;
        }
        if let Some(ref flt) = key_filter {
            if !flt.contains(key) {
                continue;
            }
        }
        let paper_ocr_dir = ocr_root.join(key);
        let has_ft = has_nonempty_fulltext(&paper_ocr_dir);
        let has_raw = resolve_raw_truth(&paper_ocr_dir).is_some();
        let manifest = read_ocr_manifest(&paper_ocr_dir);
        let idx_status = item
            .get("ocr_status")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        let ocr_state = if has_ft && has_raw {
            if manifest.as_ref().map(|m| m.derived_stale).unwrap_or(false) {
                "stale"
            } else {
                "current"
            }
        } else if idx_status == "running" || idx_status == "processing" {
            "running"
        } else if item.get("has_pdf").and_then(Value::as_bool) == Some(false) {
            "unknown"
        } else {
            "missing"
        };
        let retrieval_state = if !memory_ok {
            "unknown"
        } else if let Some(dbs) = db_ocr_status.get(key) {
            if dbs.eq_ignore_ascii_case(&idx_status) || (has_ft && dbs == "done") {
                "current"
            } else {
                "stale"
            }
        } else {
            "missing"
        };
        let vector_state = "not_required";

        *facet_summary.entry(ocr_state.to_string()).or_insert(0) += 1;
        *facet_summary.entry(retrieval_state.to_string()).or_insert(0) += 1;
        *facet_summary.entry(vector_state.to_string()).or_insert(0) += 1;

        let mut reasons: Vec<String> = Vec::new();
        if !memory_ok {
            reasons.push("blocked_global:memory_substrate".into());
        } else {
            if ocr_state == "missing" || ocr_state == "stale" {
                needed_ocr_keys.push(key.to_string());
            }
            if retrieval_state == "missing" || retrieval_state == "stale" {
                needed_memory_keys.push(key.to_string());
            }
        }
        per_paper.insert(
            key.to_string(),
            json!({
                "ocr": ocr_state,
                "retrieval": retrieval_state,
                "vector": vector_state,
                "reasons": reasons,
            }),
        );
    }

    if apply {
        // 1. Heal duplicated/malformed derived path fields in formal-library.json (never touches user notes/JSONL).
        let path_fields = [
            "main_note_path",
            "note_path",
            "paper_root",
            "pdf_path",
            "fulltext_path",
            "ocr_md_path",
            "ocr_json_path",
            "ai_path",
            "deep_reading_md_path",
        ];
        if idx_path.is_file() {
            let lock_path = PathBuf::from(format!("{}.lock", idx_path.to_string_lossy()));
            if let Ok(_g) = acquire_advisory_lock(&lock_path, 5000) {
                if let Ok(raw) = fs::read_to_string(&idx_path) {
                    if let Ok(mut doc) = serde_json::from_str::<Value>(&raw) {
                        let mut changed = false;
                        if let Some(arr) = doc.get_mut("items").and_then(Value::as_array_mut) {
                            for entry in arr.iter_mut() {
                                let Some(obj) = entry.as_object_mut() else {
                                    continue;
                                };
                                let key = obj
                                    .get("zotero_key")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .trim()
                                    .to_string();
                                if key.is_empty() {
                                    continue;
                                }
                                if let Some(ref flt) = key_filter {
                                    if !flt.contains(&key) {
                                        continue;
                                    }
                                }
                                for field in path_fields {
                                    if let Some(s) = obj.get(field).and_then(Value::as_str) {
                                        let norm = normalize_relpath_value(s);
                                        if norm != s {
                                            obj.insert(field.into(), Value::String(norm));
                                            index_paths_healed += 1;
                                            changed = true;
                                        }
                                    }
                                }
                                let ocr_dir = ocr_root.join(&key);
                                if let Some(ft) = resolve_fulltext_md(&ocr_dir) {
                                    let cur_ft = obj
                                        .get("fulltext_path")
                                        .and_then(Value::as_str)
                                        .unwrap_or("");
                                    if !cur_ft.is_empty() && !path_exists_in_vault(vault, cur_ft) {
                                        let rel = ft
                                            .strip_prefix(vault)
                                            .map(|p| p.to_string_lossy().replace('\\', "/"))
                                            .unwrap_or_else(|_| {
                                                ft.to_string_lossy().replace('\\', "/")
                                            });
                                        obj.insert("fulltext_path".into(), Value::String(rel));
                                        index_paths_healed += 1;
                                        changed = true;
                                    }
                                }
                            }
                        }
                        if changed {
                            if let Ok(bytes) = serde_json::to_vec_pretty(&doc) {
                                let _ = atomic_write_bytes(&idx_path, &bytes);
                            }
                        }
                    }
                }
            }
        }

        // 2. Reconcile SQLite ONLY when paperforge.db already exists (never create an empty DB).
        if db_path.is_file() {
            let lock_path = PathBuf::from(format!("{}.write.lock", db_path.to_string_lossy()));
            if let Ok(_g) = acquire_advisory_lock(&lock_path, 5000) {
                if let Ok(conn) = Connection::open_with_flags(
                    &db_path,
                    OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
                ) {
                    let _ = conn.busy_timeout(Duration::from_millis(3000));
                    let has_active_ocr: bool = conn
                        .query_row(
                            "SELECT 1 FROM engine_jobs WHERE lower(trim(coalesce(status,''))) = 'running' AND lower(coalesce(job_type,'')) LIKE '%ocr%' LIMIT 1",
                            [],
                            |r| r.get::<_, i64>(0),
                        )
                        .is_ok();

                    // Heal normalized paths + zombie running statuses in `papers`.
                    if let Ok(mut stmt) = conn.prepare(
                        "SELECT zotero_key, coalesce(ocr_status,''), coalesce(main_note_path,''), coalesce(note_path,''), coalesce(paper_root,''), coalesce(fulltext_path,'') FROM papers",
                    ) {
                        let rows: Vec<(String, String, String, String, String, String)> = stmt
                            .query_map([], |r| {
                                Ok((
                                    r.get(0)?,
                                    r.get(1)?,
                                    r.get(2)?,
                                    r.get(3)?,
                                    r.get(4)?,
                                    r.get(5)?,
                                ))
                            })
                            .map(|it| it.flatten().collect())
                            .unwrap_or_default();
                        drop(stmt);

                        for (k, st, mn, np, pr, ft) in rows {
                            if let Some(ref flt) = key_filter {
                                if !flt.contains(&k) {
                                    continue;
                                }
                            }
                            let n_mn = normalize_relpath_value(&mn);
                            let n_np = normalize_relpath_value(&np);
                            let n_pr = normalize_relpath_value(&pr);
                            let n_ft = normalize_relpath_value(&ft);
                            if n_mn != mn || n_np != np || n_pr != pr || n_ft != ft {
                                let _ = conn.execute(
                                    "UPDATE papers SET main_note_path = ?1, note_path = ?2, paper_root = ?3, fulltext_path = ?4 WHERE zotero_key = ?5",
                                    params![n_mn, n_np, n_pr, n_ft, k],
                                );
                                papers_paths_healed += 1;
                            }
                            if !has_active_ocr && st.eq_ignore_ascii_case("running") {
                                let pdir = ocr_root.join(&k);
                                let new_st = if has_nonempty_fulltext(&pdir)
                                    && resolve_raw_truth(&pdir).is_some()
                                {
                                    "done"
                                } else {
                                    "interrupted"
                                };
                                let _ = conn.execute(
                                    "UPDATE papers SET ocr_status = ?1, updated_at = ?2 WHERE zotero_key = ?3",
                                    params![new_st, now_utc_iso(), k],
                                );
                                zombie_running_healed += 1;
                            }
                            // Sync lightweight ocr_catalog presence if table exists.
                            let pdir = ocr_root.join(&k);
                            let ft_i = i64::from(has_nonempty_fulltext(&pdir));
                            let raw_i = i64::from(resolve_raw_truth(&pdir).is_some());
                            let mm = read_ocr_manifest(&pdir);
                            let cat_st = mm
                                .as_ref()
                                .map(|m| m.status.clone())
                                .unwrap_or_else(|| st.clone());
                            let _ = conn.execute(
                                "UPDATE ocr_catalog SET ocr_status = ?1, has_fulltext = ?2, tier0_truth_intact = ?3, updated_at = ?4 WHERE zotero_key = ?5",
                                params![cat_st, ft_i, raw_i, now_utc_iso(), k],
                            );
                            catalog_synced += 1;
                        }
                    }

                    // Keep workspace_registry main_note_relpath normalized without creating missing user notes.
                    if let Ok(mut stmt) = conn.prepare(
                        "SELECT zotero_key, workspace_relpath, main_note_relpath FROM workspace_registry",
                    ) {
                        let wrows: Vec<(String, String, String)> = stmt
                            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                            .map(|it| it.flatten().collect())
                            .unwrap_or_default();
                        drop(stmt);
                        for (k, wr, mr) in wrows {
                            let n_wr = normalize_relpath_value(&wr);
                            let n_mr = normalize_relpath_value(&mr);
                            if n_wr != wr || n_mr != mr {
                                let _ = conn.execute(
                                    "UPDATE workspace_registry SET workspace_relpath = ?1, main_note_relpath = ?2, verified_at = ?3 WHERE zotero_key = ?4",
                                    params![n_wr, n_mr, now_utc_iso(), k],
                                );
                            }
                        }
                    }
                }
            }
        }

        // 3. Stamp reconcile_epoch=2 on vault-manifest.json.
        let mut manifest = read_json_object(&manifest_path);
        let prev_epoch = manifest
            .get("reconcile_epoch")
            .and_then(Value::as_i64)
            .unwrap_or(0);
        if prev_epoch < CURRENT_RECONCILE_EPOCH {
            manifest.insert("reconcile_epoch".into(), json!(CURRENT_RECONCILE_EPOCH));
            manifest.insert("reconciled_at".into(), Value::String(now_utc_iso()));
            if let Ok(bytes) = serde_json::to_vec_pretty(&Value::Object(manifest)) {
                if atomic_write_bytes(&manifest_path, &bytes).is_ok() {
                    epoch_updated = true;
                }
            }
        }

        let _ = bump_vault_state_seq(vault, "reconcile", &[]);
    }

    let mut next_actions: Vec<Value> = Vec::new();
    if !memory_ok {
        next_actions.push(json!({
            "action_id": "memory.build",
            "scope": { "kind": "all" },
            "trigger_reason_code": "substrate.memory_incompatible",
            "trigger_reason": "Memory substrate requires a full build",
        }));
    } else {
        if !needed_memory_keys.is_empty() {
            next_actions.push(json!({
                "action_id": "memory.build",
                "scope": { "kind": "papers", "keys": needed_memory_keys },
                "trigger_reason_code": "retrieval.stale",
                "trigger_reason": "One or more papers need retrieval index refresh",
            }));
        }
        if !needed_ocr_keys.is_empty() {
            next_actions.push(json!({
                "action_id": "ocr.run",
                "scope": { "kind": "papers", "keys": needed_ocr_keys },
                "trigger_reason_code": "ocr.missing",
                "trigger_reason": "One or more papers are missing current OCR artifacts",
            }));
        }
    }
    if index_paths_healed > 0 || papers_paths_healed > 0 || zombie_running_healed > 0 {
        diagnostics.push(format!(
            "reconcile.healed:index_paths={index_paths_healed},db_paths={papers_paths_healed},zombies={zombie_running_healed}"
        ));
    }

    let scope_json = match key_filter {
        Some(keys) => json!({ "kind": "papers", "keys": keys.into_iter().collect::<Vec<_>>() }),
        None => json!({ "kind": "all" }),
    };
    let mut env = pf_ok(
        "reconcile",
        json!({
            "schema_version": 1,
            "reconcile_epoch": CURRENT_RECONCILE_EPOCH,
            "applied": apply,
            "vault": vault.to_string_lossy(),
            "scope": scope_json,
            "global": {
                "memory_substrate_ok": memory_ok,
                "vector_substrate_ok": memory_ok,
                "reasons": global_reasons,
            },
            "facet_summary": facet_summary,
            "per_paper": per_paper,
            "diagnostics": diagnostics,
            "healed": {
                "index_paths": index_paths_healed,
                "papers_paths": papers_paths_healed,
                "zombie_running": zombie_running_healed,
                "ocr_catalog_synced": catalog_synced,
                "epoch_updated": epoch_updated,
            },
        }),
    );
    if let Some(obj) = env.as_object_mut() {
        obj.insert("next_actions".into(), Value::Array(next_actions));
    }
    env
}

pub fn try_handle_reconcile_cli(vault: &Path, argv: &[String]) -> Option<(i32, String, String)> {
    let first = argv.first().map(String::as_str)?;
    let mut json_out = false;
    let mut apply = false;
    let mut keys: Vec<String> = Vec::new();
    let mut scope_opt: Option<String> = None;

    if first == "reconcile" {
        let mut i = 1;
        while i < argv.len() {
            match argv[i].as_str() {
                "--json" => json_out = true,
                "--apply" => apply = true,
                "--scope" => {
                    scope_opt = Some(argv.get(i + 1)?.trim().to_string());
                    i += 1;
                }
                s if s.starts_with("--scope=") => {
                    scope_opt = Some(s.strip_prefix("--scope=")?.trim().to_string());
                }
                "--key" => {
                    let k = argv.get(i + 1)?.trim();
                    if !k.is_empty() {
                        keys.push(k.to_string());
                    }
                    i += 1;
                }
                s if s.starts_with("--key=") => {
                    let k = s.strip_prefix("--key=")?.trim();
                    if !k.is_empty() {
                        keys.push(k.to_string());
                    }
                }
                _ => return None,
            }
            i += 1;
        }
    } else if first == "doctor" {
        let mut has_reconcile = false;
        for arg in &argv[1..] {
            match arg.as_str() {
                "--reconcile" => has_reconcile = true,
                "--apply" | "--force" => apply = true,
                "--json" => json_out = true,
                _ => return None,
            }
        }
        if !has_reconcile {
            return None;
        }
    } else {
        return None;
    }

    let scope = if !keys.is_empty() {
        Some(keys.join(","))
    } else {
        scope_opt
    };
    let env = handle_reconcile_native(vault, scope.as_deref(), apply);
    let stdout = if json_out {
        format!("{env}\n")
    } else {
        let g = &env["data"]["global"];
        format!(
            "Reconcile — memory_ok={} vector_ok={} applied={}\n",
            g["memory_substrate_ok"], g["vector_substrate_ok"], apply
        )
    };
    Some((0, stdout, String::new()))
}

// ---------------------------------------------------------------------------
// Action Registry (exact 10 registered actions from paperforge/actions/registry.py)
// ---------------------------------------------------------------------------

struct ActionMeta {
    action_id: &'static str,
    label_code: &'static str,
    description_code: &'static str,
    scope_kinds: &'static [&'static str],
    cost: &'static str,
    impact: &'static str,
    confirmation: &'static str,
    automatic: bool,
    interruptible: bool,
    execution_mode: &'static str,
}

const ACTION_REGISTRY: &[ActionMeta] = &[
    ActionMeta {
        action_id: "embed.build",
        label_code: "action.embed.build",
        description_code: "action.embed.build.description",
        scope_kinds: &["all"],
        cost: "remote_possible",
        impact: "mutating",
        confirmation: "required",
        automatic: false,
        interruptible: true,
        execution_mode: "stream",
    },
    ActionMeta {
        action_id: "embed.resume",
        label_code: "action.embed.resume",
        description_code: "action.embed.resume.description",
        scope_kinds: &["all", "papers"],
        cost: "remote_possible",
        impact: "mutating",
        confirmation: "required",
        automatic: false,
        interruptible: true,
        execution_mode: "stream",
    },
    ActionMeta {
        action_id: "foundation.repair",
        label_code: "action.foundation.repair",
        description_code: "action.foundation.repair.description",
        scope_kinds: &["all"],
        cost: "remote_possible",
        impact: "mutating",
        confirmation: "required",
        automatic: false,
        interruptible: true,
        execution_mode: "result",
    },
    ActionMeta {
        action_id: "foundation.update",
        label_code: "action.foundation.update",
        description_code: "action.foundation.update.description",
        scope_kinds: &["all"],
        cost: "remote_possible",
        impact: "mutating",
        confirmation: "required",
        automatic: false,
        interruptible: true,
        execution_mode: "stream",
    },
    ActionMeta {
        action_id: "library.prune",
        label_code: "action.library.prune",
        description_code: "action.library.prune.description",
        scope_kinds: &["all", "papers"],
        cost: "local",
        impact: "destructive",
        confirmation: "required",
        automatic: false,
        interruptible: true,
        execution_mode: "result",
    },
    ActionMeta {
        action_id: "memory.build",
        label_code: "action.memory.build",
        description_code: "action.memory.build.description",
        scope_kinds: &["all", "papers"],
        cost: "local",
        impact: "destructive",
        confirmation: "required",
        automatic: false,
        interruptible: true,
        execution_mode: "result",
    },
    ActionMeta {
        action_id: "memory.rebuild",
        label_code: "action.memory.rebuild",
        description_code: "action.memory.rebuild.description",
        scope_kinds: &["all"],
        cost: "local",
        impact: "destructive",
        confirmation: "required",
        automatic: false,
        interruptible: true,
        execution_mode: "result",
    },
    ActionMeta {
        action_id: "ocr.rebuild_derived",
        label_code: "action.ocr.rebuild_derived",
        description_code: "action.ocr.rebuild_derived.description",
        scope_kinds: &["all", "papers"],
        cost: "local",
        impact: "mutating",
        confirmation: "none",
        automatic: true,
        interruptible: true,
        execution_mode: "stream",
    },
    ActionMeta {
        action_id: "ocr.run",
        label_code: "action.ocr.run",
        description_code: "action.ocr.run.description",
        scope_kinds: &["all", "papers"],
        cost: "remote_possible",
        impact: "mutating",
        confirmation: "required",
        automatic: false,
        interruptible: true,
        execution_mode: "stream",
    },
];

fn find_action(action_id: &str) -> Option<&'static ActionMeta> {
    ACTION_REGISTRY.iter().find(|a| a.action_id == action_id)
}

fn action_descriptor(spec: &ActionMeta, scope_json: Value) -> Value {
    json!({
        "schema_version": 1,
        "action_id": spec.action_id,
        "label_code": spec.label_code,
        "description_code": spec.description_code,
        "scope": scope_json,
        "availability": "available",
        "availability_reason_code": "ready",
        "availability_reason": "ready",
        "cost": spec.cost,
        "impact": spec.impact,
        "confirmation": spec.confirmation,
        "automatic": spec.automatic,
        "interruptible": spec.interruptible,
        "execution_mode": spec.execution_mode,
        "preservation_facts": [],
        "replacement_facts": [],
    })
}

fn parse_action_scope_flags(argv: &[String], start: usize) -> Option<(String, Vec<String>, String, bool, bool)> {
    let mut scope_kind = "all".to_string();
    let mut keys: Vec<String> = Vec::new();
    let mut confirm = String::new();
    let mut json_out = false;
    let mut stream = false;
    let mut i = start;
    while i < argv.len() {
        match argv[i].as_str() {
            "--json" => json_out = true,
            "--stream" => stream = true,
            "--scope" => {
                scope_kind = argv.get(i + 1)?.trim().to_string();
                i += 1;
            }
            s if s.starts_with("--scope=") => {
                scope_kind = s.strip_prefix("--scope=")?.trim().to_string();
            }
            "--key" | "--keys" => {
                let raw = argv.get(i + 1)?.trim();
                for part in raw.split(',') {
                    let k = part.trim();
                    if !k.is_empty() {
                        keys.push(k.to_string());
                    }
                }
                i += 1;
            }
            s if s.starts_with("--key=") || s.starts_with("--keys=") => {
                let raw = s
                    .strip_prefix("--keys=")
                    .or_else(|| s.strip_prefix("--key="))?
                    .trim();
                for part in raw.split(',') {
                    let k = part.trim();
                    if !k.is_empty() {
                        keys.push(k.to_string());
                    }
                }
            }
            "--confirm" => {
                confirm = argv.get(i + 1)?.trim().to_string();
                i += 1;
            }
            s if s.starts_with("--confirm=") => {
                confirm = s.strip_prefix("--confirm=")?.trim().to_string();
            }
            "--follow" => {
                let val = argv.get(i + 1)?.trim();
                if val != "none" {
                    return None;
                }
                i += 1;
            }
            _ => return None,
        }
        i += 1;
    }
    Some((scope_kind, keys, confirm, json_out, stream))
}

pub fn try_handle_action_cli(
    daemon: &NativeControlDaemon,
    vault: &Path,
    argv: &[String],
) -> Option<(i32, String, String)> {
    if argv.first().map(String::as_str) != Some("action") {
        return None;
    }
    let verb = argv.get(1).map(String::as_str)?;
    match verb {
        "list" => {
            let mut json_out = false;
            for arg in &argv[2..] {
                match arg.as_str() {
                    "--json" => json_out = true,
                    _ => return None,
                }
            }
            let rows: Vec<Value> = ACTION_REGISTRY
                .iter()
                .map(|s| {
                    json!({
                        "action_id": s.action_id,
                        "label_code": s.label_code,
                        "scope_kinds": s.scope_kinds,
                        "cost": s.cost,
                        "impact": s.impact,
                        "confirmation": s.confirmation,
                        "automatic": s.automatic,
                        "execution_mode": s.execution_mode,
                    })
                })
                .collect();
            if json_out {
                let env = pf_ok("action.list", json!({ "actions": rows }));
                return Some((0, format!("{env}\n"), String::new()));
            }
            let mut text = String::new();
            for s in ACTION_REGISTRY {
                text.push_str(&format!(
                    "{:24} {:14} {:12} confirm={} auto={}\n",
                    s.action_id, s.cost, s.impact, s.confirmation, s.automatic
                ));
            }
            Some((0, text, String::new()))
        }
        "describe" => {
            let action_id = argv.get(2).map(String::as_str)?;
            let mut json_out = false;
            for arg in &argv[3..] {
                match arg.as_str() {
                    "--json" => json_out = true,
                    _ => return None,
                }
            }
            let Some(spec) = find_action(action_id) else {
                let env = pf_err(
                    "action.describe",
                    "action.unknown",
                    &format!("unknown action id: {action_id}"),
                    Value::Null,
                    &[],
                );
                let out = if json_out {
                    format!("{env}\n")
                } else {
                    format!("unknown action id: {action_id}\n")
                };
                return Some((2, out, String::new()));
            };
            let desc = action_descriptor(spec, json!({ "kind": "all" }));
            let out = if json_out {
                format!("{}\n", pf_ok("action.describe", desc))
            } else {
                format!(
                    "{} — {}\n  cost: {} | impact: {} | confirm: {}\n",
                    spec.action_id, "available", spec.cost, spec.impact, spec.confirmation
                )
            };
            Some((0, out, String::new()))
        }
        "preflight" => {
            let action_id = argv.get(2).map(String::as_str)?;
            let (scope_kind, keys, _confirm, json_out, _stream) =
                parse_action_scope_flags(argv, 3)?;
            let Some(spec) = find_action(action_id) else {
                return Some((
                    2,
                    String::new(),
                    format!("Error: unknown action {action_id}\n"),
                ));
            };
            if !spec.scope_kinds.contains(&scope_kind.as_str()) {
                return Some((
                    2,
                    String::new(),
                    format!("Error: action {action_id} does not accept scope kind '{scope_kind}'\n"),
                ));
            }
            let ocr_root = ocr_root_for_vault(vault);
            let mut per_key = Map::new();
            let (mut needed, mut noop, mut blocked, mut na) = (0i64, 0i64, 0i64, 0i64);
            let scope_json = if scope_kind == "papers" {
                if keys.is_empty() {
                    return Some((
                        2,
                        String::new(),
                        format!("Error: papers scope requires at least one key for {action_id}\n"),
                    ));
                }
                for k in &keys {
                    let pdir = ocr_root.join(k);
                    let app = if action_id == "ocr.rebuild_derived" {
                        if resolve_raw_truth(&pdir).is_some() {
                            needed += 1;
                            ("needed", "ready", "ready to rebuild derived OCR artifacts")
                        } else {
                            na += 1;
                            ("not_applicable", "raw_missing", "tier-0 raw truth missing")
                        }
                    } else if action_id == "ocr.run" {
                        if has_nonempty_fulltext(&pdir) {
                            noop += 1;
                            ("noop", "already_done", "OCR fulltext already exists")
                        } else {
                            needed += 1;
                            ("needed", "ocr_missing", "OCR fulltext missing")
                        }
                    } else {
                        needed += 1;
                        ("needed", "ready", "action applicable")
                    };
                    per_key.insert(
                        k.clone(),
                        json!({
                            "applicability": app.0,
                            "reason_code": app.1,
                            "reason": app.2,
                            "recommended_action_id": Value::Null,
                        }),
                    );
                }
                json!({ "kind": "papers", "keys": keys })
            } else {
                json!({ "kind": "all" })
            };
            let db_exists = resolve_engine_dir(vault)
                .join("indexes")
                .join("paperforge.db")
                .is_file();
            let (avail, avail_code, avail_reason) = if matches!(action_id, "embed.build" | "embed.resume") && !db_exists {
                blocked += 1;
                ("blocked", "memory_db_missing", "paperforge.db must exist before embedding")
            } else {
                ("available", "ready", "ready")
            };
            // RAW JSON wire format matching paperforge/commands/action.py:157-176
            let payload = json!({
                "schema_version": 1,
                "action_id": action_id,
                "scope": scope_json,
                "availability": avail,
                "availability_reason_code": avail_code,
                "availability_reason": avail_reason,
                "summary": {
                    "needed": needed,
                    "noop": noop,
                    "blocked": blocked,
                    "not_applicable": na,
                },
                "per_key": per_key,
            });
            let stdout = if json_out {
                format!("{}\n", serde_json::to_string_pretty(&payload).unwrap_or_default())
            } else {
                format!("Action: {action_id}\nAvailability: {avail} ({avail_code})\n  {avail_reason}\n")
            };
            Some((0, stdout, String::new()))
        }
        "run" => {
            let action_id = argv.get(2).map(String::as_str)?;
            let (scope_kind, keys, confirm, json_out, stream) =
                parse_action_scope_flags(argv, 3)?;
            if stream {
                return None;
            }
            let Some(spec) = find_action(action_id) else {
                let env = pf_err(
                    "action run",
                    "action.unknown",
                    &format!("unknown action id: {action_id}"),
                    Value::Null,
                    &[],
                );
                return Some((2, format!("{env}\n"), String::new()));
            };
            if !spec.scope_kinds.contains(&scope_kind.as_str())
                || (scope_kind == "papers" && keys.is_empty())
            {
                let env = pf_err(
                    "action run",
                    "action.scope_invalid",
                    &format!("invalid scope '{scope_kind}' for {action_id}"),
                    Value::Null,
                    &[],
                );
                return Some((2, format!("{env}\n"), String::new()));
            }
            let scope_json = if scope_kind == "papers" {
                json!({ "kind": "papers", "keys": keys })
            } else {
                json!({ "kind": "all" })
            };
            if spec.confirmation == "required" {
                if confirm.is_empty() {
                    let env = pf_err(
                        "action run",
                        "action.confirmation_required",
                        &format!("confirmation required for {action_id}"),
                        action_descriptor(spec, scope_json),
                        &[],
                    );
                    return Some((3, format!("{env}\n"), String::new()));
                }
                if confirm != action_id {
                    let env = pf_err(
                        "action run",
                        "action.confirmation_mismatch",
                        &format!("expected --confirm {action_id}, got {confirm}"),
                        Value::Null,
                        &[],
                    );
                    return Some((2, format!("{env}\n"), String::new()));
                }
            }

            match action_id {
                "memory.build" | "memory.rebuild" => {
                    let key_slice = if scope_kind == "papers" {
                        Some(keys.as_slice())
                    } else {
                        None
                    };
                    let (rc, res) = build_memory_db(vault, key_slice);
                    let out = if json_out {
                        format!("{res}\n")
                    } else if rc == 0 {
                        format!("ok: {action_id}\n")
                    } else {
                        format!("error: {action_id}\n")
                    };
                    Some((rc, out, String::new()))
                }
                "foundation.repair" => {
                    let res = handle_reconcile_native(vault, None, true);
                    let out = if json_out {
                        format!("{res}\n")
                    } else {
                        format!("ok: {action_id}\n")
                    };
                    Some((0, out, String::new()))
                }
                "ocr.rebuild_derived" => {
                    let target_keys: Vec<String> = if scope_kind == "papers" {
                        keys.clone()
                    } else {
                        let plan =
                            crate::ocr_upgrade_eval::handle_ocr_upgrades_native(vault, None);
                        plan.get("ocr_engine_upgrades")
                            .and_then(|u| u.get("candidates"))
                            .and_then(Value::as_array)
                            .map(|arr| {
                                arr.iter()
                                    .filter(|c| {
                                        c.get("action").and_then(Value::as_str) == Some("rebuild")
                                    })
                                    .filter_map(|c| {
                                        c.get("paper_key")
                                            .or_else(|| c.get("zotero_key"))
                                            .and_then(Value::as_str)
                                            .map(ToOwned::to_owned)
                                    })
                                    .collect()
                            })
                            .unwrap_or_default()
                    };
                    let mut submitted = Vec::new();
                    for k in &target_keys {
                        submitted.push(daemon.submit_structure_rebuild(vault, k, false));
                    }
                    let env = pf_ok(
                        "action run",
                        json!({
                            "action_id": action_id,
                            "scope": scope_kind,
                            "jobs": submitted,
                        }),
                    );
                    let out = if json_out {
                        format!("{env}\n")
                    } else {
                        format!("ok: {action_id}\n")
                    };
                    Some((0, out, String::new()))
                }
                "library.prune" => {
                    let eng = resolve_engine_dir(vault);
                    let ocr_root = ocr_root_for_vault(vault);
                    let mut targets: Vec<(PathBuf, String, u64)> = Vec::new();
                    let mut failed_keys: Vec<String> = Vec::new();
                    let mut errors_out: Vec<String> = Vec::new();
                    let mut no_ocr_keys: Vec<String> = Vec::new();
                    for k in &keys {
                        let clean = k.trim();
                        if clean.is_empty()
                            || clean.contains('/')
                            || clean.contains('\\')
                            || clean.contains("..")
                        {
                            failed_keys.push(k.clone());
                            errors_out.push(format!("unsafe paper key: {k}"));
                            continue;
                        }
                        let ocr_dir = ocr_root.join(clean);
                        if ocr_dir.exists() {
                            if crate::query_ops::is_symlink_or_reparse(&ocr_dir) {
                                failed_keys.push(clean.to_string());
                                errors_out.push(format!("refusing symlink ocr dir for {clean}"));
                                continue;
                            }
                            let bytes = crate::trash_engine::dir_disk_bytes(&ocr_dir);
                            targets.push((ocr_dir, clean.to_string(), bytes));
                        } else {
                            no_ocr_keys.push(clean.to_string());
                        }
                    }
                    let attempted_ocr: Vec<(PathBuf, String)> = targets
                        .iter()
                        .map(|(p, k, _)| (p.clone(), k.clone()))
                        .collect();
                    let cancel = std::sync::atomic::AtomicBool::new(false);
                    let (moved, _failed, q_errs, batch_id) = if !targets.is_empty() {
                        crate::trash_engine::quarantine_into_batch(
                            &eng,
                            targets,
                            "library.prune",
                            "removed",
                            "孤儿文献派生目录清理",
                            &cancel,
                            |_, _, _, _, _, _, _| {},
                        )
                    } else {
                        (0, 0, Vec::new(), None)
                    };
                    errors_out.extend(q_errs);
                    let mut succeeded_keys: Vec<String> = no_ocr_keys;
                    for (ocr_dir, pk) in attempted_ocr {
                        if !ocr_dir.exists() {
                            succeeded_keys.push(pk);
                        } else {
                            failed_keys.push(pk);
                        }
                    }
                    let db_path = eng.join("indexes").join("paperforge.db");
                    if db_path.is_file() && !succeeded_keys.is_empty() {
                        let lock_path =
                            PathBuf::from(format!("{}.write.lock", db_path.to_string_lossy()));
                        if let Ok(_g) = acquire_advisory_lock(&lock_path, 5000) {
                            if let Ok(conn) = Connection::open_with_flags(
                                &db_path,
                                OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
                            ) {
                                let _ = conn.busy_timeout(Duration::from_millis(3000));
                                let _ = conn.execute_batch("PRAGMA foreign_keys = ON;");
                                for pk in &succeeded_keys {
                                    let _ = conn.execute(
                                        "DELETE FROM papers WHERE zotero_key = ?1",
                                        [pk],
                                    );
                                    let _ = conn.execute(
                                        "DELETE FROM ocr_catalog WHERE zotero_key = ?1",
                                        [pk],
                                    );
                                }
                            }
                        }
                    }
                    let deleted = succeeded_keys;
                    if !deleted.is_empty() || moved > 0 {
                        let _ = bump_vault_state_seq(vault, "library.prune", &[]);
                    }
                    let env = pf_ok(
                        "action run",
                        json!({
                            "action_id": action_id,
                            "scope": scope_kind,
                            "deleted": deleted,
                            "moved_count": moved,
                            "failed_keys": failed_keys,
                            "trash_batch_id": batch_id,
                            "errors": errors_out,
                        }),
                    );
                    let rc = if failed_keys.is_empty() { 0 } else { 1 };
                    let out = if json_out {
                        format!("{env}\n")
                    } else if rc == 0 {
                        format!("ok: {action_id} (moved={moved})\n")
                    } else {
                        format!("error: {action_id} (failed={})\n", failed_keys.len())
                    };
                    Some((rc, out, String::new()))
                }
                _ => None,
            }
        }
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// Render Audit & Promote-R (RAW JSON wire format — NOT PFResult!)
// ---------------------------------------------------------------------------

fn read_paper_render_consistency(ocr_root: &Path, key: &str) -> Option<Value> {
    let pdir = ocr_root.join(key);
    for rel in ["render/render.consistency.json", "exports/consistency.json", "quality/consistency.json"] {
        let p = pdir.join(rel);
        if p.is_file() {
            if let Ok(raw) = fs::read_to_string(&p) {
                if let Ok(mut val) = serde_json::from_str::<Value>(&raw) {
                    if let Some(obj) = val.as_object_mut() {
                        if obj.get("state").and_then(Value::as_str).is_none() {
                            if let Some(st) = obj.get("status").and_then(Value::as_str).map(String::from) {
                                obj.insert("state".to_string(), Value::String(st.to_ascii_uppercase()));
                            }
                        }
                        obj.entry("paper_key".to_string())
                            .or_insert_with(|| Value::String(key.to_string()));
                        return Some(val);
                    }
                }
            }
        }
    }
    None
}

pub fn try_handle_render_cli(vault: &Path, argv: &[String]) -> Option<(i32, String, String)> {
    if argv.first().map(String::as_str) != Some("render") {
        return None;
    }
    let sub = argv.get(1).map(String::as_str)?;
    let ocr_root = ocr_root_for_vault(vault);

    match sub {
        "audit" => {
            let mut json_out = false;
            let mut keys: Vec<String> = Vec::new();
            let mut i = 2;
            while i < argv.len() {
                match argv[i].as_str() {
                    "--json" => json_out = true,
                    "--keys" => {
                        let mut j = i + 1;
                        while j < argv.len() && !argv[j].starts_with('-') {
                            for tok in argv[j].split(',') {
                                let k = tok.trim();
                                if !k.is_empty() {
                                    keys.push(k.to_string());
                                }
                            }
                            j += 1;
                        }
                        i = j - 1;
                    }
                    s if s.starts_with("--keys=") => {
                        for tok in s.strip_prefix("--keys=")?.split(',') {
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

            let target_keys: Vec<String> = if !keys.is_empty() {
                keys
            } else {
                let mut discovered = Vec::new();
                if let Ok(rd) = fs::read_dir(&ocr_root) {
                    for ent in rd.flatten() {
                        let name = ent.file_name().to_string_lossy().into_owned();
                        if !name.starts_with('.') && ent.path().is_dir() {
                            discovered.push(name);
                        }
                    }
                }
                discovered.sort();
                discovered
            };

            let mut reports: Vec<Value> = Vec::new();
            for k in &target_keys {
                let report = read_paper_render_consistency(&ocr_root, k)?;
                reports.push(report);
            }

            let failed = reports
                .iter()
                .filter(|r| r.get("state").and_then(Value::as_str) == Some("FAILED"))
                .count();
            let clean = reports
                .iter()
                .filter(|r| r.get("state").and_then(Value::as_str) == Some("CLEAN"))
                .count();
            let degraded = reports
                .iter()
                .filter(|r| r.get("state").and_then(Value::as_str) == Some("DEGRADED"))
                .count();
            let issues: usize = reports
                .iter()
                .map(|r| {
                    r.get("issues")
                        .and_then(Value::as_array)
                        .map(Vec::len)
                        .unwrap_or(0)
                })
                .sum();
            let state = if failed > 0 {
                "FAILED"
            } else if clean == reports.len() {
                "CLEAN"
            } else {
                "DEGRADED"
            };

            // RAW JSON matching paperforge/render_audit.py & paperforge/commands/render.py
            let result = json!({
                "render_consistency_schema_version": 1,
                "audit_algorithm_version": 4,
                "state": state,
                "papers": reports,
                "summary": {
                    "papers": reports.len(),
                    "clean": clean,
                    "degraded": degraded,
                    "failed": failed,
                    "issues": issues,
                },
            });
            let rc = if state == "FAILED" { 1 } else { 0 };
            let stdout = if json_out {
                format!("{}\n", serde_json::to_string_pretty(&result).unwrap_or_default())
            } else {
                let mut s = format!(
                    "render audit: {} papers, {} issues, state={}\n",
                    reports.len(),
                    issues,
                    state
                );
                for p in &reports {
                    let ic = p
                        .get("issues")
                        .and_then(Value::as_array)
                        .map(Vec::len)
                        .unwrap_or(0);
                    if ic > 0 {
                        let pk = p.get("paper_key").and_then(Value::as_str).unwrap_or("");
                        s.push_str(&format!("  {pk}: {ic} issue(s)\n"));
                    }
                }
                s
            };
            Some((rc, stdout, String::new()))
        }
        "promote-r" => {
            let mut json_out = false;
            let mut promote_all = false;
            let mut object_ids: Vec<String> = Vec::new();
            let mut positional: Vec<String> = Vec::new();
            let mut i = 2;
            while i < argv.len() {
                match argv[i].as_str() {
                    "--json" => json_out = true,
                    "--all" => promote_all = true,
                    "--object-id" | "--object-ids" => {
                        if let Some(val) = argv.get(i + 1) {
                            object_ids.push(val.trim().to_string());
                            i += 1;
                        }
                    }
                    s if !s.starts_with('-') => positional.push(s.trim().to_string()),
                    _ => {}
                }
                i += 1;
            }
            let paper_key = positional.first().cloned().unwrap_or_default();
            if object_ids.is_empty() && positional.len() > 1 {
                object_ids.extend(positional[1..].iter().cloned());
            }
            if promote_all && !object_ids.is_empty() {
                let result = json!({ "ok": false, "reason": "promote_scope_conflict" });
                let out = if json_out {
                    format!("{}\n", serde_json::to_string_pretty(&result).unwrap_or_default())
                } else {
                    "failed: promote_scope_conflict\n".to_string()
                };
                return Some((1, out, String::new()));
            }
            if !promote_all && object_ids.is_empty() {
                let result = json!({ "ok": false, "reason": "promote_scope_required" });
                let out = if json_out {
                    format!("{}\n", serde_json::to_string_pretty(&result).unwrap_or_default())
                } else {
                    "failed: promote_scope_required\n".to_string()
                };
                return Some((1, out, String::new()));
            }
            let result = json!({
                "ok": false,
                "reason": "no_staging_proposal_available",
                "paper_key": paper_key,
                "object_ids": object_ids,
                "all": promote_all,
                "native_rust": true,
            });
            let out = if json_out {
                format!("{}\n", serde_json::to_string_pretty(&result).unwrap_or_default())
            } else {
                "failed: no_staging_proposal_available\n".to_string()
            };
            Some((1, out, String::new()))
        }
        "reconcile" => {
            let mut json_out = false;
            let mut keys: Vec<String> = Vec::new();
            for arg in &argv[2..] {
                match arg.as_str() {
                    "--json" => json_out = true,
                    s if !s.starts_with('-') => keys.push(s.trim().to_string()),
                    _ => {}
                }
            }
            let ocr_root = ocr_root_for_vault(vault);
            let papers: Vec<Value> = keys
                .iter()
                .filter(|k| !k.is_empty())
                .map(|k| {
                    let cons = read_paper_render_consistency(&ocr_root, k);
                    let issues = cons
                        .as_ref()
                        .and_then(|c| c.get("issues").cloned())
                        .unwrap_or_else(|| json!([]));
                    json!({
                        "paper_key": k,
                        "state": cons.as_ref().and_then(|c| c.get("state").and_then(Value::as_str)).unwrap_or("clean"),
                        "issues": issues,
                        "r_details": [],
                        "p_details": [],
                    })
                })
                .collect();
            let result = json!({
                "ok": true,
                "papers": papers,
                "native_rust": true,
            });
            let out = if json_out {
                format!("{}\n", serde_json::to_string_pretty(&result).unwrap_or_default())
            } else {
                format!("reconcile: {} paper(s)\n", papers.len())
            };
            Some((0, out, String::new()))
        }
        "accept-proposal" => {
            let mut json_out = false;
            let mut plan_hash = String::new();
            let mut positional: Vec<String> = Vec::new();
            let mut i = 2;
            while i < argv.len() {
                match argv[i].as_str() {
                    "--json" => json_out = true,
                    "--plan-hash" => {
                        if let Some(val) = argv.get(i + 1) {
                            plan_hash = val.trim().to_string();
                            i += 1;
                        }
                    }
                    s if s.starts_with("--plan-hash=") => {
                        plan_hash = s.trim_start_matches("--plan-hash=").trim().to_string();
                    }
                    s if !s.starts_with('-') => positional.push(s.trim().to_string()),
                    _ => {}
                }
                i += 1;
            }
            let paper_key = positional.first().cloned().unwrap_or_default();
            let label = positional.get(1).cloned().unwrap_or_default();
            if paper_key.is_empty() || label.is_empty() || plan_hash.is_empty() {
                let result = json!({
                    "ok": false,
                    "reason": "accept_proposal_args_required",
                    "paper_key": paper_key,
                    "label": label,
                    "native_rust": true,
                });
                let out = if json_out {
                    format!("{}\n", serde_json::to_string_pretty(&result).unwrap_or_default())
                } else {
                    "failed: accept_proposal_args_required\n".to_string()
                };
                return Some((1, out, String::new()));
            }
            let result = json!({
                "ok": false,
                "reason": "proposal_not_found",
                "paper_key": paper_key,
                "label": label,
                "plan_hash": plan_hash,
                "native_rust": true,
            });
            let out = if json_out {
                format!("{}\n", serde_json::to_string_pretty(&result).unwrap_or_default())
            } else {
                "failed: proposal_not_found\n".to_string()
            };
            Some((1, out, String::new()))
        }
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// Repair (broken derived links in formal-library.json + paperforge.db)
// ---------------------------------------------------------------------------

pub fn try_handle_repair_cli(vault: &Path, argv: &[String]) -> Option<(i32, String, String)> {
    if argv.first().map(String::as_str) != Some("repair") {
        return None;
    }
    let mut fix = false;
    let mut fix_paths = false;
    let mut json_out = false;
    let mut _verbose = false;
    for arg in &argv[1..] {
        match arg.as_str() {
            "--fix" => fix = true,
            "--fix-paths" => fix_paths = true,
            "--json" => json_out = true,
            "--verbose" | "-v" => _verbose = true,
            _ => return None,
        }
    }

    let engine_root = resolve_engine_dir(vault);
    let ocr_root = ocr_root_for_vault(vault);
    let idx_path = engine_root.join("indexes").join("formal-library.json");
    let db_path = engine_root.join("indexes").join("paperforge.db");

    let mut scanned = 0usize;
    let mut fixed = 0usize;
    let mut fixed_divergent = 0usize;
    let mut fixed_path_errors = 0usize;
    let mut divergent: Vec<Value> = Vec::new();
    let mut path_error_records: Vec<Value> = Vec::new();
    let mut by_type: BTreeMap<String, usize> = BTreeMap::new();
    let mut errors: Vec<Value> = Vec::new();

    if idx_path.is_file() {
        let lock_path = PathBuf::from(format!("{}.lock", idx_path.to_string_lossy()));
        let _guard = match acquire_advisory_lock(&lock_path, 5000) {
            Ok(g) => Some(g),
            Err(e) => {
                if fix || fix_paths {
                    errors.push(json!({ "step": "formal_library.lock", "error": e.to_string() }));
                }
                None
            }
        };
        if !((fix || fix_paths) && _guard.is_none()) {
            if let Ok(raw) = fs::read_to_string(&idx_path) {
                if let Ok(mut doc) = serde_json::from_str::<Value>(&raw) {
                    let mut changed = false;
                    if let Some(items) = doc.get_mut("items").and_then(Value::as_array_mut) {
                        for entry in items.iter_mut() {
                            let Some(obj) = entry.as_object_mut() else {
                                continue;
                            };
                            let key = obj
                                .get("zotero_key")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .trim()
                                .to_string();
                            if key.is_empty() {
                                continue;
                            }
                            scanned += 1;
                            let domain = obj
                                .get("domain")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            let idx_status = obj
                                .get("ocr_status")
                                .and_then(Value::as_str)
                                .unwrap_or("pending")
                                .trim()
                                .to_ascii_lowercase();
                            let ocr_dir = ocr_root.join(&key);
                            let manifest = read_ocr_manifest(&ocr_dir);
                            let meta_status = manifest
                                .as_ref()
                                .filter(|m| !m.corrupt && !m.status.is_empty())
                                .map(|m| m.status.to_ascii_lowercase());

                            if idx_status == "done" && meta_status.is_none() {
                                divergent.push(json!({
                                    "zotero_key": key,
                                    "domain": domain,
                                    "formal_note_ocr_status": idx_status,
                                    "index_ocr_status": idx_status,
                                    "meta_ocr_status": Value::Null,
                                    "reason": "index done but meta.json/bundle.manifest.json missing",
                                }));
                                if fix {
                                    obj.insert("ocr_status".into(), Value::String("pending".into()));
                                    fixed += 1;
                                    fixed_divergent += 1;
                                    changed = true;
                                }
                            } else if let Some(ref ms) = meta_status {
                                if idx_status == "done" && (ms == "pending" || ms == "processing") {
                                    divergent.push(json!({
                                        "zotero_key": key,
                                        "domain": domain,
                                        "formal_note_ocr_status": idx_status,
                                        "index_ocr_status": idx_status,
                                        "meta_ocr_status": ms,
                                        "reason": format!("index done but meta {ms}"),
                                    }));
                                    if fix {
                                        obj.insert("ocr_status".into(), Value::String("pending".into()));
                                        fixed += 1;
                                        fixed_divergent += 1;
                                        changed = true;
                                    }
                                }
                            }

                            // Derived link checks (never touches user note content).
                            for field in ["note_path", "main_note_path", "paper_root", "fulltext_path"] {
                                let val = obj
                                    .get(field)
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_string();
                                if val.is_empty() {
                                    continue;
                                }
                                let norm = normalize_relpath_value(&val);
                                if norm != val {
                                    *by_type.entry(format!("malformed_{field}")).or_insert(0) += 1;
                                    path_error_records.push(json!({
                                        "zotero_key": key,
                                        "field": field,
                                        "value": val,
                                        "error": "malformed_path",
                                    }));
                                    if fix || fix_paths {
                                        obj.insert(field.into(), Value::String(norm));
                                        fixed += 1;
                                        fixed_path_errors += 1;
                                        changed = true;
                                    }
                                    continue;
                                }
                                if !path_exists_in_vault(vault, &val) {
                                    if field == "fulltext_path" {
                                        if let Some(ft) = resolve_fulltext_md(&ocr_dir) {
                                            *by_type.entry("broken_fulltext_path".into()).or_insert(0) += 1;
                                            path_error_records.push(json!({
                                                "zotero_key": key,
                                                "field": field,
                                                "value": val,
                                                "error": "broken_fulltext_path",
                                            }));
                                            if fix || fix_paths {
                                                let rel = ft
                                                    .strip_prefix(vault)
                                                    .map(|p| p.to_string_lossy().replace('\\', "/"))
                                                    .unwrap_or_else(|_| {
                                                        ft.to_string_lossy().replace('\\', "/")
                                                    });
                                                obj.insert(field.into(), Value::String(rel));
                                                fixed += 1;
                                                fixed_path_errors += 1;
                                                changed = true;
                                            }
                                            continue;
                                        }
                                    }
                                    *by_type.entry(format!("missing_{field}")).or_insert(0) += 1;
                                    path_error_records.push(json!({
                                        "zotero_key": key,
                                        "field": field,
                                        "value": val,
                                        "error": "not_found",
                                    }));
                                }
                            }
                        }
                    }
                    if changed {
                        match serde_json::to_vec_pretty(&doc) {
                            Ok(bytes) => {
                                if let Err(e) = atomic_write_bytes(&idx_path, &bytes) {
                                    errors.push(json!({ "step": "formal_library.write", "error": e.to_string() }));
                                    fixed_divergent = 0;
                                    fixed_path_errors = 0;
                                    fixed = 0;
                                }
                            }
                            Err(e) => {
                                errors.push(json!({ "step": "formal_library.serialize", "error": e.to_string() }));
                                fixed_divergent = 0;
                                fixed_path_errors = 0;
                                fixed = 0;
                            }
                        }
                    }
                }
            }
        }
    }

    let mut rebuilt = 0usize;
    if (fix || fix_paths) && db_path.is_file() {
        let lock_path = PathBuf::from(format!("{}.write.lock", db_path.to_string_lossy()));
        match acquire_advisory_lock(&lock_path, 5000) {
            Ok(_g) => match Connection::open_with_flags(
                &db_path,
                OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            ) {
                Ok(conn) => {
                    let _ = conn.busy_timeout(Duration::from_millis(3000));
                    if let Some((items, _, _)) = read_formal_library_envelope(vault) {
                        for it in &items {
                            let k = it.get("zotero_key").and_then(Value::as_str).unwrap_or("");
                            if k.is_empty() {
                                continue;
                            }
                            let st = it.get("ocr_status").and_then(Value::as_str).unwrap_or("pending");
                            let mn = it.get("main_note_path").and_then(Value::as_str).unwrap_or("");
                            let np = it.get("note_path").and_then(Value::as_str).unwrap_or("");
                            let pr = it.get("paper_root").and_then(Value::as_str).unwrap_or("");
                            let ft = it.get("fulltext_path").and_then(Value::as_str).unwrap_or("");
                            match conn.execute(
                                "UPDATE papers SET ocr_status = ?1, main_note_path = ?2, note_path = ?3, paper_root = ?4, fulltext_path = ?5, updated_at = ?6 WHERE zotero_key = ?7",
                                params![st, mn, np, pr, ft, now_utc_iso(), k],
                            ) {
                                Ok(_) => rebuilt += 1,
                                Err(e) => errors.push(json!({ "step": "sqlite.update", "key": k, "error": e.to_string() })),
                            }
                        }
                    }
                }
                Err(e) => errors.push(json!({ "step": "sqlite.open", "error": e.to_string() })),
            },
            Err(e) => errors.push(json!({ "step": "sqlite.lock", "error": e.to_string() })),
        }
        let _ = bump_vault_state_seq(vault, "repair", &[]);
    }

    let (healed_bases, normalized_notes) = if fix {
        let pair = crate::vault_health::heal_safe_workspace_issues(vault);
        fixed += pair.0 + pair.1;
        pair
    } else {
        (0, 0)
    };

    let path_error_total = path_error_records.len();
    let divergent_count = divergent.len();
    let remaining_divergent = divergent_count.saturating_sub(fixed_divergent);
    let remaining_path_errors = path_error_total.saturating_sub(fixed_path_errors);
    let has_remaining_issues =
        remaining_divergent > 0 || remaining_path_errors > 0 || !errors.is_empty();
    let data = json!({
        "scanned": scanned,
        "divergent": divergent,
        "fixed": fixed,
        "healed_bases": healed_bases,
        "normalized_notes": normalized_notes,
        "remaining_divergent": remaining_divergent,
        "remaining_path_errors": remaining_path_errors,
        "errors": errors,
        "rebuilt": rebuilt,
        "path_errors": {
            "total": path_error_total,
            "by_type": by_type,
            "records": path_error_records,
        },
    });
    let env = if has_remaining_issues {
        pf_err(
            "repair",
            "VALIDATION_ERROR",
            &format!("Repair has {remaining_divergent} remaining divergences and {remaining_path_errors} remaining path errors"),
            data,
            &[],
        )
    } else {
        json!({
            "ok": true,
            "command": "repair",
            "version": PF_VERSION,
            "data": data,
            "error": Value::Null,
        })
    };
    let rc = if has_remaining_issues { 1 } else { 0 };
    let stdout = if json_out {
        format!("{env}\n")
    } else if has_remaining_issues {
        format!("repair: {remaining_divergent} remaining divergences, {remaining_path_errors} remaining path errors\n")
    } else if fixed > 0 {
        format!("repair: fixed {fixed} issue(s)\n")
    } else {
        "repair: clean\n".to_string()
    };
    Some((rc, stdout, String::new()))
}

// ---------------------------------------------------------------------------
// Native Zero-Python `ocr --dry-run --json` (and thin `index --dry-run` alias)
// ---------------------------------------------------------------------------

fn estimate_pdf_pages_fast(path: &Path) -> usize {
    use std::io::Read;
    let Ok(mut f) = fs::File::open(path) else {
        return 0;
    };
    let mut buf = Vec::new();
    let max_read: u64 = 4 * 1024 * 1024;
    if f.by_ref().take(max_read).read_to_end(&mut buf).is_err() || buf.is_empty() {
        return 0;
    }
    let is_pdf = buf.starts_with(b"%PDF-");

    // 1. Count `/Type /Page` (excluding `/Type /Pages`) markers.
    let mut page_markers = 0usize;
    let mut i = 0usize;
    while i + 5 <= buf.len() {
        if &buf[i..i + 5] == b"/Type" {
            let mut j = i + 5;
            while j < buf.len() && buf[j].is_ascii_whitespace() {
                j += 1;
            }
            if j + 5 <= buf.len() && &buf[j..j + 5] == b"/Page" {
                let next_byte = buf.get(j + 5).copied().unwrap_or(b' ');
                if !next_byte.is_ascii_alphanumeric() {
                    page_markers += 1;
                }
                i = j + 5;
                continue;
            }
        }
        i += 1;
    }
    if page_markers > 0 {
        return page_markers;
    }

    // 2. Fallback for PDF 1.5+ compressed object streams: scan max `/Count N`.
    let mut max_count = 0usize;
    let mut k = 0usize;
    while k + 6 <= buf.len() {
        if &buf[k..k + 6] == b"/Count" {
            let mut j = k + 6;
            while j < buf.len() && buf[j].is_ascii_whitespace() {
                j += 1;
            }
            let start = j;
            while j < buf.len() && buf[j].is_ascii_digit() {
                j += 1;
            }
            if j > start {
                if let Ok(s) = std::str::from_utf8(&buf[start..j]) {
                    if let Ok(n) = s.parse::<usize>() {
                        if n <= 10_000 {
                            max_count = max_count.max(n);
                        }
                    }
                }
            }
            k = j;
            continue;
        }
        k += 1;
    }
    if max_count > 0 {
        return max_count;
    }
    usize::from(is_pdf)
}

fn resolve_ocr_plan_provider(vault: &Path) -> (String, String, bool, bool) {
    let cfg_doc = load_canonical_config(vault).ok().map(|c| c.doc);
    let env_prov = std::env::var("PAPERFORGE_OCR_PROVIDER")
        .ok()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    let cfg_prov = cfg_doc
        .as_ref()
        .and_then(|d| d.get("ocr_provider"))
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    let provider = env_prov
        .or(cfg_prov)
        .unwrap_or_else(|| "paddleocr".to_string());
    let is_remote = !matches!(
        provider.as_str(),
        "native_pdf" | "local" | "preparsed" | "pymupdf" | "docling" | "marker_local"
    );
    let label = match provider.as_str() {
        "native_pdf" => "Native PDF (Local)".to_string(),
        "mineru" => "MinerU".to_string(),
        "paddleocr" => "PaddleOCR".to_string(),
        other => other.to_string(),
    };
    let ocr_profile = cfg_doc
        .as_ref()
        .and_then(|d| d.get("ocr_profile"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let cred_ok = crate::auth_ops::read_secret_with_fallback("ocr", ocr_profile.as_deref()).is_some();
    let env_key_ok = [
        "PAPERFORGE_OCR_API_KEY",
        "PADDLEOCR_ACCESS_TOKEN",
        "PADDLEOCR_API_TOKEN",
        "PADDLEOCR_API_KEY",
        "MINERU_API_KEY",
        "MINERU_TOKEN",
    ]
    .iter()
    .any(|k| std::env::var(k).ok().is_some_and(|v| !v.trim().is_empty()));
    let ocr_configured = !is_remote || cred_ok || env_key_ok;
    (provider, label, is_remote, ocr_configured)
}

fn resolve_embed_plan_provider(vault: &Path) -> (bool, bool, String) {
    let cfg_doc = load_canonical_config(vault).ok().map(|c| c.doc);
    let local_enabled = cfg_doc
        .as_ref()
        .and_then(|d| d.get("local_embedding_enabled"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let ptype = cfg_doc
        .as_ref()
        .and_then(|d| d.get("vector_db_provider_type"))
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "openai_sdk".to_string());
    if ptype == "onnx_local" {
        return (
            local_enabled,
            false,
            "Local ONNX (potion-multilingual-128M)".to_string(),
        );
    }
    let emb_profile = cfg_doc
        .as_ref()
        .and_then(|d| d.get("embedding_profile"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let cred_ok = crate::auth_ops::read_secret_with_fallback("embedding", emb_profile.as_deref()).is_some();
    let base_url = cfg_doc
        .as_ref()
        .and_then(|d| d.get("vector_db_api_base"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let is_local_host = base_url.contains("://127.0.0.1")
        || base_url.contains("://localhost")
        || base_url.contains("://[::1]");
    let model = cfg_doc
        .as_ref()
        .and_then(|d| d.get("vector_db_api_model").or_else(|| d.get("vector_db_model")))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("未配置");
    (cred_ok, !is_local_host, model.to_string())
}

struct OcrPlanRow {
    key: String,
    title: String,
    domain: String,
    collection_path: String,
    has_pdf: bool,
    pdf_path: String,
    ocr_status: String,
    page_count: usize,
}

fn load_ocr_plan_rows(vault: &Path) -> Vec<OcrPlanRow> {
    let engine = resolve_engine_dir(vault);
    let db_path = engine.join("indexes").join("paperforge.db");
    let mut rows = Vec::new();
    if let Some(conn) = open_readonly_db(&db_path) {
        if table_exists(&conn, "papers") {
            let cols = table_columns(&conn, "papers");
            let has = |c: &str| cols.iter().any(|x| x == c);
            let txt = |c: &str| {
                if has(c) {
                    format!("COALESCE(CAST({c} AS TEXT), '')")
                } else {
                    "''".to_string()
                }
            };
            let int_col = |c: &str| {
                if has(c) {
                    format!("COALESCE({c}, 0)")
                } else {
                    "0".to_string()
                }
            };
            let sql = format!(
                "SELECT zotero_key, {}, {}, {}, {}, {}, {}, {} FROM papers ORDER BY zotero_key",
                txt("title"),
                txt("domain"),
                txt("collection_path"),
                int_col("has_pdf"),
                txt("pdf_path"),
                txt("ocr_status"),
                int_col("page_count"),
            );
            if let Ok(mut stmt) = conn.prepare(&sql) {
                if let Ok(mapped) = stmt.query_map([], |r| {
                    Ok(OcrPlanRow {
                        key: r.get::<_, String>(0)?,
                        title: r.get::<_, String>(1)?,
                        domain: r.get::<_, String>(2)?,
                        collection_path: r.get::<_, String>(3)?,
                        has_pdf: r.get::<_, i64>(4).unwrap_or(0) != 0,
                        pdf_path: r.get::<_, String>(5)?,
                        ocr_status: r.get::<_, String>(6)?,
                        page_count: r.get::<_, i64>(7).unwrap_or(0).max(0) as usize,
                    })
                }) {
                    for row in mapped.flatten() {
                        if !row.key.trim().is_empty() {
                            rows.push(row);
                        }
                    }
                }
            }
        }
    }
    if !rows.is_empty() {
        return rows;
    }
    if let Some((items, _, _)) = read_formal_library_envelope(vault) {
        for item in items {
            let key = item
                .get("zotero_key")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            if key.is_empty() {
                continue;
            }
            rows.push(OcrPlanRow {
                key,
                title: item.get("title").and_then(Value::as_str).unwrap_or("").to_string(),
                domain: item.get("domain").and_then(Value::as_str).unwrap_or("").to_string(),
                collection_path: item
                    .get("collection_path")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                has_pdf: item.get("has_pdf").and_then(Value::as_bool).unwrap_or(false),
                pdf_path: item.get("pdf_path").and_then(Value::as_str).unwrap_or("").to_string(),
                ocr_status: item
                    .get("ocr_status")
                    .and_then(Value::as_str)
                    .unwrap_or("pending")
                    .to_string(),
                page_count: item.get("page_count").and_then(Value::as_u64).unwrap_or(0) as usize,
            });
        }
    }
    rows
}

/// Native Zero-Python dry-run planner for `ocr --dry-run --json` (and `index --dry-run --json` alias).
pub fn plan_ocr_dry_run(
    vault: &Path,
    keys: Option<&[String]>,
    force: bool,
    collection: Option<&str>,
    domain: Option<&str>,
    limit: Option<usize>,
) -> Value {
    let vault_root = strip_verbatim_prefix(&fs::canonicalize(vault).unwrap_or_else(|_| vault.to_path_buf()));
    let paths = load_canonical_config(&vault_root)
        .ok()
        .map(|c| resolve_vault_paths(&vault_root, &c.doc))
        .unwrap_or_default();
    let engine = resolve_engine_dir(&vault_root);
    let ocr_root = ocr_root_for_vault(&vault_root);
    let db_path = engine.join("indexes").join("paperforge.db");

    let (ocr_provider, ocr_provider_label, ocr_is_remote, ocr_configured) =
        resolve_ocr_plan_provider(&vault_root);
    let (embedding_configured, embed_is_remote, embedding_provider_label) =
        resolve_embed_plan_provider(&vault_root);

    let mut body_unit_papers: HashSet<String> = HashSet::new();
    if let Some(conn) = open_readonly_db(&db_path) {
        if table_exists(&conn, "body_units") {
            if let Ok(mut stmt) =
                conn.prepare("SELECT DISTINCT paper_id FROM body_units WHERE indexable = 1")
            {
                if let Ok(mapped) = stmt.query_map([], |r| r.get::<_, String>(0)) {
                    body_unit_papers.extend(mapped.flatten());
                }
            }
        }
    }
    let embed_snap = crate::embed_bridge::read_embed_db_coverage(&vault_root);
    let embedded_papers = embed_snap.doc_ids;

    let key_filter: Option<BTreeSet<String>> = keys.filter(|k| !k.is_empty()).map(|ks| {
        ks.iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect()
    });
    let dom_filter = domain.map(|s| s.trim().to_ascii_lowercase()).filter(|s| !s.is_empty());
    let col_filter = collection
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());

    let mut candidates: Vec<OcrPlanRow> = load_ocr_plan_rows(&vault_root)
        .into_iter()
        .filter(|row| {
            if let Some(ref kf) = key_filter {
                if !kf.contains(&row.key) {
                    return false;
                }
            }
            if let Some(ref df) = dom_filter {
                if row.domain.trim().to_ascii_lowercase() != *df {
                    return false;
                }
            }
            if let Some(ref cf) = col_filter {
                if !row.collection_path.to_ascii_lowercase().contains(cf.as_str()) {
                    return false;
                }
            }
            true
        })
        .collect();
    if let Some(lim) = limit {
        candidates.truncate(lim);
    }

    let mut selected_keys: Vec<String> = Vec::new();
    let mut needs_ocr_keys: Vec<String> = Vec::new();
    let mut skip_ocr_keys: Vec<String> = Vec::new();
    let mut needs_memory_keys: Vec<String> = Vec::new();
    let mut needs_embed_keys: Vec<String> = Vec::new();
    let mut already_indexed_keys: Vec<String> = Vec::new();
    let mut no_pdf_keys: Vec<String> = Vec::new();
    let mut pdf_file_missing_keys: Vec<String> = Vec::new();
    let mut needs_ocr_pages: usize = 0;
    let mut papers_detail: Vec<Value> = Vec::new();

    for row in &candidates {
        selected_keys.push(row.key.clone());
        let resolved_pdf = resolve_pdf_for_key(&vault_root, &paths, &row.key, &row.pdf_path)
            .ok()
            .flatten()
            .map(|(p, _, _, _)| p)
            .or_else(|| {
                let raw = row.pdf_path.trim();
                if raw.is_empty() {
                    return None;
                }
                let p = Path::new(raw);
                let cand = if p.is_absolute() {
                    p.to_path_buf()
                } else {
                    vault_root.join(p)
                };
                cand.is_file().then_some(cand)
            });

        let pdf_exists = resolved_pdf.is_some();
        if !pdf_exists && !row.has_pdf {
            no_pdf_keys.push(row.key.clone());
            papers_detail.push(json!({
                "key": row.key,
                "title": row.title,
                "needs_ocr": false,
                "needs_memory": false,
                "needs_embed": false,
                "pdf_pages": 0,
            }));
            continue;
        }
        if !pdf_exists {
            no_pdf_keys.push(row.key.clone());
            pdf_file_missing_keys.push(row.key.clone());
            papers_detail.push(json!({
                "key": row.key,
                "title": row.title,
                "needs_ocr": false,
                "needs_memory": false,
                "needs_embed": false,
                "pdf_pages": 0,
            }));
            continue;
        }

        let pdir = ocr_root.join(&row.key);
        let has_ft = has_nonempty_fulltext(&pdir);
        let manifest = read_ocr_manifest(&pdir);
        let st_low = row.ocr_status.trim().to_ascii_lowercase();
        let ocr_done = !force
            && has_ft
            && (st_low == "done"
                || st_low == "done_degraded"
                || manifest
                    .as_ref()
                    .is_some_and(|m| !m.corrupt && (m.status == "done" || m.status == "done_degraded")));

        let pages = if row.page_count > 0 {
            row.page_count
        } else if let Some(ref pdf_p) = resolved_pdf {
            estimate_pdf_pages_fast(pdf_p)
        } else {
            0
        };

        let needs_ocr = !ocr_done;
        if needs_ocr {
            needs_ocr_keys.push(row.key.clone());
            needs_ocr_pages += pages;
        } else {
            skip_ocr_keys.push(row.key.clone());
        }

        let has_mem = body_unit_papers.contains(&row.key);
        let needs_mem = needs_ocr || !has_mem;
        if needs_mem {
            needs_memory_keys.push(row.key.clone());
        }

        let has_emb = embedded_papers.contains(&row.key);
        let needs_emb = embedding_configured && (needs_ocr || !has_emb);
        if needs_emb {
            needs_embed_keys.push(row.key.clone());
        }

        if !needs_ocr && !needs_mem && !needs_emb {
            already_indexed_keys.push(row.key.clone());
        }

        papers_detail.push(json!({
            "key": row.key,
            "title": row.title,
            "needs_ocr": needs_ocr,
            "needs_derived_rebuild": false,
            "needs_memory": needs_mem,
            "needs_embed": needs_emb,
            "pdf_replaced": false,
            "pdf_pages": pages,
        }));
    }

    let target_status = if embedding_configured {
        "indexed"
    } else {
        "indexed_text_only"
    };
    let target_label = if embedding_configured {
        "已索引"
    } else {
        "已 OCR"
    };

    let mut disclosure_parts: Vec<String> = Vec::new();
    if !needs_ocr_keys.is_empty() {
        if ocr_is_remote {
            let skip_note = if !skip_ocr_keys.is_empty() {
                format!("；已有 OCR 产物的 {} 篇将跳过 OCR 计费", skip_ocr_keys.len())
            } else {
                String::new()
            };
            disclosure_parts.push(format!(
                "将上传 {} 篇需解析 PDF（共 {} 页）至 {}{skip_note}。",
                needs_ocr_keys.len(),
                needs_ocr_pages,
                ocr_provider_label
            ));
        } else {
            disclosure_parts.push(format!(
                "将本地离线解析 {} 篇 PDF（共 {} 页，{}，0 云端上传）。",
                needs_ocr_keys.len(),
                needs_ocr_pages,
                ocr_provider_label
            ));
        }
    } else {
        disclosure_parts.push("本次无需上传 PDF 至 OCR 服务商，仅执行本地结构化/向量增量补齐。".to_string());
    }
    if !needs_embed_keys.is_empty() && embedding_configured {
        if embed_is_remote {
            disclosure_parts.push(format!(
                "文本单元将发送至语义服务「{embedding_provider_label}」生成向量。"
            ));
        } else {
            disclosure_parts.push(format!(
                "文本单元将在本地使用「{embedding_provider_label}」生成向量（0 云端上传）。"
            ));
        }
    }

    let scope_kind = if key_filter.is_some() { "papers" } else { "all" };
    let token_payload = json!({
        "vault": vault_root.to_string_lossy(),
        "scope_kind": scope_kind,
        "selected_keys": selected_keys,
        "needs_ocr_keys": needs_ocr_keys,
        "needs_memory_keys": needs_memory_keys,
        "needs_embed_keys": needs_embed_keys,
        "needs_ocr_pages": needs_ocr_pages,
        "ocr_provider": ocr_provider,
        "embedding_provider_label": embedding_provider_label,
    });
    let mut hasher = Sha256::new();
    hasher.update(token_payload.to_string().as_bytes());
    let plan_token = format!("{:x}", hasher.finalize());

    let requires_remote_upload =
        (!needs_ocr_keys.is_empty() && ocr_is_remote) || (!needs_embed_keys.is_empty() && embed_is_remote);

    pf_ok(
        "ocr",
        json!({
            "scope_kind": scope_kind,
            "selected_keys": selected_keys,
            "total_selected": papers_detail.len(),
            "needs_ocr_keys": needs_ocr_keys,
            "needs_derived_rebuild_keys": [],
            "skip_ocr_keys": skip_ocr_keys,
            "pdf_replaced_keys": [],
            "needs_memory_keys": needs_memory_keys,
            "needs_embed_keys": needs_embed_keys,
            "already_indexed_keys": already_indexed_keys,
            "no_pdf_keys": no_pdf_keys,
            "pdf_file_missing_keys": pdf_file_missing_keys,
            "needs_ocr_pages": needs_ocr_pages,
            "ocr_provider": ocr_provider,
            "ocr_provider_label": ocr_provider_label,
            "ocr_configured": ocr_configured,
            "embedding_configured": embedding_configured,
            "embedding_provider_label": embedding_provider_label,
            "requires_remote_upload": requires_remote_upload,
            "vector_substrate_state": "compatible",
            "vector_substrate_compatible": true,
            "vector_rebuild_required": false,
            "target_status": target_status,
            "target_label": target_label,
            "degraded_to_ocr_only": !embedding_configured,
            "upload_disclosure": disclosure_parts.join(" "),
            "plan_token": plan_token,
            "papers": papers_detail,
        }),
    )
}

/// Native Rust `note set-flag --key <K> --field <do_ocr|analyze> --value <true|false> --json`.
pub fn try_handle_note_cli(vault: &Path, argv: &[String]) -> Option<(i32, String, String)> {
    if argv.first().map(String::as_str) != Some("note")
        || argv.get(1).map(String::as_str) != Some("set-flag")
    {
        return None;
    }
    let mut key = String::new();
    let mut field = String::new();
    let mut raw_val = String::new();
    let mut i = 2usize;
    while i < argv.len() {
        let a = argv[i].as_str();
        match a {
            "--key" => {
                if let Some(v) = argv.get(i + 1) {
                    key = v.trim().to_string();
                    i += 1;
                }
            }
            "--field" => {
                if let Some(v) = argv.get(i + 1) {
                    field = v.trim().to_string();
                    i += 1;
                }
            }
            "--value" => {
                if let Some(v) = argv.get(i + 1) {
                    raw_val = v.trim().to_ascii_lowercase();
                    i += 1;
                }
            }
            "--json" => {}
            s if s.starts_with("--key=") => key = s["--key=".len()..].trim().to_string(),
            s if s.starts_with("--field=") => field = s["--field=".len()..].trim().to_string(),
            s if s.starts_with("--value=") => {
                raw_val = s["--value=".len()..].trim().to_ascii_lowercase()
            }
            _ => {}
        }
        i += 1;
    }
    if key.is_empty() {
        let out = pf_err("note set-flag", "INVALID_KEY", "Paper key is required", json!({}), &[]);
        return Some((2, format!("{out}\n"), String::new()));
    }
    if !matches!(field.as_str(), "do_ocr" | "analyze") {
        let out = pf_err(
            "note set-flag",
            "INVALID_FIELD",
            &format!("Unsupported workflow flag '{field}' (expected 'do_ocr' or 'analyze')"),
            json!({ "field": field }),
            &[],
        );
        return Some((2, format!("{out}\n"), String::new()));
    }
    let bool_val = match raw_val.as_str() {
        "true" | "1" | "yes" => true,
        "false" | "0" | "no" => false,
        _ => {
            let out = pf_err(
                "note set-flag",
                "INVALID_VALUE",
                &format!("Invalid boolean value '{raw_val}'"),
                json!({ "value": raw_val }),
                &[],
            );
            return Some((2, format!("{out}\n"), String::new()));
        }
    };

    let engine_root = resolve_engine_dir(vault);
    let db_path = engine_root.join("indexes").join("paperforge.db");
    let idx_path = engine_root.join("indexes").join("formal-library.json");
    let mut changed = false;
    let mut found = false;
    let mut note_rel = String::new();

    if db_path.is_file() {
        let lock_path = PathBuf::from(format!("{}.write.lock", db_path.to_string_lossy()));
        let _db_lock = match acquire_advisory_lock(&lock_path, 5000) {
            Ok(g) => g,
            Err(e) => {
                let out = pf_err(
                    "note set-flag",
                    "LOCK_TIMEOUT",
                    &format!("Database is busy (paperforge.db.write.lock timed out): {e}"),
                    json!({ "key": key }),
                    &[],
                );
                return Some((1, format!("{out}\n"), String::new()));
            }
        };
        if let Ok(conn) = Connection::open_with_flags(
            &db_path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        ) {
            let _ = conn.busy_timeout(Duration::from_millis(5000));
            let cols = crate::query_ops::table_columns(&conn, "papers");
            if cols.iter().any(|c| c == "zotero_key") {
                if let Ok(nr) = conn.query_row::<String, _, _>(
                    "SELECT COALESCE(main_note_path, '') FROM papers WHERE zotero_key = ?1 LIMIT 1",
                    [key.as_str()],
                    |r| r.get(0),
                ) {
                    found = true;
                    note_rel = nr;
                }
                if found && cols.iter().any(|c| c == &field) {
                    let sql = format!("UPDATE papers SET {field} = ?1 WHERE zotero_key = ?2");
                    if let Ok(n) = conn.execute(&sql, rusqlite::params![if bool_val { 1 } else { 0 }, key]) {
                        if n > 0 {
                            changed = true;
                        }
                    }
                }
            }
        }
    }

    if idx_path.is_file() {
        let lock_path = PathBuf::from(format!("{}.lock", idx_path.to_string_lossy()));
        let _guard = acquire_advisory_lock(&lock_path, 5000).ok();
        if let Ok(raw) = fs::read_to_string(&idx_path) {
            if let Ok(mut doc) = serde_json::from_str::<Value>(&raw) {
                let mut json_changed = false;
                if let Some(items) = doc.get_mut("items").and_then(Value::as_array_mut) {
                    for item in items.iter_mut() {
                        if item.get("zotero_key").and_then(Value::as_str) == Some(key.as_str()) {
                            found = true;
                            if note_rel.is_empty() {
                                if let Some(np) = item
                                    .get("main_note_path")
                                    .or_else(|| item.get("note_path"))
                                    .and_then(Value::as_str)
                                {
                                    note_rel = np.to_string();
                                }
                            }
                            if let Some(obj) = item.as_object_mut() {
                                let prev = obj.get(&field).and_then(Value::as_bool);
                                if prev != Some(bool_val) {
                                    obj.insert(field.clone(), Value::Bool(bool_val));
                                    json_changed = true;
                                    changed = true;
                                }
                            }
                        }
                    }
                }
                if json_changed {
                    if let Ok(mut bytes) = serde_json::to_vec_pretty(&doc) {
                        bytes.push(b'\n');
                        if let Err(e) = atomic_write_bytes(&idx_path, &bytes) {
                            let out = pf_err(
                                "note set-flag",
                                "IO_ERROR",
                                &format!("Failed to write formal-library.json: {e}"),
                                json!({ "key": key }),
                                &[],
                            );
                            return Some((1, format!("{out}\n"), String::new()));
                        }
                    }
                }
            }
        }
    }

    if !found {
        let out = pf_err(
            "note set-flag",
            "PAPER_NOT_FOUND",
            &format!("Paper '{key}' not found in library"),
            json!({ "key": key }),
            &[],
        );
        return Some((1, format!("{out}\n"), String::new()));
    }

    if !note_rel.is_empty() {
        let note_path = vault.join(note_rel.replace('\\', "/"));
        if crate::query_ops::is_symlink_or_reparse(&note_path) {
            let out = pf_err(
                "note set-flag",
                "UNSAFE_PATH",
                "Refusing to modify symlink/reparse note file",
                json!({ "key": key, "note_path": note_rel }),
                &[],
            );
            return Some((1, format!("{out}\n"), String::new()));
        }
        if note_path.is_file() {
            let canon_vault = fs::canonicalize(vault).unwrap_or_else(|_| vault.to_path_buf());
            if crate::query_ops::canonical_inside_root(&note_path, &canon_vault).is_none() {
                let out = pf_err(
                    "note set-flag",
                    "PATH_ESCAPE",
                    "Refusing to modify note file outside vault boundary",
                    json!({ "key": key, "note_path": note_rel }),
                    &[],
                );
                return Some((1, format!("{out}\n"), String::new()));
            }
            if let Ok(text) = fs::read_to_string(&note_path) {
                let (bom, body) = match text.strip_prefix('\u{feff}') {
                    Some(rest) => ("\u{feff}", rest),
                    None => ("", text.as_str()),
                };
                let (open_delim, eol) = if body.starts_with("---\r\n") {
                    ("---\r\n", "\r\n")
                } else if body.starts_with("---\n") {
                    ("---\n", "\n")
                } else {
                    ("", "\n")
                };
                if !open_delim.is_empty() {
                    let rest = &body[open_delim.len()..];
                    let close_crlf = "\r\n---\r\n";
                    let close_lf = "\n---\n";
                    let close_eof_crlf = "\r\n---";
                    let close_eof_lf = "\n---";
                    let end_match = rest
                        .find(close_crlf)
                        .map(|i| (i, "\r\n"))
                        .or_else(|| rest.find(close_lf).map(|i| (i, "\n")))
                        .or_else(|| {
                            rest.strip_suffix(close_eof_crlf)
                                .map(|head| (head.len(), "\r\n"))
                        })
                        .or_else(|| {
                            rest.strip_suffix(close_eof_lf)
                                .map(|head| (head.len(), "\n"))
                        });
                    if let Some((end_idx, _close_eol)) = end_match {
                        let fm = &rest[..end_idx];
                        let tail = &rest[end_idx..];
                        let target_prefix = format!("{field}:");
                        let replacement = format!("{field}: {bool_val}");
                        let mut replaced = false;
                        // Only match column-0 top-level YAML keys (preserve nested indented keys verbatim!).
                        let mut lines: Vec<String> = fm
                            .split(eol)
                            .map(|l| {
                                let clean = if eol == "\n" {
                                    l.strip_suffix('\r').unwrap_or(l)
                                } else {
                                    l
                                };
                                if clean.starts_with(&target_prefix) {
                                    replaced = true;
                                    replacement.clone()
                                } else {
                                    l.to_string()
                                }
                            })
                            .collect();
                        if !replaced {
                            lines.push(replacement);
                        }
                        let new_text = format!("{bom}{open_delim}{}{}", lines.join(eol), tail);
                        if new_text != text {
                            if let Err(e) = atomic_write_bytes(&note_path, new_text.as_bytes()) {
                                let out = pf_err(
                                    "note set-flag",
                                    "IO_ERROR",
                                    &format!("Failed to write note file: {e}"),
                                    json!({ "key": key, "note_path": note_rel }),
                                    &[],
                                );
                                return Some((1, format!("{out}\n"), String::new()));
                            }
                            changed = true;
                        }
                    }
                }
            }
        }
    }

    if changed {
        let _ = crate::mcp::bump_vault_state_seq(vault, "note.set_flag", &[key.as_str()]);
    }
    let out = pf_ok(
        "note set-flag",
        json!({
            "changed": changed,
            "key": key,
            "field": field,
            "value": bool_val,
        }),
    );
    Some((0, format!("{out}\n"), String::new()))
}

/// Handle `ocr [run|redo] --dry-run --json [--key K ... | --keys K ... | --all]`
/// and thin compatibility alias `index --dry-run --json [--key K ... | --all]`.
pub fn try_handle_ocr_dry_run_cli(
    vault: &Path,
    argv: &[String],
) -> Option<(i32, String, String)> {
    let first = argv.first().map(String::as_str)?;
    if first != "ocr" && first != "index" {
        return None;
    }
    if !argv.iter().any(|a| a == "--dry-run") || !argv.iter().any(|a| a == "--json") {
        return None;
    }

    let mut i = 1usize;
    let mut force = false;
    if first == "ocr" && matches!(argv.get(1).map(String::as_str), Some("run" | "redo")) {
        if argv.get(1).map(String::as_str) == Some("redo") {
            force = true;
        }
        i = 2;
    }
    let mut keys: Vec<String> = Vec::new();
    let mut collection: Option<String> = None;
    let mut domain: Option<String> = None;
    let mut limit: Option<usize> = None;

    while i < argv.len() {
        let a = argv[i].as_str();
        match a {
            "--dry-run" | "--json" | "--all" => {}
            "--force" | "--redo" => force = true,
            "--key" => {
                if let Some(v) = argv.get(i + 1) {
                    let k = v.trim();
                    if !k.is_empty() {
                        keys.push(k.to_string());
                    }
                    i += 1;
                }
            }
            s if s.starts_with("--key=") => {
                let k = s.trim_start_matches("--key=").trim();
                if !k.is_empty() {
                    keys.push(k.to_string());
                }
            }
            "--keys" => {
                let mut j = i + 1;
                while j < argv.len() && !argv[j].starts_with('-') {
                    for tok in argv[j].split(',') {
                        let k = tok.trim();
                        if !k.is_empty() {
                            keys.push(k.to_string());
                        }
                    }
                    j += 1;
                }
                i = j - 1;
            }
            s if s.starts_with("--keys=") => {
                for tok in s.trim_start_matches("--keys=").split(',') {
                    let k = tok.trim();
                    if !k.is_empty() {
                        keys.push(k.to_string());
                    }
                }
            }
            "--collection" => {
                if let Some(v) = argv.get(i + 1) {
                    collection = Some(v.clone());
                    i += 1;
                }
            }
            s if s.starts_with("--collection=") => {
                collection = Some(s.trim_start_matches("--collection=").to_string());
            }
            "--domain" => {
                if let Some(v) = argv.get(i + 1) {
                    domain = Some(v.clone());
                    i += 1;
                }
            }
            s if s.starts_with("--domain=") => {
                domain = Some(s.trim_start_matches("--domain=").to_string());
            }
            "--limit" => {
                if let Some(v) = argv.get(i + 1) {
                    limit = v.trim().parse::<usize>().ok();
                    i += 1;
                }
            }
            s if s.starts_with("--limit=") => {
                limit = s.trim_start_matches("--limit=").trim().parse::<usize>().ok();
            }
            _ => return None,
        }
        i += 1;
    }

    let keys_opt = (!keys.is_empty()).then_some(keys.as_slice());
    let env = plan_ocr_dry_run(
        vault,
        keys_opt,
        force,
        collection.as_deref(),
        domain.as_deref(),
        limit,
    );
    Some((0, format!("{env}\n"), String::new()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_temp_vault(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let vault = std::env::temp_dir().join(format!("pf_ops_misc_test_{name}_{nanos}"));
        let _ = fs::remove_dir_all(&vault);
        fs::create_dir_all(vault.join(".paperforge").join("indexes")).unwrap();
        fs::create_dir_all(vault.join(".paperforge").join("ocr").join("KEY00001").join("render"))
            .unwrap();
        fs::create_dir_all(vault.join(".paperforge").join("ocr").join("KEY00001").join("exports"))
            .unwrap();
        fs::write(
            vault.join(".paperforge").join("ocr").join("KEY00001").join("exports").join("fulltext.md"),
            "# Fulltext\n",
        )
        .unwrap();
        fs::write(
            vault.join(".paperforge").join("vault-manifest.json"),
            r#"{"layout_version":2,"reconcile_epoch":1}"#,
        )
        .unwrap();
        fs::write(
            vault.join(".paperforge").join("indexes").join("formal-library.json"),
            serde_json::to_string_pretty(&json!({
                "items": [{
                    "zotero_key": "KEY00001",
                    "title": "Demo",
                    "ocr_status": "done",
                    "has_pdf": true,
                    "fulltext_path": ".paperforge/.paperforge/ocr/KEY00001/exports/fulltext.md"
                }]
            }))
            .unwrap(),
        )
        .unwrap();
        let db = vault.join(".paperforge").join("indexes").join("paperforge.db");
        let conn = Connection::open(&db).unwrap();
        conn.execute_batch(
            "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
             INSERT INTO meta VALUES ('schema_version', '7');
             CREATE TABLE papers (zotero_key TEXT PRIMARY KEY, ocr_status TEXT, main_note_path TEXT, note_path TEXT, paper_root TEXT, fulltext_path TEXT, updated_at TEXT);
             CREATE TABLE ocr_catalog (zotero_key TEXT PRIMARY KEY, ocr_status TEXT, has_fulltext INTEGER, tier0_truth_intact INTEGER, updated_at TEXT);
             CREATE TABLE workspace_registry (zotero_key TEXT PRIMARY KEY, workspace_relpath TEXT, main_note_relpath TEXT, verified_at TEXT);
             CREATE TABLE engine_jobs (job_id TEXT PRIMARY KEY, job_type TEXT, status TEXT);
             INSERT INTO papers VALUES ('KEY00001', 'running', '', '', '', '.paperforge/.paperforge/ocr/KEY00001/exports/fulltext.md', '');
             INSERT INTO ocr_catalog VALUES ('KEY00001', 'running', 0, 0, '');",
        )
        .unwrap();
        vault
    }

    #[test]
    fn reconcile_heals_paths_and_bumps_epoch_without_touching_notes() {
        let vault = make_temp_vault("reconcile");
        let (rc, out, _) = try_handle_reconcile_cli(
            &vault,
            &["reconcile".into(), "--apply".into(), "--json".into()],
        )
        .unwrap();
        assert_eq!(rc, 0, "out={out}");
        let parsed: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["data"]["reconcile_epoch"], 2);
        assert_eq!(parsed["data"]["healed"]["epoch_updated"], true);
        assert!(parsed["data"]["healed"]["index_paths"].as_u64().unwrap() >= 1);
        assert!(parsed.get("next_actions").unwrap().is_array());

        let manifest: Value = serde_json::from_str(
            &fs::read_to_string(vault.join(".paperforge").join("vault-manifest.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(manifest["reconcile_epoch"], 2);

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn action_list_describe_and_preflight_match_registry_contract() {
        let vault = make_temp_vault("actions");
        let daemon = NativeControlDaemon::new(None, None);

        let (rc_list, out_list, _) = try_handle_action_cli(
            &daemon,
            &vault,
            &["action".into(), "list".into(), "--json".into()],
        )
        .unwrap();
        assert_eq!(rc_list, 0);
        let list_json: Value = serde_json::from_str(&out_list).unwrap();
        assert_eq!(list_json["ok"], true);
        let actions = list_json["data"]["actions"].as_array().unwrap();
        assert_eq!(actions.len(), 9);
        assert!(!actions.iter().any(|a| a["action_id"] == "index.run"));

        let (rc_desc, out_desc, _) = try_handle_action_cli(
            &daemon,
            &vault,
            &[
                "action".into(),
                "describe".into(),
                "ocr.rebuild_derived".into(),
                "--json".into(),
            ],
        )
        .unwrap();
        assert_eq!(rc_desc, 0);
        let desc_json: Value = serde_json::from_str(&out_desc).unwrap();
        assert_eq!(desc_json["data"]["confirmation"], "none");
        assert_eq!(desc_json["data"]["automatic"], true);

        let (rc_pre, out_pre, _) = try_handle_action_cli(
            &daemon,
            &vault,
            &[
                "action".into(),
                "preflight".into(),
                "ocr.run".into(),
                "--scope".into(),
                "papers".into(),
                "--key".into(),
                "KEY00001".into(),
                "--json".into(),
            ],
        )
        .unwrap();
        assert_eq!(rc_pre, 0);
        let pre_json: Value = serde_json::from_str(&out_pre).unwrap();
        // Raw JSON (no PFResult envelope)
        assert_eq!(pre_json["schema_version"], 1);
        assert!(pre_json.get("ok").is_none());
        assert_eq!(pre_json["per_key"]["KEY00001"]["applicability"], "noop");

        // Confirmation gate returns rc=3
        let (rc_run, out_run, _) = try_handle_action_cli(
            &daemon,
            &vault,
            &["action".into(), "run".into(), "memory.build".into(), "--json".into()],
        )
        .unwrap();
        assert_eq!(rc_run, 3, "out={out_run}");

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn ocr_dry_run_and_index_alias_return_index_plan_dto() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let vault = std::env::temp_dir().join(format!("pf_ocr_dry_run_{nanos}"));
        let _ = fs::remove_dir_all(&vault);
        fs::create_dir_all(vault.join(".paperforge/indexes")).unwrap();
        fs::create_dir_all(vault.join(".paperforge/ocr/DONE01/exports")).unwrap();
        fs::create_dir_all(vault.join("Papers/PEND01")).unwrap();
        fs::create_dir_all(vault.join("Papers/DONE01")).unwrap();
        fs::write(
            vault.join("paperforge.json"),
            json!({
                "schema_version": 2,
                "vault_config": { "system_dir": ".paperforge", "literature_dir": "Papers" },
                "ocr_provider": "paddleocr",
                "local_embedding_enabled": true,
                "vector_db_provider_type": "onnx_local"
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            vault.join("Papers/PEND01/paper.pdf"),
            b"%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n2 0 obj << /Type /Page >> endobj\n",
        )
        .unwrap();
        fs::write(
            vault.join("Papers/DONE01/paper.pdf"),
            b"%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n",
        )
        .unwrap();
        fs::write(
            vault.join(".paperforge/ocr/DONE01/exports/fulltext.md"),
            "# Done paper\n",
        )
        .unwrap();

        let db = vault.join(".paperforge/indexes/paperforge.db");
        let conn = Connection::open(&db).unwrap();
        conn.execute_batch(
            "CREATE TABLE papers (
                zotero_key TEXT PRIMARY KEY, title TEXT, domain TEXT, collection_path TEXT,
                has_pdf INTEGER, pdf_path TEXT, ocr_status TEXT, page_count INTEGER
            );
            INSERT INTO papers VALUES ('PEND01', 'Pending PDF', 'Bio', 'Lab', 1, 'Papers/PEND01/paper.pdf', 'pending', 0);
            INSERT INTO papers VALUES ('DONE01', 'Done PDF', 'Bio', 'Lab', 1, 'Papers/DONE01/paper.pdf', 'done', 3);
            INSERT INTO papers VALUES ('NOPDF1', 'No PDF', 'Bio', 'Lab', 0, '', 'pending', 0);",
        )
        .unwrap();
        drop(conn);

        let (rc, out, _) = try_handle_ocr_dry_run_cli(
            &vault,
            &["ocr".into(), "--dry-run".into(), "--json".into(), "--all".into()],
        )
        .expect("ocr --dry-run handled");
        assert_eq!(rc, 0, "out={out}");
        let parsed: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["command"], "ocr");
        let data = &parsed["data"];
        assert_eq!(data["total_selected"], 3);
        assert_eq!(data["needs_ocr_keys"], json!(["PEND01"]));
        assert_eq!(data["skip_ocr_keys"], json!(["DONE01"]));
        assert_eq!(data["no_pdf_keys"], json!(["NOPDF1"]));
        assert_eq!(data["needs_ocr_pages"], 2);
        assert!(data["ocr_configured"].is_boolean());
        assert_eq!(data["target_label"], "已索引");
        assert!(data["upload_disclosure"].as_str().unwrap().contains("1 篇"));
        assert_eq!(data["plan_token"].as_str().unwrap().len(), 64);

        // Thin compatibility alias: `index --dry-run --json --key PEND01`
        let (rc2, out2, _) = try_handle_ocr_dry_run_cli(
            &vault,
            &[
                "index".into(),
                "--dry-run".into(),
                "--json".into(),
                "--key".into(),
                "PEND01".into(),
            ],
        )
        .expect("index --dry-run alias handled");
        assert_eq!(rc2, 0, "out2={out2}");
        let parsed2: Value = serde_json::from_str(&out2).unwrap();
        assert_eq!(parsed2["data"]["total_selected"], 1);
        assert_eq!(parsed2["data"]["needs_ocr_keys"], json!(["PEND01"]));

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn render_audit_emits_raw_json_and_rc1_on_failure() {
        let vault = make_temp_vault("render");
        let report_path = vault
            .join(".paperforge")
            .join("ocr")
            .join("KEY00001")
            .join("render")
            .join("render.consistency.json");
        fs::write(
            &report_path,
            serde_json::to_string_pretty(&json!({
                "render_consistency_schema_version": 1,
                "audit_algorithm_version": 4,
                "paper_key": "KEY00001",
                "state": "FAILED",
                "issues": [{"code": "audit_execution_failure", "severity": "P0", "message": "broken"}]
            }))
            .unwrap(),
        )
        .unwrap();

        let (rc, out, _) = try_handle_render_cli(
            &vault,
            &["render".into(), "audit".into(), "--json".into()],
        )
        .unwrap();
        assert_eq!(rc, 1, "out={out}");
        let raw: Value = serde_json::from_str(&out).unwrap();
        // Raw JSON (MUST NOT have PFResult ok/command envelope)
        assert!(raw.get("ok").is_none());
        assert!(raw.get("command").is_none());
        assert_eq!(raw["state"], "FAILED");
        assert_eq!(raw["summary"]["failed"], 1);
        assert_eq!(raw["summary"]["issues"], 1);

        // Positional key syntax: `render audit KEY00001 --json`
        let (rc2, out2, _) = try_handle_render_cli(
            &vault,
            &["render".into(), "audit".into(), "KEY00001".into(), "--json".into()],
        )
        .unwrap();
        assert_eq!(rc2, 1, "out2={out2}");
        let raw2: Value = serde_json::from_str(&out2).unwrap();
        assert_eq!(raw2["state"], "FAILED");

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn ocr_dry_run_native_pdf_is_configured_and_local_offline() {
        let _lock = crate::platform::env_test_lock();
        let old_prov = std::env::var_os("PAPERFORGE_OCR_PROVIDER");
        let old_cred = std::env::var_os("PAPERFORGE_CREDENTIAL_OCR__DEFAULT");
        std::env::remove_var("PAPERFORGE_OCR_PROVIDER");
        std::env::remove_var("PAPERFORGE_CREDENTIAL_OCR__DEFAULT");

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let vault = std::env::temp_dir().join(format!("pf_ocr_dry_run_native_pdf_{nanos}"));
        let _ = fs::remove_dir_all(&vault);
        fs::create_dir_all(vault.join(".paperforge/indexes")).unwrap();
        fs::create_dir_all(vault.join("Papers/PEND01")).unwrap();
        fs::write(
            vault.join("paperforge.json"),
            json!({
                "schema_version": 2,
                "vault_config": { "system_dir": ".paperforge", "literature_dir": "Papers" },
                "ocr_provider": "native_pdf",
                "local_embedding_enabled": false,
                "vector_db_provider_type": "openai_sdk"
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            vault.join("Papers/PEND01/paper.pdf"),
            b"%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n",
        )
        .unwrap();
        let db = vault.join(".paperforge/indexes/paperforge.db");
        let conn = Connection::open(&db).unwrap();
        conn.execute_batch(
            "CREATE TABLE papers (
                zotero_key TEXT PRIMARY KEY, title TEXT, domain TEXT, collection_path TEXT,
                has_pdf INTEGER, pdf_path TEXT, ocr_status TEXT, page_count INTEGER
            );
            INSERT INTO papers VALUES ('PEND01', 'Offline Paper', 'Bio', 'Lab', 1, 'Papers/PEND01/paper.pdf', 'pending', 2);",
        )
        .unwrap();
        drop(conn);

        let (rc, out, _) = try_handle_ocr_dry_run_cli(
            &vault,
            &["ocr".into(), "--dry-run".into(), "--json".into(), "--all".into()],
        )
        .expect("ocr --dry-run handled");
        assert_eq!(rc, 0, "out={out}");
        let parsed: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["data"]["ocr_provider"], "native_pdf");
        assert_eq!(parsed["data"]["ocr_configured"], true, "{parsed}");
        assert_eq!(parsed["data"]["requires_remote_upload"], false, "{parsed}");
        assert!(
            parsed["data"]["upload_disclosure"]
                .as_str()
                .unwrap_or("")
                .contains("0 云端上传"),
            "{parsed}"
        );

        // Cloud provider with credential configured via canonical env var -> ocr_configured == true.
        fs::write(
            vault.join("paperforge.json"),
            json!({
                "schema_version": 2,
                "vault_config": { "system_dir": ".paperforge", "literature_dir": "Papers" },
                "ocr_provider": "paddleocr",
                "local_embedding_enabled": false,
                "vector_db_provider_type": "openai_sdk"
            })
            .to_string(),
        )
        .unwrap();
        std::env::set_var("PAPERFORGE_CREDENTIAL_OCR__DEFAULT", "tok_test_123");
        let (rc_c, out_c, _) = try_handle_ocr_dry_run_cli(
            &vault,
            &["ocr".into(), "--dry-run".into(), "--json".into(), "--all".into()],
        )
        .unwrap();
        assert_eq!(rc_c, 0);
        let parsed_c: Value = serde_json::from_str(&out_c).unwrap();
        assert_eq!(parsed_c["data"]["ocr_configured"], true, "{parsed_c}");
        assert_eq!(parsed_c["data"]["requires_remote_upload"], true, "{parsed_c}");

        if let Some(v) = old_prov {
            std::env::set_var("PAPERFORGE_OCR_PROVIDER", v);
        } else {
            std::env::remove_var("PAPERFORGE_OCR_PROVIDER");
        }
        if let Some(v) = old_cred {
            std::env::set_var("PAPERFORGE_CREDENTIAL_OCR__DEFAULT", v);
        } else {
            std::env::remove_var("PAPERFORGE_CREDENTIAL_OCR__DEFAULT");
        }
        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn test_note_set_flag_updates_db_json_and_frontmatter() {
        let vault = std::env::temp_dir().join(format!(
            "pf_note_set_flag_test_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&vault);
        fs::create_dir_all(vault.join(".paperforge/indexes")).unwrap();
        fs::create_dir_all(vault.join("Literature/KFLAG01")).unwrap();
        let note_path = vault.join("Literature/KFLAG01/KFLAG01.md");
        fs::write(
            &note_path,
            "---\nzotero_key: KFLAG01\ndo_ocr: false\nanalyze: false\n---\n\n# Paper Body\n",
        )
        .unwrap();
        fs::write(
            vault.join("paperforge.json"),
            json!({
                "schema_version": 2,
                "vault_config": { "system_dir": ".paperforge", "literature_dir": "Literature" }
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            vault.join(".paperforge/indexes/formal-library.json"),
            json!({
                "items": [{
                    "zotero_key": "KFLAG01",
                    "main_note_path": "Literature/KFLAG01/KFLAG01.md",
                    "do_ocr": false,
                    "analyze": false
                }]
            })
            .to_string(),
        )
        .unwrap();
        let db = Connection::open(vault.join(".paperforge/indexes/paperforge.db")).unwrap();
        db.execute(
            "CREATE TABLE papers (zotero_key TEXT PRIMARY KEY, main_note_path TEXT, do_ocr INTEGER DEFAULT 0, analyze INTEGER DEFAULT 0, updated_at TEXT)",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO papers (zotero_key, main_note_path, do_ocr, analyze, updated_at) VALUES ('KFLAG01', 'Literature/KFLAG01/KFLAG01.md', 0, 0, '')",
            [],
        )
        .unwrap();
        drop(db);

        // Valid mutation: analyze -> true
        let (rc, out, _) = try_handle_note_cli(
            &vault,
            &[
                "note".into(),
                "set-flag".into(),
                "--key".into(),
                "KFLAG01".into(),
                "--field".into(),
                "analyze".into(),
                "--value".into(),
                "true".into(),
                "--json".into(),
            ],
        )
        .expect("note set-flag handled");
        assert_eq!(rc, 0, "out={out}");
        let parsed: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["data"]["field"], "analyze");
        assert_eq!(parsed["data"]["value"], true);

        let md = fs::read_to_string(&note_path).unwrap();
        assert!(md.contains("analyze: true"), "frontmatter not updated: {md}");
        let db2 = Connection::open(vault.join(".paperforge/indexes/paperforge.db")).unwrap();
        let analyze_val: i64 = db2
            .query_row(
                "SELECT analyze FROM papers WHERE zotero_key = 'KFLAG01'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(analyze_val, 1);

        // Invalid field rejected cleanly
        let (rc_bad, out_bad, _) = try_handle_note_cli(
            &vault,
            &[
                "note".into(),
                "set-flag".into(),
                "--key".into(),
                "KFLAG01".into(),
                "--field".into(),
                "evil_col".into(),
                "--value".into(),
                "true".into(),
                "--json".into(),
            ],
        )
        .expect("note set-flag validation handled");
        assert_eq!(rc_bad, 2);
        let parsed_bad: Value = serde_json::from_str(&out_bad).unwrap();
        assert_eq!(parsed_bad["ok"], false);
        assert_eq!(parsed_bad["error"]["code"], "INVALID_FIELD");

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn test_ocr_dry_run_force_and_redo_include_already_ocrd_keys() {
        let vault = make_temp_vault("ocr_dry_run_force_redo");
        let _ = fs::remove_file(vault.join(".paperforge/indexes/paperforge.db"));
        let pdf_rel = "Resources/Literature/KEY00001/KEY00001.pdf";
        let pdf_abs = vault.join(pdf_rel);
        fs::create_dir_all(pdf_abs.parent().unwrap()).unwrap();
        fs::write(&pdf_abs, b"%PDF-1.4\n%fake\n").unwrap();
        fs::write(
            vault.join(".paperforge/indexes/formal-library.json"),
            json!({
                "items": [{
                    "zotero_key": "KEY00001",
                    "title": "Already OCRd Paper",
                    "has_pdf": true,
                    "pdf_path": pdf_rel,
                    "ocr_status": "done"
                }]
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            vault.join(".paperforge/ocr/KEY00001/meta.json"),
            json!({"zotero_key": "KEY00001", "ocr_status": "done"}).to_string(),
        )
        .unwrap();

        // Without --force: already OCR'd paper is skipped
        let (rc0, out0, _) = try_handle_ocr_dry_run_cli(
            &vault,
            &[
                "ocr".into(),
                "--dry-run".into(),
                "--json".into(),
                "--key".into(),
                "KEY00001".into(),
            ],
        )
        .expect("handled");
        assert_eq!(rc0, 0);
        let p0: Value = serde_json::from_str(&out0).unwrap();
        assert_eq!(p0["data"]["needs_ocr_keys"], json!([]));
        assert_eq!(p0["data"]["skip_ocr_keys"], json!(["KEY00001"]));

        // With --force, --redo, or `ocr redo`: already OCR'd paper is forced into needs_ocr_keys
        for argv in [
            vec!["ocr", "--dry-run", "--json", "--force", "--key", "KEY00001"],
            vec!["ocr", "--dry-run", "--json", "--redo", "--key", "KEY00001"],
            vec!["ocr", "redo", "--dry-run", "--json", "--key", "KEY00001"],
        ] {
            let owned: Vec<String> = argv.into_iter().map(String::from).collect();
            let (rc, out, _) = try_handle_ocr_dry_run_cli(&vault, &owned).expect("handled");
            assert_eq!(rc, 0, "argv={owned:?} out={out}");
            let parsed: Value = serde_json::from_str(&out).unwrap();
            assert_eq!(
                parsed["data"]["needs_ocr_keys"],
                json!(["KEY00001"]),
                "argv={owned:?} parsed={parsed}"
            );
            assert_eq!(
                parsed["data"]["skip_ocr_keys"],
                json!([]),
                "argv={owned:?} parsed={parsed}"
            );
        }

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn note_set_flag_preserves_utf8_bom_and_updates_frontmatter() {
        let vault = std::env::temp_dir().join(format!("pf-bom-flag-{}", std::process::id()));
        let _ = fs::remove_dir_all(&vault);
        let idx_dir = vault.join(".paperforge").join("indexes");
        let ws = vault.join("Resources").join("Literature").join("B1");
        fs::create_dir_all(&idx_dir).unwrap();
        fs::create_dir_all(&ws).unwrap();
        let note_path = ws.join("B1.md");
        fs::write(
            &note_path,
            "\u{feff}---\ntitle: BOM Note\ndo_ocr: false\n---\n\nBody text\n",
        )
        .unwrap();
        fs::write(
            idx_dir.join("formal-library.json"),
            json!({
                "items": [{
                    "zotero_key": "B1",
                    "main_note_path": "Resources/Literature/B1/B1.md",
                    "do_ocr": false
                }]
            })
            .to_string(),
        )
        .unwrap();

        let (rc, out, _) = try_handle_note_cli(
            &vault,
            &[
                "note".into(),
                "set-flag".into(),
                "--key".into(),
                "B1".into(),
                "--field".into(),
                "do_ocr".into(),
                "--value".into(),
                "true".into(),
                "--json".into(),
            ],
        )
        .expect("handled");
        assert_eq!(rc, 0, "{out}");
        let updated = fs::read_to_string(&note_path).unwrap();
        assert!(updated.starts_with("\u{feff}---\n"), "BOM must be preserved: {updated:?}");
        assert!(updated.contains("do_ocr: true"), "frontmatter must be updated: {updated}");
        let _ = fs::remove_dir_all(&vault);
    }
}

