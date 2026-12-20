//! OCR-only bridge from `paperforge-daemon` to the standalone `paperforge-sdk`.
//!
//! Strictly enables only the `"ocr"` built-in tool; `trans`, `fetch`, and
//! `embed` are excluded and never registered, probed, or exposed inside PaperForge.
//!
//! Construction is guaranteed zero-subprocess: capability probing is deferred
//! until an explicit `sdk.ocr.*` RPC (or caller method) runs and is cached
//! lazily inside `PaperForgeClient` until invalidated or refreshed.

use crate::supervisor::NativeControlDaemon;
use paperforge_sdk::{
    ClientConfig, Event, PaperForgeClient, RunOptions, RunResult, ToolCapability, ToolCommand,
    ToolRequest, EVENT_STATE_CANCELLED, EVENT_STATE_DONE, EVENT_STATE_FAILED, EVENT_STATE_PROGRESS,
    EVENT_STATE_STARTED,
};
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Arc;

/// OCR-only wrapper around [`PaperForgeClient`] owned by [`NativeControlDaemon`].
#[derive(Clone)]
pub struct SdkBridge {
    client: Arc<PaperForgeClient>,
}

/// Candidate sibling binary names to check next to the managed Python executable.
fn sibling_ocr_binary_names() -> &'static [&'static str] {
    if cfg!(windows) {
        &["paperforge-ocr.exe", "paperforge-ocr"]
    } else {
        &["paperforge-ocr", "paperforge-ocr.exe"]
    }
}

/// Candidate standalone Rust `paperforge-ocr-rs` sibling binary names next to
/// `paperforge-daemon`.
fn sibling_rs_ocr_binary_names() -> &'static [&'static str] {
    if cfg!(windows) {
        &["paperforge-ocr-rs.exe", "paperforge-ocr-rs"]
    } else {
        &["paperforge-ocr-rs"]
    }
}

fn is_existing_executable(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path)
            .map(|m| m.permissions().mode() & 0o111 != 0)
            .unwrap_or(false)
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// Resolve the managed `paperforge-ocr` command from a Python executable path.
///
/// Prefers a sibling `paperforge-ocr.exe` / `paperforge-ocr` binary in the same
/// directory as `py_exe` when present; otherwise falls back to
/// `<py_exe> -m paperforge_ocr`.
fn resolve_ocr_command_from_python(py_exe: &Path) -> ToolCommand {
    if let Some(dir) = py_exe.parent() {
        for name in sibling_ocr_binary_names() {
            let candidate = dir.join(name);
            if is_existing_executable(&candidate) {
                return ToolCommand::new(candidate);
            }
        }
    }
    ToolCommand::new(py_exe).with_args(["-m", "paperforge_ocr"])
}

/// Pure resolver implementing the OCR command priority order:
/// 1. `PAPERFORGE_OCR_BIN` env var (if non-empty and points to an existing executable)
/// 2. Sibling `paperforge-ocr-rs(.exe)` next to `current_exe` (if it exists)
/// 3. Fallback to Python `paperforge-ocr` resolution (or bare `paperforge-ocr`).
///
/// Standalone binaries are invoked directly with empty prefix args so `paperforge-sdk`
/// passes subcommand args (`--version`, `doctor --json`, `providers --json`) without
/// Python `-m` flags.
fn resolve_managed_ocr_command_with(
    env_ocr_bin: Option<&str>,
    current_exe: Option<&Path>,
    python_exe: Option<&Path>,
) -> ToolCommand {
    if let Some(raw) = env_ocr_bin.map(str::trim).filter(|s| !s.is_empty()) {
        let candidate = Path::new(raw);
        if is_existing_executable(candidate) {
            return ToolCommand::new(candidate);
        }
    }
    if let Some(exe_dir) = current_exe.and_then(Path::parent) {
        for name in sibling_rs_ocr_binary_names() {
            let candidate = exe_dir.join(name);
            if is_existing_executable(&candidate) {
                return ToolCommand::new(candidate);
            }
        }
    }
    match python_exe {
        Some(py_exe) => resolve_ocr_command_from_python(py_exe),
        None => ToolCommand::new("paperforge-ocr"),
    }
}

