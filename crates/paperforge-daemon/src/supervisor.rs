//! Low-Memory Resident Supervisor, Bounded LRU Vault Cache, Notice Center,
//! Ephemeral Python Worker Supervision, and On-Demand Python Delegation.

use crate::config_ops::{pf_err, strip_verbatim_prefix, PF_VERSION};
use crate::platform::{
    atomic_write_bytes, attach_child_to_job, configure_worker_command, current_ppid, is_pid_alive,
    kill_pid_tree, kill_process_tree, now_unix_secs, process_rss_bytes, MutexRecoverExt,
};
use crate::query_ops::{open_readonly_db, read_state_seq, resolve_engine_dir};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::env;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

const MAX_CACHED_VAULTS: usize = 4;
const MAX_SNAPSHOT_CACHE: usize = 2;
const MAX_WORKSPACES_PER_VAULT: usize = 2048;
const MAX_NOTICES: usize = 100;
const MAX_RECENT_JOBS: usize = 25;
const MAX_INDEX_SETTLEMENT_BYTES: u64 = 1024 * 1024;

/// Mirrors Python `_STALE_DOWNLOAD_SECONDS`: a disk "downloading" state older
/// than this with no active install owner is an interrupted download, never
/// a live one. A paused vault likewise owns no download.
pub(crate) const STALE_DOWNLOAD_SECONDS: f64 = 180.0;

pub(crate) fn download_state_is_interrupted(
    saved_status: &str,
    updated_at: f64,
    now: f64,
    has_owner: bool,
    paused: bool,
) -> bool {
    saved_status == "downloading"
        && !has_owner
        && (paused || (updated_at > 0.0 && now - updated_at > STALE_DOWNLOAD_SECONDS))
}

fn index_settlement_paths(vault: &Path) -> Vec<PathBuf> {
    let dir = resolve_engine_dir(vault)
        .join("indexes")
        .join(".index-settlements");
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut paths: Vec<_> = entries
        .filter_map(Result::ok)
        .filter(|entry| {
            let name = entry.file_name();
            let name = name.to_str().unwrap_or("");
            name.starts_with("settled-")
                && name.ends_with(".json")
                && entry.file_type().is_ok_and(|kind| kind.is_file())
        })
        .map(|entry| entry.path())
        .collect();
    paths.sort_unstable();
    paths
}

fn persist_index_settlement(vault: &Path, job: &Value) -> std::io::Result<()> {
    let indexes = resolve_engine_dir(vault).join("indexes");
    if !indexes.is_dir() {
        return Ok(());
    }
    let mut record = job.clone();
    // Do not persist worker stderr, argument vectors, or authorization tokens.
    record["error"] = Value::Null;
    let data = serde_json::to_vec(&record)?;
    if data.len() as u64 > MAX_INDEX_SETTLEMENT_BYTES {
        return Err(std::io::Error::other(
            "index settlement exceeds retention limit",
        ));
    }
    let finished_us = (job["finished_at"].as_f64().unwrap_or_default() * 1_000_000.0) as u64;
    let id = job["job_id"].as_str().unwrap_or_default();
    let path = indexes
        .join(".index-settlements")
        .join(format!("settled-{finished_us:020}-{id}.json"));
    atomic_write_bytes(&path, &data)?;
    // Distinct filenames prevent concurrent daemons from overwriting settlements.
    let paths = index_settlement_paths(vault);
    for old in paths
        .iter()
        .take(paths.len().saturating_sub(MAX_RECENT_JOBS))
    {
        let _ = fs::remove_file(old);
    }
    Ok(())
}

fn read_index_settlements(vault: &Path, vault_key: &str) -> Vec<Value> {
    index_settlement_paths(vault)
        .into_iter()
        .rev()
        .take(MAX_RECENT_JOBS)
        .filter_map(|path| {
            let f = fs::File::open(path).ok()?;
            if f.metadata().ok()?.len() > MAX_INDEX_SETTLEMENT_BYTES {
                return None;
            }
            let job: Value = serde_json::from_reader(f).ok()?;
            (job["vault"].as_str() == Some(vault_key)
                && matches!(
                    job["status"].as_str(),
                    Some("succeeded" | "failed" | "cancelled")
                ))
            .then_some(job)
        })
        .collect()
}

/// Aggregate admission for raster-capable jobs (MuPDF `get_pixmap` paths).
///
/// Each admitted job reserves at most one live `PageRenderContext`
/// (`paperforge/worker/ocr_objects.py`, default 64 MiB pixel bytes,
/// `width*height*3`, LRU-evicted, oversized pages refused without
/// allocating). The reservation here bounds aggregate *pixel* bytes
/// (`MAX_CONCURRENT_RASTER_JOBS * RASTER_JOB_PIXEL_BUDGET_BYTES`), not
/// process RSS: RSS also covers the Python interpreter, MuPDF internals,
/// PIL copies and allocator overhead, so no global RSS bound is promised.
/// The reservation IS the `active_jobs` entry itself, so settlement,
/// cancel-settlement and `spawn_failed` removal release it with no
/// separate counter to leak.
const MAX_CONCURRENT_RASTER_JOBS: usize = 2;
const RASTER_JOB_PIXEL_BUDGET_BYTES: u64 = 64 * 1024 * 1024;

/// Kinds whose Python route can construct a `PageRenderContext` or call
/// `get_pixmap`/`render_pdf_page_cached` today:
/// - `ocr` (incl. `ocr rebuild`/`redo`): one ctx per rebuild session in
///   `ocr.py` (closed before the second phase), plus one shared ctx inside
///   `extract_and_write_objects` (2 threads, still one ctx) — sequential,
///   so at most one live ctx per job.
/// - `index`: same OCR stage transitively.
/// - `upgrade.heal`: `--backfill-ocr` rebuilds derived layers (same path
///   as above); `--page-cache-audit-only` renders live pages for
///   byte-compare in `ocr_page_cache_migration.rs`. Conservative: admit as
///   raster even when a given heal touches no pages.
/// `embed`/`memory`/`sync`/search never raster. Per-request previews
/// (`annotations_service`, `pdf_vision`) raster outside daemon jobs and are
/// out of scope for this admission.
pub fn is_raster_capable_kind(kind: &str) -> bool {
    matches!(kind, "ocr" | "index" | "index.run" | "upgrade.heal")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum JobStatus {
    Queued,
    Running,
    Cancelling,
    Succeeded,
    Failed,
    Cancelled,
}

impl JobStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            JobStatus::Queued => "queued",
            JobStatus::Running => "running",
            JobStatus::Cancelling => "cancelling",
            JobStatus::Succeeded => "succeeded",
            JobStatus::Failed => "failed",
            JobStatus::Cancelled => "cancelled",
        }
    }

    pub fn is_terminal(&self) -> bool {
        matches!(
            self,
            JobStatus::Succeeded | JobStatus::Failed | JobStatus::Cancelled
        )
    }
}

pub fn append_stderr_tail(buf: &mut String, line: &str, max_bytes: usize) {
    buf.push_str(line);
    buf.push('\n');
    if buf.len() > max_bytes {
        let mut drain_to = buf.len() - max_bytes;
        while drain_to < buf.len() && !buf.is_char_boundary(drain_to) {
            drain_to += 1;
        }
        buf.drain(..drain_to);
    }
}

/// Extract a concise, single-line error reason from raw stderr without leaking
/// multi-line Python tracebacks into user-facing notices.
pub fn summarize_stderr_line(stderr: &str, rc: i32) -> String {
    let lines: Vec<&str> = stderr
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    let is_noise = |line: &str| {
        line.starts_with("Traceback (")
            || line.starts_with("File \"")
            || line.chars().all(|c| c == '^' || c == '~' || c == ' ')
    };
    let is_info_log = |line: &str| line.starts_with("INFO:") || line.starts_with("DEBUG:");
    let is_error_like = |line: &str| {
        let low = line.to_ascii_lowercase();
        line.starts_with("ERROR:")
            || low.contains("exception")
            || low.contains("bad allocation")
            || low.contains("traceback")
            || low.contains("error:")
            || low.contains("failed")
    };
    for line in lines.iter().rev() {
        if is_noise(line) || is_info_log(line) {
            continue;
        }
        if is_error_like(line) {
            return line.chars().take(220).collect();
        }
    }
    for line in lines.iter().rev() {
        if is_noise(line) || is_info_log(line) {
            continue;
        }
        return line.chars().take(220).collect();
    }
    if let Some(last) = lines.last() {
        return last.chars().take(220).collect();
    }
    format!("exit code {rc}")
}

/// Parsed `PF_PROGRESS:{...}` stderr telemetry line from a Python worker.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PfProgressEvent {
    pub phase: String,
    pub current: i64,
    pub total: i64,
    pub detail: String,
}

/// Parse one `PF_PROGRESS:` stderr line; `None` for ordinary diagnostics
/// (which must stay on the stderr tail untouched) or malformed payloads.
/// Missing fields fall back to `last_cur`/`last_tot`, phase to `"starting"`.
pub fn parse_pf_progress_line(line: &str, last_cur: i64, last_tot: i64) -> Option<PfProgressEvent> {
    let raw_json = line.trim().strip_prefix("PF_PROGRESS:")?;
    let ev = serde_json::from_str::<Value>(raw_json.trim()).ok()?;
    Some(PfProgressEvent {
        phase: ev
            .get("phase")
            .and_then(|v| v.as_str())
            .unwrap_or("starting")
            .to_string(),
        current: ev
            .get("current")
            .and_then(|v| v.as_i64())
            .unwrap_or(last_cur),
        total: ev.get("total").and_then(|v| v.as_i64()).unwrap_or(last_tot),
        detail: ev
            .get("detail")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
    })
}

pub fn infer_kind_and_scope(
    argv: &[String],
    explicit_kind: Option<&str>,
    priority_key: Option<&str>,
) -> (String, String) {
    let kind = if let Some(k) = explicit_kind.filter(|s| !s.trim().is_empty()) {
        k.trim().to_string()
    } else if argv.first().map(|s| s.as_str()) == Some("action")
        && argv.get(1).map(|s| s.as_str()) == Some("run")
    {
        match argv.get(2).map(|s| s.as_str()).unwrap_or("") {
            a if a.starts_with("ocr.") => "ocr".to_string(),
            a if a.starts_with("memory.") => "embed".to_string(),
            a if a.starts_with("library.") => "sync".to_string(),
            other if !other.is_empty() => other.to_string(),
            _ => "action".to_string(),
        }
    } else if argv.first().map(|s| s.as_str()) == Some("upgrade") {
        "upgrade.heal".to_string()
    } else {
        argv.first()
            .cloned()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "task".to_string())
    };

    if let Some(pk) = priority_key.filter(|s| !s.trim().is_empty()) {
        return (kind, format!("key:{}", pk.trim()));
    }
    let mut keys: Vec<String> = Vec::new();
    let mut i = 0;
    while i < argv.len() {
        let arg = argv[i].as_str();
        if matches!(arg, "--keys" | "--key" | "--paper" | "--priority-key") {
            if let Some(val) = argv.get(i + 1) {
                keys.push(val.trim().to_string());
                i += 1;
            }
        } else if let Some(rest) = arg
            .strip_prefix("--keys=")
            .or_else(|| arg.strip_prefix("--key="))
            .or_else(|| arg.strip_prefix("--paper="))
            .or_else(|| arg.strip_prefix("--priority-key="))
        {
            keys.push(rest.trim().to_string());
        }
        i += 1;
    }
    let scope_key = if !keys.is_empty() {
        keys.sort();
        keys.dedup();
        format!("keys:{}", keys.join(","))
    } else {
        "vault".to_string()
    };
    (kind, scope_key)
}

/// Extract `--plan-token` from worker argv and hash it into a non-reversible
/// 16-hex-char digest so active/settled jobs can deduplicate duplicate
/// submissions without ever persisting or exposing raw authorization tokens.
pub fn extract_plan_token_digest(argv: &[String]) -> Option<String> {
    use sha2::{Digest, Sha256};

    let mut raw: Option<&str> = None;
    let mut i = 0;
    while i < argv.len() {
        let arg = argv[i].as_str();
        if arg == "--plan-token" {
            if let Some(val) = argv.get(i + 1) {
                raw = Some(val.as_str());
                break;
            }
        } else if let Some(rest) = arg.strip_prefix("--plan-token=") {
            raw = Some(rest);
            break;
        }
        i += 1;
    }
    let tok = raw?.trim();
    if tok.is_empty() {
        return None;
    }
    let mut hasher = Sha256::new();
    hasher.update(tok.as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(16);
    for b in &digest[..8] {
        hex.push_str(&format!("{b:02x}"));
    }
    Some(hex)
}

#[derive(Clone)]
pub struct VaultCacheEntry {
    pub vault_key: String,
    pub last_seq: i64,
    pub workspace_map: HashMap<String, String>,
    pub ocr_salvage_counts: HashMap<String, i64>,
    pub hits: u64,
    pub misses: u64,
    pub refreshed_at: f64,
    pub last_access: Instant,
}

pub struct JobRecord {
    pub job_id: String,
    pub trace_id: String,
    pub vault: String,
    pub kind: String,
    pub scope_key: String,
    pub source: String,
    pub stream_id: Option<String>,
    pub status: JobStatus,
    pub current: i64,
    pub total: i64,
    pub phase: String,
    pub item_id: String,
    pub priority_key: Option<String>,
    pub started_at: f64,
    pub finished_at: Option<f64>,
    pub exit_code: Option<i32>,
    pub error: String,
    pub stderr_tail: String,
    pub pid: Option<u32>,
    pub child: Option<Child>,
    pub cancel_flag: Option<Arc<AtomicBool>>,
    pub runtime_child_pid: Option<Arc<AtomicU32>>,
    pub plan_token_digest: Option<String>,
}

impl JobRecord {
    /// Strict finite-state transition gate: terminal states are immutable.
    pub fn transition(&mut self, next: JobStatus) -> Result<(), String> {
        if self.status == next {
            return Ok(());
        }
        let legal = match (self.status, next) {
            (
                JobStatus::Queued,
                JobStatus::Running
                | JobStatus::Cancelling
                | JobStatus::Cancelled
                | JobStatus::Failed,
            ) => true,
            (
                JobStatus::Running,
                JobStatus::Cancelling
                | JobStatus::Succeeded
                | JobStatus::Failed
                | JobStatus::Cancelled,
            ) => true,
            (
                JobStatus::Cancelling,
                JobStatus::Cancelled | JobStatus::Succeeded | JobStatus::Failed,
            ) => true,
            _ => false,
        };
        if legal {
            self.status = next;
            Ok(())
        } else {
            Err(format!(
                "illegal job state transition: {} -> {}",
                self.status.as_str(),
                next.as_str()
            ))
        }
    }

    pub fn to_json(&self) -> Value {
        let duration_ms = self
            .finished_at
            .map(|fin| ((fin - self.started_at).max(0.0) * 1000.0).round() as u64);
        json!({
            "job_id": self.job_id,
            "trace_id": self.trace_id,
            "vault": self.vault,
            "kind": self.kind,
            "scope_key": self.scope_key,
            "source": self.source,
            "stream_id": self.stream_id,
            "status": self.status.as_str(),
            "current": self.current,
            "total": self.total,
            "phase": self.phase,
            "item_id": self.item_id,
            "priority_key": self.priority_key,
            "started_at": self.started_at,
            "finished_at": self.finished_at,
            "duration_ms": duration_ms,
            "exit_code": self.exit_code,
            "error": self.error,
            "pid": self.pid,
            "plan_token_digest": self.plan_token_digest,
        })
    }
}

/// Drain a supervised worker's stderr: relay `PF_PROGRESS:` telemetry onto the
/// active job (throttled `task.updated`, >=120ms or on phase change) and keep
/// every ordinary diagnostic line on the job's stderr tail.
fn spawn_supervised_stderr_drain(
    err_pipe: std::process::ChildStderr,
    job: Arc<Mutex<JobRecord>>,
    daemon: NativeControlDaemon,
) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        let reader = BufReader::new(err_pipe);
        let mut last_phase = String::new();
        let mut last_emit: Option<Instant> = None;
        for line in reader.lines().map_while(Result::ok) {
            if line.trim_start().starts_with("PF_PROGRESS:") {
                let (last_cur, last_tot) = {
                    let j = job.lock_recover();
                    (j.current, j.total)
                };
                if let Some(ev) = parse_pf_progress_line(&line, last_cur, last_tot) {
                    let should_emit = ev.phase != last_phase
                        || last_emit.map_or(true, |t| t.elapsed() >= Duration::from_millis(120));
                    let snap = {
                        let mut j = job.lock_recover();
                        j.phase = ev.phase.clone();
                        j.current = ev.current;
                        j.total = ev.total;
                        if !ev.detail.is_empty() {
                            j.item_id = ev.detail.clone();
                        }
                        (should_emit && !j.status.is_terminal())
                            .then(|| (j.vault.clone(), j.to_json()))
                    };
                    if should_emit {
                        last_phase = ev.phase;
                        last_emit = Some(Instant::now());
                        if let Some((vault, snap)) = snap {
                            daemon.emit_push("task.updated", Some(&vault), snap);
                        }
                    }
                    continue;
                }
            }
            let mut j = job.lock_recover();
            append_stderr_tail(&mut j.stderr_tail, &line, 8000);
        }
    })
}

pub type PushSink = Arc<dyn Fn(Value) + Send + Sync>;

#[derive(Clone)]
struct CachedBaseSnapshot {
    vault_key: String,
    fingerprint: (i64, u64, u64, u64, u64, u64, u64, u64, u64),
    verify_epoch: u64,
    payload: (i32, String, String),
    last_access: Instant,
}

struct WarmWorkerHandle {
    child: Child,
    stdin: std::process::ChildStdin,
    stdout: BufReader<std::process::ChildStdout>,
}

struct InnerState {
    started_at: f64,
    parent_pid: Option<u32>,
    initial_ppid: Option<u32>,
    event_seq: u64,
    job_counter: u64,
    trace_counter: u64,
    notice_counter: u64,
    push_sink: Option<PushSink>,
    vault_lru: VecDeque<VaultCacheEntry>,
    base_snapshot_cache: VecDeque<CachedBaseSnapshot>,
    verify_epochs: HashMap<String, u64>,
    bg_verify_active: std::collections::HashSet<String>,
    notices: VecDeque<Value>,
    active_jobs: HashMap<String, Arc<Mutex<JobRecord>>>,
    delegated_pids: HashMap<u32, String>,
    active_retrieve_pids: HashMap<u32, String>,
    latest_retrieve_seq: HashMap<String, u64>,
    auto_embed_cooldowns: HashMap<String, Instant>,
    auto_embed_failures: HashMap<String, u32>,
    auto_embed_settled: HashMap<String, (i64, i64, i64, String)>,
    deferred_auto_embed: std::collections::HashSet<String>,
    recent_jobs: VecDeque<Value>,
    exclusive_barriers: HashMap<String, String>,
    followup_heal_priority: HashMap<String, String>,
    lazy_structure_cooldowns: HashMap<String, u64>,
}

struct LocalModelSpec {
    model_id: String,
    endpoint: String,
    model_dir: PathBuf,
    is_fast: bool,
    est_sec_per_paper: f64,
}

impl LocalModelSpec {
    fn files_ready_and_bytes(&self) -> (bool, u64) {
        let tok_path = self.model_dir.join("tokenizer.json");
        let tok_len = fs::metadata(&tok_path).map(|m| m.len()).unwrap_or(0);
        let weight_candidates: &[&str] = if self.is_fast {
            &["embeddings.fp16.npy", "model.safetensors"]
        } else {
            &["model_fp16.onnx", "model_int8.onnx"]
        };
        let mut weight_len = 0u64;
        for name in weight_candidates {
            let p = self.model_dir.join(name);
            if p.is_file() {
                let sz = fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
                if sz > 0 {
                    weight_len = sz;
                    break;
                }
            }
        }
        let ready = tok_path.is_file() && tok_len > 0 && weight_len > 0;
        (ready, if ready { tok_len + weight_len } else { 0 })
    }
}

#[derive(Clone)]
pub struct NativeControlDaemon {
    inner: Arc<Mutex<InnerState>>,
    warm_worker: Arc<Mutex<Option<WarmWorkerHandle>>>,
    storage_manager: crate::storage_ops::StorageManager,
    activity_runtime: Arc<crate::activity_runtime::ActivityRuntime>,
    vault_world: Arc<crate::vault_world::VaultWorldManager>,
    sdk_bridge: crate::sdk_bridge::SdkBridge,
    embed_bridge: crate::embed_bridge::EmbedBridge,
}

impl NativeControlDaemon {
    pub fn new(parent_pid: Option<u32>, push_sink: Option<PushSink>) -> Self {
        let activity_runtime = crate::activity_runtime::ActivityRuntime::new();
        let vault_world = Arc::new(crate::vault_world::VaultWorldManager::new(
            activity_runtime.clone(),
        ));
        let sdk_bridge = crate::sdk_bridge::SdkBridge::new_managed();
        let embed_bridge = crate::embed_bridge::EmbedBridge::new_managed();
        Self {
            inner: Arc::new(Mutex::new(InnerState {
                started_at: now_unix_secs(),
                parent_pid,
                initial_ppid: current_ppid(),
                event_seq: 0,
                job_counter: 0,
                trace_counter: 0,
                notice_counter: 0,
                push_sink,
                vault_lru: VecDeque::new(),
                base_snapshot_cache: VecDeque::new(),
                verify_epochs: HashMap::new(),
                bg_verify_active: std::collections::HashSet::new(),
                notices: VecDeque::new(),
                active_jobs: HashMap::new(),
                delegated_pids: HashMap::new(),
                active_retrieve_pids: HashMap::new(),
                latest_retrieve_seq: HashMap::new(),
                auto_embed_cooldowns: HashMap::new(),
                auto_embed_failures: HashMap::new(),
                auto_embed_settled: HashMap::new(),
                deferred_auto_embed: std::collections::HashSet::new(),
                recent_jobs: VecDeque::new(),
                exclusive_barriers: HashMap::new(),
                followup_heal_priority: HashMap::new(),
                lazy_structure_cooldowns: HashMap::new(),
            })),
            warm_worker: Arc::new(Mutex::new(None)),
            storage_manager: crate::storage_ops::StorageManager::new(),
            activity_runtime,
            vault_world,
            sdk_bridge,
            embed_bridge,
        }
    }

    pub fn sdk_bridge(&self) -> &crate::sdk_bridge::SdkBridge {
        &self.sdk_bridge
    }

    pub fn embed_bridge(&self) -> &crate::embed_bridge::EmbedBridge {
        &self.embed_bridge
    }

    pub fn storage_manager(&self) -> &crate::storage_ops::StorageManager {
        &self.storage_manager
    }

    pub fn vault_world(&self) -> &Arc<crate::vault_world::VaultWorldManager> {
        &self.vault_world
    }

    pub fn activity_runtime(&self) -> &Arc<crate::activity_runtime::ActivityRuntime> {
        &self.activity_runtime
    }

    pub fn next_trace_id(&self, caller_trace: Option<&str>) -> String {
        if let Some(t) = caller_trace.map(str::trim).filter(|s| !s.is_empty()) {
            return t.to_string();
        }
        let mut g = self.inner.lock_recover();
        g.trace_counter += 1;
        format!("tr_{}_{}", std::process::id(), g.trace_counter)
    }

    pub fn norm_vault(vault: &Path) -> String {
        let abs = fs::canonicalize(vault).unwrap_or_else(|_| vault.to_path_buf());
        strip_verbatim_prefix(&abs).to_string_lossy().into_owned()
    }

    /// Resolve optional published Python interpreter (`PAPERFORGE_PYTHON_EXE` or `~/.paperforge/runtime/pointer.json`).
    pub fn resolve_python_exe() -> Option<PathBuf> {
        if let Ok(env_py) = env::var("PAPERFORGE_PYTHON_EXE") {
            let p = PathBuf::from(env_py.trim());
            if p.is_file() {
                return Some(p);
            }
        }
        let ptr_path = crate::mcp::paperforge_home_dir()?
            .join("runtime")
            .join("pointer.json");
        let raw = fs::read_to_string(ptr_path).ok()?;
        let val: Value = serde_json::from_str(&raw).ok()?;
        if val.get("schema_version").and_then(|v| v.as_i64()) != Some(1) {
            return None;
        }
        let py = PathBuf::from(val.get("python_path")?.as_str()?);
        if py.is_file() {
            Some(py)
        } else {
            None
        }
    }

    pub fn emit_push(&self, event: &str, vault: Option<&str>, data: Value) {
        let (seq, sink) = {
            let mut g = self.inner.lock_recover();
            g.event_seq += 1;
            (g.event_seq, g.push_sink.clone())
        };
        if let Some(s) = sink {
            s(json!({
                "event": event,
                "seq": seq,
                "ts": now_unix_secs(),
                "vault": vault,
                "data": data,
            }));
        }
    }

