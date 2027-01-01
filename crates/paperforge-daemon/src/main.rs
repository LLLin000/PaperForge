//! `paperforge-daemon` — Cross-platform Zero-Python native Rust control, MCP & query sidecar.
//!
//! Speaks the `paperforge daemon --stdio` JSON-RPC + duplex NDJSON push wire
//! protocol so Obsidian connects in `< 5ms` at `~4-6 MB` RSS with ZERO Python
//! runtime prerequisite: browsing, Base tables, FTS5 search, config management,
//! sync, journal metrics, MCP tools, and companion Rust binaries (`paperforge-ocr-rs`,
//! `paperforge-embed`, `paperforge-trans`, `paperforge-fetch`) are all orchestrated
//! natively from Rust.

mod activity_runtime;
mod annotations_batch_ops;
mod annotations_ops;
mod auth_ops;
mod board_ops;
mod brief;
mod config_ops;
mod db_pool;
mod deep_read_ops;
mod embed_bridge;
mod fs_arena;
mod health_ops;
mod index_ops;
mod journal_metrics;
mod kernel_router;
mod lookup_status_ops;
mod mcp;
mod memory_log_ops;
mod native_engines;
mod ocr_artifact;
mod ocr_conflicts_ops;
mod ocr_upgrade_eval;
mod ops_misc;
mod org_ops;
mod pdf_render_ops;
mod pdf_role_model;
mod platform;
mod probe_ops;
mod query_ops;
mod reconstruct_ops;
mod related_ops;
mod runtime_log;
mod sdk_bridge;
mod storage_ops;
mod supervisor;
mod sync_ops;
mod tool_bridges;
mod trash_engine;
mod vault_health;
mod vault_world;
mod versions_ops;

use board_ops::{build_paper_board_native, pull_paper_artifacts_native};

use brief::{build_agent_brief, discover_vault_from_cwd};
use config_ops::{pf_err, pf_ok, PF_VERSION};
use mcp::{
    handle_agent_onboarding, handle_agent_sessions, handle_mcp_check_with_options,
    handle_mcp_config, handle_mcp_install, handle_skill_sync_all, maybe_reexec_latest_binary,
    serve_mcp,
};
use platform::{lock_or_recover, panic_payload_message};
use query_ops::finalize_heavy_cutover_native;
use serde_json::{json, Value};
use std::env;
use std::io::{self, BufRead, Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};
use supervisor::{NativeControlDaemon, PushSink};

/// Hard maximum size for a single `--stdio` NDJSON request frame (64 MiB).
const MAX_STDIO_LINE_BYTES: usize = 64 * 1024 * 1024;
const DEFERRED_POOL_WORKERS: usize = 6;

static IN_FLIGHT_REQUESTS: AtomicUsize = AtomicUsize::new(0);

struct InFlightGuard;

impl InFlightGuard {
    fn acquire() -> Self {
        IN_FLIGHT_REQUESTS.fetch_add(1, Ordering::AcqRel);
        Self
    }
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        IN_FLIGHT_REQUESTS.fetch_sub(1, Ordering::AcqRel);
    }
}

type DeferredTask = Box<dyn FnOnce() + Send + 'static>;

fn deferred_pool_sender() -> &'static mpsc::Sender<DeferredTask> {
    static POOL: OnceLock<mpsc::Sender<DeferredTask>> = OnceLock::new();
    POOL.get_or_init(|| {
        let (tx, rx) = mpsc::channel::<DeferredTask>();
        let rx_shared = Arc::new(Mutex::new(rx));
        for idx in 0..DEFERRED_POOL_WORKERS {
            let rx_clone = Arc::clone(&rx_shared);
            let _ = thread::Builder::new()
                .name(format!("pf-deferred-{idx}"))
                .spawn(move || loop {
                    let task = {
                        let guard = lock_or_recover(&rx_clone);
                        guard.recv()
                    };
                    match task {
                        Ok(job) => {
                            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(job));
                        }
                        Err(_) => break,
                    }
                });
        }
        tx
    })
}

fn spawn_deferred_guarded<F>(sink: PushSink, id: Value, work: F) -> DispatchOutcome
where
    F: FnOnce() -> Value + Send + 'static,
{
    let guard = InFlightGuard::acquire();
    let task: DeferredTask = Box::new(move || {
        let _in_flight = guard;
        let resp = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(work)) {
            Ok(val) => val,
            Err(payload) => json_err_resp(
                id,
                &format!("Internal daemon panic: {}", panic_payload_message(payload)),
                1,
            ),
        };
        sink(resp);
    });
    if let Err(err) = deferred_pool_sender().send(task) {
        drop(err);
    }
    DispatchOutcome::Deferred
}

fn execute_native_embed_search(
    daemon: &NativeControlDaemon,
    req: &Value,
    vault_path: Option<&std::path::Path>,
) -> Value {
    let started = std::time::Instant::now();
    let retrieve_slot = vault_path.map(|vp| (vp.to_path_buf(), daemon.begin_retrieve_slot(vp)));
    let is_cancelled = || -> bool {
        retrieve_slot
            .as_ref()
            .map(|(vp, seq)| !daemon.is_retrieve_current(vp, *seq))
            .unwrap_or(false)
    };
    let mut payload = daemon
        .embed_bridge()
        .handle_search_cancellable(req, Some(&is_cancelled));
    if payload["ok"].as_bool() != Some(true) {
        let err_code = payload
            .get("error")
            .and_then(|e| e.get("code"))
            .and_then(Value::as_str)
            .unwrap_or("");
        if err_code == "RETRIEVE_CANCELLED" || is_cancelled() {
            return payload;
        }
        if let Some(vault) = vault_path {
            let query = req
                .get("query")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if !query.is_empty() {
                let limit = req
                    .get("limit")
                    .or_else(|| req.get("top_k"))
                    .and_then(Value::as_u64)
                    .unwrap_or(10)
                    .clamp(1, 500) as usize;
                let offset = req
                    .get("offset")
                    .and_then(Value::as_u64)
                    .unwrap_or(0)
                    .min(500) as usize;
                let doc_id = req
                    .get("doc_id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let kind_filter = req
                    .get("kind")
                    .or_else(|| req.get("evidence_type"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let fetch_limit = limit.saturating_add(offset).clamp(1, 500);
                if let Some(Ok(bm25)) = crate::board_ops::try_retrieve_bm25_native_with_filter(
                    vault,
                    query,
                    fetch_limit,
                    doc_id,
                    None,
                    None,
                    true,
                    kind_filter,
                    Some("embed_search_failed"),
                ) {
                    let default_kind = kind_filter.unwrap_or("body");
                    let hits: Vec<Value> = bm25
                        .get("matches")
                        .and_then(Value::as_array)
                        .map(|arr| {
                            arr.iter()
                                .skip(offset)
                                .take(limit)
                                .map(|m| {
                                    let page = m
                                        .get("page_span")
                                        .and_then(Value::as_array)
                                        .and_then(|ps| ps.first())
                                        .and_then(Value::as_i64)
                                        .or_else(|| {
                                            m.get("pdf_anchor")
                                                .and_then(|a| a.get("page"))
                                                .and_then(Value::as_i64)
                                        });
                                    let block_id = m
                                        .get("pdf_anchor")
                                        .and_then(|a| a.get("anchor_id"))
                                        .and_then(Value::as_str)
                                        .unwrap_or("");
                                    let hit_kind = m
                                        .get("kind")
                                        .or_else(|| m.get("evidence_type"))
                                        .and_then(Value::as_str)
                                        .filter(|s| !s.is_empty())
                                        .unwrap_or(default_kind);
                                    json!({
                                        "unit_id": m.get("unit_id").cloned().unwrap_or_else(|| json!("")),
                                        "doc_id": m.get("paper_id").or_else(|| m.get("zotero_key")).cloned().unwrap_or_else(|| json!("")),
                                        "kind": hit_kind,
                                        "text": m.get("text").cloned().unwrap_or_else(|| json!("")),
                                        "score": m.get("score").cloned().unwrap_or_else(|| json!(0.0)),
                                        "page": page,
                                        "section_path": m.get("section_path").cloned().unwrap_or_else(|| json!("")),
                                        "block_id": block_id,
                                        "metadata": {
                                            "title": m.get("title").cloned().unwrap_or_else(|| json!("")),
                                            "citation_key": m.get("citation_key").cloned().unwrap_or_else(|| json!("")),
                                            "domain": m.get("domain").cloned().unwrap_or_else(|| json!("")),
                                            "section_path": m.get("section_path").cloned().unwrap_or_else(|| json!("")),
                                            "source": "rust_bm25_fts",
                                        },
                                    })
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
                    payload = json!({
                        "ok": true,
                        "command": "native.embed.search",
                        "data": {
                            "hits": hits,
                            "mode": "fts_fallback",
                            "fallback": true,
                            "degraded_reason": "embed_search_failed",
                            "duration_ms": (elapsed_ms * 10.0).round() / 10.0,
                        }
                    });
                }
            }
        }
    }
    payload
}

/// Process-lifetime dedicated warmup thread so `paperforge-embed` spawned under
/// Linux never dies when a short-lived `embed.warmup` RPC thread exits (`GAP-PROTO-03`).
fn enqueue_embed_warmup(daemon: NativeControlDaemon, vault: Option<PathBuf>) {
    static WARMUP_TX: OnceLock<mpsc::Sender<(NativeControlDaemon, Option<PathBuf>)>> =
        OnceLock::new();
    let tx = WARMUP_TX.get_or_init(|| {
        let (sender, receiver) = mpsc::channel::<(NativeControlDaemon, Option<PathBuf>)>();
        let _ = thread::Builder::new()
            .name("pf-embed-warmup".to_string())
            .spawn(move || {
                while let Ok((d, vp)) = receiver.recv() {
                    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        let _ = d.warmup_local_worker(vp.as_deref());
                    }));
                }
            });
        sender
    });
    let _ = tx.send((daemon, vault));
}

/// Read a single UTF-8 line from `reader` enforcing a hard byte cap (`max_bytes`).
/// Returns `Ok(Some(line))` on normal line, `Ok(None)` on EOF, or `Err(InvalidData)`
/// if the line exceeds `max_bytes` (draining through the next `\n` so the stream resyncs).
fn read_bounded_line<R: BufRead>(reader: &mut R, max_bytes: usize) -> io::Result<Option<String>> {
    let mut buf = Vec::new();
    let limit = (max_bytes as u64).saturating_add(1);
    let n = reader.by_ref().take(limit).read_until(b'\n', &mut buf)?;
    if n == 0 {
        return Ok(None);
    }
    if buf.len() > max_bytes && !buf.ends_with(b"\n") {
        // Drain remainder of the oversized line so subsequent requests stay aligned.
        let mut sink_buf = Vec::new();
        loop {
            sink_buf.clear();
            let got = reader.by_ref().take(64 * 1024).read_until(b'\n', &mut sink_buf)?;
            if got == 0 || sink_buf.ends_with(b"\n") {
                break;
            }
        }
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("Request frame exceeds maximum allowed size ({max_bytes} bytes)"),
        ));
    }
    if buf.len() > max_bytes {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("Request frame exceeds maximum allowed size ({max_bytes} bytes)"),
        ));
    }
    let line = String::from_utf8(buf)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, format!("Invalid UTF-8 frame: {e}")))?;
    Ok(Some(line))
}

enum DispatchOutcome {
    Immediate(Value, bool),
    Deferred,
}

fn req_id_string(id: &Value) -> Option<String> {
    match id {
        Value::Null => None,
        Value::String(s) => {
            let t = s.trim();
            (!t.is_empty()).then(|| t.to_string())
        }
        other => Some(other.to_string()),
    }
}

fn req_label(req: &Value) -> (String, bool) {
    if let Some(op) = req
        .get("op")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let lc = op.to_ascii_lowercase();
        let noisy = matches!(lc.as_str(), "ping" | "logs.tail");
        return (lc, noisy);
    }
    if let Some(arr) = req.get("argv").and_then(Value::as_array) {
        let head: Vec<&str> = arr
            .iter()
            .take(2)
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.starts_with('-'))
            .collect();
        if !head.is_empty() {
            return (format!("argv:{}", head.join(" ")), false);
        }
    }
    ("unknown".to_string(), false)
}

fn extract_resp_error_code(resp: &Value) -> Option<String> {
    if resp.get("ok").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    if let Some(stdout) = resp.get("stdout").and_then(Value::as_str) {
        if let Ok(parsed) = serde_json::from_str::<Value>(stdout.trim()) {
            if let Some(code) = parsed
                .get("error")
                .and_then(|e| e.get("code"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                return Some(code.to_string());
            }
        }
    }
    if let Some(ec) = resp.get("exit_code").and_then(Value::as_i64) {
        if ec != 0 {
            return Some(format!("EXIT_{ec}"));
        }
    }
    Some("RPC_ERROR".to_string())
}

fn log_rpc_completion(
    label: &str,
    noisy: bool,
    req_id_opt: Option<&str>,
    started: Instant,
    resp: &Value,
    deferred: bool,
) {
    let ok = resp.get("ok").and_then(Value::as_bool) == Some(true);
    let level = if !ok {
        "warn"
    } else if noisy {
        "debug"
    } else {
        "info"
    };
    let code = extract_resp_error_code(resp);
    let duration_ms = started.elapsed().as_millis() as u64;
    let event = if ok { "request" } else { "request_failed" };
    let message = if ok {
        format!("rpc {label} ok")
    } else {
        format!(
            "rpc {label} failed ({})",
            code.as_deref().unwrap_or("RPC_ERROR")
        )
    };
    runtime_log::log_entry(
        level,
        "rpc",
        event,
        req_id_opt,
        Some(duration_ms),
        code.as_deref(),
        &message,
        Some(json!({
            "op": label,
            "ok": ok,
            "exit_code": resp.get("exit_code").cloned().unwrap_or(Value::Null),
            "deferred": deferred,
        })),
    );
}

/// Guard `dispatch_request` with `catch_unwind` so a panic in any native RPC
/// handler returns a structured error response instead of crashing the daemon.
fn dispatch_request_guarded(
    daemon: &NativeControlDaemon,
    req: &Value,
    push_sink: Option<PushSink>,
) -> DispatchOutcome {
    let req_id = req.get("id").cloned().unwrap_or(Value::Null);
    let req_id_str = req_id_string(&req_id);
    let (label, noisy) = req_label(req);
    let started = Instant::now();
    let logged = Arc::new(AtomicBool::new(false));

    let wrapped_sink: Option<PushSink> = push_sink.map(|inner| {
        let req_id_match = req_id.clone();
        let req_id_s = req_id_str.clone();
        let label_c = label.clone();
        let logged_c = Arc::clone(&logged);
        Arc::new(move |frame: Value| {
            if frame.get("id") == Some(&req_id_match)
                && frame.get("ok").is_some()
                && !logged_c.swap(true, Ordering::AcqRel)
            {
                log_rpc_completion(&label_c, noisy, req_id_s.as_deref(), started, &frame, true);
            }
            inner(frame);
        }) as PushSink
    });

    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        dispatch_request(daemon, req, wrapped_sink)
    })) {
        Ok(DispatchOutcome::Immediate(resp, should_shutdown)) => {
            if !logged.swap(true, Ordering::AcqRel) {
                log_rpc_completion(&label, noisy, req_id_str.as_deref(), started, &resp, false);
            }
            DispatchOutcome::Immediate(resp, should_shutdown)
        }
        Ok(DispatchOutcome::Deferred) => DispatchOutcome::Deferred,
        Err(payload) => {
            let msg = format!("Internal daemon panic: {}", panic_payload_message(payload));
            let duration_ms = started.elapsed().as_millis() as u64;
            runtime_log::log_entry(
                "error",
                "rpc",
                "request_panic",
                req_id_str.as_deref(),
                Some(duration_ms),
                Some("PANIC"),
                &format!("rpc {label} panicked"),
                Some(json!({ "op": label })),
            );
            DispatchOutcome::Immediate(json_err_resp(req_id, &msg, 1), false)
        }
    }
}

fn json_ok_resp(id: Value, payload: Value) -> Value {
    json!({
        "id": id,
        "ok": true,
        "exit_code": 0,
        "stdout": payload.to_string(),
        "stderr": "",
    })
}

fn json_err_resp(id: Value, message: &str, code: i32) -> Value {
    json!({
        "id": id,
        "ok": false,
        "exit_code": code,
        "stdout": "",
        "stderr": message,
    })
}

fn native_rpc_resp(id: Value, payload: Value) -> Value {
    if payload.get("ok").and_then(Value::as_bool) == Some(true) {
        json_ok_resp(id, payload)
    } else {
        let stderr = payload
            .get("error")
            .and_then(|e| e.get("message"))
            .and_then(Value::as_str)
            .unwrap_or("native engine request failed")
            .to_string();
        json!({
            "id": id,
            "ok": false,
            "exit_code": 1,
            "stdout": payload.to_string(),
            "stderr": stderr,
        })
    }
}

fn dispatch_request(
    daemon: &NativeControlDaemon,
    req: &Value,
    frame_sink: Option<PushSink>,
) -> DispatchOutcome {
    brief::with_live_daemon_rpc(|| dispatch_request_inner(daemon, req, frame_sink))
}

