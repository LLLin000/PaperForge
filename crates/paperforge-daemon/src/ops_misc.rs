//! Native Rust handlers for `reconcile`, `action`, `render`, and `repair` CLIs.
//!
//! Wire-format contracts:
//! - `reconcile` / `doctor --reconcile`: `PFResult` envelope with top-level `next_actions`.
//! - `action list` / `action describe`: `PFResult` envelope matching `ACTION_REGISTRY` (10 actions).
//! - `action preflight`: RAW JSON schema v1 (NOT `PFResult`).
//! - `render audit` / `render promote-r`: RAW JSON (NOT `PFResult`), `rc=1` on failure.
//! - `repair`: `PFResult` envelope, `rc=1` when divergences or path errors remain.

use crate::config_ops::{load_canonical_config, pf_err, pf_ok, resolve_vault_paths, PF_VERSION};
use crate::index_ops::{build_memory_db, read_formal_library_envelope};
use crate::mcp::{bump_vault_state_seq, format_unix_iso_utc};
use crate::ocr_artifact::{has_nonempty_fulltext, read_ocr_manifest, resolve_fulltext_md, resolve_raw_truth};
use crate::platform::{acquire_advisory_lock, atomic_write_bytes};
use crate::query_ops::resolve_engine_dir;
use crate::supervisor::NativeControlDaemon;
use crate::sync_ops::try_handle_sync_cli;
use rusqlite::{params, Connection, OpenFlags};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap};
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
        action_id: "index.run",
        label_code: "action.index.run",
        description_code: "action.index.run.description",
        scope_kinds: &["all", "papers"],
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
                    if scope_kind == "papers" {
                        let mut submitted = Vec::new();
                        for k in &keys {
                            submitted.push(daemon.submit_structure_rebuild(vault, k, false));
                        }
                        let env = pf_ok("action run", json!({ "action_id": action_id, "jobs": submitted }));
                        let out = if json_out {
                            format!("{env}\n")
                        } else {
                            format!("ok: {action_id}\n")
                        };
                        Some((0, out, String::new()))
                    } else {
                        None
                    }
                }
                "index.run" => {
                    let mut sync_argv = vec!["sync".to_string()];
                    if json_out {
                        sync_argv.push("--json".to_string());
                    }
                    try_handle_sync_cli(vault, &sync_argv, true)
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
                    _ => {}
                }
                i += 1;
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
            // Fall back cleanly to Python for P-proposal / staging-verified R promotion.
            None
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
    let mut divergent: Vec<Value> = Vec::new();
    let mut path_error_records: Vec<Value> = Vec::new();
    let mut by_type: BTreeMap<String, usize> = BTreeMap::new();
    let errors: Vec<Value> = Vec::new();

    if idx_path.is_file() {
        let lock_path = PathBuf::from(format!("{}.lock", idx_path.to_string_lossy()));
        let _guard = acquire_advisory_lock(&lock_path, 5000).ok();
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
                    if let Ok(bytes) = serde_json::to_vec_pretty(&doc) {
                        let _ = atomic_write_bytes(&idx_path, &bytes);
                    }
                }
            }
        }
    }

    let mut rebuilt = 0usize;
    if (fix || fix_paths) && db_path.is_file() {
        let lock_path = PathBuf::from(format!("{}.write.lock", db_path.to_string_lossy()));
        if let Ok(_g) = acquire_advisory_lock(&lock_path, 5000) {
            if let Ok(conn) = Connection::open_with_flags(
                &db_path,
                OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            ) {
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
                        let _ = conn.execute(
                            "UPDATE papers SET ocr_status = ?1, main_note_path = ?2, note_path = ?3, paper_root = ?4, fulltext_path = ?5, updated_at = ?6 WHERE zotero_key = ?7",
                            params![st, mn, np, pr, ft, now_utc_iso(), k],
                        );
                        rebuilt += 1;
                    }
                }
            }
        }
        let _ = bump_vault_state_seq(vault, "repair", &[]);
    }

    let path_error_total = path_error_records.len();
    let divergent_count = divergent.len();
    let has_issues = divergent_count > 0 || path_error_total > 0;
    let data = json!({
        "scanned": scanned,
        "divergent": divergent,
        "fixed": fixed,
        "errors": errors,
        "rebuilt": rebuilt,
        "path_errors": {
            "total": path_error_total,
            "by_type": by_type,
            "records": path_error_records,
        },
    });
    let env = if has_issues {
        pf_err(
            "repair",
            "VALIDATION_ERROR",
            &format!("Repair found {divergent_count} divergences and {path_error_total} path errors"),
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
    let rc = if has_issues { 1 } else { 0 };
    let stdout = if json_out {
        format!("{env}\n")
    } else if has_issues {
        format!("repair: Found {divergent_count} divergences and {path_error_total} path errors\n")
    } else {
        "repair: clean\n".to_string()
    };
    Some((rc, stdout, String::new()))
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
        assert_eq!(list_json["data"]["actions"].as_array().unwrap().len(), 10);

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
}
