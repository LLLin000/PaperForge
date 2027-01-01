//! Native Rust `<15ms` handlers for `dashboard --json`, `runtime-health --json`,
//! and `doctor --json` with zero Python dependency.
//!
//! Matches the exact JSON DTO shapes consumed by `paperforge/plugin/`:
//! - `dashboard`: `{ ok, command, version, data: { stats, permissions, items, ... } }`
//! - `runtime-health`: `{ ok, command, version, data: { runtime, summary, layers, capabilities } }`
//! - `doctor`: `{ ok: !has_fail, command, version, data: { checks, summary, verdict, next_action, ... } }`

use crate::config_ops::{load_canonical_config, pf_ok, resolve_vault_paths, PF_VERSION};
use crate::index_ops::{read_formal_library_envelope, CURRENT_SCHEMA_VERSION};
use crate::query_ops::{open_readonly_db, resolve_engine_dir, table_exists};
use crate::sdk_bridge::resolve_standalone_ocr_rs_bin;
use crate::supervisor::NativeControlDaemon;
use paperforge_zotero::discover::{detect_zotero_location, ZoteroLocationStatus};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

fn probe_writable(dir: &Path) -> bool {
    if !dir.is_dir() {
        return false;
    }
    let probe = dir.join(format!(".pf-write-probe-{}", std::process::id()));
    match fs::write(&probe, b"") {
        Ok(()) => {
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

fn resolve_obsidian_config_dir(vault: &Path) -> String {
    for var in ["PAPERFORGE_OBSIDIAN_CONFIG_DIR", "OBSIDIAN_CONFIG_DIR"] {
        if let Ok(raw) = std::env::var(var) {
            let trimmed = raw.trim().trim_matches(['/', '\\']);
            if !trimmed.is_empty() && !trimmed.contains("..") && !trimmed.contains('/') && !trimmed.contains('\\') {
                return trimmed.to_string();
            }
        }
    }
    if let Ok(cfg) = load_canonical_config(vault) {
        if let Some(raw) = cfg
            .doc
            .get("obsidian_config_dir")
            .or_else(|| cfg.doc.get("vault_config").and_then(|vc| vc.get("obsidian_config_dir")))
            .and_then(Value::as_str)
        {
            let trimmed = raw.trim().trim_matches(['/', '\\']);
            if !trimmed.is_empty() && !trimmed.contains("..") && !trimmed.contains('/') && !trimmed.contains('\\') {
                return trimmed.to_string();
            }
        }
    }
    ".obsidian".to_string()
}

fn read_vector_enabled(vault: &Path) -> (bool, Option<String>) {
    let config_dir = resolve_obsidian_config_dir(vault);
    let settings_path = vault
        .join(&config_dir)
        .join("plugins")
        .join("paperforge")
        .join("data.json");
    if !settings_path.is_file() {
        return (false, None);
    }
    match fs::read_to_string(&settings_path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
    {
        Some(v) => {
            let enabled = v
                .get("features")
                .and_then(|f| f.get("vector_db"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            (enabled, None)
        }
        None => (false, Some("Vector settings unreadable".to_string())),
    }
}

fn zotero_configured_dir(vault: &Path) -> Option<PathBuf> {
    let cfg = load_canonical_config(vault).ok()?;
    let paths = resolve_vault_paths(vault, &cfg.doc);
    paths
        .get("zotero_dir")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
}

fn detect_zotero_summary(vault: &Path) -> (bool, &'static str, Option<String>) {
    let configured = zotero_configured_dir(vault);
    match detect_zotero_location(vault, configured.as_deref()) {
        ZoteroLocationStatus::InsideVault { zotero_dir } => (
            true,
            "inside_vault",
            Some(zotero_dir.to_string_lossy().into_owned()),
        ),
        ZoteroLocationStatus::OutsideWithJunction { target_dir, .. } => (
            true,
            "outside_with_junction",
            Some(target_dir.to_string_lossy().into_owned()),
        ),
        ZoteroLocationStatus::OutsideNoJunction { zotero_dir } => (
            true,
            "outside_no_junction",
            Some(zotero_dir.to_string_lossy().into_owned()),
        ),
        ZoteroLocationStatus::Missing => {
            if let Some(auto) = crate::native_engines::env_or_auto_detect_zotero_data_dir() {
                if auto.join("zotero.sqlite").is_file() {
                    return (
                        true,
                        "auto_detected",
                        Some(auto.to_string_lossy().into_owned()),
                    );
                }
            }
            (false, "missing", None)
        }
    }
}

fn bucket_ocr_status(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "done" | "done_degraded" => "done",
        "failed" | "blocked" | "error" | "fatal_error" | "retryable_error" | "done_incomplete" => {
            "failed"
        }
        "nopdf" => "nopdf",
        _ => "pending",
    }
}

fn dashboard_stats_from_db(db_path: &Path, index_item_count: usize) -> Option<Value> {
    let conn = open_readonly_db(db_path)?;
    if !table_exists(&conn, "papers") {
        return None;
    }
    let mut total = 0i64;
    let mut pdf_healthy = 0i64;
    let mut pdf_missing = 0i64;
    let mut ocr_done = 0i64;
    let mut ocr_failed = 0i64;
    let mut ocr_pending = 0i64;
    {
        let mut stmt = conn
            .prepare(
                "SELECT has_pdf, COALESCE(ocr_status, ''), COUNT(*) FROM papers GROUP BY has_pdf, ocr_status",
            )
            .ok()?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, i64>(0).unwrap_or(0),
                    r.get::<_, String>(1).unwrap_or_default(),
                    r.get::<_, i64>(2).unwrap_or(0),
                ))
            })
            .ok()?;
        for row in rows.flatten() {
            let (has_pdf, ocr_raw, cnt) = row;
            total += cnt;
            if has_pdf == 1 {
                pdf_healthy += cnt;
            } else {
                pdf_missing += cnt;
            }
            match bucket_ocr_status(&ocr_raw) {
                "done" => ocr_done += cnt,
                "failed" => ocr_failed += cnt,
                "nopdf" => {}
                _ => ocr_pending += cnt,
            }
        }
    }
    if total == 0 && index_item_count > 0 {
        return None;
    }
    let mut domain_counts = Map::new();
    if let Ok(mut stmt) =
        conn.prepare("SELECT COALESCE(domain, ''), COUNT(*) FROM papers GROUP BY domain")
    {
        if let Ok(rows) = stmt.query_map([], |r| {
            Ok((r.get::<_, String>(0).unwrap_or_default(), r.get::<_, i64>(1).unwrap_or(0)))
        }) {
            for (d, cnt) in rows.flatten() {
                domain_counts.insert(d, json!(cnt));
            }
        }
    }
    let pdf_broken = (total - pdf_healthy - pdf_missing).max(0);
    Some(json!({
        "papers": total,
        "pdf_health": {
            "healthy": pdf_healthy,
            "missing": pdf_missing,
            "broken": pdf_broken,
        },
        "ocr_health": {
            "pending": ocr_pending,
            "done": ocr_done,
            "failed": ocr_failed,
        },
        "domain_counts": domain_counts,
    }))
}

fn dashboard_stats_from_items(items: &[Value]) -> Value {
    let mut pdf_healthy = 0i64;
    let mut pdf_missing = 0i64;
    let mut ocr_done = 0i64;
    let mut ocr_failed = 0i64;
    let mut ocr_pending = 0i64;
    let mut domain_counts: BTreeMap<String, i64> = BTreeMap::new();

    for item in items {
        let has_pdf = item.get("has_pdf").and_then(Value::as_bool).unwrap_or(false);
        if has_pdf {
            pdf_healthy += 1;
        } else {
            pdf_missing += 1;
        }
        let ocr_raw = item
            .get("ocr_status")
            .and_then(Value::as_str)
            .unwrap_or("pending");
        match bucket_ocr_status(ocr_raw) {
            "done" => ocr_done += 1,
            "failed" => ocr_failed += 1,
            "nopdf" => {}
            _ => ocr_pending += 1,
        }
        let domain = item
            .get("domain")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        *domain_counts.entry(domain).or_insert(0) += 1;
    }

    json!({
        "papers": items.len(),
        "pdf_health": {
            "healthy": pdf_healthy,
            "missing": pdf_missing,
            "broken": 0,
        },
        "ocr_health": {
            "pending": ocr_pending,
            "done": ocr_done,
            "failed": ocr_failed,
        },
        "domain_counts": domain_counts,
    })
}

/// Build native `dashboard --json` response.
pub fn build_dashboard(daemon: &NativeControlDaemon, vault: &Path) -> (i32, Value) {
    let engine = resolve_engine_dir(vault);
    let db_path = engine.join("indexes").join("paperforge.db");
    let items = read_formal_library_envelope(vault)
        .map(|(it, _, _)| it)
        .unwrap_or_default();

    let stats = dashboard_stats_from_db(&db_path, items.len())
        .unwrap_or_else(|| dashboard_stats_from_items(&items));

    let exports_dir = engine.join("exports");
    let has_exports = fs::read_dir(&exports_dir)
        .ok()
        .map(|rd| {
            rd.flatten().any(|e| {
                e.path()
                    .extension()
                    .and_then(|s| s.to_str())
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("json"))
            })
        })
        .unwrap_or(false);
    let (zotero_found, _, _) = detect_zotero_summary(vault);
    let has_config =
        vault.join("paperforge.json").is_file() && load_canonical_config(vault).is_ok();
    let vault_initialized = has_config && db_path.is_file();
    let ocr_bin = resolve_standalone_ocr_rs_bin();
    let ocr_ready = vault_initialized && ocr_bin.is_some();
    let embed_status = daemon.embed_bridge().status(None);
    let embed_ready =
        vault_initialized && embed_status["data"]["available"].as_bool().unwrap_or(false);
    let can_copy_context = vault_initialized && probe_writable(&engine);
    let jobs = daemon.list_jobs(Some(vault), false);

    let data = json!({
        "stats": stats,
        "permissions": {
            "can_sync": has_exports || zotero_found,
            "can_ocr": ocr_ready,
            "can_copy_context": can_copy_context,
        },
        "items": items,
        "active_jobs": jobs["active"],
        "runtime": {
            "backend": "rust-native",
            "ocr_ready": ocr_ready,
            "embed_ready": embed_ready,
            "zotero_detected": zotero_found,
        },
    });
    (0, pf_ok("dashboard", data))
}