    fn query_bounded_sqlite(vault: &Path) -> (HashMap<String, String>, HashMap<String, i64>) {
        let mut ws_map = HashMap::new();
        let mut ocr_counts = HashMap::new();
        let db_path = resolve_engine_dir(vault)
            .join("indexes")
            .join("paperforge.db");
        let Some(conn) = open_readonly_db(&db_path) else {
            return (ws_map, ocr_counts);
        };
        if let Ok(mut st) = conn.prepare(&format!(
            "SELECT zotero_key, workspace_relpath FROM workspace_registry LIMIT {MAX_WORKSPACES_PER_VAULT}"
        )) {
            if let Ok(rows) = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) {
                for r in rows.flatten() {
                    ws_map.insert(r.0, r.1);
                }
            }
        }
        if let Ok(mut st) =
            conn.prepare("SELECT salvage_action, COUNT(*) FROM ocr_catalog GROUP BY salvage_action")
        {
            if let Ok(rows) =
                st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))
            {
                for r in rows.flatten() {
                    ocr_counts.insert(r.0, r.1);
                }
            }
        }
        (ws_map, ocr_counts)
    }

    pub fn get_or_refresh_vault(&self, vault: &Path) -> VaultCacheEntry {
        let vkey = Self::norm_vault(vault);
        let (seq, _) = read_state_seq(vault);
        {
            let mut g = self.inner.lock_recover();
            if let Some(pos) = g.vault_lru.iter().position(|e| e.vault_key == vkey) {
                if g.vault_lru[pos].last_seq == seq {
                    if let Some(mut entry) = g.vault_lru.remove(pos) {
                        entry.hits += 1;
                        entry.last_access = Instant::now();
                        let cloned = entry.clone();
                        g.vault_lru.push_back(entry);
                        return cloned;
                    }
                }
            }
        }

        let (ws_map, ocr_counts) = Self::query_bounded_sqlite(vault);
        let (out_entry, prev_seq) = {
            let mut g = self.inner.lock_recover();
            if let Some(pos) = g.vault_lru.iter().position(|e| e.vault_key == vkey) {
                if let Some(mut entry) = g.vault_lru.remove(pos) {
                    let prev = entry.last_seq;
                    entry.misses += 1;
                    entry.last_seq = seq;
                    entry.workspace_map = ws_map;
                    entry.ocr_salvage_counts = ocr_counts;
                    entry.refreshed_at = now_unix_secs();
                    entry.last_access = Instant::now();
                    let cloned = entry.clone();
                    g.vault_lru.push_back(entry);
                    (cloned, Some(prev))
                } else {
                    while g.vault_lru.len() >= MAX_CACHED_VAULTS {
                        g.vault_lru.pop_front();
                    }
                    let entry = VaultCacheEntry {
                        vault_key: vkey.clone(),
                        last_seq: seq,
                        workspace_map: ws_map,
                        ocr_salvage_counts: ocr_counts,
                        hits: 0,
                        misses: 1,
                        refreshed_at: now_unix_secs(),
                        last_access: Instant::now(),
                    };
                    let cloned = entry.clone();
                    g.vault_lru.push_back(entry);
                    (cloned, None)
                }
            } else {
                while g.vault_lru.len() >= MAX_CACHED_VAULTS {
                    g.vault_lru.pop_front();
                }
                let entry = VaultCacheEntry {
                    vault_key: vkey.clone(),
                    last_seq: seq,
                    workspace_map: ws_map,
                    ocr_salvage_counts: ocr_counts,
                    hits: 0,
                    misses: 1,
                    refreshed_at: now_unix_secs(),
                    last_access: Instant::now(),
                };
                let cloned = entry.clone();
                g.vault_lru.push_back(entry);
                (cloned, None)
            }
        };

        if let Some(prev) = prev_seq {
            if prev >= 0 && prev != seq {
                self.emit_push("state.changed", Some(&vkey), json!({ "seq": seq }));
            }
        }
        self.write_heartbeat(vault);
        out_entry
    }

    /// Resolve a `zotero_key` to its `workspace_relpath`: hits bounded in-memory LRU
    /// first (`<= 2048` entries), and falls back to a direct SQLite point lookup on
    /// cache miss so large vaults (> 2048 papers) never lose keys.
    pub fn resolve_workspace_key(&self, vault: &Path, key: &str) -> (Option<String>, i64) {
        let c = self.get_or_refresh_vault(vault);
        if let Some(rel) = c.workspace_map.get(key) {
            return (Some(rel.clone()), c.last_seq);
        }
        // Only hit SQLite on cache miss when cache may be truncated or empty
        if c.workspace_map.len() >= MAX_WORKSPACES_PER_VAULT || c.workspace_map.is_empty() {
            let db_path = resolve_engine_dir(vault)
                .join("indexes")
                .join("paperforge.db");
            if let Some(conn) = open_readonly_db(&db_path) {
                if let Ok(rel) = conn.query_row(
                    "SELECT workspace_relpath FROM workspace_registry WHERE zotero_key = ?1 LIMIT 1",
                    [key],
                    |r| r.get::<_, String>(0),
                ) {
                    if !rel.is_empty() {
                        return (Some(rel), c.last_seq);
                    }
                }
            }
        }
        (None, c.last_seq)
    }

    pub fn get_or_build_base_snapshot(&self, vault: &Path) -> (i32, String, String) {
        let vkey = Self::norm_vault(vault);
        let fp = crate::query_ops::base_snapshot_fingerprint(vault);
        let cur_epoch =
            {
                let mut g = self.inner.lock_recover();
                let ep = *g.verify_epochs.get(&vkey).unwrap_or(&0);
                if let Some(pos) = g.base_snapshot_cache.iter().position(|c| {
                    c.vault_key == vkey && c.fingerprint == fp && c.verify_epoch == ep
                }) {
                    if let Some(mut entry) = g.base_snapshot_cache.remove(pos) {
                        entry.last_access = Instant::now();
                        let res = entry.payload.clone();
                        g.base_snapshot_cache.push_back(entry);
                        return res;
                    }
                }
                ep
            };
        let (rc, out, err, pending_pdfs) =
            crate::query_ops::handle_base_snapshot_with_bg(vault, true);
        let fresh = (rc, out, err);
        let mut spawn_bg = false;
        {
            let mut g = self.inner.lock_recover();
            if let Some(pos) = g
                .base_snapshot_cache
                .iter()
                .position(|c| c.vault_key == vkey)
            {
                g.base_snapshot_cache.remove(pos);
            }
            while g.base_snapshot_cache.len() >= MAX_SNAPSHOT_CACHE {
                g.base_snapshot_cache.pop_front();
            }
            g.base_snapshot_cache.push_back(CachedBaseSnapshot {
                vault_key: vkey.clone(),
                fingerprint: fp,
                verify_epoch: cur_epoch,
                payload: fresh.clone(),
                last_access: Instant::now(),
            });
            if !pending_pdfs.is_empty() && !g.bg_verify_active.contains(&vkey) {
                g.bg_verify_active.insert(vkey.clone());
                spawn_bg = true;
            }
        }
        if spawn_bg {
            let inner = Arc::clone(&self.inner);
            let vk = vkey;
            let _ = std::thread::Builder::new()
                .name("pf-bg-pdf-verify".to_string())
                .spawn(move || {
                    let mut cache = crate::board_ops::StatCacheSession::open();
                    let mut processed = 0usize;
                    for pp in pending_pdfs {
                        if let Some((cache_key, size_bytes, mtime_ns, ctime_ns, is_racy)) =
                            crate::board_ops::file_stat_sig(&pp)
                        {
                            if let Some(hex) = crate::board_ops::stream_sha256_hex(&pp) {
                                let fp = format!("sha256:{hex}");
                                if !is_racy {
                                    crate::board_ops::mem_cache_put(
                                        &cache_key, size_bytes, mtime_ns, ctime_ns, &fp,
                                    );
                                    cache.record_pending_write(
                                        cache_key, size_bytes, mtime_ns, ctime_ns, hex,
                                    );
                                }
                            }
                        }
                        processed += 1;
                        if processed % 50 == 0 {
                            cache.flush_writes();
                            let mut g = inner.lock_recover();
                            let ep = g.verify_epochs.entry(vk.clone()).or_insert(0);
                            *ep += 1;
                            g.base_snapshot_cache.retain(|c| c.vault_key != vk);
                        }
                    }
                    cache.flush_writes();
                    let mut g = inner.lock_recover();
                    let ep = g.verify_epochs.entry(vk.clone()).or_insert(0);
                    *ep += 1;
                    g.base_snapshot_cache.retain(|c| c.vault_key != vk);
                    g.bg_verify_active.remove(&vk);
                });
        }
        fresh
    }

    pub fn invalidate_vault(&self, vault: Option<&Path>) -> usize {
        let mut g = self.inner.lock_recover();
        if let Some(v) = vault {
            let vkey = Self::norm_vault(v);
            g.base_snapshot_cache.retain(|c| c.vault_key != vkey);
            if let Some(pos) = g.vault_lru.iter().position(|e| e.vault_key == vkey) {
                g.vault_lru.remove(pos);
                return 1;
            }
            0
        } else {
            let n = g.vault_lru.len();
            g.vault_lru.clear();
            g.base_snapshot_cache.clear();
            n
        }
    }

    pub fn trim_idle_memory(&self, idle_secs: f64) -> Value {
        let mut evicted = 0usize;
        if idle_secs >= 120.0 {
            let mut g = self.inner.lock_recover();
            if g.active_jobs.is_empty() {
                let before = g.vault_lru.len();
                g.vault_lru
                    .retain(|e| e.last_access.elapsed().as_secs_f64() < 120.0);
                evicted = before.saturating_sub(g.vault_lru.len());
                g.base_snapshot_cache
                    .retain(|c| c.last_access.elapsed().as_secs_f64() < 120.0);
            }
        }
        json!({ "evicted_vaults": evicted, "gc_collected": 0 })
    }

    pub fn push_notice_traced(
        &self,
        level: &str,
        code: &str,
        title: &str,
        detail: &str,
        vault: Option<&Path>,
        trace_id: Option<&str>,
    ) -> Value {
        let norm_v = vault.map(Self::norm_vault);
        let norm_lvl = match level {
            "info" | "success" | "warning" | "error" => level,
            _ => "info",
        };
        let tid = self.next_trace_id(trace_id);
        let notice = {
            let mut g = self.inner.lock_recover();
            g.notice_counter += 1;
            let nid = format!("ntc_{}_{}", std::process::id(), g.notice_counter);
            let n = json!({
                "notice_id": nid,
                "trace_id": tid,
                "level": norm_lvl,
                "code": code,
                "title": title,
                "detail": detail,
                "vault": norm_v,
                "created_at": now_unix_secs(),
                "acked": false,
            });
            if g.notices.len() >= MAX_NOTICES {
                g.notices.pop_front();
            }
            g.notices.push_back(n.clone());
            n
        };
        self.emit_push("notice.push", norm_v.as_deref(), notice.clone());
        if let Some(v) = vault {
            self.write_heartbeat(v);
        }
        notice
    }

    pub fn list_notices(&self, vault: Option<&Path>, include_acked: bool) -> Vec<Value> {
        let vkey = vault.map(Self::norm_vault);
        let g = self.inner.lock_recover();
        g.notices
            .iter()
            .filter(|n| {
                if !include_acked && n.get("acked").and_then(|v| v.as_bool()) == Some(true) {
                    return false;
                }
                if let Some(ref vk) = vkey {
                    if let Some(nv) = n.get("vault").and_then(|v| v.as_str()) {
                        return nv == vk;
                    }
                }
                true
            })
            .cloned()
            .collect()
    }

    pub fn ack_notice(&self, notice_id: &str) -> bool {
        let mut g = self.inner.lock_recover();
        for n in g.notices.iter_mut() {
            if n.get("notice_id").and_then(|v| v.as_str()) == Some(notice_id) {
                if let Some(obj) = n.as_object_mut() {
                    obj.insert("acked".into(), Value::Bool(true));
                    return true;
                }
            }
        }
        false
    }

    pub fn has_exclusive_barrier(&self, vault: &Path) -> Option<String> {
        let vkey = Self::norm_vault(vault);
        self.inner
            .lock_recover()
            .exclusive_barriers
            .get(&vkey)
            .cloned()
    }

    pub fn acquire_exclusive_barrier(&self, vault: &Path, reason: &str) {
        let vkey = Self::norm_vault(vault);
        let (to_cancel, delegated_to_reap): (Vec<String>, Vec<u32>) = {
            let mut g = self.inner.lock_recover();
            g.exclusive_barriers
                .insert(vkey.clone(), reason.to_string());
            let jobs = g
                .active_jobs
                .iter()
                .filter_map(|(jid, job_arc)| {
                    let j = job_arc.lock_recover();
                    if j.vault == vkey && !j.status.is_terminal() {
                        Some(jid.clone())
                    } else {
                        None
                    }
                })
                .collect();
            let pids = g
                .delegated_pids
                .iter()
                .filter_map(|(&pid, pv)| if *pv == vkey { Some(pid) } else { None })
                .collect();
            (jobs, pids)
        };
        for jid in to_cancel {
            let _ = self.cancel_job(&jid, 1500, true);
        }
        if !delegated_to_reap.is_empty() {
            for &pid in &delegated_to_reap {
                kill_pid_tree(pid);
            }
            let deadline = Instant::now() + Duration::from_millis(1500);
            while Instant::now() < deadline {
                if delegated_to_reap
                    .iter()
                    .all(|&pid| !is_pid_alive(pid, None))
                {
                    break;
                }
                thread::sleep(Duration::from_millis(40));
            }
            let mut g = self.inner.lock_recover();
            for pid in delegated_to_reap {
                g.delegated_pids.remove(&pid);
            }
        }
    }

    pub fn release_exclusive_barrier(&self, vault: &Path) {
        let vkey = Self::norm_vault(vault);
        self.inner.lock_recover().exclusive_barriers.remove(&vkey);
        self.write_heartbeat(vault);
    }

    fn default_argv_for_kind(
        kind: &str,
        priority_key: Option<&str>,
        backfill_ocr: bool,
    ) -> Result<Vec<String>, String> {
        match kind {
            "sync" => Ok(vec!["sync".into(), "--json".into()]),
            "ocr" => Ok(vec!["ocr".into(), "--stream".into()]),
            "embed" => Ok(vec![
                "embed".into(),
                "build".into(),
                "--resume".into(),
                "--stream".into(),
            ]),
            "embed.model_install" => Ok(vec![
                "embed-model".into(),
                "install".into(),
                "--json".into(),
            ]),
            "upgrade.heal" => {
                let mut cmd = vec!["upgrade".into(), "--heal".into(), "--json".into()];
                if let Some(pk) = priority_key.filter(|s| !s.is_empty()) {
                    cmd.push("--priority-key".into());
                    cmd.push(pk.into());
                }
                if backfill_ocr {
                    cmd.push("--backfill-ocr".into());
                }
                Ok(cmd)
            }
            other => Err(format!("Unsupported job kind: {other}")),
        }
    }

    pub fn submit_runtime_job(&self, vault: Option<&Path>, action: &str, version: &str) -> Value {
        self.submit_runtime_job_with_opts(
            vault,
            action,
            version,
            crate::runtime_ops::RuntimeInstallOptions::default(),
        )
    }

    pub fn submit_runtime_job_with_opts(
        &self,
        vault: Option<&Path>,
        action: &str,
        version: &str,
        opts: crate::runtime_ops::RuntimeInstallOptions,
    ) -> Value {
        let vkey = vault
            .map(Self::norm_vault)
            .unwrap_or_else(|| "global".to_string());
        let act = match action {
            "install" | "update" | "repair" => action.to_string(),
            _ => "install".to_string(),
        };
        let kind = format!("runtime.{act}");
        let ver = if version.trim().is_empty() {
            PF_VERSION.to_string()
        } else {
            version.trim().to_string()
        };

        let trace_id = self.next_trace_id(None);
        let cancel_flag = Arc::new(AtomicBool::new(false));
        let runtime_child_pid = Arc::new(AtomicU32::new(0));
        let (job_id, job_arc) = {
            let mut g = self.inner.lock_recover();
            for active in g.active_jobs.values() {
                let aj = active.lock_recover();
                if aj.kind.starts_with("runtime.") && aj.status == JobStatus::Running {
                    return json!({
                        "accepted": true,
                        "coalesced": true,
                        "job": aj.to_json(),
                    });
                }
            }
            g.job_counter += 1;
            let jid = format!("job_{}_{}", std::process::id(), g.job_counter);
            let mut rec_val = JobRecord {
                job_id: jid.clone(),
                trace_id: trace_id.clone(),
                vault: vkey.clone(),
                kind: kind.clone(),
                scope_key: "runtime".into(),
                source: "runtime".into(),
                stream_id: None,
                status: JobStatus::Queued,
                current: 0,
                total: 5,
                phase: "starting".into(),
                item_id: ver.clone(),
                priority_key: None,
                started_at: now_unix_secs(),
                finished_at: None,
                exit_code: None,
                error: String::new(),
                stderr_tail: String::new(),
                pid: Some(std::process::id()),
                child: None,
                cancel_flag: Some(cancel_flag.clone()),
                runtime_child_pid: Some(runtime_child_pid.clone()),
                plan_token_digest: None,
            };
            let _ = rec_val.transition(JobStatus::Running);
            let rec = Arc::new(Mutex::new(rec_val));
            g.active_jobs.insert(jid.clone(), rec.clone());
            (jid, rec)
        };

        let snap = job_arc.lock_recover().to_json();
        self.emit_push("task.updated", Some(&vkey), snap.clone());

        let daemon_clone = self.clone();
        let job_worker = job_arc.clone();
        let tid_worker = trace_id.clone();
        let cf_worker = cancel_flag.clone();
        let rpid_worker = runtime_child_pid.clone();
        let opts_worker = opts;
        thread::spawn(move || {
            let v_opt = if vkey == "global" {
                None
            } else {
                Some(vkey.as_str())
            };
            let res = crate::runtime_ops::install_runtime_native_with_opts(
                &act,
                &ver,
                &opts_worker,
                Some(cf_worker.as_ref()),
                Some(rpid_worker.as_ref()),
                |phase, cur, tot| {
                    let ev_snap = {
                        let mut j = job_worker.lock_recover();
                        if !j.status.is_terminal() {
                            j.phase = phase.to_string();
                            j.current = cur;
                            j.total = tot;
                        }
                        j.to_json()
                    };
                    daemon_clone.emit_push("task.updated", v_opt, ev_snap);
                },
            );

            let (final_status, err_msg, final_snap) = {
                let mut j = job_worker.lock_recover();
                j.finished_at = Some(now_unix_secs());
                match res {
                    Ok(_)
                        if !cf_worker.load(Ordering::SeqCst)
                            && j.status != JobStatus::Cancelling =>
                    {
                        let _ = j.transition(JobStatus::Succeeded);
                        j.current = 5;
                        j.exit_code = Some(0);
                        (JobStatus::Succeeded, String::new(), j.to_json())
                    }
                    Ok(_) => {
                        let _ = j.transition(JobStatus::Cancelled);
                        j.exit_code = Some(130);
                        (JobStatus::Cancelled, String::new(), j.to_json())
                    }
                    Err(_e)
                        if cf_worker.load(Ordering::SeqCst)
                            || j.status == JobStatus::Cancelling =>
                    {
                        let _ = j.transition(JobStatus::Cancelled);
                        j.exit_code = Some(130);
                        j.error = "cancelled".into();
                        (JobStatus::Cancelled, String::new(), j.to_json())
                    }
                    Err(e) => {
                        let _ = j.transition(JobStatus::Failed);
                        j.exit_code = Some(1);
                        j.error = e.clone();
                        (JobStatus::Failed, e, j.to_json())
                    }
                }
            };

            {
                let mut g = daemon_clone.inner.lock_recover();
                g.active_jobs.remove(&job_id);
                if g.recent_jobs.len() >= MAX_RECENT_JOBS {
                    g.recent_jobs.pop_front();
                }
                g.recent_jobs.push_back(final_snap.clone());
            }

            if final_status == JobStatus::Succeeded {
                daemon_clone.sdk_bridge().refresh_ocr_command();
            }

            daemon_clone.emit_push("task.updated", v_opt, final_snap);
            match final_status {
                JobStatus::Succeeded => {
                    daemon_clone.push_notice_traced(
                        "success",
                        "runtime.install.done",
                        "Python compute engine is ready",
                        "Background sync and OCR fulltext environment are ready.",
                        vault_path_opt(&vkey),
                        Some(&tid_worker),
                    );
                }
                JobStatus::Failed => {
                    daemon_clone.push_notice_traced(
                        "warning",
                        "runtime.install.failed",
                        "Runtime setup did not complete",
                        &summarize_stderr_line(&err_msg, 1),
                        vault_path_opt(&vkey),
                        Some(&tid_worker),
                    );
                }
                _ => {}
            }
        });
        json!({ "accepted": true, "coalesced": false, "trace_id": trace_id, "job": snap })
    }

    fn count_active_raster_locked(active: &HashMap<String, Arc<Mutex<JobRecord>>>) -> usize {
        active
            .values()
            .filter(|arc| {
                arc.lock()
                    .map(|j| is_raster_capable_kind(&j.kind) && !j.status.is_terminal())
                    .unwrap_or(false)
            })
            .count()
    }

    /// Live raster-capable jobs across all vaults (aggregate pixel-byte
    /// reservation, not RSS).
    pub fn active_raster_jobs(&self) -> usize {
        Self::count_active_raster_locked(&self.inner.lock_recover().active_jobs)
    }

    pub fn submit_structure_rebuild(&self, vault: &Path, key: &str, lazy: bool) -> Value {
        let clean_key = key.trim().to_string();
        if clean_key.is_empty()
            || clean_key.contains(['/', '\\', ':'])
            || clean_key.starts_with('-')
            || matches!(clean_key.as_str(), "." | "..")
        {
            return json!({ "accepted": false, "reason": "invalid_key", "error": "invalid paper key" });
        }
        let vkey = Self::norm_vault(vault);
        let cd_key = format!("{}::{}", vkey, clean_key);
        let now = now_unix_secs() as u64;
        {
            let g = self.inner.lock_recover();
            if lazy {
                if let Some(&prev) = g.lazy_structure_cooldowns.get(&cd_key) {
                    if now.saturating_sub(prev) < 1800 {
                        return json!({ "accepted": false, "reason": "cooldown" });
                    }
                }
                for active in g.active_jobs.values() {
                    let aj = active.lock_recover();
                    if aj.vault == vkey
                        && matches!(aj.status, JobStatus::Queued | JobStatus::Running)
                        && matches!(aj.kind.as_str(), "ocr" | "index" | "upgrade.heal")
                    {
                        return json!({ "accepted": false, "reason": "busy_skipped" });
                    }
                }
            }
        }
        let plan = crate::ocr_upgrade_eval::handle_ocr_upgrades_native(vault, Some(&clean_key));
        let paper = &plan["ocr_upgrade"];
        if paper["plan_complete"] != true
            || (paper["lazy_structure_available"] != true && (lazy || paper["action"] != "rebuild"))
        {
            return json!({"accepted":false,"reason":"rebuild_unavailable","ocr_upgrade":paper});
        }
        if let Some(ocr_rs_bin) = crate::sdk_bridge::resolve_standalone_ocr_rs_bin() {
            let bundle_dir = resolve_engine_dir(vault).join("ocr").join(&clean_key);
            if bundle_dir.join("raw").join("raw_document.json").is_file() {
                let res =
                    self.submit_native_ocr_rebuild_job(vault, &clean_key, ocr_rs_bin, bundle_dir);
                if res["accepted"] == true {
                    self.inner
                        .lock_recover()
                        .lazy_structure_cooldowns
                        .insert(cd_key, now);
                }
                return res;
            }
        }
        let result = self.submit_job(
            vault,
            "ocr.rebuild_structure",
            Some(vec![
                "ocr".to_string(),
                "rebuild".to_string(),
                clean_key.clone(),
                "--structure-only".to_string(),
                "--no-parallel".to_string(),
                "--stream".to_string(),
            ]),
            Some(clean_key),
            false,
        );
        if result["accepted"] == true {
            self.inner
                .lock_recover()
                .lazy_structure_cooldowns
                .insert(cd_key, now);
        }
        result
    }

    fn submit_native_ocr_rebuild_job(
        &self,
        vault: &Path,
        clean_key: &str,
        ocr_rs_bin: PathBuf,
        bundle_dir: PathBuf,
    ) -> Value {
        let vkey = Self::norm_vault(vault);
        let (job_id, trace_id, rec) = {
            let mut g = self.inner.lock_recover();
            for active in g.active_jobs.values() {
                let aj = active.lock_recover();
                if aj.vault == vkey
                    && matches!(aj.status, JobStatus::Queued | JobStatus::Running)
                    && pipeline_kinds_conflict("ocr.rebuild_structure", &aj.kind)
                {
                    return json!({
                        "accepted": false,
                        "reason": "CONFLICT",
                        "active_job_id": aj.job_id,
                    });
                }
            }
            g.job_counter += 1;
            g.trace_counter += 1;
            let jid = format!("job_{}_{}", std::process::id(), g.job_counter);
            let tid = format!("tr_{}_{}", std::process::id(), g.trace_counter);
            let rec = Arc::new(Mutex::new(JobRecord {
                job_id: jid.clone(),
                trace_id: tid.clone(),
                vault: vkey.clone(),
                kind: "ocr.rebuild_structure".to_string(),
                scope_key: format!("keys:{clean_key}"),
                source: "native_ocr_rs".to_string(),
                stream_id: None,
                status: JobStatus::Queued,
                current: 0,
                total: 1,
                phase: "rebuild".to_string(),
                item_id: clean_key.to_string(),
                priority_key: Some(clean_key.to_string()),
                started_at: now_unix_secs(),
                finished_at: None,
                exit_code: None,
                error: String::new(),
                stderr_tail: String::new(),
                pid: None,
                child: None,
                cancel_flag: Some(Arc::new(AtomicBool::new(false))),
                runtime_child_pid: None,
                plan_token_digest: None,
            }));
            g.active_jobs.insert(jid.clone(), rec.clone());
            (jid, tid, rec)
        };

        let sup = self.clone();
        let vault_owned = vault.to_path_buf();
        let vkey_owned = vkey.clone();
        let key_owned = clean_key.to_string();
        let jid_owned = job_id.clone();
        thread::spawn(move || {
            {
                let mut r = rec.lock_recover();
                let _ = r.transition(JobStatus::Running);
            }
            let mut cmd = Command::new(&ocr_rs_bin);
            cmd.arg("rebuild")
                .arg(&bundle_dir)
                .args(["--json", "--progress", "--cancel-stdin"])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            configure_worker_command(&mut cmd);

            let (exit_code, err_msg) = match cmd.spawn() {
                Ok(child) => {
                    attach_child_to_job(&child);
                    {
                        let mut r = rec.lock_recover();
                        r.pid = Some(child.id());
                    }
                    let out = child.wait_with_output();
                    match out {
                        Ok(o) => {
                            let rc = o.status.code().unwrap_or(1);
                            let stderr = String::from_utf8_lossy(&o.stderr).trim().to_string();
                            (rc, if rc == 0 { String::new() } else { stderr })
                        }
                        Err(e) => (1, format!("paperforge-ocr-rs wait failed: {e}")),
                    }
                }
                Err(e) => (1, format!("Failed to spawn {}: {e}", ocr_rs_bin.display())),
            };

            let final_status = if exit_code == 0 {
                JobStatus::Succeeded
            } else {
                JobStatus::Failed
            };
            let finished_json = {
                let mut r = rec.lock_recover();
                r.pid = None;
                r.exit_code = Some(exit_code);
                r.finished_at = Some(now_unix_secs());
                if !err_msg.is_empty() {
                    r.error = err_msg.clone();
                    append_stderr_tail(&mut r.stderr_tail, &err_msg, 2048);
                }
                if exit_code == 0 {
                    r.current = 1;
                }
                let _ = r.transition(final_status);
                r.to_json()
            };
            if exit_code == 0 {
                let _ = crate::index_ops::build_memory_db(
                    &vault_owned,
                    Some(std::slice::from_ref(&key_owned)),
                );
                sup.invalidate_vault(Some(&vault_owned));
                let _ = crate::mcp::bump_vault_state_seq(
                    &vault_owned,
                    "ocr.rebuild_structure",
                    &[&key_owned],
                );
                sup.clear_auto_embed_throttle(&vault_owned);
                sup.maybe_trigger_auto_embed(&vault_owned);
            }
            {
                let mut g = sup.inner.lock_recover();
                g.active_jobs.remove(&jid_owned);
                g.recent_jobs.push_back(finished_json.clone());
                while g.recent_jobs.len() > MAX_RECENT_JOBS {
                    g.recent_jobs.pop_front();
                }
            }
            sup.emit_push("task.updated", Some(&vkey_owned), finished_json);
        });

        json!({
            "accepted": true,
            "job_id": job_id,
            "trace_id": trace_id,
            "engine": "paperforge-ocr-rs",
        })
    }

    /// Look up the active (preferred) or most recent finished `"translate"` job
    /// for `(vault, paper_key, target_lang)`.
    pub fn find_translate_job(
        &self,
        vault: &Path,
        paper_key: &str,
        target_lang: &str,
    ) -> Option<Value> {
        let vkey = Self::norm_vault(vault);
        let scope_key = format!("trans:{paper_key}:{target_lang}");
        let g = self.inner.lock_recover();
        for arc in g.active_jobs.values() {
            let j = arc.lock_recover();
            if j.vault == vkey && j.kind == "translate" && j.scope_key == scope_key {
                return Some(j.to_json());
            }
        }
        g.recent_jobs
            .iter()
            .rev()
            .find(|r| {
                r.get("vault").and_then(Value::as_str) == Some(vkey.as_str())
                    && r.get("kind").and_then(Value::as_str) == Some("translate")
                    && r.get("scope_key").and_then(Value::as_str) == Some(scope_key.as_str())
            })
            .cloned()
    }

    /// Submit a supervised background `"translate"` job driving
    /// `paperforge-trans translate --layout-only --cache-out <cache_path> --events --cancel-stdin`.
    /// Temp working directory is unconditionally removed via a drop guard so
    /// zero duplicate `translated.pdf` files ever remain on disk.
    pub fn submit_translate_job(&self, params: TranslateJobParams) -> Value {
        let vkey = Self::norm_vault(&params.vault);
        let scope_key = format!("trans:{}:{}", params.paper_key, params.target_lang);
        let trace_id = self.next_trace_id(None);
        let cancel_flag = Arc::new(AtomicBool::new(false));
        let runtime_child_pid = Arc::new(AtomicU32::new(0));

        let (job_id, job_arc, initial_snap) = {
            let mut g = self.inner.lock_recover();
            if let Some(barrier) = g.exclusive_barriers.get(&vkey) {
                return json!({
                    "accepted": false,
                    "reason": "vault_upgrade_barrier_active",
                    "error": format!("Vault exclusive upgrade barrier is active ({barrier})."),
                    "barrier": barrier,
                });
            }
            for active in g.active_jobs.values() {
                let aj = active.lock_recover();
                if aj.vault == vkey
                    && aj.kind == "translate"
                    && aj.scope_key == scope_key
                    && !aj.status.is_terminal()
                {
                    let snap = aj.to_json();
                    let status_str = if aj.status == JobStatus::Queued {
                        "queued"
                    } else {
                        "translating"
                    };
                    return json!({
                        "accepted": true,
                        "coalesced": true,
                        "job_id": aj.job_id,
                        "status": status_str,
                        "trace_id": aj.trace_id,
                        "job": snap,
                    });
                }
            }
            g.job_counter += 1;
            let jid = format!("job_{}_{}", std::process::id(), g.job_counter);
            let rec = Arc::new(Mutex::new(JobRecord {
                job_id: jid.clone(),
                trace_id: trace_id.clone(),
                vault: vkey.clone(),
                kind: "translate".to_string(),
                scope_key: scope_key.clone(),
                source: "native_trans".to_string(),
                stream_id: None,
                status: JobStatus::Queued,
                current: 0,
                total: 100,
                phase: "queued".to_string(),
                item_id: params.paper_key.clone(),
                priority_key: Some(params.paper_key.clone()),
                started_at: now_unix_secs(),
                finished_at: None,
                exit_code: None,
                error: String::new(),
                stderr_tail: String::new(),
                pid: None,
                child: None,
                cancel_flag: Some(cancel_flag.clone()),
                runtime_child_pid: Some(runtime_child_pid.clone()),
                plan_token_digest: None,
            }));
            let snap = rec.lock_recover().to_json();
            g.active_jobs.insert(jid.clone(), rec.clone());
            (jid, rec, snap)
        };

        self.activity_runtime.upsert_external_activity(
            &job_id,
            "translate",
            "translate",
            &vkey,
            crate::activity_runtime::ExecutorKind::RustNative,
            vec![crate::activity_runtime::ResourceScope::Paper(
                scope_key.clone(),
            )],
            true,
        );
        self.emit_push("task.updated", Some(&vkey), initial_snap.clone());

        let sup = self.clone();
        let vkey_owned = vkey.clone();
        let jid_owned = job_id.clone();
        let job_out = job_arc.clone();
        let cf = cancel_flag.clone();
        let rpid = runtime_child_pid.clone();

        thread::spawn(move || {
            struct TempWorkDirGuard(PathBuf);
            impl Drop for TempWorkDirGuard {
                fn drop(&mut self) {
                    let _ = fs::remove_dir_all(&self.0);
                }
            }

            let cache_parent = params
                .cache_path
                .parent()
                .map(Path::to_path_buf)
                .unwrap_or_else(env::temp_dir);
            let _ = fs::create_dir_all(&cache_parent);

            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let work_dir = env::temp_dir().join(format!(
                "pf_trans_work_{}_{}_{}_{nanos}",
                std::process::id(),
                params.paper_key,
                params.target_lang
            ));
            let _work_guard = TempWorkDirGuard(work_dir.clone());
            let _ = fs::remove_dir_all(&work_dir);

            let (rc, cancelled, err_msg) = if let Err(e) = fs::create_dir_all(&work_dir) {
                (
                    1,
                    false,
                    format!("failed to create translation work dir: {e}"),
                )
            } else if cf.load(Ordering::SeqCst) {
                (130, true, "cancelled".to_string())
            } else {
                let running_snap = {
                    let mut j = job_out.lock_recover();
                    if !j.status.is_terminal() && j.status == JobStatus::Queued {
                        let _ = j.transition(JobStatus::Running);
                        j.phase = "starting".to_string();
                    }
                    j.to_json()
                };
                sup.emit_push("task.updated", Some(&vkey_owned), running_snap);

                let mut cmd = Command::new(&params.bin_path);
                cmd.arg("translate").arg(&params.source_pdf);
                if let Some(ref ocr_dir) = params.ocr_dir {
                    if let Some(bundle_dir) = crate::ocr_artifact::resolve_trans_bundle_dir(ocr_dir)
                    {
                        cmd.arg("-b").arg(bundle_dir);
                    }
                }
                let effective_cache_out = if params.force {
                    work_dir.join("trans-cache.fresh.json")
                } else {
                    params.cache_path.clone()
                };
                cmd.arg("-o")
                    .arg(&work_dir)
                    .arg("--layout-only")
                    .arg("--cache-out")
                    .arg(&effective_cache_out);
                if !params.force
                    && params.cache_path.is_file()
                    && fs::metadata(&params.cache_path)
                        .map(|m| m.len() > 20)
                        .unwrap_or(false)
                {
                    cmd.arg("--cache-in").arg(&params.cache_path);
                }
                cmd.arg("--from")
                    .arg(&params.source_lang)
                    .arg("--to")
                    .arg(&params.target_lang);
                let mut mapped_provider = "openai";
                if let Some(ref provider) = params.provider {
                    let trimmed = provider.trim();
                    if !trimmed.is_empty() {
                        mapped_provider = crate::tool_bridges::map_trans_cli_provider(
                            trimmed,
                            params.base_url.as_deref(),
                        );
                        cmd.arg("--provider").arg(mapped_provider);
                    }
                }
                if let Some(ref base_url) = params.base_url {
                    if !base_url.trim().is_empty() {
                        cmd.arg("--base-url").arg(base_url.trim());
                    }
                }
                if let Some(ref model) = params.model {
                    if !model.trim().is_empty() {
                        cmd.arg("--model").arg(model.trim());
                    }
                }
                if let Some(ref preset) = params.font_preset {
                    let trimmed = preset.trim();
                    if crate::tool_bridges::is_valid_trans_font_preset(trimmed) {
                        cmd.arg("--font-preset").arg(trimmed);
                    }
                }
                cmd.arg("--events")
                    .arg("--cancel-stdin")
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped());

                let keyless = crate::tool_bridges::is_trans_provider_keyless(
                    params.provider.as_deref().unwrap_or(""),
                    params.base_url.as_deref().unwrap_or(""),
                );
                // Pass API keys strictly via environment (NEVER argv).
                // Do not leak a stored cloud key to keyless Ollama endpoints.
                if keyless && mapped_provider == "ollama" {
                    // Ollama requires no API key.
                } else if let Some(api_key) = crate::tool_bridges::resolve_trans_api_key() {
                    cmd.env("PAPERFORGE_TRANS_API_KEY", &api_key);
                    cmd.env("OPENAI_API_KEY", api_key);
                } else if keyless && mapped_provider == "openai" {
                    // Custom loopback OpenAI-compatible servers (e.g. vLLM / LM Studio) accept dummy keys.
                    cmd.env("PAPERFORGE_TRANS_API_KEY", "ollama");
                    cmd.env("OPENAI_API_KEY", "ollama");
                }
                if mapped_provider == "ollama"
                    || params
                        .base_url
                        .as_deref()
                        .is_some_and(crate::tool_bridges::is_loopback_base_url)
                {
                    for proxy_var in [
                        "HTTP_PROXY",
                        "HTTPS_PROXY",
                        "ALL_PROXY",
                        "http_proxy",
                        "https_proxy",
                        "all_proxy",
                    ] {
                        cmd.env_remove(proxy_var);
                    }
                    cmd.env("NO_PROXY", "127.0.0.1,localhost,::1");
                    cmd.env("no_proxy", "127.0.0.1,localhost,::1");
                }
                cmd.env("PAPERFORGE_TRANS_NO_PROMPT", "1");
                configure_worker_command(&mut cmd);

                match cmd.spawn() {
                    Ok(mut child) => {
                        attach_child_to_job(&child);
                        let pid = child.id();
                        rpid.store(pid, Ordering::SeqCst);
                        {
                            let mut j = job_out.lock_recover();
                            j.pid = Some(pid);
                        }
                        let mut child_stdin = child.stdin.take();
                        let stdout_pipe = child.stdout.take();
                        let stderr_pipe = child.stderr.take();

                        let stderr_handle = stderr_pipe.map(|pipe| {
                            let job_err = job_out.clone();
                            thread::spawn(move || {
                                let reader = BufReader::new(pipe);
                                for line in reader.lines().map_while(Result::ok) {
                                    let mut j = job_err.lock_recover();
                                    append_stderr_tail(&mut j.stderr_tail, &line, 8000);
                                }
                            })
                        });

                        let saw_cancelled_ev = Arc::new(AtomicBool::new(false));
                        let stdout_handle = stdout_pipe.map(|pipe| {
                            let job_ev = job_out.clone();
                            let sup_ev = sup.clone();
                            let vk_ev = vkey_owned.clone();
                            let jid_ev = jid_owned.clone();
                            let cancel_ev = saw_cancelled_ev.clone();
                            thread::spawn(move || {
                                let reader = BufReader::new(pipe);
                                let mut last_emit: Option<Instant> = None;
                                let mut last_stage = String::new();
                                for line in reader.lines().map_while(Result::ok) {
                                    let Some((pct, stage)) = parse_trans_progress_event(&line)
                                    else {
                                        continue;
                                    };
                                    if stage == "cancelled" {
                                        cancel_ev.store(true, Ordering::SeqCst);
                                    }
                                    let should_emit = stage != last_stage
                                        || last_emit.map_or(true, |t| {
                                            t.elapsed() >= Duration::from_millis(120)
                                        });
                                    let snap_opt = {
                                        let mut j = job_ev.lock_recover();
                                        if !j.status.is_terminal() {
                                            if pct > j.current {
                                                j.current = pct;
                                            }
                                            j.total = 100;
                                            j.phase = stage.clone();
                                            should_emit.then(|| j.to_json())
                                        } else {
                                            None
                                        }
                                    };
                                    if let Some(snap_ev) = snap_opt {
                                        last_stage = stage.clone();
                                        last_emit = Some(Instant::now());
                                        sup_ev.activity_runtime.update_external_progress(
                                            &jid_ev,
                                            pct.max(0) as u64,
                                            100,
                                            &stage,
                                        );
                                        sup_ev.emit_push("task.updated", Some(&vk_ev), snap_ev);
                                    }
                                }
                            })
                        });

                        let mut sent_cancel = false;
                        let mut kill_deadline: Option<Instant> = None;
                        let exit_status = loop {
                            match child.try_wait() {
                                Ok(Some(status)) => break Some(status),
                                Ok(None) => {
                                    if cf.load(Ordering::SeqCst) && !sent_cancel {
                                        if let Some(mut sin) = child_stdin.take() {
                                            let _ = sin.write_all(b"cancel\n");
                                            let _ = sin.flush();
                                        }
                                        sent_cancel = true;
                                        kill_deadline =
                                            Some(Instant::now() + Duration::from_secs(3));
                                    }
                                    if let Some(deadline) = kill_deadline {
                                        if Instant::now() >= deadline {
                                            kill_process_tree(&mut child);
                                            break child.wait().ok();
                                        }
                                    }
                                    thread::sleep(Duration::from_millis(50));
                                }
                                Err(_) => break None,
                            }
                        };
                        drop(child_stdin);
                        if let Some(h) = stdout_handle {
                            let _ = h.join();
                        }
                        if let Some(h) = stderr_handle {
                            let _ = h.join();
                        }
                        rpid.store(0, Ordering::SeqCst);

                        let rc = exit_status.and_then(|s| s.code()).unwrap_or(1);
                        let is_cancelling = job_out.lock_recover().status == JobStatus::Cancelling;
                        let is_cancelled = rc == 130
                            || saw_cancelled_ev.load(Ordering::SeqCst)
                            || cf.load(Ordering::SeqCst)
                            || is_cancelling;
                        if is_cancelled {
                            (130, true, "cancelled".to_string())
                        } else if rc == 0 {
                            let cache_ok = effective_cache_out.is_file()
                                && fs::metadata(&effective_cache_out)
                                    .map(|m| m.len() > 20)
                                    .unwrap_or(false);
                            if cache_ok {
                                if params.force && effective_cache_out != params.cache_path {
                                    let tmp_dest = cache_parent.join(format!(
                                        ".trans-cache.swap.{}.{nanos}.tmp",
                                        std::process::id()
                                    ));
                                    match fs::copy(&effective_cache_out, &tmp_dest)
                                        .and_then(|_| fs::rename(&tmp_dest, &params.cache_path))
                                    {
                                        Ok(()) => (0, false, String::new()),
                                        Err(_) => {
                                            let _ = fs::remove_file(&tmp_dest);
                                            match fs::copy(&effective_cache_out, &params.cache_path)
                                            {
                                                Ok(_) => (0, false, String::new()),
                                                Err(e) => (
                                                    1,
                                                    false,
                                                    format!(
                                                        "failed to install refreshed translation cache: {e}"
                                                    ),
                                                ),
                                            }
                                        }
                                    }
                                } else {
                                    (0, false, String::new())
                                }
                            } else {
                                (
                                    1,
                                    false,
                                    "paperforge-trans exited 0 but canonical cache file was missing or empty"
                                        .to_string(),
                                )
                            }
                        } else {
                            let tail = job_out.lock_recover().stderr_tail.clone();
                            (rc, false, summarize_stderr_line(&tail, rc))
                        }
                    }
                    Err(e) => (1, false, format!("failed to spawn paperforge-trans: {e}")),
                }
            };

            let final_status = if cancelled {
                JobStatus::Cancelled
            } else if rc == 0 {
                JobStatus::Succeeded
            } else {
                JobStatus::Failed
            };

            let final_snap = {
                let mut j = job_out.lock_recover();
                j.pid = None;
                j.exit_code = Some(rc);
                j.finished_at = Some(now_unix_secs());
                if final_status == JobStatus::Succeeded {
                    j.current = 100;
                    j.total = 100;
                    j.phase = "done".to_string();
                } else if final_status == JobStatus::Cancelled {
                    j.phase = "cancelled".to_string();
                }
                if !err_msg.is_empty() && final_status != JobStatus::Succeeded {
                    j.error = err_msg.clone();
                }
                if !j.status.is_terminal() {
                    let _ = j.transition(final_status);
                }
                j.to_json()
            };

            // Drop temp work dir explicitly before broadcasting completion.
            drop(_work_guard);

            {
                let mut g = sup.inner.lock_recover();
                g.active_jobs.remove(&jid_owned);
                if g.recent_jobs.len() >= MAX_RECENT_JOBS {
                    g.recent_jobs.pop_front();
                }
                g.recent_jobs.push_back(final_snap.clone());
            }

            let act_status = match final_status {
                JobStatus::Succeeded => crate::activity_runtime::ActivityStatus::Succeeded,
                JobStatus::Cancelled => crate::activity_runtime::ActivityStatus::Cancelled,
                _ => crate::activity_runtime::ActivityStatus::Failed,
            };
            let _ = sup.activity_runtime.finish_external_activity(
                &jid_owned,
                act_status,
                if err_msg.is_empty() || final_status == JobStatus::Succeeded {
                    None
                } else {
                    Some(err_msg.as_str())
                },
            );
            sup.emit_push("task.updated", Some(&vkey_owned), final_snap);
        });

        json!({
            "accepted": true,
            "coalesced": false,
            "job_id": job_id,
            "status": "queued",
            "trace_id": trace_id,
            "job": initial_snap,
        })
    }

    pub fn submit_job(
        &self,

        vault: &Path,
        kind: &str,
        custom_argv: Option<Vec<String>>,
        priority_key: Option<String>,
        backfill_ocr: bool,
    ) -> Value {
        let vkey = Self::norm_vault(vault);
        let resolved_argv = match custom_argv {
            Some(a) if !a.is_empty() => a,
            _ => match Self::default_argv_for_kind(kind, priority_key.as_deref(), backfill_ocr) {
                Ok(a) => a,
                Err(e) => return json!({ "accepted": false, "reason": "invalid_kind", "error": e }),
            },
        };
        if kind == "embed" {
            self.reap_same_parent_orphan_daemon(vault);
        }
        let (_, scope_key) =
            infer_kind_and_scope(&resolved_argv, Some(kind), priority_key.as_deref());
        let trace_id = self.next_trace_id(None);

        let py_exe_opt = Self::resolve_python_exe();
        if let Some(native_res) = self.try_submit_native_job(
            vault,
            kind,
            &scope_key,
            &resolved_argv,
            "job.submit",
            None,
            &trace_id,
            priority_key.clone(),
            extract_plan_token_digest(&resolved_argv),
            py_exe_opt.is_some(),
            None,
        ) {
            return native_res;
        }

        let Some(py_exe) = py_exe_opt else {
            return json!({
                "accepted": false,
                "reason": "NO_PYTHON",
                "error": "PaperForge Python worker runtime not installed yet.",
            });
        };

        let (job_id, job_arc) = {
            let mut g = self.inner.lock_recover();
            if let Some(barrier) = g.exclusive_barriers.get(&vkey) {
                return json!({
                    "accepted": false,
                    "reason": "vault_upgrade_barrier_active",
                    "barrier": barrier,
                });
            }
            let is_pipeline_group = matches!(
                kind,
                "index"
                    | "ocr"
                    | "ocr.rebuild_structure"
                    | "embed"
                    | "memory"
                    | "embed.model_install"
            );
            let mut pipeline_conflict: Option<Value> = None;
            let mut coalesced: Option<(Value, Option<String>)> = None;
            for active in g.active_jobs.values() {
                let aj = active.lock_recover();
                let same_bucket = aj.vault == vkey
                    && aj.kind == kind
                    && (kind == "upgrade.heal" || aj.scope_key == scope_key)
                    && aj.status == JobStatus::Running;
                if same_bucket {
                    let mut new_prio = None;
                    if kind == "upgrade.heal" {
                        if let Some(ref pk) = priority_key {
                            if Some(pk) != aj.priority_key.as_ref() {
                                new_prio = Some(pk.clone());
                            }
                        }
                    }
                    coalesced = Some((aj.to_json(), new_prio));
                    break;
                }
                if is_pipeline_group
                    && aj.vault == vkey
                    && !aj.status.is_terminal()
                    && pipeline_kinds_conflict(kind, aj.kind.as_str())
                {
                    pipeline_conflict = Some(aj.to_json());
                    break;
                }
            }
            if let Some(conflict_job) = pipeline_conflict {
                let active_kind = conflict_job
                    .get("kind")
                    .and_then(|v| v.as_str())
                    .unwrap_or("pipeline");
                return json!({
                    "accepted": false,
                    "reason": "pipeline_job_conflict",
                    "error": format!("Another pipeline job ({active_kind}) is already active on this vault."),
                    "active_job": conflict_job,
                });
            }
            if let Some((snap_json, maybe_prio)) = coalesced {
                if let Some(pk) = maybe_prio {
                    g.followup_heal_priority.insert(vkey.clone(), pk);
                }
                return json!({
                    "accepted": true,
                    "coalesced": true,
                    "job": snap_json,
                });
            }
            if is_raster_capable_kind(kind)
                && Self::count_active_raster_locked(&g.active_jobs) >= MAX_CONCURRENT_RASTER_JOBS
            {
                let active = Self::count_active_raster_locked(&g.active_jobs);
                return json!({
                    "accepted": false,
                    "reason": "raster_busy",
                    "error": format!("Raster budget busy: {active} raster jobs active (cap {MAX_CONCURRENT_RASTER_JOBS}, {RASTER_JOB_PIXEL_BUDGET_BYTES} pixel bytes each). Retry after settlement."),
                    "active_raster_jobs": active,
                    "max_raster_jobs": MAX_CONCURRENT_RASTER_JOBS,
                });
            }
            g.job_counter += 1;
            let jid = format!("job_{}_{}", std::process::id(), g.job_counter);
            let rec = Arc::new(Mutex::new(JobRecord {
                job_id: jid.clone(),
                trace_id: trace_id.clone(),
                vault: vkey.clone(),
                kind: kind.to_string(),
                scope_key: scope_key.clone(),
                source: "job.submit".into(),
                stream_id: None,
                status: JobStatus::Queued,
                current: 0,
                total: 0,
                phase: String::new(),
                item_id: String::new(),
                priority_key,
                started_at: now_unix_secs(),
                finished_at: None,
                exit_code: None,
                error: String::new(),
                stderr_tail: String::new(),
                pid: None,
                child: None,
                cancel_flag: None,
                runtime_child_pid: None,
                plan_token_digest: extract_plan_token_digest(&resolved_argv),
            }));
            g.active_jobs.insert(jid.clone(), rec.clone());
            (jid, rec)
        };

        let mut cmd = Command::new(&py_exe);
        cmd.args(["-m", "paperforge", "--vault", &vkey])
            .args(&resolved_argv)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if Path::new(&vkey).is_dir() {
            cmd.current_dir(&vkey);
        }
        configure_worker_command(&mut cmd);

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                let mut g = self.inner.lock_recover();
                g.active_jobs.remove(&job_id);
                return json!({ "accepted": false, "reason": "spawn_failed", "error": e.to_string() });
            }
        };
        attach_child_to_job(&child);

        let stdout_pipe = child.stdout.take();
        let stderr_pipe = child.stderr.take();
        let snap = {
            let mut j = job_arc.lock_recover();
            let _ = j.transition(JobStatus::Running);
            j.pid = Some(child.id());
            j.child = Some(child);
            j.to_json()
        };

        self.activity_runtime.upsert_external_activity(
            &job_id,
            kind,
            kind,
            &vkey,
            crate::activity_runtime::ExecutorKind::PythonWorker,
            crate::activity_runtime::scopes_for_pipeline_kind(kind, &scope_key),
            true,
        );
        self.emit_push("task.updated", Some(&vkey), snap.clone());
        self.write_heartbeat(Path::new(&vkey));

        if let Some(err_pipe) = stderr_pipe {
            let _ = spawn_supervised_stderr_drain(err_pipe, job_arc.clone(), self.clone());
        }

        let daemon_clone = self.clone();
        let job_out = job_arc.clone();
        let tid_out = trace_id.clone();
        thread::spawn(move || {
            if let Some(out_pipe) = stdout_pipe {
                let reader = BufReader::new(out_pipe);
                for line in reader.lines().map_while(Result::ok) {
                    let trimmed = line.trim();
                    if !trimmed.starts_with('{') {
                        continue;
                    }
                    let Ok(ev) = serde_json::from_str::<Value>(trimmed) else {
                        continue;
                    };
                    if ev.get("schema_version").and_then(|v| v.as_i64()) != Some(1) {
                        continue;
                    }
                    let (v_str, snap_ev) = {
                        let mut j = job_out.lock_recover();
                        if let Some(c) = ev.get("current").and_then(|v| v.as_i64()) {
                            j.current = c;
                        }
                        if let Some(t) = ev.get("total").and_then(|v| v.as_i64()) {
                            j.total = t;
                        }
                        if let Some(p) = ev.get("phase").and_then(|v| v.as_str()) {
                            j.phase = p.to_string();
                        }
                        if let Some(id) = ev.get("item_id").and_then(|v| v.as_str()) {
                            j.item_id = id.to_string();
                        }
                        if ev.get("event").and_then(|v| v.as_str()) == Some("cancelled") {
                            let _ = j.transition(JobStatus::Cancelled);
                        }
                        (j.vault.clone(), j.to_json())
                    };
                    daemon_clone.activity_runtime.update_external_progress(
                        snap_ev["job_id"].as_str().unwrap_or_default(),
                        snap_ev["current"].as_u64().unwrap_or(0),
                        snap_ev["total"].as_u64().unwrap_or(0),
                        snap_ev["item_id"].as_str().unwrap_or_default(),
                    );
                    daemon_clone.emit_push("task.updated", Some(&v_str), snap_ev);
                }
            }

            let rc = {
                let mut child_opt = job_out.lock_recover().child.take();
                if let Some(ref mut c) = child_opt {
                    c.wait().ok().and_then(|s| s.code()).unwrap_or(1)
                } else {
                    1
                }
            };

            let (vault_str, kind_str, final_status, err_msg, final_snap) = {
                let mut j = job_out.lock_recover();
                j.exit_code = Some(rc);
                j.finished_at = Some(now_unix_secs());
                if !j.status.is_terminal() {
                    if j.status == JobStatus::Cancelling || rc == 130 {
                        let _ = j.transition(JobStatus::Cancelled);
                    } else if rc == 0 {
                        let _ = j.transition(JobStatus::Succeeded);
                    } else {
                        let _ = j.transition(JobStatus::Failed);
                        j.error = summarize_stderr_line(&j.stderr_tail, rc);
                    }
                }
                (
                    j.vault.clone(),
                    j.kind.clone(),
                    j.status,
                    j.error.clone(),
                    j.to_json(),
                )
            };

            let followup_prio = {
                let mut g = daemon_clone.inner.lock_recover();
                g.active_jobs.remove(&job_id);
                if g.recent_jobs.len() >= MAX_RECENT_JOBS {
                    g.recent_jobs.pop_front();
                }
                g.recent_jobs.push_back(final_snap.clone());
                if kind_str == "upgrade.heal" && final_status == JobStatus::Succeeded {
                    g.followup_heal_priority.remove(&vault_str)
                } else {
                    None
                }
            };

            let act_status = match final_status {
                JobStatus::Succeeded => crate::activity_runtime::ActivityStatus::Succeeded,
                JobStatus::Cancelled => crate::activity_runtime::ActivityStatus::Cancelled,
                _ => crate::activity_runtime::ActivityStatus::Failed,
            };
            let _ = daemon_clone.activity_runtime.finish_external_activity(
                final_snap["job_id"].as_str().unwrap_or_default(),
                act_status,
                if err_msg.is_empty() {
                    None
                } else {
                    Some(err_msg.as_str())
                },
            );
            let v_path = PathBuf::from(&vault_str);
            if final_status == JobStatus::Succeeded
                && matches!(
                    kind_str.as_str(),
                    "embed" | "ocr" | "index" | "ocr.rebuild_structure" | "memory"
                )
            {
                daemon_clone.invalidate_vault(Some(&v_path));
            }
            daemon_clone.emit_push("task.updated", Some(&vault_str), final_snap);
            let _ = daemon_clone.get_or_refresh_vault(&v_path);
            daemon_clone.write_heartbeat(&v_path);

            if final_status == JobStatus::Failed {
                if matches!(kind_str.as_str(), "embed" | "embed.model_install") {
                    {
                        let mut g = daemon_clone.inner.lock_recover();
                        let cnt = g.auto_embed_failures.entry(vault_str.clone()).or_insert(0);
                        *cnt = cnt.saturating_add(1);
                    }
                    daemon_clone.persist_auto_embed_error(&v_path, &kind_str, &err_msg);
                }
                daemon_clone.push_notice_traced(
                    "warning",
                    &format!("job.{kind_str}.failed"),
                    &format!("Background task did not complete ({kind_str})"),
                    &err_msg,
                    Some(&v_path),
                    Some(&tid_out),
                );
            } else if final_status == JobStatus::Succeeded {
                if matches!(kind_str.as_str(), "embed" | "embed.model_install") {
                    daemon_clone
                        .inner
                        .lock_recover()
                        .auto_embed_failures
                        .insert(vault_str.clone(), 0);
                    daemon_clone.clear_auto_embed_error(&v_path);
                    if kind_str == "embed" {
                        let db_p = resolve_engine_dir(&v_path)
                            .join("indexes")
                            .join("paperforge.db");
                        if let Some(conn) = open_readonly_db(&db_p) {
                            let embed_snap = crate::embed_bridge::read_embed_db_coverage(&v_path);
                            let elig = Self::query_eligible_embed_papers(&conn);
                            let emb = Self::query_embedded_papers(&conn, &embed_snap);
                            let stale = Self::query_vector_stale_papers(&conn, &embed_snap);
                            let ep = Self::resolve_local_model_spec(Some(&v_path)).endpoint;
                            daemon_clone
                                .inner
                                .lock_recover()
                                .auto_embed_settled
                                .insert(vault_str.clone(), (elig, emb, stale, ep));
                        }
                    }
                }
                if kind_str == "upgrade.heal" {
                    daemon_clone.push_notice_traced(
                        "success",
                        "job.upgrade.heal.done",
                        "Background library organization completed",
                        "",
                        Some(&v_path),
                        Some(&tid_out),
                    );
                }
                if matches!(
                    kind_str.as_str(),
                    "ocr" | "index" | "ocr.rebuild_structure" | "embed.model_install"
                ) {
                    daemon_clone.clear_auto_embed_throttle(&v_path);
                }
                if matches!(
                    kind_str.as_str(),
                    "ocr"
                        | "index"
                        | "ocr.rebuild_structure"
                        | "sync"
                        | "upgrade.heal"
                        | "embed.model_install"
                ) {
                    daemon_clone.maybe_trigger_auto_embed(&v_path);
                }
                if kind_str == "embed" {
                    daemon_clone.clear_interrupted_pause_on_success(&v_path);
                }
            } else if final_status == JobStatus::Cancelled && kind_str == "embed" {
                daemon_clone.mark_auto_embed_interrupted(&v_path);
            }

            if let Some(pk) = followup_prio {
                let _ = daemon_clone.submit_job(&v_path, "upgrade.heal", None, Some(pk), false);
            }
            if final_status != JobStatus::Succeeded
                && matches!(
                    kind_str.as_str(),
                    "ocr" | "ocr.rebuild_structure" | "index" | "sync" | "upgrade.heal"
                )
            {
                let was_deferred = {
                    let mut g = daemon_clone.inner.lock_recover();
                    let had = g.deferred_auto_embed.remove(&vault_str);
                    if had {
                        g.auto_embed_cooldowns.remove(&vault_str);
                    }
                    had
                };
                if was_deferred {
                    daemon_clone.maybe_trigger_auto_embed(&v_path);
                }
            }
        });

        json!({ "accepted": true, "coalesced": false, "trace_id": trace_id, "job": snap })
    }

    /// Unified streaming job supervisor (`job.stream`): runs interactive long tasks
    /// (OCR, Embedding, Sync, Setup) under the exact same `active_jobs` FSM, OS Job
    /// Object death cleanup, `task.updated` / `notice.push` telemetry, and cooperative
    /// cancellation (`PAPERFORGE_STOP` + grace escalation) while forwarding every
    /// stdout NDJSON line back to the requesting client via `stream.chunk` / `stream.end`.
    #[allow(clippy::too_many_arguments)]
    pub fn submit_stream_job(
        &self,
        vault: &Path,
        argv: Vec<String>,
        stream_id: String,
        caller_trace: Option<&str>,
        close_stdin: bool,
        on_frame: PushSink,
    ) -> Value {
        let vkey = Self::norm_vault(vault);
        let trace_id = self.next_trace_id(caller_trace);
        if argv.is_empty() {
            return json!({
                "accepted": false,
                "reason": "invalid_argv",
                "trace_id": trace_id,
                "error": "job.stream requires non-empty argv",
            });
        }

        let (kind, scope_key) = infer_kind_and_scope(&argv, None, None);
        let plan_token_digest = extract_plan_token_digest(&argv);

        let py_exe_opt = Self::resolve_python_exe();
        if let Some(native_res) = self.try_submit_native_job(
            vault,
            &kind,
            &scope_key,
            &argv,
            "stream",
            Some(stream_id.clone()),
            &trace_id,
            None,
            plan_token_digest.clone(),
            py_exe_opt.is_some(),
            Some(on_frame.clone()),
        ) {
            return native_res;
        }

        let Some(py_exe) = py_exe_opt else {
            return json!({
                "accepted": false,
                "reason": "NO_PYTHON",
                "trace_id": trace_id,
                "error": "PaperForge Python worker runtime not installed yet.",
            });
        };

        let (job_id, job_arc) = {
            let mut g = self.inner.lock_recover();
            // Deduplicate concurrent duplicate clicks while an identical authorized
            // plan is actively executing. Once settled, a new explicit user request
            // may legitimately re-verify and run again (plan_token is a plan integrity
            // hash, not a one-time permanent request block).
            if let Some(ref tok_digest) = plan_token_digest {
                if let Some(existing) = g.active_jobs.values().find_map(|arc| {
                    let j = arc.lock().ok()?;
                    if j.vault == vkey
                        && !j.status.is_terminal()
                        && j.plan_token_digest.as_deref() == Some(tok_digest.as_str())
                    {
                        Some(j.to_json())
                    } else {
                        None
                    }
                }) {
                    let existing_id = existing["job_id"].as_str().unwrap_or_default().to_string();
                    return json!({
                        "accepted": false,
                        "deduplicated": true,
                        "reason": "duplicate_plan_token_active",
                        "job_id": existing_id,
                        "trace_id": trace_id,
                        "job": existing,
                    });
                }
            }
            if let Some(barrier) = g.exclusive_barriers.get(&vkey) {
                return json!({
                    "accepted": false,
                    "reason": "vault_upgrade_barrier_active",
                    "trace_id": trace_id,
                    "barrier": barrier,
                });
            }
            // Streams and background jobs share the writer gate, including
            // cancellation while the old process is still unwinding.
            for active in g.active_jobs.values() {
                let j = active.lock_recover();
                if j.vault == vkey
                    && !j.status.is_terminal()
                    && pipeline_kinds_conflict(&kind, &j.kind)
                {
                    return json!({
                        "accepted":false, "reason":"pipeline_job_conflict", "trace_id":trace_id,
                        "error":format!("Another pipeline job ({}) is already active on this vault.", j.kind),
                        "active_job":j.to_json(),
                    });
                }
            }
            if is_raster_capable_kind(&kind)
                && Self::count_active_raster_locked(&g.active_jobs) >= MAX_CONCURRENT_RASTER_JOBS
            {
                let active = Self::count_active_raster_locked(&g.active_jobs);
                return json!({
                    "accepted": false,
                    "reason": "raster_busy",
                    "trace_id": trace_id,
                    "error": format!("Raster budget busy: {active} raster jobs active (cap {MAX_CONCURRENT_RASTER_JOBS}, {RASTER_JOB_PIXEL_BUDGET_BYTES} pixel bytes each). Retry after settlement."),
                    "active_raster_jobs": active,
                    "max_raster_jobs": MAX_CONCURRENT_RASTER_JOBS,
                });
            }
            g.job_counter += 1;
            let jid = format!("job_{}_{}", std::process::id(), g.job_counter);
            let rec = Arc::new(Mutex::new(JobRecord {
                job_id: jid.clone(),
                trace_id: trace_id.clone(),
                vault: vkey.clone(),
                kind: kind.clone(),
                scope_key: scope_key.clone(),
                source: "stream".into(),
                stream_id: Some(stream_id.clone()),
                status: JobStatus::Queued,
                current: 0,
                total: 0,
                phase: String::new(),
                item_id: String::new(),
                priority_key: None,
                started_at: now_unix_secs(),
                finished_at: None,
                exit_code: None,
                error: String::new(),
                stderr_tail: String::new(),
                pid: None,
                child: None,
                cancel_flag: None,
                runtime_child_pid: None,
                plan_token_digest: plan_token_digest.clone(),
            }));
            g.active_jobs.insert(jid.clone(), rec.clone());
            (jid, rec)
        };

        let mut cmd = Command::new(&py_exe);
        cmd.args(["-m", "paperforge", "--vault", &vkey])
            .args(&argv)
            .stdin(if close_stdin {
                Stdio::null()
            } else {
                Stdio::piped()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if Path::new(&vkey).is_dir() {
            cmd.current_dir(&vkey);
        }
        configure_worker_command(&mut cmd);

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                let mut g = self.inner.lock_recover();
                g.active_jobs.remove(&job_id);
                return json!({
                    "accepted": false,
                    "reason": "spawn_failed",
                    "trace_id": trace_id,
                    "error": e.to_string(),
                });
            }
        };
        attach_child_to_job(&child);

        let stdout_pipe = child.stdout.take();
        let stderr_pipe = child.stderr.take();
        let snap = {
            let mut j = job_arc.lock_recover();
            let _ = j.transition(JobStatus::Running);
            j.pid = Some(child.id());
            j.child = Some(child);
            j.to_json()
        };

        self.activity_runtime.upsert_external_activity(
            &job_id,
            &kind,
            &kind,
            &vkey,
            crate::activity_runtime::ExecutorKind::PythonWorker,
            crate::activity_runtime::scopes_for_pipeline_kind(&kind, &scope_key),
            true,
        );
        self.emit_push("task.updated", Some(&vkey), snap.clone());
        self.write_heartbeat(Path::new(&vkey));

        let err_handle = stderr_pipe
            .map(|err_pipe| spawn_supervised_stderr_drain(err_pipe, job_arc.clone(), self.clone()));

        let daemon_clone = self.clone();
        let job_out = job_arc.clone();
        let jid_out = job_id.clone();
        let tid_out = trace_id.clone();
        let sid_out = stream_id.clone();
        let retain_index_settlement = argv.first().map(String::as_str) == Some("action")
            && argv.get(1).map(String::as_str) == Some("run")
            && argv.get(2).map(String::as_str) == Some("index.run");
        thread::spawn(move || {
            let mut saw_terminal_ev = false;
            let mut settlement = None;
            if let Some(out_pipe) = stdout_pipe {
                let reader = BufReader::new(out_pipe);
                for line in reader.lines().map_while(Result::ok) {
                    on_frame(json!({
                        "event": "stream.chunk",
                        "stream_id": sid_out,
                        "job_id": jid_out,
                        "trace_id": tid_out,
                        "line": line,
                    }));

                    let trimmed = line.trim();
                    if !trimmed.starts_with('{') {
                        continue;
                    }
                    let Ok(ev) = serde_json::from_str::<Value>(trimmed) else {
                        continue;
                    };
                    if ev.get("schema_version").and_then(|v| v.as_i64()) != Some(1) {
                        continue;
                    }
                    let ev_name = ev.get("event").and_then(|v| v.as_str()).unwrap_or("");
                    if matches!(ev_name, "result" | "error" | "cancelled") {
                        saw_terminal_ev = true;
                        if retain_index_settlement && ev["operation"] == "index.run" {
                            let data = &ev["result"]["data"];
                            settlement = Some(json!({
                                "outcomes_by_key": data["outcomes_by_key"],
                                "final_status_by_key": data["final_status_by_key"],
                                "changed_keys": data["changed_keys"],
                                "error_code": ev["result"]["error"]["code"],
                            }));
                        }
                    }
                    let (v_str, snap_ev) = {
                        let mut j = job_out.lock_recover();
                        if let Some(c) = ev.get("current").and_then(|v| v.as_i64()) {
                            j.current = c;
                        }
                        if let Some(t) = ev.get("total").and_then(|v| v.as_i64()) {
                            j.total = t;
                        }
                        if let Some(p) = ev.get("phase").and_then(|v| v.as_str()) {
                            j.phase = p.to_string();
                        }
                        if let Some(id) = ev.get("item_id").and_then(|v| v.as_str()) {
                            j.item_id = id.to_string();
                        }
                        if ev_name == "cancelled" {
                            let _ = j.transition(JobStatus::Cancelled);
                        }
                        (j.vault.clone(), j.to_json())
                    };
                    daemon_clone.activity_runtime.update_external_progress(
                        snap_ev["job_id"].as_str().unwrap_or_default(),
                        snap_ev["current"].as_u64().unwrap_or(0),
                        snap_ev["total"].as_u64().unwrap_or(0),
                        snap_ev["item_id"].as_str().unwrap_or_default(),
                    );
                    daemon_clone.emit_push("task.updated", Some(&v_str), snap_ev);
                }
            }

            let rc = {
                let mut child_opt = job_out.lock_recover().child.take();
                if let Some(ref mut c) = child_opt {
                    c.wait().ok().and_then(|s| s.code()).unwrap_or(1)
                } else {
                    1
                }
            };
            if let Some(eh) = err_handle {
                let _ = eh.join();
            }

            let (vault_str, kind_str, final_status, err_msg, stderr_full, final_snap) = {
                let mut j = job_out.lock_recover();
                j.exit_code = Some(rc);
                j.finished_at = Some(now_unix_secs());
                if !j.status.is_terminal() {
                    if (j.status == JobStatus::Cancelling && !saw_terminal_ev) || rc == 130 {
                        let _ = j.transition(JobStatus::Cancelled);
                    } else if rc == 0 {
                        let _ = j.transition(JobStatus::Succeeded);
                    } else {
                        let _ = j.transition(JobStatus::Failed);
                        j.error = summarize_stderr_line(&j.stderr_tail, rc);
                    }
                }
                (
                    j.vault.clone(),
                    j.kind.clone(),
                    j.status,
                    j.error.clone(),
                    j.stderr_tail.clone(),
                    j.to_json(),
                )
            };
            let mut final_snap = final_snap;
            if retain_index_settlement {
                if let Some(settlement) = settlement {
                    final_snap["settlement"] = settlement;
                }
                if let Err(err) = persist_index_settlement(Path::new(&vault_str), &final_snap) {
                    eprintln!("[paperforge] could not retain index settlement: {err}");
                }
            }

            {
                let mut g = daemon_clone.inner.lock_recover();
                g.active_jobs.remove(&jid_out);
                if g.recent_jobs.len() >= MAX_RECENT_JOBS {
                    g.recent_jobs.pop_front();
                }
                g.recent_jobs.push_back(final_snap.clone());
            }

            let act_status = match final_status {
                JobStatus::Succeeded => crate::activity_runtime::ActivityStatus::Succeeded,
                JobStatus::Cancelled => crate::activity_runtime::ActivityStatus::Cancelled,
                _ => crate::activity_runtime::ActivityStatus::Failed,
            };
            let _ = daemon_clone.activity_runtime.finish_external_activity(
                &jid_out,
                act_status,
                if err_msg.is_empty() {
                    None
                } else {
                    Some(err_msg.as_str())
                },
            );

            on_frame(json!({
                "event": "stream.end",
                "stream_id": sid_out,
                "job_id": jid_out,
                "trace_id": tid_out,
                "exit_code": rc,
                "cancelled": final_status == JobStatus::Cancelled,
                "stderr": stderr_full,
            }));

            let v_path = PathBuf::from(&vault_str);
            if final_status == JobStatus::Succeeded
                && matches!(
                    kind_str.as_str(),
                    "embed" | "ocr" | "index" | "ocr.rebuild_structure" | "memory"
                )
            {
                daemon_clone.invalidate_vault(Some(&v_path));
            }
            daemon_clone.emit_push("task.updated", Some(&vault_str), final_snap);
            let _ = daemon_clone.get_or_refresh_vault(&v_path);
            daemon_clone.write_heartbeat(&v_path);
            if final_status == JobStatus::Failed {
                if matches!(kind_str.as_str(), "embed" | "embed.model_install") {
                    {
                        let mut g = daemon_clone.inner.lock_recover();
                        let cnt = g.auto_embed_failures.entry(vault_str.clone()).or_insert(0);
                        *cnt = cnt.saturating_add(1);
                    }
                    daemon_clone.persist_auto_embed_error(&v_path, &kind_str, &err_msg);
                }
            } else if final_status == JobStatus::Succeeded {
                if matches!(kind_str.as_str(), "embed" | "embed.model_install") {
                    daemon_clone
                        .inner
                        .lock_recover()
                        .auto_embed_failures
                        .insert(vault_str.clone(), 0);
                    daemon_clone.clear_auto_embed_error(&v_path);
                    if kind_str == "embed" {
                        let db_p = resolve_engine_dir(&v_path)
                            .join("indexes")
                            .join("paperforge.db");
                        if let Some(conn) = open_readonly_db(&db_p) {
                            let embed_snap = crate::embed_bridge::read_embed_db_coverage(&v_path);
                            let elig = Self::query_eligible_embed_papers(&conn);
                            let emb = Self::query_embedded_papers(&conn, &embed_snap);
                            let stale = Self::query_vector_stale_papers(&conn, &embed_snap);
                            let ep = Self::resolve_local_model_spec(Some(&v_path)).endpoint;
                            daemon_clone
                                .inner
                                .lock_recover()
                                .auto_embed_settled
                                .insert(vault_str.clone(), (elig, emb, stale, ep));
                        }
                    }
                }
                if matches!(
                    kind_str.as_str(),
                    "ocr" | "index" | "ocr.rebuild_structure" | "embed.model_install"
                ) {
                    daemon_clone.clear_auto_embed_throttle(&v_path);
                }
                if matches!(
                    kind_str.as_str(),
                    "ocr"
                        | "index"
                        | "ocr.rebuild_structure"
                        | "sync"
                        | "upgrade.heal"
                        | "embed.model_install"
                ) {
                    daemon_clone.maybe_trigger_auto_embed(&v_path);
                }
                if kind_str == "embed" {
                    daemon_clone.clear_interrupted_pause_on_success(&v_path);
                }
            } else if final_status == JobStatus::Cancelled && kind_str == "embed" {
                daemon_clone.mark_auto_embed_interrupted(&v_path);
            }
            if final_status != JobStatus::Succeeded
                && matches!(
                    kind_str.as_str(),
                    "ocr" | "ocr.rebuild_structure" | "index" | "sync" | "upgrade.heal"
                )
            {
                let was_deferred = {
                    let mut g = daemon_clone.inner.lock_recover();
                    let had = g.deferred_auto_embed.remove(&vault_str);
                    if had {
                        g.auto_embed_cooldowns.remove(&vault_str);
                    }
                    had
                };
                if was_deferred {
                    daemon_clone.maybe_trigger_auto_embed(&v_path);
                }
            }
            // Note: Interactive `job.stream` callers already receive `stream.end`
            // (exit_code + stderr) and own user-facing failure feedback. Do NOT emit
            // a redundant `notice.push` here to prevent duplicate top-right Notices.
        });

        json!({
            "accepted": true,
            "job_id": job_id,
            "stream_id": stream_id,
            "trace_id": trace_id,
            "job": snap,
        })
    }

    /// Resolve OCR provider API key from process environment, falling back to
    /// the canonical OS keyring entry via `auth_ops::read_secret("ocr", None)`.
    pub fn resolve_ocr_api_key(provider: &str) -> Option<String> {
        let p_low = provider.trim().to_ascii_lowercase();
        let candidates: &[&str] = match p_low.as_str() {
            "mineru" => &[
                "MINERU_API_KEY",
                "MINERU_TOKEN",
                "PAPERFORGE_OCR_API_KEY",
                "PADDLEOCR_ACCESS_TOKEN",
                "PADDLEOCR_API_TOKEN",
                "PADDLEOCR_API_KEY",
            ],
            _ => &[
                "PADDLEOCR_ACCESS_TOKEN",
                "PADDLEOCR_API_TOKEN",
                "PAPERFORGE_OCR_API_KEY",
                "PADDLEOCR_API_KEY",
                "MINERU_API_KEY",
                "MINERU_TOKEN",
            ],
        };
        for name in candidates {
            if let Ok(val) = env::var(name) {
                let trimmed = val.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.to_string());
                }
            }
        }
        crate::auth_ops::read_secret("ocr", None)
    }

    #[allow(clippy::too_many_arguments)]
    fn try_submit_native_job(
        &self,
        vault: &Path,
        kind: &str,
        scope_key: &str,
        resolved_argv: &[String],
        source: &str,
        stream_id: Option<String>,
        trace_id: &str,
        priority_key: Option<String>,
        plan_token_digest: Option<String>,
        python_available: bool,
        on_frame: Option<PushSink>,
    ) -> Option<Value> {
        let route = classify_native_job_route(
            vault,
            kind,
            resolved_argv,
            self.embed_bridge().status(None)["data"]["available"].as_bool() == Some(true),
            crate::sdk_bridge::resolve_standalone_ocr_rs_bin().is_some(),
            python_available,
        )?;

        let vkey = Self::norm_vault(vault);
        let eff_kind = match route {
            NativeJobRoute::Sync => "sync",
            NativeJobRoute::Embed => "embed",
            NativeJobRoute::Ocr => "ocr",
            NativeJobRoute::EmbedModelInstall => "embed.model_install",
            NativeJobRoute::Setup => "setup",
        };
        let native_source = if stream_id.is_some() {
            "stream_native"
        } else {
            "native_rust"
        };
        let _ = source;

        let cancel_flag = Arc::new(AtomicBool::new(false));
        let runtime_child_pid = Arc::new(AtomicU32::new(0));

        let (job_id, job_arc, snap) = {
            let mut g = self.inner.lock_recover();
            if let Some(ref tok_digest) = plan_token_digest {
                if let Some(existing) = g.active_jobs.values().find_map(|arc| {
                    let j = arc.lock().ok()?;
                    if j.vault == vkey
                        && !j.status.is_terminal()
                        && j.plan_token_digest.as_deref() == Some(tok_digest.as_str())
                    {
                        Some(j.to_json())
                    } else {
                        None
                    }
                }) {
                    let existing_id = existing["job_id"].as_str().unwrap_or_default().to_string();
                    return Some(json!({
                        "accepted": false,
                        "deduplicated": true,
                        "reason": "duplicate_plan_token_active",
                        "job_id": existing_id,
                        "trace_id": trace_id,
                        "job": existing,
                    }));
                }
            }
            if let Some(barrier) = g.exclusive_barriers.get(&vkey) {
                return Some(json!({
                    "accepted": false,
                    "reason": "vault_upgrade_barrier_active",
                    "trace_id": trace_id,
                    "barrier": barrier,
                }));
            }
            let is_pipeline_group = matches!(
                eff_kind,
                "index"
                    | "ocr"
                    | "ocr.rebuild_structure"
                    | "embed"
                    | "memory"
                    | "embed.model_install"
            );
            for active in g.active_jobs.values() {
                let aj = active.lock_recover();
                let same_bucket = stream_id.is_none()
                    && aj.vault == vkey
                    && aj.kind == eff_kind
                    && aj.scope_key == scope_key
                    && aj.status == JobStatus::Running;
                if same_bucket {
                    return Some(json!({
                        "accepted": true,
                        "coalesced": true,
                        "job": aj.to_json(),
                    }));
                }
                if (stream_id.is_some() || is_pipeline_group)
                    && aj.vault == vkey
                    && !aj.status.is_terminal()
                    && pipeline_kinds_conflict(eff_kind, aj.kind.as_str())
                {
                    let active_kind = aj.kind.clone();
                    return Some(json!({
                        "accepted": false,
                        "reason": "pipeline_job_conflict",
                        "trace_id": trace_id,
                        "error": format!("Another pipeline job ({active_kind}) is already active on this vault."),
                        "active_job": aj.to_json(),
                    }));
                }
            }
            g.job_counter += 1;
            let jid = format!("job_{}_{}", std::process::id(), g.job_counter);
            let rec = JobRecord {
                job_id: jid.clone(),
                trace_id: trace_id.to_string(),
                vault: vkey.clone(),
                kind: eff_kind.to_string(),
                scope_key: scope_key.to_string(),
                source: native_source.to_string(),
                stream_id: stream_id.clone(),
                status: JobStatus::Queued,
                current: 0,
                total: 0,
                phase: eff_kind.to_string(),
                item_id: String::new(),
                priority_key,
                started_at: now_unix_secs(),
                finished_at: None,
                exit_code: None,
                error: String::new(),
                stderr_tail: String::new(),
                pid: None,
                child: None,
                cancel_flag: Some(cancel_flag.clone()),
                runtime_child_pid: Some(runtime_child_pid.clone()),
                plan_token_digest,
            };
            let snap = rec.to_json();
            let arc = Arc::new(Mutex::new(rec));
            g.active_jobs.insert(jid.clone(), arc.clone());
            (jid, arc, snap)
        };

        {
            let mut j = job_arc.lock_recover();
            let _ = j.transition(JobStatus::Running);
        }
        let running_snap = job_arc.lock_recover().to_json();
        self.activity_runtime.upsert_external_activity(
            &job_id,
            eff_kind,
            eff_kind,
            &vkey,
            crate::activity_runtime::ExecutorKind::RustNative,
            crate::activity_runtime::scopes_for_pipeline_kind(eff_kind, scope_key),
            true,
        );
        self.emit_push("task.updated", Some(&vkey), running_snap);
        self.write_heartbeat(vault);

        let sup = self.clone();
        let vault_owned = vault.to_path_buf();
        let vkey_owned = vkey.clone();
        let argv_owned = resolved_argv.to_vec();
        let jid_owned = job_id.clone();
        let tid_owned = trace_id.to_string();
        let sid_owned = stream_id.clone();
        let job_out = job_arc.clone();
        let kind_owned = eff_kind.to_string();

        thread::spawn(move || {
            let emit_ndjson = |payload: Value| {
                if let (Some(ref sink), Some(ref sid)) = (&on_frame, &sid_owned) {
                    if let Ok(line) = serde_json::to_string(&payload) {
                        sink(json!({
                            "event": "stream.chunk",
                            "stream_id": sid,
                            "job_id": jid_owned,
                            "trace_id": tid_owned,
                            "line": line,
                        }));
                    }
                }
            };
            let update_progress = |cur: i64, tot: i64, phase: &str, item_id: &str| {
                let snap_ev = {
                    let mut j = job_out.lock_recover();
                    j.current = cur;
                    j.total = tot;
                    j.phase = phase.to_string();
                    j.item_id = item_id.to_string();
                    j.to_json()
                };
                sup.activity_runtime.update_external_progress(
                    &jid_owned,
                    cur.max(0) as u64,
                    tot.max(0) as u64,
                    item_id,
                );
                sup.emit_push("task.updated", Some(&vkey_owned), snap_ev);
                emit_ndjson(json!({
                    "schema_version": 1,
                    "event": "progress",
                    "current": cur,
                    "total": tot,
                    "phase": phase,
                    "item_id": item_id,
                }));
            };

            let (rc, cancelled, err_msg) = match route {
                NativeJobRoute::Sync => {
                    update_progress(0, 1, "sync", "");
                    let mut sync_argv = argv_owned.clone();
                    if !sync_argv.iter().any(|a| a == "--json") {
                        sync_argv.push("--json".to_string());
                    }
                    match crate::sync_ops::try_handle_sync_cli(
                        &vault_owned,
                        &sync_argv,
                        python_available,
                    ) {
                        Some((code, stdout, stderr)) => {
                            let parsed = serde_json::from_str::<Value>(stdout.trim())
                                .unwrap_or_else(
                                    |_| json!({"ok": code == 0, "stdout": stdout.trim()}),
                                );
                            if code == 0 {
                                update_progress(1, 1, "sync", "");
                                emit_ndjson(json!({
                                    "schema_version": 1,
                                    "event": "result",
                                    "operation": "sync",
                                    "result": parsed,
                                }));
                                let _ = crate::mcp::bump_vault_state_seq(&vault_owned, "sync", &[]);
                                (0, false, String::new())
                            } else {
                                let msg = parsed
                                    .get("error")
                                    .and_then(|e| e.get("message"))
                                    .and_then(Value::as_str)
                                    .filter(|s| !s.is_empty())
                                    .map(ToOwned::to_owned)
                                    .unwrap_or_else(|| {
                                        if stderr.trim().is_empty() {
                                            format!("native sync exited with code {code}")
                                        } else {
                                            stderr.trim().to_string()
                                        }
                                    });
                                emit_ndjson(json!({
                                    "schema_version": 1,
                                    "event": "error",
                                    "operation": "sync",
                                    "result": parsed,
                                }));
                                (code, false, msg)
                            }
                        }
                        None => {
                            let msg = "Native SQLite sync unavailable for this configuration (BBT mode or missing zotero.sqlite).".to_string();
                            emit_ndjson(json!({
                                "schema_version": 1,
                                "event": "error",
                                "operation": "sync",
                                "result": {"ok": false, "error": {"code": "SYNC_UNAVAILABLE", "message": msg}},
                            }));
                            (1, false, msg)
                        }
                    }
                }
                NativeJobRoute::Embed => {
                    let keys_filter = parse_argv_keys(&argv_owned);
                    let keys_slice = (!keys_filter.is_empty()).then_some(keys_filter.as_slice());
                    let force_rebuild = argv_owned.get(1).map(String::as_str) == Some("rebuild")
                        || argv_owned
                            .iter()
                            .any(|a| a == "--force" || a == "--rebuild");
                    match sup
                        .embed_bridge()
                        .sync_vault_units_to_embed_db_with_options(
                            &vault_owned,
                            keys_slice,
                            force_rebuild,
                            |cur, tot, item_id| {
                                update_progress(cur as i64, tot as i64, "embed", item_id);
                            },
                        ) {
                        Ok(res) => {
                            emit_ndjson(json!({
                                "schema_version": 1,
                                "event": "result",
                                "operation": "embed",
                                "result": {"ok": true, "command": "embed", "data": res},
                            }));
                            let _ = crate::mcp::bump_vault_state_seq(&vault_owned, "embed", &[]);
                            (0, false, String::new())
                        }
                        Err(e) => {
                            emit_ndjson(json!({
                                "schema_version": 1,
                                "event": "error",
                                "operation": "embed",
                                "result": {"ok": false, "error": {"code": "EMBED_FAILED", "message": e}},
                            }));
                            (1, false, e)
                        }
                    }
                }
                NativeJobRoute::Ocr => run_native_ocr_queue(
                    &vault_owned,
                    &argv_owned,
                    &cancel_flag,
                    &runtime_child_pid,
                    &update_progress,
                    &emit_ndjson,
                ),
                NativeJobRoute::EmbedModelInstall => {
                    run_native_embed_model_install(&cancel_flag, &update_progress, &emit_ndjson)
                }
                NativeJobRoute::Setup => {
                    run_native_setup_cli(&vault_owned, &argv_owned, &update_progress, &emit_ndjson)
                }
            };

            let final_status = if cancelled {
                JobStatus::Cancelled
            } else if rc == 0 {
                JobStatus::Succeeded
            } else {
                JobStatus::Failed
            };

            let final_snap = {
                let mut j = job_out.lock_recover();
                j.exit_code = Some(rc);
                j.finished_at = Some(now_unix_secs());
                if !err_msg.is_empty() {
                    j.error = err_msg.clone();
                    append_stderr_tail(&mut j.stderr_tail, &err_msg, 2048);
                }
                if !j.status.is_terminal() {
                    let _ = j.transition(final_status);
                }
                j.to_json()
            };

            {
                let mut g = sup.inner.lock_recover();
                g.active_jobs.remove(&jid_owned);
                if g.recent_jobs.len() >= MAX_RECENT_JOBS {
                    g.recent_jobs.pop_front();
                }
                g.recent_jobs.push_back(final_snap.clone());
            }

            let act_status = match final_status {
                JobStatus::Succeeded => crate::activity_runtime::ActivityStatus::Succeeded,
                JobStatus::Cancelled => crate::activity_runtime::ActivityStatus::Cancelled,
                _ => crate::activity_runtime::ActivityStatus::Failed,
            };
            let _ = sup.activity_runtime.finish_external_activity(
                &jid_owned,
                act_status,
                if err_msg.is_empty() {
                    None
                } else {
                    Some(err_msg.as_str())
                },
            );

            if let (Some(ref sink), Some(ref sid)) = (&on_frame, &sid_owned) {
                sink(json!({
                    "event": "stream.end",
                    "stream_id": sid,
                    "job_id": jid_owned,
                    "trace_id": tid_owned,
                    "exit_code": rc,
                    "cancelled": final_status == JobStatus::Cancelled,
                    "stderr": err_msg,
                }));
            }

            if final_status == JobStatus::Succeeded
                && matches!(
                    kind_owned.as_str(),
                    "embed" | "ocr" | "index" | "ocr.rebuild_structure" | "sync" | "setup"
                )
            {
                sup.invalidate_vault(Some(&vault_owned));
            }
            sup.emit_push("task.updated", Some(&vkey_owned), final_snap);
            let _ = sup.get_or_refresh_vault(&vault_owned);
            sup.write_heartbeat(&vault_owned);

            if final_status == JobStatus::Failed {
                if matches!(kind_owned.as_str(), "embed" | "embed.model_install") {
                    {
                        let mut g = sup.inner.lock_recover();
                        let cnt = g.auto_embed_failures.entry(vkey_owned.clone()).or_insert(0);
                        *cnt = cnt.saturating_add(1);
                    }
                    sup.persist_auto_embed_error(&vault_owned, &kind_owned, &err_msg);
                }
            } else if final_status == JobStatus::Succeeded {
                if matches!(kind_owned.as_str(), "embed" | "embed.model_install") {
                    sup.inner
                        .lock_recover()
                        .auto_embed_failures
                        .insert(vkey_owned.clone(), 0);
                    sup.clear_auto_embed_error(&vault_owned);
                }
                if matches!(
                    kind_owned.as_str(),
                    "ocr" | "ocr.rebuild_structure" | "embed.model_install"
                ) {
                    sup.clear_auto_embed_throttle(&vault_owned);
                }
                if matches!(
                    kind_owned.as_str(),
                    "ocr" | "ocr.rebuild_structure" | "sync" | "embed.model_install"
                ) {
                    sup.maybe_trigger_auto_embed(&vault_owned);
                }
                if kind_owned == "embed" {
                    sup.clear_interrupted_pause_on_success(&vault_owned);
                }
            } else if final_status == JobStatus::Cancelled && kind_owned == "embed" {
                sup.mark_auto_embed_interrupted(&vault_owned);
            }
        });

        let mut resp = json!({
            "accepted": true,
            "coalesced": false,
            "job_id": job_id,
            "trace_id": trace_id,
            "engine": "rust-native",
            "job": snap,
        });
        if let Some(sid) = stream_id {
            resp["stream_id"] = Value::String(sid);
        }
        Some(resp)
    }

    pub fn cancel_job(&self, job_or_stream_id: &str, grace_ms: u64, wait: bool) -> Value {
        let (resolved_id, job_arc) = {
            let g = self.inner.lock_recover();
            if let Some(ja) = g.active_jobs.get(job_or_stream_id).cloned() {
                (job_or_stream_id.to_string(), ja)
            } else if let Some((jid, ja)) = g.active_jobs.iter().find(|(_, arc)| {
                arc.lock().ok().and_then(|j| j.stream_id.clone()).as_deref()
                    == Some(job_or_stream_id)
            }) {
                (jid.clone(), ja.clone())
            } else {
                return json!({ "ok": false, "reason": "not_found", "job_id": job_or_stream_id });
            }
        };

        let (vault_str, snap, transitioned, is_runtime_job, is_native_trans, rt_child_pid) = {
            let mut j = job_arc.lock_recover();
            let ok = j.transition(JobStatus::Cancelling).is_ok();
            let mut rt_pid = 0u32;
            if ok {
                if let Some(ref cf) = j.cancel_flag {
                    cf.store(true, Ordering::SeqCst);
                }
                if let Some(ref rpid) = j.runtime_child_pid {
                    rt_pid = rpid.load(Ordering::SeqCst);
                }
                if let Some(ref mut c) = j.child {
                    if let Some(ref mut sin) = c.stdin {
                        let _ = sin.write_all(b"PAPERFORGE_STOP\n");
                        let _ = sin.flush();
                    }
                }
            }
            let is_native_trans = j.source == "native_trans";
            let is_cooperative_native = j.source == "runtime"
                || is_native_trans
                || (j.cancel_flag.is_some() && j.child.is_none());
            (
                j.vault.clone(),
                j.to_json(),
                ok,
                is_cooperative_native,
                is_native_trans,
                rt_pid,
            )
        };
        if !transitioned {
            return json!({
                "ok": false,
                "reason": "already_terminal",
                "job_id": resolved_id,
                "status": snap["status"],
            });
        }
        if is_runtime_job && !is_native_trans && rt_child_pid != 0 {
            kill_pid_tree(rt_child_pid);
        }
        self.emit_push("task.updated", Some(&vault_str), snap);

        let escalate = move || {
            let deadline = Instant::now() + Duration::from_millis(grace_ms.max(200));
            while Instant::now() < deadline {
                let done = {
                    let mut j = job_arc.lock_recover();
                    if is_runtime_job {
                        if !is_native_trans {
                            if let Some(ref rpid) = j.runtime_child_pid {
                                let p = rpid.load(Ordering::SeqCst);
                                if p != 0 {
                                    kill_pid_tree(p);
                                }
                            }
                        }
                        j.status.is_terminal()
                    } else {
                        match j.child.as_mut() {
                            Some(c) => matches!(c.try_wait(), Ok(Some(_))),
                            None => true,
                        }
                    }
                };
                if done {
                    return;
                }
                thread::sleep(Duration::from_millis(30));
            }
            let mut j = job_arc.lock_recover();
            if is_runtime_job {
                if is_native_trans {
                    if let Some(ref rpid) = j.runtime_child_pid {
                        let p = rpid.load(Ordering::SeqCst);
                        if p != 0 {
                            kill_pid_tree(p);
                        }
                    }
                }
                if !j.status.is_terminal() {
                    let _ = j.transition(JobStatus::Cancelled);
                    j.finished_at = Some(now_unix_secs());
                    j.exit_code = Some(130);
                }
            } else if let Some(ref mut c) = j.child {
                kill_process_tree(c);
            }
        };

        if wait {
            escalate();
        } else {
            thread::spawn(escalate);
        }
        json!({ "ok": true, "job_id": resolved_id, "status": "cancelling" })
    }

    pub fn cancel_all_jobs(&self, grace_ms: u64) {
        self.embed_bridge.shutdown();
        self.vault_world.shutdown_all();
        self.shutdown_warm_worker();
        let (ids, delegated): (Vec<String>, Vec<u32>) = {
            let g = self.inner.lock_recover();
            (
                g.active_jobs.keys().cloned().collect(),
                g.delegated_pids.keys().copied().collect(),
            )
        };
        for jid in ids {
            let _ = self.cancel_job(&jid, grace_ms, true);
        }
        for pid in delegated {
            kill_pid_tree(pid);
        }
    }

    pub fn list_jobs(&self, vault: Option<&Path>, include_recent: bool) -> Value {
        let vkey = vault.map(Self::norm_vault);
        let g = self.inner.lock_recover();
        let active: Vec<Value> = g
            .active_jobs
            .values()
            .filter_map(|ja| {
                let j = ja.lock_recover();
                if vkey.as_deref().is_none_or(|vk| j.vault == vk) {
                    Some(j.to_json())
                } else {
                    None
                }
            })
            .collect();
        let mut recent: Vec<Value> = if include_recent {
            g.recent_jobs
                .iter()
                .filter(|r| {
                    vkey.as_deref()
                        .is_none_or(|vk| r.get("vault").and_then(|v| v.as_str()) == Some(vk))
                })
                .cloned()
                .collect()
        } else {
            Vec::new()
        };
        drop(g);
        if let (true, Some(vault), Some(vkey)) = (include_recent, vault, vkey.as_deref()) {
            for record in read_index_settlements(vault, vkey) {
                let same_job = |job: &Value| {
                    job["job_id"] == record["job_id"]
                        && (job["started_at"].as_f64().unwrap_or_default()
                            - record["started_at"].as_f64().unwrap_or_default())
                        .abs()
                            < 0.00001
                };
                if !recent.iter().chain(&active).any(same_job) {
                    recent.push(record);
                }
            }
            recent.sort_by(|a, b| {
                a["finished_at"]
                    .as_f64()
                    .unwrap_or_default()
                    .total_cmp(&b["finished_at"].as_f64().unwrap_or_default())
            });
            if recent.len() > MAX_RECENT_JOBS {
                recent.drain(..recent.len() - MAX_RECENT_JOBS);
            }
        }
        json!({ "active": active, "recent": recent })
    }

    pub fn has_active_jobs(&self) -> bool {
        !self.inner.lock_recover().active_jobs.is_empty()
    }

    pub fn parent_pid(&self) -> Option<u32> {
        self.inner.lock_recover().parent_pid
    }

    pub fn check_parent_alive(&self) -> bool {
        let (ppid, init_ppid) = {
            let g = self.inner.lock_recover();
            (g.parent_pid, g.initial_ppid)
        };
        match ppid {
            Some(p) if p > 0 => is_pid_alive(p, init_ppid),
            _ => true,
        }
    }

    pub fn write_heartbeat(&self, vault: &Path) {
        let indexes_dir = resolve_engine_dir(vault).join("indexes");
        if !indexes_dir.is_dir() {
            return;
        }
        let vkey = Self::norm_vault(vault);
        let (parent_pid, active, exclusive_barrier, recent_notices) = {
            let g = self.inner.lock_recover();
            let act: Vec<Value> = g
                .active_jobs
                .values()
                .filter_map(|ja| {
                    let j = ja.lock_recover();
                    if j.vault == vkey {
                        Some(j.to_json())
                    } else {
                        None
                    }
                })
                .collect();
            let barrier = g.exclusive_barriers.get(&vkey).cloned();
            let mut notices_vec: Vec<Value> = g
                .notices
                .iter()
                .rev()
                .filter(|n| {
                    if n.get("acked").and_then(|v| v.as_bool()) == Some(true) {
                        return false;
                    }
                    let lvl = n.get("level").and_then(|v| v.as_str()).unwrap_or("info");
                    let same_vault = n
                        .get("vault")
                        .and_then(|v| v.as_str())
                        .is_none_or(|nv| nv == vkey);
                    same_vault && matches!(lvl, "warning" | "error")
                })
                .take(5)
                .cloned()
                .collect();
            notices_vec.reverse();
            (g.parent_pid, act, barrier, notices_vec)
        };
        let payload = json!({
            "schema_version": 1,
            "backend": "rust-native",
            "pid": std::process::id(),
            "parent_pid": parent_pid,
            "rss_bytes": process_rss_bytes(),
            "active_jobs": active,
            "exclusive_barrier": exclusive_barrier,
            "recent_notices": recent_notices,
            "updated_at": now_unix_secs(),
        });
        if let Ok(bytes) = serde_json::to_vec_pretty(&payload) {
            let _ = atomic_write_bytes(&indexes_dir.join(".daemon-state.json"), &bytes);
        }
    }

    pub fn health(&self, vault: Option<&Path>) -> Value {
        let rss = process_rss_bytes();
        let jobs = self.list_jobs(vault, false);
        let notices = self.list_notices(vault, false);
        let (started_at, parent_pid, cached) = {
            let g = self.inner.lock_recover();
            let c: Vec<Value> = g
                .vault_lru
                .iter()
                .map(|v| {
                    json!({
                        "vault": v.vault_key,
                        "seq": v.last_seq,
                        "workspace_count": v.workspace_map.len(),
                        "hits": v.hits,
                        "misses": v.misses,
                    })
                })
                .collect();
            (g.started_at, g.parent_pid, c)
        };
        json!({
            "ok": true,
            "backend": "rust-native",
            "version": PF_VERSION,
            "python_worker_available": Self::resolve_python_exe().is_some(),
            "pid": std::process::id(),
            "parent_pid": parent_pid,
            "uptime_sec": ((now_unix_secs() - started_at) * 100.0).round() / 100.0,
            "rss_bytes": rss,
            "rss_mb": ((rss as f64 / (1024.0 * 1024.0)) * 100.0).round() / 100.0,
            "heavy_modules_loaded": [],
            "active_jobs": jobs["active"],
            "unacked_notice_count": notices.len(),
            "cached_vaults": cached,
        })
    }

    /// Delegate a complex/mutating CLI command to the published Python worker runtime.
    pub fn delegate_to_python(
        &self,
        vault: Option<&Path>,
        argv: &[String],
        stdin_text: Option<&str>,
    ) -> (i32, String, String) {
        let is_quarantine_only = argv.iter().any(|a| a == "--quarantine-only");
        let is_exclusive_upgrade = argv.first().map(|s| s.as_str()) == Some("upgrade")
            && ((argv.iter().any(|a| a == "--apply") && !is_quarantine_only)
                || argv.iter().any(|a| a == "--rollback"));

        if let Some(v) = vault {
            if let Some(barrier) = self.has_exclusive_barrier(v) {
                let cmd_name = argv.first().map(|s| s.as_str()).unwrap_or("cli");
                let err = pf_err(
                    cmd_name,
                    "VAULT_UPGRADE_BARRIER_ACTIVE",
                    &format!("Vault exclusive upgrade barrier is active ({barrier}); try again after upgrade completes."),
                    json!({ "barrier": barrier }),
                    &["Wait for the active vault upgrade/rollback operation to finish."],
                );
                return (
                    1,
                    format!("{err}\n"),
                    format!("vault_upgrade_barrier_active: {barrier}"),
                );
            }
        }

        let Some(py_exe) = Self::resolve_python_exe() else {
            let cmd_name = argv.first().map(|s| s.as_str()).unwrap_or("cli");
            let err = pf_err(
                cmd_name,
                "NO_PYTHON",
                "PaperForge Python runtime not ready. Run `paperforge runtime install` or setup in Obsidian.",
                json!({ "native_daemon": true }),
                &["Open PaperForge Settings -> Setup to install the Python worker environment via uv"],
            );
            return (
                1,
                format!("{err}\n"),
                "NO_PYTHON: PaperForge runtime not ready.".into(),
            );
        };

        if let Some(v) = vault {
            if is_exclusive_upgrade {
                self.invalidate_vault(Some(v));
                self.acquire_exclusive_barrier(v, "upgrade_cutover_or_rollback");
            } else {
                let _ = self.get_or_refresh_vault(v);
            }
        }

        let mut cmd = Command::new(py_exe);
        cmd.args(["-m", "paperforge"]);
        if let Some(v) = vault {
            if !argv.iter().any(|a| a == "--vault") {
                cmd.arg("--vault").arg(v);
            }
            if v.is_dir() {
                cmd.current_dir(v);
            }
        }
        cmd.args(argv)
            .env("PYTHONUTF8", "1")
            .env("PYTHONIOENCODING", "utf-8")
            .stdin(if stdin_text.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        configure_worker_command(&mut cmd);

        let is_sync_cmd = argv.first().map(|s| s.as_str()) == Some("sync");
        let is_retrieve_cmd = argv.first().map(|s| s.as_str()) == Some("retrieve");
        let vkey_str = vault.map(Self::norm_vault).unwrap_or_default();
        let sync_job_id = format!("cli_sync_{}_{}", std::process::id(), now_unix_secs());
        let sync_started_at = now_unix_secs();

        let outcome = match cmd.spawn() {
            Ok(mut child) => {
                attach_child_to_job(&child);
                let pid = child.id();
                {
                    let mut g = self.inner.lock_recover();
                    g.delegated_pids.insert(pid, vkey_str.clone());
                    if is_retrieve_cmd {
                        g.active_retrieve_pids.insert(pid, vkey_str.clone());
                    }
                }
                if let Some(secret_in) = stdin_text {
                    if let Some(mut sin) = child.stdin.take() {
                        let _ = sin.write_all(secret_in.as_bytes());
                    }
                }
                let res = if is_sync_cmd {
                    let v_opt = if vkey_str.is_empty() {
                        None
                    } else {
                        Some(vkey_str.as_str())
                    };
                    self.emit_push(
                        "task.updated",
                        v_opt,
                        json!({
                            "job_id": sync_job_id,
                            "kind": "sync",
                            "status": "running",
                            "current": 0,
                            "total": 5,
                            "phase": "starting",
                            "item_id": "",
                            "vault": vkey_str,
                            "started_at": sync_started_at,
                        }),
                    );
                    let out_pipe = child.stdout.take();
                    let err_pipe = child.stderr.take();
                    let out_thread = out_pipe.map(|mut op| {
                        thread::spawn(move || {
                            use std::io::Read;
                            let mut buf = Vec::new();
                            let _ = op.read_to_end(&mut buf);
                            String::from_utf8_lossy(&buf).into_owned()
                        })
                    });
                    let mut stderr_clean = String::new();
                    let mut last_phase = String::from("starting");
                    let mut last_cur: i64 = 0;
                    let mut last_tot: i64 = 5;
                    let mut last_emit = Instant::now();
                    if let Some(ep) = err_pipe {
                        let reader = BufReader::new(ep);
                        for line in reader.lines().map_while(Result::ok) {
                            if let Some(ev) = parse_pf_progress_line(&line, last_cur, last_tot) {
                                let PfProgressEvent {
                                    phase,
                                    current: cur,
                                    total: tot,
                                    detail,
                                } = ev;
                                if phase != last_phase
                                    || last_emit.elapsed() >= Duration::from_millis(120)
                                {
                                    last_phase = phase.clone();
                                    last_cur = cur;
                                    last_tot = tot;
                                    last_emit = Instant::now();
                                    self.emit_push(
                                        "task.updated",
                                        v_opt,
                                        json!({
                                            "job_id": sync_job_id,
                                            "kind": "sync",
                                            "status": "running",
                                            "current": cur,
                                            "total": tot,
                                            "phase": phase,
                                            "item_id": detail,
                                            "vault": vkey_str,
                                            "started_at": sync_started_at,
                                        }),
                                    );
                                }
                                continue;
                            }
                            stderr_clean.push_str(&line);
                            stderr_clean.push('\n');
                        }
                    }
                    let rc = child.wait().ok().and_then(|s| s.code()).unwrap_or(1);
                    let stdout_str = out_thread.and_then(|t| t.join().ok()).unwrap_or_default();
                    self.emit_push(
                        "task.updated",
                        v_opt,
                        json!({
                            "job_id": sync_job_id,
                            "kind": "sync",
                            "status": if rc == 0 { "succeeded" } else { "failed" },
                            "current": last_tot,
                            "total": last_tot,
                            "phase": "done",
                            "item_id": "",
                            "vault": vkey_str,
                            "started_at": sync_started_at,
                            "finished_at": now_unix_secs(),
                        }),
                    );
                    (rc, stdout_str, stderr_clean)
                } else {
                    match child.wait_with_output() {
                        Ok(out) => (
                            out.status.code().unwrap_or(1),
                            String::from_utf8_lossy(&out.stdout).into_owned(),
                            String::from_utf8_lossy(&out.stderr).into_owned(),
                        ),
                        Err(e) => (1, String::new(), format!("Python worker IO error: {e}")),
                    }
                };
                {
                    let mut g = self.inner.lock_recover();
                    g.delegated_pids.remove(&pid);
                    g.active_retrieve_pids.remove(&pid);
                }
                res
            }
            Err(e) => (
                1,
                String::new(),
                format!("Failed to spawn Python worker: {e}"),
            ),
        };

        if let Some(v) = vault {
            if is_exclusive_upgrade {
                self.release_exclusive_barrier(v);
            }
            let _ = self.get_or_refresh_vault(v);
        }
        outcome
    }

    pub fn cached_vault_paths(&self) -> Vec<PathBuf> {
        self.inner
            .lock_recover()
            .vault_lru
            .iter()
            .map(|e| PathBuf::from(&e.vault_key))
            .collect()
    }

    pub fn local_model_dir_for(model_id: &str) -> PathBuf {
        let is_fast = model_id.to_ascii_lowercase().contains("potion");
        if is_fast {
            if let Ok(explicit) = env::var("PAPERFORGE_FAST_EMBED_DIR") {
                let trimmed = explicit.trim();
                if !trimmed.is_empty() {
                    return PathBuf::from(trimmed);
                }
            }
        } else if let Ok(explicit) = env::var("PAPERFORGE_ONNX_EMBED_DIR") {
            let trimmed = explicit.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed);
            }
        }
        if let Ok(root) = env::var("PAPERFORGE_MODELS_DIR") {
            let trimmed = root.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed).join(model_id);
            }
        }
        let home = env::var("USERPROFILE")
            .or_else(|_| env::var("HOME"))
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from("."));
        home.join(".paperforge").join("models").join(model_id)
    }

    pub fn local_model_dir() -> PathBuf {
        Self::local_model_dir_for("gte-multilingual-base-int8")
    }

    fn resolve_local_model_spec(vault: Option<&Path>) -> LocalModelSpec {
        let mut is_legacy_gte = false;
        if let Some(vp) = vault {
            if let Ok(cfg) = crate::config_ops::load_canonical_config(vp) {
                let model_str = cfg
                    .doc
                    .get("vector_db_api_model")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let base_str = cfg
                    .doc
                    .get("vector_db_api_base")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if model_str.to_ascii_lowercase().contains("gte-multilingual")
                    || base_str.to_ascii_lowercase().contains("gte-multilingual")
                {
                    is_legacy_gte = true;
                }
            }
        }
        if is_legacy_gte {
            let model_id = "gte-multilingual-base-int8".to_string();
            LocalModelSpec {
                model_dir: Self::local_model_dir_for(&model_id),
                model_id,
                endpoint: "local://onnx/gte-multilingual-base".to_string(),
                is_fast: false,
                est_sec_per_paper: 5.0,
            }
        } else {
            let model_id = "potion-multilingual-128M".to_string();
            LocalModelSpec {
                model_dir: Self::local_model_dir_for(&model_id),
                model_id,
                endpoint: "local://onnx/potion-multilingual-128M".to_string(),
                is_fast: true,
                est_sec_per_paper: 0.08,
            }
        }
    }

    fn reranker_ready() -> bool {
        let rr_dir = Self::local_model_dir_for("paperforge-reranker-int8");
        if rr_dir.join("model_int8.onnx").is_file() || rr_dir.join("model.onnx").is_file() {
            return true;
        }
        let gte_dir = Self::local_model_dir_for("gte-multilingual-base-int8");
        let gte_tok = gte_dir.join("tokenizer.json").is_file();
        let gte_onnx =
            gte_dir.join("model_int8.onnx").is_file() || gte_dir.join("model_fp16.onnx").is_file();
        gte_tok && gte_onnx
    }

    fn reap_same_parent_orphan_daemon(&self, vault: &Path) {
        let my_ppid = {
            let g = self.inner.lock_recover();
            g.parent_pid
        };
        let Some(ppid) = my_ppid else {
            return;
        };
        let hb_path = resolve_engine_dir(vault)
            .join("indexes")
            .join(".daemon-state.json");
        let Ok(raw) = fs::read_to_string(&hb_path) else {
            return;
        };
        let Ok(val) = serde_json::from_str::<Value>(&raw) else {
            return;
        };
        let prev_pid = val.get("pid").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
        let prev_ppid = val.get("parent_pid").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
        if prev_pid == 0 || prev_pid == std::process::id() || prev_ppid != ppid {
            return;
        }
        if !is_pid_alive(prev_pid, None) {
            return;
        }
        kill_pid_tree(prev_pid);
        let deadline = Instant::now() + Duration::from_millis(1200);
        while Instant::now() < deadline {
            if !is_pid_alive(prev_pid, None) {
                break;
            }
            thread::sleep(Duration::from_millis(40));
        }
    }

    pub fn begin_retrieve_slot(&self, vault: &Path) -> u64 {
        let vkey = Self::norm_vault(vault);
        let (seq, pids_to_kill) = {
            let mut g = self.inner.lock_recover();
            let entry = g.latest_retrieve_seq.entry(vkey.clone()).or_insert(0);
            *entry = entry.saturating_add(1);
            let seq = *entry;
            let pids: Vec<u32> = g
                .active_retrieve_pids
                .iter()
                .filter(|(_, vk)| *vk == &vkey)
                .map(|(pid, _)| *pid)
                .collect();
            for pid in &pids {
                g.active_retrieve_pids.remove(pid);
            }
            (seq, pids)
        };
        for pid in pids_to_kill {
            kill_pid_tree(pid);
        }
        seq
    }

    pub fn is_retrieve_current(&self, vault: &Path, seq: u64) -> bool {
        let vkey = Self::norm_vault(vault);
        self.inner
            .lock_recover()
            .latest_retrieve_seq
            .get(&vkey)
            .copied()
            .unwrap_or(0)
            == seq
    }

    pub fn cancel_retrieve(&self, vault: Option<&Path>) -> usize {
        let pids_to_kill = {
            let mut g = self.inner.lock_recover();
            if let Some(v) = vault {
                let vkey = Self::norm_vault(v);
                let entry = g.latest_retrieve_seq.entry(vkey.clone()).or_insert(0);
                *entry = entry.saturating_add(1);
                let pids: Vec<u32> = g
                    .active_retrieve_pids
                    .iter()
                    .filter(|(_, vk)| *vk == &vkey)
                    .map(|(pid, _)| *pid)
                    .collect();
                for pid in &pids {
                    g.active_retrieve_pids.remove(pid);
                }
                pids
            } else {
                for v in g.latest_retrieve_seq.values_mut() {
                    *v = v.saturating_add(1);
                }
                let pids: Vec<u32> = g.active_retrieve_pids.keys().copied().collect();
                g.active_retrieve_pids.clear();
                pids
            }
        };
        let n = pids_to_kill.len();
        for pid in pids_to_kill {
            kill_pid_tree(pid);
        }
        n
    }

    fn auto_embed_error_path(vault: &Path) -> PathBuf {
        resolve_engine_dir(vault)
            .join("indexes")
            .join(".auto-embed-error.json")
    }

    fn auto_embed_paused_path(vault: &Path) -> PathBuf {
        resolve_engine_dir(vault)
            .join("indexes")
            .join(".auto-embed-paused")
    }

    pub fn is_auto_embed_paused(&self, vault: &Path) -> bool {
        Self::auto_embed_paused_path(vault).is_file()
    }

    pub fn auto_embed_pause_reason(&self, vault: &Path) -> String {
        fs::read_to_string(Self::auto_embed_paused_path(vault))
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v.get("reason").and_then(|r| r.as_str()).map(String::from))
            .unwrap_or_default()
    }

    /// Persist (or clear) the auto-embed pause marker. Returns true only when
    /// the on-disk state now matches the request: a failed pause write must
    /// never be reported as paused.
    pub fn set_auto_embed_paused(&self, vault: &Path, paused: bool, reason: &str) -> bool {
        let path = Self::auto_embed_paused_path(vault);
        if paused {
            let payload = json!({
                "paused": true,
                "reason": reason,
                "updated_at": now_unix_secs(),
            });
            let Ok(bytes) = serde_json::to_vec(&payload) else {
                return false;
            };
            atomic_write_bytes(&path, &bytes).is_ok() && path.is_file()
        } else if path.exists() {
            fs::remove_file(&path).is_ok() && !path.exists()
        } else {
            true
        }
    }

    /// A cancelled build marks the vault interrupted unless the user already
    /// paused it (reason "user" wins over a later cancel settle).
    fn mark_auto_embed_interrupted(&self, vault: &Path) {
        if self.auto_embed_pause_reason(vault) != "user" {
            let _ = self.set_auto_embed_paused(vault, true, "interrupted");
        }
    }

    /// A successful build clears an interrupted pause, never a user pause.
    fn clear_interrupted_pause_on_success(&self, vault: &Path) {
        if self.auto_embed_pause_reason(vault) == "interrupted" {
            let _ = self.set_auto_embed_paused(vault, false, "");
        }
    }

    fn active_auto_embed_job(&self, vault: &Path) -> Option<(String, JobStatus)> {
        let vkey = Self::norm_vault(vault);
        let g = self.inner.lock_recover();
        g.active_jobs.values().find_map(|arc| {
            let j = arc.lock().ok()?;
            if j.vault == vkey
                && matches!(j.kind.as_str(), "embed" | "embed.model_install")
                && matches!(
                    j.status,
                    JobStatus::Queued | JobStatus::Running | JobStatus::Cancelling
                )
            {
                Some((j.job_id.clone(), j.status))
            } else {
                None
            }
        })
    }

    /// Brief bounded wait for a just-cancelled embed job to leave the registry
    /// so a fast resume cannot run a second embed process concurrently.
    fn wait_for_cancelling_embed_settle(&self, vault: &Path) {
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            match self.active_auto_embed_job(vault) {
                Some((_, JobStatus::Cancelling)) => {
                    thread::sleep(Duration::from_millis(40));
                }
                _ => return,
            }
        }
    }

    pub fn pause_auto_embed(&self, vault: &Path) -> Value {
        if !self.set_auto_embed_paused(vault, true, "user") {
            // The marker could not be persisted: report failure and the real
            // on-disk state so the UI never claims a pause that did not happen.
            return json!({
                "ok": false,
                "paused": self.is_auto_embed_paused(vault),
                "cancelled": 0,
                "reason": "pause_not_persisted",
            });
        }
        let vkey = Self::norm_vault(vault);
        let job_ids: Vec<String> = {
            let g = self.inner.lock_recover();
            g.active_jobs
                .values()
                .filter_map(|arc| {
                    let j = arc.lock().ok()?;
                    if j.vault == vkey
                        && matches!(j.kind.as_str(), "embed" | "embed.model_install")
                        && matches!(j.status, JobStatus::Queued | JobStatus::Running)
                    {
                        Some(j.job_id.clone())
                    } else {
                        None
                    }
                })
                .collect()
        };
        let mut cancelled = 0usize;
        for jid in &job_ids {
            let res = self.cancel_job(jid, 1500, false);
            if res.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
                cancelled += 1;
            }
        }
        json!({
            "ok": true,
            "paused": self.is_auto_embed_paused(vault),
            "cancelled": cancelled,
            "reason": "",
        })
    }

    fn resume_or_retry_auto_embed(&self, vault: &Path, is_retry: bool) -> Value {
        let paused_now = self.is_auto_embed_paused(vault);
        let pause_reason = self.auto_embed_pause_reason(vault);
        let fail = |reason: &str, paused: bool| {
            json!({
                "ok": false,
                "started": false,
                "paused": paused,
                "reason": reason,
            })
        };
        let Ok(cfg) = crate::config_ops::load_canonical_config(vault) else {
            return fail("config_unavailable", paused_now);
        };
        let enabled = cfg
            .doc
            .get("local_embedding_enabled")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let ptype = cfg
            .doc
            .get("vector_db_provider_type")
            .and_then(|v| v.as_str())
            .unwrap_or("openai_sdk");
        if !enabled || ptype != "onnx_local" {
            // Failure keeps the original persisted state.
            return fail("local_embedding_disabled", paused_now);
        }
        self.wait_for_cancelling_embed_settle(vault);
        if let Some((job_id, status)) = self.active_auto_embed_job(vault) {
            if matches!(status, JobStatus::Queued | JobStatus::Running) {
                let cleared = self.set_auto_embed_paused(vault, false, "");
                if is_retry {
                    self.reset_auto_embed_circuit(vault);
                }
                return json!({
                    "ok": cleared,
                    "started": true,
                    "paused": self.is_auto_embed_paused(vault),
                    "reason": "already_running",
                    "job_id": job_id,
                });
            }
            return fail("previous_job_still_stopping", paused_now);
        }
        let spec = Self::resolve_local_model_spec(Some(vault));
        let (files_ready, _) = spec.files_ready_and_bytes();
        let kind = if !files_ready {
            "embed.model_install"
        } else {
            "embed"
        };
        // Clear the stale failure circuit first so a fresh attempt is not
        // reported as the previous error, then release the pause. A failed
        // start restores the persisted pause so the UI keeps the old state.
        self.reset_auto_embed_circuit(vault);
        let cleared = self.set_auto_embed_paused(vault, false, "");
        let res = self.submit_job(vault, kind, None, None, false);
        let accepted = res
            .get("accepted")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        if !accepted {
            let reason = res
                .get("reason")
                .and_then(|v| v.as_str())
                .unwrap_or("submit_failed")
                .to_string();
            if paused_now && !cleared {
                let _ = self.set_auto_embed_paused(vault, true, &pause_reason);
            }
            return fail(&reason, self.is_auto_embed_paused(vault));
        }
        let submitted_job = res
            .get("job")
            .and_then(|j| j.get("job_id"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        json!({
            "ok": cleared,
            "started": true,
            "paused": self.is_auto_embed_paused(vault),
            "reason": if cleared { "" } else { "pause_not_cleared" },
            "job_id": submitted_job,
            "coalesced": res.get("coalesced").and_then(|v| v.as_bool()).unwrap_or(false),
        })
    }

    pub fn resume_auto_embed(&self, vault: &Path) -> Value {
        self.resume_or_retry_auto_embed(vault, false)
    }

    pub fn retry_auto_embed(&self, vault: &Path) -> Value {
        let mut v = self.resume_or_retry_auto_embed(vault, true);
        let started = v.get("started").and_then(|s| s.as_bool()).unwrap_or(false);
        v["retried"] = json!(started);
        v
    }

    /// True when the local vector target is fully specified: local provider
    /// plus a chosen model. A provider switch without a model must not start
    /// work against the previous model.
    pub fn local_embedding_target_ready(&self, vault: &Path) -> bool {
        let Ok(cfg) = crate::config_ops::load_canonical_config(vault) else {
            return false;
        };
        let ptype = cfg
            .doc
            .get("vector_db_provider_type")
            .and_then(|v| v.as_str())
            .unwrap_or("openai_sdk");
        if ptype != "onnx_local" {
            return false;
        }
        let model = cfg
            .doc
            .get("vector_db_api_model")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        !model.is_empty()
    }

    /// Explicit `local_embedding_enabled` config set (already persisted).
    /// Enable clears the persisted pause and starts only threshold-bounded
    /// work via `maybe_trigger_auto_embed`; disable persists a pause and
    /// stops the running build. Unrelated config keys never reach here.
    pub fn on_local_embedding_enabled_set(&self, vault: &Path, enabled: bool) -> Value {
        if enabled {
            let cleared = self.set_auto_embed_paused(vault, false, "");
            if cleared {
                self.reset_auto_embed_circuit(vault);
                if self.local_embedding_target_ready(vault) {
                    self.maybe_trigger_auto_embed(vault);
                }
            }
            json!({
                "ok": cleared,
                "enabled": true,
                "paused": self.is_auto_embed_paused(vault),
                "reason": if cleared { "" } else { "pause_not_cleared" },
            })
        } else {
            self.pause_auto_embed(vault)
        }
    }

    pub fn persist_auto_embed_error(&self, vault: &Path, kind: &str, err_msg: &str) {
        let path = Self::auto_embed_error_path(vault);
        let payload = json!({
            "kind": kind,
            "error": err_msg,
            "updated_at": now_unix_secs(),
        });
        if let Ok(bytes) = serde_json::to_vec(&payload) {
            let _ = atomic_write_bytes(&path, &bytes);
        }
    }

    pub fn clear_auto_embed_error(&self, vault: &Path) {
        let path = Self::auto_embed_error_path(vault);
        if path.exists() {
            let _ = fs::remove_file(path);
        }
    }

    pub fn clear_auto_embed_throttle(&self, vault: &Path) {
        let vkey = Self::norm_vault(vault);
        let mut g = self.inner.lock_recover();
        g.auto_embed_cooldowns.remove(&vkey);
        g.auto_embed_settled.remove(&vkey);
    }

    fn query_embedded_papers(
        conn: &rusqlite::Connection,
        embed_snap: &crate::embed_bridge::EmbedDbSnapshot,
    ) -> i64 {
        if embed_snap.has_vectors() {
            return embed_snap.paper_count();
        }
        conn.query_row(
            "SELECT COUNT(DISTINCT paper_id) FROM (
                SELECT paper_id FROM vec_body_meta WHERE unit_id <> ''
                UNION
                SELECT paper_id FROM vec_objects_meta WHERE unit_id <> ''
             )",
            [],
            |r| r.get(0),
        )
        .or_else(|_| {
            conn.query_row(
                "SELECT COUNT(DISTINCT paper_id) FROM vec_body_meta WHERE unit_id <> ''",
                [],
                |r| r.get(0),
            )
        })
        .unwrap_or(0)
    }

    fn query_eligible_embed_papers(conn: &rusqlite::Connection) -> i64 {
        let exclude_conflict_sql = if crate::query_ops::table_columns(conn, "ocr_catalog")
            .iter()
            .any(|c| c == "plan_facts_json")
        {
            " AND NOT EXISTS (
                SELECT 1 FROM ocr_catalog c
                WHERE c.zotero_key = p.zotero_key
                  AND json_valid(c.plan_facts_json) = 1
                  AND json_extract(c.plan_facts_json, '$.source_issue') IN ('source_conflict', 'pdf_missing')
              )"
        } else {
            ""
        };
        let meta_manifest_cnt: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM meta WHERE key LIKE 'manifest:%'",
                [],
                |r| r.get(0),
            )
            .unwrap_or(0);
        if meta_manifest_cnt > 0 {
            let sql = format!(
                "SELECT COUNT(DISTINCT p.zotero_key)
                 FROM papers p
                 JOIN meta m ON m.key = 'manifest:' || p.zotero_key
                 WHERE p.ocr_status = 'done'
                   AND (
                     EXISTS (SELECT 1 FROM body_units b WHERE b.paper_id = p.zotero_key AND b.indexable = 1)
                     OR EXISTS (SELECT 1 FROM object_units o WHERE o.paper_id = p.zotero_key AND o.indexable = 1)
                   ){exclude_conflict_sql}"
            );
            if let Ok(cnt) = conn.query_row::<i64, _, _>(&sql, [], |r| r.get(0)) {
                return cnt;
            }
        }
        let manifest_cnt: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM build_state WHERE key LIKE 'retrieval_manifest:%'",
                [],
                |r| r.get(0),
            )
            .unwrap_or(0);
        if manifest_cnt > 0 {
            let sql = format!(
                "SELECT COUNT(DISTINCT p.zotero_key)
                 FROM papers p
                 JOIN build_state bs ON bs.key = 'retrieval_manifest:' || p.zotero_key
                 WHERE p.ocr_status = 'done'
                   AND (
                     EXISTS (SELECT 1 FROM body_units b WHERE b.paper_id = p.zotero_key AND b.indexable = 1)
                     OR EXISTS (SELECT 1 FROM object_units o WHERE o.paper_id = p.zotero_key AND o.indexable = 1)
                   ){exclude_conflict_sql}"
            );
            if let Ok(cnt) = conn.query_row::<i64, _, _>(&sql, [], |r| r.get(0)) {
                return cnt;
            }
        }
        let has_units_data = {
            let bu_cnt: i64 = if crate::query_ops::table_exists(conn, "body_units") {
                conn.query_row(
                    "SELECT COUNT(*) FROM body_units WHERE indexable = 1",
                    [],
                    |r| r.get(0),
                )
                .unwrap_or(0)
            } else {
                0
            };
            let ou_cnt: i64 = if crate::query_ops::table_exists(conn, "object_units") {
                conn.query_row(
                    "SELECT COUNT(*) FROM object_units WHERE indexable = 1",
                    [],
                    |r| r.get(0),
                )
                .unwrap_or(0)
            } else {
                0
            };
            (bu_cnt > 0, ou_cnt > 0)
        };
        let fallback_units_sql = match has_units_data {
            (true, true) => {
                " AND (EXISTS (SELECT 1 FROM body_units b WHERE b.paper_id = p.zotero_key AND b.indexable = 1) \
                       OR EXISTS (SELECT 1 FROM object_units o WHERE o.paper_id = p.zotero_key AND o.indexable = 1))"
            }
            (true, false) => {
                " AND EXISTS (SELECT 1 FROM body_units b WHERE b.paper_id = p.zotero_key AND b.indexable = 1)"
            }
            (false, true) => {
                " AND EXISTS (SELECT 1 FROM object_units o WHERE o.paper_id = p.zotero_key AND o.indexable = 1)"
            }
            (false, false) => "",
        };
        let fallback_sql = format!(
            "SELECT COUNT(*) FROM papers p WHERE p.ocr_status='done'{fallback_units_sql}{exclude_conflict_sql}"
        );
        conn.query_row(&fallback_sql, [], |r| r.get(0)).unwrap_or(0)
    }

    fn query_vector_stale_papers(
        conn: &rusqlite::Connection,
        embed_snap: &crate::embed_bridge::EmbedDbSnapshot,
    ) -> i64 {
        if embed_snap.has_vectors() {
            let mut count = 0i64;
            let sql = "SELECT DISTINCT p.zotero_key
                       FROM papers p
                       JOIN meta m ON m.key = 'manifest:' || p.zotero_key
                       JOIN lineage l ON l.paper_id = p.zotero_key AND l.layer = 'vector'
                       WHERE p.ocr_status = 'done'
                         AND json_extract(m.value, '$.retrieval_identity') IS NOT NULL
                         AND json_extract(m.value, '$.retrieval_identity') <> ''
                         AND COALESCE(l.derived_from, '') <> json_extract(m.value, '$.retrieval_identity')
                         AND (
                           EXISTS (SELECT 1 FROM body_units b WHERE b.paper_id = p.zotero_key AND b.indexable = 1)
                           OR EXISTS (SELECT 1 FROM object_units o WHERE o.paper_id = p.zotero_key AND o.indexable = 1)
                         )";
            if let Ok(mut stmt) = conn.prepare(sql) {
                if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) {
                    for pid in rows.flatten() {
                        if embed_snap.doc_ids.contains(&pid) {
                            count += 1;
                        }
                    }
                }
            }
            return count;
        }
        conn.query_row(
            "SELECT COUNT(DISTINCT p.zotero_key)
             FROM papers p
             JOIN meta m ON m.key = 'manifest:' || p.zotero_key
             JOIN lineage l ON l.paper_id = p.zotero_key AND l.layer = 'vector'
             WHERE p.ocr_status = 'done'
               AND json_extract(m.value, '$.retrieval_identity') IS NOT NULL
               AND json_extract(m.value, '$.retrieval_identity') <> ''
               AND COALESCE(l.derived_from, '') <> json_extract(m.value, '$.retrieval_identity')
               AND (
                 EXISTS (SELECT 1 FROM body_units b WHERE b.paper_id = p.zotero_key AND b.indexable = 1)
                 OR EXISTS (SELECT 1 FROM object_units o WHERE o.paper_id = p.zotero_key AND o.indexable = 1)
               )
               AND (
                 EXISTS (SELECT 1 FROM vec_body_meta vm WHERE vm.paper_id = p.zotero_key AND vm.unit_id <> '')
                 OR EXISTS (SELECT 1 FROM vec_objects_meta vo WHERE vo.paper_id = p.zotero_key AND vo.unit_id <> '')
               )",
            [],
            |r| r.get(0),
        )
        .or_else(|_| {
            conn.query_row(
                "SELECT COUNT(DISTINCT p.zotero_key)
                 FROM papers p
                 JOIN meta m ON m.key = 'manifest:' || p.zotero_key
                 JOIN lineage l ON l.paper_id = p.zotero_key AND l.layer = 'vector'
                 WHERE p.ocr_status = 'done'
                   AND json_extract(m.value, '$.retrieval_identity') IS NOT NULL
                   AND json_extract(m.value, '$.retrieval_identity') <> ''
                   AND COALESCE(l.derived_from, '') <> json_extract(m.value, '$.retrieval_identity')
                   AND (
                     EXISTS (SELECT 1 FROM body_units b WHERE b.paper_id = p.zotero_key AND b.indexable = 1)
                     OR EXISTS (SELECT 1 FROM object_units o WHERE o.paper_id = p.zotero_key AND o.indexable = 1)
                   )
                   AND EXISTS (SELECT 1 FROM vec_body_meta vm WHERE vm.paper_id = p.zotero_key AND vm.unit_id <> '')",
                [],
                |r| r.get(0),
            )
        })
        .unwrap_or(0)
    }

    pub fn reset_auto_embed_circuit(&self, vault: &Path) {
        let vkey = Self::norm_vault(vault);
        {
            let mut g = self.inner.lock_recover();
            g.auto_embed_failures.insert(vkey.clone(), 0);
            g.auto_embed_cooldowns.remove(&vkey);
            g.auto_embed_settled.remove(&vkey);
            g.deferred_auto_embed.remove(&vkey);
        }
        self.clear_auto_embed_error(vault);
    }

    pub fn read_local_embed_status(&self, vault: Option<&Path>) -> Value {
        let spec = Self::resolve_local_model_spec(vault);
        let model_dir = spec.model_dir.clone();
        let state_path = model_dir.join(".install-state.json");

        let saved_state: Value = fs::read_to_string(&state_path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or(Value::Null);

        let (files_ready, ready_bytes) = spec.files_ready_and_bytes();

        let mut model_status = if files_ready {
            "ready".to_string()
        } else {
            saved_state
                .get("status")
                .and_then(|v| v.as_str())
                .unwrap_or("not_installed")
                .to_string()
        };

        let mut error_msg = if files_ready {
            String::new()
        } else {
            saved_state
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string()
        };

        let (
            enabled,
            provider_type,
            active_job_kind,
            active_job_id,
            active_cur,
            active_tot,
            auto_err,
            paused,
            ocr_done,
            embedded_papers,
            stale_papers,
            stored_endpoint,
            live_status,
            live_total,
            shadow_ep,
            shadow_cur,
            shadow_tot,
            shadow_status,
            shadow_pid,
        ) = if let Some(vp) = vault {
            let cfg = crate::config_ops::load_canonical_config(vp).ok();
            let en = cfg
                .as_ref()
                .and_then(|c| c.doc.get("local_embedding_enabled"))
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let pt = cfg
                .as_ref()
                .and_then(|c| c.doc.get("vector_db_provider_type"))
                .and_then(|v| v.as_str())
                .unwrap_or("openai_sdk")
                .to_string();
            let vkey = Self::norm_vault(vp);
            let (active_k, active_id, a_cur, a_tot) = {
                let g = self.inner.lock_recover();
                g.active_jobs
                    .values()
                    .find_map(|arc| {
                        let j = arc.lock().ok()?;
                        if j.vault == vkey
                            && matches!(j.kind.as_str(), "embed" | "embed.model_install")
                            && matches!(j.status, JobStatus::Queued | JobStatus::Running)
                        {
                            Some((
                                j.kind.clone(),
                                j.job_id.clone(),
                                j.current as i64,
                                j.total as i64,
                            ))
                        } else {
                            None
                        }
                    })
                    .unwrap_or_else(|| (String::new(), String::new(), 0, 0))
            };
            let ae: String = fs::read_to_string(Self::auto_embed_error_path(vp))
                .ok()
                .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(String::from))
                .unwrap_or_default();
            let paused = self.is_auto_embed_paused(vp);
            let db_path = resolve_engine_dir(vp).join("indexes").join("paperforge.db");
            let build_db_path = resolve_engine_dir(vp)
                .join("indexes")
                .join("paperforge.db.build");
            let embed_snap = crate::embed_bridge::read_embed_db_coverage(vp);
            let (ocr_d, emb_p, stale_p, ep_s, lv_st, lv_tot) =
                if let Some(conn) = open_readonly_db(&db_path) {
                    let od = Self::query_eligible_embed_papers(&conn);
                    let ep = Self::query_embedded_papers(&conn, &embed_snap);
                    let sp = Self::query_vector_stale_papers(&conn, &embed_snap);
                    let sep: String = conn
                        .query_row(
                            "SELECT value FROM build_state WHERE key='vector_provider_endpoint'",
                            [],
                            |r| r.get(0),
                        )
                        .unwrap_or_default();
                    let sep_clean = sep.trim_matches('"').to_string();
                    let stored_ep = if !sep_clean.is_empty() {
                        sep_clean
                    } else {
                        embed_snap.embed_identity.clone()
                    };
                    let l_st = conn
                        .query_row::<String, _, _>(
                            "SELECT value FROM build_state WHERE key='status'",
                            [],
                            |r| r.get(0),
                        )
                        .unwrap_or_default()
                        .trim()
                        .trim_matches('"')
                        .to_string();
                    let l_tot: i64 = conn
                        .query_row::<String, _, _>(
                            "SELECT value FROM build_state WHERE key='total'",
                            [],
                            |r| r.get(0),
                        )
                        .ok()
                        .and_then(|s| s.trim().trim_matches('"').parse::<i64>().ok())
                        .unwrap_or(0);
                    (od, ep, sp, stored_ep, l_st, l_tot)
                } else {
                    (
                        0,
                        embed_snap.paper_count(),
                        0,
                        embed_snap.embed_identity.clone(),
                        String::new(),
                        0,
                    )
                };
            let (sh_ep, sh_cur, sh_tot, sh_st, sh_pid) = if build_db_path.is_file() {
                if let Some(sconn) = open_readonly_db(&build_db_path) {
                    let s_ep = sconn
                        .query_row::<String, _, _>(
                            "SELECT value FROM build_state WHERE key='vector_provider_endpoint'",
                            [],
                            |r| r.get(0),
                        )
                        .unwrap_or_default()
                        .trim_matches('"')
                        .to_string();
                    let s_cur = sconn
                        .query_row::<String, _, _>(
                            "SELECT value FROM build_state WHERE key='current'",
                            [],
                            |r| r.get(0),
                        )
                        .ok()
                        .and_then(|s| s.trim().parse::<i64>().ok())
                        .unwrap_or(0);
                    let s_tot = sconn
                        .query_row::<String, _, _>(
                            "SELECT value FROM build_state WHERE key='total'",
                            [],
                            |r| r.get(0),
                        )
                        .ok()
                        .and_then(|s| s.trim().parse::<i64>().ok())
                        .unwrap_or(0);
                    let s_st = sconn
                        .query_row::<String, _, _>(
                            "SELECT value FROM build_state WHERE key='status'",
                            [],
                            |r| r.get(0),
                        )
                        .unwrap_or_default()
                        .trim_matches('"')
                        .to_string();
                    let s_pid = sconn
                        .query_row::<String, _, _>(
                            "SELECT value FROM build_state WHERE key='pid'",
                            [],
                            |r| r.get(0),
                        )
                        .ok()
                        .and_then(|s| s.trim().trim_matches('"').parse::<u32>().ok())
                        .unwrap_or(0);
                    (s_ep, s_cur, s_tot, s_st, s_pid)
                } else {
                    (String::new(), 0, 0, String::new(), 0)
                }
            } else {
                (String::new(), 0, 0, String::new(), 0)
            };
            (
                en, pt, active_k, active_id, a_cur, a_tot, ae, paused, ocr_d, emb_p, stale_p, ep_s,
                lv_st, lv_tot, sh_ep, sh_cur, sh_tot, sh_st, sh_pid,
            )
        } else {
            (
                false,
                "openai_sdk".to_string(),
                String::new(),
                String::new(),
                0,
                0,
                String::new(),
                false,
                0,
                0,
                0,
                String::new(),
                String::new(),
                0,
                String::new(),
                0,
                0,
                String::new(),
                0,
            )
        };

        let has_install_owner = active_job_kind == "embed.model_install";
        let saved_updated_at = saved_state
            .get("updated_at")
            .and_then(|v| v.as_f64())
            .unwrap_or(0.0);
        let download_interrupted = !files_ready
            && download_state_is_interrupted(
                &model_status.clone(),
                saved_updated_at,
                now_unix_secs(),
                has_install_owner,
                paused,
            );
        if download_interrupted {
            model_status = "error".to_string();
            if error_msg.is_empty() {
                error_msg = if paused {
                    "Model download is not running while the local vector build is paused."
                        .to_string()
                } else {
                    "Model download was interrupted before completion.".to_string()
                };
            }
        } else if !auto_err.is_empty() && error_msg.is_empty() {
            error_msg = auto_err;
            model_status = "error".to_string();
        } else if has_install_owner && !files_ready {
            model_status = "downloading".to_string();
            error_msg = String::new();
        }

        let total_bytes = if files_ready {
            ready_bytes
        } else {
            saved_state
                .get("total_bytes")
                .and_then(|v| v.as_u64())
                .unwrap_or(0)
        };
        let downloaded_bytes = if files_ready {
            total_bytes
        } else {
            saved_state
                .get("downloaded_bytes")
                .and_then(|v| v.as_u64())
                .unwrap_or(0)
        };
        let progress_pct = if files_ready {
            100.0
        } else {
            saved_state
                .get("progress_pct")
                .and_then(|v| v.as_f64())
                .unwrap_or(0.0)
        };

        let is_local_active = enabled && provider_type == "onnx_local";
        let shadow_matches_config = !shadow_ep.is_empty() && shadow_ep == spec.endpoint;
        let embed_db_has_vectors = vault
            .map(|vp| crate::embed_bridge::read_embed_db_coverage(vp).has_vectors())
            .unwrap_or(false);
        let is_model_switch = !embed_db_has_vectors
            && !stored_endpoint.is_empty()
            && stored_endpoint != spec.endpoint;
        let pending_papers = if ocr_done <= 0 {
            0
        } else if is_model_switch {
            ocr_done
        } else if stale_papers == 0
            && embedded_papers >= ocr_done
            && (embed_db_has_vectors
                || (live_status == "completed" && live_total > 0 && embedded_papers >= live_total))
        {
            0
        } else {
            (ocr_done - embedded_papers).max(0) + stale_papers
        };
        // The eligible library count is not a denominator for work in flight.
        let (build_current, build_total) = if active_tot > 0
            && (0..=active_tot).contains(&active_cur)
        {
            (active_cur, active_tot)
        } else if shadow_matches_config && shadow_tot > 0 && (0..=shadow_tot).contains(&shadow_cur)
        {
            (shadow_cur, shadow_tot)
        } else {
            (0, 0)
        };
        let external_build_pid = if active_job_kind.is_empty()
            && shadow_status == "running"
            && shadow_pid > 0
            && is_pid_alive(shadow_pid, None)
        {
            shadow_pid
        } else {
            0
        };
        let auto_embed_max: i64 = if spec.is_fast { 500 } else { 20 };
        let needs_manual_rebuild = is_local_active
            && files_ready
            && active_job_kind != "embed"
            && !paused
            && ocr_done > 0
            && (is_model_switch || pending_papers > auto_embed_max);
        let estimated_minutes = if pending_papers <= 0 {
            0
        } else {
            ((pending_papers as f64) * spec.est_sec_per_paper / 60.0)
                .ceil()
                .max(1.0) as i64
        };
        let reranker_ready = Self::reranker_ready();
        let active_ep = saved_state
            .get("active_ep")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(if spec.is_fast && files_ready {
                "Model2Vec-CPU"
            } else {
                ""
            });

        let (active_ocr_kind, has_deferred_flag) = if let Some(vp) = vault {
            let vkey = Self::norm_vault(vp);
            let g = self.inner.lock_recover();
            let ocr_k = g
                .active_jobs
                .values()
                .find_map(|arc| {
                    let j = arc.lock().ok()?;
                    if j.vault == vkey
                        && matches!(
                            j.kind.as_str(),
                            "ocr" | "ocr.rebuild_structure" | "upgrade.heal"
                        )
                        && matches!(j.status, JobStatus::Queued | JobStatus::Running)
                    {
                        Some(j.kind.clone())
                    } else {
                        None
                    }
                })
                .unwrap_or_default();
            let def = g.deferred_auto_embed.contains(&vkey);
            (ocr_k, def)
        } else {
            (String::new(), false)
        };
        let deferred_for_ocr = !active_ocr_kind.is_empty()
            && (has_deferred_flag
                || (is_local_active
                    && files_ready
                    && !paused
                    && active_job_kind.is_empty()
                    && pending_papers > 0));

        json!({
            "enabled": is_local_active,
            "provider_type": provider_type,
            "status": model_status,
            "model_ready": files_ready,
            "model_id": spec.model_id,
            "is_fast_engine": spec.is_fast,
            "is_legacy_local_model": !spec.is_fast,
            "reranker_ready": reranker_ready,
            "model_dir": model_dir.to_string_lossy(),
            "total_bytes": total_bytes,
            "downloaded_bytes": downloaded_bytes,
            "progress_pct": progress_pct,
            "active_ep": active_ep,
            "active_job_kind": active_job_kind,
            "active_job_id": active_job_id,
            "deferred_for_ocr": deferred_for_ocr,
            "active_ocr_kind": active_ocr_kind,
            "build_current": build_current,
            "build_total": build_total,
            "shadow_matches_config": shadow_matches_config,
            "shadow_current": if shadow_matches_config { shadow_cur } else { 0 },
            "shadow_total": if shadow_matches_config { shadow_tot } else { 0 },
            "external_build_pid": external_build_pid,
            "paused": paused,
            "pause_reason": if paused {
                vault
                    .map(|vp| self.auto_embed_pause_reason(vp))
                    .unwrap_or_default()
            } else {
                String::new()
            },
            "download_interrupted": download_interrupted,
            "has_indexable_content": ocr_done > 0,
            "ocr_done": ocr_done,
            "embedded_papers": embedded_papers,
            "stale_papers": stale_papers,
            "pending_papers": pending_papers,
            "is_model_switch": is_model_switch,
            "stored_endpoint": stored_endpoint,
            "needs_manual_rebuild": needs_manual_rebuild,
            "estimated_minutes": estimated_minutes,
            "error": error_msg,
        })
    }

    fn ensure_warm_worker_locked(
        slot: &mut Option<WarmWorkerHandle>,
    ) -> Option<&mut WarmWorkerHandle> {
        if let Some(ref mut hw) = slot {
            if let Ok(None) = hw.child.try_wait() {
                return slot.as_mut();
            }
            let _ = hw.child.kill();
            let _ = hw.child.wait();
            *slot = None;
        }
        let py_exe = Self::resolve_python_exe()?;
        let mut cmd = Command::new(py_exe);
        cmd.args([
            "-m",
            "paperforge.embedding.local_query_worker",
            "--idle-timeout",
            "300",
        ])
        .env("PYTHONUTF8", "1")
        .env("PYTHONIOENCODING", "utf-8")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
        configure_worker_command(&mut cmd);
        let mut child = cmd.spawn().ok()?;
        attach_child_to_job(&child);
        let stdin = child.stdin.take()?;
        let stdout = BufReader::new(child.stdout.take()?);
        *slot = Some(WarmWorkerHandle {
            child,
            stdin,
            stdout,
        });
        slot.as_mut()
    }

    pub fn shutdown_warm_worker(&self) {
        let mut slot = self.warm_worker.lock_recover();
        if let Some(mut hw) = slot.take() {
            let _ = hw.stdin.write_all(b"{\"cmd\":\"shutdown\"}\n");
            let _ = hw.stdin.flush();
            let _ = hw.child.kill();
            let _ = hw.child.wait();
        }
    }

    pub fn warmup_local_worker(&self, vault: Option<&Path>) -> Value {
        let mut slot = self.warm_worker.lock_recover();
        let Some(hw) = Self::ensure_warm_worker_locked(&mut slot) else {
            return json!({ "ok": false, "reason": "NO_PYTHON" });
        };
        let req = json!({
            "id": 0,
            "cmd": "warmup",
            "vault": vault.map(|p| p.to_string_lossy().into_owned()).unwrap_or_default(),
        });
        let line = format!("{req}\n");
        if hw.stdin.write_all(line.as_bytes()).is_err() || hw.stdin.flush().is_err() {
            let _ = hw.child.kill();
            let _ = hw.child.wait();
            *slot = None;
            return json!({ "ok": false, "reason": "worker_write_failed" });
        }
        let mut resp_line = String::new();
        if hw.stdout.read_line(&mut resp_line).is_err() || resp_line.trim().is_empty() {
            let _ = hw.child.kill();
            let _ = hw.child.wait();
            *slot = None;
            return json!({ "ok": false, "reason": "worker_read_failed" });
        }
        serde_json::from_str(&resp_line).unwrap_or_else(|_| json!({ "ok": true }))
    }

    pub fn execute_warm_retrieve(
        &self,
        vault: &Path,
        argv: &[String],
        seq: u64,
    ) -> Option<(i32, String, String)> {
        if !self.is_retrieve_current(vault, seq) {
            let err = pf_err(
                "retrieve",
                "RETRIEVE_CANCELLED",
                "Search superseded by a newer query.",
                json!({ "cancelled": true }),
                &[],
            );
            return Some((1, format!("{err}\n"), String::new()));
        }
        // Parse retrieve CLI flags into worker payload
        let mut query = String::new();
        let mut limit = 5i64;
        let mut offset = 0i64;
        let mut deep = false;
        let mut expand = true;
        let mut paper: Option<String> = None;
        let mut domain: Option<String> = None;
        let mut evidence_type = "all".to_string();
        let mut as_json = false;
        let mut i = 1usize;
        while i < argv.len() {
            let a = argv[i].as_str();
            match a {
                "--json" => as_json = true,
                "--deep" => deep = true,
                "--expand" => expand = true,
                "--no-expand" => expand = false,
                "--limit" if i + 1 < argv.len() => {
                    limit = argv[i + 1].parse().unwrap_or(5);
                    i += 1;
                }
                "--offset" if i + 1 < argv.len() => {
                    offset = argv[i + 1].parse().unwrap_or(0);
                    i += 1;
                }
                "--paper" if i + 1 < argv.len() => {
                    paper = Some(argv[i + 1].clone());
                    i += 1;
                }
                "--domain" if i + 1 < argv.len() => {
                    domain = Some(argv[i + 1].clone());
                    i += 1;
                }
                "--evidence-type" if i + 1 < argv.len() => {
                    evidence_type = argv[i + 1].clone();
                    i += 1;
                }
                _ if !a.starts_with('-') && query.is_empty() => {
                    query = argv[i].clone();
                }
                _ => {}
            }
            i += 1;
        }
        if !as_json || query.is_empty() {
            return None;
        }

        let mut slot = self.warm_worker.lock_recover();
        if !self.is_retrieve_current(vault, seq) {
            let err = pf_err(
                "retrieve",
                "RETRIEVE_CANCELLED",
                "Search superseded by a newer query.",
                json!({ "cancelled": true }),
                &[],
            );
            return Some((1, format!("{err}\n"), String::new()));
        }
        let hw = Self::ensure_warm_worker_locked(&mut slot)?;
        let req = json!({
            "id": seq,
            "cmd": "retrieve",
            "vault": vault.to_string_lossy(),
            "query": query,
            "limit": limit,
            "offset": offset,
            "deep": deep,
            "expand": expand,
            "paper": paper,
            "domain": domain,
            "evidence_type": evidence_type,
            "json": true,
        });
        let line = format!("{req}\n");
        if hw.stdin.write_all(line.as_bytes()).is_err() || hw.stdin.flush().is_err() {
            let _ = hw.child.kill();
            let _ = hw.child.wait();
            *slot = None;
            return None;
        }
        let mut resp_line = String::new();
        if hw.stdout.read_line(&mut resp_line).is_err() || resp_line.trim().is_empty() {
            let _ = hw.child.kill();
            let _ = hw.child.wait();
            *slot = None;
            return None;
        }
        let parsed: Value = serde_json::from_str(&resp_line).ok()?;
        let rc = parsed
            .get("exit_code")
            .and_then(|v| v.as_i64())
            .unwrap_or(1) as i32;
        let out = parsed
            .get("stdout")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let err = parsed
            .get("stderr")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        Some((rc, out, err))
    }

    pub fn maybe_trigger_auto_embed(&self, vault: &Path) {
        let Ok(cfg) = crate::config_ops::load_canonical_config(vault) else {
            return;
        };
        let enabled = cfg
            .doc
            .get("local_embedding_enabled")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let ptype = cfg
            .doc
            .get("vector_db_provider_type")
            .and_then(|v| v.as_str())
            .unwrap_or("openai_sdk");
        if !enabled || ptype != "onnx_local" {
            return;
        }
        if self.is_auto_embed_paused(vault) {
            return;
        }
        if self.has_exclusive_barrier(vault).is_some() {
            return;
        }
        let vkey = Self::norm_vault(vault);
        {
            let mut g = self.inner.lock_recover();
            if g.auto_embed_failures.get(&vkey).copied().unwrap_or(0) >= 2 {
                return;
            }
            if let Some(last) = g.auto_embed_cooldowns.get(&vkey) {
                if last.elapsed() < Duration::from_secs(60) {
                    return;
                }
            }
            let ocr_active = g.active_jobs.values().any(|arc| {
                arc.lock()
                    .map(|j| {
                        j.vault == vkey
                            && matches!(
                                j.kind.as_str(),
                                "ocr" | "ocr.rebuild_structure" | "upgrade.heal"
                            )
                            && matches!(j.status, JobStatus::Queued | JobStatus::Running)
                    })
                    .unwrap_or(false)
            });
            if ocr_active {
                g.deferred_auto_embed.insert(vkey.clone());
                return;
            }
            g.deferred_auto_embed.remove(&vkey);
            let busy = g.active_jobs.values().any(|arc| {
                arc.lock()
                    .map(|j| {
                        j.vault == vkey
                            && matches!(
                                j.kind.as_str(),
                                "index" | "embed" | "memory" | "embed.model_install"
                            )
                            && matches!(j.status, JobStatus::Queued | JobStatus::Running)
                    })
                    .unwrap_or(false)
            });
            if busy {
                return;
            }
            g.auto_embed_cooldowns.insert(vkey.clone(), Instant::now());
        }

        let spec = Self::resolve_local_model_spec(Some(vault));
        let (files_ready, _) = spec.files_ready_and_bytes();
        if !files_ready {
            let _ = self.submit_job(vault, "embed.model_install", None, None, false);
            return;
        }

        let db_path = resolve_engine_dir(vault)
            .join("indexes")
            .join("paperforge.db");
        let Some(conn) = open_readonly_db(&db_path) else {
            return;
        };
        let ocr_done = Self::query_eligible_embed_papers(&conn);
        if ocr_done <= 0 {
            return;
        }
        let embed_snap = crate::embed_bridge::read_embed_db_coverage(vault);
        let embedded_papers = Self::query_embedded_papers(&conn, &embed_snap);
        let stale_papers = Self::query_vector_stale_papers(&conn, &embed_snap);
        let stored_ep: String = conn
            .query_row(
                "SELECT value FROM build_state WHERE key='vector_provider_endpoint'",
                [],
                |r| r.get(0),
            )
            .unwrap_or_default();
        let ep_clean = stored_ep.trim_matches('"');
        // When standalone embed.db is populated, legacy Python build_state.vector_provider_endpoint
        // must not trigger a false cross-model switch loop.
        let is_model_switch =
            !embed_snap.has_vectors() && !ep_clean.is_empty() && ep_clean != spec.endpoint;
        let live_status = conn
            .query_row::<String, _, _>(
                "SELECT value FROM build_state WHERE key='status'",
                [],
                |r| r.get(0),
            )
            .unwrap_or_default()
            .trim()
            .trim_matches('"')
            .to_string();
        let live_total: i64 = conn
            .query_row::<String, _, _>("SELECT value FROM build_state WHERE key='total'", [], |r| {
                r.get(0)
            })
            .ok()
            .and_then(|s| s.trim().trim_matches('"').parse::<i64>().ok())
            .unwrap_or(0);
        if !is_model_switch
            && stale_papers == 0
            && ((embed_snap.has_vectors() && embedded_papers >= ocr_done)
                || (live_status == "completed"
                    && live_total > 0
                    && embedded_papers >= live_total
                    && ocr_done <= live_total))
        {
            return;
        }
        {
            let g = self.inner.lock_recover();
            if g.auto_embed_settled.get(&vkey)
                == Some(&(
                    ocr_done,
                    embedded_papers,
                    stale_papers,
                    spec.endpoint.clone(),
                ))
            {
                return;
            }
        }
        let pending_papers = (ocr_done - embedded_papers).max(0) + stale_papers;
        let auto_embed_max: i64 = if spec.is_fast { 500 } else { 20 };
        let needs_incremental_embed =
            !is_model_switch && pending_papers > 0 && pending_papers <= auto_embed_max;
        if needs_incremental_embed {
            let _ = self.submit_job(vault, "embed", None, None, false);
        }
    }
}

