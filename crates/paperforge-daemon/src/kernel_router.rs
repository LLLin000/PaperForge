//! Unified Kernel Router, Capability Manifest & Runtime State for `paperforge-daemon`.
//!
//! Single source of truth for:
//! 1. Declarative route/capability table (`KERNEL_ROUTES`, `kernel_capabilities_json`)
//! 2. Instant, side-effect-free vault runtime snapshot (`build_vault_runtime_state`)
//! 3. Centralized native CLI fast-path dispatch (`try_dispatch_no_vault_native_cli`,
//!    `try_dispatch_native_cli`) so `main.rs` stays a thin RPC multiplexer.
//!
//! Safety invariants:
//! - `build_vault_runtime_state` returns credential metadata ONLY (`auth_ops::credential_status_json`);
//!   secret values are NEVER included.
//! - Zero network calls inside `build_vault_runtime_state` (fast `<5ms` local snapshot).

use crate::annotations_batch_ops::try_handle_annotations_agent_apply_cli;
use crate::auth_ops::{credential_status_json, try_handle_auth_cli, VALID_KINDS};
use crate::board_ops::{
    try_handle_memory_card_cli, try_handle_paper_board_cli, try_handle_read_cli,
};
use crate::brief::build_agent_brief;
use crate::config_ops::{load_canonical_config, pf_err, pf_ok, try_handle_config_cli, ConfigIssue, FIELD_SPECS, PF_VERSION};
use crate::deep_read_ops::try_handle_deep_finalize_cli;
use crate::health_ops::try_handle_health_cli;
use crate::index_ops::try_handle_memory_cli;
use crate::lookup_status_ops::try_handle_lookup_status_cli;
use crate::mcp::{
    handle_agent_onboarding, handle_mcp_check_with_options, handle_mcp_config, handle_mcp_install,
    handle_skill_sync_all, handle_skill_sync_hub,
};
use crate::memory_log_ops::{try_handle_log_cli, try_handle_memory_card_mutation_cli};
use crate::native_engines::handle_native_zotero_discover;
use crate::ocr_conflicts_ops::try_handle_ocr_conflicts_cli;
use crate::ops_misc::{
    try_handle_action_cli, try_handle_note_cli, try_handle_ocr_dry_run_cli,
    try_handle_reconcile_cli, try_handle_render_cli, try_handle_repair_cli,
};
use crate::pdf_render_ops::try_handle_view_pdf_cli;
use crate::probe_ops::try_handle_probe_cli;
use crate::query_ops::{
    try_handle_annotations_cli, try_handle_retrieve_cli, try_handle_search_cli,
    try_handle_upgrade_cli,
};
use crate::related_ops::try_handle_related_cli;
use crate::sdk_bridge::resolve_standalone_ocr_rs_bin;
use crate::storage_ops::try_handle_storage_cli;
use crate::supervisor::NativeControlDaemon;
use crate::sync_ops::try_handle_sync_cli;
use crate::tool_bridges::{FetchBridge, TransBridge};
use crate::vault_health::try_handle_health_engine_cli;
use crate::versions_ops::try_handle_versions_cli;
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};

/// Declarative descriptor for a command/capability route served by the kernel.
#[derive(Debug, Clone, Copy)]
pub struct KernelRoute {
    pub command: &'static str,
    /// Execution tier: `"native"` (in-process Rust), `"companion"` (sibling Rust binary),
    /// or `"fallback"` (Python optional worker).
    pub tier: &'static str,
    pub requires_vault: bool,
    pub description: &'static str,
}