fn layer(status: &str, evidence: Vec<String>, next_action: &str, repair_command: &str) -> Value {
    json!({
        "status": status,
        "evidence": evidence,
        "next_action": next_action,
        "repair_command": repair_command,
    })
}

/// Build native `runtime-health --json` response.
pub fn build_runtime_health(
    daemon: &NativeControlDaemon,
    vault: &Path,
    python_available: bool,
) -> (i32, Value) {
    let engine = resolve_engine_dir(vault);
    let pf_json = vault.join("paperforge.json");
    let db_path = engine.join("indexes").join("paperforge.db");
    let index_path = engine.join("indexes").join("formal-library.json");
    let logs_dir = engine.join("logs");

    let ocr_bin = resolve_standalone_ocr_rs_bin();
    let embed_status = daemon.embed_bridge().status(None);
    let embed_available = embed_status["data"]["available"].as_bool().unwrap_or(false);
    let embed_program = embed_status["data"]["program"].clone();

    // 1. Bootstrap layer
    let bootstrap = if !pf_json.is_file() {
        layer(
            "blocked",
            vec![format!("paperforge.json not found at {}", vault.display())],
            "Run paperforge config init to initialize vault",
            "paperforge config init",
        )
    } else if let Err(e) = load_canonical_config(vault) {
        let msg = e.to_pf_error("runtime-health")["error"]["message"]
            .as_str()
            .unwrap_or(e.code())
            .to_string();
        layer(
            "blocked",
            vec![format!("Cannot read paperforge.json: {msg}")],
            "Fix paperforge.json syntax",
            "paperforge doctor",
        )
    } else if !engine.is_dir() {
        layer(
            "degraded",
            vec![format!(
                "PaperForge directory not found at {}",
                engine.display()
            )],
            "Run paperforge config init to create directory structure",
            "paperforge config init",
        )
    } else {
        layer(
            "ok",
            vec![format!("paperforge.json ok at {}", pf_json.display())],
            "",
            "",
        )
    };
    let bootstrap_blocked = bootstrap["status"].as_str() == Some("blocked");

    // 2. Read layer (optional logs/ directory is created lazily on write and must not degrade read)
    let read = if bootstrap_blocked {
        layer(
            "blocked",
            vec!["Vault not initialized (paperforge.json missing or invalid)".to_string()],
            "Run paperforge config init to initialize vault",
            "paperforge config init",
        )
    } else if !index_path.is_file() {
        layer(
            "degraded",
            vec!["Canonical index not found".to_string()],
            "Run paperforge sync --rebuild-index",
            "paperforge sync --rebuild-index",
        )
    } else if !db_path.is_file() {
        layer(
            "degraded",
            vec!["Memory DB not found, can be rebuilt".to_string()],
            "Run paperforge memory build",
            "paperforge memory build",
        )
    } else {
        let mut ev = vec![
            "Canonical index found".to_string(),
            "Memory DB exists".to_string(),
        ];
        if logs_dir.is_dir() {
            ev.push("JSONL logs dir found".to_string());
        } else {
            ev.push("JSONL logs dir optional (created on demand)".to_string());
        }
        layer("ok", ev, "", "")
    };

    // 3. Write layer (never creates directories; blocked on uninitialized vaults)
    let write = if bootstrap_blocked {
        layer(
            "blocked",
            vec!["Vault not initialized (paperforge.json missing or invalid)".to_string()],
            "Run paperforge config init to initialize vault",
            "paperforge config init",
        )
    } else if logs_dir.is_dir() {
        if probe_writable(&logs_dir) {
            layer("ok", vec!["JSONL logs dir writable".to_string()], "", "")
        } else {
            layer(
                "blocked",
                vec!["JSONL logs dir not writable".to_string()],
                "Check filesystem permissions",
                "",
            )
        }
    } else {
        let parent = if engine.is_dir() {
            engine.as_path()
        } else {
            vault
        };
        if probe_writable(parent) {
            layer(
                "ok",
                vec![format!(
                    "Parent directory writable ({}); logs/ can be created on demand",
                    parent.display()
                )],
                "",
                "",
            )
        } else {
            layer(
                "blocked",
                vec!["JSONL logs dir missing or not writable".to_string()],
                "Run sync to create the logs directory",
                "paperforge sync",
            )
        }
    };

    // 4. Index layer (SQLite accessibility & integrity)
    let mut sqlite_accessible = false;
    let mut sqlite_integrity_ok = false;
    let index = if !db_path.is_file() {
        layer(
            "blocked",
            vec!["Memory DB not found".to_string()],
            "Run paperforge memory build",
            "paperforge memory build",
        )
    } else if let Some(conn) = open_readonly_db(&db_path) {
        sqlite_accessible = true;
        let schema_ver = conn
            .query_row(
                "SELECT value FROM meta WHERE key='schema_version'",
                [],
                |r| r.get::<_, String>(0),
            )
            .ok();
        let quick_ok = conn
            .query_row("PRAGMA quick_check", [], |r| r.get::<_, String>(0))
            .map(|s| s.eq_ignore_ascii_case("ok"))
            .unwrap_or(false);
        sqlite_integrity_ok = quick_ok;
        if !quick_ok {
            layer(
                "blocked",
                vec!["SQLite quick_check failed".to_string()],
                "Rebuild memory DB",
                "paperforge memory build",
            )
        } else if let Some(ver) = schema_ver {
            layer("ok", vec![format!("Schema version: {ver}")], "", "")
        } else {
            layer(
                "degraded",
                vec!["Schema version unknown".to_string()],
                "Rebuild memory DB",
                "paperforge memory build",
            )
        }
    } else {
        layer(
            "blocked",
            vec!["DB query failed".to_string()],
            "Rebuild memory DB",
            "paperforge memory build",
        )
    };

    // 5. Vector layer
    let (vector_enabled, vec_settings_err) = read_vector_enabled(vault);
    let mut vector = if bootstrap_blocked {
        let mut obj = layer(
            "blocked",
            vec!["Vault not initialized (paperforge.json missing or invalid)".to_string()],
            "Run paperforge config init to initialize vault",
            "paperforge config init",
        );
        obj["enabled"] = json!(false);
        obj
    } else if let Some(err) = vec_settings_err {
        let mut obj = layer(
            "degraded",
            vec![err],
            "Fix the PaperForge plugin settings",
            "paperforge doctor",
        );
        obj["enabled"] = json!(false);
        obj
    } else if !vector_enabled {
        let mut obj = layer("ok", vec!["Vector DB disabled by user".to_string()], "", "");
        obj["enabled"] = json!(false);
        obj
    } else {
        let embed_snap = crate::embed_bridge::read_embed_db_coverage(vault);
        if !embed_available && !embed_snap.has_vectors() {
            let mut obj = layer(
                "degraded",
                vec!["paperforge-embed binary not available".to_string()],
                "Install paperforge-embed for local semantic indexing",
                "paperforge doctor",
            );
            obj["enabled"] = json!(true);
            obj
        } else {
            let (vec_rows, summary_msg) = if embed_snap.has_vectors() {
                (
                    embed_snap.total_units,
                    format!(
                        "Vector DB ready ({} units, {} body, {} object, {} papers)",
                        embed_snap.total_units,
                        embed_snap.body_units,
                        embed_snap.object_units,
                        embed_snap.paper_count()
                    ),
                )
            } else {
                let legacy = open_readonly_db(&db_path)
                    .filter(|c| table_exists(c, "vec_body_meta"))
                    .and_then(|c| {
                        c.query_row("SELECT COUNT(*) FROM vec_body_meta", [], |r| {
                            r.get::<_, i64>(0)
                        })
                        .ok()
                    })
                    .unwrap_or(0);
                (legacy, format!("Vector DB ready ({legacy} body rows)"))
            };
            let mut obj = if vec_rows > 0 || embed_available {
                layer(
                    "ok",
                    vec![if vec_rows > 0 {
                        summary_msg
                    } else {
                        "Vector runtime ready (no vectors built yet)".to_string()
                    }],
                    "",
                    "",
                )
            } else {
                layer(
                    "degraded",
                    vec!["Vector DB not built yet".to_string()],
                    "Run `paperforge embed build` to build vector index",
                    "paperforge embed build",
                )
            };
            obj["enabled"] = json!(true);
            obj
        }
    };
    vector["job"] = json!({ "status": "idle" });

    let boot_s = bootstrap["status"].as_str().unwrap_or("ok");
    let read_s = read["status"].as_str().unwrap_or("ok");
    let write_s = write["status"].as_str().unwrap_or("ok");
    let index_s = index["status"].as_str().unwrap_or("ok");
    let vector_s = vector["status"].as_str().unwrap_or("ok");

    let mut blocked = false;
    let mut degraded = false;
    let mut reasons = Vec::new();
    if boot_s == "blocked" {
        blocked = true;
        reasons.push("Bootstrap blocked");
    }
    if read_s == "blocked" && write_s == "blocked" {
        blocked = true;
        reasons.push("Read and write both blocked");
    }
    if matches!(read_s, "degraded" | "blocked") {
        degraded = true;
        reasons.push("Read layer degraded");
    }
    if matches!(write_s, "degraded" | "blocked") {
        degraded = true;
        reasons.push("Write layer degraded");
    }
    if matches!(index_s, "degraded" | "blocked") {
        degraded = true;
        reasons.push("Index layer degraded");
    }
    if matches!(vector_s, "degraded" | "blocked") {
        degraded = true;
        reasons.push(if vector_s == "degraded" {
            "Vector build degraded"
        } else {
            "Vector DB blocked"
        });
    }
    let overall_status = if blocked {
        "blocked"
    } else if degraded {
        "degraded"
    } else {
        reasons.push("All systems operational");
        "ok"
    };

    let safe_read = !bootstrap_blocked && read_s == "ok";
    let safe_write = !bootstrap_blocked && write_s == "ok";
    let safe_build = !bootstrap_blocked && index_s == "ok";
    let vec_avail = !bootstrap_blocked && vector_s == "ok" && vector["enabled"].as_bool().unwrap_or(false);
    let crosslingual_ready = !bootstrap_blocked && db_path.is_file() && embed_available;
    let _ = python_available;
    let data = json!({
        "runtime": {
            "backend": "rust-native",
            "package_version": PF_VERSION,
            "daemon_alive": true,
            "pid": std::process::id(),
            "python_available": false,
            "ocr_rs_available": ocr_bin.is_some(),
            "ocr_rs_path": ocr_bin.as_ref().map(|p| p.to_string_lossy().into_owned()),
            "embed_available": embed_available,
            "embed_path": embed_program,
            "sqlite_accessible": sqlite_accessible,
            "sqlite_integrity_ok": sqlite_integrity_ok,
        },
        "summary": {
            "status": overall_status,
            "reason": reasons.join("; "),
            "safe_read": safe_read,
            "safe_write": safe_write,
            "safe_build": safe_build,
            "safe_vector": vec_avail,
        },
        "layers": {
            "bootstrap": bootstrap,
            "read": read,
            "write": write,
            "index": index,
            "vector": vector,
        },
        "capabilities": {
            "paper_context": safe_read,
            "reading_log_write": safe_write,
            "project_log_write": safe_write,
            "fts_search": safe_read,
            "vector_retrieve": vec_avail,
            "crosslingual_retrieval": crosslingual_ready,
        },
    });
    (0, pf_ok("runtime-health", data))
}