fn vault_path_opt(vkey: &str) -> Option<&Path> {
    if vkey.is_empty() || vkey == "global" {
        None
    } else {
        Some(Path::new(vkey))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum NativeJobRoute {
    Sync,
    Embed,
    Ocr,
    EmbedModelInstall,
    Setup,
}

fn classify_native_job_route(
    vault: &Path,
    kind: &str,
    argv: &[String],
    embed_available: bool,
    ocr_rs_available: bool,
    python_available: bool,
) -> Option<NativeJobRoute> {
    let first = argv.first().map(String::as_str).unwrap_or("");
    let second = argv.get(1).map(String::as_str).unwrap_or("");

    // (a) sync (SQLite direct mode without --prune)
    if first == "sync" && !argv.iter().any(|a| a == "--prune") {
        let explicit_sqlite = argv.iter().any(|a| a == "--sqlite");
        let is_bbt = crate::config_ops::load_canonical_config(vault)
            .ok()
            .and_then(|c| {
                c.doc
                    .get("zotero_source_mode")
                    .and_then(Value::as_str)
                    .map(|s| s.trim().eq_ignore_ascii_case("bbt"))
            })
            .unwrap_or(false);
        if !is_bbt || explicit_sqlite {
            return Some(NativeJobRoute::Sync);
        }
    }

    // (b) embed (when standalone paperforge-embed binary is available)
    if (kind == "embed" || (first == "embed" && matches!(second, "build" | "rebuild")))
        && embed_available
    {
        return Some(NativeJobRoute::Embed);
    }

    // (c) ocr (when standalone paperforge-ocr-rs binary is available)
    let is_ocr_argv = first == "ocr"
        && (matches!(second, "run" | "redo") || second.is_empty() || second == "--stream");
    if (kind == "ocr" || is_ocr_argv) && ocr_rs_available {
        return Some(NativeJobRoute::Ocr);
    }

    // (e) embed.model_install (pure Rust ureq downloader)
    if kind == "embed.model_install" || (first == "embed-model" && second == "install") {
        return Some(NativeJobRoute::EmbedModelInstall);
    }

    // (f) setup (native fast-path when Python is absent)
    if first == "setup" && !python_available {
        return Some(NativeJobRoute::Setup);
    }

    None
}

fn parse_argv_keys(argv: &[String]) -> Vec<String> {
    let mut keys = Vec::new();
    let mut i = 0;
    let is_ocr_cmd = argv.first().map(|s| s.as_str()) == Some("ocr");
    while i < argv.len() {
        let arg = argv[i].as_str();
        let val_opt = if matches!(arg, "--key" | "--keys" | "--paper" | "--priority-key") {
            i += 1;
            argv.get(i).map(String::as_str)
        } else {
            arg.strip_prefix("--key=")
                .or_else(|| arg.strip_prefix("--keys="))
                .or_else(|| arg.strip_prefix("--paper="))
                .or_else(|| arg.strip_prefix("--priority-key="))
        };
        if let Some(raw) = val_opt {
            for part in raw.split(',') {
                let clean = part.trim();
                if !clean.is_empty() {
                    keys.push(clean.to_string());
                }
            }
        } else if is_ocr_cmd
            && i > 0
            && !arg.starts_with('-')
            && !matches!(
                arg,
                "ocr"
                    | "run"
                    | "redo"
                    | "status"
                    | "list"
                    | "diagnose"
                    | "conflicts"
                    | "resolve-conflict"
                    | "test-connection"
            )
        {
            for part in arg.split(',') {
                let clean = part.trim();
                if !clean.is_empty() {
                    keys.push(clean.to_string());
                }
            }
        }
        i += 1;
    }
    keys.sort();
    keys.dedup();
    keys
}

fn prefer_cn_mirrors_local() -> bool {
    if env::var("PAPERFORGE_PREFER_CN_MIRROR")
        .map(|v| v.trim() == "1" || v.eq_ignore_ascii_case("true"))
        .unwrap_or(false)
    {
        return true;
    }
    for key in ["LC_ALL", "LANG"] {
        if let Ok(v) = env::var(key) {
            if v.to_ascii_lowercase().starts_with("zh") {
                return true;
            }
        }
    }
    false
}

fn resolve_canonical_ocr_field(vault: &Path, key: &str, default_val: &str) -> String {
    let spec_opt = crate::config_ops::FIELD_SPECS.iter().find(|s| s.key == key);
    if let (Ok(cfg), Some(spec)) = (crate::config_ops::load_canonical_config(vault), spec_opt) {
        if let Some(p) = crate::config_ops::resolve_field_payload(&cfg.doc, spec)["value"].as_str()
        {
            let trimmed = p.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    if let Some(env_name) = spec_opt.and_then(|s| s.env_var) {
        if let Ok(v) = env::var(env_name) {
            let trimmed = v.trim();
            if !trimmed.is_empty() {
                if let Some(spec) = spec_opt {
                    if crate::config_ops::validate_scalar(spec, &Value::String(trimmed.to_string()))
                        .is_ok()
                    {
                        return trimmed.to_string();
                    }
                } else {
                    return trimmed.to_string();
                }
            }
        }
    }
    default_val.to_string()
}

fn resolve_ocr_provider(vault: &Path) -> String {
    resolve_canonical_ocr_field(vault, "ocr_provider", "paddleocr")
}

fn resolve_mineru_ocr_mode(vault: &Path) -> String {
    resolve_canonical_ocr_field(vault, "mineru_ocr_mode", "auto")
}

fn unwrap_pdf_wikilink(raw: &str) -> String {
    let mut s = raw.trim();
    if let Some(inner) = s.strip_prefix("[[").and_then(|v| v.strip_suffix("]]")) {
        s = inner.split('|').next().unwrap_or(inner).trim();
    }
    s.to_string()
}

fn collect_ocr_queue_items(
    vault: &Path,
    requested_keys: &[String],
    redo: bool,
) -> Vec<(String, String)> {
    let mut items: Vec<(String, String, String)> = Vec::new();
    let fl_path = resolve_engine_dir(vault)
        .join("indexes")
        .join("formal-library.json");
    if let Ok(raw) = fs::read_to_string(&fl_path) {
        if let Ok(val) = serde_json::from_str::<Value>(&raw) {
            let entries: Vec<(String, &Value)> = match &val {
                Value::Array(arr) => arr
                    .iter()
                    .filter_map(|e| {
                        let k = e
                            .get("zotero_key")
                            .or_else(|| e.get("key"))
                            .and_then(Value::as_str)?;
                        Some((k.to_string(), e))
                    })
                    .collect(),
                Value::Object(map) => {
                    if let Some(arr) = map
                        .get("items")
                        .or_else(|| map.get("papers"))
                        .and_then(Value::as_array)
                    {
                        arr.iter()
                            .filter_map(|e| {
                                let k = e
                                    .get("zotero_key")
                                    .or_else(|| e.get("key"))
                                    .and_then(Value::as_str)?;
                                Some((k.to_string(), e))
                            })
                            .collect()
                    } else if let Some(inner) = map.get("entries").and_then(Value::as_object) {
                        inner.iter().map(|(k, v)| (k.clone(), v)).collect()
                    } else {
                        map.iter()
                            .filter(|(_, v)| v.is_object())
                            .map(|(k, v)| (k.clone(), v))
                            .collect()
                    }
                }
                _ => Vec::new(),
            };
            for (k, e) in entries {
                let raw_pdf = e.get("pdf_path").and_then(Value::as_str).unwrap_or("");
                let pdf = unwrap_pdf_wikilink(raw_pdf);
                let st = e
                    .get("ocr_status")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_ascii_lowercase();
                if !pdf.is_empty() {
                    items.push((k, pdf, st));
                }
            }
        }
    }
    if items.is_empty() {
        let db_path = resolve_engine_dir(vault)
            .join("indexes")
            .join("paperforge.db");
        if let Some(conn) = open_readonly_db(&db_path) {
            if let Ok(mut stmt) =
                conn.prepare("SELECT zotero_key, pdf_path, ocr_status FROM papers")
            {
                if let Ok(rows) = stmt.query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0).unwrap_or_default(),
                        r.get::<_, Option<String>>(1)
                            .unwrap_or(None)
                            .unwrap_or_default(),
                        r.get::<_, Option<String>>(2)
                            .unwrap_or(None)
                            .unwrap_or_default(),
                    ))
                }) {
                    for (k, pdf, st) in rows.flatten() {
                        if !pdf.trim().is_empty() {
                            items.push((k, pdf.trim().to_string(), st.trim().to_ascii_lowercase()));
                        }
                    }
                }
            }
        }
    }
    if !requested_keys.is_empty() {
        let want: std::collections::HashSet<&str> =
            requested_keys.iter().map(String::as_str).collect();
        items
            .into_iter()
            .filter(|(k, _, _)| want.contains(k.as_str()))
            .map(|(k, pdf, _)| (k, pdf))
            .collect()
    } else {
        items
            .into_iter()
            .filter(|(_, _, st)| redo || !matches!(st.as_str(), "done" | "succeeded" | "completed"))
            .map(|(k, pdf, _)| (k, pdf))
            .collect()
    }
}