pub const KERNEL_ROUTES: &[KernelRoute] = &[
    KernelRoute {
        command: "auth",
        tier: "native",
        requires_vault: false,
        description: "OS keyring credential status/set/delete (never returns secrets).",
    },
    KernelRoute {
        command: "config",
        tier: "native",
        requires_vault: true,
        description: "Canonical schema v2 config get/set/init/migrate.",
    },
    KernelRoute {
        command: "probe",
        tier: "native",
        requires_vault: true,
        description: "Zero-Python readiness probes for installation, library, OCR, memory, help, maintenance.",
    },
    KernelRoute {
        command: "ocr.probe",
        tier: "native",
        requires_vault: true,
        description: "Native `ocr list` and `ocr test-connection`.",
    },
    KernelRoute {
        command: "ocr.parse",
        tier: "companion",
        requires_vault: true,
        description: "Background PDF OCR via standalone `paperforge-ocr-rs` (`OCR -> build_memory_db -> maybe_trigger_auto_embed`).",
    },
    KernelRoute {
        command: "ocr.plan",
        tier: "native",
        requires_vault: true,
        description: "Native Zero-Python `ocr --dry-run --json` preflight planner.",
    },
    KernelRoute {
        command: "embed.probe",
        tier: "native",
        requires_vault: true,
        description: "Native `embed status`, `embed test-connection`, and `embed list-models`.",
    },
    KernelRoute {
        command: "embed.index",
        tier: "companion",
        requires_vault: true,
        description: "Local semantic indexing via `paperforge-embed` streaming `paperforge.db` -> `embed.db`.",
    },
    KernelRoute {
        command: "sync",
        tier: "native",
        requires_vault: true,
        description: "Zotero SQLite sync into `formal-library.json` and `paperforge.db`.",
    },
    KernelRoute {
        command: "memory",
        tier: "native",
        requires_vault: true,
        description: "Canonical `paperforge.db` index build, stats, and checks.",
    },
    KernelRoute {
        command: "retrieve",
        tier: "native",
        requires_vault: true,
        description: "Hybrid evidence retrieval (`embed.db` when present, FTS5 fallback).",
    },
    KernelRoute {
        command: "search",
        tier: "native",
        requires_vault: true,
        description: "Native FTS5 literature search.",
    },
    KernelRoute {
        command: "annotations",
        tier: "native",
        requires_vault: true,
        description: "PDF annotation CRUD, quote grounding, promote, and batch agent-apply.",
    },
    KernelRoute {
        command: "memory-card",
        tier: "native",
        requires_vault: true,
        description: "Memory card read, history, refine, clear, and Base snapshot projection.",
    },
    KernelRoute {
        command: "reading-log",
        tier: "native",
        requires_vault: true,
        description: "Native reading log read/write and project index rendering.",
    },
    KernelRoute {
        command: "project-log",
        tier: "native",
        requires_vault: true,
        description: "Native project log and methodology archive read/write.",
    },
    KernelRoute {
        command: "related",
        tier: "native",
        requires_vault: true,
        description: "Hybrid BM25 + semantic + citation related-papers graph.",
    },
    KernelRoute {
        command: "paper-lookup",
        tier: "native",
        requires_vault: true,
        description: "Native paper lookup across library index and workspaces.",
    },
    KernelRoute {
        command: "paper-status",
        tier: "native",
        requires_vault: true,
        description: "Native batch paper OCR/index/memory status query.",
    },
    KernelRoute {
        command: "view-pdf",
        tier: "native",
        requires_vault: true,
        description: "OCR crop fast-path and dynamic PDFium page/region PNG rendering.",
    },
    KernelRoute {
        command: "deep-finalize",
        tier: "native",
        requires_vault: true,
        description: "Native deep-read finalize and index/note synchronization.",
    },
    KernelRoute {
        command: "storage",
        tier: "native",
        requires_vault: true,
        description: "Native storage analytics, DB compaction, cache/backup quarantine.",
    },
    KernelRoute {
        command: "trash",
        tier: "native",
        requires_vault: true,
        description: "Native trash list, restore, and purge operations.",
    },
    KernelRoute {
        command: "versions",
        tier: "native",
        requires_vault: true,
        description: "Native OCR/artifact version inspection and management.",
    },
    KernelRoute {
        command: "ocr.conflicts",
        tier: "native",
        requires_vault: true,
        description: "Native OCR conflict listing and resolution.",
    },
    KernelRoute {
        command: "reconcile",
        tier: "native",
        requires_vault: true,
        description: "Epoch-2 derived-state reconciliation (`reconcile` and `doctor --reconcile`).",
    },
    KernelRoute {
        command: "action",
        tier: "native",
        requires_vault: true,
        description: "Native action registry listing, plan, and dispatch.",
    },
    KernelRoute {
        command: "render",
        tier: "native",
        requires_vault: true,
        description: "Native paper note rendering from OCR artifacts.",
    },
    KernelRoute {
        command: "repair",
        tier: "native",
        requires_vault: true,
        description: "Native vault/artifact integrity repair.",
    },
    KernelRoute {
        command: "read",
        tier: "native",
        requires_vault: true,
        description: "Paper fulltext & anchor reader (supports OCR Bundle v2 and legacy layouts).",
    },
    KernelRoute {
        command: "paper-board",
        tier: "native",
        requires_vault: true,
        description: "Unified paper status board and OCR artifact inspection.",
    },
    KernelRoute {
        command: "health",
        tier: "native",
        requires_vault: true,
        description: "Native `dashboard`, `runtime-health`, and `doctor` diagnostics.",
    },
    KernelRoute {
        command: "agent-brief",
        tier: "native",
        requires_vault: true,
        description: "Compact vault/paper brief for AI agents.",
    },
    KernelRoute {
        command: "mcp",
        tier: "native",
        requires_vault: true,
        description: "Native `mcp-config`, `mcp-install`, `mcp-check`, `agent-onboarding`.",
    },
    KernelRoute {
        command: "skill-sync-all",
        tier: "native",
        requires_vault: false,
        description: "Sync packaged PaperForge skill files into detected agent directories.",
    },
    KernelRoute {
        command: "upgrade.plan",
        tier: "native",
        requires_vault: true,
        description: "Zero-Python `upgrade --plan --json` including `config.migrate_v2` detection.",
    },
    KernelRoute {
        command: "ground.quote",
        tier: "native",
        requires_vault: true,
        description: "Native PDF quote/evidence coordinate grounding.",
    },
    KernelRoute {
        command: "zotero.discover",
        tier: "native",
        requires_vault: false,
        description: "Native Zotero data dir detection and collection hierarchy reader.",
    },
    KernelRoute {
        command: "native.ground.quote",
        tier: "native",
        requires_vault: true,
        description: "In-process native PDF quote/evidence coordinate grounding RPC.",
    },
    KernelRoute {
        command: "native.zotero.discover",
        tier: "native",
        requires_vault: false,
        description: "In-process native Zotero data directory detection RPC.",
    },
    KernelRoute {
        command: "native.zotero.collections",
        tier: "native",
        requires_vault: false,
        description: "In-process native Zotero collection hierarchy reader RPC.",
    },
    KernelRoute {
        command: "native.embed.status",
        tier: "companion",
        requires_vault: false,
        description: "Warm companion `paperforge-embed` availability & status probe.",
    },
    KernelRoute {
        command: "native.embed.search",
        tier: "companion",
        requires_vault: true,
        description: "Warm hybrid/vector/BM25 search via companion `paperforge-embed`.",
    },
    KernelRoute {
        command: "native.embed.index",
        tier: "companion",
        requires_vault: true,
        description: "Incremental embedding unit indexing via companion `paperforge-embed`.",
    },
    KernelRoute {
        command: "native.embed.relations",
        tier: "companion",
        requires_vault: true,
        description: "Semantic related-papers query via companion `paperforge-embed`.",
    },
    KernelRoute {
        command: "native.trans.status",
        tier: "companion",
        requires_vault: false,
        description: "Zero-spawn availability probe for companion `paperforge-trans`.",
    },
    KernelRoute {
        command: "native.trans.layout",
        tier: "companion",
        requires_vault: true,
        description: "Cached-first live translation layout via `paperforge-trans` (`trans-layout.<lang>.json`).",
    },
    KernelRoute {
        command: "native.trans.pdf",
        tier: "companion",
        requires_vault: true,
        description: "Cached-first publication-grade translated PDF via `paperforge-trans translate` (`translated.<lang>.pdf`).",
    },
    KernelRoute {
        command: "native.trans.paper_status",
        tier: "companion",
        requires_vault: true,
        description: "Zero-spawn per-paper translation status (active job + canonical `trans-cache.<lang>.json` SHA-256 check).",
    },
    KernelRoute {
        command: "native.trans.start",
        tier: "companion",
        requires_vault: true,
        description: "Submit supervised background `translate` job writing compact `trans-cache.<lang>.json` (no duplicate PDF).",
    },
    KernelRoute {
        command: "native.trans.render",
        tier: "companion",
        requires_vault: true,
        description: "Pure in-memory PDF render from `trans-cache.<lang>.json` via `paperforge-trans render --stdout` (zero disk writes).",
    },
    KernelRoute {
        command: "native.fetch.status",
        tier: "companion",
        requires_vault: false,
        description: "Zero-spawn availability & session probe for companion `paperforge-fetch`.",
    },
    KernelRoute {
        command: "native.fetch.run",
        tier: "companion",
        requires_vault: true,
        description: "Fetch paper via `paperforge-fetch` into Zotero with optional auto `sync`.",
    },
    KernelRoute {
        command: "native.fetch.schools",
        tier: "companion",
        requires_vault: false,
        description: "Cached university WebVPN/CARSI/EZproxy preset list from `paperforge-fetch schools --json`.",
    },
    KernelRoute {
        command: "native.fetch.diagnostics",
        tier: "companion",
        requires_vault: false,
        description: "Unified network mode, school, Chrome session, and configured-key diagnostics for `paperforge-fetch`.",
    },
    KernelRoute {
        command: "native.fetch.detect_url",
        tier: "native",
        requires_vault: false,
        description: "Detect institutional proxy/auth mode (WebVPN, EZproxy, CARSI, custom) and match known university presets from a pasted URL.",
    },
    KernelRoute {
        command: "logs.tail",
        tier: "native",
        requires_vault: false,
        description: "Tail the redacted daemon runtime log ring buffer and rotating JSONL file.",
    },
    KernelRoute {
        command: "diagnostics.bundle",
        tier: "native",
        requires_vault: false,
        description: "Build a redacted zero-support diagnostic bundle containing runtime info, recent logs/errors, and safe config summary.",
    },
    KernelRoute {
        command: "native.fetch.configure",
        tier: "companion",
        requires_vault: false,
        description: "Persist institutional & fetch preferences cleanly to `<data_dir>/config.env` without echoing secrets.",
    },
    KernelRoute {
        command: "native.fetch.login",
        tier: "companion",
        requires_vault: false,
        description: "Launch detached interactive Chrome login for university WebVPN or publisher session cookies.",
    },
    KernelRoute {
        command: "native.fetch.search",
        tier: "companion",
        requires_vault: false,
        description: "Federated 6-source paper title/keyword search with availability prediction via `paperforge-fetch search --json`.",
    },
    KernelRoute {
        command: "native.fetch.unlock",
        tier: "companion",
        requires_vault: false,
        description: "Launch detached interactive Chrome publisher unlock via `paperforge-fetch unlock`.",
    },
    KernelRoute {
        command: "native.provider.models",
        tier: "native",
        requires_vault: false,
        description: "Live model discovery via OpenAI-compatible `/models` or Ollama `/api/tags`.",
    },
    KernelRoute {
        command: "native.provider.test",
        tier: "native",
        requires_vault: false,
        description: "Lightweight connectivity & auth check for `trans`, `embed`, `ocr`, or `easyscholar`.",
    },
    KernelRoute {
        command: "native.reconstruct.status",
        tier: "native",
        requires_vault: true,
        description: "Discover XML/HTML/bundle sources and cached reconstruction status for a paper.",
    },
    KernelRoute {
        command: "native.reconstruct.render",
        tier: "native",
        requires_vault: true,
        description: "In-process JATS XML / reflowable bilingual HTML reconstruction via `paperforge-reconstruct`.",
    },
    KernelRoute {
        command: "org.tree",
        tier: "native",
        requires_vault: true,
        description: "Unified SQLite literature organizer tree, memberships, and smart-view counts.",
    },
    KernelRoute {
        command: "org.folder.create",
        tier: "native",
        requires_vault: true,
        description: "Create a literature organizer folder or subfolder in `paperforge.db` (zero vector impact).",
    },
    KernelRoute {
        command: "org.folder.rename",
        tier: "native",
        requires_vault: true,
        description: "Rename/recolor an organizer folder and atomically project `projects:` to affected notes.",
    },
    KernelRoute {
        command: "org.folder.delete",
        tier: "native",
        requires_vault: true,
        description: "Delete an organizer folder (cascades memberships, never deletes papers/notes).",
    },
    KernelRoute {
        command: "org.assign",
        tier: "native",
        requires_vault: true,
        description: "ACID batch add/remove papers in an organizer folder with atomic `projects:` frontmatter projection.",
    },
    KernelRoute {
        command: "skill.sync_hub",
        tier: "native",
        requires_vault: false,
        description: "Sync packaged PaperForge skill files into `~/.paperforge/skills/paperforge` and propagate updates.",
    },
];