/// Build native `doctor --json` response.
pub fn build_doctor(
    daemon: &NativeControlDaemon,
    vault: &Path,
    python_available: bool,
) -> (i32, Value) {
    let mut checks: Vec<Value> = Vec::new();
    let mut add = |category: &str, status: &str, message: String, fix: &str| {
        checks.push(json!({
            "category": category,
            "status": status,
            "message": message,
            "fix": fix,
        }));
    };

    // 1. Vault config validation
    let pf_json = vault.join("paperforge.json");
    let loaded_cfg = if !pf_json.is_file() {
        add(
            "Vault 结构",
            "fail",
            format!("paperforge.json not found at {}", vault.display()),
            "Run `paperforge config init` to initialize the vault",
        );
        None
    } else {
        match load_canonical_config(vault) {
            Ok(cfg) => {
                add(
                    "Vault 结构",
                    "pass",
                    format!("paperforge.json valid at {}", pf_json.display()),
                    "",
                );
                Some(cfg)
            }
            Err(e) => {
                let msg = e.to_pf_error("doctor")["error"]["message"]
                    .as_str()
                    .unwrap_or(e.code())
                    .to_string();
                add(
                    "Vault 结构",
                    "fail",
                    format!("Invalid paperforge.json: {msg}"),
                    "Fix paperforge.json syntax or re-run `paperforge setup`",
                );
                None
            }
        }
    };

    // 2. Directories
    let engine = resolve_engine_dir(vault);
    if engine.is_dir() {
        add(
            "Vault 结构",
            "pass",
            format!("PaperForge directory present: {}", engine.display()),
            "",
        );
    } else {
        add(
            "Vault 结构",
            "warn",
            format!("PaperForge directory missing: {}", engine.display()),
            "Run `paperforge sync` to initialize directories",
        );
    }
    if let Some(ref cfg) = loaded_cfg {
        let paths = resolve_vault_paths(vault, &cfg.doc);
        if let Some(lit) = paths.get("literature").and_then(Value::as_str) {
            if Path::new(lit).is_dir() {
                add(
                    "Vault 结构",
                    "pass",
                    format!("Literature directory present: {lit}"),
                    "",
                );
            } else {
                add(
                    "Vault 结构",
                    "info",
                    format!("Literature directory not created yet: {lit}"),
                    "Run `paperforge sync` after configuring Zotero",
                );
            }
        }
    }

    // 3. Canonical index & DB schema
    let idx_path = engine.join("indexes").join("formal-library.json");
    if idx_path.is_file() {
        add(
            "Index Health",
            "pass",
            format!("Canonical index present: {}", idx_path.display()),
            "",
        );
    } else {
        add(
            "Index Health",
            "warn",
            "formal-library.json not found".to_string(),
            "Run `paperforge sync` to build canonical index",
        );
    }

    let db_path = engine.join("indexes").join("paperforge.db");
    if !db_path.is_file() {
        add(
            "Index Health",
            "warn",
            "paperforge.db not found".to_string(),
            "Run `paperforge memory build` to create the SQLite index",
        );
    } else if let Some(conn) = open_readonly_db(&db_path) {
        let qc = conn
            .query_row("PRAGMA quick_check", [], |r| r.get::<_, String>(0))
            .unwrap_or_else(|e| format!("error: {e}"));
        if qc.eq_ignore_ascii_case("ok") {
            add(
                "Index Health",
                "pass",
                "paperforge.db integrity quick_check passed".to_string(),
                "",
            );
        } else {
            add(
                "Index Health",
                "fail",
                format!("paperforge.db integrity quick_check failed: {qc}"),
                "Run `paperforge memory build` to rebuild the corrupted database",
            );
        }
        let schema_ver = conn
            .query_row(
                "SELECT value FROM meta WHERE key = 'schema_version'",
                [],
                |r| r.get::<_, String>(0),
            )
            .ok()
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0);
        if schema_ver == CURRENT_SCHEMA_VERSION {
            let cnt: i64 = if table_exists(&conn, "papers") {
                conn.query_row("SELECT COUNT(*) FROM papers", [], |r| r.get(0))
                    .unwrap_or(0)
            } else {
                0
            };
            add(
                "Index Health",
                "pass",
                format!("paperforge.db schema v{schema_ver} ok ({cnt} papers)"),
                "",
            );
        } else {
            add(
                "Index Health",
                "warn",
                format!(
                    "paperforge.db schema v{schema_ver} (expected v{CURRENT_SCHEMA_VERSION})"
                ),
                "Run `paperforge memory build` to upgrade schema",
            );
        }
    } else {
        add(
            "Index Health",
            "fail",
            format!("Unable to open paperforge.db at {}", db_path.display()),
            "Run `paperforge memory build` to rebuild",
        );
    }

    // 4. Native OCR, Embed, Zotero, and optional Python worker readiness
    let ocr_bin = resolve_standalone_ocr_rs_bin();
    if let Some(ref p) = ocr_bin {
        add(
            "OCR 配置",
            "pass",
            format!("paperforge-ocr-rs ready: {}", p.display()),
            "",
        );
    } else {
        add(
            "OCR 配置",
            "info",
            "Standalone paperforge-ocr-rs binary not found".to_string(),
            "Install paperforge-ocr-rs or set PAPERFORGE_OCR_BIN",
        );
    }

    let embed_status = daemon.embed_bridge().status(None);
    let embed_available = embed_status["data"]["available"].as_bool().unwrap_or(false);
    if embed_available {
        add(
            "Vector Runtime",
            "pass",
            format!(
                "paperforge-embed ready: {}",
                embed_status["data"]["program"].as_str().unwrap_or("")
            ),
            "",
        );
    } else {
        add(
            "Vector Runtime",
            "info",
            "Standalone paperforge-embed binary not found (optional)".to_string(),
            "Install paperforge-embed or set PAPERFORGE_EMBED_BIN for native hybrid search",
        );
    }

    let (zotero_found, zotero_mode, zotero_dir) = detect_zotero_summary(vault);
    if zotero_found {
        add(
            "Path Resolution",
            "pass",
            format!(
                "Zotero detected ({zotero_mode}): {}",
                zotero_dir.as_deref().unwrap_or("")
            ),
            "",
        );
    } else {
        add(
            "Path Resolution",
            "info",
            "Zotero data directory not detected".to_string(),
            "Set `zotero_data_dir` via `paperforge config set zotero_data_dir <path>`",
        );
    }

    add(
        "Python 环境",
        "info",
        "Running in zero-Python native Rust mode".to_string(),
        "",
    );

    let mut pass_cnt = 0usize;
    let mut warn_cnt = 0usize;
    let mut fail_cnt = 0usize;
    let mut info_cnt = 0usize;
    for c in &checks {
        match c["status"].as_str().unwrap_or("info") {
            "pass" => pass_cnt += 1,
            "warn" => warn_cnt += 1,
            "fail" => fail_cnt += 1,
            _ => info_cnt += 1,
        }
    }
    let has_fail = fail_cnt > 0;
    let has_warn = warn_cnt > 0;
    let verdict = if has_fail {
        "FAIL"
    } else if has_warn {
        "WARN"
    } else {
        "OK"
    };
    let next_action = if has_fail {
        "Recommended: review failing checks above"
    } else if has_warn {
        "Recommended: `paperforge doctor` indicates warnings - review above"
    } else {
        "Recommended: `paperforge sync` to ensure index is current"
    };

    let health_fast = crate::vault_health::scan_vault_health(vault, "fast", None);
    let health_summary = health_fast
        .get("data")
        .and_then(|d| d.get("counts"))
        .cloned()
        .unwrap_or_else(|| json!({}));

    let payload = json!({
        "ok": !has_fail,
        "command": "doctor",
        "version": PF_VERSION,
        "data": {
            "checks": checks,
            "summary": {
                "total": pass_cnt + warn_cnt + fail_cnt + info_cnt,
                "pass": pass_cnt,
                "warn": warn_cnt,
                "fail": fail_cnt,
                "info": info_cnt,
            },
            "health_summary": health_summary,
            "verdict": verdict,
            "next_action": next_action,
            "python_worker_available": false,
            "ocr_rs_available": ocr_bin.is_some(),
            "embed_available": embed_available,
            "zotero_detected": zotero_found,
            "engine": "rust-native",
        }
    });
    let _ = python_available;
    (if has_fail { 1 } else { 0 }, payload)
}