fn dispatch_request_inner(
    daemon: &NativeControlDaemon,
    req: &Value,
    frame_sink: Option<PushSink>,
) -> DispatchOutcome {
    let id = req.get("id").cloned().unwrap_or(Value::Null);
    let op = req
        .get("op")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let vault_path = req
        .get("vault")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    let caller_trace = req.get("trace_id").and_then(|v| v.as_str());

    match op.as_str() {
        "ping" => {
            return DispatchOutcome::Immediate(
                json!({ "id": id, "ok": true, "exit_code": 0, "stdout": "pong", "stderr": "" }),
                false,
            );
        }
        "shutdown" => {
            daemon.cancel_all_jobs(1000);
            return DispatchOutcome::Immediate(
                json!({ "id": id, "ok": true, "exit_code": 0, "stdout": "", "stderr": "" }),
                true,
            );
        }
        "daemon.health" => {
            return DispatchOutcome::Immediate(
                json_ok_resp(id, daemon.health(vault_path.as_deref())),
                false,
            );
        }
        "agent.sessions" => {
            return DispatchOutcome::Immediate(
                json_ok_resp(id, handle_agent_sessions(vault_path.as_deref())),
                false,
            );
        }
        "daemon.trim" => {
            let idle = req
                .get("idle_seconds")
                .and_then(|v| v.as_f64())
                .unwrap_or(120.0);
            return DispatchOutcome::Immediate(
                json_ok_resp(id, daemon.trim_idle_memory(idle)),
                false,
            );
        }
        "engine.status" => {
            let payload = if let Some(ref vp) = vault_path {
                let c = daemon.get_or_refresh_vault(vp);
                json!({
                    "vault": c.vault_key,
                    "seq": c.last_seq,
                    "workspace_count": c.workspace_map.len(),
                    "ocr_salvage_counts": c.ocr_salvage_counts,
                    "cache_hits": c.hits,
                    "cache_misses": c.misses,
                })
            } else {
                let h = daemon.health(None);
                json!({ "cached_vaults": h["cached_vaults"] })
            };
            return DispatchOutcome::Immediate(json_ok_resp(id, payload), false);
        }
        "engine.resolve_key" => {
            let key = req
                .get("key")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let Some(ref vp) = vault_path else {
                return DispatchOutcome::Immediate(
                    json_err_resp(id, "vault and key required", 2),
                    false,
                );
            };
            if key.is_empty() {
                return DispatchOutcome::Immediate(
                    json_err_resp(id, "vault and key required", 2),
                    false,
                );
            }
            let (rel, seq) = daemon.resolve_workspace_key(vp, key);
            return DispatchOutcome::Immediate(
                json_ok_resp(
                    id,
                    json!({ "key": key, "workspace_relpath": rel, "seq": seq }),
                ),
                false,
            );
        }
        "engine.invalidate" => {
            let cleared = daemon.invalidate_vault(vault_path.as_deref());
            return DispatchOutcome::Immediate(
                json_ok_resp(id, json!({ "cleared": cleared })),
                false,
            );
        }
        "embed.warmup" => {
            enqueue_embed_warmup(daemon.clone(), vault_path.clone());
            return DispatchOutcome::Immediate(
                json_ok_resp(id, json!({ "warming": true })),
                false,
            );
        }
        "retrieve.cancel" => {
            let cancelled = daemon.cancel_retrieve(vault_path.as_deref());
            return DispatchOutcome::Immediate(
                json_ok_resp(id, json!({ "cancelled": cancelled })),
                false,
            );
        }
        "embed.model_status" => {
            let payload = daemon.read_local_embed_status(vault_path.as_deref());
            return DispatchOutcome::Immediate(json_ok_resp(id, payload), false);
        }
        "embed.retry_auto" => {
            let payload = if let Some(ref vp) = vault_path {
                daemon.retry_auto_embed(vp)
            } else {
                json!({ "ok": false, "retried": false, "started": false, "paused": false, "reason": "vault_required" })
            };
            return DispatchOutcome::Immediate(json_ok_resp(id, payload), false);
        }
        "embed.pause_auto" => {
            let payload = if let Some(ref vp) = vault_path {
                daemon.pause_auto_embed(vp)
            } else {
                json!({ "paused": false, "cancelled": 0, "reason": "vault_required" })
            };
            return DispatchOutcome::Immediate(json_ok_resp(id, payload), false);
        }
        "embed.resume_auto" => {
            let payload = if let Some(ref vp) = vault_path {
                daemon.resume_auto_embed(vp)
            } else {
                json!({ "ok": false, "started": false, "paused": false, "reason": "vault_required" })
            };
            return DispatchOutcome::Immediate(json_ok_resp(id, payload), false);
        }
        "job.submit" => {
            let kind = req
                .get("kind")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let Some(ref vp) = vault_path else {
                return DispatchOutcome::Immediate(
                    json_err_resp(id, "vault and kind required", 2),
                    false,
                );
            };
            if kind.is_empty() {
                return DispatchOutcome::Immediate(
                    json_err_resp(id, "vault and kind required", 2),
                    false,
                );
            }
            let custom_argv = req.get("argv").and_then(|v| v.as_array()).map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(String::from))
                    .collect::<Vec<_>>()
            });
            let prio = req
                .get("priority_key")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from);
            let backfill = req
                .get("backfill_ocr")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            return DispatchOutcome::Immediate(
                json_ok_resp(
                    id,
                    daemon.submit_job(vp, kind, custom_argv, prio, backfill),
                ),
                false,
            );
        }
        "job.stream" => {
            let Some(ref vp) = vault_path else {
                return DispatchOutcome::Immediate(
                    json_err_resp(id, "job.stream requires vault", 2),
                    false,
                );
            };
            let stream_id = req
                .get("stream_id")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .unwrap_or_else(|| format!("st_{}", id));
            let Some(arr) = req.get("argv").and_then(|v| v.as_array()) else {
                return DispatchOutcome::Immediate(
                    json_err_resp(id, "job.stream requires string list 'argv'", 2),
                    false,
                );
            };
            let mut argv = Vec::with_capacity(arr.len());
            for item in arr {
                let Some(s) = item.as_str() else {
                    return DispatchOutcome::Immediate(
                        json_err_resp(id, "job.stream requires string list 'argv'", 2),
                        false,
                    );
                };
                argv.push(s.to_string());
            }
            let close_stdin = req
                .get("close_stdin")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let sink = frame_sink.unwrap_or_else(|| Arc::new(|_| {}));
            return DispatchOutcome::Immediate(
                json_ok_resp(
                    id,
                    daemon.submit_stream_job(vp, argv, stream_id, caller_trace, close_stdin, sink),
                ),
                false,
            );
        }
        "job.list" => {
            let inc_recent = req
                .get("include_recent")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            return DispatchOutcome::Immediate(
                json_ok_resp(id, daemon.list_jobs(vault_path.as_deref(), inc_recent)),
                false,
            );
        }
        "job.cancel" => {
            let jid = req
                .get("job_id")
                .or_else(|| req.get("stream_id"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if jid.is_empty() {
                return DispatchOutcome::Immediate(
                    json_err_resp(id, "job_id or stream_id required", 2),
                    false,
                );
            }
            let grace_ms = req
                .get("grace_ms")
                .and_then(|v| v.as_u64())
                .unwrap_or(3000);
            let wait = req.get("wait").and_then(|v| v.as_bool()).unwrap_or(false);
            return DispatchOutcome::Immediate(
                json_ok_resp(id, daemon.cancel_job(jid, grace_ms, wait)),
                false,
            );
        }
        "notice.list" => {
            let inc = req
                .get("include_acked")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            return DispatchOutcome::Immediate(
                json_ok_resp(
                    id,
                    json!({ "notices": daemon.list_notices(vault_path.as_deref(), inc) }),
                ),
                false,
            );
        }
        "notice.ack" => {
            let nid = req
                .get("notice_id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            return DispatchOutcome::Immediate(
                json_ok_resp(id, json!({ "acked": daemon.ack_notice(nid) })),
                false,
            );
        }
        "notice.push" => {
            let ntc = daemon.push_notice_traced(
                req.get("level").and_then(|v| v.as_str()).unwrap_or("info"),
                req.get("code").and_then(|v| v.as_str()).unwrap_or("custom"),
                req.get("title").and_then(|v| v.as_str()).unwrap_or(""),
                req.get("detail").and_then(|v| v.as_str()).unwrap_or(""),
                vault_path.as_deref(),
                caller_trace,
            );
            return DispatchOutcome::Immediate(json_ok_resp(id, ntc), false);
        }
        "vault.snapshot" | "storage.snapshot" => {
            let Some(ref vp) = vault_path else {
                return DispatchOutcome::Immediate(
                    json_err_resp(id, "vault required", 2),
                    false,
                );
            };
            let refresh = req.get("refresh").and_then(|v| v.as_bool()).unwrap_or(false);
            let snap = daemon.vault_world().snapshot(vp, refresh, daemon);
            return DispatchOutcome::Immediate(json_ok_resp(id, snap), false);
        }
        "vault.papers" => {
            let Some(ref vp) = vault_path else {
                return DispatchOutcome::Immediate(
                    json_err_resp(id, "vault required", 2),
                    false,
                );
            };
            let out = daemon.vault_world().papers_window(vp, req, daemon);
            return DispatchOutcome::Immediate(json_ok_resp(id, out), false);
        }
        "storage.browse" => {
            let Some(ref vp) = vault_path else {
                return DispatchOutcome::Immediate(
                    json_err_resp(id, "vault required", 2),
                    false,
                );
            };
            let out = daemon.vault_world().browse(vp, req, daemon);
            return DispatchOutcome::Immediate(json_ok_resp(id, out), false);
        }
        "storage.trash.items" => {
            let Some(ref vp) = vault_path else {
                return DispatchOutcome::Immediate(
                    json_err_resp(id, "vault required", 2),
                    false,
                );
            };
            let out = daemon.vault_world().trash_items(vp, req, daemon);
            return DispatchOutcome::Immediate(json_ok_resp(id, out), false);
        }
        "storage.op.status" => {
            let Some(ref vp) = vault_path else {
                return DispatchOutcome::Immediate(
                    json_err_resp(id, "vault required", 2),
                    false,
                );
            };
            let out = daemon.vault_world().op_status(vp);
            return DispatchOutcome::Immediate(json_ok_resp(id, out), false);
        }
        "storage.op.cancel" => {
            let Some(ref vp) = vault_path else {
                return DispatchOutcome::Immediate(
                    json_err_resp(id, "vault required", 2),
                    false,
                );
            };
            let jid = req
                .get("op_id")
                .or_else(|| req.get("job_id"))
                .or_else(|| req.get("activity_id"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let out = daemon.vault_world().op_cancel(vp, jid);
            return DispatchOutcome::Immediate(json_ok_resp(id, out), false);
        }
        "activity.list" => {
            let vk = vault_path.as_ref().map(|p| p.to_string_lossy().into_owned());
            let out = daemon.activity_runtime().list_json(vk.as_deref());
            return DispatchOutcome::Immediate(json_ok_resp(id, out), false);
        }
        "activity.cancel" => {
            let jid = req
                .get("activity_id")
                .or_else(|| req.get("job_id"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let vk = vault_path.as_ref().map(|p| p.to_string_lossy().into_owned());
            let cancelled = daemon.activity_runtime().cancel(jid, vk.as_deref());
            return DispatchOutcome::Immediate(
                json_ok_resp(id, json!({ "ok": true, "cancelled": cancelled })),
                false,
            );
        }
        "storage.op.start" => {
            let Some(ref vp) = vault_path else {
                return DispatchOutcome::Immediate(
                    json_err_resp(id, "vault required", 2),
                    false,
                );
            };
            if let Some(barrier) = daemon.has_exclusive_barrier(vp) {
                let err = pf_err(
                    "storage.op.start",
                    "VAULT_UPGRADE_BARRIER_ACTIVE",
                    &format!("Vault exclusive upgrade barrier is active ({barrier}); try again after upgrade completes."),
                    json!({ "barrier": barrier }),
                    &["Wait for the active vault upgrade/rollback operation to finish."],
                );
                return DispatchOutcome::Immediate(
                    json!({
                        "id": id,
                        "ok": false,
                        "exit_code": 1,
                        "stdout": format!("{err}\n"),
                        "stderr": format!("vault_upgrade_barrier_active: {barrier}"),
                    }),
                    false,
                );
            }
            let out = daemon.vault_world().op_start(vp, req, daemon);
            if out.get("ok").and_then(|v| v.as_bool()) == Some(false) {
                let msg = out
                    .get("error")
                    .and_then(|v| v.as_str())
                    .unwrap_or("storage operation rejected");
                let code = if out.get("busy").and_then(|v| v.as_bool()) == Some(true) {
                    "STORAGE_OP_BUSY"
                } else {
                    "STORAGE_OP_ERROR"
                };
                let err = pf_err("storage.op.start", code, msg, json!({}), &[]);
                return DispatchOutcome::Immediate(
                    json!({
                        "id": id,
                        "ok": false,
                        "exit_code": 1,
                        "stdout": format!("{err}\n"),
                        "stderr": msg,
                    }),
                    false,
                );
            }
            return DispatchOutcome::Immediate(json_ok_resp(id, out), false);
        }
        "vault.reconcile" => {
            let Some(ref vp) = vault_path else {
                return DispatchOutcome::Immediate(
                    json_err_resp(id, "vault required", 2),
                    false,
                );
            };
            if let Some(barrier) = daemon.has_exclusive_barrier(vp) {
                let err = pf_err(
                    "vault.reconcile",
                    "VAULT_UPGRADE_BARRIER_ACTIVE",
                    &format!("Vault exclusive upgrade barrier is active ({barrier}); try again after upgrade completes."),
                    json!({ "barrier": barrier }),
                    &["Wait for the active vault upgrade/rollback operation to finish."],
                );
                return DispatchOutcome::Immediate(
                    json!({
                        "id": id,
                        "ok": false,
                        "exit_code": 1,
                        "stdout": format!("{err}\n"),
                        "stderr": format!("vault_upgrade_barrier_active: {barrier}"),
                    }),
                    false,
                );
            }
            let scope = req.get("scope").and_then(|v| v.as_str()).map(String::from);
            let apply = req.get("apply").and_then(|v| v.as_bool()).unwrap_or(true);
            let _force = req.get("force").and_then(|v| v.as_bool()).unwrap_or(false);
            if let Some(sink) = frame_sink {
                let d_owned = daemon.clone();
                let vp_owned = vp.clone();
                let id_clone = id.clone();
                return spawn_deferred_guarded(sink, id_clone, move || {
                    let out = ops_misc::handle_reconcile_native(&vp_owned, scope.as_deref(), apply);
                    d_owned.invalidate_vault(Some(&vp_owned));
                    json_ok_resp(id, out)
                });
            }
            let out = ops_misc::handle_reconcile_native(vp, scope.as_deref(), apply);
            daemon.invalidate_vault(Some(vp));
            return DispatchOutcome::Immediate(json_ok_resp(id, out), false);
        }
        "upgrade.finalize_heavy_cutover" => {
            let Some(ref vp) = vault_path else {
                return DispatchOutcome::Immediate(
                    json_err_resp(id, "vault required", 2),
                    false,
                );
            };
            let legacy_arg = req
                .get("legacy_dir")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from);
            if let Some(sink) = frame_sink {
                let d_owned = daemon.clone();
                let vp_owned = vp.clone();
                let id_clone = id.clone();
                return spawn_deferred_guarded(sink, id_clone, move || {
                    d_owned.invalidate_vault(Some(&vp_owned));
                    let _barrier = d_owned.acquire_exclusive_barrier_guard(&vp_owned, "heavy_cutover_finalize");
                    match finalize_heavy_cutover_native(&vp_owned, legacy_arg.as_deref()) {
                        Ok(val) => json_ok_resp(id, val),
                        Err(e) => json_err_resp(id, &e, 1),
                    }
                });
            }
            daemon.invalidate_vault(Some(vp));
            let _barrier = daemon.acquire_exclusive_barrier_guard(vp, "heavy_cutover_finalize");
            let native_res = finalize_heavy_cutover_native(vp, legacy_arg.as_deref());
            match native_res {
                Ok(val) => {
                    return DispatchOutcome::Immediate(json_ok_resp(id, val), false);
                }
                Err(e) => {
                    return DispatchOutcome::Immediate(json_err_resp(id, &e, 1), false);
                }
            }
        }
        "upgrade.finalize_on_parent_exit" => {
            let Some(ref vp) = vault_path else {
                return DispatchOutcome::Immediate(
                    json_err_resp(id, "vault required", 2),
                    false,
                );
            };
            let req_pid = req
                .get("parent_pid")
                .and_then(|v| v.as_u64())
                .and_then(|n| u32::try_from(n).ok())
                .filter(|&p| p > 0)
                .or_else(|| daemon.parent_pid().filter(|&p| p > 0));
            let Some(target_pid) = req_pid else {
                return DispatchOutcome::Immediate(
                    json_err_resp(id, "valid parent_pid required", 2),
                    false,
                );
            };
            let legacy_arg = req
                .get("legacy_dir")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Some(arg) = legacy_arg {
                if let Err(e) = validate_finalize_legacy_dir(vp, arg) {
                    return DispatchOutcome::Immediate(json_err_resp(id, &e, 2), false);
                }
            }
            let relaunch_exe = req
                .get("relaunch_exe")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let relaunch_uri = req
                .get("relaunch_uri")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Err(e) = validate_relaunch_target(relaunch_exe, relaunch_uri) {
                return DispatchOutcome::Immediate(json_err_resp(id, &e, 2), false);
            }
            let Ok(cur_exe) = std::env::current_exe() else {
                return DispatchOutcome::Immediate(
                    json_err_resp(id, "failed to locate daemon binary", 1),
                    false,
                );
            };
            let mut cmd = std::process::Command::new(cur_exe);
            cmd.arg("--finalize-on-parent-exit")
                .arg("--parent-pid")
                .arg(target_pid.to_string())
                .arg("--vault")
                .arg(vp);
            if let Some(arg) = legacy_arg {
                cmd.arg("--legacy-dir").arg(arg);
            }
            if let Some(exe) = relaunch_exe {
                cmd.arg("--relaunch-exe").arg(exe);
            }
            if let Some(uri) = relaunch_uri {
                cmd.arg("--relaunch-uri").arg(uri);
            }
            cmd.stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null());
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
                const DETACHED_PROCESS: u32 = 0x0000_0008;
                const CREATE_NO_WINDOW: u32 = 0x0800_0000;
                // Keep the finalizer alive when the host allows breakaway.
                const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
                cmd.creation_flags(
                    CREATE_NEW_PROCESS_GROUP
                        | DETACHED_PROCESS
                        | CREATE_NO_WINDOW
                        | CREATE_BREAKAWAY_FROM_JOB,
                );
            }
            #[cfg(unix)]
            {
                use std::os::unix::process::CommandExt;
                cmd.process_group(0);
            }
            let outcome = cmd.spawn();
            #[cfg(windows)]
            let outcome = outcome.or_else(|err| {
                if err.raw_os_error() != Some(5) {
                    return Err(err);
                }
                use std::os::windows::process::CommandExt;
                // Keep CREATE_NO_WINDOW (0x0800_0000) alongside CREATE_NEW_PROCESS_GROUP | DETACHED_PROCESS
                // when retrying without CREATE_BREAKAWAY_FROM_JOB after ERROR_ACCESS_DENIED (5).
                cmd.creation_flags(0x0800_0208);
                cmd.spawn()
            });
            match outcome {
                Ok(_child) => {
                    return DispatchOutcome::Immediate(
                        json_ok_resp(
                            id,
                            json!({
                                "ok": true,
                                "armed": true,
                                "parent_pid": target_pid
                            }),
                        ),
                        false,
                    );
                }
                Err(e) => {
                    return DispatchOutcome::Immediate(
                        json_err_resp(id, &format!("failed to arm parent-exit finalizer: {e}"), 1),
                        false,
                    );
                }
            }
        }
        "ocr.upgrades" => {
            let Some(vp) = vault_path.as_deref() else {
                return DispatchOutcome::Immediate(
                    json_err_resp(id, "ocr.upgrades requires 'vault'", 2),
                    false,
                );
            };
            let key_arg = req
                .get("key")
                .or_else(|| req.get("paper_key"))
                .and_then(|v| v.as_str());
            let data = ocr_upgrade_eval::handle_ocr_upgrades_native(vp, key_arg);
            return DispatchOutcome::Immediate(
                json_ok_resp(id, config_ops::pf_ok("ocr-upgrades", data)),
                false,
            );
        }
        "ocr.upgrade_clear_quarantine" => {
            let Some(vp) = vault_path.as_deref() else {
                return DispatchOutcome::Immediate(
                    json_err_resp(id, "ocr.upgrade_clear_quarantine requires 'vault'", 2),
                    false,
                );
            };
            let clear_all = req.get("all").and_then(Value::as_bool).unwrap_or(false);
            let mut keys_vec: Vec<String> = req
                .get("keys")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(|s| s.trim().to_string()))
                        .filter(|s| !s.is_empty())
                        .collect()
                })
                .unwrap_or_default();
            let singular_present = req.get("key").is_some() || req.get("paper_key").is_some();
            if let Some(single) = req
                .get("key")
                .or_else(|| req.get("paper_key"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if !keys_vec.iter().any(|k| k == single) {
                    keys_vec.push(single.to_string());
                }
            }
            let data = if !keys_vec.is_empty() {
                ocr_upgrade_eval::clear_ocr_upgrade_quarantine_native(vp, Some(keys_vec.as_slice()))
            } else if clear_all && !singular_present {
                ocr_upgrade_eval::clear_ocr_upgrade_quarantine_native(vp, None)
            } else {
                return DispatchOutcome::Immediate(
                    json_err_resp(
                        id,
                        "ocr.upgrade_clear_quarantine requires non-empty 'key'/'keys' or explicit 'all': true",
                        2,
                    ),
                    false,
                );
            };
            return DispatchOutcome::Immediate(
                json_ok_resp(id, config_ops::pf_ok("ocr-upgrade-clear-quarantine", data)),
                false,
            );
        }
        "ocr.rebuild_structure" => {
            let Some(vp) = vault_path.as_deref() else {
                return DispatchOutcome::Immediate(
                    json_err_resp(id, "ocr.rebuild_structure requires 'vault'", 2),
                    false,
                );
            };
            let key_arg = req
                .get("key")
                .or_else(|| req.get("paper_key"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let lazy = req.get("lazy").and_then(|v| v.as_bool()).unwrap_or(false);
            let res = daemon.submit_structure_rebuild(vp, key_arg, lazy);
            return DispatchOutcome::Immediate(json_ok_resp(id, res), false);
        }
        "embed.trigger_auto" => {
            let Some(vp) = vault_path.as_deref() else {
                return DispatchOutcome::Immediate(
                    json_err_resp(id, "embed.trigger_auto requires 'vault'", 2),
                    false,
                );
            };
            daemon.maybe_trigger_auto_embed(vp);
            return DispatchOutcome::Immediate(
                json_ok_resp(id, config_ops::pf_ok("embed-trigger-auto", json!({ "triggered": true }))),
                false,
            );
        }
        "sdk.ocr.capability" => {
            if let Some(sink) = frame_sink {
                let d_clone = daemon.clone();
                let id_clone = id.clone();
                return spawn_deferred_guarded(sink, id_clone, move || {
                    let cap = d_clone.sdk_bridge().ocr_capability();
                    let payload = json!({
                        "registered_tools": d_clone.sdk_bridge().registered_tools(),
                        "capability": cap,
                    });
                    json_ok_resp(id, payload)
                });
            }
            let cap = daemon.sdk_bridge().ocr_capability();
            let payload = json!({
                "registered_tools": daemon.sdk_bridge().registered_tools(),
                "capability": cap,
            });
            return DispatchOutcome::Immediate(json_ok_resp(id, payload), false);
        }
        "sdk.ocr.doctor" => {
            if let Some(sink) = frame_sink {
                let d_clone = daemon.clone();
                let id_clone = id.clone();
                return spawn_deferred_guarded(sink, id_clone, move || {
                    let res = d_clone.sdk_bridge().ocr_doctor();
                    let payload = serde_json::to_value(&res).unwrap_or(Value::Null);
                    json_ok_resp(id, payload)
                });
            }
            let res = daemon.sdk_bridge().ocr_doctor();
            let payload = serde_json::to_value(&res).unwrap_or(Value::Null);
            return DispatchOutcome::Immediate(json_ok_resp(id, payload), false);
        }
        "sdk.ocr.providers" => {
            if let Some(sink) = frame_sink {
                let d_clone = daemon.clone();
                let id_clone = id.clone();
                return spawn_deferred_guarded(sink, id_clone, move || {
                    let res = d_clone.sdk_bridge().ocr_providers();
                    let payload = serde_json::to_value(&res).unwrap_or(Value::Null);
                    json_ok_resp(id, payload)
                });
            }
            let res = daemon.sdk_bridge().ocr_providers();
            let payload = serde_json::to_value(&res).unwrap_or(Value::Null);
            return DispatchOutcome::Immediate(json_ok_resp(id, payload), false);
        }
        "native.ground.quote" => {
            let payload = native_engines::handle_native_ground_quote(req);
            return DispatchOutcome::Immediate(native_rpc_resp(id, payload), false);
        }
        "native.zotero.discover" => {
            let payload = native_engines::handle_native_zotero_discover(req);
            return DispatchOutcome::Immediate(native_rpc_resp(id, payload), false);
        }
        "native.zotero.collections" => {
            let payload =
                native_engines::handle_native_zotero_collections(req, vault_path.as_deref());
            return DispatchOutcome::Immediate(native_rpc_resp(id, payload), false);
        }
        "native.embed.status" => {
            let payload = daemon.embed_bridge().handle_status(req);
            return DispatchOutcome::Immediate(native_rpc_resp(id, payload), false);
        }
        "native.embed.search" => {
            if let Some(sink) = frame_sink {
                let d_clone = daemon.clone();
                let req_owned = req.clone();
                let vp_owned = vault_path.clone();
                let id_clone = id.clone();
                return spawn_deferred_guarded(sink, id_clone, move || {
                    let payload =
                        execute_native_embed_search(&d_clone, &req_owned, vp_owned.as_deref());
                    native_rpc_resp(id, payload)
                });
            }
            let payload = execute_native_embed_search(daemon, req, vault_path.as_deref());
            return DispatchOutcome::Immediate(native_rpc_resp(id, payload), false);
        }
        "native.embed.index" => {
            if let Some(sink) = frame_sink {
                let d_clone = daemon.clone();
                let req_owned = req.clone();
                let id_clone = id.clone();
                return spawn_deferred_guarded(sink, id_clone, move || {
                    let payload = d_clone.embed_bridge().handle_index(&req_owned);
                    native_rpc_resp(id, payload)
                });
            }
            let payload = daemon.embed_bridge().handle_index(req);
            return DispatchOutcome::Immediate(native_rpc_resp(id, payload), false);
        }
        "native.embed.relations" => {
            if let Some(sink) = frame_sink {
                let d_clone = daemon.clone();
                let req_owned = req.clone();
                let id_clone = id.clone();
                return spawn_deferred_guarded(sink, id_clone, move || {
                    let payload = d_clone.embed_bridge().handle_relations(&req_owned);
                    native_rpc_resp(id, payload)
                });
            }
            let payload = daemon.embed_bridge().handle_relations(req);
            return DispatchOutcome::Immediate(native_rpc_resp(id, payload), false);
        }
        "native.trans.status" => {
            let payload = tool_bridges::TransBridge::status();
            return DispatchOutcome::Immediate(native_rpc_resp(id, payload), false);
        }
        "native.trans.layout" => {
            if let Some(sink) = frame_sink {
                let req_owned = req.clone();
                let vp_owned = vault_path.clone();
                let id_clone = id.clone();
                return spawn_deferred_guarded(sink, id_clone, move || {
                    let payload =
                        tool_bridges::TransBridge::handle_layout(vp_owned.as_deref(), &req_owned);
                    native_rpc_resp(id, payload)
                });
            }
            let payload = tool_bridges::TransBridge::handle_layout(vault_path.as_deref(), req);
            return DispatchOutcome::Immediate(native_rpc_resp(id, payload), false);
        }
        "native.trans.pdf" => {
            if let Some(sink) = frame_sink {
                let req_owned = req.clone();
                let vp_owned = vault_path.clone();
                let id_clone = id.clone();
                return spawn_deferred_guarded(sink, id_clone, move || {
                    let payload =
                        tool_bridges::TransBridge::handle_pdf(vp_owned.as_deref(), &req_owned);
                    native_rpc_resp(id, payload)
                });
            }
            let payload = tool_bridges::TransBridge::handle_pdf(vault_path.as_deref(), req);
            return DispatchOutcome::Immediate(native_rpc_resp(id, payload), false);
        }
        "native.trans.paper_status" => {
            let payload =
                tool_bridges::TransBridge::handle_paper_status(daemon, vault_path.as_deref(), req);
            return DispatchOutcome::Immediate(native_rpc_resp(id, payload), false);
        }
        "native.trans.start" => {
            let payload =
                tool_bridges::TransBridge::handle_start(daemon, vault_path.as_deref(), req);
            return DispatchOutcome::Immediate(native_rpc_resp(id, payload), false);
        }
        "native.trans.render" => {
            if let Some(sink) = frame_sink {
                let req_owned = req.clone();
                let vp_owned = vault_path.clone();
                let id_clone = id.clone();
                return spawn_deferred_guarded(sink, id_clone, move || {
                    let payload =
                        tool_bridges::TransBridge::handle_render(vp_owned.as_deref(), &req_owned);
                    native_rpc_resp(id, payload)
                });
            }
            let payload = tool_bridges::TransBridge::handle_render(vault_path.as_deref(), req);
            return DispatchOutcome::Immediate(native_rpc_resp(id, payload), false);
        }
        "native.fetch.status" => {
            let payload = tool_bridges::FetchBridge::status();
            return DispatchOutcome::Immediate(native_rpc_resp(id, payload), false);
        }
        "native.fetch.run" => {
            if let Some(sink) = frame_sink {
                let req_owned = req.clone();
                let vp_owned = vault_path.clone();
                let id_clone = id.clone();
                return spawn_deferred_guarded(sink, id_clone, move || {
                    let payload =
                        tool_bridges::FetchBridge::handle_run(vp_owned.as_deref(), &req_owned);
                    native_rpc_resp(id, payload)
                });
            }
            let payload = tool_bridges::FetchBridge::handle_run(vault_path.as_deref(), req);
            return DispatchOutcome::Immediate(native_rpc_resp(id, payload), false);
        }
        "native.fetch.search" => {
            if let Some(sink) = frame_sink {
                let req_owned = req.clone();
                let vp_owned = vault_path.clone();
                let id_clone = id.clone();
                return spawn_deferred_guarded(sink, id_clone, move || {
                    let payload =
                        tool_bridges::FetchBridge::handle_search(vp_owned.as_deref(), &req_owned);
                    native_rpc_resp(id, payload)
                });
            }
            let payload = tool_bridges::FetchBridge::handle_search(vault_path.as_deref(), req);
            return DispatchOutcome::Immediate(native_rpc_resp(id, payload), false);
        }
        "native.fetch.unlock" => {
            if let Some(sink) = frame_sink {
                let req_owned = req.clone();
                let id_clone = id.clone();
                return spawn_deferred_guarded(sink, id_clone, move || {
                    let payload = tool_bridges::FetchBridge::handle_unlock(&req_owned);
                    native_rpc_resp(id, payload)
                });
            }
            let payload = tool_bridges::FetchBridge::handle_unlock(req);
            return DispatchOutcome::Immediate(native_rpc_resp(id, payload), false);
        }
        "native.fetch.schools" => {
            if let Some(sink) = frame_sink {
                let req_owned = req.clone();
                let id_clone = id.clone();
                return spawn_deferred_guarded(sink, id_clone, move || {
                    let payload = tool_bridges::FetchBridge::handle_schools(&req_owned);
                    native_rpc_resp(id, payload)
                });
            }
            let payload = tool_bridges::FetchBridge::handle_schools(req);
            return DispatchOutcome::Immediate(native_rpc_resp(id, payload), false);
        }
        "native.fetch.diagnostics" => {
            if let Some(sink) = frame_sink {
                let req_owned = req.clone();
                let id_clone = id.clone();
                return spawn_deferred_guarded(sink, id_clone, move || {
                    let payload =
                        tool_bridges::FetchBridge::handle_diagnostics_with_params(&req_owned);
                    native_rpc_resp(id, payload)
                });
            }
            let payload = tool_bridges::FetchBridge::handle_diagnostics_with_params(req);
            return DispatchOutcome::Immediate(native_rpc_resp(id, payload), false);
        }
        "native.fetch.detect_url" => {
            if let Some(sink) = frame_sink {
                let req_owned = req.clone();
                let id_clone = id.clone();
                return spawn_deferred_guarded(sink, id_clone, move || {
                    let payload = tool_bridges::FetchBridge::handle_detect_url(&req_owned);
                    native_rpc_resp(id, payload)
                });
            }
            let payload = tool_bridges::FetchBridge::handle_detect_url(req);
            return DispatchOutcome::Immediate(native_rpc_resp(id, payload), false);
        }
        "logs.tail" => {
            let limit = req.get("limit").and_then(Value::as_u64).map(|n| n as usize);
            let level = req.get("level").and_then(Value::as_str);
            let component = req.get("component").and_then(Value::as_str);
            let since_ms = req.get("since_ms").and_then(Value::as_u64);
            let req_id_filter = req.get("req_id").and_then(Value::as_str);
            let payload = runtime_log::tail(limit, level, component, since_ms, req_id_filter);
            return DispatchOutcome::Immediate(json_ok_resp(id, payload), false);
        }
        "diagnostics.bundle" => {
            let include_vault_stats = req
                .get("include_vault_stats")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let limit = req
                .get("limit")
                .and_then(Value::as_u64)
                .map(|n| n as usize)
                .unwrap_or(100);
            let payload = runtime_log::build_redacted_diagnostics_with_context(
                vault_path.as_deref(),
                include_vault_stats,
                limit,
            );
            return DispatchOutcome::Immediate(json_ok_resp(id, payload), false);
        }
        "native.fetch.configure" => {
            if let Some(sink) = frame_sink {
                let req_owned = req.clone();
                let id_clone = id.clone();
                return spawn_deferred_guarded(sink, id_clone, move || {
                    let payload = tool_bridges::FetchBridge::handle_configure(&req_owned);
                    native_rpc_resp(id, payload)
                });
            }
            let payload = tool_bridges::FetchBridge::handle_configure(req);
            return DispatchOutcome::Immediate(native_rpc_resp(id, payload), false);
        }
        "native.fetch.login" => {
            if let Some(sink) = frame_sink {
                let req_owned = req.clone();
                let id_clone = id.clone();
                return spawn_deferred_guarded(sink, id_clone, move || {
                    let payload = tool_bridges::FetchBridge::handle_login(&req_owned);
                    native_rpc_resp(id, payload)
                });
            }
            let payload = tool_bridges::FetchBridge::handle_login(req);
            return DispatchOutcome::Immediate(native_rpc_resp(id, payload), false);
        }
        "native.provider.models" => {
            if let Some(sink) = frame_sink {
                let req_owned = req.clone();
                let id_clone = id.clone();
                return spawn_deferred_guarded(sink, id_clone, move || {
                    let payload = tool_bridges::ProviderBridge::handle_models(&req_owned);
                    native_rpc_resp(id, payload)
                });
            }
            let payload = tool_bridges::ProviderBridge::handle_models(req);
            return DispatchOutcome::Immediate(native_rpc_resp(id, payload), false);
        }
        "native.provider.test" => {
            if let Some(sink) = frame_sink {
                let req_owned = req.clone();
                let vp_owned = vault_path.clone();
                let id_clone = id.clone();
                return spawn_deferred_guarded(sink, id_clone, move || {
                    let payload =
                        tool_bridges::ProviderBridge::handle_test(vp_owned.as_deref(), &req_owned);
                    native_rpc_resp(id, payload)
                });
            }
            let payload = tool_bridges::ProviderBridge::handle_test(vault_path.as_deref(), req);
            return DispatchOutcome::Immediate(native_rpc_resp(id, payload), false);
        }
        "native.reconstruct.status" => {
            let payload = reconstruct_ops::reconstruct_status(req);
            return DispatchOutcome::Immediate(native_rpc_resp(id, payload), false);
        }
        "native.reconstruct.render" => {
            if let Some(sink) = frame_sink {
                let req_owned = req.clone();
                let id_clone = id.clone();
                return spawn_deferred_guarded(sink, id_clone, move || {
                    let payload = reconstruct_ops::reconstruct_render(&req_owned);
                    native_rpc_resp(id, payload)
                });
            }
            let payload = reconstruct_ops::reconstruct_render(req);
            return DispatchOutcome::Immediate(native_rpc_resp(id, payload), false);
        }
        "org.tree" => {
            let Some(vp) = vault_path.as_deref() else {
                return DispatchOutcome::Immediate(
                    json_err_resp(id, "org.tree requires 'vault'", 2),
                    false,
                );
            };
            let payload = org_ops::handle_org_tree(vp);
            return DispatchOutcome::Immediate(native_rpc_resp(id, payload), false);
        }
        "org.folder.create" => {
            let Some(vp) = vault_path.as_deref() else {
                return DispatchOutcome::Immediate(
                    json_err_resp(id, "org.folder.create requires 'vault'", 2),
                    false,
                );
            };
            let payload = org_ops::handle_org_folder_create(vp, req);
            return DispatchOutcome::Immediate(native_rpc_resp(id, payload), false);
        }
        "org.folder.rename" => {
            let Some(vp) = vault_path.as_deref() else {
                return DispatchOutcome::Immediate(
                    json_err_resp(id, "org.folder.rename requires 'vault'", 2),
                    false,
                );
            };
            let payload = org_ops::handle_org_folder_rename(vp, req);
            return DispatchOutcome::Immediate(native_rpc_resp(id, payload), false);
        }
        "org.folder.delete" => {
            let Some(vp) = vault_path.as_deref() else {
                return DispatchOutcome::Immediate(
                    json_err_resp(id, "org.folder.delete requires 'vault'", 2),
                    false,
                );
            };
            let payload = org_ops::handle_org_folder_delete(vp, req);
            return DispatchOutcome::Immediate(native_rpc_resp(id, payload), false);
        }
        "org.assign" => {
            let Some(vp) = vault_path.as_deref() else {
                return DispatchOutcome::Immediate(
                    json_err_resp(id, "org.assign requires 'vault'", 2),
                    false,
                );
            };
            let payload = org_ops::handle_org_assign(vp, req);
            return DispatchOutcome::Immediate(native_rpc_resp(id, payload), false);
        }
        "health.scan" => {
            let Some(vp) = vault_path.as_deref() else {
                return DispatchOutcome::Immediate(
                    json_err_resp(id, "health.scan requires 'vault'", 2),
                    false,
                );
            };
            let mode = req
                .get("mode")
                .and_then(Value::as_str)
                .unwrap_or("fast")
                .to_string();
            let cats: Option<std::collections::HashSet<String>> = req
                .get("categories")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(ToOwned::to_owned))
                        .collect()
                })
                .filter(|s: &std::collections::HashSet<String>| !s.is_empty());
            if mode.eq_ignore_ascii_case("deep") {
                if let Some(sink) = frame_sink {
                    let vp_owned = vp.to_path_buf();
                    let id_clone = id.clone();
                    return spawn_deferred_guarded(sink, id_clone, move || {
                        let payload = vault_health::scan_vault_health(&vp_owned, &mode, cats.as_ref());
                        native_rpc_resp(id, payload)
                    });
                }
            }
            let payload = vault_health::scan_vault_health(vp, &mode, cats.as_ref());
            return DispatchOutcome::Immediate(native_rpc_resp(id, payload), false);
        }
        "health.apply" => {
            let Some(vp) = vault_path.as_deref() else {
                return DispatchOutcome::Immediate(
                    json_err_resp(id, "health.apply requires 'vault'", 2),
                    false,
                );
            };
            if let Some(sink) = frame_sink {
                let d_clone = daemon.clone();
                let vp_owned = vp.to_path_buf();
                let req_owned = req.clone();
                let id_clone = id.clone();
                return spawn_deferred_guarded(sink, id_clone, move || {
                    let payload = vault_health::apply_vault_health(&d_clone, &vp_owned, &req_owned);
                    native_rpc_resp(id, payload)
                });
            }
            let payload = vault_health::apply_vault_health(daemon, vp, req);
            return DispatchOutcome::Immediate(native_rpc_resp(id, payload), false);
        }
        "health.dismiss" => {
            let Some(vp) = vault_path.as_deref() else {
                return DispatchOutcome::Immediate(
                    json_err_resp(id, "health.dismiss requires 'vault'", 2),
                    false,
                );
            };
            let payload = vault_health::dismiss_vault_health_finding(vp, req);
            return DispatchOutcome::Immediate(native_rpc_resp(id, payload), false);
        }
        "health.history" => {
            let Some(vp) = vault_path.as_deref() else {
                return DispatchOutcome::Immediate(
                    json_err_resp(id, "health.history requires 'vault'", 2),
                    false,
                );
            };
            let limit = req
                .get("limit")
                .and_then(Value::as_u64)
                .map(|n| n as usize)
                .unwrap_or(50);
            let events = vault_health::read_health_history(vp, limit);
            let payload = pf_ok("health.history", json!({ "events": events }));
            return DispatchOutcome::Immediate(native_rpc_resp(id, payload), false);
        }
        "kernel.state" => {
            let payload = pf_ok(
                "kernel.state",
                kernel_router::build_vault_runtime_state(daemon, vault_path.as_deref()),
            );
            return DispatchOutcome::Immediate(native_rpc_resp(id, payload), false);
        }
        "kernel.capabilities" => {
            let payload = pf_ok("kernel.capabilities", kernel_router::kernel_capabilities_json());
            return DispatchOutcome::Immediate(native_rpc_resp(id, payload), false);
        }
        _ => {
            if !op.is_empty() {
                let err = pf_err(
                    &op,
                    "UNKNOWN_OP",
                    &format!("Unknown daemon op '{op}'"),
                    json!({ "op": op }),
                    &["Run `kernel.capabilities` to inspect supported daemon operations."],
                );
                return DispatchOutcome::Immediate(
                    json!({
                        "id": id,
                        "ok": false,
                        "exit_code": 2,
                        "stdout": format!("{err}\n"),
                        "stderr": format!("UNKNOWN_OP: {op}"),
                    }),
                    false,
                );
            }
        }
    }

    // Standard `argv` CLI multiplexing
    let Some(arr) = req.get("argv").and_then(|v| v.as_array()) else {
        return DispatchOutcome::Immediate(
            json_err_resp(id, "daemon request requires string list 'argv'", 2),
            false,
        );
    };
    let mut argv = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(s) = item.as_str() else {
            return DispatchOutcome::Immediate(
                json_err_resp(id, "daemon request requires string list 'argv'", 2),
                false,
            );
        };
        argv.push(s.to_string());
    }
    if argv.first().map(|s| s.as_str()) == Some("daemon") {
        return DispatchOutcome::Immediate(
            json_err_resp(id, "Nested daemon invocation is not supported", 2),
            false,
        );
    }

    // 1. Instant `--version`
    if argv.len() == 1 && argv[0] == "--version" {
        return DispatchOutcome::Immediate(
            json!({
                "id": id,
                "ok": true,
                "exit_code": 0,
                "stdout": format!("paperforge {PF_VERSION}\n"),
                "stderr": "",
            }),
            false,
        );
    }

    // 1b. Instant Zero-Python `zotero detect [--path DIR] --json`
    if argv.first().map(|s| s.as_str()) == Some("zotero")
        && argv.get(1).map(|s| s.as_str()) == Some("detect")
    {
        let mut path_arg: Option<&str> = None;
        let mut i = 2;
        while i < argv.len() {
            if argv[i] == "--path" {
                if let Some(val) = argv.get(i + 1) {
                    path_arg = Some(val.as_str());
                    i += 1;
                }
            } else if let Some(val) = argv[i].strip_prefix("--path=") {
                path_arg = Some(val);
            }
            i += 1;
        }
        let (rc, out, err) = crate::query_ops::handle_zotero_detect(path_arg);
        return DispatchOutcome::Immediate(
            json!({ "id": id, "ok": rc == 0, "exit_code": rc, "stdout": out, "stderr": err }),
            false,
        );
    }

    // 1c. Instant `<2ms` Poki Agent Session Presence (`agent-sessions [--vault DIR] --json`)
    if argv.first().map(|s| s.as_str()) == Some("agent-sessions") {
        let mut explicit_vp: Option<PathBuf> = None;
        let mut i = 1;
        while i < argv.len() {
            if argv[i] == "--vault" {
                if let Some(val) = argv.get(i + 1) {
                    explicit_vp = Some(PathBuf::from(val));
                    i += 1;
                }
            } else if let Some(val) = argv[i].strip_prefix("--vault=") {
                explicit_vp = Some(PathBuf::from(val));
            }
            i += 1;
        }
        let target_vp = explicit_vp
            .or_else(|| vault_path.clone())
            .and_then(|p| discover_vault_from_cwd(Some(&p)).or(Some(p)));
        let out = handle_agent_sessions(target_vp.as_deref());
        return DispatchOutcome::Immediate(
            json!({ "id": id, "ok": true, "exit_code": 0, "stdout": format!("{out}\n"), "stderr": "" }),
            false,
        );
    }

    let stdin_text = req.get("stdin").and_then(|v| v.as_str()).map(String::from);

    let is_deferred_cli = matches!(
        (argv.first().map(String::as_str), argv.get(1).map(String::as_str)),
        (Some("auth"), _)
            | (Some("ocr"), Some("test-connection"))
            | (Some("embed"), Some("test-connection"))
            | (Some("embed"), Some("list-models"))
    );

    // 1d. Native no-vault CLI fast-paths (`auth status|set|delete`, `skill sync-hub`, `skill-sync-all`)
    if is_deferred_cli && argv.first().map(String::as_str) == Some("auth") {
        if let Some(sink) = frame_sink {
            let argv_owned = argv.clone();
            let stdin_owned = stdin_text.clone();
            let id_clone = id.clone();
            return spawn_deferred_guarded(sink, id_clone, move || {
                if let Some((rc, out, err)) =
                    kernel_router::try_dispatch_no_vault_native_cli(&argv_owned, stdin_owned.as_deref())
                {
                    json!({ "id": id, "ok": rc == 0, "exit_code": rc, "stdout": out, "stderr": err })
                } else {
                    json_err_resp(id, "Unsupported auth command", 2)
                }
            });
        }
    }
    if let Some((rc, out, err)) =
        kernel_router::try_dispatch_no_vault_native_cli(&argv, stdin_text.as_deref())
    {
        return DispatchOutcome::Immediate(
            json!({ "id": id, "ok": rc == 0, "exit_code": rc, "stdout": out, "stderr": err }),
            false,
        );
    }

    // 2. Native `< 2ms` fast-paths (or Deferred for network probes) when vault is supplied
    if let Some(ref vp) = vault_path {
        if let Some(barrier) = daemon.has_exclusive_barrier(vp) {
            let cmd_name = argv.first().map(|s| s.as_str()).unwrap_or("cli");
            let err = pf_err(
                cmd_name,
                "VAULT_UPGRADE_BARRIER_ACTIVE",
                &format!("Vault exclusive upgrade barrier is active ({barrier}); try again after upgrade completes."),
                json!({ "barrier": barrier }),
                &["Wait for the active vault upgrade/rollback operation to finish."],
            );
            return DispatchOutcome::Immediate(
                json!({
                    "id": id,
                    "ok": false,
                    "exit_code": 1,
                    "stdout": format!("{err}\n"),
                    "stderr": format!("vault_upgrade_barrier_active: {barrier}"),
                }),
                false,
            );
        }
        if is_deferred_cli {
            if let Some(sink) = frame_sink {
                let d_owned = daemon.clone();
                let vp_owned = vp.clone();
                let argv_owned = argv.clone();
                let stdin_owned = stdin_text.clone();
                let id_clone = id.clone();
                return spawn_deferred_guarded(sink, id_clone, move || {
                    if let Some((rc, out, err)) = kernel_router::try_dispatch_native_cli(
                        &d_owned,
                        &vp_owned,
                        &argv_owned,
                        stdin_owned.as_deref(),
                        false,
                    ) {
                        json!({ "id": id, "ok": rc == 0, "exit_code": rc, "stdout": out, "stderr": err })
                    } else {
                        let cmd_name = argv_owned.first().map(|s| s.as_str()).unwrap_or("cli");
                        let err = pf_err(
                            cmd_name,
                            "UNSUPPORTED_COMMAND",
                            &format!("Command `{cmd_name}` is not supported by the native Rust PaperForge daemon."),
                            json!({ "argv": argv_owned, "vault_supplied": true }),
                            &[],
                        );
                        json!({
                            "id": id,
                            "ok": false,
                            "exit_code": 2,
                            "stdout": format!("{err}\n"),
                            "stderr": format!("UNSUPPORTED_COMMAND: {cmd_name}"),
                        })
                    }
                });
            }
        }
        if let Some((rc, out, err)) = kernel_router::try_dispatch_native_cli(
            daemon,
            vp,
            &argv,
            stdin_text.as_deref(),
            false,
        ) {
            return DispatchOutcome::Immediate(
                json!({ "id": id, "ok": rc == 0, "exit_code": rc, "stdout": out, "stderr": err }),
                false,
            );
        }
    }

    // 3. Unhandled CLI command — Zero-Python Rust core returns structured UNSUPPORTED_COMMAND
    let trace_id = daemon.next_trace_id(caller_trace);
    let cmd_name = argv.first().map(|s| s.as_str()).unwrap_or("cli");
    let err = pf_err(
        cmd_name,
        "UNSUPPORTED_COMMAND",
        &format!("Command `{cmd_name}` is not supported by the native Rust PaperForge daemon."),
        json!({ "argv": argv, "vault_supplied": vault_path.is_some() }),
        &[if vault_path.is_none() {
            "Pass `--vault <path>` if this command requires an initialized vault."
        } else {
            "Run `paperforge-daemon --help` or `kernel.capabilities` to inspect supported commands."
        }],
    );
    DispatchOutcome::Immediate(
        json!({
            "id": id,
            "ok": false,
            "trace_id": trace_id,
            "exit_code": 2,
            "stdout": format!("{err}\n"),
            "stderr": format!("UNSUPPORTED_COMMAND: {cmd_name}"),
        }),
        false,
    )
}