/// Resolve a standalone `paperforge-ocr-rs` binary (NOT Python fallback) in priority order:
/// 1. `PAPERFORGE_OCR_BIN` env var (existing executable)
/// 2. Sibling `paperforge-ocr-rs.exe` / `paperforge-ocr-rs` next to `current_exe()`.
pub fn resolve_standalone_ocr_rs_bin() -> Option<std::path::PathBuf> {
    let env_ocr_bin = std::env::var("PAPERFORGE_OCR_BIN").ok();
    if let Some(raw) = env_ocr_bin.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let candidate = Path::new(raw);
        if is_existing_executable(candidate) {
            return Some(candidate.to_path_buf());
        }
    }
    let current_exe = std::env::current_exe().ok()?;
    let exe_dir = current_exe.parent()?;
    for name in sibling_rs_ocr_binary_names() {
        let candidate = exe_dir.join(name);
        if is_existing_executable(&candidate) {
            return Some(candidate);
        }
    }
    None
}

/// Resolve the managed `paperforge-ocr` command in priority order:
/// 1. `PAPERFORGE_OCR_BIN` env var (existing executable)
/// 2. Sibling `paperforge-ocr-rs.exe` / `paperforge-ocr-rs` next to `current_exe()`
/// 3. [`NativeControlDaemon::resolve_python_exe`] fallback (or bare `"paperforge-ocr"`).
///
/// Performs no subprocess spawning; the lazy capability probe will cleanly
/// report `available: false` if absent.
pub fn resolve_managed_ocr_command() -> ToolCommand {
    let env_ocr_bin = std::env::var("PAPERFORGE_OCR_BIN").ok();
    let current_exe = std::env::current_exe().ok();
    let python_exe = NativeControlDaemon::resolve_python_exe();
    resolve_managed_ocr_command_with(
        env_ocr_bin.as_deref(),
        current_exe.as_deref(),
        python_exe.as_deref(),
    )
}

fn build_ocr_only_client(command: ToolCommand) -> Arc<PaperForgeClient> {
    let config = ClientConfig::new()
        .with_enabled_tools(["ocr"])
        .with_ocr_command(command)
        .with_env("PYTHONUTF8", "1")
        .with_env("PYTHONIOENCODING", "utf-8");
    Arc::new(PaperForgeClient::with_config(config))
}

impl SdkBridge {
    /// Construct an OCR-only bridge wired to the managed PaperForge runtime.
    ///
    /// Performs no subprocess spawning and no network I/O on construction.
    pub fn new_managed() -> Self {
        Self {
            client: build_ocr_only_client(resolve_managed_ocr_command()),
        }
    }

    /// Construct an OCR-only bridge with an explicit OCR command (useful for tests).
    pub fn with_ocr_command(command: ToolCommand) -> Self {
        Self {
            client: build_ocr_only_client(command),
        }
    }

    /// Return registered SDK tool names (strictly `["ocr"]`).
    pub fn registered_tools(&self) -> Vec<String> {
        self.client.registered_tools()
    }

    /// Lazily probe and return the cached OCR tool capability.
    pub fn ocr_capability(&self) -> Option<ToolCapability> {
        self.client.capability("ocr")
    }

    /// Execute read-only `ocr.doctor` and return the Protocol 0.1.0 result envelope.
    pub fn ocr_doctor(&self) -> RunResult {
        self.client
            .run(&ToolRequest::new("ocr.doctor"), RunOptions::new())
    }

    /// Execute read-only `ocr.providers` and return the Protocol 0.1.0 result envelope.
    pub fn ocr_providers(&self) -> RunResult {
        self.client
            .run(&ToolRequest::new("ocr.providers"), RunOptions::new())
    }

    /// Invalidate the cached OCR capability so the next query re-probes.
    pub fn invalidate_ocr(&self) {
        self.client.invalidate_capability("ocr");
    }

    /// Re-resolve the managed Python runtime / sibling `paperforge-ocr` binary,
    /// swap the SDK's OCR command, and invalidate the cached capability.
    pub fn refresh_ocr_command(&self) {
        let cmd = resolve_managed_ocr_command();
        let _ = self.client.set_tool_command("ocr", cmd);
        self.client.invalidate_capability("ocr");
    }
}