fn run_native_ocr_queue(
    vault: &Path,
    argv: &[String],
    cancel_flag: &AtomicBool,
    runtime_child_pid: &AtomicU32,
    update_progress: &dyn Fn(i64, i64, &str, &str),
    emit_ndjson: &dyn Fn(Value),
) -> (i32, bool, String) {
    let Some(ocr_rs_bin) = crate::sdk_bridge::resolve_standalone_ocr_rs_bin() else {
        let msg = "Standalone paperforge-ocr-rs binary not found.".to_string();
        emit_ndjson(json!({
            "schema_version": 1,
            "event": "error",
            "operation": "ocr",
            "result": {"ok": false, "error": {"code": "OCR_RS_NOT_FOUND", "message": msg}},
        }));
        return (1, false, msg);
    };

    let redo = argv.iter().any(|a| a == "--redo" || a == "redo");
    let requested_keys = parse_argv_keys(argv);
    let queue = collect_ocr_queue_items(vault, &requested_keys, redo);
    let total = queue.len() as i64;
    let provider = resolve_ocr_provider(vault);
    let mineru_ocr_mode = resolve_mineru_ocr_mode(vault);
    let api_key = NativeControlDaemon::resolve_ocr_api_key(&provider);
    let ocr_root = resolve_engine_dir(vault).join("ocr");

    let cfg_doc = crate::config_ops::load_canonical_config(vault).ok();
    let cfg_str_opt = |k: &str| -> Option<String> {
        cfg_doc
            .as_ref()
            .and_then(|c| c.doc.get(k))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
    };
    let paddle_job_url = cfg_str_opt("paddleocr_job_url");
    let paddle_model = cfg_str_opt("paddleocr_model");
    let mineru_api_url = cfg_str_opt("mineru_api_url").or_else(|| {
        env::var("MINERU_API_URL")
            .ok()
            .filter(|s| !s.trim().is_empty())
    });
    let pdfium_lib = crate::pdf_render_ops::probe_pdfium_path();

    let mut succeeded: Vec<String> = Vec::new();
    let mut failed: Vec<Value> = Vec::new();

    for (idx, (key, pdf_path)) in queue.into_iter().enumerate() {
        if cancel_flag.load(Ordering::SeqCst) {
            emit_ndjson(json!({
                "schema_version": 1,
                "event": "cancelled",
                "operation": "ocr",
                "current": idx as i64,
                "total": total,
                "item_id": key,
            }));
            return (130, true, String::new());
        }
        update_progress(idx as i64, total, "ocr", &key);
        let out_dir = ocr_root.join(&key);
        let _ = fs::create_dir_all(&out_dir);

        let mut cmd = Command::new(&ocr_rs_bin);
        cmd.arg("parse")
            .arg(&pdf_path)
            .args(["--provider", &provider, "--bundle"])
            .arg(&out_dir)
            .args(["--doc-id", &key, "--pdf"])
            .arg(&pdf_path);
        if let Some(ref p_lib) = pdfium_lib {
            cmd.arg("--pdfium-lib").arg(p_lib);
        }
        cmd.args(["--json", "--progress", "--cancel-stdin"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(ref k) = api_key {
            cmd.env("PAPERFORGE_OCR_API_KEY", k);
            cmd.env("PADDLEOCR_ACCESS_TOKEN", k);
            cmd.env("PADDLEOCR_API_TOKEN", k);
            cmd.env("PADDLEOCR_API_KEY", k);
            cmd.env("MINERU_API_KEY", k);
            cmd.env("MINERU_TOKEN", k);
        }
        if let Some(ref u) = paddle_job_url {
            cmd.env("PADDLEOCR_JOB_URL", u);
        }
        if let Some(ref m) = paddle_model {
            cmd.env("PADDLEOCR_MODEL", m);
        }
        if let Some(ref u) = mineru_api_url {
            cmd.env("MINERU_API_URL", u);
        }
        cmd.env("MINERU_OCR_MODE", &mineru_ocr_mode);
        configure_worker_command(&mut cmd);

        match cmd.spawn() {
            Ok(mut child) => {
                attach_child_to_job(&child);
                runtime_child_pid.store(child.id(), Ordering::SeqCst);
                if let Some(stdout) = child.stdout.take() {
                    let reader = BufReader::new(stdout);
                    for line in reader.lines().map_while(Result::ok) {
                        if cancel_flag.load(Ordering::SeqCst) {
                            if let Some(ref mut sin) = child.stdin {
                                let _ = sin.write_all(b"PAPERFORGE_STOP\n");
                                let _ = sin.flush();
                            }
                        }
                        let trimmed = line.trim();
                        if trimmed.starts_with('{') {
                            if let Ok(ev) = serde_json::from_str::<Value>(trimmed) {
                                emit_ndjson(ev);
                            }
                        }
                    }
                }
                let out_res = child.wait_with_output();
                runtime_child_pid.store(0, Ordering::SeqCst);
                match out_res {
                    Ok(o) if o.status.success() => {
                        let exp_ft = out_dir.join("exports").join("fulltext.md");
                        let root_ft = out_dir.join("fulltext.md");
                        if !root_ft.is_file() && exp_ft.is_file() {
                            let _ = fs::copy(&exp_ft, &root_ft);
                        }
                        let meta_path = out_dir.join("meta.json");
                        if !meta_path.is_file() {
                            let meta = json!({
                                "zotero_key": key,
                                "provider": provider,
                                "ocr_status": "done",
                            });
                            if let Ok(bytes) = serde_json::to_vec_pretty(&meta) {
                                let _ = atomic_write_bytes(&meta_path, &bytes);
                            }
                        }
                        let _ = crate::index_ops::build_memory_db(
                            vault,
                            Some(std::slice::from_ref(&key)),
                        );
                        let _ = crate::mcp::bump_vault_state_seq(vault, "ocr", &[&key]);
                        succeeded.push(key);
                    }
                    Ok(o) => {
                        let code = o.status.code().unwrap_or(1);
                        let err = String::from_utf8_lossy(&o.stderr).trim().to_string();
                        failed.push(json!({"key": key, "exit_code": code, "error": err}));
                    }
                    Err(e) => {
                        failed.push(json!({"key": key, "exit_code": 1, "error": e.to_string()}));
                    }
                }
            }
            Err(e) => {
                failed.push(json!({"key": key, "exit_code": 1, "error": e.to_string()}));
            }
        }
    }

    update_progress(total, total, "ocr", "");
    let ok = failed.is_empty();
    let payload = json!({
        "ok": ok,
        "command": "ocr",
        "data": {
            "engine": "paperforge-ocr-rs",
            "provider": provider,
            "succeeded": succeeded,
            "failed": failed,
            "total": total,
        }
    });
    emit_ndjson(json!({
        "schema_version": 1,
        "event": if ok { "result" } else { "error" },
        "operation": "ocr",
        "result": payload,
    }));
    if ok {
        (0, false, String::new())
    } else {
        (1, false, format!("{} OCR item(s) failed", failed.len()))
    }
}

fn run_native_embed_model_install(
    cancel_flag: &AtomicBool,
    update_progress: &dyn Fn(i64, i64, &str, &str),
    emit_ndjson: &dyn Fn(Value),
) -> (i32, bool, String) {
    use std::io::Read;

    const HF_REPO: &str = "minishlab/potion-multilingual-128M";
    const FILES: &[&str] = &["model.safetensors", "tokenizer.json", "config.json"];

    let dest_dir = NativeControlDaemon::local_model_dir_for("potion-multilingual-128M");
    if let Err(e) = fs::create_dir_all(&dest_dir) {
        let msg = format!(
            "Failed to create model directory {}: {e}",
            dest_dir.display()
        );
        emit_ndjson(json!({
            "schema_version": 1,
            "event": "error",
            "operation": "embed.model_install",
            "result": {"ok": false, "error": {"code": "IO_ERROR", "message": msg}},
        }));
        return (1, false, msg);
    }

    let mut endpoints: Vec<String> = Vec::new();
    if let Ok(env_ep) = env::var("HF_ENDPOINT") {
        let trimmed = env_ep.trim().trim_end_matches('/');
        if !trimmed.is_empty() {
            endpoints.push(trimmed.to_string());
        }
    }
    let defaults = if prefer_cn_mirrors_local() {
        ["https://hf-mirror.com", "https://huggingface.co"]
    } else {
        ["https://huggingface.co", "https://hf-mirror.com"]
    };
    for d in defaults {
        if !endpoints.iter().any(|e| e == d) {
            endpoints.push(d.to_string());
        }
    }

    let mut builder = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(15))
        .timeout_read(Duration::from_secs(60));
    if let Ok(proxy_raw) = env::var("PAPERFORGE_PROXY") {
        let trimmed = proxy_raw.trim();
        if !trimmed.is_empty() {
            if let Ok(proxy) = ureq::Proxy::new(trimmed) {
                builder = builder.proxy(proxy);
            }
        }
    }
    let agent = builder.build();
    let total_files = FILES.len() as i64;
    let mut downloaded_bytes: u64 = 0;

    for (idx, fname) in FILES.iter().enumerate() {
        if cancel_flag.load(Ordering::SeqCst) {
            return (130, true, String::new());
        }
        let target = dest_dir.join(fname);
        if target.is_file() && fs::metadata(&target).map(|m| m.len() > 0).unwrap_or(false) {
            downloaded_bytes = downloaded_bytes
                .saturating_add(fs::metadata(&target).map(|m| m.len()).unwrap_or(0));
            update_progress((idx + 1) as i64, total_files, "download", fname);
            continue;
        }
        update_progress(idx as i64, total_files, "download", fname);

        let part_path = dest_dir.join(format!("{fname}.part.{}", std::process::id()));
        let mut last_err = String::new();
        let mut ok = false;

        for ep in &endpoints {
            if cancel_flag.load(Ordering::SeqCst) {
                let _ = fs::remove_file(&part_path);
                return (130, true, String::new());
            }
            let url = format!("{ep}/{HF_REPO}/resolve/main/{fname}");
            let resp = match agent.get(&url).set("User-Agent", "PaperForge/2.0").call() {
                Ok(r) => r,
                Err(e) => {
                    last_err = format!("{url}: {e}");
                    continue;
                }
            };
            let total_len = resp
                .header("Content-Length")
                .and_then(|s| s.parse::<u64>().ok())
                .unwrap_or(0);
            let mut reader = resp.into_reader();
            let mut file = match fs::File::create(&part_path) {
                Ok(f) => f,
                Err(e) => {
                    last_err = format!("create {}: {e}", part_path.display());
                    break;
                }
            };
            let mut buf = [0u8; 65536];
            let mut written: u64 = 0;
            let mut last_emit = Instant::now();
            let mut write_failed = false;
            loop {
                if cancel_flag.load(Ordering::SeqCst) {
                    drop(file);
                    let _ = fs::remove_file(&part_path);
                    return (130, true, String::new());
                }
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        if let Err(e) = file.write_all(&buf[..n]) {
                            last_err = format!("write {}: {e}", part_path.display());
                            write_failed = true;
                            break;
                        }
                        written = written.saturating_add(n as u64);
                        if last_emit.elapsed() >= Duration::from_millis(500) {
                            last_emit = Instant::now();
                            let pct = if total_len > 0 {
                                format!("{fname} ({}%)", (written * 100 / total_len).min(100))
                            } else {
                                format!("{fname} ({written} B)")
                            };
                            update_progress(idx as i64, total_files, "download", &pct);
                        }
                    }
                    Err(e) => {
                        last_err = format!("read {url}: {e}");
                        write_failed = true;
                        break;
                    }
                }
            }
            if !write_failed && written > 0 {
                let _ = file.flush();
                drop(file);
                if let Err(e) = fs::rename(&part_path, &target) {
                    last_err = format!(
                        "rename {} -> {}: {e}",
                        part_path.display(),
                        target.display()
                    );
                    let _ = fs::remove_file(&part_path);
                    continue;
                }
                downloaded_bytes = downloaded_bytes.saturating_add(written);
                ok = true;
                break;
            }
            let _ = fs::remove_file(&part_path);
        }

        if !ok {
            let msg = format!("Failed to download {fname}: {last_err}");
            emit_ndjson(json!({
                "schema_version": 1,
                "event": "error",
                "operation": "embed.model_install",
                "result": {"ok": false, "error": {"code": "MODEL_DOWNLOAD_FAILED", "message": msg}},
            }));
            return (1, false, msg);
        }
        update_progress((idx + 1) as i64, total_files, "download", fname);
    }

    emit_ndjson(json!({
        "schema_version": 1,
        "event": "result",
        "operation": "embed.model_install",
        "result": {
            "ok": true,
            "command": "embed.model_install",
            "data": {
                "model_id": "potion-multilingual-128M",
                "model_dir": dest_dir.to_string_lossy(),
                "downloaded_bytes": downloaded_bytes,
                "files": FILES,
            }
        },
    }));
    (0, false, String::new())
}