#[cfg(test)]
fn execute_request(daemon: &NativeControlDaemon, req: &Value) -> (Value, bool) {
    match dispatch_request(daemon, req, None) {
        DispatchOutcome::Immediate(resp, shutdown) => (resp, shutdown),
        DispatchOutcome::Deferred => panic!("execute_request does not expect Deferred when push_sink is None"),
    }
}

fn parse_cli_kv(args: &[String], flag: &str) -> Option<String> {
    let prefix = format!("{flag}=");
    let mut i = 0;
    while i < args.len() {
        if args[i] == flag {
            return args.get(i + 1).cloned();
        }
        if let Some(rest) = args[i].strip_prefix(&prefix) {
            return Some(rest.to_string());
        }
        i += 1;
    }
    None
}

fn print_cli_usage() {
    println!(
        "paperforge-daemon {PF_VERSION} — Native Rust control, MCP & query sidecar\n\n\
USAGE:\n\
  paperforge-daemon [--stdio] [--idle-timeout SEC] [--parent-pid PID]\n\
  paperforge-daemon [--mcp | mcp] [--vault PATH]\n\
  paperforge-daemon [--vault PATH] <SUBCOMMAND> [OPTIONS]\n\n\
SUBCOMMANDS:\n\
  mcp                Run MCP stdio server (alias for --mcp)\n\
  agent-brief        Session state-machine brief (--vault PATH, --paper KEY, --json)\n\
  paper-board        Lightweight Paper Board Tier1/2/3 JSON (--vault PATH, --key KEY)\n\
  ocr-upgrades       Zero-Python OCR engine upgrade scan (--vault PATH, [--key KEY])\n\
  pull               Pull folded memory/annotations/reading_log by ID (--vault PATH, --key KEY, --kind KIND)\n\
  agent-sessions     Live Poki-style MCP agent presence (--vault PATH, --json)\n\
  agent-onboarding   Generate Agent MCP & Skill onboarding prompt (--vault PATH, --lang zh|en)\n\
  mcp-config         Print MCP config snippet (--vault PATH, --platform NAME)\n\
  mcp-install        Merge paperforge MCP server into vault config (--vault PATH, --platform NAME)\n\
  mcp-check          Verify MCP & Skill status (--vault PATH, --probe-mcp, --register, --json)\n\
  skill sync-hub     Sync packaged skill files into ~/.paperforge/skills/paperforge\n\
  skill-sync-all     Sync registered Agent Skill copies with ~/.paperforge/skills/paperforge\n\n\
OPTIONS:\n\
  -h, --help         Show this help message and exit\n\
  -V, --version      Print daemon version and exit"
    );
}

fn extract_leading_subcommand(args: &[String]) -> Option<&str> {
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        if a == "--vault" {
            i += 2;
            continue;
        }
        if a.starts_with("--vault=") {
            i += 1;
            continue;
        }
        return Some(a);
    }
    None
}

fn validate_finalize_legacy_dir(vault: &std::path::Path, raw: &str) -> Result<(), String> {
    let p = std::path::Path::new(raw);
    if p.components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err("legacy_dir escapes vault boundary".to_string());
    }
    if p.is_absolute() {
        let vault_canon = std::fs::canonicalize(vault).unwrap_or_else(|_| vault.to_path_buf());
        if let Ok(target_canon) = std::fs::canonicalize(p) {
            if !target_canon.starts_with(&vault_canon) {
                return Err("legacy_dir escapes vault boundary".to_string());
            }
        } else if !p.starts_with(vault) {
            return Err("legacy_dir escapes vault boundary".to_string());
        }
    }
    Ok(())
}

fn validate_relaunch_target(exe: Option<&str>, uri: Option<&str>) -> Result<(), String> {
    if let Some(raw_exe) = exe.map(str::trim).filter(|s| !s.is_empty()) {
        let p = std::path::Path::new(raw_exe);
        if !p.is_file() {
            return Err("relaunch_exe must point to an existing file".to_string());
        }
        let fname = p
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if !fname.contains("obsidian") {
            return Err("relaunch_exe must be an Obsidian executable".to_string());
        }
    }
    if let Some(raw_uri) = uri.map(str::trim).filter(|s| !s.is_empty()) {
        if !raw_uri.starts_with("obsidian://") {
            return Err("relaunch_uri must use the obsidian:// scheme".to_string());
        }
    }
    Ok(())
}

fn append_finalize_log(vp: &std::path::Path, msg: &str) {
    let log_path = vp.join(".paperforge").join("logs").join("heavy-cutover-finalize.log");
    if let Some(parent) = log_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&log_path) {
        let ts = platform::now_unix_secs() as i64;
        let _ = writeln!(f, "[{ts}] {msg}");
    }
}
fn finalize_heavy_cutover_with_barrier(
    daemon: &NativeControlDaemon,
    vp: &std::path::Path,
    legacy_dir: Option<&str>,
) -> Option<String> {
    let _barrier =
        daemon.acquire_exclusive_barrier_guard(vp, "heavy_cutover_finalize_parent_exit");
    match finalize_heavy_cutover_native(vp, legacy_dir) {
        Ok(v) if v.get("fallback_needed").and_then(|b| b.as_bool()) == Some(true) => {
            Some("legacy items still pending; originals retained".to_string())
        }
        Ok(v) => {
            append_finalize_log(
                vp,
                &format!(
                    "finalize completed; preserved conflicts={}",
                    v["legacy_conflicts_count"]
                ),
            );
            None
        }
        Err(e) => Some(format!("error={e}")),
    }
}

fn run_finalize_on_parent_exit(args: &[String]) {
    let ppid = parse_cli_kv(args, "--parent-pid")
        .and_then(|s| s.parse::<u32>().ok())
        .filter(|&p| p > 0);
    let vault = parse_cli_kv(args, "--vault").map(PathBuf::from);
    let legacy_dir = parse_cli_kv(args, "--legacy-dir");
    let relaunch_exe = parse_cli_kv(args, "--relaunch-exe");
    let relaunch_uri = parse_cli_kv(args, "--relaunch-uri");

    let (Some(target_pid), Some(vp)) = (ppid, vault) else {
        std::process::exit(2);
    };
    if let Some(ref arg) = legacy_dir {
        if validate_finalize_legacy_dir(&vp, arg).is_err() {
            std::process::exit(2);
        }
    }
    if validate_relaunch_target(relaunch_exe.as_deref(), relaunch_uri.as_deref()).is_err() {
        std::process::exit(2);
    }
    append_finalize_log(&vp, &format!("finalizer started pid={} parent_pid={target_pid}", std::process::id()));

    let deadline = Instant::now() + Duration::from_secs(30);
    while Instant::now() < deadline && platform::is_pid_alive(target_pid, None) {
        thread::sleep(Duration::from_millis(150));
    }
    if platform::is_pid_alive(target_pid, None) {
        append_finalize_log(&vp, "timed out waiting for Obsidian window to exit");
        std::process::exit(1);
    }
    // Settle pause: let Windows release child-process file handles.
    thread::sleep(Duration::from_millis(300));
    if platform::is_pid_alive(target_pid, None) {
        append_finalize_log(&vp, "parent still alive after settle; aborting finalize and relaunch");
        std::process::exit(1);
    }
    append_finalize_log(&vp, &format!("parent exited; finalizing legacy_dir={legacy_dir:?}"));
    // Acquire and release ExclusiveBarrierGuard strictly around finalization so
    // the vault barrier is dropped before Obsidian is relaunched on success or failure.
    let daemon = NativeControlDaemon::new(Some(target_pid), None);
    let finalize_failure = finalize_heavy_cutover_with_barrier(&daemon, &vp, legacy_dir.as_deref());
    drop(daemon);
    let had_finalize_failure = if let Some(detail) = finalize_failure {
        append_finalize_log(
            &vp,
            &format!("heavy-cutover finalize failed (will still relaunch Obsidian for recovery): {detail}"),
        );
        true
    } else {
        false
    };

    if let Some(exe) = relaunch_exe {
        let mut cmd = std::process::Command::new(&exe);
        if let Some(uri) = relaunch_uri {
            cmd.arg(uri);
        }
        cmd.stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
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
        if let Err(err) = cmd.spawn() {
            append_finalize_log(&vp, &format!("could not reopen Obsidian: {err}"));
        }
    }
    if had_finalize_failure {
        std::process::exit(1);
    }
}