/// Declarative metadata for canonical SDK-aligned configuration fields.
const SDK_CONFIG_KEYS: &[&str] = &[
    "ocr_provider",
    "mineru_ocr_mode",
    "trans_default_view",
    "trans_target_lang",
    "trans_provider",
    "trans_base_url",
    "trans_model",
    "trans_font_preset",
    "fetch_default_collection",
    "fetch_unpaywall_email",
];

fn sdk_config_schema_json() -> Value {
    let fields: Vec<Value> = SDK_CONFIG_KEYS
        .iter()
        .filter_map(|key| FIELD_SPECS.iter().find(|s| s.key == *key))
        .map(|s| {
            json!({
                "key": s.key,
                "type": s.value_type,
                "default": if let Some(b) = s.default_bool { json!(b) } else { json!(s.default_str) },
                "environment": s.env_var,
                "choices": s.choices,
                "allow_empty": s.allow_empty,
            })
        })
        .collect();
    Value::Array(fields)
}

/// Returns the declarative capability manifest of all registered kernel routes.
pub fn kernel_capabilities_json() -> Value {
    let routes: Vec<Value> = KERNEL_ROUTES
        .iter()
        .map(|r| {
            json!({
                "command": r.command,
                "tier": r.tier,
                "requires_vault": r.requires_vault,
                "description": r.description,
            })
        })
        .collect();
    let native_count = KERNEL_ROUTES.iter().filter(|r| r.tier == "native").count();
    let companion_count = KERNEL_ROUTES
        .iter()
        .filter(|r| r.tier == "companion")
        .count();
    let fallback_count = KERNEL_ROUTES.iter().filter(|r| r.tier == "fallback").count();

    json!({
        "daemon_version": PF_VERSION,
        "summary": {
            "total": KERNEL_ROUTES.len(),
            "native": native_count,
            "companion": companion_count,
            "fallback": fallback_count,
        },
        "routes": routes,
        "sdk_config_schema": sdk_config_schema_json(),
    })
}