fn run_native_setup_cli(
    vault: &Path,
    argv: &[String],
    update_progress: &dyn Fn(i64, i64, &str, &str),
    emit_ndjson: &dyn Fn(Value),
) -> (i32, bool, String) {
    update_progress(0, 2, "config", "paperforge.json");
    if !vault.join("paperforge.json").exists() {
        let init_argv = vec![
            "config".to_string(),
            "init".to_string(),
            "--json".to_string(),
        ];
        if let Some((rc, out, err)) = crate::config_ops::try_handle_config_cli(vault, &init_argv) {
            if rc != 0 {
                let msg = format!("config init failed: {err}{out}");
                emit_ndjson(json!({
                    "schema_version": 1,
                    "event": "error",
                    "operation": "setup",
                    "result": {"ok": false, "error": {"code": "SETUP_CONFIG_INIT_FAILED", "message": msg}},
                }));
                return (rc, false, msg);
            }
        }
    }

    const FLAG_MAP: &[(&str, &str)] = &[
        ("--system-dir", "system_dir"),
        ("--zotero-data", "zotero_data_dir"),
        ("--zotero-data-dir", "zotero_data_dir"),
        ("--literature-dir", "literature_dir"),
        ("--bases-dir", "bases_dir"),
        ("--control-dir", "control_dir"),
        ("--skill-dir", "skill_dir"),
        ("--ocr-provider", "ocr_provider"),
        ("--local-embedding", "local_embedding_enabled"),
    ];
    let mut i = 1usize;
    while i < argv.len() {
        let a = argv[i].as_str();
        let mut matched: Option<(&str, String)> = None;
        for (flag, key) in FLAG_MAP {
            if a == *flag {
                if let Some(v) = argv.get(i + 1) {
                    matched = Some((key, v.clone()));
                    i += 1;
                }
                break;
            } else if let Some(rest) = a.strip_prefix(&format!("{flag}=")) {
                matched = Some((key, rest.to_string()));
                break;
            }
        }
        if let Some((key, val)) = matched {
            let set_argv = vec![
                "config".to_string(),
                "set".to_string(),
                key.to_string(),
                val,
                "--json".to_string(),
            ];
            let _ = crate::config_ops::try_handle_config_cli(vault, &set_argv);
        }
        i += 1;
    }

    update_progress(1, 2, "sync", "zotero");
    let sync_argv = vec!["sync".to_string(), "--json".to_string()];
    let sync_res = crate::sync_ops::try_handle_sync_cli(vault, &sync_argv, false);
    let (sync_rc, sync_payload) = match sync_res {
        Some((rc, out, _)) => {
            let v = serde_json::from_str::<Value>(out.trim())
                .unwrap_or_else(|_| json!({"ok": rc == 0, "raw": out.trim()}));
            (rc, v)
        }
        None => (0, json!({"ok": true, "skipped": true})),
    };
    update_progress(2, 2, "done", "");
    emit_ndjson(json!({
        "schema_version": 1,
        "event": if sync_rc == 0 { "result" } else { "error" },
        "operation": "setup",
        "result": {
            "ok": sync_rc == 0,
            "command": "setup",
            "data": {
                "engine": "rust-native",
                "sync": sync_payload,
            }
        },
    }));
    if sync_rc == 0 {
        let _ = crate::mcp::bump_vault_state_seq(vault, "setup", &[]);
        (0, false, String::new())
    } else {
        (sync_rc, false, "setup sync step failed".to_string())
    }
}