fn parse_semver_tuple(v: &str) -> Option<(u64, u64, u64)> {
    let core = v.trim().trim_start_matches('v').split('-').next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    let patch = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    Some((major, minor, patch))
}

/// Native vault-independent CLI handler for `runtime status [--expected-version V] [--min-engine-version V] --json`.
pub fn try_handle_runtime_status_cli(argv: &[String]) -> Option<(i32, String, String)> {
    if argv.first().map(String::as_str) != Some("runtime")
        || argv.get(1).map(String::as_str) != Some("status")
    {
        return None;
    }
    let mut expected_version: Option<String> = None;
    let mut min_engine_version: Option<String> = None;
    let mut has_json = false;
    let mut i = 2;
    while i < argv.len() {
        match argv[i].as_str() {
            "--json" => has_json = true,
            "--expected-version" => {
                expected_version = argv.get(i + 1).map(|s| s.trim().to_string());
                i += 1;
            }
            s if s.starts_with("--expected-version=") => {
                expected_version = s.strip_prefix("--expected-version=").map(|v| v.trim().to_string());
            }
            "--min-engine-version" => {
                min_engine_version = argv.get(i + 1).map(|s| s.trim().to_string());
                i += 1;
            }
            s if s.starts_with("--min-engine-version=") => {
                min_engine_version = s.strip_prefix("--min-engine-version=").map(|v| v.trim().to_string());
            }
            _ => return None,
        }
        i += 1;
    }
    if !has_json {
        return None;
    }
    let daemon_version = env!("CARGO_PKG_VERSION");
    let expected_clean = expected_version
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let version_matches_expected = match expected_clean {
        Some(exp) => exp == daemon_version,
        None => true,
    };
    let min_clean = min_engine_version
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let compatible = match (min_clean.and_then(parse_semver_tuple), parse_semver_tuple(daemon_version)) {
        (Some(min_t), Some(cur_t)) => cur_t >= min_t,
        _ => true,
    };
    let exe_path = std::env::current_exe()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();
    let vector_ready = crate::embed_bridge::resolve_embed_binary().is_some();
    let runtime_state = if compatible && version_matches_expected {
        "ready"
    } else {
        "attention"
    };
    let payload = json!({
        "runtime_ready": compatible,
        "runtime_state": runtime_state,
        "pointer_path": exe_path,
        "pointer_version": daemon_version,
        "python_path": Value::Null,
        "python_exists": false,
        "paperforge_version": daemon_version,
        "version_matches_expected": version_matches_expected,
        "compatible": compatible,
        "min_engine_version": min_clean,
        "deps_lock_matches": true,
        "uv_path": Value::Null,
        "vector_ready": vector_ready,
        "installer": "native_rust_daemon",
    });
    Some((0, format!("{payload}\n"), String::new()))
}