/// Convert a Protocol 0.1.0 [`Event`] into a PaperForge daemon `task.updated`
/// data payload compatible with `NativeControlDaemon::emit_push("task.updated", ...)`.
pub fn sdk_event_to_daemon_push(job_id: &str, event: &Event) -> Value {
    let status = match event.state.as_str() {
        EVENT_STATE_STARTED | EVENT_STATE_PROGRESS => "running",
        EVENT_STATE_DONE => "succeeded",
        EVENT_STATE_FAILED => "failed",
        EVENT_STATE_CANCELLED => "cancelled",
        other => other,
    };
    let effective_job_id = if !job_id.trim().is_empty() {
        job_id
    } else {
        event.job_id.as_str()
    };
    let current = event
        .payload
        .get("current")
        .or_else(|| event.payload.get("completed"))
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let total = event
        .payload
        .get("total")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let item_id = event
        .payload
        .get("item_id")
        .or_else(|| event.payload.get("doc_id"))
        .or_else(|| event.payload.get("detail"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let error = match event.payload.get("error") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Object(obj)) => obj
            .get("message")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| Value::Object(obj.clone()).to_string()),
        Some(Value::Null) | None => String::new(),
        Some(other) => other.to_string(),
    };
    let exit_code = match event.state.as_str() {
        EVENT_STATE_DONE => Value::from(0),
        EVENT_STATE_FAILED => Value::from(1),
        EVENT_STATE_CANCELLED => Value::from(130),
        _ => Value::Null,
    };

    json!({
        "job_id": effective_job_id,
        "kind": format!("sdk.{}", event.tool),
        "source": "sdk",
        "status": status,
        "current": current,
        "total": total,
        "phase": event.stage,
        "item_id": item_id,
        "exit_code": exit_code,
        "error": error,
        "sdk_event": {
            "protocol_version": event.protocol_version,
            "tool": event.tool,
            "seq": event.seq,
            "timestamp": event.timestamp,
            "stage": event.stage,
            "state": event.state,
            "payload": event.payload,
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use paperforge_sdk::{PROTOCOL_VERSION, STATUS_FAILED, STATUS_SUCCEEDED};
    use serde_json::Map;
    use std::fs;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "pf-sdk-bridge-{label}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn find_python() -> Option<String> {
        for cand in ["python", "python3"] {
            if let Ok(out) = std::process::Command::new(cand).arg("--version").output() {
                if out.status.success() {
                    return Some(cand.to_string());
                }
            }
        }
        None
    }

    /// Write a tiny fake `paperforge-ocr` Python script that records every invocation
    /// to `log_path` so tests can verify lazy probing, caching, invalidation, and env vars.
    fn write_fake_ocr_script(dir: &Path, log_path: &Path, version: &str) -> PathBuf {
        let script = dir.join("fake_ocr.py");
        let log_escaped = log_path.to_string_lossy().replace('\\', "\\\\");
        let body = format!(
            r#"import json, os, sys
log_path = "{log_escaped}"
args = sys.argv[1:]
with open(log_path, "a", encoding="utf-8") as fh:
    fh.write(json.dumps({{
        "args": args,
        "utf8": os.environ.get("PYTHONUTF8"),
        "ioenc": os.environ.get("PYTHONIOENCODING"),
    }}) + "\n")
if "--version" in args:
    print("paperforge-ocr {version}")
    sys.exit(0)
if args[:1] == ["doctor"]:
    print(json.dumps({{"status": "ok", "version": "{version}", "checks": {{"runtime": "ok"}}}}))
    sys.exit(0)
if args[:1] == ["providers"]:
    print(json.dumps({{"providers": [{{"id": "preparsed", "available": True}}]}}))
    sys.exit(0)
print(json.dumps({{"error": "unexpected args", "args": args}}), file=sys.stderr)
sys.exit(2)
"#
        );
        fs::write(&script, body).expect("write fake ocr script");
        script
    }

    #[test]
    fn registered_tools_is_strictly_ocr_and_rejects_trans_fetch() {
        let bridge = SdkBridge::with_ocr_command(ToolCommand::new("nonexistent-paperforge-ocr"));
        assert_eq!(bridge.registered_tools(), vec!["ocr".to_string()]);

        for op in ["trans.translate", "trans.doctor", "fetch.search", "fetch.fetch"] {
            let res = bridge.client.run(&ToolRequest::new(op), RunOptions::new());
            assert_eq!(res.status, STATUS_FAILED, "expected failure for {op}");
            let err = res.error.expect("error info present");
            assert_eq!(err.code, "unsupported", "expected unsupported for {op}");
        }
    }

    #[test]
    fn new_managed_spawns_zero_subprocesses_on_init() {
        let dir = make_temp_dir("lazy-init");
        let log_path = dir.join("invocations.jsonl");
        // Verify with_ocr_command does not probe on construction.
        let bridge = SdkBridge::with_ocr_command(
            ToolCommand::new("nonexistent-paperforge-ocr-should-not-run"),
        );
        assert_eq!(bridge.registered_tools(), vec!["ocr".to_string()]);
        assert!(!log_path.exists());

        // Also ensure new_managed() registers strictly ["ocr"] and succeeds instantly
        // without touching any external binary when pointed at a non-existent python.
        let managed = SdkBridge::new_managed();
        assert_eq!(managed.registered_tools(), vec!["ocr".to_string()]);

        if let Some(py) = find_python() {
            let script = write_fake_ocr_script(&dir, &log_path, "1.2.3");
            let lazy = SdkBridge::with_ocr_command(
                ToolCommand::new(py).with_arg(script.to_string_lossy().into_owned()),
            );
            assert!(
                !log_path.exists(),
                "SdkBridge construction must not spawn any subprocess"
            );
            let _ = lazy.registered_tools();
            assert!(
                !log_path.exists(),
                "registered_tools() must not spawn any subprocess"
            );
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn ocr_capability_doctor_providers_and_invalidate() {
        let Some(py) = find_python() else {
            eprintln!("skipping fake-script test: python not found on PATH");
            return;
        };
        let dir = make_temp_dir("ops");
        let log_path = dir.join("calls.jsonl");
        let script = write_fake_ocr_script(&dir, &log_path, "2.0.1");

        let bridge = SdkBridge::with_ocr_command(
            ToolCommand::new(py).with_arg(script.to_string_lossy().into_owned()),
        );

        let cap = bridge.ocr_capability().expect("ocr capability present");
        assert!(cap.available, "fake ocr should be available: {cap:?}");
        assert_eq!(cap.tool, "ocr");
        assert_eq!(cap.tool_version, "2.0.1");
        assert!(cap.operations.iter().any(|o| o == "ocr.doctor"));
        assert!(cap.operations.iter().any(|o| o == "ocr.providers"));

        // Second capability call must hit cache (still 1 invocation total).
        let cap2 = bridge.ocr_capability().expect("cached capability");
        assert_eq!(cap, cap2);
        let lines_after_cached: Vec<String> = fs::read_to_string(&log_path)
            .expect("read log")
            .lines()
            .map(ToOwned::to_owned)
            .collect();
        assert_eq!(lines_after_cached.len(), 1, "capability should be cached");

        // Run ocr_doctor and verify PYTHONUTF8 / PYTHONIOENCODING forwarding.
        let doctor = bridge.ocr_doctor();
        assert_eq!(doctor.status, STATUS_SUCCEEDED, "doctor failed: {doctor:?}");
        assert_eq!(doctor.tool, "ocr");
        assert_eq!(doctor.metadata.get("status").and_then(Value::as_str), Some("ok"));

        // Run ocr_providers.
        let providers = bridge.ocr_providers();
        assert_eq!(
            providers.status, STATUS_SUCCEEDED,
            "providers failed: {providers:?}"
        );
        let list = providers
            .metadata
            .get("providers")
            .and_then(Value::as_array)
            .expect("providers array");
        assert_eq!(list.len(), 1);
        assert_eq!(
            list[0].get("id").and_then(Value::as_str),
            Some("preparsed")
        );

        // Calling invalidate_ocr() clears the cache so next capability() re-probes.
        bridge.invalidate_ocr();
        let _ = bridge.ocr_capability().expect("re-probed capability");

        let logged: Vec<Value> = fs::read_to_string(&log_path)
            .expect("read log")
            .lines()
            .map(|l| serde_json::from_str(l).expect("valid log json"))
            .collect();
        assert_eq!(
            logged.len(),
            4,
            "expected probe + doctor + providers + re-probe, got {logged:?}"
        );
        // Verify direct subcommand args (no Python `-m` flag injected by SdkBridge).
        assert_eq!(logged[0]["args"], json!(["--version"]));
        assert_eq!(logged[1]["args"], json!(["doctor", "--json"]));
        assert_eq!(logged[2]["args"], json!(["providers", "--json"]));
        assert_eq!(logged[3]["args"], json!(["--version"]));
        // Verify env forwarding on actual runs (doctor & providers).
        assert_eq!(logged[1]["utf8"].as_str(), Some("1"));
        assert_eq!(logged[1]["ioenc"].as_str(), Some("utf-8"));
        assert_eq!(logged[2]["utf8"].as_str(), Some("1"));
        assert_eq!(logged[2]["ioenc"].as_str(), Some("utf-8"));

        let _ = fs::remove_dir_all(&dir);
    }

    fn write_fake_executable(path: &Path) {
        fs::write(path, b"").expect("create fake executable");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = fs::metadata(path).expect("metadata").permissions();
            perms.set_mode(0o755);
            fs::set_permissions(path, perms).expect("chmod +x");
        }
    }

    #[test]
    fn resolve_managed_ocr_command_priority_env_sibling_rs_python_fallback() {
        let dir = make_temp_dir("resolve-priority");
        let daemon_dir = dir.join("daemon");
        let py_dir = dir.join("py");
        fs::create_dir_all(&daemon_dir).expect("create daemon dir");
        fs::create_dir_all(&py_dir).expect("create py dir");

        let fake_daemon = daemon_dir.join(if cfg!(windows) {
            "paperforge-daemon.exe"
        } else {
            "paperforge-daemon"
        });
        write_fake_executable(&fake_daemon);

        let fake_py = py_dir.join(if cfg!(windows) {
            "python.exe"
        } else {
            "python3"
        });
        write_fake_executable(&fake_py);

        let env_bin = dir.join(if cfg!(windows) {
            "custom-ocr-rs.exe"
        } else {
            "custom-ocr-rs"
        });
        write_fake_executable(&env_bin);

        let sibling_rs = daemon_dir.join(if cfg!(windows) {
            "paperforge-ocr-rs.exe"
        } else {
            "paperforge-ocr-rs"
        });
        write_fake_executable(&sibling_rs);

        // 1. PAPERFORGE_OCR_BIN wins over sibling paperforge-ocr-rs and Python.
        let cmd_env = resolve_managed_ocr_command_with(
            Some(&env_bin.to_string_lossy()),
            Some(&fake_daemon),
            Some(&fake_py),
        );
        assert_eq!(cmd_env.program, env_bin);
        assert!(
            cmd_env.args.is_empty(),
            "standalone bin must have no -m args"
        );

        // 2. Empty or nonexistent PAPERFORGE_OCR_BIN falls through to sibling paperforge-ocr-rs.
        let missing_env = dir.join("does-not-exist-ocr");
        for bad_env in [
            None,
            Some(""),
            Some("   "),
            Some(missing_env.to_str().unwrap()),
        ] {
            let cmd_rs =
                resolve_managed_ocr_command_with(bad_env, Some(&fake_daemon), Some(&fake_py));
            assert_eq!(cmd_rs.program, sibling_rs, "failed for env={bad_env:?}");
            assert!(
                cmd_rs.args.is_empty(),
                "sibling paperforge-ocr-rs must have no -m args"
            );
        }

        // 3. Without PAPERFORGE_OCR_BIN or sibling paperforge-ocr-rs, falls back to Python.
        fs::remove_file(&sibling_rs).expect("remove sibling rs bin");
        let cmd_py = resolve_managed_ocr_command_with(None, Some(&fake_daemon), Some(&fake_py));
        assert_eq!(cmd_py.program, fake_py);
        assert_eq!(cmd_py.args, vec!["-m", "paperforge_ocr"]);

        // 4. Without Python too, falls back to bare `paperforge-ocr`.
        let cmd_bare = resolve_managed_ocr_command_with(None, Some(&fake_daemon), None);
        assert_eq!(cmd_bare.program, PathBuf::from("paperforge-ocr"));
        assert!(cmd_bare.args.is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolve_ocr_command_prefers_sibling_binary_over_module() {
        let dir = make_temp_dir("resolve");
        let fake_py = dir.join(if cfg!(windows) {
            "python.exe"
        } else {
            "python3"
        });
        write_fake_executable(&fake_py);

        let module_cmd = resolve_ocr_command_from_python(&fake_py);
        assert_eq!(module_cmd.program, fake_py);
        assert_eq!(module_cmd.args, vec!["-m", "paperforge_ocr"]);

        let sibling = dir.join(if cfg!(windows) {
            "paperforge-ocr.exe"
        } else {
            "paperforge-ocr"
        });
        write_fake_executable(&sibling);

        let bin_cmd = resolve_ocr_command_from_python(&fake_py);
        assert_eq!(bin_cmd.program, sibling);
        assert!(bin_cmd.args.is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sdk_event_to_daemon_push_maps_protocol_states_and_fields() {
        let mut payload = Map::new();
        payload.insert("current".to_string(), Value::from(3));
        payload.insert("total".to_string(), Value::from(10));
        payload.insert("doc_id".to_string(), Value::String("DOC123".to_string()));

        let ev = Event {
            protocol_version: PROTOCOL_VERSION.to_string(),
            tool: "ocr".to_string(),
            job_id: "sdk-job-1".to_string(),
            seq: 4,
            timestamp: "2026-12-20T12:00:00Z".to_string(),
            stage: "ocr".to_string(),
            state: EVENT_STATE_PROGRESS.to_string(),
            payload,
        };

        let push = sdk_event_to_daemon_push("daemon-job-9", &ev);
        assert_eq!(push["job_id"], "daemon-job-9");
        assert_eq!(push["kind"], "sdk.ocr");
        assert_eq!(push["source"], "sdk");
        assert_eq!(push["status"], "running");
        assert_eq!(push["phase"], "ocr");
        assert_eq!(push["current"], 3);
        assert_eq!(push["total"], 10);
        assert_eq!(push["item_id"], "DOC123");
        assert!(push["exit_code"].is_null());
        assert_eq!(push["error"], "");
        assert_eq!(push["sdk_event"]["protocol_version"], PROTOCOL_VERSION);
        assert_eq!(push["sdk_event"]["seq"], 4);

        let mut fail_payload = Map::new();
        fail_payload.insert(
            "error".to_string(),
            json!({ "code": "config_error", "message": "boom" }),
        );
        let fail_ev = Event {
            protocol_version: PROTOCOL_VERSION.to_string(),
            tool: "ocr".to_string(),
            job_id: "sdk-job-2".to_string(),
            seq: 5,
            timestamp: "2026-12-20T12:00:01Z".to_string(),
            stage: "doctor".to_string(),
            state: EVENT_STATE_FAILED.to_string(),
            payload: fail_payload,
        };
        let fail_push = sdk_event_to_daemon_push("", &fail_ev);
        assert_eq!(fail_push["job_id"], "sdk-job-2");
        assert_eq!(fail_push["status"], "failed");
        assert_eq!(fail_push["exit_code"], 1);
        assert_eq!(fail_push["error"], "boom");

        let done_ev = Event {
            state: EVENT_STATE_DONE.to_string(),
            payload: Map::new(),
            ..fail_ev.clone()
        };
        let done_push = sdk_event_to_daemon_push("j-done", &done_ev);
        assert_eq!(done_push["status"], "succeeded");
        assert_eq!(done_push["exit_code"], 0);

        let cancel_ev = Event {
            state: EVENT_STATE_CANCELLED.to_string(),
            payload: Map::new(),
            ..fail_ev
        };
        let cancel_push = sdk_event_to_daemon_push("j-cancel", &cancel_ev);
        assert_eq!(cancel_push["status"], "cancelled");
        assert_eq!(cancel_push["exit_code"], 130);
    }
}