/// Parameters for submitting a supervised background `"translate"` job.
#[derive(Clone, Debug)]
pub struct TranslateJobParams {
    pub vault: PathBuf,
    pub paper_key: String,
    pub target_lang: String,
    pub source_lang: String,
    pub source_pdf: PathBuf,
    pub ocr_dir: Option<PathBuf>,
    pub cache_path: PathBuf,
    pub bin_path: PathBuf,
    pub force: bool,
    pub provider: Option<String>,
    pub base_url: Option<String>,
    pub model: Option<String>,
    pub font_preset: Option<String>,
}

/// Map one stdout JSONL event line from `paperforge-trans translate --events`
/// onto `(progress_pct 0..=100, stage)`.
pub fn parse_trans_progress_event(line: &str) -> Option<(i64, String)> {
    let trimmed = line.trim();
    if !trimmed.starts_with('{') {
        return None;
    }
    let val: Value = serde_json::from_str(trimmed).ok()?;
    let ev = val.get("event").and_then(Value::as_str)?;
    match ev {
        "ocr_start" => Some((5, "ocr_start".to_string())),
        "ocr_progress" => Some((10, "ocr_progress".to_string())),
        "ocr_done" => Some((15, "ocr_done".to_string())),
        "layout_done" => Some((25, "layout_done".to_string())),
        "translate_start" => Some((30, "translate_start".to_string())),
        "translate_progress" => {
            let ratio = match (
                val.get("units_done").and_then(Value::as_f64),
                val.get("units_total").and_then(Value::as_f64),
            ) {
                (Some(done), Some(total)) if total > 0.0 => (done / total).clamp(0.0, 1.0),
                _ => match (
                    val.get("done").and_then(Value::as_f64),
                    val.get("tasks").and_then(Value::as_f64),
                ) {
                    (Some(done), Some(total)) if total > 0.0 => (done / total).clamp(0.0, 1.0),
                    _ => 0.0,
                },
            };
            let pct = (30.0 + ratio * 62.0).round() as i64;
            Some((pct.clamp(30, 92), "translate_progress".to_string()))
        }
        "translate_done" | "translated" => Some((94, "translated".to_string())),
        "typeset_done" => Some((98, "typeset_done".to_string())),
        "cancelled" => Some((0, "cancelled".to_string())),
        _ => None,
    }
}

pub(crate) fn pipeline_kinds_conflict(incoming: &str, active: &str) -> bool {
    match incoming {
        // Full-vault index rebuild touches both OCR and vector tables -> exclusive over pipeline kinds.
        "index" => matches!(
            active,
            "index" | "ocr" | "ocr.rebuild_structure" | "embed" | "memory" | "embed.model_install"
        ),
        // OCR writes per-paper ocr/<KEY>/ + ocr_catalog; Embedding writes body_units/vec_body -> parallel!
        "ocr" => matches!(active, "ocr" | "ocr.rebuild_structure" | "index"),
        "ocr.rebuild_structure" => matches!(
            active,
            "ocr" | "ocr.rebuild_structure" | "index" | "upgrade.heal"
        ),
        "embed" => matches!(active, "embed" | "index" | "memory" | "embed.model_install"),
        "memory" => matches!(active, "memory" | "index" | "embed"),
        "embed.model_install" => matches!(active, "embed.model_install" | "embed" | "index"),
        _ => false,
    }
}

#[cfg(test)]
mod pipeline_conflict_tests {
    use super::pipeline_kinds_conflict;