fn build_config_state(vault: Option<&Path>) -> (Value, Option<String>) {
    let Some(vp) = vault else {
        return (
            json!({
                "status": "no_vault",
                "suggested_action": "vault.open",
            }),
            None,
        );
    };

    match load_canonical_config(vp) {
        Ok(loaded) => (
            json!({
                "status": "ok",
                "schema_version": loaded.doc.get("schema_version").cloned().unwrap_or(json!(2)),
                "path": vp.join("paperforge.json").to_string_lossy().into_owned(),
            }),
            loaded
                .doc
                .get("zotero_data_dir")
                .or_else(|| loaded.doc.get("zotero_dir"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned),
        ),
        Err(ConfigIssue::MigrationRequired(keys)) => (
            json!({
                "status": "migration_required",
                "code": "config.migration_required",
                "legacy_keys": keys,
                "suggested_action": "config.migrate",
            }),
            None,
        ),
        Err(ConfigIssue::NotFound(p)) => (
            json!({
                "status": "missing",
                "code": "config.not_found",
                "path": p,
                "suggested_action": "setup.wizard",
            }),
            None,
        ),
        Err(ConfigIssue::Corrupt(p)) => (
            json!({
                "status": "corrupt",
                "code": "config.corrupt",
                "path": p,
                "suggested_action": "config.repair",
            }),
            None,
        ),
        Err(issue) => (
            json!({
                "status": "corrupt",
                "code": issue.code(),
                "message": issue.to_pf_error("kernel.state")["error"]["message"].clone(),
                "suggested_action": "config.repair",
            }),
            None,
        ),
    }
}

fn determine_recommended_action(config_status: &str) -> &'static str {
    match config_status {
        "no_vault" => "vault.open",
        "migration_required" => "config.migrate",
        "missing" => "setup.wizard",
        "corrupt" => "config.repair",
        "ok" => "ready",
        _ => "config.repair",
    }
}