/// CLI fast-path dispatcher for `dashboard --json`, `runtime-health --json`, `runtime status --json`, and `doctor --json`.
/// Returns `None` on unhandled flags (e.g., `--reconcile`, which is handled by `ops_misc`).
pub fn try_handle_health_cli(
    daemon: &NativeControlDaemon,
    vault: &Path,
    argv: &[String],
    _python_available: bool,
) -> Option<(i32, String, String)> {
    if let Some(res) = try_handle_runtime_status_cli(argv) {
        return Some(res);
    }
    let cmd = argv.first().map(String::as_str)?;
    let has_json = argv.iter().any(|a| a == "--json");
    if !has_json {
        return None;
    }
    match cmd {
        "dashboard" => {
            if argv[1..].iter().any(|a| a != "--json") {
                return None;
            }
            let (rc, payload) = build_dashboard(daemon, vault);
            Some((rc, format!("{payload}\n"), String::new()))
        }
        "runtime-health" => {
            if argv[1..].iter().any(|a| a != "--json") {
                return None;
            }
            let (rc, payload) = build_runtime_health(daemon, vault, false);
            Some((rc, format!("{payload}\n"), String::new()))
        }
        "doctor" => {
            // `--reconcile` is handled before `health_ops` by `ops_misc::try_handle_reconcile_cli`.
            if argv[1..].iter().any(|a| a != "--json") {
                return None;
            }
            let (rc, payload) = build_doctor(daemon, vault, false);
            Some((rc, format!("{payload}\n"), String::new()))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::index_ops::build_memory_db;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_vault(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "pf-health-ops-{label}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(dir.join(".paperforge").join("indexes")).unwrap();
        fs::create_dir_all(dir.join("Resources").join("Literature")).unwrap();
        fs::write(
            dir.join("paperforge.json"),
            serde_json::to_string_pretty(&json!({
                "schema_version": 2,
                "vault_config": {
                    "system_dir": ".paperforge",
                    "resources_dir": "Resources",
                    "literature_dir": "Literature"
                }
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(
            dir.join(".paperforge")
                .join("indexes")
                .join("formal-library.json"),
            serde_json::to_string_pretty(&json!({
                "schema_version": "2",
                "generated_at": "2026-12-21T00:00:00+00:00",
                "paper_count": 1,
                "items": [{
                    "zotero_key": "HLT001",
                    "title": "Health Check Study",
                    "domain": "General",
                    "has_pdf": true,
                    "ocr_status": "done",
                    "deep_reading_status": "pending",
                    "note_path": "Resources/Literature/General/HLT001/HLT001.md",
                    "main_note_path": "Resources/Literature/General/HLT001/HLT001.md",
                    "ai_path": "Resources/Literature/General/HLT001/ai/"
                }]
            }))
            .unwrap(),
        )
        .unwrap();
        let (rc, _) = build_memory_db(&dir, None);
        assert_eq!(rc, 0);
        dir
    }

    #[test]
    fn dashboard_runtime_health_and_doctor_work_without_python() {
        let vault = make_temp_vault("zero-py");
        let daemon = NativeControlDaemon::new(None, None);

        let (drc, dout, _) = try_handle_health_cli(
            &daemon,
            &vault,
            &["dashboard".into(), "--json".into()],
            false,
        )
        .unwrap();
        assert_eq!(drc, 0);
        let dval: Value = serde_json::from_str(&dout).unwrap();
        assert_eq!(dval["ok"], true);
        assert_eq!(dval["command"], "dashboard");
        assert_eq!(dval["data"]["stats"]["papers"], 1);
        assert_eq!(dval["data"]["stats"]["ocr_health"]["done"], 1);
        assert_eq!(dval["data"]["items"].as_array().unwrap().len(), 1);

        let (hrc, hout, _) = try_handle_health_cli(
            &daemon,
            &vault,
            &["runtime-health".into(), "--json".into()],
            false,
        )
        .unwrap();
        assert_eq!(hrc, 0);
        let hval: Value = serde_json::from_str(&hout).unwrap();
        assert_eq!(hval["ok"], true);
        assert_eq!(hval["command"], "runtime-health");
        assert_eq!(hval["data"]["runtime"]["daemon_alive"], true);
        assert_eq!(hval["data"]["runtime"]["sqlite_integrity_ok"], true);
        assert_eq!(hval["data"]["summary"]["safe_write"], true);
        assert_eq!(hval["data"]["summary"]["safe_build"], true);
        // Zero Python is NOT a hard failure.
        assert_eq!(hval["data"]["runtime"]["python_available"], false);
        assert_ne!(hval["data"]["summary"]["status"], "blocked");

        let (rrc, rout, _) = try_handle_health_cli(
            &daemon,
            &vault,
            &["doctor".into(), "--json".into()],
            false,
        )
        .unwrap();
        assert_eq!(rrc, 0);
        let rval: Value = serde_json::from_str(&rout).unwrap();
        assert_eq!(rval["ok"], true);
        assert_eq!(rval["command"], "doctor");
        assert_eq!(rval["data"]["python_worker_available"], false);
        assert_eq!(rval["data"]["summary"]["fail"], 0);
        assert!(rval["data"]["checks"].as_array().unwrap().len() >= 4);

        // Unhandled flags fall through to Python.
        assert!(try_handle_health_cli(
            &daemon,
            &vault,
            &["doctor".into(), "--reconcile".into(), "--json".into()],
            true,
        )
        .is_none());

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn blank_vault_reports_honest_false_readiness_and_synced_vault_allows_missing_logs() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let blank = std::env::temp_dir().join(format!(
            "pf-health-blank-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&blank).unwrap();
        let daemon = NativeControlDaemon::new(None, None);

        // Blank vault dashboard must never fake-green OCR/embed readiness
        let (drc, dout, _) = try_handle_health_cli(
            &daemon,
            &blank,
            &["dashboard".into(), "--json".into()],
            false,
        )
        .unwrap();
        assert_eq!(drc, 0);
        let dval: Value = serde_json::from_str(&dout).unwrap();
        assert_eq!(dval["data"]["permissions"]["can_ocr"], false, "{dval}");
        assert_eq!(dval["data"]["runtime"]["ocr_ready"], false, "{dval}");
        assert_eq!(dval["data"]["runtime"]["embed_ready"], false, "{dval}");

        // Blank vault runtime-health must never fake-green safe_write, crosslingual_retrieval, or layers.vector
        let (hrc, hout, _) = try_handle_health_cli(
            &daemon,
            &blank,
            &["runtime-health".into(), "--json".into()],
            false,
        )
        .unwrap();
        assert_eq!(hrc, 0);
        let hval: Value = serde_json::from_str(&hout).unwrap();
        assert_eq!(hval["data"]["summary"]["status"], "blocked", "{hval}");
        assert_eq!(hval["data"]["summary"]["safe_write"], false, "{hval}");
        assert_eq!(
            hval["data"]["capabilities"]["crosslingual_retrieval"], false,
            "{hval}"
        );
        assert_ne!(hval["data"]["layers"]["vector"]["status"], "ok", "{hval}");
        assert!(
            !hout.contains("--modular"),
            "retired --modular hint must not appear in runtime-health: {hout}"
        );

        // Blank vault doctor must not emit retired --modular hint
        let (_rrc, rout, _) = try_handle_health_cli(
            &daemon,
            &blank,
            &["doctor".into(), "--json".into()],
            false,
        )
        .unwrap();
        assert!(
            !rout.contains("--modular"),
            "retired --modular hint must not appear in doctor: {rout}"
        );

        let _ = fs::remove_dir_all(&blank);

        // Synced vault without optional logs/ directory must remain ok with safe_read=true
        let synced = make_temp_vault("synced-no-logs");
        assert!(!synced.join(".paperforge").join("logs").exists());
        let (shrc, shout, _) = try_handle_health_cli(
            &daemon,
            &synced,
            &["runtime-health".into(), "--json".into()],
            false,
        )
        .unwrap();
        assert_eq!(shrc, 0);
        let shval: Value = serde_json::from_str(&shout).unwrap();
        assert_eq!(shval["data"]["summary"]["status"], "ok", "{shval}");
        assert_eq!(shval["data"]["summary"]["safe_read"], true, "{shval}");
        assert_eq!(shval["data"]["summary"]["safe_write"], true, "{shval}");
        let _ = fs::remove_dir_all(&synced);
    }

    #[test]
    fn doctor_runs_quick_check_and_honors_custom_obsidian_config_dir() {
        let vault = make_temp_vault("doctor-quick-check-custom-cfg");
        let custom_dir = vault.join(".my-obsidian").join("plugins").join("paperforge");
        fs::create_dir_all(&custom_dir).unwrap();
        fs::write(
            custom_dir.join("data.json"),
            json!({ "features": { "vector_db": true } }).to_string(),
        )
        .unwrap();
        let cfg_path = vault.join("paperforge.json");
        let mut cfg: Value = serde_json::from_str(&fs::read_to_string(&cfg_path).unwrap()).unwrap();
        cfg["obsidian_config_dir"] = json!(".my-obsidian");
        fs::write(&cfg_path, serde_json::to_string_pretty(&cfg).unwrap()).unwrap();

        let (enabled, err) = read_vector_enabled(&vault);
        assert!(err.is_none(), "unexpected error: {err:?}");
        assert!(enabled, "must read vector_db from custom obsidian_config_dir");

        let daemon = NativeControlDaemon::new(None, None);
        let (_rc, rout, _) = try_handle_health_cli(
            &daemon,
            &vault,
            &["doctor".into(), "--json".into()],
            false,
        )
        .unwrap();
        let parsed: Value = serde_json::from_str(&rout).unwrap();
        let has_qc = parsed["data"]["checks"]
            .as_array()
            .is_some_and(|arr| {
                arr.iter().any(|c| {
                    c["message"]
                        .as_str()
                        .unwrap_or("")
                        .contains("quick_check passed")
                })
            });
        assert!(has_qc, "doctor must run PRAGMA quick_check: {parsed}");
        let _ = fs::remove_dir_all(&vault);
    }
}