fn main() {
    runtime_log::init();
    let args: Vec<String> = env::args().skip(1).collect();
    if args.first().map(|s| s.as_str()) == Some("--finalize-on-parent-exit") {
        run_finalize_on_parent_exit(&args);
        return;
    }
    if args.first().map(|s| s.as_str()) == Some("--reap-on-parent-exit") {
        let ppid = args.get(1).and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
        let cpid = args.get(2).and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
        platform::run_macos_kqueue_reaper(ppid, cpid);
        return;
    }
    if let Some(code) = maybe_reexec_latest_binary(&args) {
        std::process::exit(code);
    }
    if args.iter().any(|a| a == "--help" || a == "-h") {
        print_cli_usage();
        return;
    }
    let subcmd = extract_leading_subcommand(&args);
    if args.iter().any(|a| a == "--mcp") || subcmd == Some("mcp") {
        let vault_arg = parse_cli_kv(&args, "--vault").map(PathBuf::from);
        let resolved = discover_vault_from_cwd(vault_arg.as_deref());
        serve_mcp(resolved);
        return;
    }
    if subcmd == Some("skill-sync-all") {
        let out = handle_skill_sync_all();
        let rc = kernel_router::skill_sync_exit_code(&out);
        println!("{}", serde_json::to_string_pretty(&out).unwrap());
        std::process::exit(rc);
    }
    if subcmd == Some("skill") && args.iter().any(|a| a == "sync-hub") {
        let (rc, out) = mcp::handle_skill_sync_hub();
        println!("{}", serde_json::to_string_pretty(&out).unwrap());
        std::process::exit(rc);
    }
    if subcmd == Some("agent-sessions") {
        let vault_arg = parse_cli_kv(&args, "--vault").map(PathBuf::from);
        let resolved = match vault_arg {
            Some(p) => discover_vault_from_cwd(Some(&p)).or(Some(p)),
            None => discover_vault_from_cwd(None),
        };
        let out = handle_agent_sessions(resolved.as_deref());
        println!("{}", serde_json::to_string_pretty(&out).unwrap());
        std::process::exit(0);
    }
    if matches!(
        subcmd,
        Some("agent-brief" | "paper-board" | "ocr-upgrades" | "pull" | "agent-onboarding" | "mcp-config" | "mcp-install" | "mcp-check")
    ) {
        let sub = subcmd.unwrap();
        let vault_arg = parse_cli_kv(&args, "--vault").map(PathBuf::from);
        let Some(vp) = discover_vault_from_cwd(vault_arg.as_deref()) else {
            let err = pf_err(
                sub,
                "PATH_NOT_FOUND",
                "paperforge.json not found from CWD upward. Pass --vault <path>.",
                json!({}),
                &["Pass --vault <VAULT_DIR> or run inside an initialized PaperForge vault."],
            );
            println!("{}", serde_json::to_string_pretty(&err).unwrap());
            std::process::exit(1);
        };
        let (rc, payload) = match sub {
            "agent-brief" => {
                let paper = parse_cli_kv(&args, "--paper");
                let out = build_agent_brief(&vp, paper.as_deref());
                let code = if out.get("ok").and_then(|v| v.as_bool()) == Some(true) {
                    0
                } else {
                    1
                };
                (code, out)
            }
            "paper-board" => {
                let key = parse_cli_kv(&args, "--key").unwrap_or_default();
                match build_paper_board_native(&vp, &key) {
                    Ok(data) => (0, config_ops::pf_ok("paper-board", data)),
                    Err(msg) => (1, pf_err("paper-board", "PATH_NOT_FOUND", &msg, json!({}), &[])),
                }
            }
            "ocr-upgrades" => {
                let key = parse_cli_kv(&args, "--key");
                if args.iter().any(|a| a == "--clear-quarantine") {
                    let keys_vec: Vec<String> = key.into_iter().collect();
                    let keys_opt = if keys_vec.is_empty() {
                        None
                    } else {
                        Some(keys_vec.as_slice())
                    };
                    let data = ocr_upgrade_eval::clear_ocr_upgrade_quarantine_native(&vp, keys_opt);
                    (0, config_ops::pf_ok("ocr-upgrade-clear-quarantine", data))
                } else {
                    let data = ocr_upgrade_eval::handle_ocr_upgrades_native(&vp, key.as_deref());
                    (0, config_ops::pf_ok("ocr-upgrades", data))
                }
            }
            "pull" => {
                let key = parse_cli_kv(&args, "--key").unwrap_or_default();
                let kind = parse_cli_kv(&args, "--kind").unwrap_or_else(|| "memory".into());
                let ids: Vec<String> = parse_cli_kv(&args, "--ids")
                    .map(|s| s.split(',').map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect())
                    .unwrap_or_default();
                let author = parse_cli_kv(&args, "--author");
                let lens = parse_cli_kv(&args, "--lens");
                let page = parse_cli_kv(&args, "--page").and_then(|s| s.parse::<i64>().ok());
                match pull_paper_artifacts_native(
                    &vp,
                    &key,
                    &kind,
                    &ids,
                    author.as_deref(),
                    lens.as_deref(),
                    page,
                ) {
                    Ok(data) => (0, config_ops::pf_ok("pull", data)),
                    Err(msg) => (1, pf_err("pull", "VALIDATION_ERROR", &msg, json!({}), &[])),
                }
            }
            "agent-onboarding" => {
                let lang = parse_cli_kv(&args, "--lang").unwrap_or_else(|| "zh".into());
                let bin = parse_cli_kv(&args, "--binary").map(PathBuf::from);
                (0, handle_agent_onboarding(&vp, &lang, bin.as_deref()))
            }
            "mcp-config" => {
                let plat = parse_cli_kv(&args, "--platform")
                    .unwrap_or_else(|| mcp::resolve_default_agent_platform(&vp));
                let bin = parse_cli_kv(&args, "--binary").map(PathBuf::from);
                (0, handle_mcp_config(&vp, &plat, bin.as_deref()))
            }
            "mcp-install" => {
                let plat = parse_cli_kv(&args, "--platform")
                    .unwrap_or_else(|| mcp::resolve_default_agent_platform(&vp));
                let bin = parse_cli_kv(&args, "--binary").map(PathBuf::from);
                handle_mcp_install(&vp, &plat, bin.as_deref())
            }
            "mcp-check" => {
                let plat = parse_cli_kv(&args, "--platform")
                    .unwrap_or_else(|| mcp::resolve_default_agent_platform(&vp));
                let skill_dir = parse_cli_kv(&args, "--skill-dir").map(PathBuf::from);
                let mcp_cfg = parse_cli_kv(&args, "--mcp-config").map(PathBuf::from);
                let probe_mcp = args.iter().any(|a| a == "--probe-mcp");
                let register = args.iter().any(|a| a == "--register");
                (
                    0,
                    handle_mcp_check_with_options(
                        &vp,
                        &plat,
                        skill_dir.as_deref(),
                        mcp_cfg.as_deref(),
                        probe_mcp,
                        register,
                        None,
                    ),
                )
            }
            _ => unreachable!(),
        };
        println!("{}", serde_json::to_string_pretty(&payload).unwrap());
        std::process::exit(rc);
    }

    let mut idle_timeout_secs: u64 = 300;
    let mut parent_pid: Option<u32> = env::var("PAPERFORGE_PARENT_PID")
        .ok()
        .and_then(|s| s.trim().parse::<u32>().ok());

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--version" | "-V" => {
                println!("paperforge-daemon {PF_VERSION}");
                return;
            }
            "--stdio" => {}
            "--idle-timeout" => {
                i += 1;
                let Some(val) = args.get(i).and_then(|s| s.parse::<u64>().ok()) else {
                    eprintln!("--idle-timeout requires an integer value");
                    std::process::exit(2);
                };
                idle_timeout_secs = val;
            }
            s if s.starts_with("--idle-timeout=") => {
                let raw = s.trim_start_matches("--idle-timeout=");
                let Ok(val) = raw.parse::<u64>() else {
                    eprintln!("--idle-timeout requires an integer value");
                    std::process::exit(2);
                };
                idle_timeout_secs = val;
            }
            "--parent-pid" => {
                i += 1;
                let Some(val) = args.get(i).and_then(|s| s.parse::<u32>().ok()) else {
                    eprintln!("--parent-pid requires an integer PID");
                    std::process::exit(2);
                };
                parent_pid = Some(val);
            }
            s if s.starts_with("--parent-pid=") => {
                let raw = s.trim_start_matches("--parent-pid=");
                let Ok(val) = raw.parse::<u32>() else {
                    eprintln!("--parent-pid requires an integer PID");
                    std::process::exit(2);
                };
                parent_pid = Some(val);
            }
            other => {
                eprintln!("Unknown argument or subcommand: {other}\nRun `paperforge-daemon --help` for usage.");
                std::process::exit(2);
            }
        }
        i += 1;
    }

    brief::mark_live_daemon_rpc(true);
    let push_enabled = env::var("PAPERFORGE_DAEMON_PUSH")
        .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
        .unwrap_or(false);

    let stop = Arc::new(AtomicBool::new(false));
    let stdout_lock: Arc<Mutex<io::Stdout>> = Arc::new(Mutex::new(io::stdout()));
    let write_frame = {
        let out_ref = stdout_lock.clone();
        let stop_ref = stop.clone();
        move |frame: Value| {
            if let Ok(line) = serde_json::to_string(&frame) {
                let mut guard = lock_or_recover(&out_ref);
                let write_res = writeln!(guard, "{line}").and_then(|_| guard.flush());
                if let Err(e) = write_res {
                    if e.kind() == io::ErrorKind::BrokenPipe {
                        stop_ref.store(true, Ordering::Release);
                    }
                }
            }
        }
    };

    let frame_sink: PushSink = Arc::new(write_frame.clone());
    let push_sink: Option<PushSink> = if push_enabled {
        Some(frame_sink.clone())
    } else {
        None
    };

    let daemon = NativeControlDaemon::new(parent_pid, push_sink);
    let start_instant = Instant::now();
    let last_activity_ms = Arc::new(AtomicU64::new(0));
    runtime_log::log_entry(
        "info",
        "daemon",
        "startup",
        None,
        None,
        None,
        "paperforge-daemon started",
        Some(json!({
            "version": PF_VERSION,
            "os": env::consts::OS,
            "arch": env::consts::ARCH,
            "pid": std::process::id(),
            "parent_pid": parent_pid,
            "idle_timeout_secs": idle_timeout_secs,
            "push_enabled": push_enabled,
        })),
    );

    if idle_timeout_secs > 0 || parent_pid.is_some() {
        let d_watch = daemon.clone();
        let s_watch = stop.clone();
        let la_watch = last_activity_ms.clone();
        thread::spawn(move || {
            let mut tick_count: u64 = 0;
            while !s_watch.load(Ordering::Relaxed) {
                thread::sleep(Duration::from_millis(1500));
                if s_watch.load(Ordering::Relaxed) {
                    return;
                }
                if !d_watch.check_parent_alive() {
                    runtime_log::info("daemon", "shutdown", "parent exited; shutting down");
                    d_watch.cancel_all_jobs(1000);
                    std::process::exit(0);
                }
                tick_count = tick_count.wrapping_add(1);
                if tick_count % 40 == 0 {
                    for vp in d_watch.cached_vault_paths() {
                        d_watch.maybe_trigger_auto_embed(&vp);
                    }
                }
                let is_busy = d_watch.has_active_jobs()
                    || IN_FLIGHT_REQUESTS.load(Ordering::Acquire) > 0;
                if !is_busy {
                    let now_ms = start_instant.elapsed().as_millis() as u64;
                    let idle_secs =
                        now_ms.saturating_sub(la_watch.load(Ordering::Relaxed)) as f64 / 1000.0;
                    let _ = d_watch.trim_idle_memory(idle_secs);
                    if idle_timeout_secs > 0 && idle_secs >= idle_timeout_secs as f64 {
                        runtime_log::info("daemon", "shutdown", "idle timeout reached; shutting down");
                        d_watch.cancel_all_jobs(1000);
                        std::process::exit(0);
                    }
                }
            }
        });
    }

    let stdin = io::stdin();
    let mut stdin_reader = io::BufReader::new(stdin.lock());
    loop {
        if stop.load(Ordering::Acquire) {
            break;
        }
        let line = match read_bounded_line(&mut stdin_reader, MAX_STDIO_LINE_BYTES) {
            Ok(Some(l)) => l,
            Ok(None) => break,
            Err(e) if e.kind() == io::ErrorKind::InvalidData => {
                write_frame(json_err_resp(
                    Value::Null,
                    &format!("Invalid daemon request: {e}"),
                    2,
                ));
                continue;
            }
            Err(_) => break,
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        last_activity_ms.store(start_instant.elapsed().as_millis() as u64, Ordering::Relaxed);

        let parsed = serde_json::from_str::<Value>(trimmed);
        let outcome = match parsed {
            Ok(val) if val.is_object() => {
                dispatch_request_guarded(&daemon, &val, Some(frame_sink.clone()))
            }
            Ok(_) => DispatchOutcome::Immediate(
                json_err_resp(Value::Null, "Invalid daemon request: expected JSON object", 2),
                false,
            ),
            Err(e) => DispatchOutcome::Immediate(
                json_err_resp(Value::Null, &format!("Invalid daemon request: {e}"), 2),
                false,
            ),
        };

        match outcome {
            DispatchOutcome::Immediate(resp, should_shutdown) => {
                last_activity_ms
                    .store(start_instant.elapsed().as_millis() as u64, Ordering::Relaxed);
                write_frame(resp);
                if should_shutdown || stop.load(Ordering::Acquire) {
                    break;
                }
            }
            DispatchOutcome::Deferred => {
                last_activity_ms
                    .store(start_instant.elapsed().as_millis() as u64, Ordering::Relaxed);
            }
        }
    }

    stop.store(true, Ordering::Relaxed);
    daemon.cancel_all_jobs(1000);
    runtime_log::log_entry(
        "info",
        "daemon",
        "shutdown",
        None,
        Some(runtime_log::uptime_ms()),
        None,
        "paperforge-daemon stopped cleanly",
        None,
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;
    use std::fs;

    #[test]
    fn native_config_init_set_list_and_fts_search_work_without_python() {
        let tmp = env::temp_dir().join(format!("pf_rust_daemon_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let daemon = NativeControlDaemon::new(None, None);

        // 1. config init --json
        let (r_init, _) = execute_request(
            &daemon,
            &json!({
                "id": 1,
                "vault": tmp.to_string_lossy(),
                "argv": ["config", "init", "--json"],
            }),
        );
        assert_eq!(r_init["exit_code"], 0);
        let init_env: Value = serde_json::from_str(r_init["stdout"].as_str().unwrap()).unwrap();
        assert_eq!(init_env["ok"], true);

        // 2. config set system_dir .paperforge --json
        let (r_set, _) = execute_request(
            &daemon,
            &json!({
                "id": 2,
                "vault": tmp.to_string_lossy(),
                "argv": ["config", "set", "system_dir", ".paperforge", "--json"],
            }),
        );
        assert_eq!(r_set["exit_code"], 0);

        // 3. Create SQLite FTS5 paperforge.db and run native `search --json` + `base-snapshot --json`
        let idx_dir = tmp.join(".paperforge").join("indexes");
        fs::create_dir_all(&idx_dir).unwrap();
        fs::write(
            idx_dir.join("formal-library.json"),
            serde_json::to_vec(&json!({
                "version": 1,
                "items": [{
                    "zotero_key": "RUST0001",
                    "title": "Cartilage Hydrogel Regeneration",
                    "first_author": "Lin",
                    "year": "2026",
                    "domain": "Ortho",
                    "has_pdf": true,
                    "ocr_status": "done"
                }]
            }))
            .unwrap(),
        )
        .unwrap();

        let conn = Connection::open(idx_dir.join("paperforge.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE papers (
                zotero_key TEXT PRIMARY KEY,
                citation_key TEXT,
                title TEXT,
                year INTEGER,
                doi TEXT,
                first_author TEXT,
                journal TEXT,
                domain TEXT,
                lifecycle TEXT,
                ocr_status TEXT,
                deep_reading_status TEXT,
                next_step TEXT,
                abstract TEXT
            );
            CREATE TABLE body_units (paper_id TEXT, indexable INTEGER);
            CREATE VIRTUAL TABLE paper_fts USING fts5(title, abstract, domain, content='papers', content_rowid='rowid');
            INSERT INTO papers VALUES ('RUST0001','lin2026','Cartilage Hydrogel Regeneration',2026,'10.1000/1','Lin','Nature','Ortho','ocr_ready','done','pending','analyze','Injectable hydrogel scaffold');
            INSERT INTO paper_fts(rowid, title, abstract, domain) SELECT rowid, title, abstract, domain FROM papers;",
        )
        .unwrap();
        drop(conn);

        let (r_search, _) = execute_request(
            &daemon,
            &json!({
                "id": 3,
                "vault": tmp.to_string_lossy(),
                "argv": ["search", "Hydrogel", "--json"],
            }),
        );
        assert_eq!(r_search["exit_code"], 0);
        let s_env: Value = serde_json::from_str(r_search["stdout"].as_str().unwrap()).unwrap();
        assert_eq!(s_env["data"]["count"], 1);
        assert_eq!(s_env["data"]["matches"][0]["zotero_key"], "RUST0001");

        let (r_snap, _) = execute_request(
            &daemon,
            &json!({
                "id": 4,
                "vault": tmp.to_string_lossy(),
                "argv": ["memory-card", "base-snapshot", "--json"],
            }),
        );
        assert_eq!(r_snap["exit_code"], 0);
        let snap_env: Value = serde_json::from_str(r_snap["stdout"].as_str().unwrap()).unwrap();
        assert_eq!(snap_env["data"]["rows"]["RUST0001"]["title"], "Cartilage Hydrogel Regeneration");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn embed_auto_rpc_reports_truthful_pause_and_resume_state() {
        let tmp = env::temp_dir().join(format!("pf_embed_rpc_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(tmp.join(".paperforge").join("indexes")).unwrap();
        fs::write(
            tmp.join("paperforge.json"),
            r#"{"schema_version":2,"vault_config":{"system_dir":".paperforge"},"local_embedding_enabled":false,"vector_db_provider_type":"openai_sdk"}"#,
        )
        .unwrap();

        let daemon = NativeControlDaemon::new(None, None);

        // pause_auto -> paused truth reflected in the payload
        let (r_pause, _) = execute_request(
            &daemon,
            &json!({
                "id": 1,
                "op": "embed.pause_auto",
                "vault": tmp.to_string_lossy(),
            }),
        );
        assert_eq!(r_pause["exit_code"], 0);
        let pause_env: Value = serde_json::from_str(r_pause["stdout"].as_str().unwrap()).unwrap();
        assert_eq!(pause_env["paused"], json!(true));
        assert_eq!(pause_env["cancelled"], json!(0));

        // resume_auto while local embedding is disabled -> not started, still paused
        let (r_resume, _) = execute_request(
            &daemon,
            &json!({
                "id": 2,
                "op": "embed.resume_auto",
                "vault": tmp.to_string_lossy(),
            }),
        );
        assert_eq!(r_resume["exit_code"], 0);
        let resume_env: Value = serde_json::from_str(r_resume["stdout"].as_str().unwrap()).unwrap();
        assert_eq!(resume_env["started"], json!(false));
        assert_eq!(resume_env["paused"], json!(true));
        assert_eq!(resume_env["reason"], json!("local_embedding_disabled"));

        // retry_auto keeps the same truth contract
        let (r_retry, _) = execute_request(
            &daemon,
            &json!({
                "id": 3,
                "op": "embed.retry_auto",
                "vault": tmp.to_string_lossy(),
            }),
        );
        assert_eq!(r_retry["exit_code"], 0);
        let retry_env: Value = serde_json::from_str(r_retry["stdout"].as_str().unwrap()).unwrap();
        assert_eq!(retry_env["started"], json!(false));
        assert_eq!(retry_env["retried"], json!(false));
        assert_eq!(retry_env["paused"], json!(true));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn config_set_local_embedding_enable_clears_pause_and_disable_persists_it() {
        let tmp = env::temp_dir().join(format!("pf_embed_cfg_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(tmp.join(".paperforge").join("indexes")).unwrap();
        fs::write(
            tmp.join("paperforge.json"),
            r#"{"schema_version":2,"vault_config":{"system_dir":".paperforge"},"local_embedding_enabled":false,"vector_db_provider_type":"onnx_local"}"#,
        )
        .unwrap();

        let daemon = NativeControlDaemon::new(None, None);

        // Disable persists the pause.
        let (r_disable, _) = execute_request(
            &daemon,
            &json!({
                "id": 1,
                "vault": tmp.to_string_lossy(),
                "argv": ["config", "set", "local_embedding_enabled", "false", "--json"],
            }),
        );
        assert_eq!(r_disable["exit_code"], 0);
        assert!(daemon.is_auto_embed_paused(&tmp));

        // An unrelated config key must not clear the persisted pause.
        let (r_other, _) = execute_request(
            &daemon,
            &json!({
                "id": 2,
                "vault": tmp.to_string_lossy(),
                "argv": ["config", "set", "system_dir", ".paperforge", "--json"],
            }),
        );
        assert_eq!(r_other["exit_code"], 0);
        assert!(daemon.is_auto_embed_paused(&tmp));

        // Explicit enable clears it.
        let (r_enable, _) = execute_request(
            &daemon,
            &json!({
                "id": 3,
                "vault": tmp.to_string_lossy(),
                "argv": ["config", "set", "local_embedding_enabled", "true", "--json"],
            }),
        );
        assert_eq!(r_enable["exit_code"], 0);
        assert!(!daemon.is_auto_embed_paused(&tmp));

        // Provider switch without a chosen model must not start work.
        let (r_provider, _) = execute_request(
            &daemon,
            &json!({
                "id": 4,
                "vault": tmp.to_string_lossy(),
                "argv": ["config", "set", "vector_db_provider_type", "onnx_local", "--json"],
            }),
        );
        assert_eq!(r_provider["exit_code"], 0);
        assert!(!daemon.has_active_jobs());
        assert!(!daemon.is_auto_embed_paused(&tmp));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn native_zotero_detect_reads_sqlite_collections_without_python() {
        let tmp = env::temp_dir().join(format!("pf_zot_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let zdb = tmp.join("zotero.sqlite");
        let conn = Connection::open(&zdb).unwrap();
        conn.execute_batch(
            "CREATE TABLE itemTypes (itemTypeID INTEGER PRIMARY KEY, typeName TEXT);
             CREATE TABLE items (itemID INTEGER PRIMARY KEY, itemTypeID INTEGER, key TEXT);
             CREATE TABLE deletedItems (itemID INTEGER PRIMARY KEY);
             CREATE TABLE collections (collectionID INTEGER PRIMARY KEY, collectionName TEXT, parentCollectionID INTEGER, key TEXT);
             CREATE TABLE collectionItems (collectionID INTEGER, itemID INTEGER);
             INSERT INTO itemTypes VALUES (1, 'journalArticle'), (2, 'attachment');
             INSERT INTO items VALUES (1, 1, 'ABC12345'), (2, 2, 'ATT99999');
             INSERT INTO collections VALUES (10, 'Cartilage', NULL, 'CROOT1'), (11, 'InVivo', 10, 'CSUB01');
             INSERT INTO collectionItems VALUES (11, 1);",
        )
        .unwrap();
        drop(conn);

        let daemon = NativeControlDaemon::new(None, None);
        let (resp, _) = execute_request(
            &daemon,
            &json!({
                "id": 9,
                "argv": ["zotero", "detect", "--path", tmp.to_string_lossy(), "--json"],
            }),
        );
        assert_eq!(resp["exit_code"], 0);
        let env: Value = serde_json::from_str(resp["stdout"].as_str().unwrap()).unwrap();
        assert_eq!(env["ok"], true);
        assert_eq!(env["data"]["found"], true);
        assert_eq!(env["data"]["total_papers"], 1);
        assert_eq!(env["data"]["collections"].as_array().unwrap().len(), 2);
        assert_eq!(env["data"]["collections"][1]["path"], "Cartilage/InVivo");
        assert_eq!(env["data"]["collections"][0]["item_count"], 1);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn job_fsm_blocks_illegal_terminal_transitions_and_utf8_stderr_never_panics() {
        use supervisor::{append_stderr_tail, infer_kind_and_scope, JobRecord, JobStatus};

        let mut rec = JobRecord {
            job_id: "job_1".into(),
            trace_id: "tr_1".into(),
            vault: "/v".into(),
            kind: "ocr".into(),
            scope_key: "keys:K1".into(),
            source: "stream".into(),
            stream_id: Some("st_1".into()),
            status: JobStatus::Queued,
            current: 0,
            total: 0,
            progress_pct: None,
            phase: String::new(),
            item_id: String::new(),
            priority_key: None,
            started_at: 1.0,
            finished_at: None,
            exit_code: None,
            error: String::new(),
            stderr_tail: String::new(),
            pid: None,
            child: None,
            cancel_flag: None,
            runtime_child_pid: None,
            plan_token_digest: None,
        };
        assert!(rec.transition(JobStatus::Running).is_ok());
        assert!(rec.transition(JobStatus::Cancelling).is_ok());
        assert!(rec.transition(JobStatus::Cancelled).is_ok());
        // Terminal states must be immutable
        assert!(rec.transition(JobStatus::Running).is_err());
        assert!(rec.transition(JobStatus::Succeeded).is_err());
        assert!(rec.transition(JobStatus::Failed).is_err());
        assert_eq!(rec.status, JobStatus::Cancelled);

        // UTF-8 multi-byte stderr truncation must never panic on char boundary
        let mut buf = String::new();
        for _ in 0..40 {
            append_stderr_tail(&mut buf, "中文错误日志——测试截断边界！", 64);
        }
        assert!(buf.len() <= 64);
        assert!(buf.is_char_boundary(0));

        // Concise stderr summary strips Python traceback frames and keeps the real error
        let tb = "Traceback (most recent call last):\n  File \"cli.py\", line 12, in main\n    run()\nRuntimeError: ZOTERO_DB_UNREADABLE\n";
        assert_eq!(
            supervisor::summarize_stderr_line(tb, 1),
            "RuntimeError: ZOTERO_DB_UNREADABLE"
        );
        assert_eq!(supervisor::summarize_stderr_line("   \n ", 2), "exit code 2");

        // Scope key distinguishes individual paper jobs from vault-wide jobs
        let (k1, s1) = infer_kind_and_scope(
            &["action".into(), "run".into(), "ocr.run".into(), "--keys".into(), "A1".into()],
            None,
            None,
        );
        let (k2, s2) = infer_kind_and_scope(
            &["action".into(), "run".into(), "ocr.run".into(), "--keys".into(), "B2".into()],
            None,
            None,
        );
        assert_eq!(k1, "ocr");
        assert_eq!(k2, "ocr");
        assert_ne!(s1, s2);
    }

    #[test]
    fn base_snapshot_prefers_sqlite_ssot_over_stale_legacy_json() {
        let tmp = env::temp_dir().join(format!("pf_ssot_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let idx = tmp.join(".paperforge").join("indexes");
        fs::create_dir_all(&idx).unwrap();

        // Stale legacy JSON claims pending & old title
        fs::write(
            idx.join("formal-library.json"),
            serde_json::to_string(&json!({
                "items": [{
                    "zotero_key": "SSOT01",
                    "title": "Stale JSON Title",
                    "ocr_status": "pending",
                    "deep_reading_status": "pending",
                    "impact_factor": "12.5",
                    "has_pdf": true
                }]
            }))
            .unwrap(),
        )
        .unwrap();

        // Authoritative SQLite has done + fresh title AND a second paper missing from JSON
        let conn = Connection::open(idx.join("paperforge.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE papers (
                zotero_key TEXT PRIMARY KEY,
                title TEXT,
                first_author TEXT,
                year INTEGER,
                journal TEXT,
                domain TEXT,
                ocr_status TEXT,
                deep_reading_status TEXT
            );
            INSERT INTO papers VALUES ('SSOT01', 'SQLite Authoritative Title', 'Lin', 2026, 'Nature', 'Ortho', 'done', 'done');
            INSERT INTO papers VALUES ('SSOT02', 'SQLite Only Paper', 'Chen', 2025, 'Science', 'Neuro', 'done', 'pending');",
        )
        .unwrap();
        drop(conn);

        let daemon = NativeControlDaemon::new(None, None);
        let (resp, _) = execute_request(
            &daemon,
            &json!({
                "id": 10,
                "vault": tmp.to_string_lossy(),
                "argv": ["memory-card", "base-snapshot", "--json"],
            }),
        );
        assert_eq!(resp["exit_code"], 0);
        let env: Value = serde_json::from_str(resp["stdout"].as_str().unwrap()).unwrap();
        assert_eq!(env["data"]["state_authority"], "sqlite");
        assert_eq!(env["data"]["rows"]["SSOT01"]["ocr_status"], "done");
        assert_eq!(env["data"]["rows"]["SSOT01"]["deep_reading_status"], "done");
        assert_eq!(env["data"]["rows"]["SSOT01"]["title"], "SQLite Authoritative Title");
        // Display-only supplement still preserved from JSON
        assert_eq!(env["data"]["rows"]["SSOT01"]["impact_factor"], "12.5");
        assert_eq!(env["data"]["rows"]["SSOT01"]["has_pdf"], true);
        // SQLite-only paper is returned even when absent from formal-library.json
        assert_eq!(env["data"]["rows"]["SSOT02"]["title"], "SQLite Only Paper");
        assert_eq!(env["data"]["rows"]["SSOT02"]["ocr_status"], "done");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn base_snapshot_sqlite_only_preserves_pdf_flags_and_collections() {
        let tmp = env::temp_dir().join(format!("pf_ssot_pdf_flags_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let idx = tmp.join(".paperforge").join("indexes");
        fs::create_dir_all(&idx).unwrap();

        // NO formal-library.json at all! SQLite alone must supply has_pdf, do_ocr, analyze, collections.
        let conn = Connection::open(idx.join("paperforge.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE papers (
                zotero_key TEXT PRIMARY KEY,
                title TEXT,
                has_pdf INTEGER,
                do_ocr INTEGER,
                analyze INTEGER,
                collections_json TEXT,
                ocr_status TEXT
            );
            INSERT INTO papers VALUES (
                'ONLYDB1',
                'Pure SQLite Paper',
                1,
                1,
                0,
                '[\"Ortho/ACL\", \"Biomechanics\"]',
                'done'
            );",
        )
        .unwrap();
        drop(conn);

        let daemon = NativeControlDaemon::new(None, None);
        let (resp, _) = execute_request(
            &daemon,
            &json!({
                "id": 11,
                "vault": tmp.to_string_lossy(),
                "argv": ["memory-card", "base-snapshot", "--json"],
            }),
        );
        assert_eq!(resp["exit_code"], 0);
        let env: Value = serde_json::from_str(resp["stdout"].as_str().unwrap()).unwrap();
        assert_eq!(env["data"]["state_authority"], "sqlite");
        let row = &env["data"]["rows"]["ONLYDB1"];
        assert_eq!(row["has_pdf"], true);
        assert_eq!(row["do_ocr"], true);
        assert_eq!(row["analyze"], false);
        assert_eq!(row["collections"], json!(["Ortho/ACL", "Biomechanics"]));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn base_snapshot_does_not_resurrect_stale_json_only_deleted_papers() {
        let tmp = env::temp_dir().join(format!("pf_ssot_deleted_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let idx = tmp.join(".paperforge").join("indexes");
        fs::create_dir_all(&idx).unwrap();

        fs::write(
            idx.join("formal-library.json"),
            serde_json::to_string(&json!({
                "items": [
                    { "zotero_key": "ALIVE01", "title": "Alive Paper" },
                    { "zotero_key": "DELETED99", "title": "Deleted Ghost Paper" }
                ]
            }))
            .unwrap(),
        )
        .unwrap();

        let conn = Connection::open(idx.join("paperforge.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE papers (zotero_key TEXT PRIMARY KEY, title TEXT, ocr_status TEXT);
            INSERT INTO papers VALUES ('ALIVE01', 'Alive Paper SQLite', 'done');",
        )
        .unwrap();
        drop(conn);

        let daemon = NativeControlDaemon::new(None, None);
        let (resp, _) = execute_request(
            &daemon,
            &json!({
                "id": 12,
                "vault": tmp.to_string_lossy(),
                "argv": ["memory-card", "base-snapshot", "--json"],
            }),
        );
        assert_eq!(resp["exit_code"], 0);
        let env: Value = serde_json::from_str(resp["stdout"].as_str().unwrap()).unwrap();
        assert_eq!(env["data"]["state_authority"], "sqlite");
        let rows = env["data"]["rows"].as_object().unwrap();
        assert!(rows.contains_key("ALIVE01"));
        assert!(!rows.contains_key("DELETED99"), "Deleted paper must never resurrect from stale JSON");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn base_snapshot_empty_sqlite_table_does_not_fallback_to_stale_json() {
        let tmp = env::temp_dir().join(format!("pf_ssot_empty_db_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let idx = tmp.join(".paperforge").join("indexes");
        fs::create_dir_all(&idx).unwrap();

        fs::write(
            idx.join("formal-library.json"),
            serde_json::to_string(&json!({
                "items": [
                    { "zotero_key": "GHOST01", "title": "Old Deleted Paper 1" },
                    { "zotero_key": "GHOST02", "title": "Old Deleted Paper 2" }
                ]
            }))
            .unwrap(),
        )
        .unwrap();

        // Legitimately empty SQLite `papers` table (0 rows)
        let conn = Connection::open(idx.join("paperforge.db")).unwrap();
        conn.execute_batch("CREATE TABLE papers (zotero_key TEXT PRIMARY KEY, title TEXT, ocr_status TEXT);")
            .unwrap();
        drop(conn);

        let daemon = NativeControlDaemon::new(None, None);
        let (resp, _) = execute_request(
            &daemon,
            &json!({
                "id": 14,
                "vault": tmp.to_string_lossy(),
                "argv": ["memory-card", "base-snapshot", "--json"],
            }),
        );
        assert_eq!(resp["exit_code"], 0);
        let env: Value = serde_json::from_str(resp["stdout"].as_str().unwrap()).unwrap();
        assert_eq!(env["data"]["state_authority"], "sqlite");
        assert!(
            env["data"]["rows"].as_object().unwrap().is_empty(),
            "Empty authoritative SQLite table must not fall back to stale formal-library.json"
        );

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn base_snapshot_uses_workspace_registry_when_papers_unbuilt_before_memory_build() {
        let tmp = env::temp_dir().join(format!("pf_ssot_ws_reg_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let idx = tmp.join(".paperforge").join("indexes");
        fs::create_dir_all(&idx).unwrap();

        fs::write(
            idx.join("formal-library.json"),
            serde_json::to_string(&json!({
                "items": [
                    { "zotero_key": "LIVE01", "title": "Synced Paper", "domain": "Sports", "has_pdf": true },
                    { "zotero_key": "ORPHAN99", "title": "Deleted Paper", "domain": "Sports", "has_pdf": true }
                ]
            }))
            .unwrap(),
        )
        .unwrap();

        let conn = Connection::open(idx.join("paperforge.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE papers (zotero_key TEXT PRIMARY KEY, title TEXT, has_pdf INTEGER, ocr_status TEXT);
             CREATE TABLE workspace_registry (zotero_key TEXT PRIMARY KEY, main_note_relpath TEXT, domain TEXT, title TEXT);
             INSERT INTO workspace_registry VALUES ('LIVE01', 'Resources/Literature/Sports/LIVE01.md', 'Sports', 'Synced Paper');",
        )
        .unwrap();
        drop(conn);

        let daemon = NativeControlDaemon::new(None, None);
        let (resp, _) = execute_request(
            &daemon,
            &json!({
                "id": 15,
                "vault": tmp.to_string_lossy(),
                "argv": ["memory-card", "base-snapshot", "--json"],
            }),
        );
        assert_eq!(resp["exit_code"], 0);
        let env: Value = serde_json::from_str(resp["stdout"].as_str().unwrap()).unwrap();
        assert_eq!(env["data"]["state_authority"], "sqlite");
        let rows = env["data"]["rows"].as_object().unwrap();
        assert!(rows.contains_key("LIVE01"));
        assert_eq!(rows["LIVE01"]["has_pdf"], true);
        assert!(!rows.contains_key("ORPHAN99"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn base_snapshot_prefers_existing_formal_library_note_over_stale_workspace_registry() {
        let tmp = env::temp_dir().join(format!("pf_ssot_stale_ws_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let idx = tmp.join(".paperforge").join("indexes");
        fs::create_dir_all(&idx).unwrap();

        let real_rel = "Resources/Literature/Ortho/GK0001 - Paper/GK0001.md";
        let real_abs = tmp.join(real_rel);
        fs::create_dir_all(real_abs.parent().unwrap()).unwrap();
        fs::write(&real_abs, "---\ntitle: Ortho Paper\n---\n\n# Ortho Paper\n").unwrap();

        fs::write(
            idx.join("formal-library.json"),
            serde_json::to_string(&json!({
                "items": [
                    {
                        "zotero_key": "GK0001",
                        "title": "Ortho Paper",
                        "domain": "Ortho",
                        "has_pdf": true,
                        "main_note_path": real_rel
                    }
                ]
            }))
            .unwrap(),
        )
        .unwrap();

        let conn = Connection::open(idx.join("paperforge.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE papers (zotero_key TEXT PRIMARY KEY, title TEXT, has_pdf INTEGER, ocr_status TEXT);
             CREATE TABLE workspace_registry (zotero_key TEXT PRIMARY KEY, main_note_relpath TEXT, domain TEXT, title TEXT);
             INSERT INTO workspace_registry VALUES ('GK0001', 'Resources/Literature/Literature/GK0001 - Paper/GK0001.md', 'Literature', 'GK0001');",
        )
        .unwrap();
        drop(conn);

        let daemon = NativeControlDaemon::new(None, None);
        let (resp, _) = execute_request(
            &daemon,
            &json!({
                "id": 16,
                "vault": tmp.to_string_lossy(),
                "argv": ["memory-card", "base-snapshot", "--json"],
            }),
        );
        assert_eq!(resp["exit_code"], 0);
        let env: Value = serde_json::from_str(resp["stdout"].as_str().unwrap()).unwrap();
        let row = &env["data"]["rows"]["GK0001"];
        assert_eq!(row["main_note_path"], real_rel);
        assert_eq!(row["domain"], "Ortho");
        assert_eq!(row["title"], "Ortho Paper");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn engine_resolve_key_falls_back_to_sqlite_beyond_2048_cache_limit() {
        let tmp = env::temp_dir().join(format!("pf_resolve_2048_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let idx = tmp.join(".paperforge").join("indexes");
        fs::create_dir_all(&idx).unwrap();

        let mut conn = Connection::open(idx.join("paperforge.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE workspace_registry (zotero_key TEXT PRIMARY KEY, workspace_relpath TEXT);
             CREATE TABLE ocr_catalog (zotero_key TEXT PRIMARY KEY, salvage_action TEXT);",
        )
        .unwrap();
        {
            let tx = conn.transaction().unwrap();
            for i in 0..2105 {
                let k = format!("KEY{i:04}");
                let rel = format!("Literature/Domain/{k}");
                tx.execute(
                    "INSERT INTO workspace_registry (zotero_key, workspace_relpath) VALUES (?1, ?2)",
                    rusqlite::params![k, rel],
                )
                .unwrap();
            }
            tx.commit().unwrap();
        }
        drop(conn);

        let daemon = NativeControlDaemon::new(None, None);
        // Verify bounded in-memory cache stays capped at <= 2048
        let status = daemon.get_or_refresh_vault(&tmp);
        assert_eq!(status.workspace_map.len(), 2048);

        // Verify key #2104 (outside 2048 in-memory cache) still resolves via SQLite fallback!
        let (resp, _) = execute_request(
            &daemon,
            &json!({
                "id": 13,
                "op": "engine.resolve_key",
                "vault": tmp.to_string_lossy(),
                "key": "KEY2104",
            }),
        );
        assert_eq!(resp["exit_code"], 0);
        let body: Value = serde_json::from_str(resp["stdout"].as_str().unwrap()).unwrap();
        assert_eq!(body["workspace_relpath"], "Literature/Domain/KEY2104");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn agent_brief_and_mcp_server_and_installer_work_end_to_end() {
        use std::io::Cursor;

        let tmp = env::temp_dir().join(format!("pf_mcp_e2e_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let daemon = NativeControlDaemon::new(None, None);
        let _ = execute_request(
            &daemon,
            &json!({ "id": 1, "vault": tmp.to_string_lossy(), "argv": ["config", "init", "--json"] }),
        );
        let _ = execute_request(
            &daemon,
            &json!({ "id": 2, "vault": tmp.to_string_lossy(), "argv": ["config", "set", "system_dir", ".paperforge", "--json"] }),
        );

        let pf = tmp.join(".paperforge");
        let idx = pf.join("indexes");
        fs::create_dir_all(&idx).unwrap();
        fs::create_dir_all(pf.join("logs")).unwrap();
        fs::create_dir_all(pf.join("ocr").join("MCP001")).unwrap();
        fs::write(pf.join("ocr").join("MCP001").join("fulltext.md"), "Body text").unwrap();

        let conn = Connection::open(idx.join("paperforge.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE papers (
                zotero_key TEXT PRIMARY KEY,
                citation_key TEXT,
                title TEXT,
                year INTEGER,
                doi TEXT,
                first_author TEXT,
                journal TEXT,
                domain TEXT,
                collection_path TEXT,
                collections_json TEXT,
                has_pdf INTEGER,
                do_ocr INTEGER,
                analyze INTEGER,
                lifecycle TEXT,
                ocr_status TEXT,
                deep_reading_status TEXT,
                main_note_path TEXT,
                abstract TEXT
            );
            CREATE TABLE body_units (paper_id TEXT, indexable INTEGER);
            CREATE TABLE paper_annotations (ann_id TEXT PRIMARY KEY, paper_id TEXT, intent TEXT, author TEXT, lens TEXT);
            CREATE TABLE paper_memory_cards (zotero_key TEXT, facet TEXT, updated_at TEXT);
            CREATE VIRTUAL TABLE paper_fts USING fts5(title, abstract, domain, content='papers', content_rowid='rowid');
            INSERT INTO papers VALUES ('MCP001','lin2026mcp','PEMF Regeneration Study',2026,'10.1000/mcp','Lin','Nature','Ortho','Ortho/PEMF','[\"Ortho/PEMF\"]',1,1,1,'fulltext_ready','done','pending','Resources/Literature/Ortho/MCP001.md','Pulsed electromagnetic field study');
            INSERT INTO papers VALUES ('MCP002','chen2025','Failed OCR Paper',2025,'10.1000/f','Chen','Science','Ortho','Ortho/Cartilage','[\"Ortho/Cartilage\"]',1,1,0,'pdf_ready','failed','pending','Resources/Literature/Ortho/MCP002.md','Cartilage repair');
            INSERT INTO paper_fts(rowid, title, abstract, domain) SELECT rowid, title, abstract, domain FROM papers;
            INSERT INTO paper_annotations VALUES ('ann1','MCP001','question','user','');
            INSERT INTO paper_annotations VALUES ('ann2','MCP001','evidence','agent','skeleton');
            INSERT INTO paper_memory_cards VALUES ('MCP001','idea_logic','2026-11-26T00:00:00Z');",
        )
        .unwrap();
        drop(conn);

        // Live daemon heartbeat with current PID + dead PID negative check
        fs::write(
            idx.join(".daemon-state.json"),
            serde_json::to_string(&json!({
                "pid": std::process::id(),
                "active_jobs": [{ "kind": "ocr", "status": "running", "current": 1, "total": 3, "item_id": "MCP002" }],
                "exclusive_barrier": null,
                "recent_notices": []
            }))
            .unwrap(),
        )
        .unwrap();

        // 1. agent-brief with single-paper enrichment
        let brief = build_agent_brief(&tmp, Some("MCP001"));
        assert_eq!(brief["ok"], true);
        assert_eq!(brief["data"]["library"]["paper_count"], 2);
        assert_eq!(brief["data"]["library"]["ocr_failed_count"], 1);
        assert_eq!(brief["data"]["runtime"]["daemon_alive"], true);
        assert_eq!(brief["data"]["paper"]["user_question_count"], 1);
        assert_eq!(brief["data"]["paper"]["agent_lenses"], json!(["skeleton"]));
        assert!(brief["data"]["capabilities"]["blocked_actions"]["ocr"].is_string());
        let hint_codes: Vec<&str> = brief["data"]["hints"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|h| h.get("code").and_then(|v| v.as_str()))
            .collect();
        assert!(hint_codes.contains(&"job.ocr.running"));
        assert!(hint_codes.contains(&"paper.has_user_questions"));

        // 2. MCP initialize -> tools/list (exact 11) -> tools/call
        let init_resp = mcp::process_mcp_message(
            &daemon,
            Some(&tmp),
            &json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2025-03-26" } }),
        )
        .unwrap();
        assert_eq!(init_resp["result"]["protocolVersion"], "2025-03-26");
        assert_eq!(init_resp["result"]["serverInfo"]["name"], "paperforge");
        assert!(init_resp["result"]["instructions"]
            .as_str()
            .unwrap()
            .contains("paperforge_brief"));
        assert_eq!(
            init_resp["result"]["capabilities"]["prompts"]["listChanged"],
            false
        );

        let notif_resp = mcp::process_mcp_message(
            &daemon,
            Some(&tmp),
            &json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
        );
        assert!(notif_resp.is_none());

        let tools_resp = mcp::process_mcp_message(
            &daemon,
            Some(&tmp),
            &json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }),
        )
        .unwrap();
        assert_eq!(tools_resp["result"]["tools"].as_array().unwrap().len(), 16);

        let lib_resp = mcp::process_mcp_message(
            &daemon,
            Some(&tmp),
            &json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {
                    "name": "paperforge_library_query",
                    "arguments": { "ocr_status": "failed", "limit": 10 }
                }
            }),
        )
        .unwrap();
        assert_eq!(lib_resp["result"]["isError"], false);
        let lib_text = lib_resp["result"]["content"][0]["text"].as_str().unwrap();
        let lib_json: Value = serde_json::from_str(lib_text).unwrap();
        assert_eq!(lib_json["data"]["total_matched"], 1);
        assert_eq!(lib_json["data"]["items"][0]["zotero_key"], "MCP002");

        // 3. Content-Length framing roundtrip
        let sample = json!({ "jsonrpc": "2.0", "id": 9, "method": "ping" }).to_string();
        let framed = format!("Content-Length: {}\r\n\r\n{}", sample.len(), sample);
        let mut cur = Cursor::new(framed.into_bytes());
        let (decoded, mode) = mcp::read_next_mcp_message(&mut cur).unwrap().unwrap();
        assert_eq!(mode, mcp::FramingMode::ContentLength);
        assert_eq!(decoded["method"], "ping");

        // 4. mcp-install preserves unrelated servers & refuses corrupt JSON
        let fake_bin = tmp.join(if cfg!(windows) { "paperforge-daemon.exe" } else { "paperforge-daemon" });
        fs::write(&fake_bin, b"bin").unwrap();
        fs::write(
            tmp.join(".mcp.json"),
            serde_json::to_string_pretty(&json!({ "mcpServers": { "other": { "command": "x" } }, "custom": 42 })).unwrap(),
        )
        .unwrap();
        let (rc, inst) = handle_mcp_install(&tmp, "claude", Some(&fake_bin));
        assert_eq!(rc, 0);
        assert_eq!(inst["data"]["created_new"], false);
        let merged: Value = serde_json::from_str(&fs::read_to_string(tmp.join(".mcp.json")).unwrap()).unwrap();
        assert_eq!(merged["custom"], 42);
        assert_eq!(merged["mcpServers"]["other"]["command"], "x");
        assert!(merged["mcpServers"]["paperforge"]["args"].as_array().unwrap().contains(&json!("--mcp")));

        let chk = mcp::handle_mcp_check(&tmp, "claude");
        assert_eq!(chk["data"]["mcp_configured"], true);
        assert_eq!(chk["data"]["mcp_binary_valid"], true);

        // Corrupt JSON guard
        fs::write(tmp.join(".cursor").join("mcp.json").parent().unwrap().join("temp_ignored"), b"").ok();
        fs::create_dir_all(tmp.join(".cursor")).unwrap();
        fs::write(tmp.join(".cursor").join("mcp.json"), "{ invalid json").unwrap();
        let (rc_bad, bad_out) = handle_mcp_install(&tmp, "cursor", Some(&fake_bin));
        assert_eq!(rc_bad, 1);
        assert_eq!(bad_out["ok"], false);
        assert_eq!(fs::read_to_string(tmp.join(".cursor").join("mcp.json")).unwrap(), "{ invalid json");

        // Re-exec version guard prevents downgrading a newer shim to an older cached binary
        assert!(!mcp::is_meta_tag_compatible_for_reexec("2.0.3", "2.0.6"));
        assert!(!mcp::is_meta_tag_compatible_for_reexec("2.0.6-rc.1", "2.0.6"));
        assert!(mcp::is_meta_tag_compatible_for_reexec("2.0.6", "2.0.6-rc.1"));
        assert!(mcp::is_meta_tag_compatible_for_reexec("2.0.6", "2.0.6"));
        assert!(mcp::is_meta_tag_compatible_for_reexec("v2.0.7", "2.0.6"));

        // Self-onboarding prompt, external TOML/skill check + register + probe-mcp + skill-sync-all
        let onb = handle_agent_onboarding(&tmp, "zh", Some(&fake_bin));
        assert_eq!(onb["ok"], true);
        let prompt = onb["data"]["prompt"].as_str().unwrap();
        assert!(prompt.contains("mcp-check") && prompt.contains("--probe-mcp"));

        let ext_root = tmp.join("external_agent_home");
        let hub_dir = ext_root.join("hub_paperforge");
        let copy_skill = ext_root.join("agent_copy").join("skills").join("paperforge");
        let custom_skill = ext_root.join("agent_custom").join("skills").join("paperforge");
        fs::create_dir_all(&hub_dir).unwrap();
        fs::write(hub_dir.join("SKILL.md"), "---\nname: paperforge\n---\nv1\r\n").unwrap();
        fs::create_dir_all(&copy_skill).unwrap();
        fs::write(copy_skill.join("SKILL.md"), "---\nname: paperforge\n---\nv1\n").unwrap();
        fs::create_dir_all(&custom_skill).unwrap();
        fs::write(custom_skill.join("SKILL.md"), "# User Customized\n").unwrap();
        // Digest parity across CRLF vs LF
        assert_eq!(
            mcp::skill_tree_digest(&hub_dir),
            mcp::skill_tree_digest(&copy_skill)
        );

        let codex_toml = ext_root.join("codex_config.toml");
        fs::write(
            &codex_toml,
            format!(
                "[mcp_servers.paperforge]\ncommand = \"{}\"\nargs = [\"--mcp\", \"--vault\", \"{}\"]\n",
                fake_bin.to_string_lossy().replace('\\', "\\\\"),
                tmp.to_string_lossy().replace('\\', "\\\\")
            ),
        )
        .unwrap();
        let reg_file = ext_root.join("agent-installs.json");
        // Dummy non-executable fake_bin -> probe_mcp must report false (never mask broken binary)
        let chk_ext = handle_mcp_check_with_options(
            &tmp,
            "codex",
            Some(&copy_skill),
            Some(&codex_toml),
            true,
            true,
            Some(&reg_file),
        );
        assert_eq!(chk_ext["data"]["config_format"], "toml");
        assert_eq!(chk_ext["data"]["mcp_configured"], true);
        assert_eq!(chk_ext["data"]["mcp_args_ok"], true);
        assert_eq!(chk_ext["data"]["mcp_binary_valid"], true);
        assert_eq!(chk_ext["data"]["mcp_handshake_ok"], false);
        assert_eq!(chk_ext["data"]["registered"], true);

        // Register unmodified copy & customized copy with v1 hub digest in isolated test registry
        let v1_digest = mcp::skill_tree_digest(&hub_dir).unwrap();
        let reg_raw: Value = serde_json::from_str(&fs::read_to_string(&reg_file).unwrap()).unwrap();
        let mut installs: Vec<Value> = reg_raw["installs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| {
                let mut obj = entry.as_object().cloned().unwrap();
                obj.insert("last_synced_digest".into(), json!(v1_digest));
                Value::Object(obj)
            })
            .collect();
        installs.push(json!({
            "skill_dir": custom_skill.to_string_lossy(),
            "link_mode": "copy",
            "last_synced_digest": v1_digest,
        }));
        fs::write(
            &reg_file,
            serde_json::to_string_pretty(&json!({ "schema_version": 1, "installs": installs })).unwrap(),
        )
        .unwrap();

        // Update hub -> sync-all updates unmodified copy and preserves customized copy!
        fs::write(hub_dir.join("SKILL.md"), "---\nname: paperforge\n---\nv2\n").unwrap();
        let synced = mcp::sync_all_registered_installs_with_paths(&hub_dir, &reg_file);
        assert_eq!(synced["data"]["updated"], 1);
        assert_eq!(synced["data"]["customized_preserved"], 1);
        assert!(fs::read_to_string(copy_skill.join("SKILL.md")).unwrap().contains("v2"));
        assert_eq!(
            fs::read_to_string(custom_skill.join("SKILL.md")).unwrap(),
            "# User Customized\n"
        );

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn reexec_meta_containment_sha256_and_prerelease_guards() {
        use sha2::{Digest, Sha256};

        let tmp = std::env::temp_dir().join(format!("pf-reexec-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let bin_dir = tmp.join("bin");
        let outside_dir = tmp.join("outside");
        fs::create_dir_all(&bin_dir).unwrap();
        fs::create_dir_all(&outside_dir).unwrap();

        let good_bin = bin_dir.join("paperforge-daemon-2.0.7");
        fs::write(&good_bin, b"daemon-binary-bytes").unwrap();
        let mut hasher = Sha256::new();
        hasher.update(b"daemon-binary-bytes");
        let good_sha = format!("{:x}", hasher.finalize());

        let outside_bin = outside_dir.join("paperforge-daemon-2.0.7");
        fs::write(&outside_bin, b"daemon-binary-bytes").unwrap();

        // Valid entry inside bin_dir with matching sha256 & >= tag succeeds
        let ok_meta = json!({
            "tag": "v2.0.7",
            "sha256": good_sha,
            "binaryPath": good_bin.to_string_lossy(),
        });
        assert!(mcp::validate_meta_binary_for_reexec(&bin_dir, &ok_meta, "2.0.6").is_some());

        // Reject binary outside managed bin_dir even if sha256 matches
        let esc_meta = json!({
            "tag": "v2.0.7",
            "sha256": good_sha,
            "binaryPath": outside_bin.to_string_lossy(),
        });
        assert!(mcp::validate_meta_binary_for_reexec(&bin_dir, &esc_meta, "2.0.6").is_none());

        // Reject mismatched sha256
        let bad_sha = json!({
            "tag": "v2.0.7",
            "sha256": "f".repeat(64),
            "binaryPath": good_bin.to_string_lossy(),
        });
        assert!(mcp::validate_meta_binary_for_reexec(&bin_dir, &bad_sha, "2.0.6").is_none());

        // Reject pre-release downgrade 2.0.6 -> 2.0.6-rc.1
        let pre_meta = json!({
            "tag": "2.0.6-rc.1",
            "sha256": good_sha,
            "binaryPath": good_bin.to_string_lossy(),
        });
        assert!(mcp::validate_meta_binary_for_reexec(&bin_dir, &pre_meta, "2.0.6").is_none());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn mcp_security_pin_enum_validation_toml_and_skill_containment() {
        let tmp = std::env::temp_dir().join(format!("pf-mcp-sec-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let pinned = tmp.join("pinned_vault");
        let other = tmp.join("other_vault");
        fs::create_dir_all(&pinned).unwrap();
        fs::create_dir_all(&other).unwrap();

        let daemon = NativeControlDaemon::new(None, None);

        // Reject vault override outside pinned --vault
        let cross = mcp::process_mcp_message(
            &daemon,
            Some(&pinned),
            &json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {
                    "name": "paperforge_brief",
                    "arguments": { "vault": other.to_string_lossy() }
                }
            }),
        )
        .unwrap();
        assert_eq!(cross["result"]["isError"], true);

        // Reject invalid enum on paperforge_search
        let bad_enum = mcp::process_mcp_message(
            &daemon,
            Some(&pinned),
            &json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {
                    "name": "paperforge_search",
                    "arguments": { "query": "cancer", "ocr": "--malicious-flag" }
                }
            }),
        )
        .unwrap();
        assert_eq!(bad_enum["result"]["isError"], true);

        // Exclusive upgrade barrier blocks mutating MCP tools and cli.run
        daemon.acquire_exclusive_barrier(&pinned, "test-upgrade");
        let blocked_mcp = mcp::process_mcp_message(
            &daemon,
            Some(&pinned),
            &json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": { "name": "paperforge_memory_refine", "arguments": {} }
            }),
        )
        .unwrap();
        assert_eq!(blocked_mcp["result"]["isError"], true);
        assert!(blocked_mcp["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("test-upgrade"));

        let (blocked_cli, _) = execute_request(
            &daemon,
            &json!({
                "id": "r1",
                "vault": pinned.to_string_lossy(),
                "argv": ["search", "x"]
            }),
        );
        assert_eq!(blocked_cli["exit_code"], 1);
        let blocked_payload: Value = serde_json::from_str(blocked_cli["stdout"].as_str().unwrap()).unwrap();
        assert_eq!(blocked_payload["ok"], false);
        assert_eq!(blocked_payload["error"]["code"], "VAULT_UPGRADE_BARRIER_ACTIVE");
        daemon.release_exclusive_barrier(&pinned);

        // TOML multi-line args & `#` inside string values
        let fake_bin = tmp.join("pf-dummy");
        fs::write(&fake_bin, b"not-exec").unwrap();
        let codex_toml = tmp.join("codex.toml");
        fs::write(
            &codex_toml,
            format!(
                "[mcp_servers.paperforge]\ncommand = \"{}\"\nargs = [\n  \"--mcp\",\n  \"--vault\",\n  \"{}\", # trailing comment\n]\n# [other.section]\n",
                fake_bin.to_string_lossy().replace('\\', "\\\\"),
                pinned.to_string_lossy().replace('\\', "\\\\")
            ),
        )
        .unwrap();
        let chk = mcp::handle_mcp_check_with_options(
            &pinned,
            "codex",
            None,
            Some(&codex_toml),
            false,
            false,
            None,
        );
        assert_eq!(chk["data"]["mcp_configured"], true);
        assert_eq!(chk["data"]["mcp_args_ok"], true);

        // Skill-sync containment rejects paths outside known skill dirs or with '..' or non-'paperforge' leaf
        let hub_dir = tmp.join("hub");
        let unsafe_non_pf = tmp.join("agent").join("skills").join("other_dir");
        let unsafe_file = unsafe_non_pf.join("keep.txt");
        fs::create_dir_all(&hub_dir).unwrap();
        fs::write(hub_dir.join("SKILL.md"), "# hub v1\n").unwrap();
        fs::create_dir_all(&unsafe_non_pf).unwrap();
        fs::write(&unsafe_file, "must survive").unwrap();
        let reg_path = tmp.join("agent-installs.json");
        fs::write(
            &reg_path,
            serde_json::to_string_pretty(&json!({
                "schema_version": 1,
                "installs": [{
                    "skill_dir": unsafe_non_pf.to_string_lossy(),
                    "link_mode": "copy",
                    "last_synced_digest": "deadbeef"
                }]
            }))
            .unwrap(),
        )
        .unwrap();
        let sync_res = mcp::sync_all_registered_installs_with_paths(&hub_dir, &reg_path);
        assert_eq!(sync_res["data"]["updated"], 0);
        assert!(!sync_res["data"]["errors"].as_array().unwrap().is_empty());
        assert_eq!(fs::read_to_string(&unsafe_file).unwrap(), "must survive");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn brief_corrupt_db_config_validation_and_upgrade_plan_schema() {
        let tmp = std::env::temp_dir().join(format!("pf-brief-cfg-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let pf_dir = tmp.join(".paperforge");
        let idx_dir = pf_dir.join("indexes");
        fs::create_dir_all(&idx_dir).unwrap();
        fs::write(pf_dir.join("paperforge.json"), json!({ "schema_version": 2 }).to_string()).unwrap();
        fs::write(idx_dir.join("paperforge.db"), b"this is corrupt sqlite data").unwrap();

        let brief = brief::build_agent_brief(&tmp, None);
        assert_eq!(brief["data"]["capabilities"]["db_corrupt"], true);
        assert_eq!(brief["data"]["capabilities"]["safe_read"], false);
        assert_eq!(brief["data"]["capabilities"]["safe_write"], false);
        let hints = brief["data"]["hints"].as_array().unwrap();
        assert!(hints.iter().any(|h| h["code"] == "db.corrupt"));

        // Config URL `@` userinfo & profile regex validation + UPPERCASE error codes
        let bad_url = config_ops::try_handle_config_cli(
            &tmp,
            &[
                "config".into(),
                "set".into(),
                "vector_db_api_base".into(),
                "https://user:secret@example.com".into(),
                "--json".into(),
            ],
        )
        .unwrap();
        assert_eq!(bad_url.0, 1);
        let err_val: Value = serde_json::from_str(&bad_url.1).unwrap();
        assert_eq!(err_val["error"]["code"], "VALIDATION_ERROR");

        // Zero-python upgrade --plan parity fields
        let (rc, plan_out, _) = query_ops::handle_zero_python_upgrade_plan(&tmp);
        assert_eq!(rc, 0);
        let plan_json: Value = serde_json::from_str(&plan_out).unwrap();
        assert_eq!(plan_json["ok"], true);
        assert_eq!(plan_json["data"]["schema_version"], 2);
        assert!(plan_json["data"]["census"]["pf_machine_pure"].is_number());
        assert!(plan_json["data"]["census"]["pf_canonical"]["workspaces"].is_number());
        assert!(plan_json["data"]["provenance"]["needs_upgrade"].is_boolean());
        assert!(plan_json["data"]["target_version"].is_string());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn vault_reconcile_delegates_and_respects_barrier() {
        let tmp = std::env::temp_dir().join(format!("pf-reconcile-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let daemon = NativeControlDaemon::new(None, None);

        // 1. Missing vault returns immediate error
        match dispatch_request(&daemon, &json!({ "id": 10, "op": "vault.reconcile" }), None) {
            DispatchOutcome::Immediate(resp, false) => {
                assert_eq!(resp["ok"], false);
                assert_eq!(resp["exit_code"], 2);
            }
            _ => panic!("expected immediate error when vault is missing"),
        }

        // 2. Active exclusive barrier rejects vault.reconcile cleanly
        daemon.acquire_exclusive_barrier(&tmp, "upgrade.cutover");
        match dispatch_request(
            &daemon,
            &json!({ "id": 11, "op": "vault.reconcile", "vault": tmp.to_string_lossy(), "force": true }),
            None,
        ) {
            DispatchOutcome::Immediate(resp, false) => {
                assert_eq!(resp["exit_code"], 1);
                let payload: Value = serde_json::from_str(resp["stdout"].as_str().unwrap()).unwrap();
                assert_eq!(payload["error"]["code"], "VAULT_UPGRADE_BARRIER_ACTIVE");
            }
            _ => panic!("expected barrier rejection"),
        }
        daemon.release_exclusive_barrier(&tmp);

        // 3. Valid vault runs native reconcile immediately (no Python delegation)
        match dispatch_request(
            &daemon,
            &json!({ "id": 12, "op": "vault.reconcile", "vault": tmp.to_string_lossy(), "force": true }),
            None,
        ) {
            DispatchOutcome::Immediate(resp, false) => {
                assert_eq!(resp["ok"], true);
                assert_eq!(resp["exit_code"], 0);
                let payload: Value = serde_json::from_str(resp["stdout"].as_str().unwrap()).unwrap();
                assert_eq!(payload["ok"], true);
                assert_eq!(payload["command"], "reconcile");
                assert_eq!(payload["data"]["applied"], true);
            }
            _ => panic!("expected native Immediate response for vault.reconcile"),
        }

        let _ = fs::remove_dir_all(&tmp);
    }

    static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    struct EnvVarGuard {
        key: &'static str,
        prev: Option<String>,
    }

    impl EnvVarGuard {
        fn set(key: &'static str, val: &std::path::Path) -> Self {
            let prev = env::var(key).ok();
            env::set_var(key, val);
            Self { key, prev }
        }
    }

    impl Drop for EnvVarGuard {
        fn drop(&mut self) {
            if let Some(ref p) = self.prev {
                env::set_var(self.key, p);
            } else {
                env::remove_var(self.key);
            }
        }
    }

    #[test]
    fn poki_presence_handshake_injection_resources_prompts_and_11_tools() {
        let _lock = ENV_LOCK.lock().unwrap();
        let tmp = env::temp_dir().join(format!("pf-poki-mcp-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let pf_home = tmp.join("pf_home");
        let vault = tmp.join("vault");
        let eng = vault.join(".paperforge");
        let idx = eng.join("indexes");
        fs::create_dir_all(&pf_home).unwrap();
        fs::create_dir_all(&idx).unwrap();
        let _env_guard = EnvVarGuard::set("PAPERFORGE_HOME", &pf_home);

        fs::write(
            vault.join("paperforge.json"),
            json!({
                "schema_version": 2,
                "vault_config": { "system_dir": ".paperforge", "resources_dir": "Resources", "literature_dir": "Literature" }
            })
            .to_string(),
        )
        .unwrap();

        // Create SQLite DB (missing logs/ initially to test in-place self-healing)
        let conn = Connection::open(idx.join("paperforge.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE papers (
                zotero_key TEXT PRIMARY KEY,
                citation_key TEXT,
                title TEXT,
                first_author TEXT,
                year INTEGER,
                journal TEXT,
                doi TEXT,
                domain TEXT,
                lifecycle TEXT,
                ocr_status TEXT,
                deep_reading_status TEXT,
                has_pdf INTEGER,
                main_note_path TEXT,
                collection_path TEXT
            );
            INSERT INTO papers VALUES (
                'NONOCR01', 'Smith2025', 'Native PDF Paper', 'Smith', 2025, 'Nature', '', 'Neuro',
                'pdf_ready', 'pending', 'pending', 1, '', 'Lab'
            );
            INSERT INTO papers VALUES (
                'NOPDF002', 'Doe2024', 'No PDF Paper', 'Doe', 2024, 'Science', '', 'Neuro',
                'indexed', 'pending', 'pending', 0, '', 'Lab'
            );",
        )
        .unwrap();
        drop(conn);

        // 1. Unconnected state initially
        let s0 = handle_agent_sessions(Some(&vault));
        assert_eq!(s0["ok"], true);
        assert_eq!(s0["data"]["state"], "unconnected");
        assert_eq!(s0["data"]["total_active"], 0);

        // 2. brief.rs MUST NOT block annotate_batch when has_pdf=true && ocr_status=pending,
        //    and MUST block annotate_batch when has_pdf=false (Zero-Python native mode)
        {
            let brief_pdf = build_agent_brief(&vault, Some("NONOCR01"));
            assert!(
                brief_pdf["data"]["capabilities"]["blocked_actions"]
                    .get("annotate_batch")
                    .is_none(),
                "has_pdf=true non-OCR paper must NOT block annotate_batch: {:?}",
                brief_pdf["data"]["capabilities"]["blocked_actions"]
            );
            let pdf_hints: Vec<&str> = brief_pdf["data"]["hints"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|h| h.get("code").and_then(|v| v.as_str()))
                .collect();
            assert!(pdf_hints.contains(&"paper.native_pdf_mode"));
            assert!(!pdf_hints.contains(&"paper.not_ocr_ready"));

            let brief_nopdf = build_agent_brief(&vault, Some("NOPDF002"));
            assert!(
                brief_nopdf["data"]["capabilities"]["blocked_actions"]
                    .get("annotate_batch")
                    .is_some(),
                "has_pdf=false paper MUST block annotate_batch"
            );
        }

        // 3. Simulate full MCP stdio session via serve_mcp_with_io:
        //    initialize -> tools/list -> resources/list & read -> prompts/list & get -> paperforge_brief (self-heals logs/)
        let daemon = NativeControlDaemon::new(None, None);
        let mut session: Option<mcp::McpSessionTracker> = None;

        let init_resp = mcp::process_mcp_message_with_session(
            &daemon,
            Some(&vault),
            &mut session,
            &json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": "2025-03-26",
                    "clientInfo": { "name": "claude-code", "version": "2.1.0" }
                }
            }),
        )
        .unwrap();
        assert_eq!(
            init_resp["result"]["capabilities"]["prompts"]["listChanged"],
            false
        );
        assert_eq!(
            init_resp["result"]["capabilities"]["resources"]["listChanged"],
            false
        );
        let instr = init_resp["result"]["instructions"].as_str().unwrap();
        assert!(instr.len() < 600, "Global instructions must stay concise: len={}", instr.len());
        assert!(instr.contains("unrelated coding"));
        assert!(instr.contains("paperforge_brief"));
        assert!(instr.contains("paperforge_read_paper"));
        assert!(instr.contains("paperforge_annotate_batch"));
        assert!(instr.contains("paperforge_job"));
        assert!(instr.contains("paperforge_log_write"));

        // Verify Poki session registered + .state-seq.json bumped
        let seq_after_init = query_ops::read_state_seq(&vault).0;
        assert!(seq_after_init >= 1);
        let s1 = handle_agent_sessions(Some(&vault));
        assert_eq!(s1["data"]["state"], "connected");
        assert_eq!(s1["data"]["total_active"], 1);
        assert_eq!(s1["data"]["active_sessions"][0]["client_name"], "claude-code");
        assert_eq!(s1["data"]["active_sessions"][0]["client_version"], "2.1.0");
        assert_eq!(
            s1["data"]["active_sessions"][0]["setup_steps"]["connected"],
            true
        );
        assert_eq!(
            s1["data"]["active_sessions"][0]["setup_steps"]["instructions_injected"],
            true
        );
        // logs/ doesn't exist yet -> vault_reconciled is false
        assert_eq!(
            s1["data"]["active_sessions"][0]["setup_steps"]["vault_reconciled"],
            false
        );

        // Call paperforge_brief -> transparently creates logs/ in-place and marks vault_reconciled = true -> state = "ready"!
        let brief_call = mcp::process_mcp_message_with_session(
            &daemon,
            Some(&vault),
            &mut session,
            &json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {
                    "name": "paperforge_brief",
                    "arguments": { "paper_key": "NONOCR01" }
                }
            }),
        )
        .unwrap();
        assert_eq!(brief_call["result"]["isError"], false);
        assert!(eng.join("logs").is_dir(), "logs/ must be auto-created in-place");

        let s2 = handle_agent_sessions(Some(&vault));
        assert_eq!(s2["data"]["state"], "ready");
        assert_eq!(
            s2["data"]["active_sessions"][0]["setup_steps"]["vault_reconciled"],
            true
        );
        assert_eq!(s2["data"]["setup_checklist"]["tools_ready"], true);

        // Verify daemon RPC `agent.sessions` and `argv: ["agent-sessions"]`
        match dispatch_request(
            &daemon,
            &json!({ "id": 100, "op": "agent.sessions", "vault": vault.to_string_lossy() }),
            None,
        ) {
            DispatchOutcome::Immediate(resp, false) => {
                let parsed: Value = serde_json::from_str(resp["stdout"].as_str().unwrap()).unwrap();
                assert_eq!(parsed["data"]["state"], "ready");
            }
            _ => panic!("expected immediate response for agent.sessions"),
        }
        match dispatch_request(
            &daemon,
            &json!({ "id": 101, "argv": ["agent-sessions", "--vault", vault.to_string_lossy(), "--json"] }),
            None,
        ) {
            DispatchOutcome::Immediate(resp, false) => {
                let parsed: Value = serde_json::from_str(resp["stdout"].as_str().unwrap()).unwrap();
                assert_eq!(parsed["data"]["state"], "ready");
            }
            _ => panic!("expected immediate response for argv agent-sessions"),
        }

        // Verify all 14 tools
        let tools_resp = mcp::process_mcp_message_with_session(
            &daemon,
            Some(&vault),
            &mut session,
            &json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/list" }),
        )
        .unwrap();
        let tool_names: Vec<&str> = tools_resp["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t.get("name").and_then(|v| v.as_str()))
            .collect();
        assert_eq!(tool_names.len(), 16);
        for expected in [
            "paperforge_brief",
            "paperforge_search",
            "paperforge_library_query",
            "paperforge_paper_board",
            "paperforge_pull",
            "paperforge_paper_context",
            "paperforge_read_paper",
            "paperforge_view_pdf",
            "paperforge_retrieve",
            "paperforge_related",
            "paperforge_annotate_batch",
            "paperforge_annotations",
            "paperforge_memory_refine",
            "paperforge_log_write",
            "paperforge_deep_read",
            "paperforge_job",
        ] {
            assert!(
                tool_names.contains(&expected),
                "missing MCP tool: {expected}"
            );
        }

        // Verify resources/list & resources/read
        let res_list = mcp::process_mcp_message_with_session(
            &daemon,
            Some(&vault),
            &mut session,
            &json!({ "jsonrpc": "2.0", "id": 4, "method": "resources/list" }),
        )
        .unwrap();
        let uris: Vec<&str> = res_list["result"]["resources"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|r| r.get("uri").and_then(|v| v.as_str()))
            .collect();
        assert_eq!(uris.len(), 4);
        for u in uris {
            let rr = mcp::process_mcp_message_with_session(
                &daemon,
                Some(&vault),
                &mut session,
                &json!({ "jsonrpc": "2.0", "id": 5, "method": "resources/read", "params": { "uri": u } }),
            )
            .unwrap();
            assert!(!rr["result"]["contents"][0]["text"].as_str().unwrap().is_empty());
        }

        // Verify prompts/list & prompts/get
        let pr_list = mcp::process_mcp_message_with_session(
            &daemon,
            Some(&vault),
            &mut session,
            &json!({ "jsonrpc": "2.0", "id": 6, "method": "prompts/list" }),
        )
        .unwrap();
        assert_eq!(pr_list["result"]["prompts"].as_array().unwrap().len(), 3);
        let pr_get = mcp::process_mcp_message_with_session(
            &daemon,
            Some(&vault),
            &mut session,
            &json!({
                "jsonrpc": "2.0",
                "id": 7,
                "method": "prompts/get",
                "params": { "name": "annotate_pdf", "arguments": { "paper_key": "NONOCR01", "lens": "methods" } }
            }),
        )
        .unwrap();
        let ptxt = pr_get["result"]["messages"][0]["content"]["text"].as_str().unwrap();
        assert!(ptxt.contains("NONOCR01") && ptxt.contains("methods"));

        // Verify paperforge_job status works cleanly even without Python installed,
        // and new tool argument validation rejects invalid enums / missing required fields
        let job_st = mcp::process_mcp_message_with_session(
            &daemon,
            Some(&vault),
            &mut session,
            &json!({
                "jsonrpc": "2.0",
                "id": 8,
                "method": "tools/call",
                "params": { "name": "paperforge_job", "arguments": { "action": "status" } }
            }),
        )
        .unwrap();
        assert_eq!(job_st["result"]["isError"], false);

        for (tool_name, bad_args) in [
            ("paperforge_read_paper", json!({ "paper_key": "" })),
            ("paperforge_annotations", json!({ "paper_key": "NONOCR01", "action": "adopt" })),
            ("paperforge_annotations", json!({ "paper_key": "NONOCR01", "action": "bogus" })),
            ("paperforge_log_write", json!({ "kind": "reading_log", "paper_key": "NONOCR01" })),
            ("paperforge_log_write", json!({ "kind": "methodology", "title": "t" })),
            ("paperforge_job", json!({ "action": "cancel" })),
            ("paperforge_job", json!({ "action": "embed", "embed_mode": "invalid" })),
        ] {
            let err_call = mcp::process_mcp_message_with_session(
                &daemon,
                Some(&vault),
                &mut session,
                &json!({
                    "jsonrpc": "2.0",
                    "id": 9,
                    "method": "tools/call",
                    "params": { "name": tool_name, "arguments": bad_args }
                }),
            )
            .unwrap();
            assert_eq!(
                err_call["result"]["isError"], true,
                "expected validation error for {tool_name} with {bad_args}"
            );
        }

        // Close session (simulates EOF) -> removes active session, bumps .state-seq.json, transitions to configured_idle
        session.take().unwrap().close();
        let seq_after_close = query_ops::read_state_seq(&vault).0;
        assert!(seq_after_close > seq_after_init);
        let s3 = handle_agent_sessions(Some(&vault));
        assert_eq!(s3["data"]["state"], "configured_idle");
        assert_eq!(s3["data"]["total_active"], 0);
        assert_eq!(
            s3["data"]["historical_clients"][0]["client_name"],
            "claude-code"
        );

        // Verify dead PID & stale (>5min) session pruning
        let sess_file = mcp::agent_sessions_path().unwrap();
        let stale_ts = platform::now_unix_secs() - 600.0;
        fs::write(
            &sess_file,
            serde_json::to_string_pretty(&json!({
                "schema_version": 1,
                "active_sessions": [
                    {
                        "session_id": "dead_pid_sess",
                        "client_name": "dead-agent",
                        "vault": vault.to_string_lossy(),
                        "pid": 999_999_999u64,
                        "last_seen_unix": platform::now_unix_secs(),
                        "setup_steps": { "connected": true, "instructions_injected": true, "vault_reconciled": true, "skill_ready": false }
                    },
                    {
                        "session_id": "stale_ts_sess",
                        "client_name": "stale-agent",
                        "vault": vault.to_string_lossy(),
                        "pid": std::process::id(),
                        "last_seen_unix": stale_ts,
                        "setup_steps": { "connected": true, "instructions_injected": true, "vault_reconciled": true, "skill_ready": false }
                    }
                ],
                "historical_clients": []
            }))
            .unwrap(),
        )
        .unwrap();
        let s_pruned = handle_agent_sessions(Some(&vault));
        assert_eq!(s_pruned["data"]["total_active"], 0);
        assert_eq!(s_pruned["data"]["state"], "unconnected");
        assert_eq!(s_pruned["data"]["has_connected_before"], false);
        assert_eq!(s_pruned["data"]["last_client_name"], "");

        // Verify serve_mcp_with_io cleans up on EOF automatically
        let input_lines = format!(
            "{}\n{}\n",
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": { "protocolVersion": "2025-03-26", "clientInfo": { "name": "cursor", "version": "1.0" } }
            }),
            json!({ "jsonrpc": "2.0", "id": 2, "method": "ping" })
        );
        let mut cur_in = std::io::Cursor::new(input_lines.into_bytes());
        let mut out_buf = Vec::<u8>::new();
        mcp::serve_mcp_with_io(Some(vault.clone()), &mut cur_in, &mut out_buf);
        let out_str = String::from_utf8(out_buf).unwrap();
        assert!(out_str.contains("PaperForge Research Memory MCP Contract"));
        let s_after_eof = handle_agent_sessions(Some(&vault));
        assert_eq!(s_after_eof["data"]["total_active"], 0);
        assert_eq!(s_after_eof["data"]["state"], "configured_idle");
        assert_eq!(s_after_eof["data"]["has_connected_before"], true);
        assert_eq!(s_after_eof["data"]["last_client_name"], "cursor");
        assert_eq!(s_after_eof["data"]["historical_clients"][0]["client_name"], "cursor");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn heavy_cutover_finalize_moves_ocr_and_trash_atomically_and_preserves_user_dirs() {
        let tmp = env::temp_dir().join(format!("pf_heavy_finalize_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let vault = tmp.join("vault");
        let legacy_pf = vault.join("System").join("PaperForge");
        let attachments = vault.join("System").join("Attachments");
        let dot_pf = vault.join(".paperforge");

        fs::create_dir_all(legacy_pf.join("ocr").join("K001").join("json")).unwrap();
        fs::write(legacy_pf.join("ocr").join("K001").join("json").join("result.json"), b"{}").unwrap();
        fs::create_dir_all(legacy_pf.join("trash")).unwrap();
        fs::write(legacy_pf.join("trash").join("old.tmp"), b"x").unwrap();
        fs::create_dir_all(&attachments).unwrap();
        fs::write(attachments.join("note-img.png"), b"png").unwrap();
        fs::create_dir_all(dot_pf.join("indexes")).unwrap();
        fs::write(
            dot_pf.join("vault-manifest.json"),
            serde_json::to_vec(&json!({
                "schema_version": 1,
                "layout_version": 2,
                "heavy_cutover_pending": true,
                "heal_pending": true,
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(
            vault.join("paperforge.json"),
            serde_json::to_vec(&json!({
                "schema_version": 2,
                "vault_config": { "system_dir": ".paperforge" }
            }))
            .unwrap(),
        )
        .unwrap();

        let daemon = NativeControlDaemon::new(None, None);
        // A destination conflict must not trigger the entire Python migration.
        let blocking_file = dot_pf.join("ocr");
        fs::write(&blocking_file, b"do not overwrite").unwrap();
        let (blocked, _) = execute_request(
            &daemon,
            &json!({
                "id": 100,
                "op": "upgrade.finalize_heavy_cutover",
                "vault": vault.to_string_lossy(),
                "legacy_dir": "System/PaperForge",
            }),
        );
        let body: Value = serde_json::from_str(blocked["stdout"].as_str().unwrap()).unwrap();
        assert_eq!(body["ok"], false);
        assert_eq!(fs::read(&blocking_file).unwrap(), b"do not overwrite");
        assert!(legacy_pf.join("ocr/K001/json/result.json").is_file());
        let manifest: Value =
            serde_json::from_slice(&fs::read(dot_pf.join("vault-manifest.json")).unwrap()).unwrap();
        assert_eq!(manifest["heavy_cutover_pending"], true);
        fs::remove_file(blocking_file).unwrap();
        let (resp, shutdown) = execute_request(
            &daemon,
            &json!({
                "id": 101,
                "op": "upgrade.finalize_heavy_cutover",
                "vault": vault.to_string_lossy(),
                "legacy_dir": "System/PaperForge",
            }),
        );
        assert!(!shutdown);
        assert_eq!(resp["exit_code"], 0, "resp={resp}");
        let body: Value = serde_json::from_str(resp["stdout"].as_str().unwrap()).unwrap();
        assert_eq!(body["ok"], true);
        assert!(dot_pf.join("ocr").join("K001").join("json").join("result.json").is_file());
        assert!(dot_pf.join("trash").join("old.tmp").is_file());
        assert!(!legacy_pf.exists());
        assert!(attachments.join("note-img.png").is_file());
        let manifest_after: Value =
            serde_json::from_str(&fs::read_to_string(dot_pf.join("vault-manifest.json")).unwrap())
                .unwrap();
        assert_eq!(manifest_after["heavy_cutover_pending"], false);

        // Traversal refusal (both non-existent .. and existing outside dir)
        let outside = tmp.join("outside");
        fs::create_dir_all(&outside).unwrap();
        let esc = finalize_heavy_cutover_native(&vault, Some("../outside"));
        assert!(esc.is_err());
        let esc_abs = finalize_heavy_cutover_native(&vault, Some(&outside.to_string_lossy()));
        assert!(esc_abs.is_err());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn heavy_cutover_preserves_conflicting_items_whole_and_is_idempotent() {
        let tmp = env::temp_dir().join(format!("pf_heavy_conflict_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let vault = tmp.join("vault");
        let legacy_pf = vault.join("System").join("PaperForge");
        let dot_pf = vault.join(".paperforge");
        let conflicts_root = dot_pf.join("backups").join("legacy-conflicts");

        fs::create_dir_all(legacy_pf.join("ocr").join("K001").join("json")).unwrap();
        fs::write(legacy_pf.join("ocr").join("K001").join("json").join("result.json"), b"old").unwrap();
        fs::write(legacy_pf.join("ocr").join("K001").join("meta.json"), b"old-meta").unwrap();
        fs::create_dir_all(legacy_pf.join("ocr").join("K002").join("json")).unwrap();
        fs::write(legacy_pf.join("ocr").join("K002").join("json").join("result.json"), b"unique").unwrap();
        fs::create_dir_all(dot_pf.join("ocr").join("K001").join("json")).unwrap();
        fs::write(dot_pf.join("ocr").join("K001").join("json").join("result.json"), b"new").unwrap();

        let write_manifest = |pending: bool| {
            fs::create_dir_all(dot_pf.join("indexes")).unwrap();
            fs::write(
                dot_pf.join("vault-manifest.json"),
                serde_json::to_vec(&json!({
                    "schema_version": 1,
                    "layout_version": 2,
                    "heavy_cutover_pending": pending,
                }))
                .unwrap(),
            )
            .unwrap();
        };
        write_manifest(true);

        let (_rc, plan_out, _stderr) = query_ops::handle_zero_python_upgrade_plan(&vault);
        let plan: Value = serde_json::from_str(&plan_out).unwrap();
        assert_eq!(plan["data"]["manifest_state"]["legacy_conflicts_preserved"], false);

        let v = finalize_heavy_cutover_native(&vault, Some("System/PaperForge")).unwrap();
        assert_eq!(v["ok"], true, "v={v}");
        assert_eq!(v["legacy_conflicts_count"], 1);
        assert_eq!(v["legacy_conflicts_preserved"], true);
        assert!(v["legacy_conflicts_dir"].as_str().unwrap().ends_with("legacy-conflicts"));
        // Current item intact and never mixed with the old item's files.
        assert_eq!(fs::read(dot_pf.join("ocr/K001/json/result.json")).unwrap(), b"new");
        assert!(fs::symlink_metadata(dot_pf.join("ocr/K001/meta.json")).is_err());
        // Entire old item preserved intact under the conflicts inventory.
        assert_eq!(fs::read(conflicts_root.join("ocr/K001/json/result.json")).unwrap(), b"old");
        assert_eq!(fs::read(conflicts_root.join("ocr/K001/meta.json")).unwrap(), b"old-meta");
        // Unique item moved into place; legacy tree gone; pending cleared.
        assert_eq!(fs::read(dot_pf.join("ocr/K002/json/result.json")).unwrap(), b"unique");
        assert!(!legacy_pf.exists());
        let manifest: Value = serde_json::from_slice(&fs::read(dot_pf.join("vault-manifest.json")).unwrap()).unwrap();
        assert_eq!(manifest["heavy_cutover_pending"], false);

        // Fast upgrade plan now reports preserved conflicts for the frontend notice.
        let (_rc, plan_out, _stderr) = query_ops::handle_zero_python_upgrade_plan(&vault);
        let plan: Value = serde_json::from_str(&plan_out).unwrap();
        assert_eq!(plan["data"]["manifest_state"]["legacy_conflicts_preserved"], true);

        // Repeat run is a no-op: nothing overwritten, preserved item intact.
        let v2 = finalize_heavy_cutover_native(&vault, Some("System/PaperForge")).unwrap();
        assert_eq!(v2["ok"], true, "v2={v2}");
        assert_eq!(v2["legacy_conflicts_count"], 0);
        assert_eq!(v2["legacy_conflicts_preserved"], true);
        assert_eq!(fs::read(conflicts_root.join("ocr/K001/json/result.json")).unwrap(), b"old");
        assert_eq!(fs::read(dot_pf.join("ocr/K001/json/result.json")).unwrap(), b"new");

        // A second conflicting generation gets a unique suffix; the first
        // preserved item and the current item both stay intact.
        fs::create_dir_all(legacy_pf.join("ocr").join("K001").join("json")).unwrap();
        fs::write(legacy_pf.join("ocr").join("K001").join("json").join("result.json"), b"old2").unwrap();
        write_manifest(true);
        let v3 = finalize_heavy_cutover_native(&vault, Some("System/PaperForge")).unwrap();
        assert_eq!(v3["ok"], true, "v3={v3}");
        assert_eq!(v3["legacy_conflicts_count"], 1);
        assert_eq!(fs::read(conflicts_root.join("ocr/K001/json/result.json")).unwrap(), b"old");
        assert_eq!(fs::read(conflicts_root.join("ocr/K001.1/json/result.json")).unwrap(), b"old2");
        assert_eq!(fs::read(dot_pf.join("ocr/K001/json/result.json")).unwrap(), b"new");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn heavy_cutover_unsafe_symlink_paths_retain_pending() {
        let tmp = env::temp_dir().join(format!("pf_heavy_unsafe_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let outside = tmp.join("outside.txt");
        fs::create_dir_all(&tmp).unwrap();
        fs::write(&outside, b"outside").unwrap();

        // Scene A: a symlink child inside the legacy tree is never moved into
        // the current tree or the conflicts inventory; pending is retained.
        let vault = tmp.join("vault");
        let legacy_pf = vault.join("System").join("PaperForge");
        let dot_pf = vault.join(".paperforge");
        fs::create_dir_all(legacy_pf.join("ocr").join("K001")).unwrap();
        fs::write(legacy_pf.join("ocr").join("K001").join("data.txt"), b"unique").unwrap();
        let link = legacy_pf.join("ocr").join("badlink");
        #[cfg(unix)]
        let link_ok = std::os::unix::fs::symlink(&outside, &link).is_ok();
        #[cfg(windows)]
        let link_ok = std::os::windows::fs::symlink_file(&outside, &link).is_ok();
        #[cfg(not(any(unix, windows)))]
        let link_ok = false;
        if !link_ok {
            let _ = fs::remove_dir_all(&tmp);
            return;
        }
        fs::create_dir_all(dot_pf.join("ocr").join("K009")).unwrap();
        fs::write(dot_pf.join("ocr").join("K009").join("data.txt"), b"current").unwrap();
        fs::write(
            dot_pf.join("vault-manifest.json"),
            serde_json::to_vec(&json!({"heavy_cutover_pending": true})).unwrap(),
        )
        .unwrap();

        let v = finalize_heavy_cutover_native(&vault, Some("System/PaperForge")).unwrap();
        assert_eq!(v["ok"], false, "v={v}");
        let manifest: Value = serde_json::from_slice(&fs::read(dot_pf.join("vault-manifest.json")).unwrap()).unwrap();
        assert_eq!(manifest["heavy_cutover_pending"], true);
        assert!(fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
        assert_eq!(fs::read(&outside).unwrap(), b"outside");
        assert_eq!(fs::read(dot_pf.join("ocr/K009/data.txt")).unwrap(), b"current");
        assert!(fs::symlink_metadata(dot_pf.join("ocr/badlink")).is_err());
        assert!(fs::symlink_metadata(dot_pf.join("backups/legacy-conflicts/ocr/badlink")).is_err());

        // Scene B: a symlinked destination directory blocks the move entirely.
        let vault2 = tmp.join("vault2");
        let legacy2 = vault2.join("System").join("PaperForge");
        let dot2 = vault2.join(".paperforge");
        let outside_dir = tmp.join("outside_dir");
        fs::create_dir_all(&outside_dir).unwrap();
        fs::write(outside_dir.join("keep.txt"), b"keep").unwrap();
        fs::create_dir_all(&dot2).unwrap();
        #[cfg(unix)]
        let dst_ok = std::os::unix::fs::symlink(&outside_dir, dot2.join("ocr")).is_ok();
        #[cfg(windows)]
        let dst_ok = std::os::windows::fs::symlink_dir(&outside_dir, dot2.join("ocr")).is_ok();
        #[cfg(not(any(unix, windows)))]
        let dst_ok = false;
        if !dst_ok {
            let _ = fs::remove_dir_all(&tmp);
            return;
        }
        fs::create_dir_all(legacy2.join("ocr").join("K001")).unwrap();
        fs::write(legacy2.join("ocr").join("K001").join("data.txt"), b"legacy").unwrap();
        fs::write(
            dot2.join("vault-manifest.json"),
            serde_json::to_vec(&json!({"heavy_cutover_pending": true})).unwrap(),
        )
        .unwrap();

        let v2 = finalize_heavy_cutover_native(&vault2, Some("System/PaperForge")).unwrap();
        assert_eq!(v2["ok"], false, "v2={v2}");
        let manifest2: Value = serde_json::from_slice(&fs::read(dot2.join("vault-manifest.json")).unwrap()).unwrap();
        assert_eq!(manifest2["heavy_cutover_pending"], true);
        assert_eq!(fs::read(legacy2.join("ocr/K001/data.txt")).unwrap(), b"legacy");
        assert_eq!(fs::read(outside_dir.join("keep.txt")).unwrap(), b"keep");
        assert!(fs::symlink_metadata(outside_dir.join("K001")).is_err());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn native_annotations_pdf_info_and_list_resolve_without_python() {
        use sha2::{Digest, Sha256};

        let tmp = env::temp_dir().join(format!("pf_ann_native_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let vault = tmp.join("vault");
        let dot_pf = vault.join(".paperforge");
        let ws = vault.join("Resources").join("Literature").join("Ortho").join("P1 - Test");
        fs::create_dir_all(dot_pf.join("indexes")).unwrap();
        fs::create_dir_all(&ws).unwrap();

        let pdf_bytes = b"%PDF-1.4\n%fake-pdf-payload\n";
        let pdf_path = vault.join("System").join("pdfs").join("paper.pdf");
        fs::create_dir_all(pdf_path.parent().unwrap()).unwrap();
        fs::write(&pdf_path, pdf_bytes).unwrap();
        let mut h = Sha256::new();
        h.update(pdf_bytes);
        let pdf_sha = format!("{:x}", h.finalize());

        fs::write(
            vault.join("paperforge.json"),
            serde_json::to_vec(&json!({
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

        let conn = Connection::open(dot_pf.join("indexes").join("paperforge.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE workspace_registry (zotero_key TEXT PRIMARY KEY, workspace_relpath TEXT, main_note_relpath TEXT);
             CREATE TABLE papers (zotero_key TEXT PRIMARY KEY, title TEXT, pdf_path TEXT, main_note_path TEXT, paper_root TEXT);",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO workspace_registry VALUES (?1, ?2, ?3)",
            [
                "P1",
                "Resources/Literature/Ortho/P1 - Test",
                "Resources/Literature/Ortho/P1 - Test/P1.md",
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO papers VALUES (?1, ?2, ?3, ?4, ?5)",
            [
                "P1",
                "Fast Rust PDF Loading",
                "System/pdfs/paper.pdf",
                "Resources/Literature/Ortho/P1 - Test/P1.md",
                "Resources/Literature/Ortho/P1 - Test",
            ],
        )
        .unwrap();
        drop(conn);

        let ann_lines = format!(
            "{}\n{}\n{}\n{}\n",
            json!({
                "op": "add",
                "ann_id": "ann_1",
                "record": {
                    "ann_id": "ann_1",
                    "paper_id": "P1",
                    "page": 2,
                    "rects": [[0.1, 0.2, 0.4, 0.25]],
                    "pdf_sha256": pdf_sha,
                    "exact_text": "hello",
                    "created_at": "2026-11-29T00:00:00Z"
                }
            }),
            json!({
                "op": "update",
                "ann_id": "ann_1",
                "patch": { "comment": "updated" },
                "updated_at": "2026-11-29T00:01:00Z"
            }),
            json!({
                "op": "add",
                "ann_id": "ann_2",
                "record": {
                    "ann_id": "ann_2",
                    "paper_id": "P1",
                    "page": 1,
                    "rects": [[0.1, 0.1, 0.3, 0.15]],
                    "pdf_sha256": "deadbeef",
                    "created_at": "2026-11-29T00:00:01Z"
                }
            }),
            json!({ "op": "delete", "ann_id": "ann_2" })
        );
        fs::write(ws.join("annotations.jsonl"), ann_lines).unwrap();

        let daemon = NativeControlDaemon::new(None, None);
        let (resp, _) = execute_request(
            &daemon,
            &json!({
                "id": 102,
                "vault": vault.to_string_lossy(),
                "argv": ["annotations", "pdf-info", "P1", "--json"]
            }),
        );
        assert_eq!(resp["exit_code"], 0, "resp={resp}");
        let parsed: Value = serde_json::from_str(resp["stdout"].as_str().unwrap()).unwrap();
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["data"]["title"], "Fast Rust PDF Loading");
        assert_eq!(parsed["data"]["is_vault_relative"], true);
        assert_eq!(parsed["data"]["pdf_vault_rel"], "System/pdfs/paper.pdf");
        assert_eq!(parsed["data"]["pdf_sha256"], pdf_sha);
        assert_eq!(parsed["data"]["annotations"].as_array().unwrap().len(), 1);
        assert_eq!(parsed["data"]["annotations"][0]["comment"], "updated");
        assert_eq!(parsed["data"]["annotations"][0]["provenance_status"], "verified");

        let (resp_list, _) = execute_request(
            &daemon,
            &json!({
                "id": 103,
                "vault": vault.to_string_lossy(),
                "argv": ["annotations", "list", "P1", "--json"]
            }),
        );
        assert_eq!(resp_list["exit_code"], 0);
        let parsed_list: Value =
            serde_json::from_str(resp_list["stdout"].as_str().unwrap()).unwrap();
        assert_eq!(parsed_list["data"]["annotations"].as_array().unwrap().len(), 1);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn native_paper_board_pull_read_retrieve_and_memory_card_fast_paths() {
        let tmp = env::temp_dir().join(format!("pf_rust_board_pull_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let vault = tmp.join("vault");
        let eng = vault.join(".paperforge");
        let idx = eng.join("indexes");
        let ocr = eng.join("ocr").join("BRD01");
        let ws = vault.join("Resources").join("Literature").join("Med").join("BRD01 - Board Paper");
        fs::create_dir_all(&idx).unwrap();
        fs::create_dir_all(ocr.join("index")).unwrap();
        fs::create_dir_all(ocr.join("structure")).unwrap();
        fs::create_dir_all(ws.join("ai")).unwrap();
        fs::create_dir_all(eng.join("logs")).unwrap();

        fs::write(
            vault.join("paperforge.json"),
            serde_json::to_string(&json!({
                "schema_version": 2,
                "vault_config": {
                    "system_dir": ".paperforge",
                    "resources_dir": "Resources",
                    "literature_dir": "Literature",
                    "control_dir": "LiteratureControl",
                    "base_dir": "Bases"
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let conn = rusqlite::Connection::open(idx.join("paperforge.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE papers (
                zotero_key TEXT PRIMARY KEY, citation_key TEXT, title TEXT, year TEXT,
                doi TEXT, journal TEXT, first_author TEXT, domain TEXT,
                ocr_status TEXT, deep_reading_status TEXT, has_pdf INTEGER,
                main_note_path TEXT, paper_root TEXT, pdf_path TEXT, updated_at TEXT
            );
            CREATE TABLE body_units (
                unit_id TEXT PRIMARY KEY, paper_id TEXT, section_path TEXT, unit_text TEXT,
                page_span_json TEXT, indexable INTEGER
            );
            CREATE VIRTUAL TABLE body_units_fts USING fts5(
                unit_id, paper_id, section_path, unit_text, content='body_units', content_rowid='rowid'
            );
            CREATE TABLE vec_body_meta (rowid INTEGER PRIMARY KEY, paper_id TEXT, unit_id TEXT);
            CREATE TABLE vec_objects_meta (rowid INTEGER PRIMARY KEY, paper_id TEXT, unit_id TEXT);
            CREATE TABLE reading_log (
                id TEXT PRIMARY KEY, paper_id TEXT, project TEXT, section TEXT, excerpt TEXT,
                context TEXT, usage TEXT, note TEXT, tags_json TEXT, created_at TEXT, agent TEXT, verified INTEGER
            );
            CREATE TABLE paper_annotations (
                ann_id TEXT PRIMARY KEY, paper_id TEXT, page INTEGER, kind TEXT, color TEXT, intent TEXT,
                author TEXT, lens TEXT, grounding_tier TEXT, exact_text TEXT, comment TEXT, section_path TEXT,
                block_id TEXT, figure_id TEXT, rects_json TEXT, style_json TEXT, created_at TEXT, updated_at TEXT
            );
            CREATE TABLE paper_memory_cards (
                zotero_key TEXT, facet TEXT, content TEXT, revision INTEGER, updated_at TEXT,
                PRIMARY KEY (zotero_key, facet)
            );",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO papers VALUES ('BRD01','Board2026','Rotator Cuff Board Test','2026','10.1/brd','JOrtho','Lin','Med','done','done',1,'Resources/Literature/Med/BRD01 - Board Paper/BRD01.md','Resources/Literature/Med/BRD01 - Board Paper/','storage:X/paper.pdf','2026-11-29T00:00:00Z')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO body_units VALUES ('u1','BRD01','Methods','Supraspinatus cohort included 60 validation patients.','[2]',1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO body_units_fts(rowid, unit_id, paper_id, section_path, unit_text) VALUES (1,'u1','BRD01','Methods','Supraspinatus cohort included 60 validation patients.')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO reading_log VALUES ('rl1','BRD01','P','Methods','60 patients','','secret-usage-text','','[]','2026-11-29T00:00:00Z','agent',1)",
            [],
        )
        .unwrap();
        drop(conn);

        fs::write(
            ws.join("ai").join("memory-card.json"),
            json!({
                "paper_id": "BRD01",
                "facets": {
                    "methods_params": {
                        "facet": "methods_params",
                        "content": "DO_NOT_LEAK_PRIOR_MEMORY_PROSE",
                        "revision": 2,
                        "updated_at": "2026-11-29T01:00:00Z"
                    }
                }
            })
            .to_string(),
        )
        .unwrap();
        let ann_lines = format!(
            "{}\n{}\n",
            json!({
                "op": "add", "ann_id": "u_q1",
                "record": {
                    "ann_id": "u_q1", "paper_id": "BRD01", "page": 2, "kind": "highlight",
                    "color": "yellow", "intent": "question", "author": "user",
                    "exact_text": "60 validation patients", "comment": "Why does Table 1 say 62?",
                    "rects": [[0.1, 0.2, 0.4, 0.25]], "created_at": "2026-11-29T00:00:00Z"
                }
            }),
            json!({
                "op": "add", "ann_id": "a_1",
                "record": {
                    "ann_id": "a_1", "paper_id": "BRD01", "page": 1, "kind": "highlight",
                    "color": "purple", "intent": "skeleton", "author": "agent", "lens": "skeleton",
                    "exact_text": "Abstract", "comment": "DO_NOT_LEAK_AGENT_COMMENT",
                    "rects": [[0.1, 0.1, 0.5, 0.15]], "style": { "verification_status": "exact" },
                    "created_at": "2026-11-29T00:05:00Z"
                }
            })
        );
        fs::write(ws.join("annotations.jsonl"), ann_lines).unwrap();
        fs::write(
            ocr.join("fulltext.md"),
            "<!-- page 1 -->\n# Abstract\nValidation AUC was 0.808.\n\n<!-- page 2 -->\n# Methods\nSupraspinatus cohort included 60 validation patients.\n",
        )
        .unwrap();
        fs::write(
            ocr.join("index").join("structure-tree.json"),
            json!({
                "nodes": [
                    { "node_id": "sec1", "title": "Methods", "page_span": [2, 3], "own_block_ids": ["1"], "subtree_block_ids": ["1"], "children": [] }
                ]
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            ocr.join("structure").join("blocks.structured.jsonl"),
            format!(
                "{}\n{}\n",
                json!({ "page": 1, "block_id": 7, "section_path": "Abstract", "text": "Validation AUC was 0.808." }),
                json!({ "page": 2, "block_id": 1, "section_path": "Methods", "text": "Supraspinatus cohort included 60 validation patients." })
            ),
        )
        .unwrap();
        fs::write(
            ocr.join("structure").join("table_inventory.json"),
            json!({ "tables": [{ "table_number": 1, "page": 3, "caption_text": "Table 1 Baseline (n=62)." }] }).to_string(),
        )
        .unwrap();

        let daemon = NativeControlDaemon::new(None, None);
        let brief = build_agent_brief(&vault, Some("BRD01"));
        assert_eq!(brief["data"]["library"]["index_counts"]["indexed_text_only"], 1);
        assert_eq!(brief["data"]["paper"]["index_status"], "indexed_text_only");

        let mut session = Some(mcp::McpSessionTracker::start(
            Some(&vault),
            &json!({"clientInfo": {"name": "test-client", "version": "1.0"}}),
        ));
        let board_resp = mcp::process_mcp_message_with_session(
            &daemon,
            Some(&vault),
            &mut session,
            &json!({ "jsonrpc": "2.0", "id": 20, "method": "tools/call", "params": { "name": "paperforge_paper_board", "arguments": { "paper_key": "BRD01" } } }),
        )
        .unwrap();
        assert_eq!(board_resp["result"]["isError"], false);
        let board_txt = board_resp["result"]["content"][0]["text"].as_str().unwrap();
        assert!(!board_txt.contains("DO_NOT_LEAK_PRIOR_MEMORY_PROSE"));
        assert!(!board_txt.contains("DO_NOT_LEAK_AGENT_COMMENT"));
        let board_json: Value = serde_json::from_str(board_txt).unwrap();
        assert_eq!(board_json["data"]["tier1_inventory"]["index_status"], "indexed_text_only");
        assert_eq!(board_json["data"]["tier1_inventory"]["objects"][0]["id"], "table_001");
        assert_eq!(board_json["data"]["tier2_user_signals"]["question_count"], 1);
        assert_eq!(board_json["data"]["tier3_artifact_pointers"]["agent_annotations"]["count"], 1);
        assert_eq!(board_json["data"]["tier3_artifact_pointers"]["living_memory"]["facet_count"], 1);

        let pull_mem = mcp::process_mcp_message_with_session(
            &daemon,
            Some(&vault),
            &mut session,
            &json!({ "jsonrpc": "2.0", "id": 21, "method": "tools/call", "params": { "name": "paperforge_pull", "arguments": { "paper_key": "BRD01", "kind": "memory", "ids": ["methods_params"] } } }),
        )
        .unwrap();
        assert!(pull_mem["result"]["content"][0]["text"].as_str().unwrap().contains("DO_NOT_LEAK_PRIOR_MEMORY_PROSE"));

        let read_resp = mcp::process_mcp_message_with_session(
            &daemon,
            Some(&vault),
            &mut session,
            &json!({ "jsonrpc": "2.0", "id": 22, "method": "tools/call", "params": { "name": "paperforge_read_paper", "arguments": { "paper_key": "BRD01", "pages": "1-2", "with_anchors": true } } }),
        )
        .unwrap();
        let read_val: Value = serde_json::from_str(read_resp["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(read_val["data"]["native_rust"], true);
        let read_content = read_val["data"]["content"].as_str().unwrap();
        assert!(read_content.contains("[p.1·p1_b7]"));
        assert!(read_content.contains("[p.2·p2_b1]"));

        let ret_resp = mcp::process_mcp_message_with_session(
            &daemon,
            Some(&vault),
            &mut session,
            &json!({ "jsonrpc": "2.0", "id": 23, "method": "tools/call", "params": { "name": "paperforge_retrieve", "arguments": { "query": "validation patients" } } }),
        )
        .unwrap();
        let ret_val: Value = serde_json::from_str(ret_resp["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(ret_val["data"]["native_rust"], true);
        assert_eq!(ret_val["data"]["count"], 1);

        let mc_cli = execute_request(
            &daemon,
            &json!({ "id": 24, "vault": vault.to_string_lossy(), "argv": ["memory-card", "get", "BRD01", "--json"] }),
        ).0;
        let mc_val: Value = serde_json::from_str(mc_cli["stdout"].as_str().unwrap()).unwrap();
        assert_eq!(mc_val["data"]["facet_count"], 1);
        assert_eq!(mc_val["data"]["facets"][0]["content"], "DO_NOT_LEAK_PRIOR_MEMORY_PROSE");

        let _ = fs::remove_dir_all(&tmp);
    }
    #[test]
    fn mcp_retrieve_paper_scope_fail_closed_and_no_broaden() {
        let tmp = env::temp_dir().join(format!("pf_rust_retrieve_scope_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let vault = tmp.join("vault");
        let eng = vault.join(".paperforge");
        let idx = eng.join("indexes");
        let ocr = eng.join("ocr").join("BRD01");
        fs::create_dir_all(&idx).unwrap();
        fs::create_dir_all(ocr.join("index")).unwrap();
        fs::create_dir_all(eng.join("logs")).unwrap();
        fs::write(
            vault.join("paperforge.json"),
            serde_json::to_string(&json!({
                "schema_version": 2,
                "vault_config": {
                    "system_dir": ".paperforge",
                    "resources_dir": "Resources",
                    "literature_dir": "Literature",
                    "control_dir": "LiteratureControl",
                    "base_dir": "Bases"
                }
            }))
            .unwrap(),
        )
        .unwrap();
        let conn = rusqlite::Connection::open(idx.join("paperforge.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE papers (
                zotero_key TEXT PRIMARY KEY, citation_key TEXT, title TEXT, year TEXT,
                doi TEXT, journal TEXT, first_author TEXT, domain TEXT,
                ocr_status TEXT, deep_reading_status TEXT, has_pdf INTEGER,
                main_note_path TEXT, paper_root TEXT, pdf_path TEXT, updated_at TEXT
            );
            CREATE TABLE body_units (
                unit_id TEXT PRIMARY KEY, paper_id TEXT, section_path TEXT, unit_text TEXT,
                page_span_json TEXT, indexable INTEGER
            );
            CREATE VIRTUAL TABLE body_units_fts USING fts5(
                unit_id, paper_id, section_path, unit_text, content='body_units', content_rowid='rowid'
            );",
        )
        .unwrap();
        for (key, unit, text) in [
            ("BRD01", "u1", "Supraspinatus cohort included 60 validation patients."),
            ("DECOY01", "u2", "Decoy paper discusses unrelated echocardiography outcomes."),
        ] {
            conn.execute(
                "INSERT INTO papers VALUES (?1,'K','T','2026','10.1/x','J','A','Med','done','done',1,'','Resources/','storage:X/paper.pdf','2026-11-29T00:00:00Z')",
                [key],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO body_units VALUES (?1,?2,'Methods',?3,'[2]',1)",
                rusqlite::params![unit, key, text],
            )
            .unwrap();
        }
        conn.execute(
            "INSERT INTO body_units_fts(rowid, unit_id, paper_id, section_path, unit_text) VALUES (1,'u1','BRD01','Methods','Supraspinatus cohort included 60 validation patients.')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO body_units_fts(rowid, unit_id, paper_id, section_path, unit_text) VALUES (2,'u2','DECOY01','Methods','Decoy paper discusses unrelated echocardiography outcomes.')",
            [],
        )
        .unwrap();
        drop(conn);
        fs::write(
            ocr.join("fulltext.md"),
            "<!-- page 1 -->\n# Abstract\nValidation AUC was 0.808.\n\n<!-- page 2 -->\n# Methods\nSupraspinatus cohort included 60 validation patients.\n",
        )
        .unwrap();
        fs::write(
            ocr.join("index").join("structure-tree.json"),
            json!({
                "nodes": [
                    { "node_id": "sec1", "title": "Methods", "page_span": [2, 3], "own_block_ids": ["1"], "subtree_block_ids": ["1"], "children": [] }
                ]
            })
            .to_string(),
        )
        .unwrap();
        fs::create_dir_all(ocr.join("structure")).unwrap();
        fs::write(
            ocr.join("structure").join("blocks.structured.jsonl"),
            format!(
                "{}\n{}\n",
                json!({ "page": 1, "block_id": 7, "section_path": "Abstract", "text": "Validation AUC was 0.808." }),
                json!({ "page": 2, "block_id": 1, "section_path": "Methods", "text": "Supraspinatus cohort included 60 validation patients." })
            ),
        )
        .unwrap();
        let daemon = NativeControlDaemon::new(None, None);
        let call = |id: i64, args: Value| {
            mcp::process_mcp_message(
                &daemon,
                Some(&vault),
                &json!({ "jsonrpc": "2.0", "id": id, "method": "tools/call", "params": { "name": "paperforge_retrieve", "arguments": args } }),
            )
            .unwrap()
        };
        let parse_data = |resp: &Value| {
            let txt = resp["result"]["content"][0]["text"].as_str().unwrap();
            serde_json::from_str::<Value>(txt).unwrap()
        };
        // Schema publishes canonical `paper`.
        let tools = mcp::mcp_tools_list();
        let ret_schema = tools["tools"].as_array().unwrap().iter()
            .find(|t| t["name"] == "paperforge_retrieve").unwrap();
        assert!(ret_schema["inputSchema"]["properties"].get("paper").is_some());
        // Omitted `paper` preserves whole-library behavior.
        let all = parse_data(&call(1, json!({ "query": "validation patients" })));
        assert_eq!(all["data"]["count"], 1);
        assert!(all["data"].get("scoped_paper").is_none());
        // Valid `paper` scopes native results to that paper.
        let scoped = parse_data(&call(2, json!({ "query": "validation patients", "paper": "BRD01" })));
        assert_eq!(scoped["data"]["count"], 1);
        assert_eq!(scoped["data"]["scoped_paper"], "BRD01");
        // Wrong-paper decoy: query matching only the decoy must miss when scoped elsewhere.
        let miss = parse_data(&call(3, json!({ "query": "echocardiography", "paper": "BRD01" })));
        assert_eq!(miss["data"]["count"], 0);
        assert_eq!(miss["data"]["scoped_paper"], "BRD01");
        assert!(!miss.to_string().contains("Decoy paper"));
        // Explicitly present but invalid `paper` must fail closed, never broaden.
        for (id, args) in [
            (4, json!({ "query": "validation patients", "paper": "" })),
            (5, json!({ "query": "validation patients", "paper": "   " })),
            (6, json!({ "query": "validation patients", "paper": null })),
            (7, json!({ "query": "validation patients", "paper": 42 })),
            (8, json!({ "query": "validation patients", "paper": "BRD01\0" })),
        ] {
            let resp = call(id, args);
            assert_eq!(resp["result"]["isError"], true, "id={id}");
        }
        // Unknown key must not broaden to the library.
        let unknown = parse_data(&call(9, json!({ "query": "validation patients", "paper": "NOPE01" })));
        assert_eq!(unknown["ok"], false);
        assert!(!unknown.to_string().contains("validation patients."));
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn mcp_related_fail_closed_validation_and_retrieve_offset_schema() {
        let tmp = std::env::temp_dir().join("pf_mcp_related_validation");
        let _ = fs::remove_dir_all(&tmp);
        let vault = tmp.join("vault");
        fs::create_dir_all(vault.join(".paperforge/db")).unwrap();
        let daemon = NativeControlDaemon::new(None, None);
        let mut session = Some(mcp::McpSessionTracker::start(Some(&vault), &json!({})));
        let _ = mcp::process_mcp_message_with_session(
            &daemon,
            Some(&vault),
            &mut session,
            &json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize" }),
        );
        let list = mcp::process_mcp_message_with_session(
            &daemon,
            Some(&vault),
            &mut session,
            &json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }),
        )
        .unwrap();
        let tools = list["result"]["tools"].as_array().unwrap();
        let retrieve_tool = tools
            .iter()
            .find(|t| t["name"] == "paperforge_retrieve")
            .unwrap();
        assert!(retrieve_tool["inputSchema"]["properties"]["offset"].is_object());
        let related_tool = tools
            .iter()
            .find(|t| t["name"] == "paperforge_related")
            .unwrap();
        assert_eq!(related_tool["inputSchema"]["required"], json!(["paper"]));

        for (id, args) in [
            (3, json!({ "paper": "" })),
            (4, json!({ "paper": "   " })),
            (5, json!({ "paper": "KEY1\0" })),
            (6, json!({ "paper": "KEY1", "mode": "invalid_mode" })),
        ] {
            let resp = mcp::process_mcp_message_with_session(
                &daemon,
                Some(&vault),
                &mut session,
                &json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "method": "tools/call",
                    "params": { "name": "paperforge_related", "arguments": args }
                }),
            )
            .unwrap();
            assert_eq!(resp["result"]["isError"], true, "id={id}");
        }
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn finalize_on_parent_exit_validation_rejects_escapes_and_non_obsidian_exe() {
        let tmp = std::env::temp_dir().join("pf_finalize_exit_validation");
        let _ = fs::remove_dir_all(&tmp);
        let vault = tmp.join("vault");
        let outside = tmp.join("outside.exe");
        let obs_exe = tmp.join("Obsidian.exe");
        fs::create_dir_all(&vault).unwrap();
        fs::write(&outside, b"bad").unwrap();
        fs::write(&obs_exe, b"ok").unwrap();

        assert!(validate_finalize_legacy_dir(&vault, "System/PaperForge").is_ok());
        assert!(validate_finalize_legacy_dir(&vault, "../outside").is_err());

        assert!(validate_relaunch_target(
            Some(&obs_exe.to_string_lossy()),
            Some("obsidian://open?path=vault")
        )
        .is_ok());
        assert!(validate_relaunch_target(Some(&outside.to_string_lossy()), None).is_err());
        assert!(validate_relaunch_target(None, Some("https://evil.example")).is_err());

        let daemon = NativeControlDaemon::new(Some(999999), None);
        let req_bad = json!({
            "id": 1,
            "op": "upgrade.finalize_on_parent_exit",
            "vault": vault.to_string_lossy(),
            "relaunch_exe": outside.to_string_lossy(),
        });
        let DispatchOutcome::Immediate(resp, _) = dispatch_request(&daemon, &req_bad, None) else {
            panic!("expected Immediate");
        };
        assert_eq!(resp["ok"], false);

        // Heavy legacy directory threshold check (>= 50 top-level dirs under legacy ocr/)
        let ocr = vault.join("System").join("PaperForge").join("ocr");
        for i in 0..55 {
            fs::create_dir_all(ocr.join(format!("P{i:03}"))).unwrap();
        }
        let (rc, stdout, _stderr) = query_ops::handle_zero_python_upgrade_plan(&vault);
        assert_eq!(rc, 0);
        let data = serde_json::from_str::<Value>(&stdout).unwrap();
        assert_eq!(data["data"]["provenance"]["legacy_engine_dir"], "System/PaperForge");
        assert_eq!(data["data"]["provenance"]["is_heavy_cutover"], true);
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn wave0_mcp_pull_log_write_memory_refine_deep_read_and_env_overrides() {
        let _lock = ENV_LOCK.lock().unwrap();
        let tmp = env::temp_dir().join(format!("pf-wave0-mcp-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let pf_home = tmp.join("custom_pf_home");
        let vault = tmp.join("vault");
        let eng = vault.join(".paperforge");
        let idx = eng.join("indexes");
        let ws = vault.join("Resources").join("Literature").join("Bio").join("W0KEY01");
        fs::create_dir_all(&pf_home).unwrap();
        fs::create_dir_all(&idx).unwrap();
        fs::create_dir_all(ws.join("ai")).unwrap();

        // 1. mcp::paperforge_home_dir() honors PAPERFORGE_HOME
        {
            let _pf_guard = EnvVarGuard::set("PAPERFORGE_HOME", &pf_home);
            assert_eq!(mcp::paperforge_home_dir().unwrap(), pf_home);
        }

        // 2. config_ops env override sets is_set=true and invalid env fails closed
        fs::write(
            vault.join("paperforge.json"),
            json!({
                "schema_version": 2,
                "vault_config": { "system_dir": ".paperforge", "resources_dir": "Resources", "literature_dir": "Literature" }
            })
            .to_string(),
        )
        .unwrap();
        {
            let _env_ok = EnvVarGuard::set("PAPERFORGE_AGENT_PLATFORM", std::path::Path::new("claude"));
            let (rc, out, _) = config_ops::try_handle_config_cli(
                &vault,
                &["config".into(), "get".into(), "agent_platform".into(), "--json".into()],
            )
            .unwrap();
            assert_eq!(rc, 0);
            let parsed: Value = serde_json::from_str(&out).unwrap();
            assert_eq!(parsed["data"]["field"]["source"], "environment");
            assert_eq!(parsed["data"]["field"]["is_set"], true);
        }
        {
            let _env_bad = EnvVarGuard::set("PAPERFORGE_AGENT_PLATFORM", std::path::Path::new("bogus_platform"));
            let (rc, out, _) = config_ops::try_handle_config_cli(
                &vault,
                &["config".into(), "get".into(), "agent_platform".into(), "--json".into()],
            )
            .unwrap();
            assert_eq!(rc, 1);
            let parsed: Value = serde_json::from_str(&out).unwrap();
            assert_eq!(parsed["error"]["message"], "config.invalid_environment");
        }

        // Seed SQLite + Living Memory Card for MCP pull & log_write provenance tests
        let conn = Connection::open(idx.join("paperforge.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE papers (
                zotero_key TEXT PRIMARY KEY, citation_key TEXT, title TEXT, year TEXT,
                doi TEXT, journal TEXT, first_author TEXT, domain TEXT,
                ocr_status TEXT, deep_reading_status TEXT, has_pdf INTEGER,
                main_note_path TEXT, paper_root TEXT, pdf_path TEXT, updated_at TEXT
            );
            CREATE TABLE paper_memory_cards (
                zotero_key TEXT, facet TEXT, content TEXT, revision INTEGER, updated_at TEXT,
                PRIMARY KEY (zotero_key, facet)
            );
            INSERT INTO papers VALUES (
                'W0KEY01', 'Smith2025', 'Wave0 Test Paper', '2025',
                '10.1/w0', 'Nature', 'Smith', 'Bio',
                'done', 'pending', 1,
                'Resources/Literature/Bio/W0KEY01/W0KEY01.md',
                'Resources/Literature/Bio/W0KEY01/',
                'storage:AB12CD34/paper.pdf', '2025-01-01T00:00:00Z'
            );
            INSERT INTO paper_memory_cards VALUES
                ('W0KEY01', 'overview', 'Overview text', 1, '2025-01-01T00:00:00Z'),
                ('W0KEY01', 'idea_logic', 'Logic text', 1, '2025-01-01T00:00:00Z');",
        )
        .unwrap();
        drop(conn);
        fs::write(
            ws.join("ai").join("memory-card.json"),
            json!({
                "paper_id": "W0KEY01",
                "facets": {
                    "overview": { "label": "Overview", "content": "Overview text", "revision": 1 },
                    "idea_logic": { "label": "Logic", "content": "Logic text", "revision": 1 }
                }
            })
            .to_string(),
        )
        .unwrap();

        let daemon = NativeControlDaemon::new(None, None);

        // 3. paperforge_pull accepts singular `id` without dumping all facets
        let pull_single = mcp::process_mcp_message(
            &daemon,
            Some(&vault),
            &json!({
                "jsonrpc": "2.0",
                "id": 10,
                "method": "tools/call",
                "params": {
                    "name": "paperforge_pull",
                    "arguments": { "paper_key": "W0KEY01", "kind": "memory", "id": "overview" }
                }
            }),
        )
        .unwrap();
        assert_eq!(pull_single["result"]["isError"], false);
        let pull_single_json: Value =
            serde_json::from_str(pull_single["result"]["content"][0]["text"].as_str().unwrap())
                .unwrap();
        let single_items = pull_single_json["data"]["items"].as_array().unwrap();
        assert_eq!(single_items.len(), 1);
        assert_eq!(single_items[0]["facet"], "overview");

        // Empty `id` fails closed instead of dumping all facets
        let pull_empty_id = mcp::process_mcp_message(
            &daemon,
            Some(&vault),
            &json!({
                "jsonrpc": "2.0",
                "id": 11,
                "method": "tools/call",
                "params": {
                    "name": "paperforge_pull",
                    "arguments": { "paper_key": "W0KEY01", "kind": "memory", "id": "   " }
                }
            }),
        )
        .unwrap();
        assert_eq!(pull_empty_id["result"]["isError"], true);

        // Plural `ids` still works
        let pull_plural = mcp::process_mcp_message(
            &daemon,
            Some(&vault),
            &json!({
                "jsonrpc": "2.0",
                "id": 12,
                "method": "tools/call",
                "params": {
                    "name": "paperforge_pull",
                    "arguments": { "paper_key": "W0KEY01", "kind": "memory", "ids": ["idea_logic"] }
                }
            }),
        )
        .unwrap();
        assert_eq!(pull_plural["result"]["isError"], false);
        let pull_plural_json: Value =
            serde_json::from_str(pull_plural["result"]["content"][0]["text"].as_str().unwrap())
                .unwrap();
        let plural_items = pull_plural_json["data"]["items"].as_array().unwrap();
        assert_eq!(plural_items.len(), 1);
        assert_eq!(plural_items[0]["facet"], "idea_logic");

        // 4. paperforge_log_write forwards `context` and physical-page provenance
        let log_payload = mcp::build_reading_log_payload(
            &vault,
            "W0KEY01",
            &json!({
                "excerpt": "Verbatim clinical quote.",
                "section": "Results",
                "context": "Cohort baseline comparison",
                "usage": "Table 1 reference",
                "page": 4,
                "printed_page": "p. 112",
                "basis": "recorded"
            }),
            &["clinical".to_string()],
        )
        .unwrap();
        assert_eq!(log_payload["context"], "Cohort baseline comparison");
        assert_eq!(log_payload["source"]["physical_page"], 4);
        assert_eq!(log_payload["source"]["printed_page"], "p. 112");
        assert_eq!(log_payload["source"]["basis"], "recorded");
        assert_eq!(log_payload["source"]["path"], "storage:AB12CD34/paper.pdf");

        // 5. paperforge_memory_refine allows custom facet slugs & batch facets[]
        let (single_custom, is_batch_s) = mcp::parse_memory_refine_items(&json!({
            "facet": "biomarker-assay_v2",
            "content": "Measured via ELISA"
        }))
        .unwrap();
        assert!(!is_batch_s);
        assert_eq!(single_custom, vec![("biomarker_assay_v2".to_string(), "Measured via ELISA".to_string())]);

        let (batch_items, is_batch_b) = mcp::parse_memory_refine_items(&json!({
            "facets": [
                { "facet": "overview", "content": "Summary" },
                { "facet": "clinical_endpoints", "content": "OS and PFS" }
            ]
        }))
        .unwrap();
        assert!(is_batch_b);
        assert_eq!(batch_items.len(), 2);
        assert_eq!(batch_items[1].0, "clinical_endpoints");

        assert!(mcp::parse_memory_refine_items(&json!({ "facet": "x", "content": "too short" })).is_err());
        assert!(mcp::parse_memory_refine_items(&json!({ "facet": "bad slug!", "content": "nope" })).is_err());

        // 6. paperforge_deep_read validates action and path-safe key
        let bad_action = mcp::process_mcp_message(
            &daemon,
            Some(&vault),
            &json!({
                "jsonrpc": "2.0",
                "id": 13,
                "method": "tools/call",
                "params": {
                    "name": "paperforge_deep_read",
                    "arguments": { "action": "delete_all", "key": "W0KEY01" }
                }
            }),
        )
        .unwrap();
        assert_eq!(bad_action["result"]["isError"], true);

        let bad_key = mcp::process_mcp_message(
            &daemon,
            Some(&vault),
            &json!({
                "jsonrpc": "2.0",
                "id": 14,
                "method": "tools/call",
                "params": {
                    "name": "paperforge_deep_read",
                    "arguments": { "action": "prepare", "key": "../escape" }
                }
            }),
        )
        .unwrap();
        assert_eq!(bad_key["result"]["isError"], true);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn dispatch_native_reconstruct_status_and_render_roundtrip() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let vault = std::env::temp_dir().join(format!(
            "pf_dispatch_reconstruct_{}_{nanos}",
            std::process::id()
        ));
        let bundle = vault
            .join(".paperforge")
            .join("ocr")
            .join("DSP001")
            .join(".pfocr-bundle");
        fs::create_dir_all(bundle.join("derived")).unwrap();
        let cfg = json!({
            "schema_version": 2,
            "zotero_data_dir": vault.join("no_zotero").to_string_lossy(),
            "vault_config": {
                "system_dir": ".paperforge",
                "literature_dir": "Papers",
                "bases_dir": "Bases",
                "control_dir": "Control",
                "skill_dir": ".agents/skills"
            }
        });
        fs::write(
            vault.join("paperforge.json"),
            serde_json::to_string_pretty(&cfg).unwrap(),
        )
        .unwrap();
        let resolved = json!({
            "doc_id": "DSP001",
            "blocks": [
                {
                    "block_id": "1",
                    "page": 1,
                    "role": "paper_title",
                    "text": "Dispatch Test Paper",
                    "bbox": {"space": "pdf_user", "x0": 54.0, "y0": 80.0, "x1": 540.0, "y1": 115.0},
                    "reading_order": 1,
                    "font_size": 18.0
                },
                {
                    "block_id": "2",
                    "page": 1,
                    "role": "section_heading",
                    "text": "Methods",
                    "bbox": {"space": "pdf_user", "x0": 54.0, "y0": 140.0, "x1": 200.0, "y1": 155.0},
                    "reading_order": 2,
                    "heading_level": 1,
                    "font_size": 12.0
                }
            ]
        });
        fs::write(
            bundle.join("derived").join("resolved_document.json"),
            serde_json::to_string_pretty(&resolved).unwrap(),
        )
        .unwrap();

        let daemon = NativeControlDaemon::new(None, None);
        let status_req = json!({
            "id": "r1",
            "op": "native.reconstruct.status",
            "vault": vault.to_string_lossy(),
            "paper_key": "DSP001"
        });
        let DispatchOutcome::Immediate(st_resp, false) =
            dispatch_request(&daemon, &status_req, None)
        else {
            panic!("expected immediate dispatch for native.reconstruct.status");
        };
        assert_eq!(st_resp["ok"], true, "st_resp={st_resp}");
        let st_body: Value = serde_json::from_str(st_resp["stdout"].as_str().unwrap()).unwrap();
        assert_eq!(st_body["data"]["available"], true);
        assert_eq!(st_body["data"]["preferred_source"], "pfocr_bundle");

        let render_req = json!({
            "id": "r2",
            "op": "native.reconstruct.render",
            "vault": vault.to_string_lossy(),
            "paper_key": "DSP001",
            "layout": "zen",
            "embed": true
        });
        let DispatchOutcome::Immediate(rd_resp, false) =
            dispatch_request(&daemon, &render_req, None)
        else {
            panic!("expected immediate dispatch for native.reconstruct.render");
        };
        assert_eq!(rd_resp["ok"], true, "rd_resp={rd_resp}");
        let rd_body: Value = serde_json::from_str(rd_resp["stdout"].as_str().unwrap()).unwrap();
        assert_eq!(rd_body["data"]["paper_key"], "DSP001");
        assert!(rd_body["data"]["html"]
            .as_str()
            .unwrap()
            .contains("Dispatch Test Paper"));

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn zero_python_cutover_skill_sync_hub_ocr_dry_run_and_unsupported_command_contract() {
        let _lock = ENV_LOCK.lock().unwrap();
        let tmp = env::temp_dir().join(format!("pf-zero-py-cutover-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let pf_home = tmp.join("pf_home");
        let src_skill = tmp.join("packaged_skill");
        let vault = tmp.join("vault");
        fs::create_dir_all(&pf_home).unwrap();
        fs::create_dir_all(&src_skill).unwrap();
        fs::create_dir_all(vault.join(".paperforge/indexes")).unwrap();
        fs::write(src_skill.join("SKILL.md"), "# PaperForge Skill v2.1.11\n").unwrap();
        fs::write(
            vault.join("paperforge.json"),
            json!({
                "schema_version": 2,
                "vault_config": { "system_dir": ".paperforge" },
                "ocr_provider": "paddleocr"
            })
            .to_string(),
        )
        .unwrap();

        let _home_guard = EnvVarGuard::set("PAPERFORGE_HOME", &pf_home);
        let _skill_guard = EnvVarGuard::set("PAPERFORGE_SKILL_SOURCE_DIR", &src_skill);

        let daemon = NativeControlDaemon::new(None, None);

        // 1. `skill sync-hub --json` runs natively without Python and populates ~/.paperforge/skills/paperforge
        let (sync_resp, _) = execute_request(
            &daemon,
            &json!({ "id": "z1", "argv": ["skill", "sync-hub", "--json"] }),
        );
        assert_eq!(sync_resp["exit_code"], 0, "sync_resp={sync_resp}");
        let sync_body: Value = serde_json::from_str(sync_resp["stdout"].as_str().unwrap()).unwrap();
        assert_eq!(sync_body["ok"], true);
        assert_eq!(sync_body["hub_updated"], true);
        assert!(pf_home.join("skills/paperforge/SKILL.md").is_file());
        assert!(pf_home.join("skills/.skill-meta.json").is_file());

        // 2. `ocr --dry-run --json --all` runs natively without Python
        let (ocr_resp, _) = execute_request(
            &daemon,
            &json!({
                "id": "z2",
                "vault": vault.to_string_lossy(),
                "argv": ["ocr", "--dry-run", "--json", "--all"]
            }),
        );
        assert_eq!(ocr_resp["exit_code"], 0, "ocr_resp={ocr_resp}");
        let ocr_body: Value = serde_json::from_str(ocr_resp["stdout"].as_str().unwrap()).unwrap();
        assert_eq!(ocr_body["ok"], true);
        assert_eq!(ocr_body["command"], "ocr");
        assert!(ocr_body["data"]["plan_token"].is_string());

        // 3. Unknown/legacy CLI command returns structured UNSUPPORTED_COMMAND (NEVER NO_PYTHON)
        let (unk_resp, _) = execute_request(
            &daemon,
            &json!({
                "id": "z3",
                "vault": vault.to_string_lossy(),
                "argv": ["legacy-removed-command", "--json"]
            }),
        );
        assert_eq!(unk_resp["exit_code"], 2, "unk_resp={unk_resp}");
        let unk_body: Value = serde_json::from_str(unk_resp["stdout"].as_str().unwrap()).unwrap();
        assert_eq!(unk_body["ok"], false);
        assert_eq!(unk_body["error"]["code"], "UNSUPPORTED_COMMAND");
        assert!(!unk_resp["stderr"].as_str().unwrap().contains("NO_PYTHON"));

        // 4. MCP `paperforge_job(action="index")` is rejected while `status` works natively
        let idx_res = mcp::process_mcp_message(
            &daemon,
            Some(&vault),
            &json!({
                "jsonrpc": "2.0",
                "id": 91,
                "method": "tools/call",
                "params": { "name": "paperforge_job", "arguments": { "action": "index" } }
            }),
        )
        .unwrap();
        assert_eq!(idx_res["result"]["isError"], true);

        let st_res = mcp::process_mcp_message(
            &daemon,
            Some(&vault),
            &json!({
                "jsonrpc": "2.0",
                "id": 92,
                "method": "tools/call",
                "params": { "name": "paperforge_job", "arguments": { "action": "status" } }
            }),
        )
        .unwrap();
        assert_eq!(st_res["result"]["isError"], false);
        let st_text = st_res["result"]["content"][0]["text"].as_str().unwrap();
        let st_json: Value = serde_json::from_str(st_text).unwrap();
        assert_eq!(st_json["data"]["python_worker_available"], false);
        assert!(st_json["data"]["vault_status"].is_object());
        assert!(st_json["data"]["embed_status"].is_object());
        assert!(st_json["data"]["ocr_provider_status"].is_object());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn unknown_op_returns_unknown_op_and_positional_mcp_is_extracted() {
        let daemon = NativeControlDaemon::new(None, None);
        let (resp, shutdown) = execute_request(
            &daemon,
            &json!({ "id": 77, "op": "nonexistent.op.xyz" }),
        );
        assert!(!shutdown);
        assert_eq!(resp["ok"], false, "{resp}");
        assert_eq!(resp["exit_code"], 2, "{resp}");
        assert!(
            resp["stderr"].as_str().unwrap_or("").contains("UNKNOWN_OP"),
            "expected UNKNOWN_OP in stderr, got: {resp}"
        );
        let stdout_val: Value = serde_json::from_str(resp["stdout"].as_str().unwrap()).unwrap();
        assert_eq!(stdout_val["error"]["code"], "UNKNOWN_OP", "{stdout_val}");

        // Positional `mcp` alias is recognized with and without leading `--vault`
        assert_eq!(
            extract_leading_subcommand(&["mcp".into()]),
            Some("mcp")
        );
        assert_eq!(
            extract_leading_subcommand(&["--vault".into(), "/tmp/v".into(), "mcp".into()]),
            Some("mcp")
        );
        assert_eq!(
            extract_leading_subcommand(&["--vault=/tmp/v".into(), "mcp".into()]),
            Some("mcp")
        );

        // Live daemon --stdio RPC dispatch reports daemon_alive: true for agent-brief even without .daemon-state.json
        let tmp = env::temp_dir().join(format!("pf-main-brief-alive-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(tmp.join(".paperforge").join("indexes")).unwrap();
        fs::write(
            tmp.join("paperforge.json"),
            r#"{"schema_version":2,"vault_config":{"system_dir":".paperforge"}}"#,
        )
        .unwrap();
        let (brief_resp, _) = execute_request(
            &daemon,
            &json!({
                "id": 78,
                "vault": tmp.to_string_lossy(),
                "argv": ["agent-brief", "--json"],
            }),
        );
        assert_eq!(brief_resp["exit_code"], 0, "{brief_resp}");
        let brief_val: Value =
            serde_json::from_str(brief_resp["stdout"].as_str().unwrap()).unwrap();
        assert_eq!(
            brief_val["data"]["runtime"]["daemon_alive"], true,
            "live daemon RPC must report daemon_alive=true: {brief_val}"
        );
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn fetch_unlock_and_configure_dispatch_deferred_off_rpc_thread() {
        let daemon = NativeControlDaemon::new(None, None);
        let (tx, rx) = std::sync::mpsc::channel::<Value>();
        let sink_unlock: PushSink = {
            let tx = tx.clone();
            Arc::new(move |frame: Value| {
                let _ = tx.send(frame);
            })
        };
        let out_unlock = dispatch_request(
            &daemon,
            &json!({ "id": "u1", "op": "native.fetch.unlock" }),
            Some(sink_unlock),
        );
        assert!(
            matches!(out_unlock, DispatchOutcome::Deferred),
            "native.fetch.unlock must dispatch as Deferred so waiting for Chrome never freezes the RPC loop"
        );
        let resp_unlock = rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("deferred unlock response delivered");
        assert_eq!(resp_unlock["id"], "u1");

        let sink_cfg: PushSink = {
            let tx = tx.clone();
            Arc::new(move |frame: Value| {
                let _ = tx.send(frame);
            })
        };
        let out_cfg = dispatch_request(
            &daemon,
            &json!({ "id": "c1", "op": "native.fetch.configure", "institution_mode": "invalid_mode_for_fast_validation" }),
            Some(sink_cfg),
        );
        assert!(
            matches!(out_cfg, DispatchOutcome::Deferred),
            "native.fetch.configure must dispatch as Deferred so cold preset loading never blocks the RPC loop"
        );
        let resp_cfg = rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("deferred configure response delivered");
        assert_eq!(resp_cfg["id"], "c1");
    }

    #[test]
    fn provider_reconstruct_trans_and_probe_cli_dispatch_deferred() {
        let daemon = NativeControlDaemon::new(None, None);
        let (tx, rx) = std::sync::mpsc::channel::<Value>();
        let make_sink = || -> PushSink {
            let tx_c = tx.clone();
            Arc::new(move |frame: Value| {
                let _ = tx_c.send(frame);
            })
        };

        let cases = vec![
            json!({ "id": "p1", "op": "native.provider.models", "service": "trans", "base_url": "ftp://invalid" }),
            json!({ "id": "p2", "op": "native.provider.test", "service": "easyscholar", "api_key": "" }),
            json!({ "id": "r1", "op": "native.reconstruct.render", "paper_key": "NOPE" }),
            json!({ "id": "t1", "op": "native.trans.render", "paper_key": "NOPE" }),
            json!({ "id": "a1", "argv": ["auth", "status", "--json"] }),
        ];
        for req in cases {
            let id = req["id"].clone();
            let out = dispatch_request(&daemon, &req, Some(make_sink()));
            assert!(
                matches!(out, DispatchOutcome::Deferred),
                "expected Deferred for {req}"
            );
            let resp = rx
                .recv_timeout(std::time::Duration::from_secs(5))
                .expect("deferred response delivered");
            assert_eq!(resp["id"], id);
        }
    }

    #[test]
    fn quarantine_clear_honors_singular_key_and_refuses_implicit_wipe_and_cancel_accepts_op_id() {
        let tmp = env::temp_dir().join(format!("pf-proto08-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let idx = tmp.join(".paperforge").join("indexes");
        fs::create_dir_all(&idx).unwrap();
        let db = idx.join("paperforge.db");
        {
            let conn = Connection::open(&db).unwrap();
            conn.execute_batch(
                "CREATE TABLE ocr_catalog (
                    zotero_key TEXT PRIMARY KEY,
                    upgrade_error_class TEXT,
                    upgrade_error_code TEXT,
                    upgrade_error_msg TEXT,
                    upgrade_failed_sig TEXT,
                    upgrade_retry_count INTEGER
                );
                INSERT INTO ocr_catalog VALUES ('K1','fatal','E1','bad','s1',2);
                INSERT INTO ocr_catalog VALUES ('K2','fatal','E2','bad','s2',2);",
            )
            .unwrap();
        }
        let daemon = NativeControlDaemon::new(None, None);

        // Missing key/keys without all=true must fail closed
        let (bad, _) = execute_request(
            &daemon,
            &json!({ "id": "q0", "op": "ocr.upgrade_clear_quarantine", "vault": tmp.to_string_lossy(), "keys": [] }),
        );
        assert_eq!(bad["ok"], false, "empty keys without all=true must fail: {bad}");

        // Singular `key` clears ONLY K1, never K2
        let (ok_one, _) = execute_request(
            &daemon,
            &json!({ "id": "q1", "op": "ocr.upgrade_clear_quarantine", "vault": tmp.to_string_lossy(), "key": "K1" }),
        );
        assert_eq!(ok_one["ok"], true, "{ok_one}");
        {
            let conn = Connection::open(&db).unwrap();
            let k1: String = conn.query_row("SELECT upgrade_error_class FROM ocr_catalog WHERE zotero_key='K1'", [], |r| r.get(0)).unwrap();
            let k2: String = conn.query_row("SELECT upgrade_error_class FROM ocr_catalog WHERE zotero_key='K2'", [], |r| r.get(0)).unwrap();
            assert_eq!(k1, "");
            assert_eq!(k2, "fatal", "K2 must remain quarantined when singular key=K1 is cleared");
        }

        // storage.op.cancel accepts op_id
        let (cancel_resp, _) = execute_request(
            &daemon,
            &json!({ "id": "c1", "op": "storage.op.cancel", "vault": tmp.to_string_lossy(), "op_id": "probe_0" }),
        );
        assert_eq!(cancel_resp["ok"], true, "{cancel_resp}");

        // CLI response includes `ok` field
        let (ver_resp, _) = execute_request(
            &daemon,
            &json!({ "id": "v1", "argv": ["--version"] }),
        );
        assert_eq!(ver_resp["ok"], true);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn read_bounded_line_rejects_oversized_stdio_line() {
        let mut cursor = io::Cursor::new(&b"0123456789\n{\"ping\":1}\n"[..]);
        let err = read_bounded_line(&mut cursor, 5).expect_err("line > 5 bytes must fail");
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
        let next = read_bounded_line(&mut cursor, 64).unwrap().unwrap();
        assert_eq!(next.trim(), "{\"ping\":1}");
    }

    #[test]
    fn finalize_heavy_cutover_with_barrier_acquires_and_releases_guard() {
        let tmp = std::env::temp_dir().join(format!(
            "pf-finalize-barrier-test-{}-{}",
            std::process::id(),
            crate::platform::now_unix_secs() as u64
        ));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(tmp.join(".paperforge")).unwrap();
        let daemon = NativeControlDaemon::new(None, None);
        assert!(daemon.has_exclusive_barrier(&tmp).is_none());

        // Even when no legacy directory exists, the guard is acquired during
        // finalization and released cleanly before returning (prior to relaunch).
        let _ = finalize_heavy_cutover_with_barrier(&daemon, &tmp, None);
        assert!(
            daemon.has_exclusive_barrier(&tmp).is_none(),
            "ExclusiveBarrierGuard must be dropped before relaunching Obsidian"
        );

        // Verify the guard actively blocks concurrent ops while held and releases on drop.
        {
            let _guard = daemon.acquire_exclusive_barrier_guard(
                &tmp,
                "heavy_cutover_finalize_parent_exit",
            );
            assert_eq!(
                daemon.has_exclusive_barrier(&tmp).as_deref(),
                Some("heavy_cutover_finalize_parent_exit")
            );
        }
        assert!(daemon.has_exclusive_barrier(&tmp).is_none());

        let _ = fs::remove_dir_all(&tmp);
    }
}