/// Instant, side-effect-free runtime snapshot for a vault (or no-vault session).
pub fn build_vault_runtime_state(daemon: &NativeControlDaemon, vault: Option<&Path>) -> Value {
    let (config_state, configured_zotero_dir) = build_config_state(vault);
    let config_status = config_state["status"].as_str().unwrap_or("corrupt");

    let ocr_rs_bin = resolve_standalone_ocr_rs_bin();
    let embed_status_payload = daemon.embed_bridge().status(None);
    let embed_data = embed_status_payload
        .get("data")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let embed_available = embed_data
        .get("available")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let trans_status_payload = TransBridge::status();
    let trans_data = trans_status_payload
        .get("data")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let fetch_status_payload = FetchBridge::status();
    let fetch_data = fetch_status_payload
        .get("data")
        .cloned()
        .unwrap_or_else(|| json!({}));

    let mut zotero_req = Map::new();
    if let Some(vp) = vault {
        zotero_req.insert("vault".to_string(), json!(vp.to_string_lossy().into_owned()));
    }
    if let Some(zd) = configured_zotero_dir {
        zotero_req.insert("zotero_data_dir".to_string(), json!(zd));
    }
    let zotero_payload = handle_native_zotero_discover(&Value::Object(zotero_req));
    let zotero_data = zotero_payload
        .get("data")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let zotero_available = zotero_data
        .get("found")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let mut credentials = Map::new();
    for kind in VALID_KINDS {
        credentials.insert((*kind).to_string(), credential_status_json(kind, None));
    }

    let jobs_payload = daemon.list_jobs(vault, false);
    let active_jobs = jobs_payload
        .get("active")
        .cloned()
        .or_else(|| jobs_payload.get("jobs").cloned())
        .or_else(|| jobs_payload.get("active_jobs").cloned())
        .unwrap_or_else(|| json!([]));

    let recommended_action = determine_recommended_action(config_status);

    json!({
        "vault": vault.map(|p| p.to_string_lossy().into_owned()),
        "config_state": config_state,
        "engine_capabilities": {
            "daemon": {
                "available": true,
                "version": PF_VERSION,
            },
            "ocr_rs": {
                "available": ocr_rs_bin.is_some(),
                "path": ocr_rs_bin.map(|p| p.to_string_lossy().into_owned()),
            },
            "embed": {
                "available": embed_available,
                "binary_available": embed_data.get("binary_available").and_then(Value::as_bool).unwrap_or(embed_available),
                "model_ready": embed_data.get("model_ready").and_then(Value::as_bool).unwrap_or(embed_available),
                "running": embed_data.get("running").and_then(Value::as_bool).unwrap_or(false),
                "program": embed_data.get("program").cloned().unwrap_or(Value::Null),
                "model_dir": embed_data.get("model_dir").cloned().unwrap_or(Value::Null),
            },
            "trans": {
                "available": trans_data.get("available").and_then(Value::as_bool).unwrap_or(false),
                "program": trans_data.get("program").cloned().unwrap_or(Value::Null),
            },
            "fetch": {
                "available": fetch_data.get("available").and_then(Value::as_bool).unwrap_or(false),
                "program": fetch_data.get("program").cloned().unwrap_or(Value::Null),
                "chrome_session_ready": fetch_data.get("chrome_session_ready").and_then(Value::as_bool).unwrap_or(false),
            },
            "zotero": {
                "available": zotero_available,
                "location_status": zotero_data.get("location_status").cloned().unwrap_or(json!("missing")),
                "zotero_data_dir": zotero_data.get("zotero_data_dir").cloned().unwrap_or(Value::Null),
            },
            "ground": {
                "available": true,
            },
            "reconstruct": {
                "available": true,
            },
            "python_optional": {
                "available": false,
                "required": false,
            },
        },
        "credentials": Value::Object(credentials),
        "sdk_config_schema": sdk_config_schema_json(),
        "active_jobs": active_jobs,
        "recommended_action": recommended_action,
    })
}

/// Compute exit code for `skill-sync-all` / `skill sync-hub` envelopes so errors are never masked as `rc=0`.
pub fn skill_sync_exit_code(out: &Value) -> i32 {
    if out.get("ok").and_then(Value::as_bool) == Some(false) {
        return 1;
    }
    let has_errors = out
        .get("errors")
        .or_else(|| out.get("data").and_then(|d| d.get("errors")))
        .and_then(Value::as_array)
        .is_some_and(|arr| !arr.is_empty());
    if has_errors {
        1
    } else {
        0
    }
}

/// Dispatch native CLI commands that do NOT require a vault (`auth`, `runtime status`, `skill sync-hub`, `skill-sync-all`).
pub fn try_dispatch_no_vault_native_cli(
    argv: &[String],
    stdin_text: Option<&str>,
) -> Option<(i32, String, String)> {
    if let Some(res) = crate::health_ops::try_handle_runtime_status_cli(argv) {
        return Some(res);
    }
    if argv.first().map(|s| s.as_str()) == Some("skill")
        && argv.get(1).map(|s| s.as_str()) == Some("sync-hub")
    {
        let (rc, out) = handle_skill_sync_hub();
        let eff_rc = if rc != 0 { rc } else { skill_sync_exit_code(&out) };
        return Some((eff_rc, format!("{out}\n"), String::new()));
    }
    if argv.first().map(|s| s.as_str()) == Some("skill-sync-all") {
        let out = handle_skill_sync_all();
        let rc = skill_sync_exit_code(&out);
        return Some((rc, format!("{out}\n"), String::new()));
    }
    try_handle_auth_cli(Path::new(""), argv, stdin_text)
}