    #[test]
    fn ocr_and_embed_jobs_do_not_conflict_while_same_kind_and_index_do() {
        assert!(!pipeline_kinds_conflict("ocr", "embed"));
        assert!(pipeline_kinds_conflict(
            "ocr.rebuild_structure",
            "ocr.rebuild_structure"
        ));
        assert!(!pipeline_kinds_conflict("embed", "ocr"));
        assert!(!pipeline_kinds_conflict("ocr.rebuild_structure", "embed"));
        assert!(!pipeline_kinds_conflict("embed", "ocr.rebuild_structure"));
        assert!(!pipeline_kinds_conflict("ocr", "memory"));
        assert!(pipeline_kinds_conflict("ocr", "ocr"));
        assert!(pipeline_kinds_conflict("ocr.rebuild_structure", "ocr"));
        assert!(pipeline_kinds_conflict("ocr.rebuild_structure", "index"));
        assert!(pipeline_kinds_conflict("ocr", "index"));
        assert!(pipeline_kinds_conflict("index", "ocr"));
        assert!(pipeline_kinds_conflict("index", "embed"));
        assert!(pipeline_kinds_conflict("embed", "embed"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runtime_job_coalesces_when_another_runtime_job_is_running() {
        let sup = NativeControlDaemon::new(None, None);
        let active_id = "job_test_runtime_running".to_string();
        {
            let mut g = sup.inner.lock().unwrap();
            g.active_jobs.insert(
                active_id.clone(),
                Arc::new(Mutex::new(JobRecord {
                    job_id: active_id.clone(),
                    trace_id: "tr_test".into(),
                    vault: "global".into(),
                    kind: "runtime.update".into(),
                    scope_key: "global".into(),
                    source: "job.submit".into(),
                    stream_id: None,
                    status: JobStatus::Running,
                    current: 2,
                    total: 5,
                    phase: "downloading".into(),
                    item_id: "2.0.9".into(),
                    priority_key: None,
                    started_at: now_unix_secs(),
                    finished_at: None,
                    exit_code: None,
                    error: String::new(),
                    stderr_tail: String::new(),
                    pid: None,
                    child: None,
                    cancel_flag: None,
                    runtime_child_pid: None,
                    plan_token_digest: None,
                })),
            );
        }

        let res = sup.submit_runtime_job_with_opts(
            None,
            "install",
            "2.0.9",
            crate::runtime_ops::RuntimeInstallOptions::default(),
        );
        assert_eq!(res["accepted"], true);
        assert_eq!(res["coalesced"], true);
        assert_eq!(res["job"]["job_id"], active_id);
        assert_eq!(sup.inner.lock().unwrap().active_jobs.len(), 1);
    }

    #[test]
    fn exclusive_barrier_reaps_vault_delegated_pids_and_keeps_other_vaults() {
        let tmp = env::temp_dir().join(format!("pf_barrier_reap_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let vault_a = tmp.join("vault_a");
        let vault_b = tmp.join("vault_b");
        fs::create_dir_all(&vault_a).unwrap();
        fs::create_dir_all(&vault_b).unwrap();

        let spawn_sleeper = || -> Child {
            if cfg!(windows) {
                Command::new("ping")
                    .args(["-n", "15", "127.0.0.1"])
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn()
                    .unwrap()
            } else {
                Command::new("sleep")
                    .arg("15")
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn()
                    .unwrap()
            }
        };

        let mut child_a = spawn_sleeper();
        let mut child_b = spawn_sleeper();
        let pid_a = child_a.id();
        let pid_b = child_b.id();

        let sup = NativeControlDaemon::new(None, None);
        {
            let mut g = sup.inner.lock().unwrap();
            g.delegated_pids
                .insert(pid_a, NativeControlDaemon::norm_vault(&vault_a));
            g.delegated_pids
                .insert(pid_b, NativeControlDaemon::norm_vault(&vault_b));
        }

        sup.acquire_exclusive_barrier(&vault_a, "upgrade_cutover_or_rollback");

        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline {
            if matches!(child_a.try_wait(), Ok(Some(_))) {
                break;
            }
            thread::sleep(Duration::from_millis(30));
        }
        assert!(matches!(child_a.try_wait(), Ok(Some(_))));
        assert!(matches!(child_b.try_wait(), Ok(None)));
        {
            let g = sup.inner.lock().unwrap();
            assert!(!g.delegated_pids.contains_key(&pid_a));
            assert!(g.delegated_pids.contains_key(&pid_b));
        }

        let _ = child_b.kill();
        let _ = child_b.wait();
        let _ = fs::remove_dir_all(&tmp);
    }
    fn raster_test_record(job_id: &str, kind: &str, status: JobStatus) -> Arc<Mutex<JobRecord>> {
        Arc::new(Mutex::new(JobRecord {
            job_id: job_id.into(),
            trace_id: "tr_test".into(),
            vault: "vault_test".into(),
            kind: kind.into(),
            scope_key: "vault".into(),
            source: "job.submit".into(),
            stream_id: None,
            status,
            current: 0,
            total: 0,
            phase: String::new(),
            item_id: String::new(),
            priority_key: None,
            started_at: now_unix_secs(),
            finished_at: None,
            exit_code: None,
            error: String::new(),
            stderr_tail: String::new(),
            pid: None,
            child: None,
            cancel_flag: None,
            runtime_child_pid: None,
            plan_token_digest: None,
        }))
    }

    #[test]
    fn raster_kind_mapping_covers_ocr_and_index_paths() {
        assert!(is_raster_capable_kind("ocr"));
        assert!(is_raster_capable_kind("index"));
        assert!(is_raster_capable_kind("upgrade.heal"));
        assert!(!is_raster_capable_kind("embed"));
        assert!(!is_raster_capable_kind("memory"));
        assert!(!is_raster_capable_kind("sync"));
        assert!(!is_raster_capable_kind("runtime.update"));
        // Inferred kinds route through the same gate: `action run ocr.*`
        // and plain argv must agree with the explicit kind strings above.
        let (k, _) = infer_kind_and_scope(
            &[
                "ocr".to_string(),
                "rebuild".to_string(),
                "--stream".to_string(),
            ],
            None,
            None,
        );
        assert!(is_raster_capable_kind(&k));
        let (k, _) = infer_kind_and_scope(
            &[
                "action".to_string(),
                "run".to_string(),
                "ocr.rebuild".to_string(),
            ],
            None,
            None,
        );
        assert!(is_raster_capable_kind(&k));
        let (k, _) = infer_kind_and_scope(&["index".to_string()], None, None);
        assert!(is_raster_capable_kind(&k));
        let (k, _) = infer_kind_and_scope(
            &["action".into(), "run".into(), "index.run".into()],
            None,
            None,
        );
        assert!(is_raster_capable_kind(&k));
        let (k, _) = infer_kind_and_scope(&["embed".to_string(), "build".to_string()], None, None);
        assert!(!is_raster_capable_kind(&k));
        let (k, _) = infer_kind_and_scope(&["sync".to_string()], None, None);
        assert!(!is_raster_capable_kind(&k));
    }

    #[test]
    fn raster_aggregate_counts_live_ctx_and_releases_on_removal() {
        let sup = NativeControlDaemon::new(None, None);
        {
            let mut g = sup.inner.lock().unwrap();
            g.active_jobs.insert(
                "job_raster_ocr".into(),
                raster_test_record("job_raster_ocr", "ocr", JobStatus::Running),
            );
            g.active_jobs.insert(
                "job_raster_index".into(),
                raster_test_record("job_raster_index", "index", JobStatus::Running),
            );
            g.active_jobs.insert(
                "job_plain_embed".into(),
                raster_test_record("job_plain_embed", "embed", JobStatus::Running),
            );
            // Terminal records never hold a live ctx; even if one lingers
            // before the settlement cleanup it must not consume budget.
            g.active_jobs.insert(
                "job_terminal_ocr".into(),
                raster_test_record("job_terminal_ocr", "ocr", JobStatus::Failed),
            );
        }
        // Two live raster jobs (ocr + index) under one cap of
        // MAX_CONCURRENT_RASTER_JOBS; embed and terminal entries excluded.
        assert_eq!(sup.active_raster_jobs(), 2);
        assert!(sup.active_raster_jobs() >= MAX_CONCURRENT_RASTER_JOBS);
        // Settlement/removal releases the reservation: no separate counter.
        sup.inner
            .lock()
            .unwrap()
            .active_jobs
            .remove("job_raster_ocr");
        assert_eq!(sup.active_raster_jobs(), 1);
        sup.inner
            .lock()
            .unwrap()
            .active_jobs
            .remove("job_raster_index");
        assert_eq!(sup.active_raster_jobs(), 0);
        // Non-raster kinds never consume the raster budget.
        assert!(!is_raster_capable_kind("embed"));
        assert!(!is_raster_capable_kind("sync"));
    }

    #[test]
    fn fresh_daemon_lists_partial_index_settlement_without_restarting_job() {
        let vault = env::temp_dir().join(format!(
            "pf-settlement-{}-{}",
            std::process::id(),
            now_unix_secs()
        ));
        fs::create_dir_all(vault.join(".paperforge").join("indexes")).unwrap();
        let job = json!({
            "job_id": "job_test_1",
            "vault": NativeControlDaemon::norm_vault(&vault),
            "status": "failed",
            "started_at": 1,
            "finished_at": 2,
            "error": "worker stderr must not persist",
            "settlement": {
                "outcomes_by_key": {"P1":"succeeded","P2":"failed"},
                "changed_keys": ["P1"],
                "error_code": "PARTIAL_FAILURE",
            },
        });
        persist_index_settlement(&vault, &job).unwrap();
        let live = NativeControlDaemon::new(None, None);
        let mut fresh_snapshot = job.clone();
        fresh_snapshot["started_at"] = json!(1.0000002);
        live.inner
            .lock()
            .unwrap()
            .recent_jobs
            .push_back(fresh_snapshot);
        assert_eq!(
            live.list_jobs(Some(&vault), true)["recent"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        let restarted = NativeControlDaemon::new(None, None);
        let jobs = restarted.list_jobs(Some(&vault), true);
        fs::remove_dir_all(&vault).unwrap();
        assert_eq!(jobs["active"], json!([]));
        assert_eq!(jobs["recent"].as_array().unwrap().len(), 1);
        assert_eq!(jobs["recent"][0]["settlement"], job["settlement"]);
        assert!(jobs["recent"][0]["error"].is_null());
    }

    #[test]
    fn extract_plan_token_digest_hashes_without_exposing_raw_token() {
        let tok = "secret-plan-token-abc123";
        let d1 = extract_plan_token_digest(&[
            "action".into(),
            "run".into(),
            "index.run".into(),
            "--plan-token".into(),
            tok.into(),
        ])
        .unwrap();
        let d2 = extract_plan_token_digest(&[
            "action".into(),
            "run".into(),
            "index.run".into(),
            format!("--plan-token={tok}"),
        ])
        .unwrap();
        assert_eq!(d1, d2);
        assert_eq!(d1.len(), 16);
        assert!(!d1.contains("secret"));
        assert!(extract_plan_token_digest(&["action".into(), "run".into()]).is_none());
    }

    #[test]
    fn submit_stream_job_deduplicates_active_and_persisted_plan_tokens() {
        let vault = env::temp_dir().join(format!(
            "pf-dedup-{}-{}",
            std::process::id(),
            now_unix_secs()
        ));
        fs::create_dir_all(vault.join(".paperforge").join("indexes")).unwrap();
        let vkey = NativeControlDaemon::norm_vault(&vault);
        let tok = "plan-tok-unique-1";
        let argv: Vec<String> = vec![
            "action".into(),
            "run".into(),
            "index.run".into(),
            "--confirm".into(),
            "--plan-token".into(),
            tok.into(),
        ];
        let digest = extract_plan_token_digest(&argv).unwrap();

        // 1. Active job with same plan_token_digest must deduplicate without minting a new job.
        let sup = NativeControlDaemon::new(None, None);
        {
            let rec = raster_test_record("job_active_plan", "index.run", JobStatus::Running);
            {
                let mut j = rec.lock().unwrap();
                j.vault = vkey.clone();
                j.plan_token_digest = Some(digest.clone());
            }
            sup.inner
                .lock()
                .unwrap()
                .active_jobs
                .insert("job_active_plan".into(), rec);
        }
        let sink: PushSink = Arc::new(|_| {});
        let res_active = sup.submit_stream_job(
            &vault,
            argv.clone(),
            "s_dup_1".into(),
            None,
            true,
            sink.clone(),
        );
        // Only check dedup if Python is resolvable on this host (always true on CI/dev).
        if res_active["reason"].as_str() != Some("NO_PYTHON") {
            assert_eq!(res_active["accepted"], json!(false));
            assert_eq!(res_active["deduplicated"], json!(true));
            assert_eq!(res_active["reason"], json!("duplicate_plan_token_active"));
            assert_eq!(res_active["job_id"], json!("job_active_plan"));
        }

        // 2. Once settled, a terminal job with the same plan_token must NOT permanently
        // block a new explicit user request (re-verification / no-op re-run is allowed).
        {
            let g = sup.inner.lock().unwrap();
            if let Some(arc) = g.active_jobs.get("job_active_plan") {
                let mut j = arc.lock().unwrap();
                let _ = j.transition(JobStatus::Succeeded);
            }
        }
        // Only check non-dedup behavior when active job transitioned to terminal.
        let active_match = sup.inner.lock().unwrap().active_jobs.values().any(|arc| {
            let j = arc.lock().unwrap();
            !j.status.is_terminal() && j.plan_token_digest.as_deref() == Some(digest.as_str())
        });
        assert!(!active_match);
        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn retrieve_slot_superseding_and_cancel_semantics() {
        let sup = NativeControlDaemon::new(None, None);
        let v1 = PathBuf::from(r"D:\tmp\vault_a");
        let v2 = PathBuf::from(r"D:\tmp\vault_b");

        let s1 = sup.begin_retrieve_slot(&v1);
        assert!(sup.is_retrieve_current(&v1, s1));

        let s2 = sup.begin_retrieve_slot(&v1);
        assert!(!sup.is_retrieve_current(&v1, s1));
        assert!(sup.is_retrieve_current(&v1, s2));

        // Cancelling v1 does not cancel v2
        let sb = sup.begin_retrieve_slot(&v2);
        sup.cancel_retrieve(Some(&v1));
        assert!(!sup.is_retrieve_current(&v1, s2));
        assert!(sup.is_retrieve_current(&v2, sb));

        // Superseded execute_warm_retrieve returns RETRIEVE_CANCELLED immediately
        let res = sup
            .execute_warm_retrieve(
                &v1,
                &["retrieve".into(), "PEMF".into(), "--json".into()],
                s2,
            )
            .unwrap();
        assert_eq!(res.0, 1);
        assert!(res.1.contains("RETRIEVE_CANCELLED"));
    }

    #[test]
    fn read_local_embed_status_and_auto_error_circuit_reset() {
        let vault = env::temp_dir().join(format!(
            "pf-local-embed-st-{}-{}",
            std::process::id(),
            now_unix_secs()
        ));
        fs::create_dir_all(vault.join(".paperforge").join("indexes")).unwrap();
        fs::write(
            vault.join("paperforge.json"),
            r#"{"schema_version":2,"vault_config":{"system_dir":".paperforge"},"local_embedding_enabled":true,"vector_db_provider_type":"onnx_local"}"#,
        )
        .unwrap();

        let _env_guard = FastEmbedEnvGuard::set(&vault.join("empty-model"));
        let sup = NativeControlDaemon::new(None, None);
        sup.persist_auto_embed_error(&vault, "embed", "simulated failure");
        let st_err = sup.read_local_embed_status(Some(&vault));
        assert_eq!(st_err["enabled"], json!(true));
        assert_eq!(st_err["provider_type"], json!("onnx_local"));
        assert_eq!(st_err["status"], json!("error"));
        assert_eq!(st_err["error"], json!("simulated failure"));

        sup.reset_auto_embed_circuit(&vault);
        let st_cleared = sup.read_local_embed_status(Some(&vault));
        assert_eq!(st_cleared["error"], json!(""));

        let _ = fs::remove_dir_all(&vault);
    }

    static FAST_EMBED_ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    struct FastEmbedEnvGuard {
        _lock: std::sync::MutexGuard<'static, ()>,
        prev: Option<String>,
    }

    impl FastEmbedEnvGuard {
        fn set(path: &Path) -> Self {
            let lock = FAST_EMBED_ENV_LOCK
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            let prev = std::env::var("PAPERFORGE_FAST_EMBED_DIR").ok();
            std::env::set_var("PAPERFORGE_FAST_EMBED_DIR", path);
            Self { _lock: lock, prev }
        }
    }

    impl Drop for FastEmbedEnvGuard {
        fn drop(&mut self) {
            if let Some(ref v) = self.prev {
                std::env::set_var("PAPERFORGE_FAST_EMBED_DIR", v);
            } else {
                std::env::remove_var("PAPERFORGE_FAST_EMBED_DIR");
            }
        }
    }

    #[test]
    fn auto_embed_skips_cross_model_switch_and_respects_pause() {
        let vault = env::temp_dir().join(format!(
            "pf-auto-embed-gate-{}-{}",
            std::process::id(),
            now_unix_secs()
        ));
        let idx_dir = vault.join(".paperforge").join("indexes");
        let mdir = vault.join(".test_model");
        fs::create_dir_all(&idx_dir).unwrap();
        fs::create_dir_all(&mdir).unwrap();
        fs::write(mdir.join("embeddings.fp16.npy"), b"ok").unwrap();
        fs::write(mdir.join("tokenizer.json"), b"{}").unwrap();
        let _env_guard = FastEmbedEnvGuard::set(&mdir);
        fs::write(
            vault.join("paperforge.json"),
            r#"{"schema_version":2,"vault_config":{"system_dir":".paperforge"},"local_embedding_enabled":true,"vector_db_provider_type":"onnx_local"}"#,
        )
        .unwrap();

        let db_path = idx_dir.join("paperforge.db");
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE papers (zotero_key TEXT PRIMARY KEY, ocr_status TEXT);
             CREATE TABLE vec_body_meta (paper_id TEXT, unit_id TEXT);
             CREATE TABLE build_state (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
             INSERT INTO papers (zotero_key, ocr_status) VALUES ('P1', 'done'), ('P2', 'done');
             INSERT INTO vec_body_meta (paper_id, unit_id) VALUES ('P1', 'u1'), ('P2', 'u1');
             INSERT INTO build_state (key, value, updated_at) VALUES ('vector_provider_endpoint', '\"https://api.siliconflow.cn/v1\"', '2026-12-06');",
        )
        .unwrap();
        drop(conn);

        let sup = NativeControlDaemon::new(None, None);
        // Even if called repeatedly, cross-model switch must not auto-start
        sup.maybe_trigger_auto_embed(&vault);
        assert_eq!(sup.has_active_jobs(), false);

        // Pause state persists on disk and can be toggled cleanly
        assert!(!sup.is_auto_embed_paused(&vault));
        let paused_res = sup.pause_auto_embed(&vault);
        assert_eq!(paused_res["paused"], json!(true));
        assert_eq!(paused_res["cancelled"], json!(0));
        assert!(sup.is_auto_embed_paused(&vault));
        assert_eq!(sup.auto_embed_pause_reason(&vault), "user");
        let st_paused = sup.read_local_embed_status(Some(&vault));
        assert_eq!(st_paused["paused"], json!(true));
        assert_eq!(st_paused["is_model_switch"], json!(true));
        assert_eq!(st_paused["pending_papers"], json!(2));
        assert_eq!(
            st_paused["build_total"],
            json!(0),
            "library size is not build progress"
        );

        sup.set_auto_embed_paused(&vault, false, "");
        assert!(!sup.is_auto_embed_paused(&vault));

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn summarize_stderr_line_prefers_real_error_over_trailing_info() {
        let raw = "RuntimeError: [ONNXRuntimeError] : 6 : RUNTIME_EXCEPTION : bad allocation\nINFO:paperforge.services.embedding:Shadow build failed; candidate retained for resume; live DB untouched\n";
        let summary = summarize_stderr_line(raw, 1);
        assert!(summary.contains("bad allocation"), "got: {summary}");
        assert!(!summary.starts_with("INFO:"), "got: {summary}");
    }

    #[test]
    fn default_embed_argv_includes_resume_and_stream() {
        let argv = NativeControlDaemon::default_argv_for_kind("embed", None, false).unwrap();
        assert_eq!(argv, vec!["embed", "build", "--resume", "--stream"]);
    }

    #[test]
    fn resolve_local_model_spec_respects_legacy_gte_and_fast_potion() {
        let base = std::env::temp_dir().join(format!(
            "pf_test_model_spec_{}_{}",
            std::process::id(),
            now_unix_secs()
        ));
        let v_fast = base.join("fast");
        let v_gte = base.join("gte");
        fs::create_dir_all(&v_fast).unwrap();
        fs::create_dir_all(&v_gte).unwrap();
        fs::write(
            v_fast.join("paperforge.json"),
            r#"{"schema_version":2,"vault_config":{"system_dir":".paperforge"},"local_embedding_enabled":true,"vector_db_provider_type":"onnx_local","vector_db_api_base":"local://onnx/potion-multilingual-128M","vector_db_api_model":"minishlab/potion-multilingual-128M"}"#,
        )
        .unwrap();
        fs::write(
            v_gte.join("paperforge.json"),
            r#"{"schema_version":2,"vault_config":{"system_dir":".paperforge"},"local_embedding_enabled":true,"vector_db_provider_type":"onnx_local","vector_db_api_base":"local://onnx/gte-multilingual-base","vector_db_api_model":"onnx-community/gte-multilingual-base"}"#,
        )
        .unwrap();

        let sup = NativeControlDaemon::new(None, None);
        let st_fast = sup.read_local_embed_status(Some(&v_fast));
        assert_eq!(st_fast["model_id"], json!("potion-multilingual-128M"));
        assert_eq!(st_fast["is_fast_engine"], json!(true));
        assert_eq!(st_fast["is_legacy_local_model"], json!(false));

        let st_gte = sup.read_local_embed_status(Some(&v_gte));
        assert_eq!(st_gte["model_id"], json!("gte-multilingual-base-int8"));
        assert_eq!(st_gte["is_fast_engine"], json!(false));
        assert_eq!(st_gte["is_legacy_local_model"], json!(true));

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn eligible_papers_excludes_unmanifested_ocr_done_and_prevents_rebuild_loop() {
        let base = std::env::temp_dir().join(format!(
            "pf_test_elig_loop_{}_{}",
            std::process::id(),
            now_unix_secs()
        ));
        let vault = base.join("vault");
        let idx_dir = vault.join(".paperforge").join("indexes");
        let mdir = base.join("models").join("potion-multilingual-128M");
        fs::create_dir_all(&idx_dir).unwrap();
        fs::create_dir_all(&mdir).unwrap();
        fs::write(mdir.join("embeddings.fp16.npy"), b"ok").unwrap();
        fs::write(mdir.join("tokenizer.json"), b"{}").unwrap();
        fs::write(
            vault.join("paperforge.json"),
            r#"{"schema_version":2,"vault_config":{"system_dir":".paperforge"},"local_embedding_enabled":true,"vector_db_provider_type":"onnx_local","vector_db_api_base":"local://onnx/potion-multilingual-128M","vector_db_api_model":"minishlab/potion-multilingual-128M"}"#,
        )
        .unwrap();

        let db_path = idx_dir.join("paperforge.db");
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE papers (zotero_key TEXT PRIMARY KEY, ocr_status TEXT);
             CREATE TABLE body_units (unit_id TEXT PRIMARY KEY, paper_id TEXT, indexable INTEGER);
             CREATE TABLE object_units (unit_id TEXT PRIMARY KEY, paper_id TEXT, indexable INTEGER);
             CREATE TABLE vec_body_meta (paper_id TEXT, unit_id TEXT);
             CREATE TABLE build_state (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
             INSERT INTO papers VALUES ('P1','done'),('P2','done'),('P3','done'),('P4','done'),('P5','done');
             INSERT INTO body_units VALUES ('P1:b0','P1',1),('P2:b0','P2',1),('P3:b0','P3',1),('P4:b0','P4',1),('P5:b0','P5',1);
             INSERT INTO vec_body_meta VALUES ('P1','P1:b0'),('P2','P2:b0'),('P3','P3:b0');
             INSERT INTO build_state VALUES ('retrieval_manifest:P1','{}','2026'),('retrieval_manifest:P2','{}','2026'),('retrieval_manifest:P3','{}','2026');
             INSERT INTO build_state VALUES ('vector_provider_endpoint','local://onnx/potion-multilingual-128M','2026');",
        )
        .unwrap();
        let elig = NativeControlDaemon::query_eligible_embed_papers(&conn);
        assert_eq!(elig, 3);
        drop(conn);

        let _env_guard = FastEmbedEnvGuard::set(&mdir);
        let sup = NativeControlDaemon::new(None, None);
        let st = sup.read_local_embed_status(Some(&vault));
        assert_eq!(st["ocr_done"], json!(3));
        assert_eq!(st["embedded_papers"], json!(3));
        assert_eq!(st["pending_papers"], json!(0));
        assert_eq!(st["needs_manual_rebuild"], json!(false));

        sup.maybe_trigger_auto_embed(&vault);
        assert!(!sup.has_active_jobs());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn stale_vector_lineage_triggers_pending_count() {
        let base = std::env::temp_dir().join(format!(
            "pf_test_stale_vec_{}_{}",
            std::process::id(),
            now_unix_secs()
        ));
        let vault = base.join("vault");
        let idx_dir = vault.join(".paperforge").join("indexes");
        let mdir = base.join("models").join("potion-multilingual-128M");
        fs::create_dir_all(&idx_dir).unwrap();
        fs::create_dir_all(&mdir).unwrap();
        fs::write(mdir.join("embeddings.fp16.npy"), b"ok").unwrap();
        fs::write(mdir.join("tokenizer.json"), b"{}").unwrap();
        fs::write(
            vault.join("paperforge.json"),
            r#"{"schema_version":2,"vault_config":{"system_dir":".paperforge"},"local_embedding_enabled":true,"vector_db_provider_type":"onnx_local","vector_db_api_base":"local://onnx/potion-multilingual-128M","vector_db_api_model":"minishlab/potion-multilingual-128M"}"#,
        )
        .unwrap();

        let db_path = idx_dir.join("paperforge.db");
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE papers (zotero_key TEXT PRIMARY KEY, ocr_status TEXT);
             CREATE TABLE body_units (unit_id TEXT PRIMARY KEY, paper_id TEXT, indexable INTEGER);
             CREATE TABLE object_units (unit_id TEXT PRIMARY KEY, paper_id TEXT, indexable INTEGER);
             CREATE TABLE vec_body_meta (paper_id TEXT, unit_id TEXT);
             CREATE TABLE build_state (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
             CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
             CREATE TABLE lineage (paper_id TEXT, layer TEXT, identity TEXT, derived_from TEXT, embedding_identity TEXT, updated_at TEXT);
             INSERT INTO papers VALUES ('P1','done'),('P2','done');
             INSERT INTO body_units VALUES ('P1:b0','P1',1),('P2:b0','P2',1);
             INSERT INTO vec_body_meta VALUES ('P1','P1:b0'),('P2','P2:b0');
             INSERT INTO build_state VALUES ('retrieval_manifest:P1','{}','2026'),('retrieval_manifest:P2','{}','2026');
             INSERT INTO build_state VALUES ('vector_provider_endpoint','local://onnx/potion-multilingual-128M','2026');
             INSERT INTO build_state VALUES ('status','\"completed\"','2026'),('total','\"2\"','2026');
             INSERT INTO meta VALUES ('manifest:P1','{\"retrieval_identity\":\"new_hash_1\"}'),('manifest:P2','{\"retrieval_identity\":\"same_hash_2\"}');
             INSERT INTO lineage VALUES ('P1','vector','v1','old_hash_1','e1','2026'),('P2','vector','v2','same_hash_2','e1','2026');",
        )
        .unwrap();
        assert_eq!(
            NativeControlDaemon::query_vector_stale_papers(
                &conn,
                &crate::embed_bridge::EmbedDbSnapshot::default()
            ),
            1
        );
        drop(conn);

        let _env_guard = FastEmbedEnvGuard::set(&mdir);
        let sup = NativeControlDaemon::new(None, None);
        let st = sup.read_local_embed_status(Some(&vault));
        assert_eq!(st["ocr_done"], json!(2));
        assert_eq!(st["embedded_papers"], json!(2));
        assert_eq!(st["stale_papers"], json!(1));
        assert_eq!(st["pending_papers"], json!(1));

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn settled_fingerprint_blocks_infinite_auto_embed_retrigger() {
        let base = std::env::temp_dir().join(format!(
            "pf_test_settled_{}_{}",
            std::process::id(),
            now_unix_secs()
        ));
        let vault = base.join("vault");
        let idx_dir = vault.join(".paperforge").join("indexes");
        let mdir = base.join("models").join("potion-multilingual-128M");
        fs::create_dir_all(&idx_dir).unwrap();
        fs::create_dir_all(&mdir).unwrap();
        fs::write(mdir.join("embeddings.fp16.npy"), b"ok").unwrap();
        fs::write(mdir.join("tokenizer.json"), b"{}").unwrap();
        fs::write(
            vault.join("paperforge.json"),
            r#"{"schema_version":2,"vault_config":{"system_dir":".paperforge"},"local_embedding_enabled":true,"vector_db_provider_type":"onnx_local","vector_db_api_base":"local://onnx/potion-multilingual-128M","vector_db_api_model":"minishlab/potion-multilingual-128M"}"#,
        )
        .unwrap();

        let db_path = idx_dir.join("paperforge.db");
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE papers (zotero_key TEXT PRIMARY KEY, ocr_status TEXT);
             CREATE TABLE vec_body_meta (paper_id TEXT, unit_id TEXT);
             CREATE TABLE build_state (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
             INSERT INTO papers VALUES ('P1','done'),('P2','done'),('P3','done');
             INSERT INTO vec_body_meta VALUES ('P1','u1'),('P2','u1');
             INSERT INTO build_state VALUES ('vector_provider_endpoint','local://onnx/potion-multilingual-128M','2026');",
        )
        .unwrap();
        drop(conn);

        let _env_guard = FastEmbedEnvGuard::set(&mdir);
        let sup = NativeControlDaemon::new(None, None);
        let vkey = NativeControlDaemon::norm_vault(&vault);
        {
            let mut g = sup.inner.lock().unwrap();
            g.auto_embed_settled.insert(
                vkey,
                (3, 2, 0, "local://onnx/potion-multilingual-128M".to_string()),
            );
        }
        // Even though pending_papers == 1, settled fingerprint matches (3, 2, 0) -> must NOT retrigger
        sup.maybe_trigger_auto_embed(&vault);
        assert!(!sup.has_active_jobs());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn auto_embed_settled_prevents_loop_even_with_stale_vector_lineage() {
        let base = std::env::temp_dir().join(format!(
            "pf_test_settled_stale_{}_{}",
            std::process::id(),
            now_unix_secs()
        ));
        let vault = base.join("vault");
        let idx_dir = vault.join(".paperforge").join("indexes");
        let mdir = base.join("model");
        fs::create_dir_all(&idx_dir).unwrap();
        fs::create_dir_all(&mdir).unwrap();
        fs::write(mdir.join("tokenizer.json"), "{}").unwrap();
        fs::write(mdir.join("model.safetensors"), "weights").unwrap();
        fs::write(
            vault.join("paperforge.json"),
            r#"{"schema_version":2,"local_embedding_enabled":true,"vector_db_provider_type":"onnx_local","vector_db_api_model":"minishlab/potion-multilingual-128M"}"#,
        )
        .unwrap();

        let db_path = idx_dir.join("paperforge.db");
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE papers (zotero_key TEXT PRIMARY KEY, ocr_status TEXT);
             CREATE TABLE body_units (unit_id TEXT PRIMARY KEY, paper_id TEXT, indexable INTEGER);
             CREATE TABLE object_units (unit_id TEXT PRIMARY KEY, paper_id TEXT, indexable INTEGER);
             CREATE TABLE vec_body_meta (paper_id TEXT, unit_id TEXT);
             CREATE TABLE vec_objects_meta (paper_id TEXT, unit_id TEXT);
             CREATE TABLE build_state (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
             CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
             CREATE TABLE lineage (paper_id TEXT, layer TEXT, derived_from TEXT);
             INSERT INTO papers VALUES ('P1','done'),('P2','done'),('P3','done');
             INSERT INTO body_units VALUES ('P1:b0','P1',1),('P2:b0','P2',1),('P3:b0','P3',1);
             INSERT INTO vec_body_meta VALUES ('P1','P1:b0'),('P2','P2:b0');
             INSERT INTO meta VALUES
               ('manifest:P1','{\"retrieval_identity\":\"r1\"}'),
               ('manifest:P2','{\"retrieval_identity\":\"r2_new\"}'),
               ('manifest:P3','{\"retrieval_identity\":\"r3_new\"}');
             INSERT INTO lineage VALUES
               ('P1','vector','r1'),
               ('P2','vector','r2_old'),
               ('P3','vector','r3_old');
             INSERT INTO build_state VALUES ('vector_provider_endpoint','local://onnx/potion-multilingual-128M','2026');",
        )
        .unwrap();
        // P3 has no vec_*_meta rows -> must NOT be double-counted by query_vector_stale_papers; only P2 is stale+embedded.
        let empty_snap = crate::embed_bridge::EmbedDbSnapshot::default();
        assert_eq!(NativeControlDaemon::query_eligible_embed_papers(&conn), 3);
        assert_eq!(
            NativeControlDaemon::query_embedded_papers(&conn, &empty_snap),
            2
        );
        assert_eq!(
            NativeControlDaemon::query_vector_stale_papers(&conn, &empty_snap),
            1
        );
        drop(conn);

        let _env_guard = FastEmbedEnvGuard::set(&mdir);
        let sup = NativeControlDaemon::new(None, None);
        let vkey = NativeControlDaemon::norm_vault(&vault);
        {
            let mut g = sup.inner.lock().unwrap();
            g.auto_embed_settled.insert(
                vkey,
                (3, 2, 1, "local://onnx/potion-multilingual-128M".to_string()),
            );
        }
        // Even with stale_papers == 1, settled fingerprint (3, 2, 1) must suppress infinite re-triggering.
        sup.maybe_trigger_auto_embed(&vault);
        assert!(!sup.has_active_jobs());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn structure_rebuild_lazy_respects_cooldown_and_busy_ocr() {
        let base = std::env::temp_dir().join(format!(
            "pf_test_lazy_cd_{}_{}",
            std::process::id(),
            now_unix_secs()
        ));
        let vault = base.join("vault");
        fs::create_dir_all(&vault).unwrap();
        let sup = NativeControlDaemon::new(None, None);
        let vkey = NativeControlDaemon::norm_vault(&vault);
        {
            let mut g = sup.inner.lock().unwrap();
            g.lazy_structure_cooldowns
                .insert(format!("{}::P1", vkey), now_unix_secs() as u64);
        }
        let cd_res = sup.submit_structure_rebuild(&vault, "P1", true);
        assert_eq!(cd_res["accepted"], json!(false));
        assert_eq!(cd_res["reason"], json!("cooldown"));

        {
            let mut g = sup.inner.lock().unwrap();
            let rec = raster_test_record("j_ocr", "ocr", JobStatus::Running);
            rec.lock().unwrap().vault = vkey.clone();
            g.active_jobs.insert("j_ocr".to_string(), rec);
        }
        let busy_res = sup.submit_structure_rebuild(&vault, "P2", true);
        assert_eq!(busy_res["accepted"], json!(false));
        assert_eq!(busy_res["reason"], json!("busy_skipped"));

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn query_eligible_uses_meta_manifest_and_clear_throttle_resets_cooldown_and_settled() {
        let base = std::env::temp_dir().join(format!(
            "pf_test_meta_elig_{}_{}",
            std::process::id(),
            now_unix_secs()
        ));
        let vault = base.join("vault");
        fs::create_dir_all(&vault).unwrap();
        let db_path = base.join("test.db");
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE papers (zotero_key TEXT PRIMARY KEY, ocr_status TEXT);
             CREATE TABLE body_units (unit_id TEXT PRIMARY KEY, paper_id TEXT, indexable INTEGER);
             CREATE TABLE object_units (unit_id TEXT PRIMARY KEY, paper_id TEXT, indexable INTEGER);
             CREATE TABLE vec_body_meta (paper_id TEXT, unit_id TEXT);
             CREATE TABLE vec_objects_meta (paper_id TEXT, unit_id TEXT);
             CREATE TABLE build_state (key TEXT PRIMARY KEY, value TEXT);
             CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
             INSERT INTO papers VALUES ('P1','done'),('P2','done'),('P3','done');
             INSERT INTO body_units VALUES ('P1:b0','P1',1),('P2:b0','P2',1);
             INSERT INTO object_units VALUES ('P3:o0','P3',1);
             INSERT INTO vec_body_meta VALUES ('P1','P1:b0');
             INSERT INTO vec_objects_meta VALUES ('P3','P3:o0');
             INSERT INTO meta VALUES ('manifest:P1','{}'),('manifest:P2','{}'),('manifest:P3','{}');",
        )
        .unwrap();
        assert_eq!(NativeControlDaemon::query_eligible_embed_papers(&conn), 3);
        assert_eq!(
            NativeControlDaemon::query_embedded_papers(
                &conn,
                &crate::embed_bridge::EmbedDbSnapshot::default()
            ),
            2
        );
        drop(conn);

        let sup = NativeControlDaemon::new(None, None);
        let vkey = NativeControlDaemon::norm_vault(&vault);
        {
            let mut g = sup.inner.lock().unwrap();
            g.auto_embed_cooldowns.insert(vkey.clone(), Instant::now());
            g.auto_embed_settled
                .insert(vkey.clone(), (2, 2, 0, "local://ep".to_string()));
        }
        sup.clear_auto_embed_throttle(&vault);
        {
            let g = sup.inner.lock().unwrap();
            assert!(!g.auto_embed_cooldowns.contains_key(&vkey));
            assert!(!g.auto_embed_settled.contains_key(&vkey));
        }

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn parse_pf_progress_line_extracts_fields_and_rejects_diagnostics() {
        let ev = parse_pf_progress_line(
            r#"PF_PROGRESS:{"phase":"backfill_ocr","current":320,"total":977,"detail":"320/977"}"#,
            0,
            5,
        )
        .unwrap();
        assert_eq!(ev.phase, "backfill_ocr");
        assert_eq!(ev.current, 320);
        assert_eq!(ev.total, 977);
        assert_eq!(ev.detail, "320/977");

        // Missing fields fall back to last seen counters / empty detail.
        let ev = parse_pf_progress_line(r#"PF_PROGRESS:{"phase":"scan_library"}"#, 2, 5).unwrap();
        assert_eq!(ev.phase, "scan_library");
        assert_eq!(ev.current, 2);
        assert_eq!(ev.total, 5);
        assert_eq!(ev.detail, "");

        // Ordinary stderr diagnostics and malformed progress stay unparsed.
        assert!(parse_pf_progress_line("ERROR: worker exploded", 0, 5).is_none());
        assert!(parse_pf_progress_line("PF_PROGRESS:not-json", 0, 5).is_none());
        assert!(parse_pf_progress_line("", 0, 5).is_none());
    }

    fn embed_test_vault(tag: &str, enabled: bool, provider: &str) -> PathBuf {
        let vault = env::temp_dir().join(format!(
            "pf-embed-{tag}-{}-{}",
            std::process::id(),
            now_unix_secs()
        ));
        fs::create_dir_all(vault.join(".paperforge").join("indexes")).unwrap();
        fs::write(
            vault.join("paperforge.json"),
            format!(
                r#"{{"schema_version":2,"vault_config":{{"system_dir":".paperforge"}},"local_embedding_enabled":{enabled},"vector_db_provider_type":"{provider}"}}"#
            ),
        )
        .unwrap();
        vault
    }

    #[test]
    fn pause_is_truthful_and_persisted_with_reason() {
        let vault = embed_test_vault("pause", true, "onnx_local");
        let sup = NativeControlDaemon::new(None, None);

        let res = sup.pause_auto_embed(&vault);
        assert_eq!(res["paused"], json!(true));
        assert_eq!(res["cancelled"], json!(0));
        assert!(sup.is_auto_embed_paused(&vault));
        assert_eq!(sup.auto_embed_pause_reason(&vault), "user");

        let st = sup.read_local_embed_status(Some(&vault));
        assert_eq!(st["paused"], json!(true));
        assert_eq!(st["pause_reason"], json!("user"));

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn resume_without_local_embedding_keeps_pause_and_reports_reason() {
        let vault = embed_test_vault("resume-disabled", false, "openai_sdk");
        let sup = NativeControlDaemon::new(None, None);
        assert!(sup.set_auto_embed_paused(&vault, true, "user"));

        let res = sup.resume_auto_embed(&vault);
        assert_eq!(res["started"], json!(false));
        assert_eq!(res["ok"], json!(false));
        assert_eq!(res["reason"], json!("local_embedding_disabled"));
        // Failure keeps the original persisted state.
        assert_eq!(res["paused"], json!(true));
        assert!(sup.is_auto_embed_paused(&vault));
        assert_eq!(sup.auto_embed_pause_reason(&vault), "user");

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn explicit_enable_clears_pause_but_unrelated_config_does_not() {
        let vault = embed_test_vault("enable", true, "onnx_local");
        let sup = NativeControlDaemon::new(None, None);
        assert!(sup.set_auto_embed_paused(&vault, true, "user"));

        let res = sup.on_local_embedding_enabled_set(&vault, true);
        assert_eq!(res["enabled"], json!(true));
        assert_eq!(res["paused"], json!(false));
        assert!(!sup.is_auto_embed_paused(&vault));

        // Pause again: an unrelated config key must not clear it.
        assert!(sup.set_auto_embed_paused(&vault, true, "user"));
        let unrelated = embed_test_vault("enable-unrelated", true, "onnx_local");
        assert!(sup.set_auto_embed_paused(&unrelated, true, "user"));
        sup.reset_auto_embed_circuit(&unrelated);
        sup.maybe_trigger_auto_embed(&unrelated);
        assert!(sup.is_auto_embed_paused(&unrelated));

        // Explicit disable persists the pause again.
        let disabled = sup.on_local_embedding_enabled_set(&vault, false);
        assert_eq!(disabled["paused"], json!(true));
        assert!(sup.is_auto_embed_paused(&vault));

        let _ = fs::remove_dir_all(&vault);
        let _ = fs::remove_dir_all(&unrelated);
    }

    #[test]
    fn stale_download_state_is_interrupted_without_active_owner() {
        let now = 1_000_000.0;
        // Fresh download without an owner is not yet stale.
        assert!(!download_state_is_interrupted(
            "downloading",
            now - 10.0,
            now,
            false,
            false
        ));
        // Older than the Python-side 180s window without an owner.
        assert!(download_state_is_interrupted(
            "downloading",
            now - 200.0,
            now,
            false,
            false
        ));
        // An active install owner keeps the download alive.
        assert!(!download_state_is_interrupted(
            "downloading",
            now - 200.0,
            now,
            true,
            false
        ));
        // A paused vault owns no download.
        assert!(download_state_is_interrupted(
            "downloading",
            now - 10.0,
            now,
            false,
            true
        ));
        // Only "downloading" states can be interrupted.
        assert!(!download_state_is_interrupted(
            "error", 0.0, now, false, false
        ));
    }

    #[test]
    fn status_reports_interrupted_download_instead_of_false_downloading() {
        let vault = embed_test_vault("stale-dl", true, "onnx_local");
        let mdir = env::temp_dir().join(format!(
            "pf-embed-model-stale-{}-{}",
            std::process::id(),
            now_unix_secs()
        ));
        fs::create_dir_all(&mdir).unwrap();
        fs::write(
            mdir.join(".install-state.json"),
            json!({
                "status": "downloading",
                "total_bytes": 1000,
                "downloaded_bytes": 10,
                "progress_pct": 1.0,
                "updated_at": now_unix_secs() - 400.0,
            })
            .to_string(),
        )
        .unwrap();
        let _env_guard = FastEmbedEnvGuard::set(&mdir);

        let sup = NativeControlDaemon::new(None, None);
        let st = sup.read_local_embed_status(Some(&vault));
        assert_eq!(st["status"], json!("error"));
        assert_eq!(st["download_interrupted"], json!(true));
        assert!(st["error"].as_str().unwrap_or("").contains("interrupted"));

        let _ = fs::remove_dir_all(&vault);
        let _ = fs::remove_dir_all(&mdir);
    }

    #[test]
    fn empty_library_is_not_reported_as_indexable_content() {
        let vault = embed_test_vault("empty", true, "onnx_local");
        let sup = NativeControlDaemon::new(None, None);
        let st = sup.read_local_embed_status(Some(&vault));
        assert_eq!(st["has_indexable_content"], json!(false));
        assert_eq!(st["ocr_done"], json!(0));
        assert_eq!(st["pending_papers"], json!(0));
        assert_eq!(st["needs_manual_rebuild"], json!(false));

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn maybe_trigger_auto_embed_defers_while_ocr_active_and_sets_flag() {
        let vault = embed_test_vault("defer-ocr", true, "onnx_local");
        let vkey = NativeControlDaemon::norm_vault(&vault);
        let sup = NativeControlDaemon::new(None, None);
        {
            let mut g = sup.inner.lock().unwrap();
            g.active_jobs.insert(
                "ocr_active_1".to_string(),
                Arc::new(Mutex::new(JobRecord {
                    job_id: "ocr_active_1".to_string(),
                    trace_id: "t1".to_string(),
                    vault: vkey.clone(),
                    kind: "ocr".to_string(),
                    scope_key: "vault".to_string(),
                    source: "stream".to_string(),
                    stream_id: None,
                    status: JobStatus::Running,
                    current: 1,
                    total: 5,
                    phase: "ocr".to_string(),
                    item_id: "K1".to_string(),
                    priority_key: None,
                    started_at: now_unix_secs(),
                    finished_at: None,
                    exit_code: None,
                    error: String::new(),
                    stderr_tail: String::new(),
                    pid: None,
                    child: None,
                    cancel_flag: None,
                    runtime_child_pid: None,
                    plan_token_digest: None,
                })),
            );
        }
        sup.maybe_trigger_auto_embed(&vault);
        {
            let g = sup.inner.lock().unwrap();
            assert!(g.deferred_auto_embed.contains(&vkey));
            assert_eq!(g.active_jobs.len(), 1);
            assert!(!g.auto_embed_cooldowns.contains_key(&vkey));
        }
        let st = sup.read_local_embed_status(Some(&vault));
        assert_eq!(st["deferred_for_ocr"], json!(true));
        assert_eq!(st["active_ocr_kind"], json!("ocr"));

        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn activity_runtime_tracks_python_worker_jobs() {
        let sup = NativeControlDaemon::new(None, None);
        sup.activity_runtime().upsert_external_activity(
            "job_py_1",
            "ocr",
            "ocr",
            "D:/vault",
            crate::activity_runtime::ExecutorKind::PythonWorker,
            crate::activity_runtime::scopes_for_pipeline_kind("ocr", "K1"),
            true,
        );
        sup.activity_runtime()
            .update_external_progress("job_py_1", 2, 10, "K1");
        let list = sup.activity_runtime().list_json(Some("D:/vault"));
        let active = list["active"].as_array().unwrap();
        assert_eq!(active.len(), 1);
        assert_eq!(active[0]["activity_id"], json!("job_py_1"));
        assert_eq!(active[0]["kind"], json!("ocr"));
        assert_eq!(active[0]["executor"], json!("python_worker"));
        assert_eq!(active[0]["done_files"], json!(2));

        let settled = sup.activity_runtime().finish_external_activity(
            "job_py_1",
            crate::activity_runtime::ActivityStatus::Succeeded,
            None,
        );
        assert!(settled.is_some());
        let list_after = sup.activity_runtime().list_json(Some("D:/vault"));
        assert_eq!(list_after["active"].as_array().unwrap().len(), 0);
        assert_eq!(list_after["recent_settled"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn query_eligible_embed_papers_excludes_source_conflict_and_pdf_missing() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE papers (zotero_key TEXT PRIMARY KEY, ocr_status TEXT);
             CREATE TABLE body_units (unit_id TEXT PRIMARY KEY, paper_id TEXT, indexable INTEGER);
             CREATE TABLE object_units (unit_id TEXT PRIMARY KEY, paper_id TEXT, indexable INTEGER);
             CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
             CREATE TABLE ocr_catalog (zotero_key TEXT PRIMARY KEY, plan_facts_json TEXT);
             INSERT INTO papers VALUES ('OK1','done'),('CONF1','done'),('MISS1','done');
             INSERT INTO body_units VALUES ('OK1:b0','OK1',1),('CONF1:b0','CONF1',1),('MISS1:b0','MISS1',1);
             INSERT INTO meta VALUES ('manifest:OK1','{}'),('manifest:CONF1','{}'),('manifest:MISS1','{}');
             INSERT INTO ocr_catalog VALUES
               ('OK1','{\"source_issue\":\"\"}'),
               ('CONF1','{\"source_issue\":\"source_conflict\"}'),
               ('MISS1','{\"source_issue\":\"pdf_missing\"}');",
        )
        .unwrap();
        assert_eq!(NativeControlDaemon::query_eligible_embed_papers(&conn), 1);
    }

    #[test]
    fn parse_argv_keys_handles_positional_ocr_keys_and_ignores_subverbs() {
        let argv = vec![
            "ocr".to_string(),
            "PADDLE01".to_string(),
            "--redo".to_string(),
        ];
        assert_eq!(parse_argv_keys(&argv), vec!["PADDLE01".to_string()]);
        let argv2 = vec![
            "ocr".to_string(),
            "run".to_string(),
            "KEY1,KEY2".to_string(),
        ];
        assert_eq!(
            parse_argv_keys(&argv2),
            vec!["KEY1".to_string(), "KEY2".to_string()]
        );
        let argv3 = vec!["ocr".to_string(), "test-connection".to_string()];
        assert!(parse_argv_keys(&argv3).is_empty());
    }

    #[test]
    fn collect_ocr_queue_items_reads_formal_library_items_and_unwraps_wikilinks() {
        let vault = std::env::temp_dir().join(format!(
            "pf-ocr-queue-items-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let idx = vault.join(".paperforge").join("indexes");
        fs::create_dir_all(&idx).unwrap();
        fs::write(
            vault.join("paperforge.json"),
            r#"{"schema_version":2,"vault_config":{"system_dir":".paperforge"}}"#,
        )
        .unwrap();
        fs::write(
            idx.join("formal-library.json"),
            serde_json::to_string(&json!({
                "schema_version": "2",
                "items": [{
                    "zotero_key": "PADDLE01",
                    "pdf_path": "[[D:/tmp/PADDLE01.pdf]]",
                    "ocr_status": "pending"
                }]
            }))
            .unwrap(),
        )
        .unwrap();
        let queue = collect_ocr_queue_items(&vault, &["PADDLE01".to_string()], false);
        assert_eq!(
            queue,
            vec![("PADDLE01".to_string(), "D:/tmp/PADDLE01.pdf".to_string())]
        );
        let _ = fs::remove_dir_all(&vault);
    }

    #[test]
    fn native_sync_job_succeeds_without_python() {
        let base = env::temp_dir().join(format!(
            "pf-native-sync-nopy-{}-{}",
            std::process::id(),
            now_unix_secs() as u64
        ));
        let fake_home = base.join("empty-home");
        let vault = base.join("vault");
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&fake_home).unwrap();
        fs::create_dir_all(&vault).unwrap();

        let prev_home = env::var_os("PAPERFORGE_HOME");
        let prev_py = env::var_os("PAPERFORGE_PYTHON_EXE");
        env::set_var("PAPERFORGE_HOME", &fake_home);
        env::remove_var("PAPERFORGE_PYTHON_EXE");
        assert!(NativeControlDaemon::resolve_python_exe().is_none());

        let sup = NativeControlDaemon::new(None, None);
        let res = sup.submit_job(
            &vault,
            "sync",
            Some(vec!["sync".into(), "--dry-run".into(), "--json".into()]),
            None,
            false,
        );
        assert_eq!(res["accepted"], json!(true), "res={res}");
        assert_eq!(res["engine"], json!("rust-native"), "res={res}");
        let jid = res["job_id"].as_str().unwrap().to_string();

        // Wait briefly for background thread settlement.
        let mut settled = None;
        for _ in 0..50 {
            let g = sup.inner.lock_recover();
            if !g.active_jobs.contains_key(&jid) {
                settled = g
                    .recent_jobs
                    .iter()
                    .find(|j| j["job_id"].as_str() == Some(jid.as_str()))
                    .cloned();
                break;
            }
            drop(g);
            thread::sleep(Duration::from_millis(20));
        }
        let job = settled.expect("native sync job should settle");
        assert_eq!(job["status"], json!("succeeded"), "job={job}");
        assert_eq!(job["exit_code"], json!(0));

        // Stream job also emits stream.chunk + stream.end frames without Python.
        let frames = Arc::new(Mutex::new(Vec::<Value>::new()));
        let frames_sink = frames.clone();
        let sink: PushSink = Arc::new(move |ev| {
            frames_sink.lock_recover().push(ev);
        });
        let sres = sup.submit_stream_job(
            &vault,
            vec!["sync".into(), "--dry-run".into(), "--json".into()],
            "st_nopy_1".into(),
            None,
            true,
            sink,
        );
        assert_eq!(sres["accepted"], json!(true), "sres={sres}");
        let sjid = sres["job_id"].as_str().unwrap().to_string();
        for _ in 0..50 {
            let active = sup.inner.lock_recover().active_jobs.contains_key(&sjid);
            if !active {
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
        let collected = frames.lock_recover().clone();
        assert!(
            collected.iter().any(|f| f["event"] == "stream.chunk"),
            "expected stream.chunk in {collected:?}"
        );
        assert!(
            collected
                .iter()
                .any(|f| f["event"] == "stream.end" && f["exit_code"] == 0),
            "expected stream.end ok in {collected:?}"
        );

        match prev_home {
            Some(v) => env::set_var("PAPERFORGE_HOME", v),
            None => env::remove_var("PAPERFORGE_HOME"),
        }
        match prev_py {
            Some(v) => env::set_var("PAPERFORGE_PYTHON_EXE", v),
            None => env::remove_var("PAPERFORGE_PYTHON_EXE"),
        }
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn classify_native_job_route_covers_all_zero_python_routes() {
        let dir = env::temp_dir().join(format!("pf-route-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        assert_eq!(
            classify_native_job_route(
                &dir,
                "sync",
                &["sync".into(), "--json".into()],
                false,
                false,
                false
            ),
            Some(NativeJobRoute::Sync)
        );
        // --prune stays on Python
        assert_eq!(
            classify_native_job_route(
                &dir,
                "sync",
                &["sync".into(), "--prune".into()],
                false,
                false,
                true
            ),
            None
        );
        assert_eq!(
            classify_native_job_route(
                &dir,
                "embed",
                &["embed".into(), "build".into()],
                true,
                false,
                false
            ),
            Some(NativeJobRoute::Embed)
        );
        assert_eq!(
            classify_native_job_route(
                &dir,
                "embed",
                &["embed".into(), "build".into()],
                false,
                false,
                true
            ),
            None
        );
        assert_eq!(
            classify_native_job_route(
                &dir,
                "ocr",
                &["ocr".into(), "--stream".into()],
                false,
                true,
                false
            ),
            Some(NativeJobRoute::Ocr)
        );
        assert_eq!(
            classify_native_job_route(
                &dir,
                "ocr",
                &["ocr".into(), "--stream".into()],
                false,
                false,
                true
            ),
            None
        );
        assert_eq!(
            classify_native_job_route(
                &dir,
                "embed.model_install",
                &["embed-model".into(), "install".into()],
                false,
                false,
                false
            ),
            Some(NativeJobRoute::EmbedModelInstall)
        );
        assert_eq!(
            classify_native_job_route(
                &dir,
                "setup",
                &["setup".into(), "--system-dir".into(), ".paperforge".into()],
                false,
                false,
                false
            ),
            Some(NativeJobRoute::Setup)
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn parse_trans_progress_event_maps_stages_and_ratios() {
        assert_eq!(
            parse_trans_progress_event(r#"{"event":"ocr_start"}"#),
            Some((5, "ocr_start".to_string()))
        );
        assert_eq!(
            parse_trans_progress_event(r#"{"event":"ocr_progress","page":2,"total":5}"#),
            Some((10, "ocr_progress".to_string()))
        );
        assert_eq!(
            parse_trans_progress_event(r#"{"event":"ocr_done","pages":5}"#),
            Some((15, "ocr_done".to_string()))
        );
        assert_eq!(
            parse_trans_progress_event(r#"{"event":"layout_done","frames":12}"#),
            Some((25, "layout_done".to_string()))
        );
        assert_eq!(
            parse_trans_progress_event(r#"{"event":"translate_start"}"#),
            Some((30, "translate_start".to_string()))
        );
        assert_eq!(
            parse_trans_progress_event(
                r#"{"event":"translate_progress","done":1,"tasks":2,"units_done":5,"units_total":10}"#
            ),
            Some((61, "translate_progress".to_string()))
        );
        assert_eq!(
            parse_trans_progress_event(r#"{"event":"translated"}"#),
            Some((94, "translated".to_string()))
        );
        assert_eq!(
            parse_trans_progress_event(r#"{"event":"translate_done"}"#),
            Some((94, "translated".to_string()))
        );
        assert_eq!(
            parse_trans_progress_event(r#"{"event":"typeset_done"}"#),
            Some((98, "typeset_done".to_string()))
        );
        assert_eq!(
            parse_trans_progress_event(r#"{"event":"cancelled"}"#),
            Some((0, "cancelled".to_string()))
        );
        assert_eq!(parse_trans_progress_event("not json"), None);
    }

    #[test]
    fn translate_job_lifecycle_missing_binary_settles_failed_and_find_returns_it() {
        let dir = env::temp_dir().join(format!(
            "pf-trans-job-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        fs::create_dir_all(&dir).unwrap();
        let src_pdf = dir.join("source.pdf");
        fs::write(&src_pdf, b"%PDF-1.4\n%test").unwrap();
        let cache_path = dir
            .join(".paperforge")
            .join("trans")
            .join("K1")
            .join("trans-cache.zh.json");

        let daemon = NativeControlDaemon::new(None, None);
        let res = daemon.submit_translate_job(TranslateJobParams {
            vault: dir.clone(),
            paper_key: "K1".to_string(),
            target_lang: "zh".to_string(),
            source_lang: "en".to_string(),
            source_pdf: src_pdf,
            ocr_dir: None,
            cache_path,
            bin_path: dir.join("missing-paperforge-trans-binary"),
            force: false,
            provider: None,
            base_url: None,
            model: None,
            font_preset: None,
        });
        assert_eq!(res["accepted"], true);
        assert_eq!(res["status"], "queued");
        let jid = res["job_id"].as_str().unwrap().to_string();

        // Wait for settlement in recent_jobs
        let deadline = Instant::now() + Duration::from_secs(5);
        let settled = loop {
            if let Some(j) = daemon.find_translate_job(&dir, "K1", "zh") {
                if j["status"] == "failed" {
                    break Some(j);
                }
            }
            if Instant::now() >= deadline {
                break None;
            }
            thread::sleep(Duration::from_millis(25));
        }
        .expect("translate job should settle failed");

        assert_eq!(settled["job_id"], jid);
        assert_eq!(settled["kind"], "translate");
        assert!(settled["error"].as_str().unwrap_or("").contains("spawn"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn translate_job_lifecycle_success_progress_and_dedup() {
        let dir = env::temp_dir().join(format!(
            "pf-trans-ok-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        fs::create_dir_all(&dir).unwrap();
        let src_pdf = dir.join("source.pdf");
        fs::write(&src_pdf, b"%PDF-1.4\n%test").unwrap();
        let cache_path = dir
            .join(".paperforge")
            .join("trans")
            .join("K2")
            .join("trans-cache.zh.json");
        let fake_bin = dir.join("fake_trans.cmd");
        let script = format!(
            "@echo off\r\n\
             echo {{\"event\":\"ocr_done\"}}\r\n\
             echo {{\"event\":\"layout_done\"}}\r\n\
             echo {{\"event\":\"translate_start\"}}\r\n\
             echo {{\"event\":\"translate_progress\",\"units_done\":5,\"units_total\":10}}\r\n\
             echo {{\"event\":\"translated\"}}\r\n\
             echo {{\"event\":\"typeset_done\"}}\r\n\
             > \"{}\" echo {{\"schema_version\":1,\"source_pdf_sha256\":\"\",\"target_lang\":\"zh\",\"entries\":{{\"k\":\"v\"}}}}\r\n\
             exit /b 0\r\n",
            cache_path.to_string_lossy()
        );
        fs::write(&fake_bin, script).unwrap();

        let daemon = NativeControlDaemon::new(None, None);
        let res = daemon.submit_translate_job(TranslateJobParams {
            vault: dir.clone(),
            paper_key: "K2".to_string(),
            target_lang: "zh".to_string(),
            source_lang: "en".to_string(),
            source_pdf: src_pdf,
            ocr_dir: None,
            cache_path: cache_path.clone(),
            bin_path: fake_bin,
            force: false,
            provider: Some("mock".to_string()),
            base_url: None,
            model: None,
            font_preset: Some("medium_serif".to_string()),
        });
        assert_eq!(res["accepted"], true);
        let jid = res["job_id"].as_str().unwrap().to_string();

        let deadline = Instant::now() + Duration::from_secs(5);
        let settled = loop {
            if let Some(j) = daemon.find_translate_job(&dir, "K2", "zh") {
                if j["status"] == "succeeded" || j["status"] == "failed" {
                    break Some(j);
                }
            }
            if Instant::now() >= deadline {
                break None;
            }
            thread::sleep(Duration::from_millis(25));
        }
        .expect("translate job should settle");

        assert_eq!(settled["job_id"], jid);
        assert_eq!(settled["status"], "succeeded", "{settled}");
        assert_eq!(settled["current"], 100);
        assert_eq!(settled["phase"], "done");
        assert!(cache_path.is_file());

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn translate_job_passes_nested_pfocr_bundle_dir() {
        let dir = env::temp_dir().join(format!(
            "pf-trans-bundle-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        fs::create_dir_all(&dir).unwrap();
        let src_pdf = dir.join("source.pdf");
        fs::write(&src_pdf, b"%PDF-1.4\n%test").unwrap();
        let ocr_dir = dir.join(".paperforge").join("ocr").join("K3");
        let nested_bundle = ocr_dir.join(".pfocr-bundle");
        fs::create_dir_all(&nested_bundle).unwrap();
        fs::write(nested_bundle.join("bundle.manifest.json"), "{}").unwrap();
        let cache_path = ocr_dir.join("derived").join("trans-cache.zh.json");
        let args_log = dir.join("argv.txt");
        let fake_bin = dir.join("fake_trans_argv.cmd");
        let script = format!(
            "@echo off\r\n\
             > \"{}\" echo %*\r\n\
             echo {{\"event\":\"layout_done\"}}\r\n\
             echo {{\"event\":\"translated\"}}\r\n\
             > \"{}\" echo {{\"schema_version\":1,\"source_pdf_sha256\":\"\",\"target_lang\":\"zh\",\"entries\":{{\"k\":\"v\"}}}}\r\n\
             exit /b 0\r\n",
            args_log.to_string_lossy(),
            cache_path.to_string_lossy()
        );
        fs::write(&fake_bin, script).unwrap();

        let daemon = NativeControlDaemon::new(None, None);
        let res = daemon.submit_translate_job(TranslateJobParams {
            vault: dir.clone(),
            paper_key: "K3".to_string(),
            target_lang: "zh".to_string(),
            source_lang: "en".to_string(),
            source_pdf: src_pdf,
            ocr_dir: Some(ocr_dir),
            cache_path: cache_path.clone(),
            bin_path: fake_bin,
            force: false,
            provider: Some("mock".to_string()),
            base_url: None,
            model: None,
            font_preset: Some("medium_serif".to_string()),
        });
        assert_eq!(res["accepted"], true);

        let deadline = Instant::now() + Duration::from_secs(5);
        let settled = loop {
            if let Some(j) = daemon.find_translate_job(&dir, "K3", "zh") {
                if j["status"] == "succeeded" || j["status"] == "failed" {
                    break Some(j);
                }
            }
            if Instant::now() >= deadline {
                break None;
            }
            thread::sleep(Duration::from_millis(25));
        }
        .expect("translate job should settle");

        assert_eq!(settled["status"], "succeeded", "{settled}");
        let captured = fs::read_to_string(&args_log).unwrap();
        let expected_b = format!("-b {}", nested_bundle.to_string_lossy());
        assert!(
            captured.contains(&expected_b)
                || captured.contains(&format!("-b \"{}\"", nested_bundle.to_string_lossy())),
            "expected {expected_b} in argv: {captured}"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn embed_db_only_ssot_consistent_across_all_modules() {
        let base = std::env::temp_dir().join(format!(
            "pf_test_embed_ssot_{}_{}",
            std::process::id(),
            now_unix_secs()
        ));
        let vault = base.join("vault");
        let idx_dir = vault.join(".paperforge").join("indexes");
        let mdir = base.join("models").join("potion-multilingual-128M");
        fs::create_dir_all(&idx_dir).unwrap();
        fs::create_dir_all(&mdir).unwrap();
        fs::write(mdir.join("embeddings.fp16.npy"), b"ok").unwrap();
        fs::write(mdir.join("tokenizer.json"), b"{}").unwrap();
        fs::write(
            vault.join("paperforge.json"),
            r#"{"schema_version":2,"vault_config":{"system_dir":".paperforge"},"local_embedding_enabled":true,"vector_db_provider_type":"onnx_local","vector_db_api_model":"minishlab/potion-multilingual-128M"}"#,
        )
        .unwrap();

        // Populate paperforge.db with 0 rows in vec_body_meta / vec_objects_meta,
        // stale build_state.vector_provider_endpoint, and 3 ocr_done papers (P3 has 0 units like QJAKWMHE).
        let pf_db = idx_dir.join("paperforge.db");
        let conn = rusqlite::Connection::open(&pf_db).unwrap();
        conn.execute_batch(
            "CREATE TABLE papers (
                zotero_key TEXT PRIMARY KEY,
                citation_key TEXT NOT NULL DEFAULT '',
                title TEXT NOT NULL DEFAULT '',
                year TEXT DEFAULT '',
                doi TEXT DEFAULT '',
                pmid TEXT DEFAULT '',
                journal TEXT DEFAULT '',
                first_author TEXT DEFAULT '',
                authors_json TEXT DEFAULT '[]',
                abstract TEXT DEFAULT '',
                domain TEXT DEFAULT '',
                collection_path TEXT DEFAULT '',
                collections_json TEXT DEFAULT '[]',
                has_pdf INTEGER NOT NULL DEFAULT 1,
                ocr_status TEXT DEFAULT 'done',
                deep_reading_status TEXT DEFAULT 'pending',
                lifecycle TEXT DEFAULT 'fulltext_ready',
                pdf_path TEXT DEFAULT '',
                note_path TEXT DEFAULT '',
                main_note_path TEXT DEFAULT '',
                paper_root TEXT DEFAULT ''
             );
             CREATE TABLE body_units (unit_id TEXT PRIMARY KEY, paper_id TEXT, section_path TEXT DEFAULT '', unit_text TEXT DEFAULT 'text', indexable INTEGER DEFAULT 1);
             CREATE TABLE object_units (unit_id TEXT PRIMARY KEY, paper_id TEXT, section_path TEXT DEFAULT '', object_label TEXT DEFAULT 'Fig 1', caption_text TEXT DEFAULT 'cap', indexable INTEGER DEFAULT 1);
             CREATE TABLE vec_body_meta (rowid INTEGER PRIMARY KEY, paper_id TEXT NOT NULL, unit_id TEXT NOT NULL DEFAULT '');
             CREATE TABLE vec_objects_meta (rowid INTEGER PRIMARY KEY, paper_id TEXT NOT NULL, unit_id TEXT NOT NULL DEFAULT '');
             CREATE TABLE vec_fulltext_meta (rowid INTEGER PRIMARY KEY, paper_id TEXT NOT NULL);
             CREATE TABLE build_state (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
             CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
             CREATE TABLE lineage (paper_id TEXT, layer TEXT, derived_from TEXT, embedding_identity TEXT);
             INSERT INTO papers (zotero_key, title, ocr_status, lifecycle) VALUES
               ('P1', 'Paper One', 'done', 'fulltext_ready'),
               ('P2', 'Paper Two', 'done', 'fulltext_ready'),
               ('P3', 'Zero Unit Paper', 'done', 'fulltext_ready');
             INSERT INTO body_units VALUES
               ('P1:b0', 'P1', 'Intro', 'alpha', 1),
               ('P1:b1', 'P1', 'Methods', 'beta', 1),
               ('P2:b0', 'P2', 'Intro', 'gamma', 1);
             INSERT INTO object_units VALUES ('P1:o0', 'P1', 'Results', 'Fig 1', 'ROC', 1);
             INSERT INTO build_state VALUES ('vector_provider_endpoint', '\"https://api.siliconflow.cn/v1\"', '2026');
             INSERT INTO build_state VALUES ('status', 'idle', '2026');
             INSERT INTO meta VALUES ('schema_version', '2');",
        )
        .unwrap();

        // Populate standalone embed.db with P1 (2 body + 1 object) and P2 (1 body).
        let embed_db = idx_dir.join("embed.db");
        let econn = rusqlite::Connection::open(&embed_db).unwrap();
        econn
            .execute_batch(
                "CREATE TABLE index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 CREATE TABLE units (
                     unit_id TEXT PRIMARY KEY,
                     doc_id TEXT NOT NULL,
                     kind TEXT NOT NULL,
                     vector BLOB,
                     dim INTEGER NOT NULL DEFAULT 0
                 );
                 INSERT INTO index_meta VALUES ('provider', 'hash');
                 INSERT INTO index_meta VALUES ('model', 'pf-hash-256');
                 INSERT INTO index_meta VALUES ('embed_identity', 'hash:pf-hash-256');
                 INSERT INTO index_meta VALUES ('dimension', '256');
                 INSERT INTO units VALUES ('P1:b0', 'P1', 'body', X'01020304', 256);
                 INSERT INTO units VALUES ('P1:b1', 'P1', 'body', X'01020304', 256);
                 INSERT INTO units VALUES ('P1:o0', 'P1', 'object', X'01020304', 256);
                 INSERT INTO units VALUES ('P2:b0', 'P2', 'body', X'01020304', 256);",
            )
            .unwrap();
        drop(econn);

        let _env_guard = FastEmbedEnvGuard::set(&mdir);
        let sup = NativeControlDaemon::new(None, None);
        let embed_snap = crate::embed_bridge::read_embed_db_coverage(&vault);

        // 1. supervisor helpers
        assert_eq!(NativeControlDaemon::query_eligible_embed_papers(&conn), 2);
        assert_eq!(
            NativeControlDaemon::query_embedded_papers(&conn, &embed_snap),
            2
        );
        assert_eq!(
            NativeControlDaemon::query_vector_stale_papers(&conn, &embed_snap),
            0
        );
        drop(conn);

        let st = sup.read_local_embed_status(Some(&vault));
        assert_eq!(st["ocr_done"], json!(2), "st={st}");
        assert_eq!(st["embedded_papers"], json!(2), "st={st}");
        assert_eq!(st["stale_papers"], json!(0), "st={st}");
        assert_eq!(st["pending_papers"], json!(0), "st={st}");
        assert_eq!(st["is_model_switch"], json!(false), "st={st}");
        assert_eq!(st["needs_manual_rebuild"], json!(false), "st={st}");

        // MUST NOT trigger auto-embed rebuild!
        sup.maybe_trigger_auto_embed(&vault);
        assert!(
            !sup.has_active_jobs(),
            "maybe_trigger_auto_embed must not rebuild when embed.db covers all eligible papers"
        );

        // 2. health_ops (enable vector_db feature flag so the vector layer inspects embed.db)
        let plugin_data_dir = vault.join(".obsidian").join("plugins").join("paperforge");
        fs::create_dir_all(&plugin_data_dir).unwrap();
        fs::write(
            plugin_data_dir.join("data.json"),
            r#"{"features":{"vector_db":true}}"#,
        )
        .unwrap();
        let (_rc, doc) = crate::health_ops::build_runtime_health(&sup, &vault, true);
        let vec_layer = &doc["data"]["layers"]["vector"];
        assert_eq!(vec_layer["status"], json!("ok"), "doc={doc}");
        let vec_summary = vec_layer["evidence"][0].as_str().unwrap_or("");
        assert!(
            vec_summary.contains("4 units") && vec_summary.contains("2 papers"),
            "vec_summary={vec_summary}"
        );

        // 3. probe_ops (embed status + probe memory)
        let (rc_e, out_e, _) = crate::probe_ops::try_handle_probe_cli(
            &vault,
            &["embed".into(), "status".into(), "--json".into()],
            false,
        )
        .unwrap();
        assert_eq!(rc_e, 0, "{out_e}");
        let ep: Value = serde_json::from_str(&out_e).unwrap();
        assert_eq!(ep["data"]["valid_body_chunk_count"], json!(3), "ep={ep}");
        assert_eq!(ep["data"]["valid_object_chunk_count"], json!(1), "ep={ep}");
        assert_eq!(ep["data"]["valid_total_chunks"], json!(4), "ep={ep}");
        assert_eq!(ep["data"]["vector_state"], json!("ready"), "ep={ep}");

        let (rc_m, out_m, _) = crate::probe_ops::try_handle_probe_cli(
            &vault,
            &["probe".into(), "memory".into(), "--json".into()],
            false,
        )
        .unwrap();
        assert_eq!(rc_m, 0, "{out_m}");
        let mp: Value = serde_json::from_str(&out_m).unwrap();
        assert_eq!(mp["capability_state"], json!("ready"), "mp={mp}");

        // 4. brief (build_agent_brief + query_library_filtered)
        let br = crate::brief::build_agent_brief(&vault, Some("P1"));
        assert_eq!(
            br["data"]["capabilities"]["vector_enabled"],
            json!(true),
            "br={br}"
        );
        assert_eq!(
            br["data"]["capabilities"]["vector_retrieve"],
            json!(true),
            "br={br}"
        );
        assert_eq!(
            br["data"]["capabilities"]["vector_info"]["chunks"],
            json!(4),
            "br={br}"
        );
        assert_eq!(
            br["data"]["library"]["index_counts"]["indexed"],
            json!(2),
            "br={br}"
        );
        assert_eq!(
            br["data"]["paper"]["index_status"],
            json!("indexed"),
            "br={br}"
        );
        assert_eq!(
            br["data"]["paper"]["valid_vector_count"],
            json!(3),
            "br={br}"
        );

        let lib_q = crate::brief::query_library_filtered(&vault, &json!({}));
        let p1_q = lib_q["data"]["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["zotero_key"] == "P1")
            .expect("P1 in library query");
        assert_eq!(p1_q["index_status"], json!("indexed"), "p1_q={p1_q}");

        // 5. board_ops::resolve_paper_native
        let rp = crate::board_ops::resolve_paper_native(&vault, "P1").expect("resolve P1");
        assert_eq!(rp.valid_body_units, 2);
        assert_eq!(rp.valid_object_units, 1);
        assert_eq!(rp.valid_vector_count, 3);
        assert!(rp.semantic_ready);

        // 6. query_ops::handle_base_snapshot
        let (rc_b, out_b, _) = crate::query_ops::handle_base_snapshot(&vault);
        assert_eq!(rc_b, 0, "{out_b}");
        let bs: Value = serde_json::from_str(&out_b).unwrap();
        let p1_b = &bs["data"]["rows"]["P1"];
        assert_eq!(p1_b["index_status"], json!("indexed"), "p1_b={p1_b}");
        assert_eq!(p1_b["valid_vector_count"], json!(3), "p1_b={p1_b}");
        assert_eq!(p1_b["semantic_ready"], json!(true), "p1_b={p1_b}");
        let p2_b = &bs["data"]["rows"]["P2"];
        assert_eq!(p2_b["index_status"], json!("indexed"), "p2_b={p2_b}");
        assert_eq!(p2_b["valid_vector_count"], json!(1), "p2_b={p2_b}");

        // 7. vault_world
        let vw_rt = sup.vault_world();
        let vw = vw_rt.papers_window(&vault, &json!({ "offset": 0, "limit": 10 }), &sup);
        let p1_w = vw["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["key"] == "P1")
            .expect("P1 in vault_world");
        assert_eq!(p1_w["embed_status"], json!("indexed"), "p1_w={p1_w}");
        assert_eq!(p1_w["ocr_state"], json!("searchable"), "p1_w={p1_w}");

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn boot1_embed_boot2_strict_noop_idempotency() {
        let base = std::env::temp_dir().join(format!(
            "pf_test_boot_idempotent_{}_{}",
            std::process::id(),
            now_unix_secs()
        ));
        let vault = base.join("vault");
        let idx_dir = vault.join(".paperforge").join("indexes");
        let mdir = base.join("models").join("potion-multilingual-128M");
        fs::create_dir_all(&idx_dir).unwrap();
        fs::create_dir_all(&mdir).unwrap();
        fs::write(mdir.join("embeddings.fp16.npy"), b"ok").unwrap();
        fs::write(mdir.join("tokenizer.json"), b"{}").unwrap();
        fs::write(
            vault.join("paperforge.json"),
            r#"{"schema_version":2,"vault_config":{"system_dir":".paperforge"},"local_embedding_enabled":true,"vector_db_provider_type":"onnx_local","vector_db_api_model":"minishlab/potion-multilingual-128M"}"#,
        )
        .unwrap();

        // Legacy upgraded vault: empty vec_body_meta, 2 stale lineage papers, 1 zero-unit paper (QJAKWMHE-like).
        let pf_db = idx_dir.join("paperforge.db");
        let conn = rusqlite::Connection::open(&pf_db).unwrap();
        conn.execute_batch(
            "CREATE TABLE papers (
                zotero_key TEXT PRIMARY KEY,
                title TEXT DEFAULT '',
                year TEXT DEFAULT '',
                first_author TEXT DEFAULT '',
                journal TEXT DEFAULT '',
                domain TEXT DEFAULT '',
                ocr_status TEXT DEFAULT 'done'
             );
             CREATE TABLE body_units (unit_id TEXT PRIMARY KEY, paper_id TEXT, section_path TEXT DEFAULT '', unit_text TEXT DEFAULT 'text', page_span_json TEXT DEFAULT '[1]', block_span_json TEXT DEFAULT '[\"b0\"]', indexable INTEGER DEFAULT 1);
             CREATE TABLE object_units (unit_id TEXT PRIMARY KEY, paper_id TEXT, section_path TEXT DEFAULT '', object_label TEXT DEFAULT '', caption_text TEXT DEFAULT '', nearby_body_text TEXT DEFAULT '', page_span_json TEXT DEFAULT '[1]', block_span_json TEXT DEFAULT '[]', indexable INTEGER DEFAULT 1);
             CREATE TABLE vec_body_meta (paper_id TEXT, unit_id TEXT);
             CREATE TABLE vec_objects_meta (paper_id TEXT, unit_id TEXT);
             CREATE TABLE build_state (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
             CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
             CREATE TABLE lineage (paper_id TEXT NOT NULL, layer TEXT NOT NULL, identity TEXT NOT NULL, derived_from TEXT, embedding_identity TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (paper_id, layer));
             INSERT INTO papers (zotero_key, title, ocr_status) VALUES ('P1','One','done'), ('P2','Two','done'), ('QJAKWMHE','Empty','done');
             INSERT INTO body_units VALUES ('P1:b0','P1','Intro','alpha','[1]','[\"b0\"]',1), ('P2:b0','P2','Intro','beta','[1]','[\"b0\"]',1);
             INSERT INTO meta VALUES ('manifest:P1','{\"retrieval_identity\":\"new_r1\"}'), ('manifest:P2','{\"retrieval_identity\":\"new_r2\"}');
             INSERT INTO lineage VALUES ('P1','vector','old_v1','old_r1','old_e1','2026-01-01'), ('P2','vector','old_v2','old_r2','old_e1','2026-01-01');
             INSERT INTO build_state VALUES ('vector_provider_endpoint','local://onnx/potion-multilingual-128M','2026-01-01');
             INSERT INTO build_state VALUES ('status','idle','2026-01-01');
             INSERT INTO build_state VALUES ('total','0','2026-01-01');",
        )
        .unwrap();
        drop(conn);

        // Existing embed.db already has both units under model2vec (no re-embed needed except stale lineage).
        let embed_db = idx_dir.join("embed.db");
        let econn = rusqlite::Connection::open(&embed_db).unwrap();
        econn
            .execute_batch(
                "CREATE TABLE index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 CREATE TABLE units (unit_id TEXT PRIMARY KEY, doc_id TEXT NOT NULL, kind TEXT NOT NULL, vector BLOB, dim INTEGER NOT NULL DEFAULT 0);
                 INSERT INTO index_meta VALUES ('provider', 'model2vec');
                 INSERT INTO index_meta VALUES ('model', 'potion-multilingual-128M');
                 INSERT INTO index_meta VALUES ('embed_identity', 'model2vec:potion-multilingual-128M');
                 INSERT INTO index_meta VALUES ('dimension', '256');
                 INSERT INTO units VALUES ('P1:b0', 'P1', 'body', X'01020304', 256);
                 INSERT INTO units VALUES ('P2:b0', 'P2', 'body', X'01020304', 256);",
            )
            .unwrap();
        drop(econn);

        let _env_guard = FastEmbedEnvGuard::set(&mdir);

        // Boot 1: confirms 2 stale papers before sync.
        let sup1 = NativeControlDaemon::new(None, None);
        let st1 = sup1.read_local_embed_status(Some(&vault));
        assert_eq!(st1["stale_papers"], json!(2), "st1={st1}");
        assert_eq!(st1["pending_papers"], json!(2), "st1={st1}");

        let py = ["python", "python3"]
            .into_iter()
            .find(|c| {
                Command::new(c)
                    .arg("--version")
                    .output()
                    .map(|o| o.status.success())
                    .unwrap_or(false)
            })
            .expect("python available for mock embed");
        let script = base.join("mock_stale_sync.py");
        fs::write(
            &script,
            r#"import json, sys
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    op = req.get("op")
    rid = req.get("id")
    if op == "shutdown":
        print(json.dumps({"id": rid, "status": "succeeded", "data": {"shutdown": True}}), flush=True)
        break
    if op == "index":
        assert req.get("provider") == "model2vec", f"expected model2vec, got {req.get('provider')}"
        print(json.dumps({"id": rid, "status": "succeeded", "data": {"count": len(req.get("units") or []), "provider": "model2vec"}}), flush=True)
"#,
        )
        .unwrap();
        let bridge = crate::embed_bridge::EmbedBridge::with_command(
            PathBuf::from(py),
            vec![script.to_string_lossy().into_owned()],
        );
        let sync_res = bridge
            .sync_vault_units_to_embed_db(&vault, None, |_, _, _| {})
            .expect("stale sync + lineage writeback should succeed");
        assert_eq!(
            sync_res["stale_papers_reembedded"], 2,
            "sync_res={sync_res}"
        );
        assert_eq!(sync_res["indexed_units"], 2, "sync_res={sync_res}");
        assert_eq!(sync_res["lineage_updated"], 2, "sync_res={sync_res}");
        bridge.shutdown();

        // Boot 2: fresh NativeControlDaemon simulates Obsidian restart -> strict no-op!
        let sup2 = NativeControlDaemon::new(None, None);
        let st2 = sup2.read_local_embed_status(Some(&vault));
        assert_eq!(st2["stale_papers"], json!(0), "st2={st2}");
        assert_eq!(st2["pending_papers"], json!(0), "st2={st2}");
        assert_eq!(st2["is_model_switch"], json!(false), "st2={st2}");
        sup2.maybe_trigger_auto_embed(&vault);
        assert!(
            !sup2.has_active_jobs(),
            "Boot2 must be a strict no-op with zero auto-embed jobs"
        );

        let _ = fs::remove_dir_all(&base);
    }
}