/// Centralized native CLI dispatcher for vault-scoped requests (100% Zero-Python Rust core).
/// Returns `Some((exit_code, stdout, stderr))` if handled natively, or `None` if unsupported.
pub fn try_dispatch_native_cli(
    daemon: &NativeControlDaemon,
    vault: &Path,
    argv: &[String],
    stdin_text: Option<&str>,
    _python_available: bool,
) -> Option<(i32, String, String)> {
    if let Some(res) = try_handle_auth_cli(vault, argv, stdin_text) {
        return Some(res);
    }

    if let Some((rc, out, err)) = try_handle_config_cli(vault, argv) {
        if rc == 0 && argv.get(1).map(|s| s.as_str()) == Some("set") {
            let positional: Vec<&str> = argv[1..]
                .iter()
                .filter(|a| !a.starts_with('-'))
                .map(|s| s.as_str())
                .collect();
            match positional.get(1).copied() {
                Some("local_embedding_enabled") => {
                    let enabled = matches!(
                        positional
                            .get(2)
                            .map(|s| s.trim().to_ascii_lowercase())
                            .as_deref(),
                        Some("true") | Some("1")
                    );
                    let result = daemon.on_local_embedding_enabled_set(vault, enabled);
                    if result["ok"] != true {
                        let failure = pf_err(
                            "config",
                            "EMBED_PAUSE_STATE_FAILED",
                            "The setting was written, but the local indexing pause state could not be updated.",
                            result,
                            &["Check vault permissions and retry."],
                        );
                        return Some((1, format!("{failure}\n"), String::new()));
                    }
                }
                Some("vector_db_provider_type") => {
                    daemon.reset_auto_embed_circuit(vault);
                    if daemon.local_embedding_target_ready(vault) {
                        daemon.maybe_trigger_auto_embed(vault);
                    }
                }
                _ => {}
            }
        }
        return Some((rc, out, err));
    }

    if let Some(res) = try_handle_ocr_dry_run_cli(vault, argv) {
        return Some(res);
    }

    if let Some(res) = try_handle_probe_cli(vault, argv, false) {
        return Some(res);
    }

    if argv.first().map(|s| s.as_str()) == Some("agent-brief") {
        let mut paper_arg: Option<&str> = None;
        let mut idx = 1;
        while idx < argv.len() {
            if argv[idx] == "--paper" {
                paper_arg = argv.get(idx + 1).map(String::as_str);
                idx += 1;
            } else if let Some(v) = argv[idx].strip_prefix("--paper=") {
                paper_arg = Some(v);
            }
            idx += 1;
        }
        let out = build_agent_brief(vault, paper_arg);
        let rc = if out.get("ok").and_then(|v| v.as_bool()) == Some(true) {
            0
        } else {
            1
        };
        return Some((rc, format!("{out}\n"), String::new()));
    }

    if argv.first().map(|s| s.as_str()) == Some("skill")
        && argv.get(1).map(|s| s.as_str()) == Some("sync-hub")
    {
        let (rc, out) = handle_skill_sync_hub();
        let eff_rc = if rc != 0 { rc } else { skill_sync_exit_code(&out) };
        return Some((eff_rc, format!("{out}\n"), String::new()));
    }

    if argv.first().map(|s| s.as_str()) == Some("skill-sync-all") {
        let out = handle_skill_sync_all();
        let rc = skill_sync_exit_code(&out);
        return Some((rc, format!("{out}\n"), String::new()));
    }

    if let Some(cmd @ ("mcp-config" | "mcp-install" | "mcp-check" | "agent-onboarding")) =
        argv.first().map(|s| s.as_str())
    {
        let mut explicit_platform: Option<&str> = None;
        let mut lang_arg = "zh";
        let mut bin_arg: Option<PathBuf> = None;
        let mut skill_arg: Option<PathBuf> = None;
        let mut cfg_arg: Option<PathBuf> = None;
        let mut probe_mcp = false;
        let mut register = false;
        let mut idx = 1;
        while idx < argv.len() {
            if argv[idx] == "--platform" {
                if let Some(v) = argv.get(idx + 1) {
                    explicit_platform = Some(v.as_str());
                    idx += 1;
                }
            } else if let Some(v) = argv[idx].strip_prefix("--platform=") {
                explicit_platform = Some(v);
            } else if argv[idx] == "--lang" {
                if let Some(v) = argv.get(idx + 1) {
                    lang_arg = v.as_str();
                    idx += 1;
                }
            } else if let Some(v) = argv[idx].strip_prefix("--lang=") {
                lang_arg = v;
            } else if argv[idx] == "--binary" {
                if let Some(v) = argv.get(idx + 1) {
                    bin_arg = Some(PathBuf::from(v));
                    idx += 1;
                }
            } else if let Some(v) = argv[idx].strip_prefix("--binary=") {
                bin_arg = Some(PathBuf::from(v));
            } else if argv[idx] == "--skill-dir" {
                if let Some(v) = argv.get(idx + 1) {
                    skill_arg = Some(PathBuf::from(v));
                    idx += 1;
                }
            } else if let Some(v) = argv[idx].strip_prefix("--skill-dir=") {
                skill_arg = Some(PathBuf::from(v));
            } else if argv[idx] == "--mcp-config" {
                if let Some(v) = argv.get(idx + 1) {
                    cfg_arg = Some(PathBuf::from(v));
                    idx += 1;
                }
            } else if let Some(v) = argv[idx].strip_prefix("--mcp-config=") {
                cfg_arg = Some(PathBuf::from(v));
            } else if argv[idx] == "--probe-mcp" {
                probe_mcp = true;
            } else if argv[idx] == "--register" {
                register = true;
            }
            idx += 1;
        }
        let resolved_plat = explicit_platform
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| crate::mcp::resolve_default_agent_platform(vault));
        let platform_arg = resolved_plat.as_str();
        let (rc, out) = match cmd {
            "mcp-config" => (0, handle_mcp_config(vault, platform_arg, bin_arg.as_deref())),
            "mcp-install" => handle_mcp_install(vault, platform_arg, bin_arg.as_deref()),
            "mcp-check" => (
                0,
                handle_mcp_check_with_options(
                    vault,
                    platform_arg,
                    skill_arg.as_deref(),
                    cfg_arg.as_deref(),
                    probe_mcp,
                    register,
                    None,
                ),
            ),
            "agent-onboarding" => (0, handle_agent_onboarding(vault, lang_arg, bin_arg.as_deref())),
            _ => unreachable!(),
        };
        return Some((rc, format!("{out}\n"), String::new()));
    }

    if argv.first().map(|s| s.as_str()) == Some("memory-card")
        && argv.get(1).map(|s| s.as_str()) == Some("base-snapshot")
        && argv.iter().any(|a| a == "--json")
    {
        return Some(daemon.get_or_build_base_snapshot(vault));
    }

    // Run `reconcile` and `doctor --reconcile` BEFORE `health_ops` so `doctor --reconcile`
    // is handled by `ops_misc` instead of falling through.
    if let Some(res) = try_handle_reconcile_cli(vault, argv) {
        return Some(res);
    }
    if let Some(res) = try_handle_health_cli(daemon, vault, argv, false) {
        return Some(res);
    }
    if let Some(res) = try_handle_memory_cli(vault, argv) {
        return Some(res);
    }
    if let Some(res) = try_handle_sync_cli(vault, argv, false) {
        return Some(res);
    }
    if let Some(res) = try_handle_retrieve_cli(daemon, vault, argv) {
        return Some(res);
    }
    if argv.first().map(String::as_str) == Some("retrieve") {
        let out = pf_err(
            "retrieve",
            "PATH_NOT_FOUND",
            "Retrieval index not initialized yet. Run sync/OCR to populate the local index.",
            serde_json::json!({ "degraded_reason": "index_not_initialized" }),
            &["Run sync or OCR in PaperForge to build the local search index."],
        );
        return Some((1, format!("{out}\n"), String::new()));
    }
    if let Some(res) = try_handle_search_cli(vault, argv, false) {
        return Some(res);
    }
    if let Some(res) = try_handle_annotations_agent_apply_cli(vault, argv, stdin_text) {
        return Some(res);
    }
    if let Some(res) = try_handle_annotations_cli(vault, argv) {
        return Some(res);
    }
    if let Some(res) = try_handle_memory_card_mutation_cli(vault, argv, stdin_text) {
        return Some(res);
    }
    if let Some(res) = try_handle_memory_card_cli(vault, argv) {
        return Some(res);
    }
    if let Some(res) = try_handle_log_cli(vault, argv) {
        return Some(res);
    }
    if let Some(res) = try_handle_related_cli(daemon, vault, argv) {
        return Some(res);
    }
    if let Some(res) = try_handle_lookup_status_cli(vault, argv) {
        return Some(res);
    }
    if let Some(res) = try_handle_view_pdf_cli(vault, argv) {
        return Some(res);
    }
    if let Some(res) = try_handle_deep_finalize_cli(vault, argv) {
        return Some(res);
    }
    if let Some(res) = try_handle_storage_cli(daemon, vault, argv) {
        return Some(res);
    }
    if let Some(res) = try_handle_health_engine_cli(daemon, vault, argv) {
        return Some(res);
    }
    if let Some(res) = try_handle_versions_cli(vault, argv) {
        return Some(res);
    }
    if let Some(res) = try_handle_ocr_conflicts_cli(vault, argv) {
        return Some(res);
    }
    if let Some(res) = try_handle_action_cli(daemon, vault, argv) {
        return Some(res);
    }
    if let Some(res) = try_handle_render_cli(vault, argv) {
        return Some(res);
    }
    if let Some(res) = try_handle_repair_cli(vault, argv) {
        return Some(res);
    }
    if let Some(res) = try_handle_note_cli(vault, argv) {
        return Some(res);
    }
    if let Some(res) = try_handle_read_cli(vault, argv) {
        return Some(res);
    }
    if let Some(res) = try_handle_paper_board_cli(vault, argv) {
        return Some(res);
    }

    if argv.first().map(|s| s.as_str()) == Some("upgrade") {
        let is_apply = argv.iter().any(|a| a == "--apply");
        let is_rollback = argv.iter().any(|a| a == "--rollback");
        let _barrier = if is_apply {
            Some(daemon.acquire_exclusive_barrier_guard(vault, "upgrade_apply"))
        } else if is_rollback {
            Some(daemon.acquire_exclusive_barrier_guard(vault, "upgrade_rollback"))
        } else {
            None
        };
        if let Some(res) = try_handle_upgrade_cli(vault, argv) {
            return Some(res);
        }
    } else if let Some(res) = try_handle_upgrade_cli(vault, argv) {
        return Some(res);
    }

    if argv.first().map(|s| s.as_str()) == Some("engine")
        && argv.get(1).map(|s| s.as_str()) == Some("sync-ocr-plan")
    {
        let plan = crate::ocr_upgrade_eval::handle_ocr_upgrades_native(vault, None);
        let out = pf_ok("engine sync-ocr-plan", plan);
        return Some((0, format!("{out}\n"), String::new()));
    }

    if argv.first().map(|s| s.as_str()) == Some("embed")
        && argv.get(1).map(|s| s.as_str()) == Some("migrate")
    {
        let out = pf_ok(
            "embed migrate",
            json!({
                "migrated": true,
                "backend": "sqlite-vec",
                "message": "Already using native Rust sqlite-vec backend (ChromaDB retired)",
            }),
        );
        return Some((0, format!("{out}\n"), String::new()));
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_vault(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "pf_kernel_router_{tag}_{}_{nanos}",
            std::process::id()
        ));
        let _ = fs::create_dir_all(&dir);
        dir
    }

    #[test]
    fn kernel_state_legacy_1511_vault_recommends_config_migrate() {
        let vault = make_temp_vault("legacy_1511");
        let legacy_cfg = json!({
            "schema_version": 1,
            "obsidian_vault": vault.to_string_lossy(),
            "zotero_dir": vault.join("zotero").to_string_lossy(),
            "ocr_provider": "paddleocr"
        });
        fs::write(
            vault.join("paperforge.json"),
            serde_json::to_string_pretty(&legacy_cfg).unwrap(),
        )
        .unwrap();

        let daemon = NativeControlDaemon::new(None, None);
        let state = build_vault_runtime_state(&daemon, Some(&vault));

        assert_eq!(state["config_state"]["status"], "migration_required");
        assert_eq!(state["config_state"]["suggested_action"], "config.migrate");
        assert_eq!(state["recommended_action"], "config.migrate");
        assert_eq!(state["engine_capabilities"]["daemon"]["available"], true);
        assert_eq!(
            state["engine_capabilities"]["python_optional"]["required"],
            false
        );
        // Credential metadata only — never expose raw secret values.
        for kind in VALID_KINDS {
            let entry = &state["credentials"][*kind];
            assert!(entry.is_object(), "missing credential status for {kind}");
            assert!(entry.get("value").is_none());
            assert!(entry.get("secret").is_none());
        }

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn kernel_state_ready_zero_python_vault_recommends_ready() {
        let vault = make_temp_vault("ready_v2");
        let cfg = json!({
            "schema_version": 2,
            "vault_config": {
                "system_dir": ".paperforge",
                "literature_dir": "Papers",
                "bases_dir": "Bases",
                "control_dir": "Control",
                "skill_dir": ".agents/skills"
            },
            "ocr_provider": "paddleocr",
            "local_embedding_enabled": false
        });
        fs::write(
            vault.join("paperforge.json"),
            serde_json::to_string_pretty(&cfg).unwrap(),
        )
        .unwrap();

        let daemon = NativeControlDaemon::new(None, None);
        let state = build_vault_runtime_state(&daemon, Some(&vault));

        assert_eq!(state["config_state"]["status"], "ok");
        assert_eq!(state["recommended_action"], "ready");
        assert_eq!(state["engine_capabilities"]["daemon"]["available"], true);
        assert_eq!(state["engine_capabilities"]["ground"]["available"], true);
        assert!(state["engine_capabilities"]["trans"]["available"].is_boolean());
        assert!(state["engine_capabilities"]["fetch"]["available"].is_boolean());
        assert!(state["engine_capabilities"]["fetch"]["chrome_session_ready"].is_boolean());
        assert_eq!(state["sdk_config_schema"].as_array().map(|a| a.len()), Some(10));
        assert!(state["active_jobs"].is_array());

        let caps = kernel_capabilities_json();
        assert!(caps["summary"]["native"].as_u64().unwrap_or(0) >= 15);
        assert_eq!(caps["sdk_config_schema"].as_array().map(|a| a.len()), Some(10));
        let routes = caps["routes"].as_array().unwrap();
        assert!(routes.iter().any(|r| r["command"] == "auth"));
        assert!(routes.iter().any(|r| r["command"] == "probe"));
        assert!(routes.iter().any(|r| r["command"] == "native.trans.status"));
        assert!(routes.iter().any(|r| r["command"] == "native.trans.layout"));
        assert!(routes.iter().any(|r| r["command"] == "native.trans.pdf"));
        assert!(routes.iter().any(|r| r["command"] == "native.trans.paper_status"));
        assert!(routes.iter().any(|r| r["command"] == "native.trans.start"));
        assert!(routes.iter().any(|r| r["command"] == "native.trans.render"));
        assert!(routes.iter().any(|r| r["command"] == "native.fetch.status"));
        assert!(routes.iter().any(|r| r["command"] == "native.fetch.run"));
        assert!(routes.iter().any(|r| r["command"] == "native.fetch.schools"));
        assert!(routes.iter().any(|r| r["command"] == "native.fetch.diagnostics"));
        assert!(routes.iter().any(|r| r["command"] == "native.fetch.detect_url"));
        assert!(routes.iter().any(|r| r["command"] == "logs.tail"));
        assert!(routes.iter().any(|r| r["command"] == "diagnostics.bundle"));
        assert!(routes.iter().any(|r| r["command"] == "native.fetch.configure"));
        assert!(routes.iter().any(|r| r["command"] == "native.fetch.login"));
        assert!(routes.iter().any(|r| r["command"] == "native.provider.models"));
        assert!(routes.iter().any(|r| r["command"] == "native.provider.test"));
        assert!(routes.iter().any(|r| r["command"] == "native.reconstruct.status"));
        assert!(routes.iter().any(|r| r["command"] == "native.reconstruct.render"));

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn kernel_state_missing_config_recommends_setup_wizard() {
        let vault = make_temp_vault("missing_cfg");
        let daemon = NativeControlDaemon::new(None, None);
        let state = build_vault_runtime_state(&daemon, Some(&vault));

        assert_eq!(state["config_state"]["status"], "missing");
        assert_eq!(state["recommended_action"], "setup.wizard");

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn mcp_check_reads_default_agent_platform_from_paperforge_json() {
        let vault = make_temp_vault("mcp_check_opencode");
        let cfg = json!({
            "schema_version": 2,
            "vault_config": {
                "system_dir": ".paperforge",
                "resources_dir": "Resources",
                "literature_dir": "Literature"
            },
            "agent_platform": "opencode"
        });
        fs::write(
            vault.join("paperforge.json"),
            serde_json::to_string_pretty(&cfg).unwrap(),
        )
        .unwrap();

        let daemon = NativeControlDaemon::new(None, None);
        let (rc, stdout, _stderr) = try_dispatch_native_cli(
            &daemon,
            &vault,
            &["mcp-check".to_string(), "--json".to_string()],
            None,
            false,
        )
        .expect("mcp-check handled natively");
        assert_eq!(rc, 0);
        let parsed: Value = serde_json::from_str(stdout.trim()).expect("valid json");
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["data"]["platform"], "opencode");

        // Explicit --platform flag still overrides paperforge.json default.
        let (rc2, stdout2, _) = try_dispatch_native_cli(
            &daemon,
            &vault,
            &[
                "mcp-check".to_string(),
                "--platform".to_string(),
                "cursor".to_string(),
                "--json".to_string(),
            ],
            None,
            false,
        )
        .expect("mcp-check with explicit platform");
        assert_eq!(rc2, 0);
        let parsed2: Value = serde_json::from_str(stdout2.trim()).expect("valid json");
        assert_eq!(parsed2["data"]["platform"], "cursor");

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn skill_sync_exit_code_and_route_metadata() {
        let route = KERNEL_ROUTES
            .iter()
            .find(|r| r.command == "skill-sync-all")
            .expect("skill-sync-all route registered");
        assert!(!route.requires_vault);
        assert_eq!(skill_sync_exit_code(&json!({ "ok": true, "errors": [] })), 0);
        assert_eq!(
            skill_sync_exit_code(&json!({ "ok": true, "errors": ["perm denied"] })),
            1
        );
        assert_eq!(
            skill_sync_exit_code(&json!({ "ok": true, "data": { "errors": ["boom"] } })),
            1
        );
        assert_eq!(skill_sync_exit_code(&json!({ "ok": false })), 1);
    }
}
